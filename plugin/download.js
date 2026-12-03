/**
 * 下载文件（browser_download）：带着用户在 Chrome 里的登录状态，把链接指向的文件存到本机。
 *
 * 只用宿主已有的 eval / cdp op —— 不改扩展，不加扩展权限（加权限得重新过商店审核，用户还要再点一次同意）。
 *
 * 两条路，先走第一条：
 *   ① 页面里 fetch（credentials: include）：和用户点链接一样走 Chrome 的网络（登录、代理、证书都一样），
 *      文件先留在页面里，再分块用 base64 读回来写盘。blob: / data: 链接只能走这条
 *   ② 跨站被 CORS / CSP 拦了：插件自己下，只在同站时从 CDP 取 Cookie，每跳单独核对
 * 导出按钮或 click=true 则通过扩展点击并等待 Chrome 下载完成。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { lookup } from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { pipeline } from 'node:stream/promises'
import { brotliDecompressSync, createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { locate, tabRefElementJs } from './refs.js'
import { requireExtensionOp } from './nav.js'
import { tt } from './i18n/index.js'

const CHUNK = 2 * 1024 * 1024 // 页面里每次读回 2MB（base64 后约 2.7MB）
const PAGE_MAX = 300 * 1024 * 1024 // 页面里最多暂存这么大，再大走插件直接下
const TIMEOUT_MS = 10 * 60 * 1000
const DECODERS = { gzip: createGunzip, 'x-gzip': createGunzip, deflate: createInflate, br: createBrotliDecompress }

const EXT = {
  'application/pdf': '.pdf', 'text/csv': '.csv', 'application/zip': '.zip', 'application/json': '.json',
  'text/plain': '.txt', 'text/html': '.html', 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif',
  'image/webp': '.webp', 'image/svg+xml': '.svg', 'video/mp4': '.mp4', 'audio/mpeg': '.mp3',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.ms-excel': '.xls', 'application/msword': '.doc',
}

/** Content-Disposition 里的文件名：filename*=UTF-8''… 优先，再 filename="…" */
export function dispositionName(header) {
  const h = String(header || '')
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(h)
  if (star) { try { return decodeURIComponent(star[2].trim().replace(/^"|"$/g, '')) } catch {} }
  const plain = /filename\s*=\s*("((?:[^"\\]|\\.)*)"|[^;]+)/i.exec(h)
  if (!plain) return ''
  const name = (plain[2] !== undefined ? plain[2].replace(/\\(.)/g, '$1') : plain[1]).replace(/^[ \t]+|[ \t]+$/g, '')
  if (/^[\u0000-\u00ff]+$/u.test(name) && /[^\u0000-\u007f]/u.test(name)) {
    const decoded = Buffer.from(name, 'latin1').toString('utf8')
    if (!decoded.includes('\uFFFD')) return decoded.trim()
  }
  return name.trim()
}

/** 文件名能安全落盘：去掉路径分隔符、控制字符、开头的点和尾部点/空格、Windows 保留名，太长截断 */
export function safeName(name) {
  let n = String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^[.\s]+/, '').replace(/[.\s]+$/, '').trim()
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(n)) n = '_' + n
  if (n.length > 180) {
    const ext = path.extname(n).slice(0, 12)
    n = n.slice(0, 180 - ext.length) + ext
  }
  return n
}

/** 起名：给的名字 > 服务器给的 > 链接的 download 属性 > 网址最后一段；没扩展名就按类型补 */
export function pickName({ filename, disposition, suggested, url, type }) {
  let fromUrl = ''
  try {
    const u = new URL(url)
    if (u.protocol === 'http:' || u.protocol === 'https:') fromUrl = decodeURIComponent(u.pathname.split('/').pop() || '')
  } catch {}
  let n = safeName(filename) || safeName(dispositionName(disposition)) || safeName(suggested) || safeName(fromUrl) || 'download'
  const ext = EXT[String(type || '').split(';')[0].trim().toLowerCase()]
  if (!path.extname(n) && ext) n += ext
  return n
}

/** 不覆盖已有文件：重名就加「 (1)」「 (2)」… */
export function uniquePath(dir, name) {
  return tryUniquePath(dir, name, (file) => {
    try { fs.lstatSync(file); return false } catch (e) {
      if (e.code === 'ENOENT') return true
      throw e
    }
  })
}

function tryUniquePath(dir, name, use) {
  const ext = path.extname(name)
  const base = name.slice(0, name.length - ext.length)
  for (let i = 0; i < 1000; i++) {
    const p = path.join(dir, i ? `${base} (${i})${ext}` : name)
    if (use(p)) return p
  }
  throw new Error(tt('err.dlTooManyNames', { dir, name }))
}

// 发布完整文件时原子占用目标名。文件系统不支持硬链接时仍使用独占创建。
function publishDownload(source, dir, name) {
  return tryUniquePath(dir, name, (file) => {
    try {
      try {
        fs.linkSync(source, file)
      } catch (e) {
        if (e.code === 'EEXIST') throw e
        fs.copyFileSync(source, file, fs.constants.COPYFILE_EXCL)
      }
      return true
    } catch (e) {
      if (e.code === 'EEXIST') return false
      throw e
    }
  })
}

export function humanSize(n) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/** 默认存到「下载」文件夹（Windows、Mac、Linux 都是家目录下的 Downloads） */
export function downloadsDir() {
  return path.join(os.homedir(), 'Downloads')
}

/** 在页面里：要下载的是哪个网址（编号 / 选择器指的链接，或直接给的网址，相对地址按页面算） */
const TARGET_JS = (tabId, { ref, selector, url }) => `(() => {
  const el = ${ref !== undefined && ref !== null ? tabRefElementJs(tabId, ref) : selector ? `document.querySelector(${JSON.stringify(selector)})` : 'null'};
  ${(ref !== undefined && ref !== null) || selector ? "if (!el) return { error: 'gone' };" : ''}
  const raw = el ? (el.getAttribute('href') || el.getAttribute('src') || el.currentSrc || el.getAttribute('data') || '') : ${JSON.stringify(url || '')};
  if (!raw) return { error: 'nohref', tag: el ? el.tagName.toLowerCase() : '' };
  const base = el ? el.ownerDocument.baseURI : document.baseURI;
  let abs;
  try { abs = new URL(raw, base).href; } catch { return { error: 'badurl', raw }; }
  return { url: abs, page: location.href, ua: navigator.userAgent, lang: navigator.language,
    suggested: (el && el.getAttribute('download')) || '' };
})()`

/** WHATWG URL normalizes non-decimal IPv4 and IPv4-mapped IPv6 literals. */
export function isBlockedDownloadUrl(url) {
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return true
    const host = parsed.hostname.replace(/\.$/, '').replace(/^\[|\]$/g, '')
    if (host === 'localhost' || host.endsWith('.localhost')) return true
    if (isIP(host) === 4) {
      if (host === '168.63.129.16') return true
      const [a, b] = host.split('.').map(Number)
      return a === 0 || a === 10 || a === 127 || a === 169 && b === 254 ||
        a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 ||
        a === 100 && b >= 64 && b <= 127 || a >= 224
    }
    if (isIP(host) === 6) {
      const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(host)
      if (mapped) {
        const high = parseInt(mapped[1], 16)
        const low = parseInt(mapped[2], 16)
        return isBlockedDownloadUrl(`http://${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`)
      }
      // Limit direct IPv6 to global unicast and exclude transition prefixes (including Teredo 2001:0:).
      return !/^[23]/.test(host) || /^(?:2001:(?:0)?:|2002:)/.test(host)
    }
    return false
  } catch {
    return true
  }
}

/** 同一本机/内网主机（允许跨端口，如 localhost:3000 → localhost:8000），禁止凭据与跨主机跳转 */
function sameHost(source, destination) {
  try {
    const from = new URL(source)
    const to = new URL(destination)
    if (!['http:', 'https:'].includes(from.protocol) || !['http:', 'https:'].includes(to.protocol)) return false
    if (to.username || to.password) return false
    return from.hostname.replace(/\.$/, '').toLowerCase() === to.hostname.replace(/\.$/, '').toLowerCase()
  } catch {
    return false
  }
}

let suffixRules
function registrableDomain(host) {
  // Single-label and IP hosts can only share credentials with the same hostname.
  if (!host.includes('.') || isIP(host) || host.startsWith('[')) return null
  suffixRules ??= new Set(brotliDecompressSync(Buffer.from(PUBLIC_SUFFIX_LIST, 'base64')).toString().split('\n'))
  const labels = host.split('.')
  for (let i = 0; i < labels.length; i++) {
    const suffix = labels.slice(i).join('.')
    if (suffixRules.has('!' + suffix)) return suffix
    if (suffixRules.has(suffix) || suffixRules.has('*.' + labels.slice(i + 1).join('.'))) {
      return i ? labels.slice(i - 1).join('.') : null
    }
  }
  // Unknown suffixes do not establish trust between distinct hosts.
  return null
}

function sameSite(source, destination) {
  try {
    const from = new URL(source)
    const to = new URL(destination)
    if (!['http:', 'https:'].includes(from.protocol) || from.protocol !== to.protocol) return false
    const a = from.hostname.replace(/\.$/, '')
    const b = to.hostname.replace(/\.$/, '')
    if (a === b) return true
    const site = registrableDomain(a)
    return site !== null && site === registrableDomain(b)
  } catch {
    return false
  }
}

function safeReferer(source, destination) {
  try {
    const from = new URL(source)
    const to = new URL(destination)
    if (!['http:', 'https:'].includes(from.protocol) || from.protocol === 'https:' && to.protocol === 'http:') return ''
    return from.origin === to.origin ? from.origin + from.pathname + from.search : from.origin + '/'
  } catch {
    return ''
  }
}

/** The extension awaits returned promises. Start the job, then return a plain value immediately. */
const FETCH_JS = (id, url, credentials) => `(() => {
  const ctl = new AbortController();
  const job = { state: 'loading', ctl };
  (window.__dshDl || (window.__dshDl = Object.create(null)))[${JSON.stringify(id)}] = job;
  void (async () => {
    try {
      const r = await fetch(${JSON.stringify(url)}, { credentials: ${JSON.stringify(credentials)},
        redirect: 'follow', signal: ctl.signal });
      if (!r.ok) { job.status = r.status; return; }
      const len = Number(r.headers.get('content-length')) || 0;
      if (len > ${PAGE_MAX}) { job.tooBig = true; ctl.abort(); return; }
      const reader = r.body && r.body.getReader();
      const chunks = [];
      let size = 0;
      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > ${PAGE_MAX}) { job.tooBig = true; ctl.abort(); return; }
          chunks.push(value);
        }
      }
      const buf = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { buf.set(chunk, offset); offset += chunk.length; }
      Object.assign(job, { buf, size, type: r.headers.get('content-type') || '',
        disposition: r.headers.get('content-disposition') || '', finalUrl: r.url });
    } catch (e) {
      job.failed = String(e && e.message || e);
    } finally {
      job.state = 'done';
    }
  })();
  return true;
})()`

const STATUS_JS = (id) => `(() => {
  const job = window.__dshDl?.[${JSON.stringify(id)}];
  if (!job) return null;
  const { state, status, failed, tooBig, size, type, disposition, finalUrl } = job;
  return { state, status, failed, tooBig, size, type, disposition, finalUrl };
})()`

const CHUNK_JS = (id, offset) => `(() => {
  const b = window.__dshDl?.[${JSON.stringify(id)}]?.buf;
  if (!b) return null;
  const part = b.subarray(${offset}, ${offset + CHUNK});
  let s = '';
  for (let i = 0; i < part.length; i += 0x8000) s += String.fromCharCode.apply(null, part.subarray(i, i + 0x8000));
  return btoa(s);
})()`

const DROP_JS = (id) => `(() => {
  const id = ${JSON.stringify(id)};
  const job = window.__dshDl?.[id];
  if (job) { job.ctl.abort(); delete window.__dshDl[id]; }
  return true;
})()`

async function viaPage(call, tabId, target, file, { sleep, now, deadline }) {
  const id = crypto.randomUUID()
  const web = /^https?:/.test(target.url)
  const credentials = !web || sameSite(target.page, target.url) ? 'include' : 'omit'
  const evalPage = (expression, timeout) => call('eval', { tabId, expression, awaitPromise: false, userGesture: false }, timeout)
  const remaining = () => {
    const ms = deadline - now()
    if (ms <= 0) throw new Error(tt('err.dlTimeout'))
    return Math.min(ms, 20_000)
  }
  try {
    await evalPage(FETCH_JS(id, target.url, credentials), remaining())
    let meta
    do {
      await sleep(Math.min(500, remaining()))
      meta = (await evalPage(STATUS_JS(id), remaining())).value
      if (!meta) throw new Error(tt('err.dlPageGone'))
    } while (meta.state === 'loading')
    remaining()
    if (meta.status) throw new Error(tt('err.dlHttp', { status: meta.status }))
    if (meta.failed || meta.tooBig) return null
    const landed = meta.finalUrl || target.url
    if (/^https?:/.test(landed) && isBlockedDownloadUrl(landed) && !sameHost(target.page, landed)) {
      throw new Error(tt('err.dlBlocked'))
    }
    if (typeof meta.size !== 'number' || !Number.isSafeInteger(meta.size) || meta.size < 0 || meta.size > PAGE_MAX) {
      throw new Error(tt('err.dlPageGone'))
    }
    const fd = fs.openSync(file, 'wx', 0o600)
    try {
      for (let off = 0; off < meta.size; off += CHUNK) {
        const b64 = (await evalPage(CHUNK_JS(id, off), remaining())).value
        if (typeof b64 !== 'string') throw new Error(tt('err.dlPageGone'))
        const chunk = Buffer.from(b64, 'base64')
        if (chunk.length !== Math.min(CHUNK, meta.size - off)) throw new Error(tt('err.dlPageGone'))
        fs.writeFileSync(fd, chunk)
      }
    } finally {
      fs.closeSync(fd)
    }
    return meta
  } finally {
    await evalPage(DROP_JS(id), 5000).catch(() => {})
  }
}

/** Check every DNS result, and use those same addresses when opening the connection. */
function publicLookup(hostname, options, callback) {
  lookup(hostname, { all: true }, (error, addresses) => {
    if (error) return callback(error)
    if (!addresses.length || addresses.some(({ address, family }) =>
      isBlockedDownloadUrl(`http://${family === 6 ? '[' + address + ']' : address}`))) {
      return callback(new Error(tt('err.dlBlocked')))
    }
    if (options.all) return callback(null, addresses)
    callback(null, addresses[0].address, addresses[0].family)
  })
}

function directFetch(url, { headers, signal, allowLocal = false }) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https:') ? https : http
    const opts = { headers, signal, agent: false, ...(allowLocal ? {} : { lookup: publicLookup }) }
    const req = client.get(url, opts, (body) => {
      resolve({ status: body.statusCode, ok: body.statusCode >= 200 && body.statusCode < 300,
        headers: { get: (name) => body.headers[name] }, body })
    })
    req.on('error', reject)
  })
}

async function discardBody(body) {
  if (typeof body?.destroy === 'function') body.destroy()
  else if (typeof body?.cancel === 'function') await body.cancel()
}

/** Direct fallback checks the destination before each request and before obtaining cookies. */
async function viaNode(call, tabId, target, file, timeout, fetchImpl = directFetch) {
  if (timeout <= 0) throw new Error(tt('err.dlTimeout'))
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeout)
  try {
    let url = target.url
    let referer = target.page
    let useCookies = true
    let cookieDegraded = false
    for (let hop = 0; hop < 10; hop++) {
      const localSameHost = isBlockedDownloadUrl(url) && sameHost(target.page, url)
      if (isBlockedDownloadUrl(url) && !localSameHost) throw new Error(tt('err.dlBlocked'))
      useCookies &&= sameSite(target.page, url)
      let cookie = ''
      if (useCookies) {
        try {
          const r = await call('cdp', { tabId, method: 'Network.getCookies', params: { urls: [url] } })
          cookie = r.result.cookies
            .filter((entry) => !entry.partitionKey && !entry.partitionKeyOpaque)
            .map((entry) => `${entry.name}=${entry.value}`).join('; ')
        } catch {
          cookieDegraded = true
        }
      }
      const referrer = safeReferer(referer, url)
      const res = await fetchImpl(url, {
        redirect: 'manual',
        signal: ctl.signal,
        ...(localSameHost ? { allowLocal: true } : {}),
        headers: {
          'user-agent': target.ua || 'Mozilla/5.0',
          'accept-language': target.lang || 'en',
          accept: '*/*',
          ...(referrer ? { referer: referrer } : {}),
          ...(cookie ? { cookie } : {}),
        },
      })
      const location = res.headers.get('location')
      if (res.status >= 300 && res.status < 400 && location) {
        await discardBody(res.body)
        referer = url
        try { url = new URL(location, url).href } catch { throw new Error(tt('err.dlBlocked')) }
        continue
      }
      if (!res.ok || !res.body) {
        await discardBody(res.body)
        throw new Error(tt('err.dlHttp', { status: res.status }))
      }
      const out = fs.createWriteStream(file, { flags: 'wx', mode: 0o600 })
      const closed = new Promise((resolve) => out.once('close', resolve))
      let size = 0
      const coding = res.headers.get('content-encoding')?.toLowerCase()
      const decode = fetchImpl === directFetch && Object.hasOwn(DECODERS, coding) ? [DECODERS[coding]()] : []
      try {
        await pipeline(res.body, ...decode, async function* (chunks) {
          for await (const chunk of chunks) {
            size += chunk.length
            yield chunk
          }
        }, out, { signal: ctl.signal })
      } finally {
        out.destroy()
        await closed
      }
      return { size, type: res.headers.get('content-type') || '', disposition: res.headers.get('content-disposition') || '',
        finalUrl: url, cookieDegraded }
    }
    throw new Error(tt('err.dlRedirects'))
  } catch (error) {
    if (ctl.signal.aborted) throw new Error(tt('err.dlTimeout'))
    throw error
  } finally {
    clearTimeout(timer)
  }
}

function cleanParts(dir) {
  const cutoff = Date.now() - 86_400_000
  let names
  try { names = fs.readdirSync(dir) } catch { return }
  for (const name of names) {
    if (!/^\.dsh-download-.*\.part$/.test(name)) continue
    const file = path.join(dir, name)
    try {
      const stat = fs.lstatSync(file)
      if (stat.isFile() && stat.mtimeMs < cutoff) fs.unlinkSync(file)
    } catch {}
  }
}

export async function viaClickDownload(call, tabId, { ref, selector, filename, dir, timeoutMs = 60_000 }, deps = {}) {
  if (ref == null && !selector) throw new Error(tt('err.dlClickTarget'))
  const target = ref != null ? await locate(call, tabId, ref, { wantPoint: true }) : { selector }
  const point = target.selector ? { selector: target.selector } : { x: target.x, y: target.y }

  fs.mkdirSync(dir, { recursive: true })
  cleanParts(dir)
  const stageDir = fs.mkdtempSync(path.join(dir, '.dsh-dl-'))
  const part = path.join(dir, `.dsh-download-${crypto.randomUUID()}.part`)
  let dlIdToDrop = null
  try {
    const r = await requireExtensionOp(call, 'clickAndDownload', {
      tabId, ...point, downloadDir: stageDir, timeoutMs,
    }, timeoutMs + 15_000)

    if (r && r.source === 'fetch') {
      const dlUrl = String(r.url || '')
      if (/^https?:/i.test(dlUrl)) {
        const pageIsLocal = r.pageUrl ? isBlockedDownloadUrl(r.pageUrl) : false
        if (isBlockedDownloadUrl(dlUrl) && !(r.pageUrl && sameHost(r.pageUrl, dlUrl))) {
          throw new Error(tt('err.dlBlocked'))
        }
        if (r.remoteIP) {
          const ipHost = r.remoteIP.includes(':') && !r.remoteIP.startsWith('[') ? `[${r.remoteIP}]` : r.remoteIP
          if (isBlockedDownloadUrl(`http://${ipHost}/`) && !pageIsLocal) throw new Error(tt('err.dlBlocked'))
        }
        if (r.pageUrl && !pageIsLocal) {
          const host = new URL(dlUrl).hostname.replace(/\.$/, '').replace(/^\[|\]$/g, '')
          if (!isIP(host)) {
            const lookupFn = deps.lookup || lookup
            const addrs = await new Promise((resolve, reject) =>
              lookupFn(host, { all: true, verbatim: true }, (err, list) => (err ? reject(err) : resolve(list)))
            ).catch(() => null)
            if (!addrs || !addrs.length || addrs.some((a) => isBlockedDownloadUrl(`http://${a.family === 6 ? `[${a.address}]` : a.address}/`))) {
              throw new Error(tt('err.dlBlocked'))
            }
          }
        }
      }
      const buf = Buffer.from(String(r.body || ''), r.base64Encoded ? 'base64' : 'utf8')
      fs.writeFileSync(part, buf, { flag: 'wx', mode: 0o600 })
      const name = pickName({ filename, disposition: r.disposition, suggested: r.suggestedFilename, url: r.url, type: r.type })
      const file = publishDownload(part, dir, name)
      return { file, size: buf.length, type: r.type || '', url: r.url }
    }

    if (r && r.source === 'page' && r.dlId) {
      dlIdToDrop = r.dlId
      if (typeof r.size !== 'number' || !Number.isSafeInteger(r.size) || r.size < 0 || r.size > PAGE_MAX) {
        throw new Error(tt('err.dlPageGone'))
      }
      const fd = fs.openSync(part, 'wx', 0o600)
      try {
        for (let off = 0; off < r.size; off += CHUNK) {
          const b64 = (await call('eval', { tabId, expression: CHUNK_JS(r.dlId, off), awaitPromise: false, userGesture: false }, 20_000)).value
          if (typeof b64 !== 'string') throw new Error(tt('err.dlPageGone'))
          fs.writeSync(fd, Buffer.from(b64, 'base64'))
        }
      } finally {
        fs.closeSync(fd)
      }
      const name = pickName({ filename, suggested: r.suggestedFilename, url: r.url, type: r.type })
      const file = publishDownload(part, dir, name)
      return { file, size: r.size, type: r.type || '', url: r.url }
    }

    // Legacy / mock file-staging response fallback
    const entries = r.namedByGuid
      ? [/^[a-zA-Z0-9-]+$/.test(r.guid || '') ? r.guid : null].filter(Boolean)
      : fs.readdirSync(stageDir)
    if (entries.length !== 1 || /\.crdownload$/i.test(entries[0])) throw new Error(tt('err.dlClickFile'))
    const source = path.join(stageDir, entries[0])
    const stat = fs.lstatSync(source, { throwIfNoEntry: false })
    if (!stat?.isFile()) throw new Error(tt('err.dlClickFile'))
    const name = pickName({ filename, suggested: r.suggestedFilename || (r.namedByGuid ? '' : entries[0]), url: r.url })
    const file = publishDownload(source, dir, name)
    return { file, size: stat.size, type: '', url: r.url }
  } finally {
    if (dlIdToDrop) await call('eval', { tabId, expression: DROP_JS(dlIdToDrop), awaitPromise: false, userGesture: false }, 5000).catch(() => {})
    try { fs.unlinkSync(part) } catch {}
    fs.rmSync(stageDir, { recursive: true, force: true })
  }
}

/**
 * @returns {{ file, size, type, via }}
 * @param opts.dir  存到哪个文件夹（调用方已经定好）
 */
export async function download(call, tabId, { url, ref, selector, filename, dir, click, timeoutMs }, deps = {}) {
  const clickDownload = () => viaClickDownload(call, tabId, { ref, selector, filename, dir, timeoutMs }, deps)
  if (click) return clickDownload()
  if ((ref === undefined || ref === null) && !selector && !url) throw new Error(tt('err.dlNeedsTarget'))
  const target = (await call('eval', { tabId, expression: TARGET_JS(tabId, { ref, selector, url }), userGesture: false })).value
  if (!target) throw new Error(tt('err.dlNoAnswer'))
  if (target.error === 'gone') {
    throw new Error(
      ref !== undefined && ref !== null
        ? tt('err.dlRefGone', { ref })
        : tt('err.noElement', { sel: selector }),
    )
  }
  if (target.error === 'nohref') {
    if (ref != null || selector) return clickDownload()
    throw new Error(tt('err.dlNoHref', { tag: target.tag }))
  }
  if (target.error === 'badurl') throw new Error(tt('err.dlBadUrl', { raw: target.raw }))
  const proto = new URL(target.url).protocol
  if (!['http:', 'https:', 'blob:', 'data:'].includes(proto)) throw new Error(tt('err.dlBadProto', { proto }))

  if (['http:', 'https:'].includes(proto) && isBlockedDownloadUrl(target.url)) {
    // 页面本身已在本机/内网时，放行同一主机（允许跨端口，如 localhost:3000 → localhost:8000）；公网或跨主机一律拦截。
    if (!sameHost(target.page, target.url)) throw new Error(tt('err.dlBlocked'))
  }

  fs.mkdirSync(dir, { recursive: true })
  cleanParts(dir)
  const part = path.join(dir, `.dsh-download-${crypto.randomUUID()}.part`)
  try {
    let via = 'page'
    const now = deps.now || Date.now
    const deadline = now() + TIMEOUT_MS
    let meta = await viaPage(call, tabId, target, part, {
      sleep: deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      now, deadline,
    })
    if (!meta) {
      if (proto === 'blob:' || proto === 'data:') throw new Error(tt('err.dlBlobDead'))
      via = 'direct'
      meta = await viaNode(call, tabId, target, part, deadline - now(), deps.fetch)
    }
    const name = pickName({ filename, disposition: meta.disposition, suggested: target.suggested, url: meta.finalUrl || target.url, type: meta.type })
    const file = publishDownload(part, dir, name)
    return { file, size: meta.size, type: meta.type, via, cookieDegraded: !!meta.cookieDegraded }
  } finally {
    try { fs.rmSync(part, { force: true }) } catch {}
  }
}

// Public Suffix List, ICANN and private rules, ASCII-normalized and Brotli-compressed.
// https://publicsuffix.org/list/public_suffix_list.dat (version 2026-12-02_10-00-59_UTC)
// This data is subject to the Mozilla Public License v2.0: https://mozilla.org/MPL/2.0/.
const PUBLIC_SUFFIX_LIST = `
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
`

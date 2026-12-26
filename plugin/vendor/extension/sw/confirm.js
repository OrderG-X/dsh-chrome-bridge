import { clearActionSecrets, clearClosedSecretsUnverified, clearRecentSecrets } from './recent-secrets.js'
import { S } from './state.js'
import { log, subscribe } from './util.js'

/**
 * 受保护网站：用户在 Chrome 工具栏弹窗里亲手加进清单的网站（银行、支付……），DSH 要读它、在它上面动手之前，
 * 先弹一个独立小窗（confirm.html）问用户；用户点「放行」才继续，放行在这个标签页 + 这个 origin 上管 15 分钟。
 *
 *   清单默认是空的：平时绝不打扰，只拦用户自己加进来的网站。
 *   单向闸门：增删清单、放行确认只认扩展自己的页面（popup-api.js 里校验 sender），
 *   socket / cb / DSH 设置页（panel）都改不了清单、也点不了「放行」；扩展页面本身又不让自动化碰（dispatch.js 的 touchesOwnPage），
 *   网页和模型都伪造不了确认。
 *   放行凭证只在内存里：离开那个 origin、标签页关了、解绑（detach / 用户放开 / 调试器被断开）、暂停，立刻作废；扩展重启也作废。
 *   读不到清单（存储出错）时一律按「有受保护网站、没放行」处理（fail-closed），下次用到再读。
 *
 * 只依赖 state.js 和 util.js（不 import dispatch / ops / cdp）：别的 sw/ 模块可以放心 import 这里，不会绕成环。
 */

/** 时长都放这里（测试会改小）：放行有效期、确认窗等多久按拒绝、用户点了拒绝后多久内同一处不再弹窗、查子帧网址最多等多久 */
const CONFIRM_LIMITS = { grantMs: 15 * 60_000, timeoutMs: 60_000, cooldownMs: 30_000, framesMs: 1500 }
const MAX_SITES = 200
/** 没有标签页的操作（open 开新页）放行记在这个键下：Chrome 的标签页 id 从 1 起，不会撞上 */
const NO_TAB = 0

/**
 * 会读或操作页面内容的操作。只管标签页本身的（tabs、close、activate、detach、panel……）不拦。
 * open 只在要开的网址命中受保护网站时才问；console / network 不给 tabId 时不问，但会把受保护网站的记录滤掉（ops.js）。
 */
const GATED_OPS = new Set([
  'click', 'clickEl', 'clickText', 'type', 'key', 'select', 'upload', 'focus', 'hover', 'scroll',
  'nav', 'historyNav', 'eval', 'cdp', 'clickAndDownload', 'dialog', 'open', 'info',
  'text', 'html', 'attr', 'shot', 'shotMarked', 'waitFor', 'network', 'networkIdle', 'console', 'screencast',
  'act', 'dragGesture', 'waitCondition', 'snapshotScan',
  'mockSet', 'harStart', 'harExport',
  'frameSnapshot', 'frameTexts', 'frameLocate', 'frameSetField', 'frameSelect',
  'recordStart', 'recordStop', 'recordClip',
])

const C = fresh()
function fresh() {
  return {
    sites: [],
    /** 清单真的从存储里读到了（读到之前 sites 是空的，不能当真） */
    loaded: false,
    /** 上一次读存储失败了：受控操作一律拒绝，下次用到再读 */
    loadFailed: false,
    ready: null,
    writes: Promise.resolve(),
    /** tabId → Map(origin → 到期时刻) */
    grants: new Map(),
    frameCache: new Map(),
    /** 确认 id → entry */
    pending: new Map(),
    /** `${tabId}|${origin}` → entry：同一处并发的请求共用一个确认窗 */
    byKey: new Map(),
    /** `${tabId}|${origin}` → 时刻：用户刚点了拒绝，这之前同一处直接拒、不再弹窗 */
    denied: new Map(),
    unhook: null,
    listeners: [],
  }
}

// ── 网站规则 ────────────────────────────────────────────────────────────────

const LABEL = /^(?!-)[a-z0-9_-]{1,63}(?<!-)$/

/**
 * 用户输入 → 小写主机名规则；看不懂就抛 INVALID_SITE。
 *   https://www.bank.example.com/login → bank.example.com（去掉协议、路径、端口、开头的 www.）
 *   *.pay.example → *.pay.example（通配写法原样留着）
 * 规则匹配这个主机和它所有子域；*.x 也连 x 本身一起管（多拦不少拦）。
 */
function normalizeSitePattern(input) {
  const bad = () => new Error(`INVALID_SITE 看不懂这个网址：${String(input ?? '').slice(0, 80)}`)
  let s = typeof input === 'string' ? input.trim().toLowerCase() : ''
  if (!s || s.length > 300 || /[\s@]/.test(s)) throw bad()
  let wild = false
  if (s.startsWith('*.')) { wild = true; s = s.slice(2) }
  let host
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(s) ? s : `http://${s}`)
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) throw bad()
    host = u.hostname
  } catch { throw bad() }
  if (host.startsWith('*.')) { wild = true; host = host.slice(2) }
  host = host.replace(/\.$/, '')
  if (/^www\.[^.]+\.[^.]+/.test(host)) host = host.slice(4)
  if (!host || host.length > 253) throw bad()
  if (host.startsWith('[')) {
    if (wild || !/^\[[0-9a-f:.]+\]$/.test(host)) throw bad()
    return host
  }
  const labels = host.split('.')
  if (!labels.every((l) => LABEL.test(l))) throw bad()
  const ipv4 = /^\d+\.\d+\.\d+\.\d+$/.test(host)
  if (ipv4 && wild) throw bad()
  // 单段的（bank、com）不收：多半是打错了；localhost 例外。通配后面至少要两段（*.com 不收）
  if (!ipv4 && labels.length < 2 && host !== 'localhost') throw bad()
  if (wild && labels.length < 2) throw bad()
  return wild ? `*.${host}` : host
}

const baseOf = (p) => (p.startsWith('*.') ? p.slice(2) : p)

function hostOf(url) {
  try {
    const u = new URL(String(url))
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) return ''
    return u.hostname.replace(/\.$/, '').toLowerCase()
  } catch { return '' }
}

function originOf(url) {
  try {
    const u = new URL(String(url))
    return u.origin !== 'null' ? u.origin : `${u.protocol}//${u.hostname}`
  } catch { return '' }
}

/** 这个网址命中哪条规则：命中回规则本身，没命中回 null */
function matchesProtectedSite(url) {
  const host = hostOf(url)
  if (!host) return null
  for (const p of C.sites) {
    const base = baseOf(p)
    if (host === base || host.endsWith('.' + base)) return p
  }
  return null
}

function sanitizeList(list) {
  const out = []
  for (const raw of Array.isArray(list) ? list : []) {
    let p
    try { p = normalizeSitePattern(raw) } catch { continue }
    if (!out.some((x) => baseOf(x) === baseOf(p))) out.push(p)
    if (out.length >= MAX_SITES) break
  }
  return out
}

// ── 清单：读、存、增删 ───────────────────────────────────────────────────────

function restoreProtectedSites() {
  const job = Promise.resolve()
    .then(() => chrome.storage.local.get('protectedSites'))
    .then((v) => {
      if (C.ready !== job) return   // 中途被重置过：这次读到的作废
      C.sites = sanitizeList(v && v.protectedSites)
      C.loaded = true
      C.loadFailed = false
      S.protectedListEpoch = (S.protectedListEpoch || 0) + 1
    }, (e) => {
      if (C.ready !== job) return
      log('读受保护网站清单失败:', String((e && e.message) || e))
      C.loadFailed = true
      C.ready = null   // 下次用到时再读一次
    })
  C.ready = job
  return job
}

/** 读一次清单（读到过就不再读；读失败了下次再试）。不抛错，回读没读成 */
async function loadProtectedSites() {
  if (!C.loaded) await (C.ready || restoreProtectedSites())
  return C.loaded
}

/** 受控操作和增删清单用：读不到清单就拒绝（fail-closed），别把「读失败」当成「清单是空的」 */
async function ready(code = 'USER_DENIED_SENSITIVE') {
  if (!(await loadProtectedSites())) throw new Error(`${code} 读不到受保护网站清单，为安全起见这次先不做，请稍后重试`)
}

async function getProtectedSites() {
  await loadProtectedSites()
  return [...C.sites]
}

/** 有没有要保护的：清单非空，或者清单还没读到 / 读失败了（这时按「有」算） */
function hasProtectedSites() {
  return !C.loaded || C.loadFailed || C.sites.length > 0
}

/** 增删清单一个一个来：查重、算新清单、存盘全在同一个队列里，两次连点不会互相覆盖、丢项 */
function serial(fn) {
  const job = C.writes.then(fn)
  C.writes = job.catch(() => {})
  return job
}

async function save(next) {
  const prev = C.sites
  C.sites = next   // 先改内存：存储的 onChanged 回调一比就知道是我们自己写的
  S.protectedListEpoch = (S.protectedListEpoch || 0) + 1
  try { await chrome.storage.local.set({ protectedSites: next }) }
  catch (e) { C.sites = prev; S.protectedListEpoch = (S.protectedListEpoch || 0) + 1; throw e }
}

async function addProtectedSite(input) {
  const pattern = normalizeSitePattern(input)
  await ready('STORAGE_UNAVAILABLE')
  return serial(async () => {
    const same = C.sites.find((x) => baseOf(x) === baseOf(pattern))
    if (same) return { added: false, pattern: same, sites: [...C.sites] }
    if (C.sites.length >= MAX_SITES) throw new Error(`TOO_MANY_SITES 受保护网站最多 ${MAX_SITES} 个`)
    await save([...C.sites, pattern])
    log(`加了一个受保护网站（现在共 ${C.sites.length} 个）`)   // 不写是哪个：问题报告会带上日志
    return { added: true, pattern, sites: [...C.sites] }
  })
}

async function removeProtectedSite(input) {
  let base
  try { base = baseOf(normalizeSitePattern(input)) } catch { base = null }
  await ready('STORAGE_UNAVAILABLE')
  return serial(async () => {
    const next = C.sites.filter((x) => x !== input && baseOf(x) !== base)
    if (next.length === C.sites.length) return { removed: false, sites: [...C.sites] }
    await save(next)
    log(`移掉了一个受保护网站（现在共 ${C.sites.length} 个）`)
    return { removed: true, sites: [...C.sites] }
  })
}

/**
 * 有人绕过我们直接改了存储（扩展里的内容脚本也摸得到 storage.local）：改回去。
 * 我们自己存盘时 C.sites 先改好了，回调里一比就知道是不是自己。
 * 清单还没读到时什么都不做：既不把这次写入当真，也不拿内存里的空清单去盖掉存储。
 */
function onStorageChanged(changes, area) {
  if (area !== 'local' || !changes || !('protectedSites' in changes)) return
  if (!C.loaded) return
  const now = sanitizeList(changes.protectedSites.newValue)
  if (now.length === C.sites.length && now.every((x, i) => x === C.sites[i])) return
  log('受保护网站清单被外部改动，已恢复')
  chrome.storage.local.set({ protectedSites: [...C.sites] }).catch(() => {})
}

// ── 放行凭证 ────────────────────────────────────────────────────────────────

/** 标签页 id → 放行记账用的键：没给 / 给的不是整数都记在 NO_TAB 下 */
function tabKey(tabId) {
  if (tabId == null || tabId === '') return NO_TAB
  const n = Number(tabId)
  return Number.isInteger(n) ? n : NO_TAB
}

function hasGrant(tabId, origin) {
  const m = C.grants.get(tabId)
  const until = m && m.get(origin)
  if (!until) return false
  if (until > Date.now()) return true
  m.delete(origin)
  return false
}

function grant(tabId, origin) {
  if (!C.grants.has(tabId)) C.grants.set(tabId, new Map())
  C.grants.get(tabId).set(origin, Date.now() + CONFIRM_LIMITS.grantMs)
}

/**
 * 同步判断：这个标签页现在能不能碰这个网址。清单没读到 → 不能；清单空 / 不是受保护网站 → 能；
 * 否则看这个标签页 + origin 有没有放行。不弹窗：要问用户用 ensureUrlAllowed。
 */
function isUrlAllowed(tabId, url) {
  if (!C.loaded) return false
  if (!C.sites.length) return true
  if (!matchesProtectedSite(url)) return true
  return hasGrant(Number(tabId), originOf(url))   // 没给 tabId（undefined → NaN）一律不放；null → 0 号（open 开新页的放行）
}

/**
 * 解绑 / 用户放开 / 标签页关了 / 调试器被断开：这个标签页的放行全作废，
 * 正在等的确认也按拒绝收掉（别让用户放开的同时，旧确认窗被点了放行又落到这个标签页上）。
 */
function revokeTabGrants(tabId, reason = 'detached') {
  const id = Number(tabId)
  C.grants.delete(id)
  for (const entry of [...C.pending.values()]) if (entry.tabId === id) settle(entry, false, reason)
  for (const k of [...C.denied.keys()]) if (k.startsWith(`${id}|`)) C.denied.delete(k)
}

/** 放行全作废；给了 reason（暂停）的话，正在等的确认也一律按拒绝收掉 */
function revokeAllGrants(reason) {
  C.grants.clear()
  if (reason) for (const entry of [...C.pending.values()]) settle(entry, false, reason)
}

// ── 确认窗 ──────────────────────────────────────────────────────────────────

function randomHex(bytes = 16) {
  const a = new Uint8Array(bytes)
  crypto.getRandomValues(a)
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('')
}

const clip = (v, n) => (v == null ? '' : String(v).slice(0, n))

function settle(entry, allow, reason) {
  if (entry.settled) return false
  entry.settled = true
  clearTimeout(entry.timer)
  C.pending.delete(entry.id)
  if (C.byKey.get(entry.key) === entry) C.byKey.delete(entry.key)
  if (allow) grant(entry.tabId, entry.origin)
  else if (reason === 'denied') C.denied.set(entry.key, Date.now() + CONFIRM_LIMITS.cooldownMs)
  if (entry.windowId != null) Promise.resolve().then(() => chrome.windows.remove(entry.windowId)).catch(() => {})
  log(`受保护网站确认：${allow ? '用户放行' : `没放行（${reason}）`}`)
  entry.resolve({ allow, reason, host: entry.host })
  return true
}

async function openWindow(entry) {
  try {
    const w = await chrome.windows.create({
      url: chrome.runtime.getURL('confirm.html?id=' + entry.id), type: 'popup', width: 420, height: 340, focused: true,
    })
    const id = w && w.id != null ? w.id : null
    if (entry.settled) { if (id != null) Promise.resolve().then(() => chrome.windows.remove(id)).catch(() => {}); return }
    entry.windowId = id
  } catch (e) {
    log('确认窗打不开:', String((e && e.message) || e))
    settle(entry, false, 'noWindow')
  }
}

/**
 * ctx.pageOrigins：开窗时这个标签页所在的 origin（含正在去的）。等确认期间标签页换到别的 origin，
 * 这个确认就按拒绝收掉（onTabUpdated）：用户看到的是旧页面，放行不能落到新页面上。
 */
function askUser(ctx) {
  const key = `${ctx.tabId}|${ctx.origin}`
  const cool = C.denied.get(key)
  if (cool && cool > Date.now()) return Promise.resolve({ allow: false, reason: 'recent', host: ctx.host })
  if (cool) C.denied.delete(key)
  const same = C.byKey.get(key)
  if (same) return same.promise
  const now = Date.now()
  const entry = {
    id: crypto.randomUUID(), nonce: randomHex(), key, tabId: ctx.tabId, origin: ctx.origin, host: ctx.host,
    pattern: ctx.pattern, title: clip(ctx.title, 200), op: clip(ctx.op, 40),
    tool: clip(ctx.client && ctx.client.tool, 40), hint: clip(ctx.client && ctx.client.hint, 120),
    pageOrigins: new Set(ctx.pageOrigins || []),
    at: now, expires: now + CONFIRM_LIMITS.timeoutMs, windowId: null, settled: false,
  }
  entry.promise = new Promise((r) => { entry.resolve = r })
  C.pending.set(entry.id, entry)
  C.byKey.set(key, entry)
  entry.timer = setTimeout(() => settle(entry, false, 'timeout'), CONFIRM_LIMITS.timeoutMs)
  openWindow(entry)
  return entry.promise
}

const DENY_WHY = {
  denied: '用户拒绝在受保护网站 %h 上执行操作',
  recent: '用户刚拒绝过在受保护网站 %h 上操作（半分钟内不再弹窗问），先别重试',
  timeout: '受保护网站 %h 的确认窗一分钟没人点，已按拒绝处理',
  closed: '用户关掉了受保护网站 %h 的确认窗，已按拒绝处理',
  paused: '用户暂停了浏览器控制，受保护网站 %h 的确认已取消',
  tabClosed: '标签页关掉了，受保护网站 %h 的确认已取消',
  noWindow: '受保护网站 %h 的确认窗打不开，已按拒绝处理',
  navigated: '等确认期间标签页换了页面，受保护网站 %h 的确认已取消，这次没做',
  detached: '标签页被放开 / 解绑了，受保护网站 %h 的确认已取消',
}
const deniedError = (r) => new Error(`USER_DENIED_SENSITIVE ${(DENY_WHY[r.reason] || DENY_WHY.denied).replace('%h', r.host || '')}`)

const CROSS_FRAME_OPS = new Set([
  'act', 'dragGesture', 'waitCondition', 'snapshotScan',
  'shot', 'shotMarked', 'screencast', 'recordStart', 'recordClip',
  'frameSnapshot', 'frameTexts', 'frameLocate', 'frameSetField', 'frameSelect',
])
const isCrossFrameOp = (op, args = {}) =>
  CROSS_FRAME_OPS.has(op) || (op === 'cdp' && /^(?:Page\.captureScreenshot|Page\.startScreencast)$/.test(String(args?.method || '')))

const addOrigin = (set, url) => { const o = url ? originOf(url) : ''; if (o) set.add(o) }

/** 标签页里所有子帧（含跨站 iframe）的网址；返回 { ok, urls }，API 缺失 / 空结果 / 超时 / 报错一律 ok=false */
async function probeFrameUrls(tabId) {
  if (!chrome.scripting?.executeScript) return { ok: false, urls: [] }
  let timer
  try {
    const run = Promise.resolve(chrome.scripting.executeScript({
      target: { tabId, allFrames: true }, injectImmediately: true, func: () => location.href,
    })).then((res) => ({ ok: true, res }), () => ({ ok: false, res: [] }))
    const out = await Promise.race([run, new Promise((r) => { timer = setTimeout(() => r({ ok: false, res: [] }), CONFIRM_LIMITS.framesMs) })])
    if (!out.ok || !Array.isArray(out.res) || !out.res.length) return { ok: false, urls: [] }
    if (out.res.some((x) => !x || typeof x.result !== 'string' || !x.result)) return { ok: false, urls: [] }
    const urls = out.res.map((x) => x.result)
    return { ok: true, urls }
  } catch {
    return { ok: false, urls: [] }
  } finally { clearTimeout(timer) }
}

async function frameUrls(tabId, fresh = false, attempt = 0) {
  // Detached tabs have no CDP invalidation stream. Never reuse their observations.
  if (!S.attached.has(tabId)) return probeFrameUrls(tabId)
  const prior = C.frameCache.get(tabId)
  // fresh 也可以搭正在进行的那次：查的途中框架一变，这一条就被删掉重查，不会拿到旧的。
  // 各查各的反而会互相顶掉，几个请求一起来时把正常页面误判成「无法核实」
  if (prior && (prior.running || (!fresh && prior.expires > Date.now()))) return prior.promise
  const entry = { expires: Date.now() + 1000, running: true }
  C.frameCache.set(tabId, entry)
  entry.promise = probeFrameUrls(tabId).then(result => {
    entry.running = false
    if (C.frameCache.get(tabId) !== entry) {
      return attempt < 1 ? frameUrls(tabId, true, attempt + 1) : { ok: false, urls: [] }
    }
    if (!result.ok) C.frameCache.delete(tabId)
    return result
  })
  return entry.promise
}

/** 清单非空时检查该标签页全部框架（含跨进程 OOPIF）是否均允许访问；无法核实时 fail-closed 返回 false */
async function areAllFramesAllowed(tabId, autoObserve = false, fresh = false) {
  if (!hasProtectedSites()) return true
  const id = Number(tabId)
  if (!Number.isInteger(id)) return false
  const probed = await frameUrls(id, fresh)
  if (!probed.ok) return false
  return probed.urls.every(u => autoObserve ? !matchesProtectedSite(u) && isUrlAllowed(id, u) : isUrlAllowed(id, u))
}

/** 这个操作会碰到哪些网址：标签页现在的（和正在去的）地址、它的所有子帧，加上 nav / cdp / 新操作参数里指着的地址 */
async function targetsOf(op, args, tabId) {
  const urls = new Set()
  const pageOrigins = new Set()
  let title = ''
  const add = (v) => { if (typeof v === 'string' && v) urls.add(v) }
  if (Number.isInteger(tabId)) {
    try {
      const t = await chrome.tabs.get(tabId)
      for (const u of [t.url, t.pendingUrl]) if (u) { urls.add(u); addOrigin(pageOrigins, u) }
      title = t.title || ''
    } catch {}
    if (C.sites.length) {
      const probed = await frameUrls(tabId)
      if (!probed.ok && isCrossFrameOp(op, args)) {
        throw new Error('USER_DENIED_SENSITIVE 无法核实页面内嵌框架的来源，出于安全已拒绝操作')
      }
      for (const u of probed.urls) add(u)
    }
  }
  add(args.url)
  add(args.frameUrl)
  if (op === 'cdp' && args.params && typeof args.params === 'object') {
    for (const [k, v] of Object.entries(args.params)) {
      if (/url$/i.test(k)) add(v)
      else if (/urls$/i.test(k) && Array.isArray(v)) v.forEach(add)
    }
  }
  return { urls: [...urls], title, pageOrigins }
}

/**
 * 用户点了放行、真正动手之前再看一眼标签页：换了 origin（和开窗时不一样），或者现在停在受保护网站（含子帧）上却没有放行，
 * 这次就不做 —— 用户放行的是旧页面，不能落到新页面上。strict=false 时只看换没换 origin。
 */
async function recheck(tabId, pageOrigins, host, strict = true, op = '', args = {}) {
  let t
  try { t = await chrome.tabs.get(tabId) } catch { throw deniedError({ reason: 'tabClosed', host }) }
  for (const u of [t.url, t.pendingUrl]) {
    if (!u) continue
    const o = originOf(u)
    if (!pageOrigins.has(o) || (strict && matchesProtectedSite(u) && !hasGrant(tabId, o)))
      throw deniedError({ reason: 'navigated', host })
  }
  if (strict && C.sites.length && isCrossFrameOp(op, args)) {
    const probed = await frameUrls(tabId, true)
    if (!probed.ok) throw new Error('USER_DENIED_SENSITIVE 放行后无法复核内嵌框架来源，本次操作已取消')
    for (const u of probed.urls) {
      if (matchesProtectedSite(u) && !hasGrant(tabId, originOf(u)))
        throw deniedError({ reason: 'navigated', host: hostOf(u) || host })
    }
  }
}

/** dispatch 的前置闸门：清单空着就什么都不做 */
async function gate({ op, args = {}, client } = {}) {
  if (op === 'detach' || op === 'close') {
    if (args.tabId != null) revokeTabGrants(args.tabId, op === 'close' ? 'tabClosed' : 'detached')
    return
  }
  // 每个请求前先把清单读到（读到过就是现成的，不花时间）：后面的操作里 hasProtectedSites / isUrlAllowed 才准
  await loadProtectedSites()
  if (!GATED_OPS.has(op)) return
  if (op === 'snapshotScan' && args.autoObserve === true) return   // silent read is checked before and after scanning
  await ready()
  if (!C.sites.length || S.paused) return   // 暂停了交给后面的暂停检查直接拒，不弹窗
  const tabId = args.tabId != null && args.tabId !== '' ? Number(args.tabId) : null
  const key = tabKey(tabId)
  const { urls, title, pageOrigins } = await targetsOf(op, args, tabId)
  const t0 = Date.now()
  let asked = ''
  const newlyGranted = []
  for (const url of urls) {
    const pattern = matchesProtectedSite(url)
    if (!pattern) continue
    const origin = originOf(url)
    if (hasGrant(key, origin)) continue
    asked = hostOf(url)
    const r = await askUser({ tabId: key, origin, host: asked, pattern, title, op, client, pageOrigins })
    if (!r.allow) throw deniedError(r)
    newlyGranted.push(origin)
  }
  if (!asked) return
  if (key !== NO_TAB) {
    try {
      await recheck(key, pageOrigins, asked, true, op, args)
    } catch (e) {
      const m = C.grants.get(key)
      if (m) for (const o of newlyGranted) m.delete(o)
      throw e
    }
  }
  // 用户点得比这次请求的时限还晚：DSH 那头早就报超时走了，别再替它补做这个动作（放行已记下，重试就能过）
  if (Number.isFinite(args.timeoutMs) && Date.now() - t0 >= args.timeoutMs - 300)
    throw new Error(`CONFIRM_LATE 用户已放行受保护网站（15 分钟内有效），但这次请求已经超时，请直接重试`)
}

/**
 * 给别的 sw/ 模块用：操作进行到一半才知道要碰哪个网址（网络响应、跳转后的地址……）时调用。
 * 清单读不到 → 拒绝；不是受保护网站 / 已放行 → 直接过；否则弹确认窗问用户，不放行就抛 USER_DENIED_SENSITIVE。
 */
async function ensureUrlAllowed(tabId, url, { op = '', client = null, title = '' } = {}) {
  await ready()
  if (!C.sites.length) return
  const pattern = matchesProtectedSite(url)
  if (!pattern) return
  const key = tabKey(tabId)
  const origin = originOf(url)
  if (hasGrant(key, origin)) return
  const host = hostOf(url)
  if (S.paused) throw deniedError({ reason: 'paused', host })
  const pageOrigins = new Set()
  if (key !== NO_TAB) {
    try {
      const t = await chrome.tabs.get(key)
      for (const u of [t.url, t.pendingUrl]) addOrigin(pageOrigins, u)
      if (!title) title = t.title || ''
    } catch {}
  }
  const r = await askUser({ tabId: key, origin, host, pattern, title, op, client, pageOrigins })
  if (!r.allow) throw deniedError(r)
  if (key !== NO_TAB && pageOrigins.size) await recheck(key, pageOrigins, host, false)
}

// ── 给 popup-api.js 的确认窗接口 ─────────────────────────────────────────────

/** 确认窗要显示的东西；不给 id 时列出所有在等的（不带 nonce） */
function getPendingConfirm(id) {
  const view = (e, withNonce) => ({
    id: e.id, ...(withNonce && { nonce: e.nonce }), host: e.host, origin: e.origin, pattern: e.pattern,
    title: e.title, op: e.op, tool: e.tool, hint: e.hint, at: e.at, expires: e.expires, now: Date.now(),
    grantMinutes: Math.round(CONFIRM_LIMITS.grantMs / 60_000),
  })
  if (id === undefined) return [...C.pending.values()].map((e) => view(e, false))
  const e = C.pending.get(String(id))
  return e ? view(e, true) : null
}

/**
 * 确认窗点了按钮。id、nonce 都要对；从标签页（确认窗）发来的，还得正是那个确认窗所在的窗口 ——
 * 窗口 id 还没记下（窗口刚建好、回调还没回来）时一律不认，免得抢在前面被别处决定。
 * 只有 allow === true 才算放行。
 */
function resolveConfirmation({ id, nonce, allow } = {}, sender) {
  const entry = C.pending.get(String(id))
  if (!entry || typeof nonce !== 'string' || nonce !== entry.nonce) return { ok: false, expired: true }
  if (sender && sender.tab && (entry.windowId == null || sender.tab.windowId !== entry.windowId)) return { ok: false, expired: true }
  const yes = allow === true
  settle(entry, yes, yes ? 'allowed' : 'denied')
  return { ok: true, allowed: yes }
}

// ── 标签页 / 窗口 / 调试器事件 ───────────────────────────────────────────────

function onTabUpdated(tabId, change) {
  if (change?.status === 'loading') {
    clearRecentSecrets(tabId)
    clearClosedSecretsUnverified(tabId)
    clearActionSecrets(tabId)
  } else if (change?.url) {
    clearRecentSecrets(tabId)
    clearClosedSecretsUnverified(tabId, originOf(change.url))
  }
  if (!change?.url) return
  C.frameCache.delete(tabId)
  const now = originOf(change.url)
  const m = C.grants.get(tabId)
  if (m) for (const o of [...m.keys()]) if (o !== now) m.delete(o)   // 离开了那个 origin：放行作废
  // 等确认期间换到了别的 origin：用户看到的那一页已经不在了，确认按拒绝收掉、关窗
  for (const entry of [...C.pending.values()]) {
    if (entry.tabId === tabId && entry.pageOrigins.size && !entry.pageOrigins.has(now)) settle(entry, false, 'navigated')
  }
}

function onTabRemoved(tabId) {
  C.frameCache.delete(tabId)
  clearRecentSecrets(tabId)
  clearClosedSecretsUnverified(tabId)
  clearActionSecrets(tabId)
  revokeTabGrants(tabId, 'tabClosed')
}

function onWindowRemoved(windowId) {
  for (const entry of [...C.pending.values()]) if (entry.windowId === windowId) settle(entry, false, 'closed')
}

/** 调试器断开：空闲自动断开（idle）不算解绑，放行留着；别的（主动解绑、用户点掉调试提示条、标签页没了……）一律作废 */
function onDebuggerDetached(tabId, reason) {
  C.frameCache.delete(tabId)
  if (reason === 'idle') return
  revokeTabGrants(tabId, reason === 'target_closed' ? 'tabClosed' : 'detached')
}

function listen(target, fn) {
  if (!target || typeof target.addListener !== 'function') return
  target.addListener(fn)
  C.listeners.push(() => target.removeListener && target.removeListener(fn))
}

function initConfirm() {
  if (C.unhook) return
  restoreProtectedSites()
  C.unhook = subscribe(S.preHooks, gate)
  C.listeners.push(subscribe(S.cdpEvents, (src, method) => {
    if (['Page.frameAttached', 'Page.frameNavigated', 'Page.frameDetached', 'Page.navigatedWithinDocument'].includes(method)) C.frameCache.delete(src.tabId)
  }))
  C.listeners.push(subscribe(S.tabDetached, onDebuggerDetached))
  listen(chrome.tabs && chrome.tabs.onUpdated, onTabUpdated)
  listen(chrome.tabs && chrome.tabs.onRemoved, onTabRemoved)
  listen(chrome.windows && chrome.windows.onRemoved, onWindowRemoved)
  listen(chrome.storage && chrome.storage.onChanged, onStorageChanged)
}

/** 测试用：摘掉闸门和监听，清空内存里的一切 */
function resetConfirm() {
  if (C.unhook) C.unhook()
  for (const off of C.listeners) off()
  for (const entry of C.pending.values()) clearTimeout(entry.timer)
  Object.assign(C, fresh())
}

export {
  CONFIRM_LIMITS, GATED_OPS, initConfirm, restoreProtectedSites, loadProtectedSites, getProtectedSites,
  addProtectedSite, removeProtectedSite, resolveConfirmation, getPendingConfirm, matchesProtectedSite,
  normalizeSitePattern, revokeTabGrants, revokeAllGrants, resetConfirm,
  hasProtectedSites, isUrlAllowed, ensureUrlAllowed, areAllFramesAllowed,
}

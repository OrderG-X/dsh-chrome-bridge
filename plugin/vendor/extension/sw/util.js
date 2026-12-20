import { ACTIVITY_MAX, QUIET_CDP, QUIET_OPS, S } from './state.js'

function localTime(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function log(...args) {
  const line = localTime() + ' ' + args.map(a =>
    typeof a === 'string' ? a : (() => { try { return JSON.stringify(a) } catch { return String(a) } })()
  ).join(' ')
  S.LOG.push(line)
  if (S.LOG.length > 400) S.LOG.shift()
  console.log(line)
}

/** 把 CDP 的英文报错翻成人能用的提示 */
function friendly(e) {
  const m = String((e && e.message) || e)
  // 我们自己的报错（开头一个大写记号，插件按它换成各语言的话）原样过：FILE_ACCESS_OFF 里带着 chrome://extensions 地址
  if (/^(FILE_ACCESS_OFF|NO_FILE_CHOOSER|MULTI_NOT_ALLOWED|USER_PICKED|FOLDER_INPUT) /.test(m)) return e
  if (m.includes('chrome://') || m.includes('Cannot access a chrome')) {
    return new Error('这个标签页是 chrome:// 内部页，浏览器禁止注入。用 cb tabs 挑一个 http/https 的标签页')
  }
  if (m.includes('No tab with id')) return new Error('标签页已经不存在了（可能被关掉了）')
  if (m.includes('Another debugger is already attached') || m.includes('Cannot attach')) {
    return new Error('这个标签页被别的调试器占着（多半是 DevTools 开着）——关掉 DevTools 再试')
  }
  if (m.includes('Detached while handling command') || m.includes('Debugger is not attached')) {
    return new Error('这个标签页空闲被断开了（或页面刚导航过）——直接重试即可，会自动重连')
  }
  if (m.includes('Cannot find context with specified id')) return new Error('页面刚跳转过，执行上下文没了——重试一次')
  if (m.includes('No dialog is showing')) return new Error('当前没有弹窗挡着（可能被 Chrome 推迟到标签页获得焦点时才弹）')
  return e instanceof Error ? e : new Error(m)
}

/**
 * 这个网址是不是扩展页面：只看协议头（不分大小写）。URL 解析会吃掉的东西先去掉再比：
 * 任何位置的 tab / 换行，开头的空白和控制字符。网址别处（查询串之类）出现 chrome-extension: 不算。
 */
const isExtUrl = (v) => typeof v === 'string' &&
  /^chrome-extension:/i.test(v.replace(/[\t\n\r]/g, '').replace(/^[\x00-\x20]+/, ''))

/** 受控标签页里，扩展自己的页面（弹窗被当成网页打开时）不算数 */
const controlledCount = () => S.attached.size

function clientKey(c) {
  if (!c) return 'cli'
  const kind = c.kind || 'dsh'
  return c.session ? `${kind}:${c.session}` : `${kind}:pid${c.pid || '?'}`
}

function track(client, op, args, result, error, ms) {
  if (QUIET_OPS.has(op)) return
  if (op === 'open' && isExtUrl(args.url)) return
  // CDP 的原始报错是一段 JSON（{"code":-32000,"message":"…"}），弹窗里只留 message
  if (error && error.trim().startsWith('{')) {
    try { error = JSON.parse(error).message || error } catch {}
  }
  if (op === 'cdp' && QUIET_CDP.has(args.method)) return
  const now = Date.now()
  const key = clientKey(client)
  let s = S.SESSIONS.get(key)
  if (!s) {
    s = { key, kind: client ? client.kind || 'dsh' : 'cli', session: (client && client.session) || null,
      pid: (client && client.pid) || null, first: now, last: 0, ops: 0, errors: 0, tabs: new Set() }
    S.SESSIONS.set(key, s)
  }
  s.last = now
  s.ops++
  if (error) s.errors++
  const tabId = args.tabId != null ? Number(args.tabId) : result && result.tabId != null ? Number(result.tabId) : null
  if (tabId != null) {
    if (op === 'close') s.tabs.delete(tabId)
    else s.tabs.add(tabId)
  }

  const call = client && client.call
  const prev = call ? S.ACTIVITY.find((a) => a.call === call) : null
  if (prev) {
    prev.last = now
    prev.ops++
    prev.ms += ms
    if (tabId != null && prev.tabId == null) prev.tabId = tabId
    if (error) { prev.ok = false; prev.error = error }
    return
  }
  S.ACTIVITY.push({
    at: now, last: now, key, call: call || null, tool: (client && client.tool) || null,
    hint: (client && client.hint) || '', op: op === 'cdp' ? `cdp:${args.method}` : op,
    tabId, ok: !error, error: error || undefined, ms, ops: 1,
  })
  if (S.ACTIVITY.length > ACTIVITY_MAX) S.ACTIVITY.shift()
}

/** 工具栏图标角标：受控标签页数；暂停 ⏸；宿主断了 ! */
function updateBadge() {
  try {
    const n = controlledCount()
    let text = n ? String(n) : ''
    let color = '#4D6BFE'
    if (S.paused) { text = '⏸'; color = '#B7791F' } else if (S.activeHandoff) { text = '✋'; color = '#B7791F' } else if (!S.port) { text = '!'; color = '#E5484D' }
    chrome.action.setBadgeText({ text })
    chrome.action.setBadgeBackgroundColor({ color })
    if (chrome.action.setBadgeTextColor) chrome.action.setBadgeTextColor({ color: '#FFFFFF' })
  } catch {}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// URL canonicalizes IPv4 aliases and bracketed IPv6 literals before this check.
function localHostname(hostname) {
  let host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '')
  if (!host) return true
  if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`
  if (host.startsWith('[')) {
    const inner = host.slice(1, -1)
    const mapped4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(inner)
    if (mapped4) return localHostname(mapped4[1])
    const mappedHex = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(inner)
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16), lo = parseInt(mappedHex[2], 16)
      return localHostname(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`)
    }
    return !/^[23][0-9a-f]{3}:/.test(inner) || /^(2002:|2001:0*:)/.test(inner)
  }
  if (host === '168.63.129.16') return true
  if (!host.includes('.') || /(?:^|\.)(?:localhost|local|internal|lan|home\.arpa|nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me|vcap\.me)$/.test(host)) return true
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false
  const [a, b] = host.split('.').map(Number)
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
}

function checkPath(path, allowHidden = false) {
  if (typeof path !== 'string' || path.includes('\0') || path.split(/[\\/]/).some(s => allowHidden ? s === '.' || s === '..' : s.startsWith('.')) ||
      !(/^(?:\/|[a-z]:[\\/]|\\\\[^\\])/i.test(path))) throw new Error('路径无效：需要绝对路径，禁止不安全路径段和空字节')
}

function timeLeft(deadline) {
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new Error('操作超时')
  return remaining
}

async function within(promise, ms, message) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), Math.max(0, ms))
    })])
  } finally { clearTimeout(timer) }
}

function subscribe(listeners, fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

// Chrome delivers each listener independently, including when another listener fails.
function notify(listeners, ...args) {
  for (const fn of [...listeners]) {
    try { Promise.resolve(fn(...args)).catch(e => log(String(e))) }
    catch (e) { log(String(e)) }
  }
}

export {
  log, friendly, isExtUrl, controlledCount, clientKey, track, updateBadge, sleep, localHostname,
  checkPath, timeLeft, within, subscribe, notify,
}

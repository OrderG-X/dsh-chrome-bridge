/**
 * Browser Bridge —— DSH 宿主插件
 *
 * 把 `cb` 那套能力变成 DSH 的原生工具：模型直接调 browser_*，不经过 bash。
 *
 * 传输层刻意做得很薄：插件只是个 Unix socket 客户端，说的协议和 `cb` CLI 完全一样，
 * 所以两边共用同一个宿主/扩展，不存在第二份实现。
 *
 *   DSH 工具 → socket → 宿主 → 原生消息 → Chrome 扩展 → chrome.debugger → CDP
 */

import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { AsyncLocalStorage } from 'node:async_hooks'
import { installImageGuard } from './image-guard.js'
import { ensureInstalled, installHint, assistInstall, paths, extensionId, hostProbe } from './setup.js'
import { snapshot, locate, focusShadow, elementBox, selectInPage, frameTexts, readStructured, setField, scrollElement } from './refs.js'
import { consoleLog, networkLog, responseBody, clearLogs } from './devtools.js'
import { historyNav, requireExtensionOp, waitForExtension, waitUntil } from './nav.js'
import { PANEL_ROUTE, panelHandler } from './panel.js'
import { drag } from './drag.js'
import { download, downloadsDir, humanSize } from './download.js'
import { createT, setLocale, DEFAULT_LOCALE, normalizeLocale } from './i18n/index.js'

/**
 * 这里刻意不 import 任何外部包——不碰 `@deepseek-ai/dsh-tools`。
 *
 * 原因：profile 上下文里那个包解析不到（裸 node 实测 ERR_MODULE_NOT_FOUND），
 * 一旦解析失败，整个插件模块加载失败、行直接挂掉，而且错误只留在 app 进程里，
 * 外面完全看不到。所以工具对象在这里按 dsh-tools 的产出形状手搓：
 *   parameters —— 属性表编译成 JSON Schema（等价 parameterSchemaSpecToJsonSchema）
 *   output     —— { schema, render }，schema 直接写成 JSON Schema
 */

// socket / token / 日志都在只有当前用户进得去的 /tmp/dsh-bridge-<uid>/（和宿主、cb 同一个约定）：
// /tmp 人人可写，固定文件名会被别的用户抢先占位，或者用软链接把写入引到别处。
// Windows：目录是 %TEMP%\dsh-bridge（本来就只属于当前用户）；没有 Unix socket，宿主每次起一个
// 随机名字的命名管道，名字写在 token 文件第二行
const WIN = process.platform === 'win32'
const UID = typeof process.getuid === 'function' ? process.getuid() : null
const DIR = process.env.DSH_BRIDGE_DIR || (WIN ? path.join(os.tmpdir(), 'dsh-bridge') : `/tmp/dsh-bridge-${UID ?? 'user'}`)
const TOKEN_FILE = process.env.DSH_BRIDGE_TOKEN || path.join(DIR, 'dsh-bridge.token')
const FIXED_SOCK = process.env.DSH_BRIDGE_SOCK || (WIN ? null : path.join(DIR, 'dsh-bridge.sock'))

function tokenLines() {
  try { return fs.readFileSync(TOKEN_FILE, 'utf8').split('\n').map((l) => l.trim()) } catch { return [] }
}
/** 宿主在听的地址（Windows 上每次启动都换） */
function hostSock() { return FIXED_SOCK || tokenLines()[1] || null }
/** 宿主起没起：socket 文件在不在；Windows 看 token 文件里有没有管道名（宿主退出时会删掉） */
function hostUp() { const s = hostSock(); return Boolean(s) && (WIN || fs.existsSync(s)) }
const TRACE = path.join(DIR, 'plugin.log')
const { O_WRONLY, O_CREAT, O_APPEND, O_EXCL, O_NOFOLLOW } = fs.constants

/** 目录必须是自己的真目录（不是软链接）、别人进不去：不然连上的可能是别人摆的假宿主 */
function checkDir(dir) {
  const st = fs.lstatSync(dir)
  if (!st.isDirectory() || (!WIN && ((UID !== null && st.uid !== UID) || (st.mode & 0o077)))) {
    throw new Error(t('err.dirNotOwned', { dir }))
  }
}

let traceOk = null
function trace(line) {
  try {
    if (traceOk === null) {
      traceOk = false
      try { fs.mkdirSync(DIR, { mode: 0o700 }) } catch {}
      checkDir(DIR)
      traceOk = true
    }
    if (traceOk) {
      fs.appendFileSync(TRACE, `${new Date().toISOString()} ${line}\n`, { flag: O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW, mode: 0o600 })
    }
  } catch {}
}

/** 属性表 → JSON Schema：{ [name]: { type, required?, description?, ... } } */
function specToJsonSchema(spec) {
  const properties = {}
  const required = []
  for (const [key, node] of Object.entries(spec)) {
    const { required: isRequired, ...rest } = node
    properties[key] = rest
    if (isRequired) required.push(key)
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}) }
}

/**
 * 每次工具调用的「名片」：哪个 DSH 会话、哪个工具、大概在干嘛。随每个请求带给扩展，
 * 扩展弹窗靠它把操作归到会话下面、把一次工具调用的多个底层操作合成一条「最近动作」。
 * 用 AsyncLocalStorage 传，工具代码里一层层的 call() 不用改签名。
 */
const callInfo = new AsyncLocalStorage()
const BASE_CLIENT = { kind: 'dsh', pid: process.pid }

/** DSH 没有正式文档说 exec 里有什么，几个可能的位置都试一下；拿不到就按进程算一个会话 */
function sessionOf(exec) {
  const a = exec && exec.agent
  const v = (exec && exec.sessionId) || (a && (a.sessionId || (a.session && a.session.id) || a.id))
  return typeof v === 'string' || typeof v === 'number' ? String(v) : null
}

let execProbed = false
function probeExec(exec) {
  if (execProbed || !exec) return
  execProbed = true
  try {
    const a = exec.agent
    trace(`exec 键: ${Object.keys(exec).join(',')}｜agent 键: ${a ? Object.keys(a).join(',') : '-'}`)
  } catch {}
}

const short = (v, n = 40) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim()
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}

/** 一眼看得懂的一句话：「[3]」「「加载完成」」「back」「https://…」 */
function hintOf(name, a = {}) {
  const el = (p = '') => {
    const ref = a[p ? `${p}Ref` : 'ref']
    if (ref !== undefined && ref !== null) return `[${ref}]`
    const sel = a[p ? `${p}Selector` : 'selector']
    if (sel) return short(sel, 30)
    const text = a[p ? `${p}Text` : 'text']
    if (text) return t('res.hint.quoted', { text: short(text, 20) })
    const x = a[p ? `${p}X` : 'x']
    const y = a[p ? `${p}Y` : 'y']
    return x !== undefined && y !== undefined ? `(${x}, ${y})` : ''
  }
  switch (name) {
    case 'browser_tabs': return [a.action, short(a.url || a.query || '', 40)].filter(Boolean).join(' ')
    case 'browser_read': return [a.what, a.selector ? short(a.selector, 30) : ''].filter(Boolean).join(' ')
    case 'browser_click': return el()
    case 'browser_input':
      // 只记字数：这句会显示在扩展弹窗的「最近动作」里，打的可能是密码
      return ['type', 'fill'].includes(a.action)
        ? t('res.hint.typing', { n: String(a.text ?? a.value ?? '').length }) + (a.ref != null || a.selector ? ` → ${el()}` : '')
        : a.action === 'key' ? t('res.hint.key', { key: a.key || '' })
          : `${a.action} ${el()}`.trim()
    case 'browser_fill': return t('res.hint.fields', { n: a.fields?.length || 0 })
    case 'browser_nav': return (a.action && a.action !== 'go') ? a.action : short(a.url, 50)
    case 'browser_screenshot': return a.mode === 'element' ? t('res.hint.element', { el: el() }) : a.mode || ''
    case 'browser_eval': return short(a.expression, 40)
    case 'browser_handoff': return short(a.reason, 50)
    case 'browser_wait':
      if (a.newTab) return t('res.hint.newTab', { url: short(a.url, 30) }).trim()
      if (a.responseUrl) return t('res.hint.response', { url: short(a.responseUrl, 30) })
      if (a.network === 'idle') return t('res.wait.networkIdleHint')
      return (
        (a.gone ? t('res.hint.waitGone') : '') +
        (a.text
          ? t('res.hint.quoted', { text: short(a.text, 20) })
          : a.url ? t('res.hint.url', { url: short(a.url, 30) }) : short(a.selector, 30))
      )
    case 'browser_dialog': return a.action || ''
    case 'browser_drag': return `${el('from')} → ${el('to')}`
    case 'browser_download': return a.ref !== undefined && a.ref !== null ? `[${a.ref}]` : short(a.selector || a.url || '', 50)
    case 'browser_devtools': return [a.action, a.level && a.level !== 'all' ? a.level : '', a.filter ? t('res.hint.quoted', { text: short(a.filter, 16) }) : ''].filter(Boolean).join(' ')
    default: return ''
  }
}

/** 等价于 dsh-tools 的 defineTool（只用它的产出形状，不依赖它） */
function defineTool(options) {
  return {
    name: options.name,
    description: options.description,
    parameters: specToJsonSchema(options.parameters),
    output: { schema: options.output.schema, render: options.output.render },
    ...(options.presentCall ? { presentCall: options.presentCall } : {}),
    execute(args, exec) {
      probeExec(exec)
      let hint = ''
      try { hint = hintOf(options.name, args || {}) } catch {}
      const info = {
        ...BASE_CLIENT,
        session: sessionOf(exec),
        tool: options.name,
        call: (exec && exec.callId) || crypto.randomUUID(),
        hint,
      }
      return callInfo.run(info, () => options.execute(args, exec))
    },
  }
}

export const name = 'browser-bridge'
export const inject = ['tools']

/**
 * 工具描述 / 参数说明 / 报错文案的当前语言。apply 里按 config.locale 换掉；
 * 模块级的报错（call、resolveTab、uploadable 这些）也用同一个 t。
 * 默认 zh：没配 locale 的安装行为和以前逐字一致。
 */
let t = createT(DEFAULT_LOCALE)

/**
 * 第一次发现宿主连不上时，做一次「引导」：把扩展目录塞进剪贴板、后台打开
 * chrome://extensions（见 setup.js 的 assistInstall）。每个进程只做一次。
 * 那一下点选替不了 —— Chrome 137+ 没有 --load-extension —— 但至少让用户不用自己去翻目录、找页面。
 * 宿主连得上就算装好（不管扩展是解压的还是商店的），这里根本不会被调到。
 */
let aided = false
function firstAid() {
  if (aided) return ''
  aided = true
  try {
    if (hostUp()) return ''
    const r = assistInstall()
    const notes = []
    if (r.opened) notes.push(t('hint.extOpened', { store: r.store ? t('hint.extOpenedStore') : '' }))
    if (r.clipboard) notes.push(t('hint.copied', { how: WIN ? t('hint.copiedWin') : t('hint.copiedMac') }))
    return notes.length ? t('hint.notes', { notes: notes.join(t('hint.notesSep')) }) : ''
  } catch {
    return ''
  }
}

/** 报错时带上「还差哪一步」——宿主和 native 注册已由 setup.js 自动装好。 */
const HINT = () => installHint() + firstAid()

// ── 与宿主通话 ──────────────────────────────────────────────────────────────

/**
 * 一次请求一个连接，协议是换行分隔的 JSON（和 cb CLI 完全一致）。
 * quiet：后台自己问的（不是用户/模型要做的事）——出错不带「还差哪一步」，那里面会去打开扩展页、改剪贴板。
 */
function call(op, args = {}, timeoutMs = 60000, quiet = false) {
  const hint = () => (quiet ? '' : HINT())
  return new Promise((resolve, reject) => {
    const SOCK = hostSock()
    if (!hostUp()) {
      return reject(new Error(t('err.bridgeDown', { sock: SOCK || TOKEN_FILE, hint: hint() })))
    }
    try { checkDir(WIN ? DIR : path.dirname(SOCK)) } catch (e) { return reject(e) }
    const token = tokenLines()[0] || null
    const id = crypto.randomUUID()
    const sock = net.connect(SOCK)
    let acc = ''
    let done = false
    let timer = null
    const finish = (fn, v) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { sock.destroy() } catch {}
      fn(v)
    }
    sock.setEncoding('utf8')
    const client = callInfo.getStore() || BASE_CLIENT
    // timeoutMs 也带给宿主：它按这个等扩展，不再一律 45 秒（等元素、截图这类慢操作以前必定被它掐掉）
    sock.on('connect', () => sock.write(JSON.stringify({ token, id, op, args, client, timeoutMs }) + '\n'))
    sock.on('data', (d) => {
      acc += d
      const i = acc.indexOf('\n')
      if (i < 0) return
      let msg
      try { msg = JSON.parse(acc.slice(0, i)) } catch { return finish(reject, new Error(t('err.badJson'))) }
      if (msg.ok) return finish(resolve, msg.result)
      const message = String(msg.error || t('err.unknownHostError'))
      if (message.startsWith('USER_ACTIVE ')) {
        const error = new Error(t('err.userActive'))
        error.code = 'USER_ACTIVE'
        return finish(reject, error)
      }
      const disconnected = /扩展未连接|扩展.{0,12}(?:没装|未装|被停用)|extension.{0,20}(?:not connected|not installed|disabled)/i
      const hostTimeout = /扩展 (\d+ms) 没回|CDP .+? (\d+) 秒没回应/i.exec(message)
      const error = hostTimeout
        ? t('err.timeout', { ms: hostTimeout[1] || `${Number(hostTimeout[2]) * 1000}ms` })
        : message + (disconnected.test(message) ? hint() : '')
      const failure = new Error(error)
      if (hostTimeout?.[1]) failure.code = 'EXTENSION_TIMEOUT'
      finish(reject, failure)
    })
    sock.on('error', (e) => {
      const message = e.code === 'ECONNREFUSED' ? t('err.staleSocket')
        : ['ECONNRESET', 'EPIPE'].includes(e.code) ? t('err.closed')
          : t('err.connect', { message: e.message, hint: hint() })
      finish(reject, new Error(message))
    })
    sock.on('close', () => finish(reject, new Error(t('err.closed'))))
    timer = setTimeout(() => finish(reject, new Error(t('err.timeout', { ms: `${timeoutMs}ms` }))), timeoutMs)
  })
}

/**
 * 每个会话「正在用的标签页」：它自己打开的，或者它点名操作过的。不传 tab 时就接着用它；
 * 一个都没有就报错 —— 绝不默认去动用户正在看的标签页（以前省略等于 active：模型没传 tab，
 * 就把用户正在编辑的页面跳走了）。明确传 "active" 照旧：那是模型按用户的话有意要动当前页。
 */
const SESSION_TTL = 24 * 60 * 60_000
const CHOOSER_TTL = 10 * 60_000
const MAP_LIMIT = 256

function pruneEntries(map, ttl) {
  const cutoff = Date.now() - ttl
  for (const [key, entry] of map) {
    if (entry.at >= cutoff && map.size <= MAP_LIMIT) break
    map.delete(key)
  }
}

function remember(map, key, value, ttl) {
  map.delete(key)
  map.set(key, { value, at: Date.now() })
  pruneEntries(map, ttl)
}

const currentTab = new Map()
const sessionKey = () => (callInfo.getStore() || {}).session || 'default'
const rememberTab = (id) => remember(currentTab, sessionKey(), Number(id), SESSION_TTL)

/** 标签页关掉了：谁正在用它，谁就忘掉它 */
function forgetTab(id) {
  for (const [key, entry] of currentTab) if (entry.value === Number(id)) currentTab.delete(key)
  for (const key of chooserIds.keys()) if (key.endsWith(`:${Number(id)}`)) chooserIds.delete(key)
}

/**
 * 用户正在看的那一页。窗口不止一个时每个窗口都有一个 active：先挑用户最后在用的窗口里的，
 * 再挑不在 DSH 干活窗口里的。老扩展不给 focused / agentWindow，就退回第一个 active（以前的做法）。
 */
function userTab(tabs) {
  return tabs.find((tb) => tb.active && tb.focused) ||
    tabs.find((tb) => tb.active && !tb.agentWindow) ||
    tabs.find((tb) => tb.active)
}

async function resolveTab(tab) {
  if (tab !== undefined && tab !== null && tab !== '') {
    if (String(tab) === 'active') {
      const active = userTab(await call('tabs'))
      if (!active) throw new Error(t('err.noActiveTab'))
      rememberTab(active.id)
      return active.id
    }
    const id = Number(tab)
    if (!Number.isInteger(id)) throw new Error(t('err.badTab', { tab }))
    rememberTab(id)
    return id
  }
  pruneEntries(currentTab, SESSION_TTL)
  const key = sessionKey()
  const entry = currentTab.get(key)
  if (entry) {
    const id = entry.value
    const exists = (await call('tabs')).some((tb) => tb.id === id)
    if (currentTab.get(key) === entry) {
      if (exists) rememberTab(id)
      else currentTab.delete(key)
    }
    if (exists) return id
  }
  throw new Error(t('err.noTab'))
}

/**
 * 后台标签页（或者 Chrome 窗口被别的窗口挡住）时页面是 hidden，CDP 发的鼠标/键盘事件
 * 会被直接丢掉——工具照样回「已点击」，其实什么都没发生（实测：3 次点击 0 次生效）。
 * 打开焦点模拟后事件就能送达（Playwright 对每个页面都这么做）。
 * 空闲断开调试会话会清掉它，所以每次动手前补一下，本地一个来回，很便宜。
 */
async function emulateFocus(tabId) {
  try {
    await call('cdp', { tabId, method: 'Emulation.setFocusEmulationEnabled', params: { enabled: true } })
  } catch (e) {
    if (e.code === 'USER_ACTIVE') throw e
    trace(`焦点模拟失败（忽略）: ${e && e.message}`)
  }
}

/**
 * 换目录之前的宿主只在 /tmp/dsh-bridge.sock 听：插件升级后它要是还活着，新插件就找不到宿主。
 * 只要那个 socket 确实是自己的，就请它让扩展重载一次 —— 扩展重连时 Chrome 会拉起新宿主（新目录）。
 * 只发 reload，不发别的。
 */
function nudgeLegacyHost() {
  if (WIN) return
  try {
    const legacy = '/tmp/dsh-bridge.sock'
    const tokenFile = '/tmp/dsh-bridge.token'
    const st = fs.lstatSync(legacy)
    const tk = fs.lstatSync(tokenFile)
    if (!st.isSocket() || !tk.isFile() || (UID !== null && (st.uid !== UID || tk.uid !== UID))) return
    const token = fs.readFileSync(tokenFile, 'utf8').trim()
    const s = net.connect(legacy)
    s.on('connect', () => s.end(JSON.stringify({ token, id: crypto.randomUUID(), op: 'reload', args: {} }) + '\n'))
    s.on('error', () => {})
    setTimeout(() => s.destroy(), 3000).unref()
    trace('旧宿主还在老地方听：已请扩展重载，换成新宿主')
  } catch {}
}

/**
 * 扩展是「已解压」加载的：setup 把新文件拷进扩展目录后，Chrome 不会自己重载，跑的还是旧代码。
 * 所以插件启动时对一下版本号，对不上就让扩展自己 chrome.runtime.reload()（一秒内带着新代码回来）。
 *
 * 只管解压版（ID 和 ~/dsh-bridge-extension 推导出来的一致）。商店版的代码由商店自己更新，
 * reload 只会白白掐断宿主一下；而商店版本号常常落后本地，不跳过就会每次启动都重载。
 */
let extVersion
let versionProbe
let lastVersionProbe = 0
function checkExtensionVersion() {
  if (versionProbe) return versionProbe
  lastVersionProbe = Date.now()
  versionProbe = call('version', {}, 1200, true).then((r) => {
    extVersion = r?.version
    return r || {}
  }).catch(() => ({})).finally(() => { versionProbe = undefined })
  return versionProbe
}

function hasBuiltinCursor() {
  if (!/^\d+(?:\.\d+){2,3}$/.test(extVersion || '')) return false
  const [major, minor] = extVersion.split('.').map(Number)
  return major > 1 || (major === 1 && minor >= 16)
}

async function cursorReady() {
  if (versionProbe) await versionProbe
  else if (!extVersion && Date.now() - lastVersionProbe > 2000) await checkExtensionVersion()
}

async function refreshExtension() {
  if (!hostUp()) {
    if (!process.env.DSH_BRIDGE_SOCK) nudgeLegacyHost()
    return
  }
  const { version, id } = await checkExtensionVersion()
  if (!version) return
  let want, localId
  try {
    const manifestFile = path.join(paths().extDir, 'manifest.json')
    want = JSON.parse(fs.readFileSync(manifestFile, 'utf8')).version
    localId = extensionId(manifestFile)
  } catch {
    return
  }
  try {
    if (id && id !== localId) {
      trace(`扩展 ${version}（${id}）不是本地解压版，不重载`)
      return
    }
    if (version === want) return
    await call('reload', {}, 5000)
    extVersion = undefined
    lastVersionProbe = 0
    trace(`扩展 ${version} → ${want}：已让它重载`)
  } catch (e) {
    trace(`检查扩展版本失败（忽略）: ${e && e.message}`)
  }
}

/** 页内光标脚本：点东西时让用户看得见。读不到就静默降级。 */
let cursorCache
function cursorScript() {
  if (cursorCache !== undefined) return cursorCache
  // 先用插件自带的那份：版本跟插件走，别的安装脚本往 ~/.dsh/chrome-cursor 里写了旧版也不受影响
  const candidates = [
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'vendor/in-page-cursor.js'),
    path.join(os.homedir(), '.dsh/chrome-cursor/in-page-cursor.js'), // setup.js 落盘的位置（cb 命令行也读它）
  ]
  cursorCache = ''
  for (const file of candidates) {
    try { cursorCache = fs.readFileSync(file, 'utf8'); break } catch {}
  }
  return cursorCache
}
const withCursor = (extra = {}) => {
  const script = hasBuiltinCursor() ? null : cursorScript()
  return script ? { ...extra, script } : extra
}

const lastActionAt = new Map()
function markAction(tabId) {
  lastActionAt.delete(tabId)
  lastActionAt.set(tabId, Date.now())
  if (lastActionAt.size > 256) lastActionAt.delete(lastActionAt.keys().next().value)
}

const ACTION_STATE_JS = `(() => {
  const live = [];
  for (const el of document.querySelectorAll('[role="alert"], [aria-live="assertive"], [aria-live="polite"]')) {
    const style = getComputedStyle(el);
    if (!el.getClientRects().length || style.visibility !== 'visible' || style.opacity === '0' ||
        el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) continue;
    const text = (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
    if (text && !live.includes(text)) live.push(text);
    if (live.length >= 30) break;
  }
  return { url: location.href, title: document.title, live };
})()`

async function actionState(tabId) {
  try {
    return (await call('eval', { tabId, expression: ACTION_STATE_JS, userGesture: false }, 850, true)).value
  } catch {}
}

async function actionReceipt(tabId, before, result) {
  try {
    const [after, info] = await Promise.all([
      actionState(tabId),
      call('info', { tabId }, 850, true).catch(() => null),
    ])
    const lines = []
    const page = after?.url !== undefined ? after : result?.url !== undefined ? result : info
    if (before && page?.url !== undefined && (page.url !== before.url || page.title !== before.title)) {
      lines.push(`→ ${[short(page.title, 100), short(page.url, 250)].filter(Boolean).join(' ')}`)
    }
    if (result?.openedTabs?.length) {
      const tabs = result.openedTabs.slice(0, 4).map((tb) => `[${tb.tabId ?? tb.id}] ${short(tb.url, 120)}`)
      if (result.openedTabs.length > tabs.length) tabs.push(`+${result.openedTabs.length - tabs.length}`)
      lines.push(t('res.action.tabs', { tabs: tabs.join(' · ') }))
    }
    const notes = []
    if (result?.occluded) {
      const { tag, text } = result.occluded
      notes.push(t('res.action.occluded', { target: [short(tag, 30), short(text, 80)].filter(Boolean).join(' ') || '—' }))
    }
    const dialog = result?.pendingDialog ?? info?.pendingDialog
    if (dialog) notes.push(t('res.action.dialog', { type: short(dialog.type), message: short(dialog.message, 120) }))
    if (Array.isArray(before?.live) && Array.isArray(after?.live)) {
      const update = after.live.find((text) => !before.live.includes(text))
      if (update) notes.push(t('res.action.live', { text: short(update, 120) }))
    }
    if (notes.length) lines.push(notes.join(' · '))
    return lines.length ? '\n' + lines.join('\n') : ''
  } catch {
    return ''
  }
}

const pageContent = (text) => `${t('res.pageUntrusted')}\n${text}`

const clip = (s, n = 6000) => (s.length > n ? s.slice(0, n) + t('res.read.truncated', { n: s.length }) : s)

/** DSH 的会话投影服务（读会话现在的工作目录用）；apply 里 inject 到了才有 */
let projections = null

/**
 * 会话现在的工作目录：先看 DSH 的 workingDirectory 投影（会话里切过目录就是新的），没有再用会话头里
 * 建会话时的目录。都拿不到返回空串。写法同 dsh-video-preview 的 sessionCwd。
 */
function sessionCwd(exec) {
  const session = exec && exec.agent && exec.agent.session
  let cwd
  try {
    cwd = projections && session && projections.stateOf(session, 'workingDirectory')
  } catch { /* 没装这个投影 */ }
  if (typeof cwd !== 'string' || !cwd) cwd = session && session.header && session.header.cwd
  return typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : ''
}

/**
 * 点击 / 按键让页面要选文件时，扩展已把系统的选文件窗口拦下、回一个 id。记在「会话 + 标签页」名下：
 * 之后这个会话 upload 不给目标就带着它去，别的会话拿不到（不会把文件塞进人家刚点开的框）。
 */
const chooserIds = new Map()
const chooserKey = (tabId) => `${sessionKey()}:${Number(tabId)}`

/** 点击 / 按键回话后面补的那句。老扩展不回 fileChooser，就什么也不加 */
function chooserNote(r, tabId) {
  const c = r && r.fileChooser
  if (!c) return ''
  if (c.unsupported) return '\n' + t('note.fileChooserUnsupported')
  if (c.folder) return '\n' + t('note.fileChooserFolder')
  remember(chooserIds, chooserKey(tabId), c.id, CHOOSER_TTL)
  return '\n' + t('note.fileChooser', { multi: c.mode === 'selectMultiple' ? t('note.fileChooserMulti') : '' })
}

/**
 * upload 的报错换成说得清的话：
 *   没开「允许访问文件网址」：新扩展报 FILE_ACCESS_OFF（带详情页地址），老扩展只回 CDP 的一句 Not allowed（issue #7）
 *   单选框给了多个文件 / 页面没在等选文件 / 用户自己已经选好 / 选文件夹的框（新扩展的记号）
 *   不给目标时老扩展的参数错（它不认这种用法）→ 还是「要 ref 或 selector」
 * 别的错原样抛。
 */
function uploadError(e, noTarget) {
  const msg = String(e && e.message || e)
  if (/FILE_ACCESS_OFF|Not allowed/.test(msg)) {
    const url = (/chrome:\/\/extensions\/\?id=[a-p]{32}/.exec(msg) || [])[0] || 'chrome://extensions'
    return new Error(t('err.fileAccessOff', { url }))
  }
  if (msg.includes('MULTI_NOT_ALLOWED')) return new Error(t('err.uploadSingle'))
  if (msg.includes('NO_FILE_CHOOSER')) return new Error(t('err.uploadNoChooser'))
  if (msg.includes('USER_PICKED')) return new Error(t('err.uploadUserPicked'))
  if (msg.includes('FOLDER_INPUT')) return new Error(t('err.uploadFolder'))
  if (noTarget && /params\.selector|mandatory field|Invalid parameters|没找到文件输入框/.test(msg)) return new Error(t('err.uploadNeedsTarget'))
  return e
}

/**
 * upload 能塞进网页的文件：只限会话工作目录、系统临时目录下的普通文件，路径里任何一段以 . 开头
 * （~/.ssh、.env 这类隐藏目录/文件）都不行。按 realpath 判断，软链接绕不过去；交给扩展的也是 realpath。
 */
function uploadable(files, cwd) {
  const roots = [cwd, os.tmpdir(), '/tmp'].filter(Boolean)
    .map((d) => { try { return fs.realpathSync(d) } catch { return null } }).filter(Boolean)
  const hidden = (p) => p.split(path.sep).some((seg) => seg.startsWith('.'))
  return files.map((f) => {
    const raw = String(f)
    if (!path.isAbsolute(raw) && !cwd) throw new Error(t('err.uploadAbs', { path: raw }))
    const abs = path.resolve(cwd || '/', raw)
    let real
    try { real = fs.realpathSync(abs) } catch { throw new Error(t('err.uploadMissing', { path: raw })) }
    if (hidden(abs) || hidden(real)) throw new Error(t('err.uploadHidden', { path: raw }))
    if (!roots.some((r) => real.startsWith(r + path.sep))) {
      throw new Error(cwd ? t('err.uploadOutsideCwd', { cwd, path: raw }) : t('err.uploadOutside', { path: raw }))
    }
    if (!fs.statSync(real).isFile()) throw new Error(t('err.uploadNotFile', { path: raw }))
    return real
  })
}

/** browser_wait 最多等多久：再长就该换个思路（或者分几次等），别把一次工具调用挂几分钟 */
const WAIT_MAX_MS = 120_000

// ── 工具通用外壳 ────────────────────────────────────────────────────────────

const textOutput = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
  render: (_args, value) => [{ type: 'text', text: value.text }],
}

const present = (key, toolName) => (args) => ({
  card: 'generic', title: t('card.' + key), subtitle: hintOf(toolName, args) || undefined, kind: 'other', rawInput: args,
})

// ── 截图：把图直接给模型看 ──────────────────────────────────────────────────

/** render 是同步的，所以 execute 把附件引用存在这里，render 取出来用。 */
const shotRefs = new Map()

function cleanOldShots() {
  const dir = os.tmpdir()
  const cutoff = Date.now() - SESSION_TTL
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/^dsh-shot-.*\.(?:png|jpg)$/.test(name)) continue
      const file = path.join(dir, name)
      try {
        const stat = fs.lstatSync(file)
        if (stat.isFile() && (UID === null || stat.uid === UID) && stat.mtimeMs < cutoff) fs.unlinkSync(file)
      } catch {}
    }
  } catch {}
}

export function apply(ctx, config) {
  // 工具描述是写进模型上下文的那一层，注册那一刻就得是最终语言：
  // config.locale 给 en / ru，缺省或认不出就是 zh（见 i18n/index.js）。
  t = setLocale(config && config.locale)
  trace(`apply 被调用（locale: ${normalizeLocale(config && config.locale)}）`)

  // 一次性安装：宿主 + native 注册自动落地，用户只剩把扩展装进 Chrome（加载已解压，或商店装）
  try {
    // Windows 换旧宿主前问一下占着管道的宿主（DSH 和 cb 只连它）：是不是那个旧宿主、手上有没有活（见 hostProbe）。
    // 悄悄问：问不到不能去打开扩展页、改剪贴板
    const probe = hostProbe(() => call('status', {}, 5000, true))
    const s = ensureInstalled({ log: trace, probe })
    trace(s.ok ? `setup:${s.changed ? '已落盘' : '已是最新'} ext=${s.extId}` : `setup 跳过: ${s.reason}`)
  } catch (e) {
    trace(`setup 异常（忽略）: ${e && e.message}`)
  }
  refreshExtension()
  cleanOldShots()

  // DSH 插件页里的设置卡（client.js）靠这条路由拿状态、按开关。webServer 是可选的：
  // 没有网页端的 profile（headless）里就不挂，工具照常注册。
  // 挂不上也只是设置页没数据，绝不能连累工具注册
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (sub) => {
        if (!sub || typeof sub.effect !== 'function' || !sub.webServer) return
        sub.effect(() => sub.webServer.register({
          kind: 'exact',
          path: PANEL_ROUTE,
          handler: panelHandler({ call, sock: hostUp, origin: () => sub.webServer.getOrigin(), trace }),
        }), 'chrome-bridge: settings panel route')
        trace(`设置页路由已挂上 ${PANEL_ROUTE}`)
      })
    }
  } catch (e) {
    trace(`设置页路由没挂上（忽略）: ${e && e.message}`)
  }

  // 会话投影：upload 只放行会话工作目录（和系统临时目录）下的文件，要靠它读工作目录。
  // 可选的：拿不到就退回会话头里的目录。别直接读 ctx.sessionProjections：没写进 inject 的服务，
  // DSH（cordis）会直接抛「cannot get property without inject」，整个 apply 就断了
  projections = null
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['sessionProjections'], (sub) => { if (sub && sub.sessionProjections) projections = sub.sessionProjections })
    }
  } catch (e) {
    trace(`会话投影没拿到（upload 按会话头里的目录算）: ${e && e.message}`)
  }

  // 好几处参数说明共用这两段，按当前语言取一次
  const TAB = t('param.tab')
  const REF = t('param.ref')

  const tools = [
    // ── 标签页 ──────────────────────────────────────────────────────────────
    defineTool({
      name: 'browser_tabs',
      description: t('tool.tabs.desc'),
      parameters: {
        action: {
          type: 'string', required: true, enum: ['list', 'find', 'open', 'close', 'activate'],
          description: t('tool.tabs.action'),
        },
        query: { type: 'string', description: t('tool.tabs.query') },
        url: { type: 'string', description: t('tool.tabs.url') },
        tab: { type: 'string', description: t('tool.tabs.tab') },
      },
      output: textOutput,
      presentCall: present('tabs', 'browser_tabs'),
      async execute(args) {
        switch (args.action) {
          case 'list': {
            const tabs = await call('tabs')
            const mine = userTab(tabs)
            const lines = tabs.map((tb) =>
              `${tb === mine ? '*' : ' '} ${String(tb.id).padStart(5)} ${(tb.title || '').slice(0, 50)} — ${tb.url.slice(0, 80)}${tb.agentWindow ? t('res.tabs.agentWindow') : ''}`)
            const text = lines.join('\n') || t('res.tabs.empty')
            return { text: lines.length ? `${text}\n${t('res.tabs.footnote')}` : text }
          }
          case 'find': {
            const q = String(args.query || '').toLowerCase()
            const tabs = (await call('tabs')).filter((tb) =>
              (tb.title || '').toLowerCase().includes(q) || (tb.url || '').toLowerCase().includes(q))
            return {
              text:
                tabs.map((tb) => `${String(tb.id).padStart(5)} ${tb.title} — ${tb.url}`).join('\n') ||
                t('res.tabs.noMatch'),
            }
          }
          case 'open': {
            if (!args.url) throw new Error(t('err.openNeedsUrl'))
            const r = await call('open', { url: args.url })
            rememberTab(r.tabId)
            const where = r.window === 'agent' ? t('res.tabs.agentHint') : t('res.tabs.background')
            return { text: t('res.tabs.opened', { id: r.tabId, where, url: r.url }) }
          }
          case 'close': {
            const tabId = await resolveTab(args.tab)
            await call('close', { tabId })
            forgetTab(tabId)
            return { text: t('res.tabs.closed', { id: tabId }) }
          }
          case 'activate': {
            const tabId = await resolveTab(args.tab)
            await call('activate', { tabId })
            return { text: t('res.tabs.activated', { id: tabId }) }
          }
          default:
            throw new Error(t('err.unknownAction', { action: args.action }))
        }
      },
    }),

    // ── 读页面 ──────────────────────────────────────────────────────────────
    defineTool({
      name: 'browser_read',
      description: t('tool.read.desc'),
      parameters: {
        what: { type: 'string', required: true, enum: ['snapshot', 'text', 'html', 'markdown', 'table', 'attr', 'info'], description: t('tool.read.what') },
        tab: { type: 'string', description: TAB },
        selector: { type: 'string', description: t('tool.read.selector') },
        name: { type: 'string', description: t('tool.read.name') },
        limit: { type: 'integer', minimum: 1, description: t('tool.read.limit') },
        scope: { type: 'string', enum: ['all', 'viewport'], description: t('tool.read.scope') },
        diff: { type: 'boolean', description: t('tool.read.diff') },
        query: { type: 'string', description: t('tool.read.query') },
        cursor: { type: 'integer', minimum: 0, description: t('tool.read.cursor') },
      },
      output: textOutput,
      presentCall: present('read', 'browser_read'),
      async execute(args) {
        const tabId = await resolveTab(args.tab)
        const limit = Math.max(1, Number(args.limit) || (args.what === 'snapshot' ? 300 : 6000))
        switch (args.what) {
          case 'snapshot': {
            const text = await snapshot(call, tabId, {
              selector: args.selector || undefined,
              scope: args.scope,
              diff: args.diff,
              query: args.query,
              cursor: Math.max(0, Number(args.cursor) || 0),
              limit,
            })
            return { text: pageContent(text) }
          }
          case 'text': {
            const r = await call('text', { tabId, selector: args.selector || undefined, limit })
            let text = r.text || ''
            // 整页读时把同源 iframe 里的字接在后面（innerText 不含框架内容）；跨站的给一行提示
            if (!args.selector) {
              for (const f of await frameTexts(call, tabId).catch(() => [])) {
                text += f.cross
                  ? t('res.read.iframeCross', { src: f.src })
                  : f.text ? `\n\n[iframe] ${f.src}\n${f.text}` : ''
              }
            }
            return { text: pageContent(clip(text.trim(), limit) || t('res.read.noText')) }
          }
          case 'html': {
            const r = await call('html', { tabId, selector: args.selector || 'body', limit })
            return { text: pageContent(clip(r.html, limit)) }
          }
          case 'markdown':
          case 'table': {
            const text = await readStructured(call, tabId, { what: args.what, selector: args.selector, limit })
            return { text: pageContent(clip(text, limit) || t('res.read.noText')) }
          }
          case 'attr': {
            if (!args.selector || !args.name) throw new Error(t('err.attrNeeds'))
            const r = await call('attr', { tabId, selector: args.selector, name: args.name })
            return { text: r.value === null ? t('res.read.noAttr') : String(r.value) }
          }
          case 'info': {
            const r = await call('info', { tabId })
            const v = r.viewport
              ? t('res.read.viewport', {
                  w: r.viewport.w,
                  h: r.viewport.h,
                  scrollYpx: `${r.viewport.scrollY}px`,
                })
              : ''
            const d = r.pendingDialog
              ? t('res.read.dialog', {
                  type: r.pendingDialog.type,
                  message: r.pendingDialog.message,
                })
              : ''
            return { text: `${r.title}\n${r.url}${v}${d}` }
          }
          default:
            throw new Error(t('err.unknownWhat', { what: args.what }))
        }
      },
    }),

    // ── 点击 ────────────────────────────────────────────────────────────────
    defineTool({
      name: 'browser_click',
      description: t('tool.click.desc'),
      parameters: {
        tab: { type: 'string', description: TAB },
        ref: { type: 'integer', description: REF },
        selector: { type: 'string', description: t('tool.click.selector') },
        text: { type: 'string', description: t('tool.click.text') },
        x: { type: 'integer', description: t('tool.click.x') },
        y: { type: 'integer', description: t('tool.click.y') },
        count: { type: 'integer', description: t('tool.click.count') },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: t('tool.click.button') },
      },
      output: textOutput,
      presentCall: present('click', 'browser_click'),
      async execute(args) {
        const tabId = await resolveTab(args.tab)
        markAction(tabId)
        await cursorReady()
        await emulateFocus(tabId)
        const count = Number(args.count || 1)
        const options = { tabId, clickCount: count, button: args.button, ...withCursor(), chooser: true }
        const before = await actionState(tabId)
        const done = async (text, r) => ({ text: text + chooserNote(r, tabId) + await actionReceipt(tabId, before, r) })
        if (args.ref != null) {
          const legacyPoint = !hasBuiltinCursor() && (count > 1 || (args.button && args.button !== 'left'))
          const el = await locate(call, tabId, args.ref, { wantPoint: legacyPoint })
          const r = el.selector && !legacyPoint
            ? await call('clickEl', { ...options, selector: el.selector })
            : await call('click', { ...options, x: el.x, y: el.y })
          const target = r.target || el
          const details = { ref: args.ref, tag: target.tag, text: target.text, x: r.x, y: r.y, count }
          return done(count > 1 ? t('res.click.atRefCount', details) : t('res.click.atRef', details), r)
        }
        if (args.selector || args.text) {
          const r = args.selector
            ? await call('clickEl', { ...options, selector: args.selector })
            : await call('clickText', { ...options, text: args.text, exact: false })
          return done(t('res.click.byTag', { tag: r.target.tag, text: r.target.text, x: r.x, y: r.y }), r)
        }
        if (args.x !== undefined && args.y !== undefined) {
          const r = await call('click', { ...options, x: Number(args.x), y: Number(args.y) })
          return done(t('res.click.atCoords', { x: r.x, y: r.y }), r)
        }
        throw new Error(t('err.clickNeeds'))
      },
    }),

    // ── 输入 ────────────────────────────────────────────────────────────────
    defineTool({
      name: 'browser_input',
      description: t('tool.input.desc'),
      parameters: {
        action: {
          type: 'string', required: true, enum: ['type', 'fill', 'check', 'key', 'select', 'upload', 'focus', 'hover', 'scroll'],
          description: t('tool.input.action'),
        },
        tab: { type: 'string', description: TAB },
        text: { type: 'string', description: t('tool.input.text') },
        ref: { type: 'integer', description: t('tool.input.ref', { ref: REF }) },
        selector: { type: 'string', description: t('tool.input.selector') },
        key: { type: 'string', description: t('tool.input.key') },
        value: { type: 'string', description: t('tool.input.value') },
        checked: { type: 'boolean', description: t('tool.input.checked') },
        files: { type: 'array', items: { type: 'string' }, description: t('tool.input.files') },
        dy: { type: 'integer', description: t('tool.input.dy') },
        dx: { type: 'integer', description: t('tool.input.dx') },
        x: { type: 'integer', description: t('tool.input.x') },
        y: { type: 'integer', description: t('tool.input.y') },
      },
      output: textOutput,
      presentCall: present('input', 'browser_input'),
      async execute(args, exec) {
        const tabId = await resolveTab(args.tab)
        markAction(tabId)
        if (args.action === 'type' || args.action === 'hover') await cursorReady()
        if (args.action !== 'scroll') await emulateFocus(tabId)
        const before = ['type', 'fill', 'check', 'key', 'select'].includes(args.action) ? await actionState(tabId) : undefined
        const done = async (text, result) => ({ text: text + await actionReceipt(tabId, before, result) })
        // 有编号就先把它换成选择器；shadow DOM / iframe 里的元素换不成，下面各自按坐标/页内处理
        const hasRef = args.ref !== undefined && args.ref !== null &&
          ['type', 'select', 'upload', 'focus', 'hover'].includes(args.action)
        const el = hasRef ? await locate(call, tabId, args.ref) : null
        const selector = el ? el.selector : args.selector
        const target = hasRef ? `[${args.ref}]` : args.selector
        const noShadow = (what) => {
          if (el && el.shadow) throw new Error(t('err.shadowUnsupported', { ref: args.ref, action: what }))
        }
        switch (args.action) {
          case 'type': {
            if (args.text === undefined) throw new Error(t('err.typeNeedsText'))
            if (el && el.shadow) {
              const clicked = await call('click', { tabId, x: el.x, y: el.y, ...withCursor() })
              const r = await call('type', { tabId, text: args.text })
              return done(t('res.input.typedAfterClick', { n: r.typed, target }), { ...clicked, ...r })
            }
            const r = await call('type', { tabId, text: args.text, selector: selector || undefined, ...withCursor() })
            const text = t('res.input.typed', { n: r.typed }) + (selector ? t('res.input.typedAfterFocus', { target }) : '')
            return done(text, r)
          }
          case 'fill':
          case 'check': {
            const { ref, action, checked } = args
            const value = args.value ?? args.text
            if (action === 'fill' && value === undefined) throw new Error(t('err.typeNeedsText'))
            if (action === 'check' && typeof checked !== 'boolean') throw new Error(t('err.checkedNeeded'))
            await setField(call, tabId, { action, ref, selector: args.selector, value, checked })
            return done(t('res.input.fieldDone', { target: ref != null ? `[${ref}]` : args.selector || t('res.input.active') }))
          }
          case 'key': {
            if (!args.key) throw new Error(t('err.keyNeedsKey'))
            const r = await call('key', { tabId, key: args.key, chooser: true })
            return done(t('res.input.pressedKey', { key: args.key }) + chooserNote(r, tabId), r)
          }
          case 'select': {
            if (!selector && !el) throw new Error(t('err.selectNeedsTarget'))
            if (args.value === undefined) throw new Error(t('err.selectNeedsValue'))
            const r = el?.shadow
              ? await selectInPage(call, tabId, args.ref, args.value)
              : await call('select', { tabId, selector, value: args.value })
            return done(t('res.input.selected', { label: r.label, value: r.value }), r)
          }
          case 'upload': {
            if (!args.files?.length) throw new Error(t('err.uploadNeedsFiles'))
            noShadow('upload')
            const files = uploadable(args.files, sessionCwd(exec))
            if (!selector && !el) {
              // 没给目标：塞给本会话刚才点击时拦下的那个选文件框（带着点击回话里的 id 去，扩展核对）
              const key = chooserKey(tabId)
              pruneEntries(chooserIds, CHOOSER_TTL)
              const used = chooserIds.get(key)
              let r
              try { r = await call('upload', { tabId, files, chooserId: used?.value }) } catch (e) { throw uploadError(e, true) }
              if (!r || !r.chooser) throw new Error(t('err.uploadNeedsTarget'))
              // 等回包时这个会话可能又点开了新框（存了新 id）：只删这次用掉的
              if (chooserIds.get(key) === used) chooserIds.delete(key)
              return { text: t('res.input.uploadedChooser', { n: r.files.length }) }
            }
            let r
            try { r = await call('upload', { tabId, selector, files }) } catch (e) { throw uploadError(e) }
            return { text: t('res.input.uploaded', { n: r.files.length, target }) }
          }
          case 'focus': {
            if (!selector && !el) throw new Error(t('err.focusNeedsTarget'))
            if (el && el.shadow) await focusShadow(call, tabId, args.ref)
            else await call('focus', { tabId, selector })
            return { text: t('res.input.focused', { target }) }
          }
          case 'hover': {
            const byPoint = el && el.shadow
            if (!selector && !byPoint && (args.x === undefined || args.y === undefined)) {
              throw new Error(t('err.hoverNeedsTarget'))
            }
            const r = await call('hover', {
              tabId,
              x: byPoint ? el.x : selector ? undefined : Number(args.x),
              y: byPoint ? el.y : selector ? undefined : Number(args.y),
              selector: byPoint ? undefined : selector || undefined,
              ...withCursor(),
            })
            return {
              text:
                t('res.input.hovered', { x: r.x, y: r.y }) +
                (r.target ? t('res.input.hoveredEl', { tag: r.target.tag, text: r.target.text }) : ''),
            }
          }
          case 'scroll': {
            if (args.ref != null || args.selector) {
              const r = await scrollElement(call, tabId, args)
              return { text: t('res.input.scrolledEl', r) }
            }
            const r = await call('scroll', { tabId, deltaY: Number(args.dy ?? 600), deltaX: Number(args.dx || 0) })
            return {
              text: t('res.input.scrolled', {
                dy: `${r.deltaY}px`,
                scrollY: r.scrollY,
                pageHeight: r.pageHeight,
              }),
            }
          }
          default:
            throw new Error(t('err.unknownAction', { action: args.action }))
        }
      },
    }),

    defineTool({
      name: 'browser_fill',
      description: t('tool.fill.desc'),
      parameters: {
        tab: { type: 'string', description: TAB },
        fields: {
          type: 'array', required: true, minItems: 1, maxItems: 30,
          description: t('tool.fill.fields'),
          items: {
            type: 'object', required: ['ref'], additionalProperties: false,
            properties: {
              ref: { type: 'integer', minimum: 1 },
              value: { type: 'string' },
              action: { type: 'string', enum: ['fill', 'select', 'check'], default: 'fill' },
              checked: { type: 'boolean' },
            },
          },
        },
        submitRef: { type: 'integer', minimum: 1, description: t('tool.fill.submitRef') },
      },
      output: textOutput,
      presentCall: present('fill', 'browser_fill'),
      async execute({ tab, fields, submitRef }) {
        const validRef = (ref) => Number.isSafeInteger(ref) && ref > 0
        if (!Array.isArray(fields) || fields.length < 1 || fields.length > 30) throw new Error(t('err.fillCount'))
        const fieldAction = (f) => f?.action ?? (typeof f?.checked === 'boolean' && f?.value === undefined ? 'check' : 'fill')
        for (const field of fields) {
          const action = fieldAction(field)
          if (!validRef(field?.ref) || !['fill', 'select', 'check'].includes(action) ||
              (action === 'check' ? typeof field.checked !== 'boolean' : typeof field.value !== 'string')) {
            throw new Error(t('err.fillField', { ref: field?.ref ?? '?' }))
          }
        }
        if (submitRef !== undefined && !validRef(submitRef)) throw new Error(t('err.refNotInt', { ref: submitRef }))

        const tabId = await resolveTab(tab)
        markAction(tabId)
        if (submitRef !== undefined) await cursorReady()
        await emulateFocus(tabId)
        const before = await actionState(tabId)
        const done = async (text, result) => ({ text: text + await actionReceipt(tabId, before, result) })
        const filled = []
        const summary = () => t('res.fill.done', { refs: filled.join(', ') || '—' })

        for (const field of fields) {
          const { ref, value, checked } = field
          const action = fieldAction(field)
          try {
            await setField(call, tabId, { ref, value, action, checked })
            filled.push(`[${ref}]`)
          } catch (error) {
            return done(summary() + '\n' + t('res.fill.stopped', { ref, reason: error.message }))
          }
        }
        if (submitRef === undefined) return done(summary())
        try {
          const el = await locate(call, tabId, submitRef)
          const r = el.selector
            ? await call('clickEl', { tabId, selector: el.selector, ...withCursor(), chooser: true })
            : await call('click', { tabId, x: el.x, y: el.y, ...withCursor(), chooser: true })
          return done(summary() + '\n' + t('res.fill.submitted', { ref: submitRef }) + chooserNote(r, tabId), r)
        } catch (error) {
          return done(summary() + '\n' + t('res.fill.submitFailed', { ref: submitRef, reason: error.message }))
        }
      },
    }),

    // ── 导航 ────────────────────────────────────────────────────────────────
    defineTool({
      name: 'browser_nav',
      description: t('tool.nav.desc'),
      parameters: {
        action: {
          type: 'string', enum: ['go', 'back', 'forward', 'reload'],
          description: t('tool.nav.action'),
        },
        url: { type: 'string', description: t('tool.nav.url') },
        tab: { type: 'string', description: TAB },
      },
      output: textOutput,
      presentCall: present('nav', 'browser_nav'),
      async execute(args) {
        const tabId = await resolveTab(args.tab)
        markAction(tabId)
        const action = args.action || 'go'
        const before = await actionState(tabId)
        if (action === 'go') {
          if (!args.url) throw new Error(t('err.navNeedsUrl'))
          const r = await call('nav', { tabId, url: args.url, wait: true }, 60000)
          const late = r.loaded === false ? t('res.nav.late') : ''
          return {
            text: t('res.nav.go', {
              url: r.url,
              title: r.title ? t('res.nav.subtitle', { title: r.title }) : '',
              late,
            }) + await actionReceipt(tabId, before, r),
          }
        }
        const r = await historyNav(call, tabId, action)
        const verb = {
          back: t('res.nav.back'),
          forward: t('res.nav.forward'),
          reload: t('res.nav.reload'),
        }[action]
        if (!verb) throw new Error(t('err.unknownAction', { action }))
        const late = r.done ? '' : t('res.nav.late')
        return {
          text: t('res.nav.history', {
            verb,
            url: r.url,
            title: r.title ? t('res.nav.subtitle', { title: r.title }) : '',
            late,
          }) + await actionReceipt(tabId, before, r),
        }
      },
    }),

    // ── 截图 ────────────────────────────────────────────────────────────────
    defineTool({
      name: 'browser_screenshot',
      description: t('tool.screenshot.desc'),
      parameters: {
        mode: { type: 'string', required: true, enum: ['viewport', 'full', 'element'], description: t('tool.screenshot.mode') },
        tab: { type: 'string', description: TAB },
        ref: { type: 'integer', description: t('tool.screenshot.ref', { ref: REF }) },
        selector: { type: 'string', description: t('tool.screenshot.selector') },
        format: { type: 'string', enum: ['jpeg', 'jpg', 'png'], description: t('tool.screenshot.format') },
        quality: { type: 'integer', minimum: 1, maximum: 100, description: t('tool.screenshot.quality') },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string' },
            token: { type: 'string' },
          },
          required: ['text', 'token'],
        },
        render: (_args, value) => {
          const blocks = [{ type: 'text', text: value.text }]
          const ref = shotRefs.get(value.token)
          if (ref) {
            shotRefs.delete(value.token)
            blocks.push({ type: 'image', attachment: ref })
          }
          return blocks
        },
      },
      presentCall: present('screenshot', 'browser_screenshot'),
      async execute(args) {
        const tabId = await resolveTab(args.tab)
        const format = String(args.format || '').toLowerCase() === 'png' ? 'png' : 'jpeg'
        const isJpeg = format === 'jpeg'
        const quality = args.quality === undefined ? 75 : Number(args.quality)
        if (isJpeg && (!Number.isInteger(quality) || quality < 1 || quality > 100)) throw new Error(t('err.shotQuality'))
        const encoding = isJpeg ? { format, quality } : { format }
        let r
        if (args.mode === 'element') {
          const hasRef = args.ref !== undefined && args.ref !== null
          if (!hasRef && !args.selector) throw new Error(t('err.shotNeedsTarget'))
          // 自己取框再直接截：扩展的 shot(selector) 取框只等 rAF，后台标签页里会卡满 15 秒
          const box = await elementBox(call, tabId, { ref: hasRef ? args.ref : undefined, selector: args.selector })
          if (!box || box.width < 1 || box.height < 1) throw new Error(t('err.shotZeroSize'))
          const capture = () => call('cdp', {
            tabId, method: 'Page.captureScreenshot', params: { ...encoding, clip: { ...box, scale: 1 } },
          }, 90000)
          // Edge 无头偶尔第一次带 clip 的截图一直不回（之后的都正常）：15 秒没回就再截一次，先发的那个结果不要了
          const first = capture()
          first.catch(() => {})
          let timer
          const late = new Promise((r) => { timer = setTimeout(r, 15000, null) })
          const shot = (await Promise.race([first, late]).finally(() => clearTimeout(timer))) || (await capture())
          const tabInfo = (await call('tabs')).find((x) => x.id === tabId)
          r = { data: shot.result.data, format, url: tabInfo && tabInfo.url, title: tabInfo && tabInfo.title }
        } else {
          r = await call('shot', { tabId, ...encoding, full: args.mode === 'full' }, 90000)
        }

        const buf = Buffer.from(r.data, 'base64')
        const where = `${r.title || ''} ${r.url || ''}`.trim()
        const note = t('res.shot.note', { mode: args.mode, size: `${Math.round(buf.length / 1024)}KB`, where })

        const attachments = ctx.get('attachments')
        if (attachments) {
          try {
            const [ref] = await attachments.saveImages([{
              data: buf,
              mediaType: isJpeg ? 'image/jpeg' : 'image/png',
              name: `page-${Date.now()}.${isJpeg ? 'jpg' : 'png'}`,
            }])
            const token = crypto.randomUUID()
            shotRefs.set(token, ref)
            if (shotRefs.size > 20) shotRefs.delete(shotRefs.keys().next().value)
            return { text: note, token }
          } catch {
            // 存不进附件库就退回文件，别让截图功能整个挂掉
          }
        }
        cleanOldShots()
        const file = path.join(os.tmpdir(), `dsh-shot-${crypto.randomUUID()}.${isJpeg ? 'jpg' : 'png'}`)
        fs.writeFileSync(file, buf, { flag: O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode: 0o600 })
        return { text: note + t('res.shot.saved', { file }), token: '' }
      },
    }),

    // ── 跑 JS ───────────────────────────────────────────────────────────────
    defineTool({
      name: 'browser_eval',
      description: t('tool.eval.desc'),
      parameters: {
        expression: { type: 'string', required: true, description: t('tool.eval.expression') },
        tab: { type: 'string', description: TAB },
      },
      output: textOutput,
      presentCall: present('eval', 'browser_eval'),
      async execute(args) {
        const tabId = await resolveTab(args.tab)
        const r = await call('eval', { tabId, expression: args.expression })
        const v = r.value
        return { text: typeof v === 'string' ? clip(v) : clip(JSON.stringify(v, null, 2) ?? 'undefined') }
      },
    }),

    // ── 等元素 ──────────────────────────────────────────────────────────────
    defineTool({
      name: 'browser_wait',
      description: t('tool.wait.desc'),
      parameters: {
        selector: { type: 'string', description: t('tool.wait.selector') },
        text: { type: 'string', description: t('tool.wait.text') },
        url: { type: 'string', description: t('tool.wait.url') },
        gone: { type: 'boolean', description: t('tool.wait.gone') },
        network: { type: 'string', enum: ['idle'], description: t('tool.wait.network') },
        responseUrl: { type: 'string', description: t('tool.wait.responseUrl') },
        newTab: { type: 'boolean', description: t('tool.wait.newTab') },
        tab: { type: 'string', description: TAB },
        timeoutMs: { type: 'integer', description: t('tool.wait.timeoutMs', { max: WAIT_MAX_MS }) },
      },
      output: textOutput,
      presentCall: present('wait', 'browser_wait'),
      async execute(args) {
        const tabId = await resolveTab(args.tab)
        const timeoutMs = Math.min(Number(args.timeoutMs || 15000), WAIT_MAX_MS)
        const has = (v) => v !== undefined && v !== null && v !== ''
        const extensionWait = args.network === 'idle' || has(args.responseUrl) || args.newTab === true
        const given = [args.selector, args.text, !args.newTab ? args.url : undefined, args.network, args.responseUrl].filter(has).length +
          Number(args.newTab === true)
        if (given !== 1 || (extensionWait && args.gone)) throw new Error(t('err.waitNeedsOne'))
        if (extensionWait) return { text: await waitForExtension(call, tabId, { ...args, timeoutMs, since: lastActionAt.get(tabId) }) }
        if (has(args.selector) && !args.gone) {
          const r = await call('waitFor', { tabId, selector: args.selector, timeoutMs, visible: true }, timeoutMs + 15000)
          return {
            text: t('res.wait.selector', {
              sel: args.selector,
              x: r.x,
              y: r.y,
              text: r.text,
              ms: `${r.waitedMs}ms`,
            }),
          }
        }
        const text = await waitUntil(call, tabId, {
          selector: has(args.selector) ? args.selector : undefined,
          text: has(args.text) ? args.text : undefined,
          url: has(args.url) ? args.url : undefined,
          gone: !!args.gone,
          timeoutMs,
        })
        return { text }
      },
    }),

    // ── 弹窗 ────────────────────────────────────────────────────────────────
    defineTool({
      name: 'browser_dialog',
      description: t('tool.dialog.desc'),
      parameters: {
        action: { type: 'string', required: true, enum: ['accept', 'dismiss'], description: t('tool.dialog.action') },
        tab: { type: 'string', description: TAB },
        text: { type: 'string', description: t('tool.dialog.text') },
      },
      output: textOutput,
      presentCall: present('dialog', 'browser_dialog'),
      async execute(args) {
        const tabId = await resolveTab(args.tab)
        const r = await call('dialog', { tabId, action: args.action, text: args.text || undefined })
        return { text: r.action === 'accept' ? t('res.dialog.accepted') : t('res.dialog.dismissed') }
      },
    }),

    // ── 拖拽 ────────────────────────────────────────────────────────────────
    defineTool({
      name: 'browser_drag',
      description: t('tool.drag.desc'),
      parameters: {
        tab: { type: 'string', description: TAB },
        fromRef: { type: 'integer', description: t('tool.drag.fromRef', { ref: REF }) },
        fromSelector: { type: 'string', description: t('tool.drag.fromSelector') },
        fromText: { type: 'string', description: t('tool.drag.fromText') },
        fromX: { type: 'integer', description: t('tool.drag.fromX') },
        fromY: { type: 'integer', description: t('tool.drag.fromY') },
        toRef: { type: 'integer', description: t('tool.drag.toRef') },
        toSelector: { type: 'string', description: t('tool.drag.toSelector') },
        toText: { type: 'string', description: t('tool.drag.toText') },
        toX: { type: 'integer', description: t('tool.drag.toX') },
        toY: { type: 'integer', description: t('tool.drag.toY') },
        steps: { type: 'integer', description: t('tool.drag.steps') },
      },
      output: textOutput,
      presentCall: present('drag', 'browser_drag'),
      async execute(args) {
        const tabId = await resolveTab(args.tab)
        const end = (p) => {
          const ref = args[`${p}Ref`]
          if (ref !== undefined && ref !== null) return { ref: Number(ref) }
          if (args[`${p}Selector`]) return { selector: args[`${p}Selector`] }
          if (args[`${p}Text`]) return { text: args[`${p}Text`] }
          const x = args[`${p}X`]
          const y = args[`${p}Y`]
          if (x !== undefined && x !== null && y !== undefined && y !== null) return { x: Number(x), y: Number(y) }
          throw new Error(t('err.dragNeedsEnd', {
            which: p === 'from' ? t('which.start') : t('which.end'),
            ref: `${p}Ref`, sel: `${p}Selector`, txt: `${p}Text`, xy: `${p}X+${p}Y`,
          }))
        }
        const from = end('from')
        const to = end('to')
        await emulateFocus(tabId)
        for (const target of [from, to]) if (target.ref != null) await locate(call, tabId, target.ref)
        await cursorReady()
        const cursorArgs = withCursor()
        const cursor = hasBuiltinCursor() || cursorArgs.script
          ? {
            move: async (x, y, o = {}) => (await call('cursor', {
              tabId, action: 'move', x: Math.round(x), y: Math.round(y), duration: o.duration, straight: o.straight, text: o.label, ...cursorArgs,
            })).duration,
            down: () => call('cursor', { tabId, action: 'down', ...cursorArgs }),
            up: () => call('cursor', { tabId, action: 'up', ...cursorArgs }),
          }
          : undefined
        return { text: await drag(call, tabId, from, to, { steps: args.steps, cursor }) }
      },
    }),

    // ── 下载 ────────────────────────────────────────────────────────────────
    defineTool({
      name: 'browser_download',
      description: t('tool.download.desc'),
      parameters: {
        ref: { type: 'integer', description: REF },
        selector: { type: 'string', description: t('tool.download.selector') },
        url: { type: 'string', description: t('tool.download.url') },
        tab: { type: 'string', description: TAB },
        filename: { type: 'string', description: t('tool.download.filename') },
        click: { type: 'boolean', description: t('tool.download.click') },
        to: { type: 'string', enum: ['downloads', 'workdir'], description: t('tool.download.to') },
      },
      output: textOutput,
      presentCall: present('download', 'browser_download'),
      async execute(args, exec) {
        const tabId = await resolveTab(args.tab)
        let dir = downloadsDir()
        if (args.to === 'workdir') {
          dir = sessionCwd(exec)
          if (!dir) throw new Error(t('err.noWorkdir'))
        }
        const r = await download(call, tabId, {
          url: args.url || undefined,
          ref: args.ref ?? undefined,
          selector: args.selector || undefined,
          filename: args.filename || undefined,
          click: args.click,
          dir,
        })
        const type = (r.type || '').split(';')[0].trim()
        const warn = (/^text\/html/i.test(type) ? t('res.dl.warnHtml') : '') +
          (r.cookieDegraded ? t('res.dl.cookieDegraded') : '')
        return {
          text: t('res.dl.done', {
            file: r.file,
            size: humanSize(r.size),
            type: type ? t('res.dl.typePart', { type }) : '',
            warn,
          }),
        }
      },
    }),

    defineTool({
      name: 'browser_handoff',
      description: t('tool.handoff.desc'),
      parameters: {
        reason: { type: 'string', required: true, description: t('tool.handoff.reason') },
        tab: { type: 'string', description: TAB },
        timeoutSec: { type: 'integer', minimum: 10, maximum: 600, default: 300, description: t('tool.handoff.timeout') },
        focus: { type: 'boolean', default: true, description: t('tool.handoff.focus') },
      },
      output: textOutput,
      presentCall: present('handoff', 'browser_handoff'),
      async execute(args) {
        if (typeof args.reason !== 'string' || !args.reason.trim()) throw new Error(t('err.handoffReason'))
        const timeoutSec = args.timeoutSec ?? 300
        if (!Number.isInteger(timeoutSec) || timeoutSec < 10 || timeoutSec > 600) throw new Error(t('err.handoffTimeout'))
        const timeoutMs = timeoutSec * 1000
        const tabId = await resolveTab(args.tab)
        let r
        try {
          r = await requireExtensionOp(call, 'handoff', {
            tabId, reason: args.reason, timeoutMs, focus: args.focus !== false,
          }, timeoutMs + 15_000, () => t('err.handoffUpgrade'))
        } catch (error) {
          // The host caps its own deadline at 600 seconds. At that limit it can
          // report the timeout before the extension finishes clearing the handoff.
          if (timeoutSec === 600 && error.code === 'EXTENSION_TIMEOUT') return { text: t('res.handoff.timeout') }
          throw error
        }
        if (!r.done) return { text: r.timedOut ? t('res.handoff.timeout') : t('res.handoff.interrupted') }
        const page = [short(r.title, 100), short(r.url, 250)].filter(Boolean).join(' ') || '—'
        return { text: t('res.handoff.done', { page }) }
      },
    }),

    // ── 调试：控制台 / 网络 ──────────────────────────────────────────────────
    defineTool({
      name: 'browser_devtools',
      description: t('tool.devtools.desc'),
      parameters: {
        action: {
          type: 'string', required: true, enum: ['console', 'network', 'response', 'clear'],
          description: t('tool.devtools.action'),
        },
        tab: { type: 'string', description: TAB },
        level: {
          type: 'string', enum: ['all', 'warning', 'error'],
          description: t('tool.devtools.level'),
        },
        filter: { type: 'string', description: t('tool.devtools.filter') },
        reload: {
          type: 'boolean',
          description: t('tool.devtools.reload'),
        },
        waitMs: { type: 'integer', minimum: 0, maximum: WAIT_MAX_MS, description: t('tool.devtools.waitMs') },
        request: { type: 'string', description: t('tool.devtools.request') },
        limit: { type: 'integer', description: t('tool.devtools.limit') },
      },
      output: textOutput,
      presentCall: present('devtools', 'browser_devtools'),
      async execute(args) {
        const tabId = await resolveTab(args.tab)
        const limit = args.limit ? Number(args.limit) : undefined
        switch (args.action) {
          case 'console':
            return { text: await consoleLog(call, tabId, { level: args.level || 'all', filter: args.filter, limit }) }
          case 'network':
            return { text: await networkLog(call, tabId, { filter: args.filter, reload: !!args.reload, waitMs: args.waitMs, limit }) }
          case 'response':
            return { text: await responseBody(call, tabId, args.request, limit) }
          case 'clear':
            return { text: await clearLogs(call, tabId) }
          default:
            throw new Error(t('err.unknownAction', { action: args.action }))
        }
      },
    }),
  ]

  for (const tool of tools) {
    try {
      ctx.tools.register(tool)
    } catch (e) {
      trace(`注册 ${tool.name} 失败: ${e && e.message}`)
      throw e
    }
  }
  trace(`已注册 ${tools.length} 个工具: ${tools.map((x) => x.name).join(', ')}`)

  // 上游报「图片太多」时卸掉最老的几张再重试（见 image-guard.js）
  installImageGuard(ctx, trace)
}

trace('模块已加载')



import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { installHint, assistInstall } from '../setup.js'
import { bridgeDir, resolveHost } from './hosts.js'
import { t } from './locale.js'

// socket / token / 日志都在只有当前用户进得去的 /tmp/dsh-bridge-<uid>/（和宿主、cb 同一个约定）：
// /tmp 人人可写，固定文件名会被别的用户抢先占位，或者用软链接把写入引到别处。
// Windows：目录是 %TEMP%\dsh-bridge（本来就只属于当前用户）；没有 Unix socket，宿主每次起一个
// 随机名字的命名管道，名字写在 token 文件第二行
const WIN = process.platform === 'win32'
const UID = typeof process.getuid === 'function' ? process.getuid() : null

let sessionHostGetter = null
let forgetClosedTab = null
let connectedHostHandler = null
let lastConnected = null
let cachedEndpoint
const ENDPOINT_TTL_MS = 1000

export function setClosedTabHandler(fn) {
  forgetClosedTab = fn
}
export function setSessionHostGetter(fn) {
  sessionHostGetter = typeof fn === 'function' ? fn : null
}
export function setConnectedHostHandler(fn) {
  connectedHostHandler = typeof fn === 'function' ? fn : null
}
export function lastConnectedEndpoint() {
  return lastConnected
}

// 统一按 host/profile、当前调用上下文（callInfo.host）、会话绑定宿主、最近聚焦宿主或旧单路径解析目标。
export function resolveEndpoint(host) {
  const store = callInfo.getStore()
  const selectedHost = host || store?.host || null
  const legacyOnly = !host && !selectedHost && Boolean(store?.legacyOnly)
  const exact = !host && !legacyOnly && Boolean(store?.host && store?.exactHost)
  const explicit = Boolean(selectedHost) || legacyOnly
  const sessionHost = !selectedHost && !legacyOnly && sessionHostGetter ? sessionHostGetter() : null
  const env = JSON.stringify([bridgeDir(), process.env.DSH_BRIDGE_SOCK, process.env.DSH_BRIDGE_TOKEN])
  const route = legacyOnly ? `legacy:only:${store?.legacyToken || ''}` : exact ? `exact:${selectedHost}` : (selectedHost || sessionHost)
  if (cachedEndpoint?.env === env && performance.now() < cachedEndpoint.until &&
      cachedEndpoint.explicit === explicit &&
      (cachedEndpoint.route === route || (!exact && route !== null && route === cachedEndpoint.endpoint.id))) {
    return cachedEndpoint.endpoint
  }
  cachedEndpoint = undefined
  const endpoint = legacyOnly
    ? resolveHost({ legacyOnly: true, legacyToken: store?.legacyToken || null })
    : exact
      ? resolveHost({ exactHost: selectedHost })
      : resolveHost({ host: selectedHost, sessionHost })
  if (typeof route !== 'object' || route === null) {
    cachedEndpoint = { route, explicit, env, endpoint, until: performance.now() + ENDPOINT_TTL_MS }
  }
  return endpoint
}

function singleEndpointUp(ep) {
  const socket = ep && ep.socket
  return Boolean(socket) && (WIN || fs.existsSync(socket))
}

/** 宿主起没起：socket 文件在不在；Windows 看 token 文件或注册表里有没有管道名（宿主退出时会删掉） */
export function hostUp(endpoint) {
  if (endpoint) return singleEndpointUp(endpoint)
  let target = null
  try { target = resolveEndpoint() } catch {
    try { target = resolveHost() } catch { return false }
  }
  for (let cur = target; cur; cur = cur.fallback) {
    if (singleEndpointUp(cur)) return true
  }
  return false
}

const { O_WRONLY, O_CREAT, O_APPEND, O_NOFOLLOW } = fs.constants

/** 目录必须是自己的真目录（不是软链接）、别人进不去：不然连上的可能是别人摆的假宿主 */
function checkDir(dir) {
  const st = fs.lstatSync(dir)
  if (!st.isDirectory() || (!WIN && ((UID !== null && st.uid !== UID) || (st.mode & 0o077)))) {
    throw new Error(t('err.dirNotOwned', { dir }))
  }
}

let traceDir = null
let traceOk = false
export function trace(line) {
  try {
    const dir = bridgeDir()
    if (traceDir !== dir) {
      traceDir = dir
      traceOk = false
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
        try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }) } catch {}
      }
      checkDir(dir)
      traceOk = true
    }
    if (traceOk) {
      const traceFile = path.join(dir, 'plugin.log')
      fs.appendFileSync(traceFile, `${new Date().toISOString()} ${line}\n`, { flag: O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW, mode: 0o600 })
    }
  } catch {}
}

/**
 * 每次工具调用的「名片」：哪个 DSH 会话、哪个工具、大概在干嘛。随每个请求带给扩展，
 * 扩展弹窗靠它把操作归到会话下面、把一次工具调用的多个底层操作合成一条「最近动作」。
 * 用 AsyncLocalStorage 传，工具代码里一层层的 call() 不用改签名。
 */
export const callInfo = new AsyncLocalStorage()
// Deliberately separate from callInfo: an AbortSignal must never go on the wire.
export const operationSignal = new AsyncLocalStorage()
export const BASE_CLIENT = { kind: 'dsh', pid: process.pid }

/**
 * 第一次发现宿主连不上时，做一次「引导」：把扩展目录塞进剪贴板、后台打开
 * chrome://extensions（见 setup.js 的 assistInstall）。每个进程只做一次。
 * 那一下点选替不了 —— Chrome 137+ 没有 --load-extension —— 但至少让用户不用自己去翻目录、找页面。
 * 宿主连得上就算装好（不管扩展是解压的还是商店的），这里根本不会被调到。
 */
let aided = false
function firstAid() {
  if (aided || process.env.DSH_BRIDGE_NO_FIRST_AID === '1' || process.env.DSH_BRIDGE_DIR || process.env.DSH_BRIDGE_SOCK || process.env.DSH_BRIDGE_TOKEN) return ''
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

/**
 * 报错时带上「还差哪一步」——宿主和 native 注册已由 setup.js 自动装好。
 * forModel：模型调工具时再补一句「先把原因告诉用户」；设置页也走 call()，那里直接给人看，不带这句。
 */
const HINT = (forModel) => installHint() + firstAid() + (forModel ? `\n${t('hint.tellUser')}` : '')

/**
 * 一次请求一个连接，协议是换行分隔的 JSON（和 cb CLI 完全一致）。
 * quiet：后台自己问的（不是用户/模型要做的事）——出错不带「还差哪一步」，那里面会去打开扩展页、改剪贴板。
 * opts：可选扩展项，支持 opts.host / opts.profile 指定目标宿主。
 */
export function call(op, args = {}, timeoutMs = 65000, quiet = false, opts = {}) {
  const store = callInfo.getStore()
  const signal = operationSignal.getStore()
  if (signal?.aborted) return Promise.reject(signal.reason)
  // Connection errors must not synchronously run OS setup helpers (open,
  // clipboard or process discovery) on a cancellable foreground request.
  const hint = () => quiet ? '' : signal ? t('hint.bridgeSettings') : HINT(Boolean(store))
  if (store?.batch?.tabId === args.tabId && Number.isInteger(store?.batch?.controlEpoch)) {
    args = { ...args, controlEpoch: store.batch.controlEpoch }
    if (op === 'eval') args.requireControl = true
    if (op === 'act' && store.batch.secretTokens?.length && args.secretTokens === undefined) {
      args.secretTokens = [...store.batch.secretTokens]
    }
    if (store.batch.stopOnNav && ['act', 'click', 'dragGesture', 'waitCondition', 'networkIdle'].includes(op) &&
        (store.batch.expectedUrlHash || store.batch.expectedDocToken != null || Number.isInteger(store.batch.expectedNavGen))) {
      if (store.batch.expectedUrlHash && args.expectedUrlHash === undefined) args.expectedUrlHash = store.batch.expectedUrlHash
      if (store.batch.expectedDocToken != null && args.expectedDocToken === undefined) {
        args.expectedDocToken = store.batch.expectedDocToken
      }
      if (Number.isInteger(store.batch.expectedNavGen) && args.expectedNavGen === undefined) {
        args.expectedNavGen = store.batch.expectedNavGen
      }
    }
  }
  const attempt = (ep, allowFallback) => new Promise((resolve, reject) => {
    const fail = (error) => {
      if (cachedEndpoint?.endpoint === ep) cachedEndpoint = undefined
      reject(error)
    }
    if (signal?.aborted) return reject(signal.reason)
    const { socket, tokenFile, dir } = ep
    if (!singleEndpointUp(ep)) {
      if (allowFallback && ep.fallback) {
        if (cachedEndpoint?.endpoint === endpoint) cachedEndpoint = undefined
        return resolve(attempt(ep.fallback, true))
      }
      return fail(new Error(t('err.bridgeDown', { sock: socket || tokenFile || dir, hint: hint() })))
    }
    try {
      checkDir(WIN ? dir : path.dirname(socket))
    } catch (e) {
      if (allowFallback && ep.fallback) {
        if (cachedEndpoint?.endpoint === endpoint) cachedEndpoint = undefined
        return resolve(attempt(ep.fallback, true))
      }
      return fail(e)
    }
    const token = ep.token || null
    const id = crypto.randomUUID()
    const sock = net.connect(socket)
    let acc = ''
    let done = false
    let timer = null
    const finish = (fn, v) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      try { sock.destroy() } catch {}
      fn(v)
    }
    const onAbort = () => finish(fail, signal.reason)
    signal?.addEventListener('abort', onAbort, { once: true })
    sock.setEncoding('utf8')
    let client = BASE_CLIENT
    if (store) {
      const { host: _host, exactHost: _exactHost, pendingTab: _pendingTab, pendingEpoch: _pendingEpoch, epochGuard: _epochGuard, legacyOnly: _legacyOnly, legacyToken: _legacyToken, batch: _batch, ...rest } = store
      client = rest
    }
    // timeoutMs 也带给宿主：它按这个等扩展，不再一律 45 秒（等元素、截图这类慢操作以前必定被它掐掉）
    sock.on('connect', () => !done && sock.write(JSON.stringify({ token, id, op, args, client, timeoutMs }) + '\n'))
    sock.on('data', (d) => {
      if (done) return
      acc += d
      const i = acc.indexOf('\n')
      if (i < 0) return
      let msg
      try { msg = JSON.parse(acc.slice(0, i)) } catch { return finish(fail, new Error(t('err.badJson'))) }
      lastConnected = ep
      const curStore = callInfo.getStore()
      if (curStore && ep.id && (!explicitHost || !curStore.host)) {
        curStore.host = String(ep.id)
        curStore.exactHost = true
      }
      if (ep !== endpoint && cacheBefore) {
        cachedEndpoint = { ...cacheBefore, endpoint: ep, until: performance.now() + ENDPOINT_TTL_MS }
      }
      if (msg.ok) {
        connectedHostHandler?.(ep, endpoint, curStore, op, Boolean(explicitHost))
        return finish(resolve, msg.result)
      }
      const message = String(msg.error || t('err.unknownHostError'))
      const tabId = args.tabId ?? args.openerTabId
      if (tabId != null && /No tab with id|tab (?:has been |was |is )?closed|标签页已经不存在|标签页(?:已被|已|被)关闭|вкладка закрыта/i.test(message)) {
        forgetClosedTab?.(tabId, ep.id)
        const error = new Error(t('err.noTab'))
        error.code = 'NO_TAB'
        return finish(fail, error)
      }
      if (message.startsWith('USER_ACTIVE ')) {
        const error = new Error(t('err.userActive'))
        error.code = 'USER_ACTIVE'
        return finish(fail, error)
      }
      if (message.startsWith('USER_DENIED_SENSITIVE')) {
        const error = new Error(t('err.userDeniedSensitive'))
        error.code = 'USER_DENIED_SENSITIVE'
        return finish(fail, error)
      }
      if (message.startsWith('CONFIRM_LATE')) {
        const error = new Error(t('err.confirmLate'))
        error.code = 'CONFIRM_LATE'
        return finish(fail, error)
      }
      if (message.startsWith('BATCH_NAVIGATED')) {
        const error = new Error(message)
        error.code = 'BATCH_NAVIGATED'
        return finish(fail, error)
      }
      const disconnected = /扩展未连接|扩展.{0,12}(?:没装|未装|被停用)|extension.{0,20}(?:not connected|not installed|disabled)/i
      const hostTimeout = /扩展 (\d+ms) 没回|CDP .+? (\d+) 秒没回应/i.exec(message)
      const error = hostTimeout
        ? t('err.timeout', { ms: hostTimeout[1] || `${Number(hostTimeout[2]) * 1000}ms` })
        : [message, disconnected.test(message) ? hint() : ''].filter(Boolean).join('\n')
      const failure = new Error(error)
      if (hostTimeout) failure.code = 'EXTENSION_TIMEOUT'
      finish(fail, failure)
    })
    sock.on('error', (e) => {
      if (done) return
      if (allowFallback && ep.fallback && ['ENOENT', 'ECONNREFUSED'].includes(e.code)) {
        if (cachedEndpoint?.endpoint === endpoint) cachedEndpoint = undefined
        return finish(resolve, attempt(ep.fallback, true))
      }
      const message = e.code === 'ECONNREFUSED' ? [t('err.staleSocket'), hint()].filter(Boolean).join('\n')
        : ['ECONNRESET', 'EPIPE'].includes(e.code) ? t('err.closed')
          : t('err.connect', { message: e.message, hint: hint() })
      finish(fail, new Error(message))
    })
    sock.on('close', () => finish(fail, new Error(t('err.closed'))))
    timer = setTimeout(() => {
      const err = new Error(t('err.timeout', { ms: `${timeoutMs}ms` }))
      err.code = 'EXTENSION_TIMEOUT'
      finish(fail, err)
    }, timeoutMs)
  })
  const explicitHost = opts && (opts.host ?? opts.profile)
  let endpoint
  try {
    endpoint = resolveEndpoint(explicitHost)
  } catch (e) {
    return Promise.reject(e)
  }
  const cacheBefore = cachedEndpoint && cachedEndpoint.endpoint === endpoint ? cachedEndpoint : null
  return attempt(endpoint, true)
}

/**
 * 换目录之前的宿主只在 /tmp/dsh-bridge.sock 听：插件升级后它要是还活着，新插件就找不到宿主。
 * 只要那个 socket 确实是自己的，就请它让扩展重载一次 —— 扩展重连时 Chrome 会拉起新宿主（新目录）。
 * 只发 reload，不发别的。
 */
export function nudgeLegacyHost() {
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

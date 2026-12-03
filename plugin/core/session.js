import path from 'node:path'
import { call, callInfo, setSessionHostGetter } from './transport.js'
import { parseTabRef, resolveHost } from './hosts.js'
import { t } from './locale.js'

/**
 * 每个会话「正在用的标签页」：它自己打开的，或者它点名操作过的。不传 tab 时就接着用它；
 * 一个都没有就报错 —— 绝不默认去动用户正在看的标签页（以前省略等于 active：模型没传 tab，
 * 就把用户正在编辑的页面跳走了）。明确传 "active" 照旧：那是模型按用户的话有意要动当前页。
 */
export const SESSION_TTL = 24 * 60 * 60_000
export const CHOOSER_TTL = 10 * 60_000
const MAP_LIMIT = 256

export function pruneEntries(map, ttl) {
  const cutoff = Date.now() - ttl
  for (const [key, entry] of map) {
    if (entry.at >= cutoff && map.size <= MAP_LIMIT) break
    map.delete(key)
  }
}

export function remember(map, key, value, ttl) {
  map.delete(key)
  map.set(key, { value, at: Date.now() })
  pruneEntries(map, ttl)
}

export const currentTab = new Map()
export const currentHost = new Map()
export const sessionKey = () => (callInfo.getStore() || {}).session || 'default'

export function rememberHost(hostId) {
  if (hostId) remember(currentHost, sessionKey(), String(hostId), SESSION_TTL)
}

export function getSessionHost() {
  pruneEntries(currentHost, SESSION_TTL)
  const entry = currentHost.get(sessionKey())
  return entry ? entry.value : null
}

export function getSessionTab() {
  pruneEntries(currentTab, SESSION_TTL)
  const entry = currentTab.get(sessionKey())
  return entry ? { id: entry.value, host: entry.host || null } : null
}

export function bindCallHost(hostId) {
  const store = callInfo.getStore()
  if (store && hostId) store.host = String(hostId)
}

setSessionHostGetter(getSessionHost)

export function rememberTab(id, hostId = null) {
  const resolvedHost = hostId || callInfo.getStore()?.host || getSessionHost() || null
  const key = sessionKey()
  currentTab.delete(key)
  currentTab.set(key, { value: Number(id), host: resolvedHost, at: Date.now() })
  pruneEntries(currentTab, SESSION_TTL)
  if (resolvedHost) rememberHost(resolvedHost)
}

/** 标签页关掉了：谁正在用它，谁就忘掉它 */
export function forgetTab(id, hostId = null) {
  const targetHost = hostId || callInfo.getStore()?.host || null
  for (const [key, entry] of currentTab) {
    if (entry.value === Number(id) && (!targetHost || !entry.host || entry.host === targetHost)) {
      currentTab.delete(key)
    }
  }
  for (const key of chooserIds.keys()) if (key.endsWith(`:${Number(id)}`)) chooserIds.delete(key)
}

export async function resolveTab(tab, userTab) {
  if (tab !== undefined && tab !== null && tab !== '') {
    const parsed = parseTabRef(tab)
    const isActive = String(parsed.tab) === 'active'
    const id = isActive ? null : Number(parsed.tab)
    if (!isActive && !Number.isInteger(id)) throw new Error(t('err.badTab', { tab }))

    const resolved = parsed.host
      ? resolveHost({ profile: parsed.host })
      : resolveHost({ sessionHost: getSessionHost() })
    const hostId = resolved.id || null
    if (hostId) {
      bindCallHost(hostId)
      rememberHost(hostId)
    }
    if (isActive) {
      const active = userTab(await call('tabs', {}, 60000, false, hostId ? { host: hostId } : {}))
      if (!active) throw new Error(t('err.noActiveTab'))
      rememberTab(active.id, hostId)
      return active.id
    }
    rememberTab(id, hostId)
    return id
  }
  pruneEntries(currentTab, SESSION_TTL)
  const key = sessionKey()
  const entry = currentTab.get(key)
  if (entry) {
    const id = entry.value
    const hostId = entry.host || getSessionHost() || null
    if (hostId) bindCallHost(hostId)
    const exists = (await call('tabs', {}, 60000, false, hostId ? { host: hostId } : {})).some((tb) => tb.id === id)
    if (currentTab.get(key) === entry) {
      if (exists) rememberTab(id, hostId)
      else currentTab.delete(key)
    }
    if (exists) return id
  }
  throw new Error(t('err.noTab'))
}

/** DSH 没有正式文档说 exec 里有什么，几个可能的位置都试一下；拿不到就按进程算一个会话 */
export function sessionOf(exec) {
  const a = exec && exec.agent
  const v = (exec && exec.sessionId) || (a && (a.sessionId || (a.session && a.session.id) || a.id))
  return typeof v === 'string' || typeof v === 'number' ? String(v) : null
}

/** DSH 的会话投影服务（读会话现在的工作目录用）；apply 里 inject 到了才有 */
let projections = null

export function setProjections(value) {
  projections = value
}

/**
 * 会话现在的工作目录：先看 DSH 的 workingDirectory 投影（会话里切过目录就是新的），没有再用会话头里
 * 建会话时的目录。都拿不到返回空串。写法同 dsh-video-preview 的 sessionCwd。
 */
export function sessionCwd(exec) {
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
export const chooserIds = new Map()
export const chooserKey = (tabId) => `${sessionKey()}:${Number(tabId)}`

export const lastActionAt = new Map()
export function recordAction(tabId) {
  lastActionAt.delete(tabId)
  lastActionAt.set(tabId, Date.now())
  if (lastActionAt.size > 256) lastActionAt.delete(lastActionAt.keys().next().value)
}

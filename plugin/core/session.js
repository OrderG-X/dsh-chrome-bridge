import path from 'node:path'
import { call, callInfo, lastConnectedEndpoint, resolveEndpoint, setClosedTabHandler, setConnectedHostHandler, setSessionHostGetter } from './transport.js'
import { currentHostId, parseTabRef } from './hosts.js'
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
export const sessionEpoch = new Map()
export const sessionKey = () => (callInfo.getStore() || {}).session || 'default'
/** 是不是同一个宿主：临时编号和它后来的正式编号算同一个 */
const sameHost = (a, b) => currentHostId(a) === currentHostId(b)

export function currentEpoch(key = sessionKey()) {
  return sessionEpoch.get(key) || 0
}

export function startEpochGuard() {
  const cur = currentEpoch()
  const store = callInfo.getStore()
  if (store) store.epochGuard = cur
  return cur
}

export function epochUnchanged(fallbackEpoch) {
  const cur = currentEpoch()
  const store = callInfo.getStore()
  if (store && store.epochGuard !== undefined) return store.epochGuard === cur
  return fallbackEpoch === cur
}

export function bumpEpoch(key = sessionKey()) {
  const next = (sessionEpoch.get(key) || 0) + 1
  sessionEpoch.delete(key)
  sessionEpoch.set(key, next)
  while (sessionEpoch.size > MAP_LIMIT) {
    const oldest = sessionEpoch.keys().next().value
    if (oldest === undefined) break
    sessionEpoch.delete(oldest)
  }
  const store = callInfo.getStore()
  if (store && store.epochGuard !== undefined && sessionKey() === key) {
    store.epochGuard = next
  }
  return next
}

export function rememberHost(hostId) {
  if (hostId) {
    remember(currentHost, sessionKey(), String(hostId), SESSION_TTL)
    bumpEpoch()
  }
}

export function getSessionHost() {
  pruneEntries(currentHost, SESSION_TTL)
  const entry = currentHost.get(sessionKey())
  return entry ? currentHostId(entry.value) : null
}

export function getSessionTab() {
  pruneEntries(currentTab, SESSION_TTL)
  const entry = currentTab.get(sessionKey())
  return entry ? { id: entry.value, host: currentHostId(entry.host), legacyOnly: Boolean(entry.legacyOnly), legacyToken: entry.legacyToken || null } : null
}

export function bindCallHost(hostId, exact = false) {
  const store = callInfo.getStore()
  if (store && hostId) {
    store.host = String(hostId)
    if (exact) store.exactHost = true
  }
}

export function syncDiscoveryHost(hostId) {
  if (!hostId) return
  const key = sessionKey()
  const tabEntry = currentTab.get(key)
  if (tabEntry && !sameHost(tabEntry.host, hostId)) {
    currentTab.delete(key)
  }
  bumpEpoch()
  rememberHost(hostId)
}

setSessionHostGetter(getSessionHost)
setClosedTabHandler((id, hostId) => forgetTab(id, hostId, true))
setConnectedHostHandler((ep, initialEp, curStore, op, wasExplicit) => {
  const liveId = ep?.id ? String(ep.id) : null
  if (curStore && curStore.pendingTab !== undefined && op !== 'version' && op !== 'status') {
    const pid = curStore.pendingTab
    const pendingEpoch = curStore.pendingEpoch
    delete curStore.pendingTab
    delete curStore.pendingEpoch
    if (pendingEpoch === undefined || pendingEpoch === currentEpoch()) rememberTab(pid, liveId, ep?.token || null)
    return
  }
  if (!liveId || wasExplicit) return
  if (ep !== initialEp) {
    const key = sessionKey()
    const cur = getSessionHost()
    if (!cur || !initialEp?.id || sameHost(cur, initialEp.id)) {
      if (curStore && curStore.epochGuard !== undefined && !epochUnchanged(curStore.epochGuard)) return
      const tabEntry = currentTab.get(key)
      if (tabEntry && !sameHost(tabEntry.host, liveId)) {
        currentTab.delete(key)
      }
      rememberHost(liveId)
    }
  }
})

export function rememberTab(id, hostId = null, legacyToken = null) {
  const store = callInfo.getStore()
  const resolvedHost = hostId || (store?.legacyOnly ? null : (store?.host || getSessionHost() || null))
  const resolvedLegacyToken = !resolvedHost ? (legacyToken || lastConnectedEndpoint()?.token || null) : null
  const key = sessionKey()
  currentTab.delete(key)
  currentTab.set(key, { value: Number(id), host: resolvedHost, legacyOnly: !resolvedHost, legacyToken: resolvedLegacyToken, at: Date.now() })
  pruneEntries(currentTab, SESSION_TTL)
  bumpEpoch()
  if (resolvedHost) rememberHost(resolvedHost)
}

/** 标签页关掉了：谁正在用它，谁就忘掉它 */
export function forgetTab(id, hostId = null, exactHost = false) {
  const targetHost = hostId || (!exactHost && callInfo.getStore()?.host) || null
  for (const [key, entry] of currentTab) {
    if (entry.value === Number(id) && (exactHost ? sameHost(entry.host, targetHost) : !targetHost || !entry.host || sameHost(entry.host, targetHost))) {
      currentTab.delete(key)
    }
  }
  for (const key of chooserIds.keys()) if (key.endsWith(`:${Number(id)}`)) chooserIds.delete(key)
}

export async function resolveTab(tab, userTab) {
  const batch = callInfo.getStore()?.batch
  if (batch && tab === undefined) return batch.tabId
  if (tab !== undefined && tab !== null && tab !== '') {
    const parsed = parseTabRef(tab)
    const isActive = String(parsed.tab) === 'active'
    const id = isActive ? null : Number(parsed.tab)
    if (!isActive && !Number.isInteger(id)) throw new Error(t('err.badTab', { tab }))

    if (parsed.host) {
      const resolved = resolveEndpoint(parsed.host)
      const hostId = resolved.id || null
      if (hostId) {
        bindCallHost(hostId, true)
        rememberHost(hostId)
      }
      if (isActive) {
        const ep0 = startEpochGuard()
        const active = userTab(await call('tabs', {}, 60000, false, hostId ? { host: hostId } : {}))
        if (!active) throw new Error(t('err.noActiveTab'))
        if (epochUnchanged(ep0)) rememberTab(active.id, hostId)
        return active.id
      }
      rememberTab(id, hostId)
      return id
    }

    if (isActive) {
      const ep0 = startEpochGuard()
      const active = userTab(await call('tabs', {}, 60000, false))
      if (!active) throw new Error(t('err.noActiveTab'))
      const hostId = callInfo.getStore()?.host || lastConnectedEndpoint()?.id || getSessionHost() || null
      const legTok = hostId ? null : (lastConnectedEndpoint()?.token || null)
      if (hostId) bindCallHost(hostId, true)
      else {
        const store = callInfo.getStore()
        if (store) {
          store.legacyOnly = true
          store.legacyToken = legTok
        }
      }
      if (epochUnchanged(ep0)) {
        rememberTab(active.id, hostId, legTok)
      }
      return active.id
    }

    const hostId = getSessionHost() || null
    if (hostId) {
      bindCallHost(hostId, true)
      rememberTab(id, hostId)
    } else {
      const store = callInfo.getStore()
      if (store) {
        store.pendingTab = id
        store.pendingEpoch = currentEpoch()
      } else rememberTab(id, null)
    }
    return id
  }
  pruneEntries(currentTab, SESSION_TTL)
  const key = sessionKey()
  const entry = currentTab.get(key)
  if (entry) {
    const id = entry.value
    const legacyOnly = Boolean(entry.legacyOnly)
    const hostId = legacyOnly ? null : (currentHostId(entry.host) || getSessionHost() || null)
    if (hostId) bindCallHost(hostId, true)
    if (legacyOnly) {
      const store = callInfo.getStore()
      if (store) {
        store.legacyOnly = true
        store.legacyToken = entry.legacyToken || null
      }
      rememberTab(id, null, entry.legacyToken || null)
    } else rememberTab(id, hostId)
    return id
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

/** 会话在 DSH 里显示的标题（title 投影）；还没起名、宿主没这个投影就是空串。扩展拿它给标签组起名 */
export function sessionTitle(exec) {
  const session = exec && exec.agent && exec.agent.session
  try {
    const title = projections && session && projections.stateOf(session, 'title')
    return typeof title === 'string' ? title.trim().slice(0, 120) : ''
  } catch { return '' }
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

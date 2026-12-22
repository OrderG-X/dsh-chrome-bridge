import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { listHostEntries, defaultWinBridgeDirs, STALE_MS, STORE_EXT_IDS } from '../setup.js'
export { STALE_MS }
import { t } from './locale.js'

const WIN = process.platform === 'win32'
const UID = typeof process.getuid === 'function' ? process.getuid() : null
const seenHostIds = new Set()

function rememberSeenHostId(id) {
  const key = String(id || '').trim().toLowerCase()
  if (!key) return
  seenHostIds.delete(key)
  seenHostIds.add(key)
  while (seenHostIds.size > 512) {
    const oldest = seenHostIds.values().next().value
    if (oldest === undefined) break
    seenHostIds.delete(oldest)
  }
}

/**
 * 宿主刚被 Chrome 拉起来时先用临时编号 pid-<进程号>，扩展报上正式编号才换掉；慢机器上要一两秒，
 * 正好是用户「刚打开 Chrome 就重试」的时候。这中间开始的调用、记住的标签页，拿的都是临时编号。
 * 每个宿主进程的 token 全程不变、互不相同，靠它认出是同一个（进程号会被别的进程再用，不能靠它）。
 */
const tempIdByToken = new Map()
const renamedIds = new Map()

function trackHostId(id, token) {
  if (/^pid-\d+$/.test(id)) {
    tempIdByToken.set(token, id)
    renamedIds.delete(id)
    if (tempIdByToken.size > 512) tempIdByToken.delete(tempIdByToken.keys().next().value)
  } else if (tempIdByToken.has(token)) {
    renamedIds.set(tempIdByToken.get(token), id)
    tempIdByToken.delete(token)
    if (renamedIds.size > 512) renamedIds.delete(renamedIds.keys().next().value)
  }
}

/** 临时编号换成正式编号了就翻译过来，别的原样返回 */
export function currentHostId(id) {
  return id ? renamedIds.get(String(id)) || String(id) : null
}

export function bridgeDir() {
  return process.env.DSH_BRIDGE_DIR || (WIN ? defaultWinBridgeDirs()[0] : `/tmp/dsh-bridge-${UID ?? 'user'}`)
}

export function tokenLines(tokenFile) {
  try { return fs.readFileSync(tokenFile, 'utf8').split('\n').map((l) => l.trim()) } catch { return [] }
}

/** 比较点分版本号（如 2.0.0 > 1.16.0）；无法解析的版本排在合法版本之后 */
export function compareVersion(a, b) {
  const parse = (v) => (/^\d+(?:\.\d+)*$/.test(String(v || '').trim())
    ? String(v).trim().split('.').map(Number)
    : null)
  const pa = parse(a)
  const pb = parse(b)
  if (!pa && !pb) return 0
  if (!pa) return -1
  if (!pb) return 1
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0)
    if (diff !== 0) return diff
  }
  return 0
}

function extInstallKind(extId) {
  if (!extId) return 'unknown'
  return STORE_EXT_IDS.includes(extId) ? 'store' : 'unpacked'
}

function preferHigherVersion(a, b) {
  return compareVersion(a.extVersion, b.extVersion)
    || (Number(a.extConnected !== false) - Number(b.extConnected !== false))
    || ((Number(a.focusedAt) || 0) - (Number(b.focusedAt) || 0))
    || ((Number(a.lastSeenAt) || 0) - (Number(b.lastSeenAt) || 0))
    || ((Number(a.startedAt) || 0) - (Number(b.startedAt) || 0))
}

function isDuplicatePair(a, b) {
  if (a.id && b.id && a.id === b.id) return 'sameInstanceId'
  if (a.pid && b.pid && a.pid === b.pid && a.socket && b.socket && a.socket === b.socket) return 'samePid'
  return null
}

function isPossibleDuplicatePair(a, b) {
  if (a.id && b.id && a.id === b.id) return false
  const ba = String(a.browser || '').trim().toLowerCase()
  const bb = String(b.browser || '').trim().toLowerCase()
  if (!ba || ba !== bb) return false
  const ka = extInstallKind(a.extId)
  const kb = extInstallKind(b.extId)
  return ka !== 'unknown' && kb !== 'unknown' && ka !== kb
}

function sortHosts(list) {
  return [...list].sort((a, b) =>
    (Number(b.extConnected !== false) - Number(a.extConnected !== false))
    || (Number(!b.possibleDuplicate) - Number(!a.possibleDuplicate))
    || ((Number(b.focusedAt) || 0) - (Number(a.focusedAt) || 0))
    || ((Number(b.lastSeenAt) || 0) - (Number(a.lastSeenAt) || 0))
    || ((Number(a.startedAt) || 0) - (Number(b.startedAt) || 0)))
}

/**
 * 扫描存活宿主：仅对相同 instanceId（或相同 pid+socket）合并去重；
 * 同浏览器下不同 instanceId 的商店版与解压版全部保留，仅给较低版本标 possibleDuplicate。
 */
export function scanHosts({ dir } = {}) {
  const targetDir = dir || bridgeDir()
  const raw = listHostEntries(dir)
  const kept = []
  const duplicates = []

  for (const item of raw) {
    const normalized = {
      id: String(item.id || `pid-${item.pid}`),
      pid: item.pid,
      socket: item.socket,
      token: item.token,
      extId: String(item.extId || ''),
      extVersion: String(item.extVersion || ''),
      browser: String(item.browser || ''),
      label: String(item.label || ''),
      hostHash: String(item.hostHash || ''),
      startedAt: Number(item.startedAt) || 0,
      lastSeenAt: Number(item.lastSeenAt) || 0,
      focusedAt: Number(item.focusedAt) || 0,
      extConnected: item.extConnected !== false,
      isPrimary: Boolean(item.isPrimary),
      installKind: extInstallKind(item.extId),
      registryFile: item.registryFile,
    }
    if (normalized.id) rememberSeenHostId(normalized.id)
    trackHostId(normalized.id, normalized.token)

    let dupIdx = -1
    let dupReason = null
    for (let i = 0; i < kept.length; i++) {
      const reason = isDuplicatePair(kept[i], normalized)
      if (reason) { dupIdx = i; dupReason = reason; break }
    }
    if (dupIdx < 0) {
      kept.push(normalized)
      continue
    }

    const existing = kept[dupIdx]
    const winner = preferHigherVersion(normalized, existing) > 0 ? normalized : existing
    const loser = winner === normalized ? existing : normalized
    const info = {
      reason: dupReason,
      keptId: winner.id,
      keptVersion: winner.extVersion,
      keptKind: winner.installKind,
      droppedId: loser.id,
      droppedPid: loser.pid,
      droppedExtId: loser.extId,
      droppedVersion: loser.extVersion,
      droppedKind: loser.installKind,
      browser: winner.browser || loser.browser || '',
    }
    duplicates.push(info)
    kept[dupIdx] = { ...winner, duplicate: info }
  }

  const possibleDuplicates = []
  for (let i = 0; i < kept.length; i++) {
    for (let j = i + 1; j < kept.length; j++) {
      if (!isPossibleDuplicatePair(kept[i], kept[j])) continue
      const higher = preferHigherVersion(kept[j], kept[i]) > 0 ? kept[j] : kept[i]
      const lower = higher === kept[j] ? kept[i] : kept[j]
      lower.possibleDuplicate = true
      possibleDuplicates.push({
        reason: 'unpackedAndStore',
        higherId: higher.id,
        higherVersion: higher.extVersion,
        higherKind: higher.installKind,
        lowerId: lower.id,
        lowerVersion: lower.extVersion,
        lowerKind: lower.installKind,
        browser: higher.browser || lower.browser || '',
      })
    }
  }

  const sorted = sortHosts(kept)
  let topFocused = null
  for (const h of sorted) {
    if (h.focusedAt > 0 && (!topFocused || h.focusedAt > topFocused.focusedAt)) topFocused = h
  }
  const hosts = sorted.map((h, i) => ({
    ...h,
    focused: h === topFocused,
    default: i === 0,
  }))
  return { hosts, duplicates, possibleDuplicates, dir: targetDir }
}

export function listProfiles(options = {}) {
  return scanHosts(options).hosts
}

export function isMultiHost({ dir } = {}) {
  const useEnv = !dir || path.resolve(dir) === path.resolve(bridgeDir())
  if (useEnv && process.env.DSH_BRIDGE_SOCK) return false
  return scanHosts({ dir }).hosts.length > 1
}

export function matchHost(hosts, query) {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return null
  if (seenHostIds.has(q) || /^[0-9a-f]{8}$/.test(q)) {
    const id = currentHostId(q).toLowerCase()
    return hosts.find((h) => String(h.id || '').toLowerCase() === id) || null
  }
  const fields = (h) => [
    String(h.id || '').toLowerCase(),
    String(h.label || '').toLowerCase(),
    String(h.browser || '').toLowerCase(),
    String(h.pid || ''),
  ]
  // 第一轮：按 id / label / browser / pid 精确匹配
  for (let idx = 0; idx < 4; idx++) {
    const hit = hosts.find((h) => {
      const val = fields(h)[idx]
      return val && val === q
    })
    if (hit) return hit
  }
  // 第二轮：按 id / label / browser 前缀匹配
  for (let idx = 0; idx < 3; idx++) {
    const hit = hosts.find((h) => {
      const val = fields(h)[idx]
      return val && val.startsWith(q)
    })
    if (hit) return hit
  }
  return null
}

export function legacyEndpoint(dir) {
  const explicitToken = (!dir || path.resolve(dir) === path.resolve(bridgeDir())) ? process.env.DSH_BRIDGE_TOKEN : null
  const explicitSock = (!dir || path.resolve(dir) === path.resolve(bridgeDir())) ? process.env.DSH_BRIDGE_SOCK : null
  if (explicitToken && !dir && !process.env.DSH_BRIDGE_DIR) {
    const tf = path.resolve(explicitToken)
    const td = WIN ? path.dirname(tf) : bridgeDir()
    const lines = tokenLines(tf)
    return {
      id: null,
      dir: td,
      tokenFile: tf,
      socket: explicitSock || (WIN ? lines[1] || null : path.join(td, 'dsh-bridge.sock')),
      token: lines[0] || null,
      legacy: true,
    }
  }
  const candidates = !dir && !process.env.DSH_BRIDGE_DIR && WIN ? defaultWinBridgeDirs() : [dir || bridgeDir()]
  const entries = candidates.map((d) => {
    const useEnv = !dir || path.resolve(d) === path.resolve(bridgeDir())
    const tokenFile = (useEnv && process.env.DSH_BRIDGE_TOKEN) || path.join(d, 'dsh-bridge.token')
    const lines = tokenLines(tokenFile)
    const socket = (useEnv && process.env.DSH_BRIDGE_SOCK) || (WIN ? lines[1] || null : path.join(d, 'dsh-bridge.sock'))
    return { d, tokenFile, lines, socket }
  })
  const viable = entries.filter((e) => Boolean(e.lines[0]) && (explicitSock || Boolean(e.socket)))
  const hit = (explicitSock && !process.env.DSH_BRIDGE_TOKEN
    ? entries.find((e) => Boolean(e.lines[0]) && (e.lines[1] === explicitSock || (!WIN && path.join(e.d, 'dsh-bridge.sock') === explicitSock)))
    : null)
    || viable[0]
    || entries[0]
  const alt = !explicitSock && !explicitToken && viable.length > 1 ? viable.find((e) => e !== hit && e.socket !== hit.socket) : null
  return {
    id: null,
    dir: hit.d,
    tokenFile: hit.tokenFile,
    socket: hit.socket,
    token: hit.lines[0] || null,
    legacy: true,
    ...(alt ? {
      fallback: {
        id: null,
        dir: alt.d,
        tokenFile: alt.tokenFile,
        socket: alt.socket,
        token: alt.lines[0] || null,
        legacy: true,
      },
    } : {}),
  }
}

/**
 * 解析本次操作应路由到哪个宿主：
 * 1. 显式传入的 profile / host（id / label / browser 精确或前缀匹配）
 * 2. 若设置了 DSH_BRIDGE_SOCK 且未显式指定 profile，保持单入口兼容
 * 3. 当前会话上次绑定且仍存活的宿主 sessionHost
 * 4. 最近聚焦（focusedAt 最大）→ 最近活跃（lastSeenAt 最大）的存活宿主
 * 5. 回退兼容旧单一路径 dsh-bridge.sock / dsh-bridge.token
 */
function attachFallbacks(list) {
  const seen = new Set()
  const unique = []
  const pushOne = (item) => {
    if (!item || !item.socket) return
    const key = `${item.socket}\0${item.token || ''}`
    if (seen.has(key)) return
    seen.add(key)
    const { fallback: _fb, ...clean } = item
    unique.push(clean)
  }
  for (const item of list) {
    if (!item) continue
    pushOne(item)
    for (let fb = item.fallback; fb; fb = fb.fallback) pushOne(fb)
  }
  if (unique.length === 0) return list.find(Boolean) || null
  let cur = unique[unique.length - 1]
  for (let i = unique.length - 2; i >= 0; i--) {
    cur = { ...unique[i], fallback: cur }
  }
  return cur
}

export function resolveHost({ profile, host, exactHost, legacyOnly, legacyToken, sessionHost, dir } = {}) {
  const d = dir || bridgeDir()
  if (legacyOnly) {
    const leg = legacyEndpoint(dir)
    const { hosts } = scanHosts({ dir })
    if ((legacyToken ? leg.token !== legacyToken : hosts.length > 0) ||
        hosts.some((h) => (leg.token && h.token === leg.token) || (leg.socket && h.socket === leg.socket))) {
      throw new Error(t('err.hostNotFound', { profile: 'legacy' }))
    }
    const { fallback: _fb, ...strictLeg } = leg
    return strictLeg
  }
  const useEnv = !dir || path.resolve(dir) === path.resolve(bridgeDir())
  const explicit = profile !== undefined && profile !== null && profile !== '' ? profile : host
  if (explicit && typeof explicit === 'object' && explicit.socket) {
    return { dir: d, legacy: false, ...explicit }
  }

  const hasExact = exactHost !== undefined && exactHost !== null && String(exactHost).trim() !== ''
  const hasExplicit = explicit !== undefined && explicit !== null && String(explicit).trim() !== ''
  const { hosts } = scanHosts({ dir })
  const hostDirOf = (h) => (h.registryFile ? path.dirname(path.dirname(h.registryFile)) : d)
  const toHostEndpoint = (h) => ({ ...h, dir: hostDirOf(h), legacy: false })
  if (hasExact) {
    const exactId = currentHostId(String(exactHost).trim())
    const found = hosts.find((h) => h.id === exactId)
    if (found) return toHostEndpoint(found)
    throw new Error(t('err.hostNotFound', { profile: exactId }))
  }
  if (!hasExplicit && useEnv && process.env.DSH_BRIDGE_SOCK) {
    const bySock = hosts.find((h) => h.socket === process.env.DSH_BRIDGE_SOCK)
    if (bySock) {
      const hd = hostDirOf(bySock)
      const tf = process.env.DSH_BRIDGE_TOKEN || path.join(hd, 'dsh-bridge.token')
      const tk = process.env.DSH_BRIDGE_TOKEN ? (tokenLines(tf)[0] || bySock.token) : bySock.token
      return { ...bySock, dir: hd, tokenFile: tf, token: tk, legacy: false }
    }
    return legacyEndpoint(dir)
  }

  if (hasExplicit) {
    const found = matchHost(hosts, explicit)
    if (found) return toHostEndpoint(found)
    throw new Error(t('err.hostNotFound', { profile: String(explicit).trim() }))
  }

  if (sessionHost) {
    const found = hosts.find((h) => h.id === currentHostId(sessionHost))
    if (found) {
      const rest = hosts.filter((h) => h !== found).map(toHostEndpoint)
      return attachFallbacks([toHostEndpoint(found), ...rest, legacyEndpoint(dir)])
    }
  }

  if (hosts.length > 0) {
    return attachFallbacks([...hosts.map(toHostEndpoint), legacyEndpoint(dir)])
  }

  return legacyEndpoint(dir)
}

/** 解析纯数字 / "active" / "profile:tabId" 复合标签页标识 */
export function parseTabRef(tab) {
  if (tab === undefined || tab === null || tab === '') return { host: null, tab: null }
  const raw = String(tab).trim()
  const idx = raw.lastIndexOf(':')
  if (idx > 0) {
    return { host: raw.slice(0, idx).trim() || null, tab: raw.slice(idx + 1).trim() }
  }
  return { host: null, tab: raw }
}

/** 单宿主或 DSH_BRIDGE_SOCK 时输出纯数字，多宿主并存时输出 profile:tabId */
export function formatTabId(tabId, hostId, multiHost = false) {
  if (multiHost && hostId) return `${hostId}:${tabId}`
  return String(tabId)
}

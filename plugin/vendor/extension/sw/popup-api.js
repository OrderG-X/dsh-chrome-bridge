import {
  addProtectedSite, getPendingConfirm, getProtectedSites, matchesProtectedSite, normalizeSitePattern,
  removeProtectedSite, resolveConfirmation, revokeAllGrants, revokeTabGrants,
} from './confirm.js'
import { bumpControlEpoch, hidePageCursor, isAgentInputActive, markCursor } from './cursor.js'
import { connect, post } from './native.js'
import { getOps } from './ops.js'
import { clearActionSecrets, clearClosedSecretsUnverified, clearRecentSecrets } from './recent-secrets.js'
import { ACTIVITY_MAX, DETACH_IDLE_MS, S } from './state.js'
import { CURSOR_FAVICON } from './tabui.js'
import { controlledCount, isExtUrl, log, updateBadge } from './util.js'

function restorePrefs() {
  S.prefsReady = chrome.storage.local.get(['paused', 'pauseReason', 'showCursor', 'cursorPace', 'lastCursorPace', 'ownWindow']).then((v) => {
    S.paused = !!(v && v.paused)
    S.pauseReason = S.paused ? v.pauseReason || null : null
    S.cursorPace = ['fast', 'smooth', 'off'].includes(v?.cursorPace) ? v.cursorPace : v?.showCursor === false ? 'off' : 'fast'
    S.lastCursorPace = S.cursorPace === 'off' ? (v?.lastCursorPace === 'smooth' ? 'smooth' : 'fast') : S.cursorPace
    S.showCursor = S.cursorPace !== 'off'
    S.ownWindow = !(v && v.ownWindow === false)
    updateBadge()
  }).catch(() => {})
}

// ── 弹窗（popup.html）的接口 ─────────────────────────────────────────────────

/** 用户眼前那个普通窗口里的当前标签页（只要 http/https 的）：弹窗里「保护当前网站」用 */
async function activeTab() {
  try {
    let windowId
    try { windowId = (await chrome.windows.getLastFocused({ windowTypes: ['normal'] })).id } catch {}
    const [t] = await chrome.tabs.query(windowId != null ? { active: true, windowId } : { active: true, lastFocusedWindow: true })
    const url = t && (t.url || t.pendingUrl)
    return url && /^https?:/i.test(url) && !isExtUrl(url) ? { id: t.id, url } : null
  } catch {
    return null
  }
}

/** 这个 Chrome（用户资料）报给宿主的身份：多个 Chrome 同时连着时 DSH 靠它分辨 */
function profileOf() {
  const m = S.helloMetadata || {}
  return { instanceId: m.instanceId || '', label: m.label || '', browser: m.browser || '' }
}

/** 名字：去掉控制字符、合并空白，最多 24 个字 */
function cleanLabel(v) {
  const s = String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim()
  return [...s].slice(0, 24).join('')
}

async function setProfileLabel(label) {
  const clean = cleanLabel(label)
  // 冷启动时 profile.js 还在读存储：等它读完再写，免得它读出来的旧名字后到、把刚改的名字盖回去
  try { await S.profileReady } catch {}
  await chrome.storage.local.set({ profileLabel: clean })
  S.helloMetadata = { ...(S.helloMetadata || {}), label: clean }
  if (S.port) post({ ...S.helloMetadata, hostMeta: true })
  log(clean ? `这个 Chrome 改名为「${clean}」` : '清掉了这个 Chrome 的名字')
}

/** 真正的工具栏弹窗：不在任何标签页里，页面是 popup.html（弹窗页被当成普通标签页打开时有 sender.tab） */
function fromToolbarPopup(sender) {
  return !sender.tab && typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL('popup.html'))
}

/** 确认小窗：页面是 confirm.html，网址里的 id 就是它要问的那一个 */
function fromConfirmPage(sender, id) {
  const base = chrome.runtime.getURL('confirm.html')
  if (sender.id !== chrome.runtime.id || typeof sender.url !== 'string' || !sender.url.startsWith(base)) return false
  // 按字符串拆（chrome-extension: 在有的环境里解析不出 origin）：路径必须正好是 confirm.html，查询串里的 id 对得上
  const url = sender.url.replace(/#.*$/, '')
  const q = url.indexOf('?')
  if ((q < 0 ? url : url.slice(0, q)) !== base) return false
  return new URLSearchParams(q < 0 ? '' : url.slice(q + 1)).get('id') === String(id)
}

async function buildState() {
  if (S.port && (!S.hostInfo || Date.now() - S.hostInfo.at > 5000)) post({ hostPing: true })
  const now = Date.now()
  const tabInfo = new Map()
  for (const t of await chrome.tabs.query({})) tabInfo.set(t.id, t)
  let shortcut = 'Alt+Shift+X'
  try { shortcut = (await chrome.commands.getAll()).find(c => c.name === 'emergency-stop')?.shortcut ?? shortcut } catch {}
  const tabView = (id) => {
    const t = tabInfo.get(id)
    if (!t || isExtUrl(t.url) || isExtUrl(t.pendingUrl)) return null   // 弹窗页自己不算
    return {
      // 我们给受控标签页换上的小鼠标图标不是网站自己的，别拿来当它的图标
      id, title: t.title || '', url: t.url || '', favIconUrl: t.favIconUrl === CURSOR_FAVICON ? '' : t.favIconUrl || '',
      attached: S.attached.has(id), busy: S.inflight.has(id), lastUsed: S.lastUsed.get(id) || 0,
      dialog: S.dialogs.get(id) || null,
    }
  }
  const owned = new Set()
  const sessions = []
  for (const [k, s] of [...S.SESSIONS].sort((a, b) => b[1].last - a[1].last)) {
    for (const id of s.tabs) if (!tabInfo.has(id)) s.tabs.delete(id)
    const tabs = [...s.tabs].map(tabView).filter(Boolean)
      .sort((a, b) => (b.attached - a.attached) || (b.lastUsed - a.lastUsed))
    // 两小时没动静、手上也没有标签页的会话就不显示了
    if (!tabs.some((t) => t.attached) && now - s.last > 2 * 3600e3) { S.SESSIONS.delete(k); continue }
    tabs.forEach((t) => owned.add(t.id))
    sessions.push({ key: s.key, kind: s.kind, session: s.session, title: S.sessionTitles.get(s.key) || '', pid: s.pid,
      first: s.first, last: s.last, ops: s.ops, errors: s.errors, tabs })
  }
  const orphans = [...S.attached].filter((id) => !owned.has(id)).map(tabView).filter(Boolean)
  const protectedSites = await getProtectedSites()
  const active = await activeTab()
  let activeTabHost = ''
  try { activeTabHost = active ? normalizeSitePattern(active.url) : '' } catch {}
  return {
    now,
    version: chrome.runtime.getManifest().version,
    connected: !!S.port,
    paused: S.paused,
    disconnectReason: S.disconnectReason, disconnectError: S.disconnectError, pauseReason: S.pauseReason, shortcut,
    handoff: S.activeHandoff ? { id: S.activeHandoff.id, tabId: S.activeHandoff.tabId, at: S.activeHandoff.at,
      reason: S.activeHandoff.reason, title: tabInfo.get(S.activeHandoff.tabId)?.title || '',
      url: tabInfo.get(S.activeHandoff.tabId)?.url || '' } : null,
    host: S.hostInfo,
    idleMs: DETACH_IDLE_MS,
    attachedCount: controlledCount(),
    showCursor: S.showCursor, cursorPace: S.cursorPace,
    ownWindow: S.ownWindow,
    protectedSites,
    activeTabHost,
    activeTabProtected: !!(active && matchesProtectedSite(active.url)),
    profile: profileOf(),
    sessions,
    orphans,
    activity: S.ACTIVITY.slice(-30).reverse().map((a) => ({
      ...a, title: a.tabId != null && tabInfo.has(a.tabId) ? tabInfo.get(a.tabId).title : '',
    })),
  }
}

async function releaseTab(tabId) {
  S.releasing.add(Number(tabId))
  bumpControlEpoch(tabId)
  revokeTabGrants(tabId)   // 用户放开 = 解绑：受保护网站的放行跟着作废
  await getOps().detach({ tabId })
  S.ACTIVITY.push({ at: Date.now(), last: Date.now(), key: 'user', call: null, tool: null, hint: '',
    op: 'userRelease', tabId: Number(tabId), ok: true, ms: 0, ops: 1 })
  if (S.ACTIVITY.length > ACTIVITY_MAX) S.ACTIVITY.shift()
}

async function diagnostics(state) {
  const st = state || await buildState()
  const h = st.host
  const lines = [
    `DSH Bridge ${st.version}（${chrome.runtime.id}）`,
    `浏览器：${navigator.userAgent}`,
    `宿主：${st.connected ? '已连接' : '没连上'}${h ? `，pid ${h.pid}，socket ${h.socketOk ? '在听' : '没在听'}（${h.socket}），已处理 ${h.served} 次请求` : ''}`,
    `暂停：${st.paused ? '是' : '否'}；页内光标：${st.showCursor ? '显示' : '关闭'}；新页开在：${st.ownWindow ? '单独窗口' : '当前窗口'}；受控标签页：${st.attachedCount}；受保护网站：${(st.protectedSites || []).length} 个`,
    `会话：${st.sessions.map((s) => `${s.key}（${s.ops} 次操作，${s.errors} 次失败，${s.tabs.length} 个标签页）`).join('；') || '无'}`,
    '',
    '最近失败：',
    ...S.ACTIVITY.filter((a) => !a.ok).slice(-10).map((a) =>
      `  ${new Date(a.at).toTimeString().slice(0, 8)} ${a.tool || a.op} ${a.hint || ''} → ${a.error}`),
    '',
    '扩展日志（最近 30 行）：',
    ...S.LOG.slice(-30).map((l) => `  ${l}`),
  ]
  return lines.join('\n')
}

// ── 用户开关（弹窗和 DSH 设置页共用）────────────────────────────────────────

async function releaseAllTabs() {
  S.releaseAllEpoch += 1
  S.freshTabs.clear()   // 还没接管过的新页也算放开了：再接手就当用户的标签页，不挪
  for (const id of S.recentSecrets.keys()) clearRecentSecrets(id)
  for (const id of [...S.unverifiedClosedDocs.keys()]) clearClosedSecretsUnverified(id)
  for (const entry of [...S.actionSecrets.values()]) entry.dispose()
  for (const id of new Set([...S.attached, ...S.ensureInflight.keys(), ...S.tabQueues.keys()])) bumpControlEpoch(id)
  revokeAllGrants('detached')   // 全部放开 = 全部解绑：受保护网站的放行和正在等的确认一起作废
  await Promise.all([...new Set([...S.attached, ...S.ensureInflight.keys()])].map(releaseTab))
}

/** where：谁按的（写进日志）。暂停时顺手全部松手。 */
async function setPaused(on, where) {
  S.paused = !!on
  S.pauseReason = S.paused ? where : null
  if (S.paused) {
    S.releaseAllEpoch += 1
    for (const id of new Set([...S.attached, ...S.ensureInflight.keys(), ...S.tabQueues.keys()])) bumpControlEpoch(id)
    S.activeHandoff?.resolve({ done: false, aborted: true })
    revokeAllGrants('paused')   // 受保护网站：放行全作废，正在等的确认按拒绝收掉
  }
  updateBadge()
  const saved = chrome.storage.local.set({ paused: S.paused, pauseReason: S.pauseReason })
  log(`${S.paused ? '暂停' : '恢复'}了浏览器控制（${where}）`)
  await Promise.all([saved, S.paused && releaseAllTabs()])
  updateBadge()
}

async function setShowCursor(on, where) {
  return queueCursorPace(() => on ? S.lastCursorPace : 'off', where)
}

async function setCursorPace(pace, where) {
  if (!['off', 'fast', 'smooth'].includes(pace)) throw new Error('Invalid cursorPace')
  return queueCursorPace(() => pace, where)
}

function queueCursorPace(select, where) {
  const run = () => saveCursorPace(select(), where)
  const job = S.cursorPrefsWrite.then(run, run)
  S.cursorPrefsWrite = job.catch(() => {})
  return job
}

async function saveCursorPace(pace, where) {
  const prefs = { cursorPace: pace, showCursor: pace !== 'off', lastCursorPace: pace === 'off' ? S.lastCursorPace : pace }
  await chrome.storage.local.set(prefs)
  Object.assign(S, prefs)
  log(`${S.showCursor ? '打开' : '关掉'}了页内光标（${where}）`)
  if (!S.showCursor) {
    for (const id of [...S.cursorReady]) {
      S.cursorReady.delete(id)
      S.cursorPos.delete(id)
      await hidePageCursor(id)
      await markCursor(id, false)
    }
  }
}

async function setOwnWindow(on, where) {
  S.ownWindow = !!on
  await chrome.storage.local.set({ ownWindow: S.ownWindow })
  log(`新开的页改成开在${S.ownWindow ? '单独窗口' : '当前窗口'}（${where}）`)
}

function handleRuntimeMessage(msg, sender, sendResponse) {
  if (!msg || sender.id !== chrome.runtime.id) return
  if (msg.bridgeEvent && sender.tab) {
    const tabId = sender.tab.id
    if (msg.bridgeEvent === 'userInput' && S.attached.has(tabId) && ['pointerdown', 'keydown'].includes(msg.type) &&
        !isAgentInputActive(tabId, msg, sender)) {
      bumpControlEpoch(tabId)
      S.userTakeover.set(tabId, { at: Date.now(), type: msg.type })
      S.pageAgentUntil.delete(tabId)
      if (S.cursorReady.delete(tabId)) {
        void hidePageCursor(tabId).then(() => {
          if (!S.cursorReady.has(tabId)) return markCursor(tabId, false)
        })
      }
    }
    if (msg.bridgeEvent === 'handoffDone' && S.activeHandoff?.tabId === tabId && S.activeHandoff.id === msg.id)
      S.activeHandoff.resolve({ done: true, by: 'page' })
    return
  }
  if (msg.confirm) {
    // 只有确认小窗自己（confirm.html?id=同一个 id）能取详情、能点放行；别的页面一概不理、不回话
    if (!fromConfirmPage(sender, msg.id)) return
    if (msg.confirm === 'get') sendResponse(getPendingConfirm(msg.id) || { expired: true })
    else if (msg.confirm === 'decide') sendResponse(resolveConfirmation({ id: msg.id, nonce: msg.nonce, allow: msg.allow }, sender))
    else sendResponse({ error: 'unknown' })
    return
  }
  if (msg.welcome === 'state') {
    // 欢迎页只要连没连上、快捷键是什么：不用整份状态
    Promise.resolve(S.prefsReady).then(buildState).then((st) => sendResponse({
      connected: st.connected, paused: st.paused, version: st.version, shortcut: st.shortcut,
      disconnectReason: st.disconnectReason, protectedCount: st.protectedSites.length,
    }), (e) => sendResponse({ error: String((e && e.message) || e) }))
    return true
  }
  if (!msg.popup) return
  const run = async () => {
    await S.prefsReady
    switch (msg.popup) {
      case 'emergencyStop':
        await setPaused(true, 'popup-stop')
        return buildState()
      case 'handoffDone': {
        const entry = S.activeHandoff
        const matched = !sender.tab && entry && msg.id === entry.id && entry.resolve({ done: true, by: 'popup' })
        if (matched) await entry.cleaned
        return { ...(await buildState()), handoffConfirmed: Boolean(matched) }
      }
      case 'state':
        return buildState()
      case 'reconnect':
        if (S.port) { try { S.port.disconnect() } catch {} ; S.port = null; S.hostInfo = null }
        connect()
        await new Promise((r) => setTimeout(r, 700))
        return buildState()
      case 'release':
        await releaseTab(msg.tabId)
        return buildState()
      case 'releaseAll':
        await releaseAllTabs()
        return buildState()
      case 'focus':
        await getOps().activate({ tabId: msg.tabId })
        return buildState()
      case 'pause':
        // 解除暂停只认真正的工具栏弹窗（sender.tab 为空）；弹窗页被当成普通标签页打开时不算
        if (!msg.on && sender.tab) throw new Error('恢复控制只能在 Chrome 工具栏的 DSH Bridge 弹窗里点')
        await setPaused(!!msg.on, '弹窗')
        return buildState()
      case 'cursor':
        if (msg.cursorPace !== undefined) await setCursorPace(msg.cursorPace, '弹窗')
        else await setShowCursor(!!msg.on, '弹窗')
        return buildState()
      case 'window':
        await setOwnWindow(!!msg.on, '弹窗')
        return buildState()
      case 'diagnostics':
        return { text: await diagnostics() }
      // 受保护网站、这个 Chrome 的名字：只认真正的工具栏弹窗（不在标签页里的 popup.html）。
      // DSH 设置页（panel）、socket、cb 都走不到这里；弹窗页被当成普通标签页打开也不行
      case 'addProtectedSite': {
        if (!fromToolbarPopup(sender)) throw new Error('受保护网站只能在 Chrome 工具栏的 DSH Bridge 弹窗里改')
        const r = await addProtectedSite(msg.site)
        return { ...(await buildState()), siteResult: { added: r.added, pattern: r.pattern } }
      }
      case 'removeProtectedSite': {
        if (!fromToolbarPopup(sender)) throw new Error('受保护网站只能在 Chrome 工具栏的 DSH Bridge 弹窗里改')
        const r = await removeProtectedSite(msg.site)
        return { ...(await buildState()), siteResult: { removed: r.removed } }
      }
      case 'setProfileLabel':
        if (!fromToolbarPopup(sender)) throw new Error('名字只能在 Chrome 工具栏的 DSH Bridge 弹窗里改')
        await setProfileLabel(msg.label)
        return buildState()
      default:
        throw new Error(`弹窗发了不认识的请求: ${msg.popup}`)
    }
  }
  run().then(sendResponse, (e) => sendResponse({ error: String((e && e.message) || e) }))
  return true
}

export {
  restorePrefs, buildState, releaseTab, diagnostics, releaseAllTabs, setPaused, setShowCursor,
  setOwnWindow, setCursorPace, setProfileLabel, handleRuntimeMessage,
}

import {
  checkCdp, clearPending, ensure, evaluate, failLoadWaiter, forgetAttached, onCdpEvent, pointOf,
  send, sendNoReply,
} from './cdp.js'
import {
  attrValue, docOf, dropChooser, fileAccess, fileAccessError, hasAttr, inputState, isFolderNode,
  withChooser,
} from './chooser.js'
import {
  agentInput, agentInputKinds, bumpControlEpoch, clickPoint, cursorDo, cursorFx, cursorMove, injectCursor,
  makeClickGuard, moveForAction, markCursor, mountHandoff, pressKey, RELEASED_MSG, settle, unmountHandoff,
} from './cursor.js'
import { areAllFramesAllowed, ensureUrlAllowed, hasProtectedSites, isUrlAllowed, loadProtectedSites } from './confirm.js'
import { waitCondition } from './conditions.js'
import { snapshotScan } from './snapshot.js'
import { act, dragGesture } from './actions.js'
import { waitPhase, watchLifecycle } from './lifecycle.js'
import { clearActionSecrets, clearClosedSecretsUnverified } from './recent-secrets.js'
import { clearRecentSecrets, hashUrl, originOf, pageAccess, receiptOf, receiptState } from './page-access.js'
import { clickAndDownload } from './download.js'
import { isSensitiveField, sensitiveValue } from './frames.js'
import { buildState, diagnostics, releaseAllTabs, setOwnWindow, setPaused, setShowCursor, setCursorPace } from './popup-api.js'
import { CHOOSER_TTL_MS, PAUSED_MSG, S } from './state.js'
import { guardedShot, shotGuard, tellCursor } from './shot-guard.js'
import { labels, unmarkTab } from './tabui.js'
import { checkPath, isExtUrl, sleep, timeLeft, updateBadge, within } from './util.js'
import { agentWindowIds, openInAgentWindow, rememberAgentTab } from './windows.js'

/**
 * console / network / networkIdle 的受保护网站过滤：
 * 核对每条记录自身的 URL（含重定向链）、事件发生时的页面来源 pageUrl、脚本来源 where，
 * 不给 tabId 时同时核对所属标签页当前网址；清单空着回 null（零开销）。
 */
function itemAllowed(x) {
  const id = x.tabId
  const candidates = []
  if (typeof x.url === 'string' && x.url) candidates.push(x.url)
  if (Array.isArray(x.urls)) for (const u of x.urls) if (typeof u === 'string' && u) candidates.push(u)
  if (typeof x.pageUrl === 'string' && x.pageUrl) candidates.push(x.pageUrl)
  if (typeof x.where === 'string' && /^https?:|^wss?:/i.test(x.where)) candidates.push(x.where)
  return candidates.every((u) => isUrlAllowed(id, u))
}

async function protectedFilter(items, checkCurrentTab = true) {
  if (!hasProtectedSites()) return null
  await loadProtectedSites()
  if (!hasProtectedSites()) return null
  if (!checkCurrentTab) return itemAllowed
  const tabOk = new Map()
  for (const id of new Set(items.map((x) => x.tabId))) {
    let ok = false
    try {
      const t = await chrome.tabs.get(Number(id))
      ok = [t.url, t.pendingUrl].every((u) => !u || isUrlAllowed(id, u))
    } catch {}
    tabOk.set(id, ok)
  }
  return (x) => tabOk.get(x.tabId) === true && itemAllowed(x)
}

/** 为直调 CLI/旧插件动作补齐动态受保护 iframe 核验守卫，与 act() 共用同一防护语义 */
function resolveFrameGuards(tabId, dl, check, pressCheck, verifyFrames, verifyFramesOnly, expectedNavGen) {
  const id = Number(tabId)
  const navCheck = Number.isInteger(expectedNavGen)
    ? () => {
      if ((S.mainNavGeneration.get(id) || 0) !== expectedNavGen) {
        throw new Error('BATCH_NAVIGATED 页面在步骤之间已变化或刷新，已停止后续步骤')
      }
      if (typeof check === 'function') check()
    }
    : check
  const guard = makeClickGuard(tabId, dl, navCheck)
  if (verifyFrames && verifyFramesOnly && pressCheck) {
    return { guard, pGuard: makeClickGuard(tabId, dl, pressCheck), verifyFrames, verifyFramesOnly }
  }
  let frameGen = -1
  let verifiedListEpoch = -1
  const forbid = () => { throw new Error('USER_DENIED_SENSITIVE') }
  const defaultVerifyFramesOnly = async () => {
    if (!hasProtectedSites()) return
    for (let tries = 0; tries < 3; tries++) {
      const targetGen = S.frameGeneration.get(id)
      const listEpoch = S.protectedListEpoch
      if (frameGen === targetGen && verifiedListEpoch === listEpoch) return
      if (!await areAllFramesAllowed(id, false, true)) forbid()
      if (S.frameGeneration.get(id) === targetGen && S.protectedListEpoch === listEpoch) {
        frameGen = targetGen
        verifiedListEpoch = listEpoch
        return
      }
    }
    forbid()
  }
  const defaultVerifyFrames = async () => {
    guard()
    await defaultVerifyFramesOnly()
    guard()
  }
  const defaultPGuard = makeClickGuard(tabId, dl, () => {
    guard()
    const url = S.tabUrl.get(id)
    if (isExtUrl(url) || (hasProtectedSites() && url && !isUrlAllowed(id, url))) forbid()
    if (hasProtectedSites() && (frameGen !== S.frameGeneration.get(id) || verifiedListEpoch !== S.protectedListEpoch)) forbid()
  })
  return {
    guard,
    pGuard: pressCheck ? makeClickGuard(tabId, dl, pressCheck) : defaultPGuard,
    verifyFrames: verifyFrames || defaultVerifyFrames,
    verifyFramesOnly: verifyFramesOnly || defaultVerifyFramesOnly,
  }
}

const OPS = {
  act, dragGesture, waitCondition, snapshotScan,
  async diagnostics() {
    const state = await buildState()
    const { version, connected, paused, pauseReason, disconnectReason, attachedCount, showCursor, ownWindow, sessions } = state
    return { text: await diagnostics(state), id: chrome.runtime.id, version, connected, paused, pauseReason,
      disconnectReason, attachedCount, showCursor, ownWindow, sessions, recentErrors: S.ACTIVITY.filter(a => !a.ok).slice(-10), logs: S.LOG.slice(-30) }
  },

  async waitNewTab({ openerTabId, urlFilter, since, timeoutMs = 15000 }) {
    const at = Date.now()
    const after = since ?? at - 15000
    let finish
    const result = new Promise(resolve => { finish = resolve })
    const matches = t => t && t.at >= after && t.url && (!urlFilter || t.url.includes(urlFilter)) &&
      (openerTabId == null || t.openerTabId === Number(openerTabId))
    const candidates = new Map()
    const inspect = t => {
      if (matches(t)) finish({ tabId: t.id, title: t.title, url: t.url, waitedMs: Date.now() - at })
    }
    const created = t => {
      if (openerTabId != null && t.openerTabId !== Number(openerTabId)) return
      candidates.set(t.id, t.openerTabId)
      inspect(S.recentTabs.get(t.id))
    }
    const updated = (id, changes, tab) => {
      if (candidates.has(id)) inspect({ ...tab, openerTabId: candidates.get(id), url: tab.pendingUrl || tab.url, at: Date.now() })
      else inspect(S.recentTabs.get(id))
    }
    S.tabCreated.add(created)
    S.tabUpdated.add(updated)
    try {
      // Subscribe before the async liveness checks so a new tab cannot fall in the gap.
      for (const t of [...S.recentTabs.values()].reverse()) {
        if (t.at >= at - 30000 && matches(t))
          chrome.tabs.get(t.id).then(() => inspect(S.recentTabs.get(t.id)), () => {})
      }
      return await within(result, timeoutMs, '等待新标签页超时')
    } finally {
      S.tabCreated.delete(created)
      S.tabUpdated.delete(updated)
    }
  },

  async networkIdle({ tabId, idleMs = 500, timeoutMs = 15000, urlFilter, since, receipt = false, controlEpoch, noReattach = false, expectedUrl, expectedUrlHash, expectedDocToken, expectedNavGen: reqNavGen }) {
    const at = Date.now()
    const deadline = at + timeoutMs
    const rawId = Number(tabId)
    const batchBound = expectedDocToken != null || expectedUrl != null || expectedUrlHash != null || Number.isInteger(reqNavGen)
    if (noReattach && (S.paused || S.releasing.has(rawId) || !S.attached.has(rawId))) throw new Error(RELEASED_MSG)
    const id = await within(ensure(tabId), timeoutMs, '等待网络超时')
    const epoch = Number.isInteger(controlEpoch) ? controlEpoch : (S.controlEpoch.get(id) || 0), globalEpoch = S.releaseAllEpoch
    let expectedNavGen = Number.isInteger(reqNavGen) ? reqNavGen : undefined
    const guard = () => {
      if (S.paused || !S.attached.has(id) || S.releasing.has(id) ||
          (S.controlEpoch.get(id) || 0) !== epoch || S.releaseAllEpoch !== globalEpoch) {
        throw new Error('等待网络时浏览器控制中止')
      }
      if (expectedNavGen !== undefined && (S.mainNavGeneration.get(id) || 0) !== expectedNavGen) {
        throw new Error('BATCH_NAVIGATED 页面在步骤之间已变化或刷新，已停止后续步骤')
      }
    }
    guard()
    const needBefore = receipt || batchBound
    if (batchBound && expectedNavGen === undefined) expectedNavGen = S.mainNavGeneration.get(id) || 0
    const before = needBefore && await receiptState(id, deadline, guard)
    if (batchBound) {
      if (!before || before.reason || before.docToken == null ||
          (S.mainNavGeneration.get(id) || 0) !== expectedNavGen ||
          (expectedUrl && before.url !== expectedUrl) ||
          (expectedUrlHash && hashUrl(before.url) !== expectedUrlHash) ||
          (expectedDocToken != null && before.docToken !== expectedDocToken)) {
        throw new Error('BATCH_NAVIGATED 页面在步骤之间已变化或刷新，已停止后续步骤')
      }
    }
    const finalize = async (out) => {
      if (before) {
        const after = await receiptState(id, Math.max(Date.now() + 500, deadline), guard, [], originOf(before.url), before.url)
        guard()
        if (batchBound && (after.reason === 'origin_changed' || after.docToken == null ||
            (expectedUrl && after.url !== expectedUrl) ||
            (expectedUrlHash && hashUrl(after.url) !== expectedUrlHash) ||
            (expectedDocToken != null && after.docToken !== expectedDocToken))) {
          throw new Error('BATCH_NAVIGATED 页面在步骤之间已变化或刷新，已停止后续步骤')
        }
        if (receipt) out.receipt = receiptOf(id, before, after)
      }
      return out
    }
    while (Date.now() - at < timeoutMs) {
      guard()
      const waitedMs = Date.now() - at
      if (urlFilter) {
        const hit = S.NET.find(r => r.tabId === id && r.at >= (since ?? at - 30000) && r.url.includes(urlFilter) && (!hasProtectedSites() || itemAllowed(r)))
        if (hit) return finalize({ matched: true, url: hit.url, status: hit.status, method: hit.method, waitedMs })
      } else {
        const busy = [...S.netPending.values()].some(r => r.tabId === id && r.type !== 'WebSocket' && r.type !== 'EventSource')
        if (!busy && Date.now() - Math.max(at, S.netChanged.get(id) || 0) >= idleMs) {
          return finalize({ idle: true, waitedMs })
        }
      }
      await sleep(Math.min(100, timeoutMs - waitedMs))
    }
    guard()
    if (batchBound && before) {
      const after = await receiptState(id, Date.now() + 500, guard, [], originOf(before.url), before.url)
      guard()
      if (after.reason === 'origin_changed' || after.docToken == null ||
          (expectedUrl && after.url !== expectedUrl) ||
          (expectedUrlHash && hashUrl(after.url) !== expectedUrlHash) ||
          (expectedDocToken != null && after.docToken !== expectedDocToken)) {
        throw new Error('BATCH_NAVIGATED 页面在步骤之间已变化或刷新，已停止后续步骤')
      }
    }
    throw new Error('等待网络超时')
  },

  async handoff({ tabId, reason = '', timeoutMs = 300000, focus = true }) {
    const at = Date.now()
    while (S.activeHandoff) {
      const old = S.activeHandoff
      old.resolve({ done: false, aborted: true })
      await old.cleaned
    }
    if (S.paused) throw new Error(PAUSED_MSG)
    const id = crypto.randomUUID()
    tabId = Number(tabId)
    let resolve, cleanup, timer, settled = false
    const result = new Promise(r => {
      resolve = value => {
        if (settled) return false
        settled = true
        r(value)
        return true
      }
    })
    const cleaned = new Promise(r => { cleanup = r })
    S.activeHandoff = { id, tabId, at, reason, resolve, cleaned, get settled() { return settled } }
    updateBadge()
    timer = setTimeout(() => resolve({ done: false, timedOut: true }), Math.max(0, at + timeoutMs - Date.now()))
    try {
      if (focus !== false) await getOps().activate({ tabId })
      if (!settled) await mountHandoff(S.activeHandoff)
      void tellCursor(Number(tabId), 'rest?.()')   // 轮到人了：光标和流光让开
      const outcome = await result
      const t = outcome.done && await chrome.tabs.get(tabId).catch(() => null)
      return { ...outcome, waitedMs: Date.now() - at, ...(outcome.done && { title: t?.title || '', url: t?.url || '' }) }
    } catch (e) {
      if (!settled) throw e
      return { ...(await result), waitedMs: Date.now() - at }
    } finally {
      settled = true
      clearTimeout(timer)
      S.userTakeover.delete(tabId)
      await unmountHandoff(tabId, id)
      S.activeHandoff = null
      updateBadge()
      cleanup()
    }
  },

  clickAndDownload,

  async ping() {
    return { pong: true, at: Date.now(), attached: [...S.attached] }
  },

  async version() {
    return { version: chrome.runtime.getManifest().version, id: chrome.runtime.id,
      caps: { actV1: true, navLifecycle: true, fastScroll: true, inPageWait: true, swDrag: true, snapshotV2: true, cursorPace: true, closedShadowV1: true, frameReceiptV1: true } }
  },

  /**
   * DSH 插件设置页用：读状态、暂停、开关光标、全部松手。
   * 只开放「更安全」的方向：这条通道 DSH 里的模型也摸得到（cb / socket），
   * 所以「恢复控制」不给 —— 那一下只能用户在 Chrome 的扩展面板里点。
   */
  async panel({ action = 'state', on, cursorPace } = {}) {
    if (action === 'pause') {
      if (!on) throw new Error('恢复控制只能在 Chrome 工具栏的 DSH Bridge 面板里打开')
      await setPaused(true, 'panel')
    } else if (action === 'cursor') {
      if (cursorPace !== undefined) await setCursorPace(cursorPace, 'DSH 设置页')
      else await setShowCursor(!!on, 'DSH 设置页')
    } else if (action === 'window') {
      await setOwnWindow(!!on, 'DSH 设置页')
    } else if (action === 'releaseAll') {
      await releaseAllTabs()
    } else if (action !== 'state') {
      throw new Error(`panel 不认识的 action: ${action}`)
    }
    const st = await buildState()
    return {
      version: st.version, id: chrome.runtime.id, paused: st.paused, showCursor: st.showCursor, cursorPace: st.cursorPace,
      ownWindow: st.ownWindow, attachedCount: st.attachedCount, pauseReason: st.pauseReason, handoff: st.handoff,
      protectedCount: Array.isArray(st.protectedSites) ? st.protectedSites.length : 0,
      sessions: st.sessions.filter((x) => x.tabs.some((t) => t.attached)).length,
      tabs: [...st.sessions.flatMap((x) => x.tabs), ...st.orphans]
        .filter((t) => t.attached).slice(0, 8).map((t) => ({ title: t.title, url: t.url })),
    }
  },

  /** 改完扩展代码：拷文件 → cb reload，不用去 chrome://extensions 点刷新 */
  async reload() {
    setTimeout(() => chrome.runtime.reload(), 250)
    return { reloading: true }
  },

  async logs({ limit = 60 } = {}) {
    return { lines: S.LOG.slice(-limit) }
  },

  async console({ limit = 40, tabId, clear = false } = {}) {
    // 清单非空时，按每条记录发生时的来源过滤（不给 tabId 时一并核对标签页当前网址），防止切回普通页后偷看或误清受保护页旧日志
    const visible = await protectedFilter(S.CONSOLE, tabId == null)
    if (clear) {
      for (let i = S.CONSOLE.length - 1; i >= 0; i--) {
        const c = S.CONSOLE[i]
        const matchTab = tabId == null || c.tabId === Number(tabId)
        if (matchTab && (!visible || visible(c))) S.CONSOLE.splice(i, 1)
      }
      return { cleared: true }
    }
    let items = tabId != null ? S.CONSOLE.filter(c => c.tabId === Number(tabId)) : S.CONSOLE
    if (visible) items = items.filter(visible)
    return { items: items.slice(-limit) }
  },

  async tabs() {
    const tabs = await chrome.tabs.query({})
    // 窗口不止一个时每个窗口都有一个 active：focused 标出用户最后在用的那个窗口，agentWindow 标出 DSH 的干活窗口
    let focusedWin = null
    try { focusedWin = (await chrome.windows.getLastFocused()).id } catch {}
    const agentWins = await agentWindowIds()
    // 刚开、服务器还没回第一个字节的页 url 是空的，要去的地址在 pendingUrl：不算上的话，刚开的慢页列不出来，
    // 不传 tab 接着操作它也会报「没指定标签页」
    return tabs
      .map(t => ({ t, url: t.url || t.pendingUrl || '' }))
      .filter(({ t, url }) => url && !isExtUrl(url) && !isExtUrl(t.pendingUrl))
      .map(({ t, url }) => ({
        id: t.id, windowId: t.windowId, active: t.active, pinned: t.pinned,
        focused: t.windowId === focusedWin, agentWindow: agentWins.has(t.windowId),
        title: t.title, url, attached: S.attached.has(t.id),
        // 这个标签页是不是被我们自动分进「🖱 DSH agent」组（面板和自检都用得上）
        grouped: S.groupedTabs.has(t.id), groupId: t.groupId >= 0 ? t.groupId : null,
      }))
  },

  async attach({ tabId }) {
    await ensure(tabId)
    return { tabId: Number(tabId), attached: true }
  },

  /** 第二个参数只给扩展内部用（dispatch 只传 args）：空闲自动断开传 reason 'idle'，受保护网站的放行就不跟着作废 */
  async detach({ tabId }, { reason = 'detached' } = {}) {
    const id = Number(tabId)
    clearRecentSecrets(id)
    clearClosedSecretsUnverified(id)
    clearActionSecrets(id)
    if (reason !== 'idle') {
      S.releasing.add(id)
      bumpControlEpoch(id)
    }
    try {
      if (S.activeDownload?.tabId === id) {
        S.activeDownload.interrupt()
        await S.activeDownload.cleaned
      }
      S.ensureInflight.delete(id)
      clearPending(id)
      S.dialogs.delete(id)
      failLoadWaiter(id, '等页面加载时被松手了')   // 自己 detach 不会触发 onDetach，这里补上
      try { await chrome.debugger.detach({ tabId: id }) } catch {}
      forgetAttached(id, reason === 'idle' ? 'idle' : 'detached')
      S.lastUsed.delete(id)
      await unmarkTab(tabId)
      return { tabId: id, attached: false }
    } finally {
      S.releasing.delete(id)
    }
  },

  async activate({ tabId }) {
    const t = await chrome.tabs.get(Number(tabId))
    await chrome.tabs.update(Number(tabId), { active: true })
    await chrome.windows.update(t.windowId, { focused: true })
    return { tabId: Number(tabId), windowId: t.windowId }
  },

  async open({ url, active = false, wait = 'none', timeoutMs = 30000, receipt = false, owner }) {
    const phase = waitPhase(wait)
    const deadline = Date.now() + timeoutMs
    // 相对地址会被 tabs.create 按扩展自己的地址补全（example.com → chrome-extension://…/example.com），只收完整网址
    if (url) { try { new URL(url) } catch { throw new Error(`要给完整网址（带 https://）：${url}`) } }
    // 默认开进 DSH 自己的窗口（后台，不抢焦点）；用户关了「单独窗口」就在当前窗口后台开页。
    // 两种都不顶掉用户正在看的标签页。active=true（cb open --front）是有意要它跳到眼前，照旧开在当前窗口
    const own = S.ownWindow && !active
    const waited = !!url && phase !== 'none'
    const dest = waited ? 'about:blank' : url
    const startReleaseAll = S.releaseAllEpoch
    if (waited && S.paused) throw new Error(PAUSED_MSG)
    const t = own ? await openInAgentWindow(dest) : rememberAgentTab(await chrome.tabs.create({ url: dest, active: !!active }))
    if (S.releaseAllEpoch !== startReleaseAll) S.freshTabs.delete(t.id)   // 开页途中用户点了全部放开
    if (owner) S.tabSessions.set(t.id, owner)   // 导航会触发接管和分组，先记下是哪个会话开的
    const startEpoch = S.controlEpoch.get(t.id) || 0
    const out = own ? { tabId: t.id, url: t.pendingUrl || t.url || url || '', window: 'agent' } : { tabId: t.id, url: t.url }
    if (waited) {
      if (S.paused || S.releasing.has(t.id) || S.releaseAllEpoch !== startReleaseAll) {
        throw new Error(S.paused ? PAUSED_MSG : RELEASED_MSG)
      }
      try {
        Object.assign(out, await OPS.nav({ tabId: t.id, url, wait: phase, timeoutMs: timeLeft(deadline) }), { window: own ? 'agent' : 'current' })
      } catch (err) {
        const isInterrupted = () => S.paused || S.releasing.has(t.id) || S.releaseAllEpoch !== startReleaseAll ||
          (S.controlEpoch.get(t.id) || 0) !== startEpoch || /放开|松手|暂停|USER_ACTIVE/.test(String(err?.message || ''))
        const live = (isInterrupted() || typeof chrome.tabs?.get !== 'function') ? null : await chrome.tabs.get(t.id).catch(() => null)
        const liveUrl = typeof live?.url === 'string' ? live.url : ''
        const livePending = typeof live?.pendingUrl === 'string' ? live.pendingUrl : ''
        const pendingBelongsToUs = !livePending || livePending === 'about:blank' || livePending === url
        const stillBlank = !isInterrupted() && live && pendingBelongsToUs && (liveUrl === 'about:blank' || liveUrl.startsWith('chrome-error://'))
        if (stillBlank) await chrome.tabs.remove(t.id).catch(() => {})
        throw err
      }
      // 预开 about:blank 再 Page.navigate 会把 about:blank 留在历史第 0 项；先标记该标签页（受保护重定向场景后续获准时仍能拦截），再尝试立即清掉
      S.syntheticBlankEntry.set(t.id, true)
      const navSeq = S.attachSeq.get(t.id)
      const navGen = S.mainNavGeneration.get(t.id) || 0
      const urlOk = u => !isExtUrl(u) && (!hasProtectedSites() || !u || isUrlAllowed(t.id, u))
      const canCleanBlank = () => !S.paused && !S.releasing.has(t.id) &&
        S.releaseAllEpoch === startReleaseAll && (S.controlEpoch.get(t.id) || 0) === startEpoch &&
        S.attached.has(t.id) && S.attachSeq.get(t.id) === navSeq &&
        !out.protectedSite && urlOk(out.url) && urlOk(S.tabUrl.get(t.id))
      if (canCleanBlank() && typeof chrome.debugger?.sendCommand === 'function') {
        S.inflight.set(t.id, (S.inflight.get(t.id) || 0) + 1)
        try {
          const hist = await within(
            chrome.debugger.sendCommand({ tabId: t.id }, 'Page.getNavigationHistory', {}),
            Math.min(1000, Math.max(50, deadline - Date.now())),
            '查询历史超时',
          )
          if (Array.isArray(hist?.entries)) {
            if (hist.entries[0]?.url === 'about:blank' && hist.currentIndex >= 1) {
              const blankId = hist.entries[0].id
              const curUrl = hist.entries[hist.currentIndex]?.url || ''
              let resetOk = false
              if (canCleanBlank() && urlOk(curUrl) && (S.mainNavGeneration.get(t.id) || 0) === navGen &&
                  hist.entries.length === 2 && hist.currentIndex === 1) {
                try {
                  await within(
                    chrome.debugger.sendCommand({ tabId: t.id }, 'Page.resetNavigationHistory', {}),
                    Math.min(1000, Math.max(50, deadline - Date.now())),
                    '重置历史超时',
                  )
                  resetOk = true
                } catch {}
              }
              if (resetOk) S.syntheticBlankEntry.delete(t.id)
              else if (blankId != null) S.syntheticBlankEntry.set(t.id, blankId)
            } else if (hist.entries.length > 0 && hist.entries[0]?.url !== 'about:blank') {
              S.syntheticBlankEntry.delete(t.id)
            }
          }
        } catch {} finally {
          const n = (S.inflight.get(t.id) || 1) - 1
          if (n <= 0) S.inflight.delete(t.id); else S.inflight.set(t.id, n)
        }
      }
    }
    const reqOrigin = originOf(url || '')
    const checkOrigin = receipt || waited || Boolean(reqOrigin)
    if (checkOrigin) {
      const guard = () => {
        if (S.paused) throw new Error(PAUSED_MSG)
        if (S.releasing.has(t.id) || (S.controlEpoch.get(t.id) || 0) !== startEpoch || startReleaseAll !== S.releaseAllEpoch) throw new Error(RELEASED_MSG)
      }
      if (receipt || waited) guard()
      const hasTabsGet = typeof chrome.tabs?.get === 'function'
      if (!hasTabsGet && receipt) {
        out.receipt = {
          beforeUrl: url || '', beforeTitle: '', url: out.url || url || '', title: '',
          navigated: waited, originChanged: false, protectedSite: false, pendingDialog: null,
          liveUpdate: null, unverified: true, controlEpoch: S.controlEpoch.get(t.id) || 0,
          navGeneration: S.mainNavGeneration.get(t.id) || 0,
        }
        return out
      }
      const landed = hasTabsGet
        ? await pageAccess(t.id, { frames: false })
        : { url: t.pendingUrl || t.url || '', committedUrl: t.url || '', committedSameOrigin: false, title: '' }
      if (receipt || waited) guard()
      const landedOrigin = originOf(landed.url)
      const committedOrigin = originOf(landed.committedUrl || '')
      const committedMismatch = Boolean(reqOrigin) && Boolean(committedOrigin) && committedOrigin !== reqOrigin
      const notYetStarted = !waited && !landed.reason && (!landed.url || landed.url === 'about:blank') && !committedMismatch
      const unexpectedCross = !notYetStarted && (landed.reason === 'protected' || (Boolean(reqOrigin) && (!landedOrigin || reqOrigin !== landedOrigin)))
      let after = notYetStarted
        ? { url: url || '', committedUrl: '', committedSameOrigin: false, title: '', live: [], secrets: [] }
        : unexpectedCross
          ? { url: landedOrigin, committedUrl: landed.committedUrl || '', committedSameOrigin: Boolean(landed.committedSameOrigin), title: '', live: [], secrets: [], ...(landed.reason && { reason: landed.reason }) }
          : committedMismatch
            ? { url: landedOrigin || reqOrigin, committedUrl: landed.committedUrl, committedSameOrigin: false, title: '', live: [], secrets: [] }
            : (receipt ? await receiptState(t.id, deadline, guard, [], reqOrigin || undefined, url || undefined) : landed)
      if (receipt || waited) guard()
      const finalOrigin = originOf(after.url)
      const finalCommittedOrigin = originOf(after.committedUrl || '')
      const finalCommittedMismatch = Boolean(reqOrigin) && Boolean(finalCommittedOrigin) && finalCommittedOrigin !== reqOrigin
      const finalCross = !notYetStarted && (unexpectedCross || after.reason === 'protected' || after.reason === 'origin_changed' ||
        (Boolean(reqOrigin) && (!finalOrigin || reqOrigin !== finalOrigin)))
      if (finalCross) {
        after = { url: finalOrigin, committedUrl: after.committedUrl || '', committedSameOrigin: Boolean(after.committedSameOrigin), title: '', live: [], secrets: [], ...(after.reason && { reason: after.reason }) }
      } else if (finalCommittedMismatch) {
        after = { ...after, url: finalOrigin || reqOrigin, committedSameOrigin: false, title: '', live: [], secrets: [] }
      }
      if (receipt) {
        const baseline = { url: url || '', title: '', live: [] }
        out.receipt = receiptOf(t.id, baseline, after, undefined, [], !finalCross && !finalCommittedMismatch)
        if (finalCross || finalCommittedMismatch) {
          out.receipt.url = finalCross ? finalOrigin : (finalOrigin || reqOrigin)
          out.receipt.title = ''
          out.receipt.liveUpdate = null
          if (finalCross) out.receipt.originChanged = true
          if (out.receipt.pendingDialog) {
            out.receipt.pendingDialog = (!after.committedSameOrigin || finalCommittedMismatch)
              ? null : { ...out.receipt.pendingDialog, message: '' }
          }
        }
        if (out.receipt.protectedSite && hasProtectedSites() && !isUrlAllowed(t.id, baseline.url)) {
          try { out.receipt.beforeUrl = new URL(baseline.url).origin } catch { out.receipt.beforeUrl = '' }
        }
        out.url = out.receipt.url
        out.title = out.receipt.title
        if (out.receipt.protectedSite) out.protectedSite = true
      } else if (finalCross || finalCommittedMismatch) {
        out.url = finalCross ? finalOrigin : (finalOrigin || reqOrigin)
        out.title = ''
        if (after.reason === 'protected') out.protectedSite = true
      }
    }
    return out
  },

  async close({ tabId }) {
    await chrome.tabs.remove(Number(tabId))
    return { closed: Number(tabId) }
  },

  async eval({ tabId, expression, userGesture = false, timeoutMs, controlEpoch, requireControl = false, noReattach = false }) {
    const id = Number(tabId)
    const startEpoch = S.controlEpoch.get(id) || 0
    const dl = timeoutMs != null ? Date.now() + timeoutMs : undefined
    const check = (Number.isInteger(controlEpoch) || requireControl || noReattach)
      ? makeClickGuard(tabId, dl, () => {
        if (noReattach && !S.attached.has(id)) throw new Error(RELEASED_MSG)
        if (Number.isInteger(controlEpoch) && (S.controlEpoch.get(id) || 0) !== controlEpoch) throw new Error(RELEASED_MSG)
        if (requireControl && (S.controlEpoch.get(id) || 0) !== startEpoch) throw new Error(RELEASED_MSG)
      })
      : undefined
    if (check) check()
    const value = await evaluate(tabId, expression, userGesture === true, timeoutMs, check)
    if ((requireControl || noReattach) && check) check()
    return { value, controlEpoch: startEpoch, navGeneration: S.mainNavGeneration.get(id) || 0 }
  },

  async cdp({ tabId, method, params, timeoutMs, controlEpoch, noReattach = false, releaseOnlyForAttachSeq, guard = shotGuard(tabId) }) {
    const id = Number(tabId)
    if (Number.isInteger(releaseOnlyForAttachSeq) && method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      const startReleaseAll = S.releaseAllEpoch
      const startEpoch = Number.isInteger(controlEpoch) ? controlEpoch : (S.controlEpoch.get(id) || 0)
      const sessionOk = () => S.attached.has(id) && S.attachSeq.get(id) === releaseOnlyForAttachSeq &&
        !S.releasing.has(id) && !S.paused && S.releaseAllEpoch === startReleaseAll &&
        (S.controlEpoch.get(id) || 0) === startEpoch
      if (!sessionOk()) return { result: {}, skipped: true }
      const dl = timeoutMs != null ? Date.now() + timeoutMs : undefined
      const fg = resolveFrameGuards(tabId, dl)
      await (dl !== undefined ? within(fg.verifyFramesOnly(), timeLeft(dl), '检查受保护网站超时') : fg.verifyFramesOnly())
      if (!sessionOk()) return { result: {}, skipped: true }
      const url = S.tabUrl.get(id)
      if (isExtUrl(url) || (hasProtectedSites() && url && !isUrlAllowed(id, url))) throw new Error('USER_DENIED_SENSITIVE')
      const r = await chrome.debugger.sendCommand({ tabId: id }, method, params || {})
      return { result: r, attachSeq: S.attachSeq.get(id) || 0, controlEpoch: S.controlEpoch.get(id) || 0 }
    }
    const check = (Number.isInteger(controlEpoch) || noReattach)
      ? () => {
        if (noReattach && (S.paused || S.releasing.has(id) || !S.attached.has(id))) throw new Error(RELEASED_MSG)
        if (Number.isInteger(controlEpoch) && (S.controlEpoch.get(id) || 0) !== controlEpoch) throw new Error(RELEASED_MSG)
      }
      : undefined
    if (check) check()
    checkCdp(method, params)
    if (method === 'Network.getCookies') {
      const current = new URL((await chrome.tabs.get(id)).url)
      if (!['http:', 'https:'].includes(current.protocol) || params.urls.some(url => new URL(url).hostname !== current.hostname))
        throw new Error('Network.getCookies urls 必须与当前页同主机')
    }
    if (method === 'Page.navigateToHistoryEntry') {
      // 后退 / 前进到历史里的扩展页面也算「导航到扩展页面」
      const h = await send(tabId, 'Page.getNavigationHistory', {}, timeoutMs, check)
      const e = (h.entries || []).find((x) => x.id === (params || {}).entryId)
      if (e && isExtUrl(e.url)) throw new Error('扩展页面（chrome-extension://）不能被自动化操作')
    }
    if (method === 'Network.getResponseBody' && hasProtectedSites()) {
      // 响应体可能是别的标签页 / 别的网站 / 受保护站重定向到 CDN 的接口：核对整条重定向链 + 发起页面来源
      const rid = params?.requestId
      const rec = rid == null ? null
        : S.netPending.get(`${id}/${rid}`) || S.NET.findLast((n) => n.tabId === id && n.id === rid)
      const chain = [...new Set([rec?.url, ...(rec?.urls || []), rec?.pageUrl].filter((u) => typeof u === 'string' && u))]
      if (!rec || !chain.length)
        throw new Error('USER_DENIED_SENSITIVE 找不到这条网络请求的记录：开着受保护网站时，只能读这个标签页里记录在案的请求的响应')
      for (const u of chain) {
        if (!isUrlAllowed(id, u)) await ensureUrlAllowed(id, u, { op: 'cdp' })
      }
    }
    const meta = {}
    if (typeof method === 'string' && method.startsWith('Input.')) {
      const fg = resolveFrameGuards(tabId, timeoutMs != null ? Date.now() + timeoutMs : undefined, check)
      await fg.verifyFrames()
      return { result: await send(tabId, method, params || {}, timeoutMs, fg.pGuard, meta), attachSeq: meta.attachSeq || 0, controlEpoch: S.controlEpoch.get(id) || 0 }
    }
    const run = (check2 = check) => send(tabId, method, params || {}, timeoutMs, check2, meta)
    const shoot = () => guardedShot(guard, () => run(() => { check?.(); guard.alive() }))
    return { result: await (method === 'Page.captureScreenshot' ? shoot() : run()), attachSeq: meta.attachSeq || 0, controlEpoch: S.controlEpoch.get(id) || 0 }
  },

  async historyNav({ tabId, action, controlEpoch, noReattach = false, timeoutMs = 20000 }) {
    if (!['back', 'forward', 'reload'].includes(action)) throw new Error(`不支持的历史导航动作: ${action}`)
    const id = Number(tabId), deadline = Date.now() + timeoutMs
    const globalEpoch = S.releaseAllEpoch
    if (S.paused) throw new Error(PAUSED_MSG)
    if (S.releasing.has(id)) throw new Error(RELEASED_MSG)
    if (Number.isInteger(controlEpoch) && (S.controlEpoch.get(id) || 0) !== controlEpoch) throw new Error(RELEASED_MSG)
    if (noReattach && !S.attached.has(id)) throw new Error(RELEASED_MSG)
    await within(ensure(id), timeLeft(deadline), '等待调试器超时')
    const epoch = Number.isInteger(controlEpoch) ? controlEpoch : (S.controlEpoch.get(id) || 0)
    const seq = S.attachSeq.get(id)
    const guard = () => {
      if (S.paused) throw new Error(PAUSED_MSG)
      if (!S.attached.has(id) || S.attachSeq.get(id) !== seq || S.releasing.has(id) ||
          (S.controlEpoch.get(id) || 0) !== epoch || S.releaseAllEpoch !== globalEpoch) {
        throw new Error(RELEASED_MSG)
      }
    }
    guard()
    if (action === 'reload') {
      await send(id, 'Page.reload', {}, timeLeft(deadline), guard)
    } else {
      const h = await send(id, 'Page.getNavigationHistory', {}, timeLeft(deadline), guard)
      guard()
      if (S.syntheticBlankEntry.get(id) === true) {
        if (Array.isArray(h.entries) && h.entries[0]?.url === 'about:blank' && h.entries[0]?.id != null) {
          S.syntheticBlankEntry.set(id, h.entries[0].id)
        } else {
          S.syntheticBlankEntry.delete(id)
        }
      }
      const i = h.currentIndex + (action === 'back' ? -1 : 1)
      if (i < 0 || i >= (h.entries || []).length) {
        throw new Error(action === 'back' ? 'NAV_HISTORY_FIRST 已经是历史第一页，不能再后退' : 'NAV_HISTORY_LAST 已经是历史最后一页，不能再前进')
      }
      const entry = h.entries[i]
      if (action === 'back' && i === 0 && entry?.url === 'about:blank' &&
          S.syntheticBlankEntry.get(id) != null && S.syntheticBlankEntry.get(id) === entry.id) {
        throw new Error('NAV_HISTORY_FIRST 已经是历史第一页，不能再后退')
      }
      if (entry && isExtUrl(entry.url)) throw new Error('扩展页面（chrome-extension://）不能被自动化操作')
      await send(id, 'Page.navigateToHistoryEntry', { entryId: entry.id }, timeLeft(deadline), guard)
    }
    return { ok: true, action, controlEpoch: epoch }
  },

  async nav({ tabId, url, wait = 'load', timeoutMs = 30000, receipt = false }) {
    const phase = waitPhase(wait)
    const deadline = Date.now() + timeoutMs
    const id = Number(tabId), epoch = S.controlEpoch.get(id) || 0, globalEpoch = S.releaseAllEpoch
    const guard = () => {
      if (S.paused) throw new Error(PAUSED_MSG)
      if (S.releasing.has(id) || (S.controlEpoch.get(id) || 0) !== epoch || globalEpoch !== S.releaseAllEpoch) throw new Error(RELEASED_MSG)
    }
    await within(ensure(id), timeoutMs, '等待调试器超时')
    guard()
    const before = receipt && await receiptState(id, deadline, guard)
    const watcher = phase !== 'none' && watchLifecycle(id, phase, deadline)
    let r, loaded = null
    try {
      r = await send(id, 'Page.navigate', { url }, timeLeft(deadline), guard)
      if (r.errorText) throw new Error(r.errorText)
      if (watcher) {
        watcher.bind(r)
        if (r.frameId && !r.loaderId) {
          if (phase !== 'idle') {
            loaded = true
          } else {
            const idleStart = Date.now()
            loaded = false
            while (Date.now() < deadline) {
              guard()
              const busy = [...S.netPending.values()].some(n => n.tabId === id && !['EventSource', 'WebSocket'].includes(n.type))
              if (!busy && Date.now() - Math.max(idleStart, S.netChanged.get(id) || 0) >= 500) {
                loaded = true
                break
              }
              await sleep(Math.min(25, Math.max(1, deadline - Date.now())))
            }
          }
        } else {
          loaded = await watcher.promise
        }
        if (loaded instanceof Error) throw loaded
      }
    } finally { if (watcher) watcher.finish(false) }
    guard()
    if (typeof chrome.tabs?.get !== 'function') {
      const out = { url: url || '', title: '', frameId: r.frameId, waited: !!watcher, loaded }
      if (receipt) {
        out.receipt = {
          beforeUrl: before?.url || '', beforeTitle: before?.title || '', url: url || '', title: '',
          navigated: true, originChanged: false, protectedSite: false, pendingDialog: null,
          liveUpdate: null, unverified: true, controlEpoch: S.controlEpoch.get(id) || 0,
          navGeneration: S.mainNavGeneration.get(id) || 0,
        }
      }
      return out
    }
    const landed = await pageAccess(id, { frames: false })
    const reqOrigin = originOf(url)
    const landedOrigin = originOf(landed.url)
    const committedOrigin = originOf(landed.committedUrl || '')
    const committedMismatch = Boolean(reqOrigin) && Boolean(committedOrigin) && committedOrigin !== reqOrigin
    const unexpectedCross = landed.reason === 'protected' || (Boolean(reqOrigin) && (!landedOrigin || reqOrigin !== landedOrigin))
    let after = unexpectedCross
      ? { url: landedOrigin, committedUrl: landed.committedUrl || '', committedSameOrigin: Boolean(landed.committedSameOrigin), title: '', live: [], secrets: [], ...(landed.reason && { reason: landed.reason }) }
      : committedMismatch
        ? { url: landedOrigin || reqOrigin, committedUrl: landed.committedUrl, committedSameOrigin: false, title: '', live: [], secrets: [] }
        : (receipt ? await receiptState(id, deadline, guard, [], reqOrigin || undefined, url || undefined) : landed)
    guard()
    const finalOrigin = originOf(after.url)
    const finalCommittedOrigin = originOf(after.committedUrl || '')
    const finalCommittedMismatch = Boolean(reqOrigin) && Boolean(finalCommittedOrigin) && finalCommittedOrigin !== reqOrigin
    const finalCross = unexpectedCross || after.reason === 'protected' || after.reason === 'origin_changed' ||
      (Boolean(reqOrigin) && (!finalOrigin || reqOrigin !== finalOrigin))
    if (finalCross) {
      after = { url: finalOrigin, committedUrl: after.committedUrl || '', committedSameOrigin: Boolean(after.committedSameOrigin), title: '', live: [], secrets: [], ...(after.reason && { reason: after.reason }) }
    } else if (finalCommittedMismatch) {
      after = { ...after, url: finalOrigin || reqOrigin, committedSameOrigin: false, title: '', live: [], secrets: [] }
    }
    const result = {
      url: finalCross ? finalOrigin : finalCommittedMismatch ? (finalOrigin || reqOrigin) : (after.url || url),
      title: finalCross || finalCommittedMismatch ? '' : after.title,
      frameId: r.frameId, waited: !!watcher, loaded,
    }
    if (after.reason === 'protected') Object.assign(result, { url: after.url, protectedSite: true,
      note: '跳到了受保护网站，标题和地址已隐藏；接下来在这个页面上读或操作都要用户先在弹窗里放行' })
    if (receipt) {
      const rct = receiptOf(id, before, after, undefined, [], !finalCross && !finalCommittedMismatch)
      rct.navigated = true
      rct.originChanged = finalCross || rct.protectedSite
      if (finalCross || finalCommittedMismatch) {
        rct.url = finalCross ? finalOrigin : (finalOrigin || reqOrigin)
        rct.title = ''
        rct.liveUpdate = null
        if (rct.pendingDialog) {
          rct.pendingDialog = (!after.committedSameOrigin || finalCommittedMismatch)
            ? null : { ...rct.pendingDialog, message: '' }
        }
      }
      result.receipt = rct
      result.url = rct.url
      result.title = rct.title
    }
    return result
  },

  async click({ tabId, x, y, clickCount, button, chooser, noCursor, timeoutMs, expectedNavGen, expectedDocToken, expectedUrl, expectedUrlHash }, { deadline, check, pressCheck, verifyFrames, verifyFramesOnly, beforePress, docBinding, expectedNavGen: optNavGen, releaseBinding, releaseNavGen } = {}) {
    const dl = deadline ?? (timeoutMs != null ? Date.now() + timeoutMs : undefined)
    const navGen = Number.isInteger(optNavGen) ? optNavGen : (Number.isInteger(expectedNavGen) ? expectedNavGen : undefined)
    const fg = resolveFrameGuards(tabId, dl, check, pressCheck, verifyFrames, verifyFramesOnly, navGen)
    const binding = docBinding || ((expectedDocToken != null || expectedUrl || expectedUrlHash)
      ? { ...(expectedDocToken != null && { expectedDocToken }), ...(expectedUrl && { expectedUrl }), ...(expectedUrlHash && { expectedUrlHash }) }
      : undefined)
    const relGen = releaseNavGen ?? navGen ?? (S.mainNavGeneration.get(Number(tabId)) || 0)
    return clickPoint(tabId, x, y, {
      deadline: dl, check: fg.guard, pressCheck: fg.pGuard, verifyFrames: fg.verifyFrames, verifyFramesOnly: fg.verifyFramesOnly, beforePress, docBinding: binding, expectedNavGen: navGen, releaseBinding, releaseNavGen: relGen, clickCount, button, chooser,
      cursor: noCursor ? null : { label: `${labels[S.UI_LANG].click} (${Math.round(x)}, ${Math.round(y)})` },
    })
  },

  async clickEl({ tabId, selector, chooser, clickCount, button, noCursor, timeoutMs, expectedNavGen }, { deadline, check, pressCheck, verifyFrames, verifyFramesOnly, beforePress: extraBeforePress, docBinding, expectedNavGen: optNavGen, releaseBinding, releaseNavGen } = {}) {
    const dl = deadline ?? (timeoutMs != null ? Date.now() + timeoutMs : undefined)
    const navGen = Number.isInteger(optNavGen) ? optNavGen : (Number.isInteger(expectedNavGen) ? expectedNavGen : undefined)
    const relGen = releaseNavGen ?? navGen ?? (S.mainNavGeneration.get(Number(tabId)) || 0)
    const fg = resolveFrameGuards(tabId, dl, check, pressCheck, verifyFrames, verifyFramesOnly, navGen)
    const guard = fg.guard, pGuard = fg.pGuard
    verifyFrames = fg.verifyFrames; verifyFramesOnly = fg.verifyFramesOnly
    const pt = await pointOf(tabId, `
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      let target = el;
      const r0 = el.getBoundingClientRect();
      if (r0.width < 1 || r0.height < 1) {
        const inner = [...el.querySelectorAll('*')].find(__dsh_visible);
        if (inner) target = inner;
      }
      if (!__dsh_visible(target) && !target.getBoundingClientRect().width) return null;
      const res = await __dsh_point(target);
      if (!res) return null;
      const covHit = res.occluded && typeof document.elementFromPoint === 'function' ? document.elementFromPoint(res.x, res.y) : null;
      const insideAnc = (node, anc) => {
        while (node) {
          if (anc && typeof anc.contains === 'function' && anc.contains(node)) return true;
          if (node === anc) return true;
          node = node.getRootNode ? node.getRootNode().host : null;
        }
        return false;
      };
      const isAncestor = covHit && (covHit === document.body || covHit === document.documentElement || insideAnc(target, covHit));
      window.__dshClickElTarget = {
        el: typeof WeakRef === 'function' ? new WeakRef(target) : target,
        cover: covHit && !isAncestor ? (typeof WeakRef === 'function' ? new WeakRef(covHit) : covHit) : null,
      };
      return res;
    `, dl, guard)
    const beforePress = async () => {
      if (extraBeforePress) await extraBeforePress()
      const ok = await evaluate(tabId, `(() => {
        const ref = window.__dshClickElTarget;
        delete window.__dshClickElTarget;
        if (!ref) return false;
        const deref = (r) => (r && typeof r.deref === 'function' ? r.deref() : r);
        const el = deref(ref.el);
        const cov = deref(ref.cover);
        if (!el || el.isConnected === false) return false;
        const inside = (node, ancestor) => {
          while (node) {
            if (ancestor && typeof ancestor.contains === 'function' && ancestor.contains(node)) return true;
            if (node === ancestor) return true;
            node = node.getRootNode ? node.getRootNode().host : null;
          }
          return false;
        };
        if (typeof document.elementFromPoint === 'function') {
          const px = ${Math.round(pt.x)}, py = ${Math.round(pt.y)};
          const hit = document.elementFromPoint(px, py);
          if (!hit) return false;
          const visibleInClip = (node) => {
            let anc = node.parentElement || (node.getRootNode && node.getRootNode().host) || null;
            const clipRe = /hidden|clip|auto|scroll/;
            while (anc && anc !== document.body && anc !== document.documentElement) {
              const as = typeof getComputedStyle === 'function' ? getComputedStyle(anc) : null;
              const cx = clipRe.test(as?.overflowX || as?.overflow || '');
              const cy = clipRe.test(as?.overflowY || as?.overflow || '');
              if ((cx || cy) && typeof anc.getBoundingClientRect === 'function') {
                const ar = anc.getBoundingClientRect();
                if (cx && (ar.width <= 0 || px < ar.left || px > ar.right)) return false;
                if (cy && (ar.height <= 0 || py < ar.top || py > ar.bottom)) return false;
              }
              anc = anc.parentElement || (anc.getRootNode && anc.getRootNode().host) || null;
            }
            return true;
          };
          const clickableAnc = (node) => {
            if (!node || node === document.body || node === document.documentElement) return false;
            const tag = node.tagName;
            if (tag === 'A' || tag === 'BUTTON' || tag === 'LABEL' || tag === 'SUMMARY') return true;
            const role = typeof node.getAttribute === 'function' ? (node.getAttribute('role') || '') : '';
            if (/^(button|link|tab|menuitem|option|checkbox|radio|switch)$/i.test(role)) return true;
            if (typeof node.onclick === 'function' || (typeof node.getAttribute === 'function' && (node.getAttribute('onclick') || node.getAttribute('tabindex') != null))) return true;
            const hs = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null;
            return hs?.cursor === 'pointer';
          };
          const ancestorOk = inside(el, hit) && clickableAnc(hit) && visibleInClip(el) &&
            typeof getComputedStyle === 'function' && getComputedStyle(el)?.pointerEvents === 'none';
          const onTarget = inside(hit, el) || ancestorOk;
          const onSameCover = Boolean(cov) && cov !== document.body && cov !== document.documentElement && !inside(el, cov) && inside(hit, cov);
          if (!onTarget && !onSameCover) return false;
        }
        return true;
      })()`, false, dl && timeLeft(dl), guard)
      if (!ok) throw new Error('目标元素在点击前已变化或被容器裁切遮挡，已中止点击')
    }
    const hit = await clickPoint(tabId, pt.x, pt.y, {
      deadline: dl, check: guard, pressCheck: pGuard, verifyFrames, verifyFramesOnly, beforePress, docBinding, expectedNavGen: navGen, releaseBinding, releaseNavGen: relGen, clickCount, button, chooser,
      cursor: noCursor ? null : { label: `${labels[S.UI_LANG].click} ${pt.text || pt.tag}` },
    })
    return { ...hit, target: pt, ...(pt.occluded && { occluded: pt.occluded }) }
  },

  async clickText({ tabId, text, exact = true, index = 0, chooser, clickCount, button, noCursor, timeoutMs, expectedNavGen }, { deadline, check, pressCheck, verifyFrames, verifyFramesOnly, beforePress: extraBeforePress, docBinding, expectedNavGen: optNavGen, releaseBinding, releaseNavGen } = {}) {
    const dl = deadline ?? (timeoutMs != null ? Date.now() + timeoutMs : undefined)
    const navGen = Number.isInteger(optNavGen) ? optNavGen : (Number.isInteger(expectedNavGen) ? expectedNavGen : undefined)
    const relGen = releaseNavGen ?? navGen ?? (S.mainNavGeneration.get(Number(tabId)) || 0)
    const fg = resolveFrameGuards(tabId, dl, check, pressCheck, verifyFrames, verifyFramesOnly, navGen)
    const guard = fg.guard, pGuard = fg.pGuard
    verifyFrames = fg.verifyFrames; verifyFramesOnly = fg.verifyFramesOnly
    const pt = await pointOf(tabId, `
      const want = __dsh_norm(${JSON.stringify(text)});
      const SEL = 'a,button,input,textarea,select,label,summary,[role=button],[role=link],[role=tab],[role=menuitem],[onclick],[contenteditable=true],li,td,th,h1,h2,h3,h4,span,div,p';
      const all = [...document.querySelectorAll(SEL)].filter(__dsh_visible);
      const label = (el) => __dsh_norm(el.innerText || (['button', 'submit', 'reset'].includes(el.type) ? el.value : '') || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '');
      let hit = all.filter((el) => label(el) === want);
      if (!hit.length && ${exact ? 'false' : 'true'}) hit = all.filter((el) => label(el).includes(want));
      if (!hit.length) return null;
      hit.sort((a, b) => { const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect(); return ra.width * ra.height - rb.width * rb.height; });
      const el = hit[Math.min(${Number(index) || 0}, hit.length - 1)];
      // 元素框常常比可见按钮大得多（<a> 里塞满空白），点框中心会落在按钮外面。
      // 先找承载这段文字的文本节点，把对应元素滚进视口后再用 Range 拿它的精确视口坐标。
      const findTextNode = (root, needle) => {
        const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = w.nextNode())) {
          const t = __dsh_norm(n.nodeValue || '');
          if (!t) continue;
          if (t === needle || t.includes(needle)) {
            const rg = document.createRange();
            rg.selectNodeContents(n);
            const rc = rg.getBoundingClientRect();
            if (rc.width > 0 && rc.height > 0) return n;
          }
        }
        return null;
      };
      const textNode = findTextNode(el, want);
      await __dsh_scroll_wait((textNode && textNode.parentElement) || el);
      if (el.isConnected === false) return null;
      const pr = el.getBoundingClientRect();
      if (pr.width < 1 || pr.height < 1) return null;
      // 虚拟列表滚后可能复用原 DOM / 文本节点并换掉文字，必须按原始 exact 条件重新校验
      const afterLabel = label(el);
      const labelOk = afterLabel === want || (${exact ? 'false' : 'true'} && afterLabel.includes(want));
      if (!labelOk) return null;
      if (textNode) {
        const nodeText = __dsh_norm(textNode.nodeValue || '');
        const nodeStillMatches = textNode.isConnected !== false &&
          (typeof el.contains !== 'function' || el.contains(textNode)) &&
          (nodeText === want || nodeText.includes(want));
        const liveNode = nodeStillMatches ? textNode : findTextNode(el, want);
        if (!liveNode) return null;
        const rg = document.createRange();
        rg.selectNodeContents(liveNode);
        const tr = rg.getBoundingClientRect();
        if (tr.width < 1 || tr.height < 1) return null;
        const tl = tr.left != null ? tr.left : tr.x, tt = tr.top != null ? tr.top : tr.y;
        const cx = Math.round(tl + tr.width / 2), cy = Math.round(tt + tr.height / 2);
        const pl = pr.left != null ? pr.left : pr.x, pt0 = pr.top != null ? pr.top : pr.y;
        const cov = __dsh_cover(el, cx, cy);
        const covHit = cov.occluded && typeof document.elementFromPoint === 'function' ? document.elementFromPoint(cx, cy) : null;
        const insideAnc = (node, anc) => {
          while (node) {
            if (anc && typeof anc.contains === 'function' && anc.contains(node)) return true;
            if (node === anc) return true;
            node = node.getRootNode ? node.getRootNode().host : null;
          }
          return false;
        };
        const isAnc = covHit && (covHit === document.body || covHit === document.documentElement || insideAnc(el, covHit));
        window.__dshClickTextTarget = {
          el: typeof WeakRef === 'function' ? new WeakRef(el) : el,
          textNode: typeof WeakRef === 'function' ? new WeakRef(liveNode) : liveNode,
          cover: covHit && !isAnc ? (typeof WeakRef === 'function' ? new WeakRef(covHit) : covHit) : null,
        };
        return { ...cov, x: cx, y: cy,
                 text: (el.innerText || '').trim().slice(0, 60), tag: el.tagName.toLowerCase(),
                 rect: [Math.round(pl), Math.round(pt0), Math.round(pr.width), Math.round(pr.height)],
                 textRect: [Math.round(tl), Math.round(tt), Math.round(tr.width), Math.round(tr.height)] };
      }
      const ex = pr.left + pr.width / 2, ey = pr.top + pr.height / 2;
      const cov = __dsh_cover(el, ex, ey);
      const covHit = cov.occluded && typeof document.elementFromPoint === 'function' ? document.elementFromPoint(ex, ey) : null;
      const insideAnc2 = (node, anc) => {
        while (node) {
          if (anc && typeof anc.contains === 'function' && anc.contains(node)) return true;
          if (node === anc) return true;
          node = node.getRootNode ? node.getRootNode().host : null;
        }
        return false;
      };
      const isAnc2 = covHit && (covHit === document.body || covHit === document.documentElement || insideAnc2(el, covHit));
      window.__dshClickTextTarget = {
        el: typeof WeakRef === 'function' ? new WeakRef(el) : el,
        textNode: null,
        cover: covHit && !isAnc2 ? (typeof WeakRef === 'function' ? new WeakRef(covHit) : covHit) : null,
      };
      return { ...cov, x: ex, y: ey, tag: el.tagName.toLowerCase(),
               text: __dsh_norm(el.innerText || (['button', 'submit', 'reset'].includes(el.type) ? el.value : '') || el.getAttribute('aria-label') ||
                 el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || '').slice(0, 512) };
    `, dl, guard)
    // mouseMoved 后、mousePressed 前始终核对坐标命中元素，防止遮挡消失或悬停重排后误点同行/邻行同名按钮
    const beforePress = async () => {
      if (extraBeforePress) await extraBeforePress()
      const ok = await evaluate(tabId, `(() => {
        const ref = window.__dshClickTextTarget;
        delete window.__dshClickTextTarget;
        const want = ${JSON.stringify(String(text || '').replace(/\s+/g, ' ').trim())};
        const exact = ${Boolean(exact)};
        const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
        const label = (el) => norm(el && (el.innerText || (['button', 'submit', 'reset'].includes(el.type) ? el.value : '') ||
          (typeof el.getAttribute === 'function' ? (el.getAttribute('aria-label') || el.getAttribute('placeholder') || '') : '')));
        const match = (s) => s === want || (!exact && s.includes(want));
        const inside = (node, ancestor) => {
          while (node) {
            if (ancestor && typeof ancestor.contains === 'function' && ancestor.contains(node)) return true;
            if (node === ancestor) return true;
            node = node.getRootNode ? node.getRootNode().host : null;
          }
          return false;
        };
        const deref = (r) => (r && typeof r.deref === 'function' ? r.deref() : r);
        if (!ref) return false;
        const el = deref(ref.el);
        const cov = deref(ref.cover);
        if (!el || el.isConnected === false) return false;
        if (!match(label(el))) return false;
        if (ref.textNode) {
          const tn = deref(ref.textNode);
          const nt = norm((tn && tn.nodeValue) || '');
          if (!tn || tn.isConnected === false || (typeof el.contains === 'function' && !el.contains(tn) && tn.parentElement !== el) || !(nt === want || nt.includes(want))) {
            return false;
          }
        }
        if (typeof document.elementFromPoint === 'function') {
          const px = ${Math.round(pt.x)}, py = ${Math.round(pt.y)};
          const hit = document.elementFromPoint(px, py);
          if (!hit) return false;
          const visibleInClip = (node) => {
            let anc = node.parentElement || (node.getRootNode && node.getRootNode().host) || null;
            const clipRe = /hidden|clip|auto|scroll/;
            while (anc && anc !== document.body && anc !== document.documentElement) {
              const as = typeof getComputedStyle === 'function' ? getComputedStyle(anc) : null;
              const cx = clipRe.test(as?.overflowX || as?.overflow || '');
              const cy = clipRe.test(as?.overflowY || as?.overflow || '');
              if ((cx || cy) && typeof anc.getBoundingClientRect === 'function') {
                const ar = anc.getBoundingClientRect();
                if (cx && (ar.width <= 0 || px < ar.left || px > ar.right)) return false;
                if (cy && (ar.height <= 0 || py < ar.top || py > ar.bottom)) return false;
              }
              anc = anc.parentElement || (anc.getRootNode && anc.getRootNode().host) || null;
            }
            return true;
          };
          const clickableAnc = (node) => {
            if (!node || node === document.body || node === document.documentElement) return false;
            const tag = node.tagName;
            if (tag === 'A' || tag === 'BUTTON' || tag === 'LABEL' || tag === 'SUMMARY') return true;
            const role = typeof node.getAttribute === 'function' ? (node.getAttribute('role') || '') : '';
            if (/^(button|link|tab|menuitem|option|checkbox|radio|switch)$/i.test(role)) return true;
            if (typeof node.onclick === 'function' || (typeof node.getAttribute === 'function' && (node.getAttribute('onclick') || node.getAttribute('tabindex') != null))) return true;
            const hs = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null;
            return hs?.cursor === 'pointer';
          };
          const ancestorOk = inside(el, hit) && clickableAnc(hit) && visibleInClip(el) &&
            typeof getComputedStyle === 'function' && getComputedStyle(el)?.pointerEvents === 'none';
          const onTarget = inside(hit, el) || ancestorOk;
          const onSameCover = Boolean(cov) && cov !== document.body && cov !== document.documentElement && !inside(el, cov) && inside(hit, cov);
          if (!onTarget && !onSameCover) return false;
        }
        return true;
      })()`, false, dl && timeLeft(dl), guard)
      if (!ok) throw new Error('目标文字在点击前已变化，已中止点击')
    }
    const hit = await clickPoint(tabId, pt.x, pt.y, {
      deadline: dl, check: guard, pressCheck: pGuard, verifyFrames, verifyFramesOnly, beforePress, docBinding, expectedNavGen: navGen, releaseBinding, releaseNavGen: relGen, clickCount, button, chooser,
      cursor: noCursor ? null : { label: `${labels[S.UI_LANG].click} ${pt.text || pt.tag}` },
    })
    return { ...hit, target: pt, ...(pt.occluded && { occluded: pt.occluded }) }
  },

  async type({ tabId, text, selector, clear = false, submit = false, chooser, noCursor, timeoutMs, expectedNavGen }, { deadline, check, pressCheck, verifyFrames, verifyFramesOnly, beforePress, docBinding, docGuardJs = '', expectedNavGen: optNavGen, releaseBinding, releaseNavGen, onSensitive, verifyPressTarget, selectText, onTyped, maskLabel = false } = {}) {
    const id = Number(tabId)
    const dl = deadline ?? (timeoutMs != null ? Date.now() + timeoutMs : undefined)
    const navGen = Number.isInteger(optNavGen) ? optNavGen : (Number.isInteger(expectedNavGen) ? expectedNavGen : undefined)
    const relGen = releaseNavGen ?? navGen ?? (S.mainNavGeneration.get(id) || 0)
    const fg = resolveFrameGuards(tabId, dl, check, pressCheck, verifyFrames, verifyFramesOnly, navGen)
    const guard = fg.guard, pGuard = fg.pGuard
    verifyFrames = fg.verifyFrames; verifyFramesOnly = fg.verifyFramesOnly
    const runBefore = async () => { if (beforePress) await beforePress(); await verifyFrames() }
    const budget = () => (dl !== undefined ? timeLeft(dl) : undefined)
    const cursorDeadline = () => (dl !== undefined ? dl : Date.now() + 1500)
    if (selector) await getOps().clickEl({ tabId, selector, noCursor, timeoutMs, expectedNavGen: navGen }, { deadline: dl, check: guard, pressCheck: pGuard, verifyFrames, verifyFramesOnly, beforePress, docBinding, expectedNavGen: navGen, releaseBinding, releaseNavGen: relGen })
    guard()
    await (dl !== undefined ? within(ensure(tabId), budget(), '等待调试器超时') : ensure(tabId))
    guard()
    // 名牌写上在输什么。只有确认焦点落在普通（非密码）输入框里才亮原文：焦点在 shadow DOM / 同源 iframe 里
    // 就往里找真正的焦点元素；找不到（跨域 iframe、关闭的 shadow root……）或者是密码/验证码样式的框，一律打码
    const sensitive = maskLabel || sensitiveValue(text)
    if (onSensitive && text) {
      const masked = sensitive || await evaluate(tabId, `(() => {
        let el = document.activeElement;
        while (el) {
          const next = el.shadowRoot?.activeElement || el.contentDocument?.activeElement;
          if (!next) break;
          el = next;
        }
        if (!el || (!['INPUT', 'TEXTAREA'].includes(el.tagName) && !el.isContentEditable)) return true;
        return (${isSensitiveField})(el, el.ownerDocument.defaultView.getComputedStyle(el), true)
          || el.getAttribute('inputmode') === 'numeric';
      })()`, false, budget(), guard).catch(() => true)
      if (masked) onSensitive(text)
      guard()
    }
    const shown = sensitive ? 'null' : JSON.stringify(text.length > 24 ? text.slice(0, 24) + '…' : text)
    if (!noCursor && S.showCursor) {
      if (!S.cursorReady.has(id)) {
        const cdl = cursorDeadline()
        const box = await evaluate(tabId, `(() => {
          let a = document.activeElement;
          for (let i = 0; a && i < 32; i++) {
            if (a.shadowRoot && a.shadowRoot.activeElement) { a = a.shadowRoot.activeElement; continue; }
            break;
          }
          if (!a || typeof a.getBoundingClientRect !== 'function') return null;
          const r = a.getBoundingClientRect();
          if (r.width < 1 || r.height < 1) return null;
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`, false, timeLeft(cdl)).catch((e) => {
          if (dl !== undefined && Date.now() >= dl) throw e
          return null
        })
        guard()
        if (box) {
          await cursorMove(tabId, box.x, box.y, { duration: 0, agentMs: 1500, deadline: cursorDeadline() }).catch((e) => {
            if (dl !== undefined) throw e
            return null
          })
        } else if (S.cursorPos.has(id)) {
          await injectCursor(tabId, cursorDeadline()).catch((e) => {
            if (dl !== undefined) throw e
            return false
          })
        }
      }
      guard()
      if (S.cursorReady.has(id)) {
        await cursorFx(tabId, `(() => {
          let a = document.activeElement;
          for (let i = 0; a && i < 32; i++) {
            if (a.shadowRoot && a.shadowRoot.activeElement) { a = a.shadowRoot.activeElement; continue; }
            if (a.tagName === 'IFRAME' || a.tagName === 'FRAME') { let d = null; try { d = a.contentDocument; } catch {} a = d && d.activeElement; continue; }
            break;
          }
          let plain = false;
          try {
            const st = (a.ownerDocument.defaultView || window).getComputedStyle(a);
            const sec = st.webkitTextSecurity || 'none';
            const ga = (k) => (typeof a.getAttribute === 'function' ? a.getAttribute(k) || '' : '');
            const fields = [a.name, a.id, a.autocomplete, ga('name'), ga('id'), ga('autocomplete'), ga('aria-label'), ga('placeholder'), ga('title')].filter(Boolean).join(' ');
            const masked = typeof a.getAttribute === 'function' && (${isSensitiveField})(a, st, true);
            plain = !masked && ((a.tagName === 'INPUT' && a.type !== 'password') || a.tagName === 'TEXTAREA' || a.isContentEditable) && sec === 'none' &&
              a.type !== 'tel' && !/one-time-code|current-password|new-password|cc-number|cc-csc/i.test(fields) &&
              a.inputMode !== 'numeric' && !/^numeric$/i.test(ga('inputmode')) &&
              !/code|verif|2fa|mfa|pin|otp|cvv|cvc|card|secret|token|pwd|pass|api[_-]?key|验证码|校验码|动态码|安全码|口令|密码|密钥|银行卡|卡号|令牌|парол|код\s*(?:подтвержд|доступа|безопасн|проверк)|смс[- ]?код|пин[- ]?код|секрет|токен|номер\s*карт/i.test(fields);
          } catch {}
          window.__dshCursor.beginAgent && window.__dshCursor.beginAgent(1500);
          window.__dshCursor.label(${JSON.stringify(labels[S.UI_LANG].type + ' ')} + (plain && ${!sensitive} ? ${shown} : '••••••'));
          return 1;
        })()`, cursorDeadline()).catch((e) => {
          if (dl !== undefined) throw e
          return undefined
        })
        if (S.cursorReady.has(id)) S.pageAgentUntil.set(id, Date.now() + 1500)
      }
    }
    guard()
    if (clear) {
      const cleared = selectText ? await selectText() : await evaluate(tabId, `(() => {
        ${docGuardJs}
        let el = document.activeElement;
        while (el) {
          const next = el.shadowRoot?.activeElement || el.contentDocument?.activeElement;
          if (!next) break;
          el = next;
        }
        if (!el || el.disabled || el.readOnly) return { ok: false };
        if (el.isContentEditable) {
          const range = el.ownerDocument.createRange();
          range.selectNodeContents(el);
          const sel = el.ownerDocument.getSelection();
          sel.removeAllRanges(); sel.addRange(range);
        } else if (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && /^(text|search|email|tel|password|url|number)$/.test(el.type))) el.select();
        else return { ok: false };
        return { ok: true };
      })()`, false, budget(), guard)
      if (cleared?.navigated) throw new Error('BATCH_NAVIGATED 页面在步骤之间已变化或刷新，已停止后续步骤')
      if (!cleared?.ok) throw new Error('当前焦点不是可编辑输入框')
      await runBefore()
      await pressKey(tabId, 'Backspace', { deadline: dl, check: pGuard, verifyFramesOnly, verifyPressTarget, docBinding, expectedNavGen: navGen, releaseBinding, releaseNavGen: relGen })
    }
    if (text.length) {
      await runBefore()
      await send(tabId, 'Input.insertText', { text }, budget(), pGuard, docBinding ? { docBinding, ...(verifyPressTarget && { verifyPressTarget, verifyFramesOnly }) } : undefined)
    }
    if (onTyped) await onTyped()
    if (submit) {
      const result = await withChooser(tabId, chooser, async () => {
        await runBefore()
        await pressKey(tabId, 'Enter', { deadline: dl, check: pGuard, verifyFramesOnly, verifyPressTarget, docBinding, expectedNavGen: navGen, releaseBinding, releaseNavGen: relGen })
        return { submitted: true }
      })
      return { typed: text.length, selector: selector || null, ...result }
    }
    return { typed: text.length, selector: selector || null }
  },

  // ── 读取类：让模型能"看"页面 ──────────────────────────────────────────────

  async text({ tabId, selector, limit = 8000 }) {
    const js = selector
      ? `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? (el.innerText || el.textContent || '') : null })()`
      : `document.body ? (document.body.innerText || '') : ''`
    const t = await evaluate(tabId, js)
    if (t === null) throw new Error(`没找到元素: ${selector}`)
    const s = String(t)
    const cut = s.length > limit
    return { text: cut ? s.slice(0, limit) + `\n…（截断，全文 ${s.length} 字）` : s, length: s.length, truncated: cut }
  },

  async html({ tabId, selector = 'body', limit = 4000 }) {
    const t = await evaluate(tabId, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.outerHTML : null })()`)
    if (t === null) throw new Error(`没找到元素: ${selector}`)
    const s = String(t)
    const cut = s.length > limit
    return { html: cut ? s.slice(0, limit) + `…（截断，全文 ${s.length} 字）` : s, length: s.length, truncated: cut }
  },

  async attr({ tabId, selector, name }) {
    const value = await evaluate(tabId, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.getAttribute(${JSON.stringify(name)}) : null })()`)
    return { selector, name, value }
  },

  async info({ tabId, noReattach = false, controlEpoch }) {
    const id = Number(tabId)
    if (Number.isInteger(controlEpoch) && (S.paused || S.releasing.has(id) || (S.controlEpoch.get(id) || 0) !== controlEpoch)) {
      throw new Error(RELEASED_MSG)
    }
    if (noReattach && (S.paused || S.releasing.has(id) || !S.attached.has(id))) {
      throw new Error(RELEASED_MSG)
    }
    const t = await chrome.tabs.get(id)
    let viewport = null
    try {
      if (!noReattach) await ensure(tabId)
      if (S.attached.has(id)) {
        const m = await send(tabId, 'Page.getLayoutMetrics')
        const v = m.cssVisualViewport
        viewport = { w: Math.round(v.clientWidth), h: Math.round(v.clientHeight), scrollY: Math.round(v.pageY) }
      }
    } catch {}
    return {
      tabId: id, url: t.url, title: t.title, status: t.status,
      windowId: t.windowId, active: t.active, attached: S.attached.has(id),
      viewport, pendingDialog: S.dialogs.get(id) || null,
    }
  },

  async waitFor({ tabId, selector, timeoutMs = 15000, visible = true }) {
    const deadline = Date.now() + Number(timeoutMs)
    const js = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      const vis = r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
      return { found: true, visible: vis, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), text: (el.innerText || '').trim().slice(0, 60) };
    })()`
    let last = null
    while (Date.now() < deadline) {
      last = await evaluate(tabId, js, false, Math.max(1, deadline - Date.now()))
      if (last && (!visible || last.visible)) return { ...last, waitedMs: Number(timeoutMs) - (deadline - Date.now()) }
      await sleep(Math.min(250, Math.max(0, deadline - Date.now())))
    }
    throw new Error(`等了 ${timeoutMs}ms 还没等到 ${selector}${last ? '（元素在，但不可见）' : ''}`)
  },

  // ── 输入类 ───────────────────────────────────────────────────────────────

  async hover({ tabId, x, y, selector, noCursor, timeoutMs, expectedNavGen }, { deadline, check, pressCheck, verifyFrames, verifyFramesOnly, beforePress, docBinding, verifyPressTarget } = {}) {
    const dl = deadline ?? (timeoutMs != null ? Date.now() + timeoutMs : undefined)
    const fg = resolveFrameGuards(tabId, dl, check, pressCheck, verifyFrames, verifyFramesOnly, expectedNavGen)
    const guard = fg.guard, pGuard = fg.pGuard
    verifyFrames = fg.verifyFrames
    let px = Number(x) || 0, py = Number(y) || 0, target = null
    if (selector) {
      const pt = await pointOf(tabId, `const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; return __dsh_point(el);`, dl, guard)
      px = pt.x; py = pt.y; target = pt
    }
    guard()
    if (!noCursor && S.showCursor) {
      await moveForAction(tabId, px, py, {
        check: guard,
        label: `${labels[S.UI_LANG].hover} ${target ? target.text || target.tag : `(${Math.round(px)}, ${Math.round(py)})`}`,
        deadline: dl,
        agentMs: 1500,
      })
    }
    if (beforePress) await beforePress()
    await verifyFrames()
    pGuard()
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(px), y: Math.round(py), buttons: 0 }, dl && timeLeft(dl), pGuard, docBinding ? { docBinding, ...(verifyPressTarget && { verifyPressTarget, verifyFramesOnly }) } : undefined)
    return { x: Math.round(px), y: Math.round(py), target }
  },

  async scroll({ tabId, x = 200, y = 200, deltaY = 600, deltaX = 0, noCursor, timeoutMs, expectedNavGen }, { deadline, check, pressCheck, verifyFrames, verifyFramesOnly, beforePress } = {}) {
    const id = Number(tabId)
    const dl = deadline ?? (timeoutMs != null ? Date.now() + timeoutMs : undefined)
    const fg = resolveFrameGuards(tabId, dl, check, pressCheck, verifyFrames, verifyFramesOnly, expectedNavGen)
    const guard = fg.guard, pGuard = fg.pGuard
    verifyFrames = fg.verifyFrames
    const budget = () => (dl !== undefined ? timeLeft(dl) : undefined)
    const cursorDeadline = () => (dl !== undefined ? dl : Date.now() + 1500)
    guard()
    const snapScrollJs = `(() => {
      const list = [];
      const wins = [];
      let unobservable = false;
      const trackAncestors = (start) => {
        let cur = start;
        while (cur && cur.nodeType === 1) {
          if (cur.scrollHeight > cur.clientHeight + 1 || cur.scrollWidth > cur.clientWidth + 1) {
            list.push([typeof WeakRef === 'function' ? new WeakRef(cur) : cur, cur.scrollLeft || 0, cur.scrollTop || 0]);
          }
          cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
        }
      };
      const hasComplexTransform = (node, view) => {
        for (let n = node; n && n.nodeType === 1; n = n.assignedSlot || n.parentElement || (n.getRootNode && n.getRootNode().host)) {
          const s = view && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(n) : null;
          if (!s) continue;
          if ((s.perspective && s.perspective !== 'none') || (s.rotate && s.rotate !== 'none' && s.rotate !== '0deg')) return true;
          if (s.scale && s.scale !== 'none') {
            const parts = String(s.scale).trim().split(/\\s+/).map((v) => v.endsWith('%') ? parseFloat(v) / 100 : Number(v));
            if (!parts.length || parts.some((n) => !Number.isFinite(n) || n <= 0) || (parts.length >= 3 && parts[2] !== 1)) return true;
          }
          if (s.transform && s.transform !== 'none') {
            if (typeof view.DOMMatrixReadOnly === 'function') {
              const m = new view.DOMMatrixReadOnly(s.transform);
              if (!m.is2D || m.b || m.c || m.a <= 0 || m.d <= 0) return true;
            } else {
              const m = /^matrix\\(\\s*([+-]?[\\d.eE]+)\\s*,\\s*([+-]?[\\d.eE]+)\\s*,\\s*([+-]?[\\d.eE]+)\\s*,\\s*([+-]?[\\d.eE]+)\\s*,/.exec(s.transform);
              if (!m || Number(m[2]) !== 0 || Number(m[3]) !== 0 || !(Number(m[1]) > 0) || !(Number(m[4]) > 0)) return true;
            }
          }
        }
        return false;
      };
      let doc = document, px = ${Math.round(x)}, py = ${Math.round(y)};
      for (let depth = 0; depth < 6; depth++) {
        const hit = typeof doc?.elementFromPoint === 'function' ? doc.elementFromPoint(px, py) : null;
        if (!hit) break;
        trackAncestors(hit);
        if (hit.tagName !== 'IFRAME' && hit.tagName !== 'FRAME') break;
        let childDoc = null, childWin = null;
        try { childDoc = hit.contentDocument; childWin = hit.contentWindow; } catch {}
        if (!childDoc || !childWin) { unobservable = true; break; }
        wins.push([typeof WeakRef === 'function' ? new WeakRef(childWin) : childWin, childWin.scrollX || 0, childWin.scrollY || 0]);
        if (childDoc.scrollingElement) trackAncestors(childDoc.scrollingElement);
        const view = hit.ownerDocument?.defaultView || window;
        if (hasComplexTransform(hit, view)) { unobservable = true; break; }
        const r = hit.getBoundingClientRect ? hit.getBoundingClientRect() : null;
        if (!r || r.width <= 0 || r.height <= 0) { unobservable = true; break; }
        const st = typeof view.getComputedStyle === 'function' ? view.getComputedStyle(hit) : null;
        const sx = hit.offsetWidth > 0 ? r.width / hit.offsetWidth : 1;
        const sy = hit.offsetHeight > 0 ? r.height / hit.offsetHeight : 1;
        if (!(sx > 0) || !(sy > 0)) { unobservable = true; break; }
        const padL = parseFloat(st?.paddingLeft) || 0, padT = parseFloat(st?.paddingTop) || 0;
        px = Math.round((px - (r.left || 0)) / sx - (hit.clientLeft || 0) - padL);
        py = Math.round((py - (r.top || 0)) / sy - (hit.clientTop || 0) - padT);
        doc = childDoc;
      }
      window.__dshScrollCheck = { list, wins, unobservable };
      return { x: window.scrollX || 0, y: Math.round(window.scrollY || 0) };
    })()`
    const readScrollJs = `(() => {
      const check = window.__dshScrollCheck || {};
      let innerMoved = Boolean(check.unobservable);
      if (!innerMoved) {
        for (const item of check.list || []) {
          const el = item[0] && typeof item[0].deref === 'function' ? item[0].deref() : item[0];
          if (el && ((el.scrollLeft || 0) !== item[1] || (el.scrollTop || 0) !== item[2])) { innerMoved = true; break; }
        }
      }
      if (!innerMoved) {
        for (const item of check.wins || []) {
          const w = item[0] && typeof item[0].deref === 'function' ? item[0].deref() : item[0];
          if (w && ((w.scrollX || 0) !== item[1] || (w.scrollY || 0) !== item[2])) { innerMoved = true; break; }
        }
      }
      return { scrollX: window.scrollX || 0, scrollY: Math.round(window.scrollY || 0), pageHeight: Math.round(document.documentElement.scrollHeight), innerMoved };
    })()`
    const before = await evaluate(tabId, snapScrollJs, false, budget(), guard)
    const beforeX = Number(before?.x ?? before?.scrollX ?? 0) || 0
    const beforeY = Number(before?.y ?? before?.scrollY ?? before) || 0
    guard()
    if (!noCursor && S.showCursor) {
      if (!S.cursorReady.has(id)) {
        await cursorMove(tabId, x, y, { duration: 0, agentMs: 1500, deadline: cursorDeadline() }).catch((e) => {
          if (dl !== undefined) throw e
          return null
        })
      }
      guard()
      if (S.cursorReady.has(id)) {
        await cursorFx(tabId, `(window.__dshCursor.beginAgent && window.__dshCursor.beginAgent(1500), window.__dshCursor.label(${JSON.stringify(deltaY < 0 ? labels[S.UI_LANG].up : labels[S.UI_LANG].down)}, 1400), window.__dshCursor.scroll(${deltaY < 0 ? -1 : 1}), 1)`, cursorDeadline()).catch((e) => {
          if (dl !== undefined) throw e
          return undefined
        })
        if (S.cursorReady.has(id)) S.pageAgentUntil.set(id, Date.now() + 1500)
      }
    }
    if (beforePress) await beforePress()
    await verifyFrames()
    pGuard()
    await sendNoReply(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: Math.round(x), y: Math.round(y),
      deltaX: Math.round(deltaX), deltaY: Math.round(deltaY),
    }, 60, pGuard)
    guard()
    let after = await evaluate(tabId, readScrollJs, false, budget(), guard)
    let via = 'wheel'
    const unchanged = (s) => !s?.innerMoved && (deltaX ? s?.scrollY === beforeY && s?.scrollX === beforeX : s?.scrollY === beforeY)
    if (unchanged(after)) {
      await sleep(25)
      guard()
      after = await evaluate(tabId, readScrollJs, false, budget(), guard)
    }
    if (unchanged(after)) {
      guard()
      // 后台/不可见标签页里 Chrome 不会为滚轮合成帧（实测 mouseWheel 事件发了但页面不动），
      // 退回 JS 滚动 —— 想要的效果是"页面滚下去"，不是"必须是合成事件"。
      after = await evaluate(tabId, `(() => { delete window.__dshScrollCheck; window.scrollBy(${Math.round(deltaX)}, ${Math.round(deltaY)}); return { scrollY: Math.round(window.scrollY), pageHeight: Math.round(document.documentElement.scrollHeight) } })()`, false, budget(), guard)
      via = 'js'
    } else {
      await evaluate(tabId, 'delete window.__dshScrollCheck', false, budget(), guard).catch(() => {})
    }
    delete after.innerMoved
    return { deltaY, via, ...after }
  },

  async focus({ tabId, selector }) {
    const ok = await evaluate(tabId, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); return document.activeElement === el })()`)
    if (!ok) throw new Error(`聚焦失败: ${selector}`)
    return { focused: selector }
  },

  async select({ tabId, selector, value }) {
    const r = await evaluate(tabId, `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { ok: false, why: '找不到元素' };
      if (el.tagName !== 'SELECT') return { ok: false, why: '不是 <select> 元素' };
      const opts = [...el.options];
      const hit = opts.find(o => o.value === ${JSON.stringify(value)}) || opts.find(o => (o.textContent || '').trim() === ${JSON.stringify(value)});
      if (!hit) return { ok: false, why: '没有这个选项', options: opts.map(o => o.value).slice(0, 20) };
      el.value = hit.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, value: hit.value, label: (hit.textContent || '').trim() };
    })()`)
    if (!r.ok) throw new Error(`选择失败：${r.why}${r.options ? '（可选值：' + r.options.join(', ') + '）' : ''}`)
    return r
  },

  async upload({ tabId, selector, files, chooserId }) {
    const list = Array.isArray(files) ? files : [files]
    // 兜底（插件那边已按 realpath 卡过目录）：只收绝对路径，任何一段以 . 开头（隐藏目录 / 文件、..）都不收。
    // 绝对路径：/ 开头（Mac / Linux），或盘符 C:\ 和 \\server\share（Windows；以前只认 /，Windows 上一律被拒）
    for (const path of list) checkPath(path)
    await ensure(tabId)
    if ((await fileAccess()) === false) throw fileAccessError()
    const put = async (params) => {
      try {
        await send(tabId, 'DOM.setFileInputFiles', { files: list, ...params })
      } catch (e) {
        if (/Not allowed/.test(String(e && e.message || e))) throw fileAccessError()
        throw e
      }
    }
    if (!selector) {
      // 没给选择器：塞给刚才拦下的选文件窗口对应的那个框（多半是藏起来的 <input type=file>）。
      // 只认点击回话里给出的那个 id：同一个标签页别的会话后来又点开一个，不能把文件塞到人家的框里
      const id = Number(tabId)
      const c = S.choosers.get(id)
      const none = () => new Error('NO_FILE_CHOOSER 页面现在没在等选文件：先点页面上的上传按钮，或者给出文件输入框的选择器')
      if (c && Date.now() - c.at > CHOOSER_TTL_MS) dropChooser(id, c)
      if (!c || !c.backendNodeId || c.folder || !chooserId || c.id !== String(chooserId) || Date.now() - c.at > CHOOSER_TTL_MS) throw none()
      await c.ready
      // 调试会话断开期间换过页（那时收不到 frameNavigated）：文档对不上就当框没了，别往别的节点上塞
      // 只删自己这条：等回包的工夫别的请求可能已经拦下了新框
      const drop = () => dropChooser(id, c)
      if (c.doc && (await docOf(id, c.frameId, send)) !== c.doc) { drop(); throw none() }
      const st = await inputState(id, c.backendNodeId, send, c.key)
      // 拦下时在页面上、现在不在了（弹层关了重开、被页面换掉了）：别塞给脱离页面的旧节点。
      // 拦下时就不在页面上的（脚本现造一个 input、不插进页面直接 click，很常见）照常塞
      if (st && !st.on && c.state && c.state.on) { drop(); throw none() }
      // 拦下以后用户自己点开过 / 选过（网页读完文件常把框清空，所以光比文件不够）：别拿模型的文件把它盖掉
      if (st && c.state && (st.touched > 0 || st.files !== c.state.files)) { drop(); throw new Error('USER_PICKED 拦下以后有人自己动过这个文件框（多半是用户自己选了文件），没有替换') }
      if (c.mode === 'selectSingle' && list.length > 1) throw new Error(`MULTI_NOT_ALLOWED 这个文件框一次只收一个文件（给了 ${list.length} 个）`)
      try {
        await put({ backendNodeId: c.backendNodeId })
      } catch (e) {
        // 页面换过 / 那个框被删了：节点找不到
        if (/No node|Could not find node|not found/i.test(String(e && e.message || e))) { drop(); throw none() }
        throw e
      }
      drop()
      return { selector: null, chooser: true, files: list }
    }
    const { root } = await send(tabId, 'DOM.getDocument', { depth: -1, pierce: true })
    const { nodeId } = await send(tabId, 'DOM.querySelector', { nodeId: root.nodeId, selector })
    if (!nodeId) throw new Error(`没找到文件输入框: ${selector}`)
    const { node } = await send(tabId, 'DOM.describeNode', { nodeId })
    if (isFolderNode(node)) throw new Error('FOLDER_INPUT 这是选文件夹的框（webkitdirectory），DSH 暂时没法替你选文件夹：请用户自己点它选')
    // 单选的框塞多个，Chrome 只留第一个：别报「都交了」
    // 选中的不是文件框（比如旁边显示文件名的文本框）就不管，让 Chrome 自己报「不是文件框」
    const isFile = node && String(node.nodeName).toUpperCase() === 'INPUT' && String(attrValue(node, 'type') || '').toLowerCase() === 'file'
    if (list.length > 1 && isFile && !hasAttr(node, 'multiple')) {
      throw new Error(`MULTI_NOT_ALLOWED 这个文件框一次只收一个文件（给了 ${list.length} 个）`)
    }
    await put({ nodeId })
    // 塞的正是拦下的那个框才算用掉；别的框（别的会话正等着的）留着
    const c = S.choosers.get(Number(tabId))
    if (c && node && c.backendNodeId === node.backendNodeId) dropChooser(tabId, c)
    return { selector, files: list }
  },

  /** 被 alert/confirm 挡住时用这个放行，否则页面会一直卡住 */
  async dialog({ tabId, action, text, receipt = false, controlEpoch }) {
    const id = Number(tabId)
    const epoch = Number.isInteger(controlEpoch) ? controlEpoch : (S.controlEpoch.get(id) || 0), globalEpoch = S.releaseAllEpoch
    const startSeq = S.attached.has(id) ? S.attachSeq.get(id) : null
    const guard = () => {
      if (S.paused) throw new Error(PAUSED_MSG)
      if (S.releasing.has(id) || (S.controlEpoch.get(id) || 0) !== epoch || globalEpoch !== S.releaseAllEpoch) throw new Error(RELEASED_MSG)
      if (startSeq && (!S.attached.has(id) || S.attachSeq.get(id) !== startSeq)) throw new Error(RELEASED_MSG)
    }
    guard()
    const beforeNavGen = S.mainNavGeneration.get(id) || 0
    const before = receipt ? { ...(await pageAccess(id, { frames: false })), selfOrigin: '', navGeneration: beforeNavGen } : null
    guard()
    const accept = action !== 'dismiss'
    await send(tabId, 'Page.handleJavaScriptDialog', { accept, ...(text !== undefined ? { promptText: String(text) } : {}) }, undefined, guard)
    S.dialogs.delete(id)
    const out = { action: accept ? 'accept' : 'dismiss' }
    if (receipt) {
      if (S.paused || S.releasing.has(id) || !S.attached.has(id) ||
          (startSeq && S.attachSeq.get(id) !== startSeq) ||
          (S.controlEpoch.get(id) || 0) !== epoch || globalEpoch !== S.releaseAllEpoch) {
        out.receipt = { beforeUrl: before?.url || '', beforeTitle: before?.title || '', url: before?.url || '', title: before?.title || '',
          navigated: false, originChanged: false, protectedSite: false, pendingDialog: null, liveUpdate: null, unverified: true,
          controlEpoch: S.controlEpoch.get(id) || 0 }
      } else {
        try {
          const after = await receiptState(id, Date.now() + 1500, guard, [], before?.url ? originOf(before.url) : undefined, before?.url)
          out.receipt = receiptOf(id, before || { url: '', title: '', live: [] }, after)
        } catch {
          out.receipt = { beforeUrl: before?.url || '', beforeTitle: before?.title || '', url: before?.url || '', title: before?.title || '',
            navigated: false, originChanged: false, protectedSite: false, pendingDialog: null, liveUpdate: null, unverified: true,
            controlEpoch: S.controlEpoch.get(id) || 0 }
        }
      }
    }
    return out
  },

  async key({ tabId, key, times = 1, chooser, timeoutMs, expectedNavGen }, { deadline, check, pressCheck, verifyFrames, verifyFramesOnly, beforePress, docBinding, expectedNavGen: optNavGen, releaseBinding, releaseNavGen } = {}) {
    const dl = deadline ?? (timeoutMs != null ? Date.now() + timeoutMs : undefined)
    const navGen = Number.isInteger(optNavGen) ? optNavGen : (Number.isInteger(expectedNavGen) ? expectedNavGen : undefined)
    const relGen = releaseNavGen ?? navGen ?? (S.mainNavGeneration.get(Number(tabId)) || 0)
    const fg = resolveFrameGuards(tabId, dl, check, pressCheck, verifyFrames, verifyFramesOnly, navGen)
    const guard = fg.guard, pGuard = fg.pGuard
    verifyFrames = fg.verifyFrames; verifyFramesOnly = fg.verifyFramesOnly
    guard()
    await (dl !== undefined ? within(ensure(tabId), timeLeft(dl), '等待调试器超时') : ensure(tabId))
    guard()
    // 焦点在「上传」按钮上按回车 / 空格也会弹选文件窗口
    return withChooser(tabId, chooser, async () => {
      const out = []
      for (let i = 0; i < times; i++) {
        if (beforePress) await beforePress()
        await verifyFrames()
        pGuard()
        const r = await pressKey(tabId, key, { deadline: dl, check: pGuard, verifyFramesOnly, docBinding, expectedNavGen: navGen, releaseBinding, releaseNavGen: relGen })
        out.push(r)
        if (r?.navigated) break
      }
      return { pressed: key, times, modifiers: out[0] && out[0].modifiers }
    })
  },

  async shot({ tabId, format = 'png', quality, full = false, selector, timeoutMs, guard = shotGuard(tabId) }) {
    guard.alive()
    const deadline = timeoutMs && Date.now() + timeoutMs
    const params = { format, captureBeyondViewport: !!full }
    if (format === 'jpeg' && quality) params.quality = quality
    let clip = null
    if (selector) {
      await guard.lockPage(deadline && timeLeft(deadline))
      const rect = await evaluate(tabId, `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        // 后台标签页会暂停 rAF —— 只等 rAF 会卡满 15 秒，定时器兜底（同 __dsh_point）
        return new Promise((res, rej) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            try {
              const r = el.getBoundingClientRect();
              const sx = typeof window !== 'undefined' ? (Number(window.scrollX || window.pageXOffset) || 0) : 0;
              const sy = typeof window !== 'undefined' ? (Number(window.scrollY || window.pageYOffset) || 0) : 0;
              res({ x: r.left + sx, y: r.top + sy, width: r.width, height: r.height });
            } catch (err) { rej(err); }
          };
          requestAnimationFrame(() => requestAnimationFrame(finish));
          setTimeout(finish, 120);
        });
      })()`, false, deadline && timeLeft(deadline), guard.alive)
      if (!rect) throw new Error(`没找到元素: ${selector}`)
      clip = { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 }
      params.clip = clip
      params.captureBeyondViewport = false
    }
    const r = await guardedShot(guard, () => send(tabId, 'Page.captureScreenshot', params, deadline && timeLeft(deadline), guard.alive), !!clip)
    const t = await chrome.tabs.get(Number(tabId)).catch(() => null)
    return { data: r.data, format, url: t && t.url, title: t && t.title, full: !!full, clip }
  },

  async network({ tabId, limit = 40, filter, clear, reload = false, waitMs = 2500 }) {
    // 清单非空时，按每条记录发生时的来源及请求链过滤（不给 tabId 时一并核对标签页当前网址）
    const visible = await protectedFilter(S.NET, tabId == null)
    const dropTab = (id) => {
      for (let i = S.NET.length - 1; i >= 0; i--) {
        if (S.NET[i].tabId === id && (!visible || visible(S.NET[i]))) S.NET.splice(i, 1)
      }
    }
    if (clear) {
      if (tabId != null) dropTab(Number(tabId))
      else if (!visible) S.NET.length = 0
      else for (let i = S.NET.length - 1; i >= 0; i--) if (visible(S.NET[i])) S.NET.splice(i, 1)
      return { cleared: true }
    }
    // Network 事件只在 attach 之后才有，所以先 attach；要历史就 --reload 刷一次
    if (tabId != null && reload) {
      await ensure(tabId)
      dropTab(Number(tabId))
      await send(tabId, 'Page.reload', {})
      await new Promise(r => setTimeout(r, Number(waitMs)))
    } else if (tabId != null) {
      await ensure(tabId)
    }
    let items = tabId != null ? S.NET.filter(n => n.tabId === Number(tabId)) : S.NET
    if (visible) items = items.filter(visible)
    if (filter) items = items.filter(n => (n.url || '').includes(filter) || (n.method || '').includes(filter))
    return {
      items: items.slice(-limit).map(n => ({
        id: n.id, method: n.method, status: n.status, url: n.url, type: n.type, mime: n.mime, ms: n.ms, failed: n.failed,
      })),
    }
  },

  /**
   * 录一段屏幕（CDP screencast），用来做演示 GIF。
   * 帧以 base64 JPEG 返回；调用方自己写文件、自己合成。
   */
  async screencast({ tabId, durationMs = 5000, maxWidth = 900, quality = 70, maxFrames = 140 }) {
    await ensure(tabId)
    const id = Number(tabId)
    const frames = []
    let tainted = false
    let frameCheck = null
    const checkUrl = (url) => {
      if (url && hasProtectedSites() && !isUrlAllowed(id, url)) {
        tainted = true
        frames.length = 0
      }
    }
    const triggerFrameCheck = () => {
      if (tainted || frameCheck || !hasProtectedSites()) return
      frameCheck = areAllFramesAllowed(id)
        .then((ok) => { if (!ok) { tainted = true; frames.length = 0 } })
        .catch(() => { tainted = true; frames.length = 0 })
        .finally(() => { frameCheck = null })
    }
    const onEvent = (src, method, params) => {
      if (src.tabId !== id) return
      if (method === 'Page.frameNavigated' && params.frame?.url) {
        checkUrl(params.frame.url)
        return
      }
      if (method !== 'Page.screencastFrame') return
      checkUrl(S.tabUrl.get(id))
      if (!tainted && !(hasProtectedSites() && frameCheck)) {
        frames.push(params.data)
        triggerFrameCheck()
      }
      chrome.debugger
        .sendCommand({ tabId: id }, 'Page.screencastFrameAck', { sessionId: params.sessionId })
        .catch(() => {})
    }
    const onTabUpd = (tid, change, tab) => {
      if (tid === id) checkUrl(tab?.url || tab?.pendingUrl || change?.url)
    }
    const unsubscribe = onCdpEvent(onEvent)
    S.tabUpdated.add(onTabUpd)
    try {
      await send(tabId, 'Page.startScreencast', {
        format: 'jpeg', quality, maxWidth, maxHeight: Math.round(maxWidth * 1.4), everyNthFrame: 1,
      })
      const deadline = Date.now() + Number(durationMs)
      // 帧太多会把一条 native message 撑爆（也拖慢回传），到上限或跳入受保护站就提前收工
      while (!tainted && Date.now() < deadline && frames.length < Number(maxFrames)) {
        triggerFrameCheck()
        await new Promise((r) => setTimeout(r, 100))
      }
      await send(tabId, 'Page.stopScreencast').catch(() => {})
    } finally {
      unsubscribe()
      S.tabUpdated.delete(onTabUpd)
    }
    if (frameCheck) await frameCheck
    if (!tainted && hasProtectedSites()) {
      const t = await chrome.tabs.get(id).catch(() => null)
      for (const u of [t?.url, t?.pendingUrl]) checkUrl(u)
      if (!tainted && !(await areAllFramesAllowed(id))) tainted = true
    }
    if (tainted) {
      frames.length = 0
      throw new Error('USER_DENIED_SENSITIVE 录屏途中进入了未放行的受保护网站，已丢弃画面并中止')
    }
    return { count: frames.length, frames }
  },

  /** 页内光标只加载包内资源。script 字段仅兼容旧协议。 */
  async cursor({ tabId, action, x, y, duration, straight, text, controlEpoch }) {
    const id = Number(tabId)
    const check = Number.isInteger(controlEpoch)
      ? () => { if ((S.controlEpoch.get(id) || 0) !== controlEpoch) throw new Error(RELEASED_MSG) }
      : undefined
    if (check) check()
    if (action === 'hide' || action === 'clear') {
      try { await evaluate(tabId, 'window.__dshCursor && window.__dshCursor.hide()') }
      finally { S.cursorReady.delete(id); S.cursorPos.delete(id); S.pageAgentUntil.delete(id); await markCursor(tabId, false) }
      return { action }
    }
    if (!S.showCursor) return { action, skipped: '用户在弹窗里关了页内光标', duration: 0 }
    const missing = () => new Error('页内光标未能加载')
    if (action === 'move' || action === 'click') {
      const d = await cursorMove(tabId, x, y, { duration, straight, label: text })
      if (d === null) throw missing()
      if (action === 'click') {
        await settle(d)
        if (check) check()
        await cursorDo(tabId, `(window.__dshCursor.click(${Math.round(x)}, ${Math.round(y)}), 1)`)
      }
      return { action, x, y, duration: d }
    }
    const fx = { down: 'down()', up: 'up()', label: `label(${JSON.stringify(String(text || ''))})` }[action]
    if (!fx) throw new Error(`不认识的光标动作: ${action}（move/click/down/up/label/hide/clear）`)
    if ((await cursorDo(tabId, `(window.__dshCursor.${fx}, 1)`)) === undefined) throw missing()
    return { action }
  },
}

function getOps() {
  return S.ops ??= Object.assign(Object.create(null), OPS)
}

function registerOps(extra) {
  Object.assign(getOps(), extra)
}

export {
  OPS, getOps, registerOps,
}

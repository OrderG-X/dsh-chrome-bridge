import { clearPending, detachIdle, failLoadWaiter, forgetAttached, handleCdpEvent, handleDetach } from './cdp.js'
import { initConfirm } from './confirm.js'
import { refreshControls } from './cursor.js'
import { initFetchHub } from './fetch-hub.js'
import { initFrames } from './frames.js'
import { connect, post } from './native.js'
import { initNetTools } from './net-tools.js'
import { handleRuntimeMessage, releaseAllTabs, restorePrefs, setPaused } from './popup-api.js'
import { initProfile } from './profile.js'
import { initRecord } from './record.js'
import { S } from './state.js'
import { reconcileGroups, restoreGroups } from './tabui.js'
import { log, notify, updateBadge } from './util.js'
import { maybeOpenWelcome } from './welcome.js'
import { forgetAgentWindow, restoreWindows, saveAgentWindows } from './windows.js'

function rememberTab(t, created) {
  const now = Date.now()
  for (const [id, entry] of S.recentTabs) if (entry.at < now - 30000) S.recentTabs.delete(id)
  const prev = S.recentTabs.get(t.id)
  if (!created && !prev) return
  S.recentTabs.delete(t.id)
  S.recentTabs.set(t.id, { id: t.id, openerTabId: t.openerTabId ?? prev?.openerTabId,
    url: t.pendingUrl || t.url || prev?.url || '', title: t.title ?? prev?.title ?? '', at: created ? now : prev.at })
  if (S.recentTabs.size > 40) S.recentTabs.delete(S.recentTabs.keys().next().value)
}

export function boot() {
  if (S.startupReady) return
  restorePrefs()
  restoreGroups()
  restoreWindows()
  initProfile()
  initConfirm()
  initFetchHub()
  initNetTools()
  initFrames()
  initRecord()

  chrome.runtime.onMessage.addListener(handleRuntimeMessage)
  chrome.debugger.onDetach.addListener(handleDetach)
  chrome.debugger.onEvent.addListener((src, method, params) => {
    try { handleCdpEvent(src, method, params) }
    finally { notify(S.cdpEvents, src, method, params) }
  })

  chrome.commands?.onCommand?.addListener(command => {
    if (command === 'emergency-stop') S.prefsReady.then(() => setPaused(true, 'shortcut')).catch(e => log(String(e)))
  })

  chrome.alarms.create('dsh-keepalive', { periodInMinutes: 1 })
  chrome.alarms.onAlarm.addListener((a) => {
    if (a.name !== 'dsh-keepalive') return
    detachIdle().catch((e) => log('detachIdle 失败:', String(e && e.message || e)))   // 空闲超过 5 分钟的标签页断开调试
    if (!S.port) connect()
    else post({ id: 'ka-' + Date.now(), ok: true, keepalive: true })
  })

  chrome.runtime.onStartup.addListener(connect)
  chrome.runtime.onInstalled.addListener((details) => {
    connect()
    maybeOpenWelcome(details)
  })
  // 每次 worker 起来都对一次账：认领还活着的分组、拆掉孤儿组和残留角标
  S.startupReady = S.prefsReady.then(reconcileGroups).then(() => S.paused && releaseAllTabs())

  chrome.tabs.onCreated.addListener(t => {
    if (t?.url || t?.pendingUrl) S.tabUrl.set(t.id, t.url || t.pendingUrl)
    rememberTab(t, true)
    notify(S.tabCreated, t)
  })
  chrome.tabs.onUpdated.addListener((id, change, tab) => {
    const url = tab?.url || tab?.pendingUrl || change?.url
    if (url) S.tabUrl.set(id, url)
    if (change.status === 'complete') refreshControls(id)
    rememberTab(tab, false)
    notify(S.tabUpdated, id, change, tab)
  })
  chrome.tabs.onRemoved.addListener((tabId) => {
    S.recentTabs.delete(tabId)
    S.tabUrl.delete(tabId)
    S.frameGeneration.delete(tabId)
    S.syntheticBlankEntry.delete(tabId)
    S.inflight.delete(tabId)
    for (const sess of S.SESSIONS.values()) sess.tabs.delete(tabId)
    if (S.activeDownload?.tabId === tabId) S.activeDownload.interrupt()
    clearPending(tabId)
    S.tabSessions.delete(tabId)
    S.ensureInflight.delete(tabId)
    if (S.activeHandoff?.tabId === tabId) S.activeHandoff.resolve({ done: false, aborted: true })
    forgetAttached(tabId, 'target_closed')
    updateBadge()
    S.lastUsed.delete(tabId)
    S.groupedTabs.delete(tabId)   // 标签页都没了，组也轮不到我们拆
    S.cursorReady.delete(tabId)
    S.cursorPos.delete(tabId)
    S.cursorInjectSeq.delete(tabId)
    S.pageAgentUntil.delete(tabId)
    S.postReleaseAt.delete(tabId)
    S.controlEpoch.delete(tabId)
    S.attachSeq.delete(tabId)
    S.tabEpoch.delete(tabId)
    S.dialogs.delete(tabId)
    S.choosers.delete(tabId)
    S.chooserSkip.delete(tabId)
    failLoadWaiter(tabId, '标签页在加载中被关掉了')
    if (S.agentTabs.delete(tabId)) saveAgentWindows()
  })
  chrome.tabGroups.onRemoved?.addListener(({ id }) => {
    if (S.ownedGroupIds.delete(id)) chrome.storage?.session?.set({ ownedGroupIds: [...S.ownedGroupIds] }).catch(e => log(String(e)))
    for (const [key, gid] of S.ourGroup) if (gid === id) S.ourGroup.delete(key)
  })
  chrome.windows.onRemoved.addListener((windowId) => {
    forgetAgentWindow(windowId)   // 干活窗口被关了：下次新开页再开一个
  })
  connect()
}

export { getOps } from './ops.js'

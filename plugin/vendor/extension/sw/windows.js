import { S } from './state.js'

// ── DSH 自己的干活窗口 ──────────────────────────────────────────────────────

/**
 * 新开的页默认放进一个单独的 Chrome 窗口：同一个用户资料，登录状态都在，但不往用户正在用的窗口里塞标签页。
 * 窗口在后台开（不抢焦点），之后新开的页都进它；用户把它关了，下次再开一个。
 * 普通和隐身各用各的：用户正在隐身窗口里，新页就开进隐身的干活窗口，不把隐身的事带进普通的 Cookie 和历史记录（反过来也一样）。
 * 窗口 id 记在 storage.session：worker 被挂起再起来还认得；浏览器重启就清空（id 也变了）。
 */

function restoreWindows() {
  S.agentWindowReady = chrome.storage.session.get(['agentWindows', 'agentTabs']).then((v) => {
    Object.assign(S.agentWindows, (v && v.agentWindows) || {})
    for (const id of (v && v.agentTabs) || []) S.agentTabs.add(id)
  }).catch(() => {})
}

function saveAgentWindows() {
  chrome.storage.session.set({ agentWindows: { ...S.agentWindows }, agentTabs: [...S.agentTabs] }).catch(() => {})
}

function forgetAgentWindow(id) {
  let changed = false
  for (const k of Object.keys(S.agentWindows)) if (S.agentWindows[k] === id) { S.agentWindows[k] = null; changed = true }
  if (changed) saveAgentWindows()
}

/** 这一种（normal / incognito）的干活窗口还在就回它的 id，没了（被关掉、浏览器重启过）回 null */
async function agentWindow(mode) {
  await S.agentWindowReady
  const id = S.agentWindows[mode]
  if (id == null) return null
  try {
    const w = await chrome.windows.get(id)
    if (w && w.type === 'normal' && !!w.incognito === (mode === 'incognito')) return w.id
  } catch {}
  forgetAgentWindow(id)
  return null
}

/** 现在还在的干活窗口（两种都算），列标签页时标出来用 */
async function agentWindowIds() {
  return new Set((await Promise.all(['normal', 'incognito'].map(agentWindow))).filter((id) => id != null))
}

function openInAgentWindow(url) {
  const run = S.agentWindowQueue.then(() => openInAgentWindowNow(url))
  S.agentWindowQueue = run.catch(() => {})
  return run
}

function rememberAgentTab(t) {
  S.agentTabs.add(t.id)
  S.freshTabs.set(t.id, { wid: t.windowId, at: Date.now() })
  saveAgentWindows()
  return t
}

async function openInAgentWindowNow(url) {
  // 用户最后在用的普通窗口：隐身与否跟它走，新窗口的大小也照它
  let cur = null
  try { cur = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }) } catch {}
  const incognito = !!(cur && cur.incognito)
  const mode = incognito ? 'incognito' : 'normal'
  const wid = await agentWindow(mode)
  if (wid != null) {
    try {
      // 窗口里正显示的是 DSH 开的页就切到新页（偷看一眼就是最新的）；不动窗口焦点。
      // 正显示的是用户自己拖进来的页：别把它切走，新页在后台开
      const [shown] = await chrome.tabs.query({ windowId: wid, active: true })
      return rememberAgentTab(await chrome.tabs.create({ windowId: wid, url, active: !shown || S.agentTabs.has(shown.id) }))
    } catch (e) {
      // 刚好在这一下被关掉了：下面重开一个。窗口还在就是别的错（比如网址不让开），照实报
      if (await chrome.windows.get(wid).then(() => true, () => false)) throw e
      forgetAgentWindow(wid)
    }
  }
  // 跟用户当前窗口一样大、错开一点；最大化 / 全屏的不照抄，交给 Chrome 默认
  const props = { url, focused: false, type: 'normal', incognito }
  let w
  if (cur && cur.state === 'normal' && cur.width && cur.height) {
    try {
      w = await chrome.windows.create({ ...props, left: cur.left + 40, top: cur.top + 40, width: cur.width, height: cur.height })
    } catch {}   // 窗口贴着屏幕边，错开以后一半到了屏幕外，Chrome 不让开：交给它自己摆
  }
  if (!w) w = await chrome.windows.create(props)
  S.agentWindows[mode] = w.id
  return rememberAgentTab(w.tabs[0])
}

export {
  restoreWindows, saveAgentWindows, forgetAgentWindow, agentWindow, agentWindowIds,
  openInAgentWindow, rememberAgentTab, openInAgentWindowNow,
}

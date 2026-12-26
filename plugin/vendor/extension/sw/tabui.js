import { rememberAttached } from './cdp.js'
import { hidePageCursor, installInputListener, markCursor } from './cursor.js'
import { S } from './state.js'
import { isExtUrl, log, updateBadge } from './util.js'

// ── 正在被控制的标签页：自动分组 + 扩展图标上的 🖱 角标 ──────────────────────
// 用户在标签栏上一眼就能看出"agent 正在动哪几个页面"，松手（空闲断开 / 显式 detach /
// 关掉标签页 / 点掉 Chrome 那条调试提示）就自动还原，不留痕。

// 用户看得见的两处文字（标签组名、工具栏图标的悬停提示）跟 Chrome 的界面语言走：zh* 中文、ru* 俄文、其它英文。
// 认「我们的组」时几种语言的组名、以及老版本的「DSH agent 正在操作」都算，换了语言或升级后老组照样会被拆掉。

function readLanguage() {
  let l = ''
  try { l = String(chrome.i18n.getUILanguage() || '').toLowerCase() } catch {}
  return l.startsWith('zh') ? 'zh' : l.startsWith('ru') ? 'ru' : 'en'
}

const GROUP_TITLES = { zh: 'DSH 正在操作', en: 'DSH at work', ru: 'DSH работает' }
const labels = {
  zh: { click: '点击', type: '输入', hover: '悬停', up: '向上滚动', down: '向下滚动', handoff: '请接管此页面', done: '已完成' },
  en: { click: 'Click', type: 'Type', hover: 'Hover', up: 'Scroll up', down: 'Scroll down', handoff: 'Your turn', done: 'Done' },
  ru: { click: 'Нажатие', type: 'Ввод', hover: 'Наведение', up: 'Прокрутка вверх', down: 'Прокрутка вниз', handoff: 'Управление передано вам', done: 'Готово' },
}
const OUR_GROUP_TITLES = new Set([...Object.values(GROUP_TITLES), 'DSH agent 正在操作'])
const NAMED_PREFIX = 'DSH · '
const TITLE_MAX = 24
const RESTORE_MS = 60_000 // 浏览器打开后多久之内，还可能有上次的标签组被恢复出来
const FRESH_MS = 60_000   // 刚开的标签页多久之内还能归到会话的组里：再久，用户可能已经在用它了

/** 指纹：组名和网址存盘只为日后认出自己的组，不留明文 */
function markOf(text) {
  let a = 0xdeadbeef, b = 0x41c6ce57
  for (const ch of String(text)) {
    const c = ch.codePointAt(0)
    a = Math.imul(a ^ c, 2654435761)
    b = Math.imul(b ^ c, 1597334677)
  }
  return (a >>> 0).toString(36) + '-' + (b >>> 0).toString(36)
}

/**
 * 是不是我们建的组。名字不能当凭据（用户也会起「DSH · xx」，甚至跟会话同名），要对得上记录：
 *   · 这次运行里建的：groupRecords
 *   · 扩展重载过（组编号不变）：编号和组名都对得上
 *   · 浏览器重启过（组编号全换了）：组名对得上，而且里面每一页都是当时那个组里的。
 *     只在浏览器刚打开、旧标签页正在恢复的那一分钟里这么认，过后旧编号的痕迹全部作废（见 clearLeftovers）
 * 对不上就当用户的，不碰。
 */
function isOurGroup(g, tabs = []) {
  if (S.groupRecords.has(g.id) || OUR_GROUP_TITLES.has(g.title)) return true
  const mark = markOf(g.title)
  if (S.groupTraces.get(g.id)?.mark === mark) return true
  if (!tabs.length || Date.now() >= S.restoreUntil) return false
  // 几条都对得上时挑网址最少的：最贴近这个组，别占了别的组那条
  const [restored] = [...S.groupTraces].filter(([, t]) => t.mark === mark &&
    tabs.every(tab => t.urls.includes(markOf(tab.url || tab.pendingUrl || '')))).sort((a, b) => a[1].urls.length - b[1].urls.length)
  if (!restored) return false
  // 恢复出来的组换了编号：痕迹跟着搬过去，组拆掉时才清得掉，不会再拿它去认用户后来建的同名组
  const [oldId, trace] = restored
  S.groupTraces.delete(oldId)
  void saveTrace(g.id, trace)
  return true
}

function saveTrace(gid, trace) {
  S.groupTraces.delete(gid)
  S.groupTraces.set(gid, trace)
  if (S.groupTraces.size > 32) S.groupTraces.delete(S.groupTraces.keys().next().value)
  return saveTraces()
}

/**
 * 组没了：记录和痕迹一起忘掉，用户以后自己建个同名的才不会被认错。
 * 窗口也跟着没了的不算（多半是在退浏览器，下次打开这个组会被恢复出来，得靠痕迹认）。
 */
async function forgetGroup({ id, windowId }) {
  await S.groupsReady   // 等恢复完再删：不然刚删掉又被读回来
  if (S.groupRecords.delete(id)) saveGroupRecords()
  if (!S.groupTraces.has(id) || !await chrome.windows.get(windowId).then(() => true, () => false)) return
  S.groupTraces.delete(id)
  await saveTraces()
}

const saveTraces = () => Promise.resolve(chrome.storage?.local?.set({ groupTraces: [...S.groupTraces] })).catch(e => log(String(e)))

/** 组里的标签页换了网址：记进它那个组的痕迹 */
function traceTab(tabId, url) {
  const gid = S.groupedTabs.get(Number(tabId))
  const trace = S.groupTraces.get(gid)
  const mark = markOf(url || '')
  if (!trace || !url || trace.urls.at(-1) === mark) return
  void saveTrace(gid, { ...trace, urls: [...trace.urls.filter(u => u !== mark), mark].slice(-20) })
}

function saveGroupRecords() {
  chrome.storage?.session?.set({ groupRecords: [...S.groupRecords] }).catch(e => log(String(e)))
}

/** 会话标题收拾成标签组放得下的一行；没有就回空串 */
function cleanSessionTitle(raw) {
  const s = typeof raw === 'string' ? raw.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim() : ''
  const chars = [...s]
  return chars.length > TITLE_MAX ? chars.slice(0, TITLE_MAX - 1).join('').trimEnd() + '…' : s
}

/**
 * 给我们的组写上名字。用户手改过（现在的名字不是我们上次写的）就听用户的，以后都不动。
 * 同一个组排队写：两次改名撞在一起时，才不会把自己刚写的当成用户改的。
 */
function nameGroup(gid, color) {
  const write = async () => {
    const rec = S.groupRecords.get(gid)
    if (!rec) return
    // 每次动手前都看一眼现在的名字：不是我们上次写的（新建的组上次是空名），就是用户改过
    const untouched = async () => ((await chrome.tabGroups.get(gid)).title || '') === rec.title
    if (!await untouched()) return
    const name = S.sessionTitles.get(rec.key)
    const title = name ? NAMED_PREFIX + name : rec.title || GROUP_TITLES[S.UI_LANG]
    if (title === rec.title && !color) return
    const mark = markOf(title)
    const trace = S.groupTraces.get(gid)
    if (name && trace?.mark !== mark) {
      await saveTrace(gid, { mark, urls: trace?.urls || [] })
      if (!await untouched()) return   // 存盘那一下用户正好改了名
    }
    await chrome.tabGroups.update(gid, { title, ...(color && { color }) })
    rec.title = title
    saveGroupRecords()
  }
  const next = (S.titleQueues.get(gid) || Promise.resolve()).then(write).catch(() => {})
  S.titleQueues.set(gid, next)
  return next.finally(() => { if (S.titleQueues.get(gid) === next) S.titleQueues.delete(gid) })
}

/** 记下会话标题；变了（刚起好名、用户改了名）就把这个会话已有的组一起改名 */
async function setSessionTitle(sessionKey, raw) {
  const name = cleanSessionTitle(raw)
  if (!name || S.sessionTitles.get(sessionKey) === name) return
  S.sessionTitles.delete(sessionKey)
  S.sessionTitles.set(sessionKey, name)
  if (S.sessionTitles.size > 256) S.sessionTitles.delete(S.sessionTitles.keys().next().value)
  await S.groupsReady
  await Promise.all([...S.groupRecords].filter(([, r]) => r.key === sessionKey).map(([gid]) => nameGroup(gid)))
}
const CURSOR_TAB_TITLE = {
  zh: 'DSH 正在操作这个标签页（页面里有它的光标）',
  en: 'DSH is working in this tab (its cursor is on the page)',
  ru: 'DSH работает в этой вкладке (его курсор на странице)',
}
const CURSOR_ICON = { 16: 'icons/cursor16.png', 32: 'icons/cursor32.png', 48: 'icons/cursor48.png' }
// 标签页上的小鼠标：把页面 favicon 临时换成它（data URL，绕开页面 CSP 与 web_accessible_resources）
const CURSOR_FAVICON = 'data:image/png;base64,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'
const IDLE_ICON = { 16: 'icons/icon16.png', 32: 'icons/icon32.png', 48: 'icons/icon48.png' }

/** 受控标签页的 favicon 换成小鼠标（松手还原）。页面导航后 favicon 自然复原，下次控制再补。 */
async function setTabFavicon(tabId, on) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId: Number(tabId) },
      func: (on, href) => {
        const ID = 'dsh-bridge-cursor-favicon'
        const OFF = 'data-dsh-bridge-rel'
        const old = document.getElementById(ID)
        if (!on) {
          // 把页面自己的图标 link 换回来（rel 改回去 Chrome 就会重算）；
          // 页面一个都没写、靠默认 /favicon.ico 的，光删掉我们的 Chrome 不换回去 —— 补一个指向默认图标的
          const parked = [...document.querySelectorAll(`link[${OFF}]`)]
          if (!old && !parked.length) return
          if (old) old.remove()
          for (const l of parked) { l.rel = l.getAttribute(OFF); l.removeAttribute(OFF) }
          if (!parked.length && !document.querySelector('link[rel~="icon"]')) {
            const d = document.createElement('link')
            d.rel = 'icon'
            d.href = '/favicon.ico'
            d.setAttribute('data-dsh-bridge', 'restore')
            document.head.appendChild(d)
          }
          return
        }
        if (old) return
        // 页面自己有图标的话 Chrome 会优先用它，我们的小鼠标挂不上去 —— 先把它们的 rel 停掉，松手时原样恢复
        for (const l of document.querySelectorAll('link[rel~="icon"]')) {
          l.setAttribute(OFF, l.rel)
          l.rel = 'dsh-bridge-parked-icon'
        }
        const l = document.createElement('link')
        l.id = ID
        l.rel = 'icon'
        l.type = 'image/png'
        l.href = href
        document.head.appendChild(l)
      },
      args: [on, CURSOR_FAVICON],
    })
  } catch {}
}

async function markTab(tabId) {
  const id = Number(tabId)
  S.tabEpoch.set(id, (S.tabEpoch.get(id) || 0) + 1)
  updateBadge()
  // 分组 = "这个标签页正在被操作"；标签上的小鼠标只跟页内光标走（markCursor）
  await ensureGroup(id, S.tabSessions.get(id))
}

/**
 * Chrome 的组必须连在一起：把标签页加进现成的组，它就会被挪到那个组旁边，松手也回不到原位。所以分两种：
 *   · DSH 刚开的、或在 DSH 干活窗口里的它自己的标签页：同一个窗口、同一个会话共用一个组
 *   · 其余的（用户的标签页，也包括 DSH 开过、后来用户自己在用的）：原地单独成组，绝不加进别的组，位置一格都不动
 * 用户自己固定的、已经在用户自己分组里的标签页不动：分组会取消固定、把它挪出原来的组，松手时也还原不回去。
 */
const groupColors = ['blue', 'cyan', 'purple', 'green', 'orange', 'pink']

function restoreGroups() {
  S.UI_LANG = readLanguage()
  const read = (area, key) => Promise.resolve(area?.get(key)).then(v => (Array.isArray(v?.[key]) ? v[key] : [])).catch(() => [])
  S.groupsReady = Promise.all([
    read(chrome.storage?.session, 'groupRecords').then(list => {
      for (const [gid, rec] of list) {
        S.groupRecords.set(gid, rec)
        if (rec.color) S.sessionColors.set(rec.key, rec.color)
      }
    }),
    Promise.resolve(chrome.storage?.session?.get('restoreUntil')).then(async v => {
      S.restoreUntil = v?.restoreUntil || Date.now() + RESTORE_MS
      if (v?.restoreUntil) return
      await chrome.storage?.session?.set({ restoreUntil: S.restoreUntil })
      // 旧标签页可能比我们晚恢复：过一会儿再收一次，时间到了作废旧痕迹
      for (const ms of [15_000, RESTORE_MS + 100]) setTimeout(() => clearLeftovers().catch(e => log(String(e))), ms)?.unref?.()
    }).catch(() => {}),
    read(chrome.storage?.local, 'groupTraces').then(list => { for (const [gid, t] of list) if (Array.isArray(t?.urls)) S.groupTraces.set(gid, t) }),
  ])
}

async function ensureGroup(tabId, sessionKey = 'cli') {
  await S.groupsReady
  await S.agentWindowReady
  if (!S.sessionColors.has(sessionKey)) S.sessionColors.set(sessionKey, sessionKey === 'cli' ? 'blue' : groupColors[S.sessionColors.size % groupColors.length])
  const color = S.sessionColors.get(sessionKey)
  const id = Number(tabId)
  if (S.groupedTabs.has(id)) return
  const tab = typeof chrome.tabs?.get === 'function' ? await chrome.tabs.get(id).catch(() => null) : null
  if (!tab || tab.pinned) return
  const wid = tab.windowId
  const previous = S.groupQueues.get(wid) || Promise.resolve()
  const apply = () => groupInWindow(id, wid, sessionKey, color)
  const current = previous.then(apply, apply)
  S.groupQueues.set(wid, current)
  try { await current }
  finally { if (S.groupQueues.get(wid) === current) S.groupQueues.delete(wid) }
}

async function groupInWindow(id, wid, sessionKey, color) {
  const tab = typeof chrome.tabs?.get === 'function' ? await chrome.tabs.get(id).catch(() => null) : null
  if (!tab || tab.pinned || tab.windowId !== wid) return
  const fresh = S.freshTabs.get(id)
  S.freshTabs.delete(id)
  if (tab.groupId >= 0) {
    let g = null
    try { g = await chrome.tabGroups.get(tab.groupId) } catch {}
    if (!g || !isOurGroup(g)) return              // 用户自己的组
    S.groupedTabs.set(id, g.id)                   // 本来就在我们的组里（worker 重启过之类）
    if (!S.groupRecords.has(g.id)) S.groupRecords.set(g.id, { key: sessionKey, title: g.title || '', color: g.color, join: false })
    await nameGroup(g.id)
    traceTab(id, tab.url)
    return
  }
  const join = S.agentTabs.has(id) &&
    (Object.values(S.agentWindows).includes(wid) || (!!fresh && fresh.wid === wid && Date.now() - fresh.at < FRESH_MS))
  if (join) {
    // 只认记录里这个会话的组，不按组名找：两个会话可能重名，用户也可能起一样的名字
    for (const [gid, rec] of S.groupRecords) {
      if (rec.key !== sessionKey || !rec.join) continue
      try {
        if ((await chrome.tabGroups.get(gid)).windowId !== wid) continue   // 组被拖去了别的窗口
        await chrome.tabs.group({ tabIds: [id], groupId: gid })
        S.groupedTabs.set(id, gid)
        await nameGroup(gid)
        traceTab(id, tab.url)
        return
      } catch {}
    }
  }
  try {
    // 新建的组一定要指明在它自己的窗口：不写的话 Chrome 建在「当前窗口」，会把别的窗口里的标签页（比如干活窗口里的）拽过来
    const gid = await chrome.tabs.group({ tabIds: [id], createProperties: { windowId: wid } })
    S.groupRecords.set(gid, { key: sessionKey, title: '', color, join })
    saveGroupRecords()
    S.groupedTabs.set(id, gid)
    await nameGroup(gid, color)
    traceTab(id, tab.url)
  } catch (e) {
    console.log('[dsh-bridge] 分组失败（不影响干活）:', String(e && e.message || e))
  }
}

async function unmarkTab(tabId) {
  const id = Number(tabId)
  const epoch = S.tabEpoch.get(id) || 0      // 竞态守卫：await 期间如果有新的 mark，就放弃这次 unmark
  updateBadge()
  S.freshTabs.delete(id)        // 放开过就当用户的标签页，再接手也不挪
  S.cursorReady.delete(id)      // 必修：不清的话，松手后小鼠标灭了就再也不亮（页面里的光标其实还在）
  S.cursorPos.delete(id)        // 松手后再接手，光标从新目标处冒出来，不从老地方飞
  S.pageAgentUntil.delete(id)
  await hidePageCursor(id)    // 尽力把页内光标收掉（松手不留痕）
  await markCursor(id, false)
  if ((S.tabEpoch.get(id) || 0) !== epoch) return   // 期间又被 mark 了，别拆
  if (!S.groupedTabs.has(id)) return
  const gid = S.groupedTabs.get(id)
  S.groupedTabs.delete(id)
  try {
    // 用户中途把它拖进了自己的组：那是用户的组，别拆
    if ((await chrome.tabs.get(id)).groupId === gid) await chrome.tabs.ungroup([id])
  } catch {}
}

/** 我们的组里已经没在控制的标签页：拆出来，不留孤儿组 */
async function clearLeftovers(attachedIds = new Set()) {
  const groups = await chrome.tabGroups.query({})
  if (Date.now() >= S.restoreUntil) {
    const live = new Set(groups.map(g => g.id))
    const stale = [...S.groupTraces.keys()].filter(gid => !live.has(gid))
    for (const gid of stale) S.groupTraces.delete(gid)
    if (stale.length) await saveTraces()
  }
  for (const g of groups) {
    const tabs = await chrome.tabs.query({ groupId: g.id })
    if (!isOurGroup(g, tabs)) continue
    for (const t of tabs) {
      if (attachedIds.has(t.id)) {
        S.groupedTabs.set(t.id, g.id)
      } else if (!S.attached.has(t.id)) {   // 重新确认一次：启动瞬间并发进来的 op 别被误拆
        S.groupedTabs.set(t.id, g.id)       // 先认领，unmarkTab 才会真的去拆
        await unmarkTab(t.id)
      }
    }
  }
}

/**
 * 自愈：service worker 会被 Chrome 随时挂起、扩展重载也会清掉内存里的分组表，
 * 但 Chrome 那边的组是持久的。所以启动时对一遍账：
 *   · 还挂着调试会话的标签页 → 认领回分组表（继续归我们管）
 *   · 已经没会话、却还留在我们组里的（几种语言的组名、老版本的组名都算）→ 拆掉还原（别留孤儿组和残留角标）
 */
async function reconcileGroups() {
  try {
    await S.groupsReady
    const targets = await chrome.debugger.getTargets()
    const attachedIds = new Set(targets.filter(t => t.attached && t.tabId != null && !isExtUrl(t.url)).map(t => t.tabId))
    for (const id of attachedIds) {
      try { await chrome.debugger.sendCommand?.({ tabId: id }, 'Page.getLayoutMetrics', {}) }
      catch { attachedIds.delete(id); continue }
      rememberAttached(id)
      S.lastUsed.set(id, Date.now())
      await chrome.debugger.sendCommand?.({ tabId: id }, 'Page.getFrameTree', {}).then((res) => {
        const f = res?.frameTree?.frame
        if (f?.id) {
          S.mainDocuments.set(id, { id: f.id, loaderId: f.loaderId })
          if (typeof f.url === 'string' && f.url) S.tabUrl.set(id, f.url)
        }
      }).catch(() => {})
      await installInputListener(id)
    }
    updateBadge()
    await clearLeftovers(attachedIds)
  } catch (e) {
    console.log('[dsh-bridge] 分组对账失败（不影响干活）:', String(e && e.message || e))
  }
}

export {
  GROUP_TITLES, labels, OUR_GROUP_TITLES, CURSOR_TAB_TITLE, CURSOR_ICON, CURSOR_FAVICON,
  IDLE_ICON, setTabFavicon, markTab, groupColors, restoreGroups, ensureGroup, groupInWindow,
  unmarkTab, reconcileGroups, setSessionTitle, forgetGroup, traceTab,
}

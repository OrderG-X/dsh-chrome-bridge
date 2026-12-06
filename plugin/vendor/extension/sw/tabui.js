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
 * 同一个窗口里的受控标签页共用**同一个组**（不然同时操作 3 个标签页会出现 3 个同名蓝组）。
 * 优先复用：内存里记的组 id → 按标题找本窗口现成的组 → 都没有才新建。
 * 用户自己固定的、已经在用户自己分组里的标签页不动：分组会取消固定、把它挪出原来的组，松手时也还原不回去。
 */
const groupColors = ['blue', 'cyan', 'purple', 'green', 'orange', 'pink']

function restoreGroups() {
  S.UI_LANG = readLanguage()
  S.groupsReady = chrome.storage?.session?.get('ownedGroupIds').then(v => {
    for (const id of v.ownedGroupIds || []) S.ownedGroupIds.add(id)
  }).catch(() => {})
}

async function ensureGroup(tabId, sessionKey = 'cli') {
  await S.groupsReady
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
  const key = wid + '/' + sessionKey
  if (tab.groupId >= 0) {
    let g = null
    try { g = await chrome.tabGroups.get(tab.groupId) } catch {}
    if (!g || (!OUR_GROUP_TITLES.has(g.title) && !S.ownedGroupIds.has(g.id))) return   // 用户自己的组
    S.groupedTabs.set(id, tab.groupId)            // 本来就在我们的组里（worker 重启过之类）
    S.ourGroup.set(key, tab.groupId)
    return
  }
  const candidates = []
  if (S.ourGroup.has(key)) candidates.push(S.ourGroup.get(key))
  try {
    // 只找本窗口的：按标题跨窗口复用，会把标签页拽到别的窗口去
    for (const g of await chrome.tabGroups.query({ windowId: wid })) {
      if ((S.ownedGroupIds.has(g.id) || OUR_GROUP_TITLES.has(g.title)) && (g.color || 'blue') === color && !candidates.includes(g.id)) candidates.push(g.id)
    }
  } catch {}
  for (const gid of candidates) {
    try {
      if ((await chrome.tabGroups.get(gid)).windowId !== wid) continue   // 记着的组被拖去了别的窗口
      await chrome.tabs.group({ tabIds: [id], groupId: gid })
      S.groupedTabs.set(id, gid)
      S.ourGroup.set(key, gid)
      await chrome.tabGroups.update(gid, { title: GROUP_TITLES[S.UI_LANG], color })
      return
    } catch {}
  }
  try {
    // 新建的组一定要指明在它自己的窗口：不写的话 Chrome 建在「当前窗口」，会把别的窗口里的标签页（比如干活窗口里的）拽过来
    const gid = await chrome.tabs.group({ tabIds: [id], createProperties: { windowId: wid } })
    S.ownedGroupIds.add(gid)
    await chrome.storage?.session?.set({ ownedGroupIds: [...S.ownedGroupIds] }).catch(e => log(String(e)))
    S.groupedTabs.set(id, gid)
    S.ourGroup.set(key, gid)
    await chrome.tabGroups.update(gid, { title: GROUP_TITLES[S.UI_LANG], color })
  } catch (e) {
    console.log('[dsh-bridge] 分组失败（不影响干活）:', String(e && e.message || e))
  }
}

async function unmarkTab(tabId) {
  const id = Number(tabId)
  const epoch = S.tabEpoch.get(id) || 0      // 竞态守卫：await 期间如果有新的 mark，就放弃这次 unmark
  updateBadge()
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
    const groups = (await chrome.tabGroups.query({})).filter(g => S.ownedGroupIds.has(g.id) || OUR_GROUP_TITLES.has(g.title))
    for (const g of groups) {
      const tabs = await chrome.tabs.query({ groupId: g.id })
      for (const t of tabs) {
        if (attachedIds.has(t.id)) {
          S.groupedTabs.set(t.id, g.id)
        } else if (!S.attached.has(t.id)) {   // 重新确认一次：启动瞬间并发进来的 op 别被误拆
          S.groupedTabs.set(t.id, g.id)       // 先认领，unmarkTab 才会真的去拆
          await unmarkTab(t.id)
        }
      }
    }
  } catch (e) {
    console.log('[dsh-bridge] 分组对账失败（不影响干活）:', String(e && e.message || e))
  }
}

export {
  GROUP_TITLES, labels, OUR_GROUP_TITLES, CURSOR_TAB_TITLE, CURSOR_ICON, CURSOR_FAVICON,
  IDLE_ICON, setTabFavicon, markTab, groupColors, restoreGroups, ensureGroup, groupInWindow,
  unmarkTab, reconcileGroups,
}

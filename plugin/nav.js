/**
 * 后退 / 前进 / 刷新（browser_nav），以及「等文字 / 等网址 / 等消失」（browser_wait）。
 *
 * 全在插件这层用 eval + cdp 两个现成 op 拼出来。
 * 怎么知道新页面到了：动手前在旧页面的 window 上做个记号，记号没了（换了文档）
 * 或者网址变了（单页应用只改历史记录、不换文档）并且 readyState=complete，就算到了。
 */

import { tt } from './i18n/index.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 轮询里遇到这些错要立刻往上抛：用户在操作 / 拒绝了 / 确认来晚了 / 扩展没回，接着重试只会反复弹窗、白等 */
const FATAL_CODES = new Set(['USER_ACTIVE', 'USER_DENIED_SENSITIVE', 'CONFIRM_LATE', 'EXTENSION_TIMEOUT'])
const isFatal = (e) => FATAL_CODES.has(e && e.code) ||
  /^(USER_ACTIVE|USER_DENIED_SENSITIVE|CONFIRM_LATE)\b/.test(String((e && e.message) || ''))
/** 等扩展那边的操作：外层超时 = 确认上限 60 秒 + 执行时限 + 传输余量，别在用户看确认窗或执行中被提前掐断 */
const extensionWaitMs = (ms) => ms + 65_000

export async function historyNav(call, tabId, action, timeoutMs = 20000) {
  // 只读的探测不带 userGesture（不白送页面一次「用户激活」）
  const ev = async (expression) => (await call('eval', { tabId, expression, userGesture: false })).value
  const before = await ev('(window.__dshNavMark = Date.now(), location.href)')

  if (action === 'reload') {
    await call('cdp', { tabId, method: 'Page.reload', params: {} })
  } else {
    const h = (await call('cdp', { tabId, method: 'Page.getNavigationHistory', params: {} })).result
    const i = h.currentIndex + (action === 'back' ? -1 : 1)
    if (i < 0 || i >= h.entries.length) {
      throw new Error(action === 'back' ? tt('err.navFirstPage') : tt('err.navLastPage'))
    }
    await call('cdp', { tabId, method: 'Page.navigateToHistoryEntry', params: { entryId: h.entries[i].id } })
  }

  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    await sleep(250)
    try {
      last = await ev('({ mark: !!window.__dshNavMark, ready: document.readyState, url: location.href, title: document.title })')
    } catch (e) {
      if (isFatal(e)) throw e
      continue // 跳转途中执行上下文没了，下一轮再看
    }
    if (last && last.ready === 'complete' && (!last.mark || last.url !== before)) return { ...last, done: true }
  }
  return { ...(last || { url: before, title: '' }), done: false }
}

const VISIBLE_JS = (selector) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return false;
  const r = el.getBoundingClientRect();
  const st = getComputedStyle(el);
  return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
})()`

/** 轮询直到条件成立（gone=true 时等它不成立）。返回等了多久；超时抛错。 */
export async function waitUntil(call, tabId, { selector, text, url, gone = false, timeoutMs = 15000 }) {
  let cond, what
  if (text !== undefined) {
    cond = `(document.body ? document.body.innerText : '').includes(${JSON.stringify(text)})`
    what = tt('res.wait.whatText', { text })
  } else if (url !== undefined) {
    cond = `location.href.includes(${JSON.stringify(url)})`
    what = tt('res.wait.whatUrl', { url })
  } else {
    cond = VISIBLE_JS(selector)
    what = selector
  }
  const expression = gone ? `!(${cond})` : `!!(${cond})`
  let start = null
  while (start === null || Date.now() - start < timeoutMs) {
    try {
      const matched = (await call('eval', { tabId, expression, userGesture: false })).value
      if (start === null) start = Date.now()
      if (matched) {
        return tt('res.wait.ok', {
          state: gone ? tt('res.wait.goneState') : tt('res.wait.found'),
          what,
          ms: `${Date.now() - start}ms`,
        })
      }
    } catch (e) {
      if (isFatal(e)) throw e
      if (start === null) start = Date.now()
      // 页面正在跳转，执行上下文没了 —— 下一轮再看
    }
    await sleep(300)
  }
  throw new Error(
    tt('err.waitTimeout', { ms: `${timeoutMs}ms`, what, state: gone ? tt('res.wait.still') : tt('res.wait.notYet') }),
  )
}

/** 新扩展操作在旧版上直接返回“未知操作”。保留其他错误。 */
export async function requireExtensionOp(call, op, args, timeoutMs, upgrade = () => tt('err.extension116')) {
  try {
    return await call(op, args, timeoutMs)
  } catch (error) {
    if (/(?:未知操作|unknown (?:operation|op))\s*[:：]?\s/i.test(error.message)) {
      throw new Error(upgrade(), { cause: error })
    }
    throw error
  }
}

export async function waitForExtension(call, tabId, { responseUrl, newTab, url, timeoutMs, since }) {
  if (newTab) {
    const r = await requireExtensionOp(call, 'waitNewTab', {
      openerTabId: tabId, urlFilter: url || undefined, timeoutMs, since,
    }, extensionWaitMs(timeoutMs))
    return tt('res.wait.newTab', { tab: r.tabId, url: r.url })
  }
  const match = responseUrl ? { urlFilter: responseUrl, since } : { idleMs: 500 }
  const r = await requireExtensionOp(call, 'networkIdle', { tabId, ...match, timeoutMs }, extensionWaitMs(timeoutMs))
  return r.matched
    ? tt('res.wait.response', { method: r.method, status: r.status, url: r.url })
    : tt('res.wait.networkIdle', { ms: r.waitedMs })
}

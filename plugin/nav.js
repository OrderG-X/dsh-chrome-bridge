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
const FATAL_CODES = new Set(['USER_ACTIVE', 'USER_DENIED_SENSITIVE', 'CONFIRM_LATE', 'EXTENSION_TIMEOUT', 'NO_TAB'])
const isFatal = (e) => FATAL_CODES.has(e && e.code) ||
  /^(USER_ACTIVE|USER_DENIED_SENSITIVE|CONFIRM_LATE)\b|控制已被用户放开|控制中止|暂停了浏览器控制/.test(String((e && e.message) || ''))
/** 等扩展那边的操作：外层超时 = 确认上限 60 秒 + 执行时限 + 传输余量，别在用户看确认窗或执行中被提前掐断 */
const extensionWaitMs = (ms) => ms + 65_000

export async function historyNav(call, tabId, action, timeoutMs = 20000, wait = 'load', { controlEpoch, atomic = false, requireEpoch = false } = {}) {
  let epoch = Number.isInteger(controlEpoch) ? controlEpoch : undefined
  const epochOpt = () => (Number.isInteger(epoch) ? { controlEpoch: epoch } : {})
  const trigger = async () => {
    if (atomic) {
      try {
        const res = await call('historyNav', { tabId, action, ...epochOpt() })
        if (epoch === undefined && Number.isInteger(res?.controlEpoch)) epoch = res.controlEpoch
        return
      } catch (e) {
        const msg = String(e?.message || '')
        if (msg.includes('NAV_HISTORY_FIRST')) throw new Error(tt('err.navFirstPage'))
        if (msg.includes('NAV_HISTORY_LAST')) throw new Error(tt('err.navLastPage'))
        throw e
      }
    }
    if (action === 'reload') {
      await call('cdp', { tabId, method: 'Page.reload', params: {}, ...epochOpt() })
    } else {
      const hRes = await call('cdp', { tabId, method: 'Page.getNavigationHistory', params: {}, ...epochOpt() })
      if (epoch === undefined && Number.isInteger(hRes?.controlEpoch)) epoch = hRes.controlEpoch
      const h = hRes.result
      const i = h.currentIndex + (action === 'back' ? -1 : 1)
      if (i < 0 || i >= h.entries.length) {
        throw new Error(action === 'back' ? tt('err.navFirstPage') : tt('err.navLastPage'))
      }
      if (requireEpoch && epoch === undefined) throw new Error(tt('err.batchControl'))
      await call('cdp', { tabId, method: 'Page.navigateToHistoryEntry', params: { entryId: h.entries[i].id }, noReattach: true, ...epochOpt() })
    }
  }

  if (wait === 'none') {
    await trigger()
    return { url: '', title: '', done: false, skippedWait: true }
  }

  // 只读的探测不带 userGesture（不白送页面一次「用户激活」）
  const ev = async (expression, opts = {}) => {
    const res = await call('eval', { tabId, expression, userGesture: false, ...epochOpt(), ...opts })
    if (epoch === undefined && Number.isInteger(res?.controlEpoch)) epoch = res.controlEpoch
    return res.value
  }
  const before = await ev('(window.__dshNavMark = Date.now(), location.href)')
  await trigger()

  const deadline = Date.now() + timeoutMs
  let last = null
  const readyOk = (ready) => wait === 'dom' ? (ready === 'interactive' || ready === 'complete') : ready === 'complete'
  while (Date.now() < deadline) {
    await sleep(wait === 'dom' ? 120 : 250)
    try {
      last = await ev('({ mark: !!window.__dshNavMark, ready: document.readyState, url: location.href, title: document.title })', { noReattach: true })
    } catch (e) {
      if (isFatal(e)) throw e
      continue // 跳转途中执行上下文没了，下一轮再看
    }
    if (last && readyOk(last.ready) && (!last.mark || last.url !== before)) {
      if (wait === 'idle') {
        const left = Math.max(1000, deadline - Date.now())
        try {
          await requireExtensionOp(call, 'networkIdle', { tabId, idleMs: 500, timeoutMs: left, noReattach: true, ...epochOpt() }, extensionWaitMs(left))
        } catch (e) {
          if (isFatal(e)) throw e
          if (/1\.16/.test(String(e?.message || ''))) return { ...last, done: true }
          return { ...last, done: false }
        }
      }
      return { ...last, done: true }
    }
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
export async function waitUntil(call, tabId, { selector, text, url, gone = false, timeoutMs = 15000, controlEpoch, noReattach = false }) {
  const checks = []
  const labels = []
  if (text !== undefined) {
    checks.push(`(document.body ? document.body.innerText : '').includes(${JSON.stringify(text)})`)
    labels.push(tt('res.wait.whatText', { text }))
  }
  if (url !== undefined) {
    checks.push(`location.href.includes(${JSON.stringify(url)})`)
    labels.push(tt('res.wait.whatUrl', { url }))
  }
  if (selector !== undefined) {
    checks.push(VISIBLE_JS(selector))
    labels.push(selector)
  }
  const expression = checks.map((cond) => gone ? `!(${cond})` : `!!(${cond})`).join(' && ')
  const what = labels.join(' · ')
  let start = null
  while (start === null || Date.now() - start < timeoutMs) {
    try {
      const matched = (await call('eval', {
        tabId, expression, userGesture: false,
        ...(Number.isInteger(controlEpoch) ? { controlEpoch } : {}),
        ...(noReattach ? { noReattach: true } : {}),
      })).value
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

export async function waitForExtension(call, tabId, { responseUrl, newTab, url, timeoutMs, since, receipt = false, onReceipt }) {
  if (newTab) {
    const r = await requireExtensionOp(call, 'waitNewTab', {
      openerTabId: tabId, urlFilter: url || undefined, timeoutMs, since,
    }, extensionWaitMs(timeoutMs))
    return tt('res.wait.newTab', { tab: r.tabId, url: r.url })
  }
  const match = responseUrl ? { urlFilter: responseUrl, since } : { idleMs: 500 }
  const r = await requireExtensionOp(call, 'networkIdle', {
    tabId, ...match, timeoutMs, ...(receipt ? { receipt: true } : {}),
  }, extensionWaitMs(timeoutMs))
  if (r?.receipt) onReceipt?.(r.receipt)
  return r.matched
    ? tt('res.wait.response', { method: r.method, status: r.status, url: r.url })
    : tt('res.wait.networkIdle', { ms: r.waitedMs })
}

/** Shared by browser_wait and the post-action expectation fallback. */
export async function waitForCondition(call, tabId, { selector, text, url, gone = false, timeoutMs = 15000 }, modern, { receipt = false, onReceipt, controlEpoch, noReattach = false } = {}) {
  if (!modern) return waitUntil(call, tabId, { selector, text, url, gone, timeoutMs, controlEpoch, noReattach })
  const condition = {
    tabId, selector, text, url, gone, timeoutMs, visible: true,
    ...(receipt ? { receipt: true } : {}),
    ...(Number.isInteger(controlEpoch) ? { controlEpoch } : {}),
    ...(noReattach ? { noReattach: true } : {}),
  }
  const r = await call('waitCondition', condition, extensionWaitMs(timeoutMs))
  if (r?.receipt) onReceipt?.(r.receipt)
  const what = selector || (text !== undefined ? tt('res.wait.whatText', { text }) : tt('res.wait.whatUrl', { url }))
  if (!r?.matched) {
    throw new Error(tt('err.waitTimeout', { ms: `${timeoutMs}ms`, what, state: gone ? tt('res.wait.still') : tt('res.wait.notYet') }))
  }
  return tt('res.wait.ok', { state: tt(gone ? 'res.wait.goneState' : 'res.wait.found'), what, ms: `${r.waitedMs}ms` })
}

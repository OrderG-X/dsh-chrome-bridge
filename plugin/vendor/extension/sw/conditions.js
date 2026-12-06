import { ensure, evaluate } from './cdp.js'
import { makeClickGuard, RELEASED_MSG } from './cursor.js'
import { hashUrl, originOf, pageAccess, receiptOf, receiptState } from './page-access.js'
import { PAUSED_MSG, S } from './state.js'
import { sleep, within } from './util.js'

function observeCondition(args, maxMs, origin, token) {
  if (location.origin !== origin) return null
  const matches = () => {
    if (args.phase) return document.readyState === 'complete' || (args.phase !== 'load' && document.readyState === 'interactive')
    if (args.url !== undefined) return location.href.includes(args.url)
    if (args.text !== undefined) return (document.body?.innerText || '').includes(args.text)
    const el = document.querySelector(args.selector)
    if (!el || args.visible === false) return !!el
    const r = el.getBoundingClientRect(), st = getComputedStyle(el)
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'
  }
  const hit = () => matches() !== !!args.gone
  if (hit()) return true
  return new Promise((resolve, reject) => {
    let throttled = null
    const observer = new MutationObserver(() => {
      if (args.text !== undefined) {
        if (!throttled) throttled = setTimeout(() => { throttled = null; check() }, 32)
        return
      }
      check()
    })
    function finish(result, error) {
      window.__dshWaits?.delete(token)
      observer.disconnect()
      clearTimeout(throttled)
      clearInterval(tick)
      clearTimeout(end)
      if (error) reject(error)
      else resolve(result)
    }
    function check() {
      try { if (hit()) finish(true) } catch (error) { finish(false, error) }
    }
    const tick = setInterval(check, 64)
    const end = setTimeout(() => finish(false), maxMs)
    ;(window.__dshWaits ||= new Map()).set(token, () => finish(null))
    observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true })
  })
}

export async function waitCondition({ tabId, selector, text, url, gone, visible = true, timeoutMs = 15000, receipt = false, controlEpoch, noReattach = false, expectedUrl, expectedUrlHash, expectedDocToken, expectedNavGen: reqNavGen }, { phase, check } = {}) {
  const id = Number(tabId), at = Date.now(), deadline = at + timeoutMs
  const args = { selector, text, url, gone, visible, phase }
  if (!phase && [selector, text, url].filter(x => typeof x === 'string' && x.length > 0).length !== 1)
    throw new Error('Expected one selector, text or URL')
  const batchBound = expectedDocToken != null || expectedUrl != null || expectedUrlHash != null || Number.isInteger(reqNavGen)
  let expectedNavGen = Number.isInteger(reqNavGen) ? reqNavGen : undefined
  const guard = makeClickGuard(id, undefined, () => {
    if (S.releasing.has(id)) throw new Error(RELEASED_MSG)
    if (Number.isInteger(controlEpoch) && (S.controlEpoch.get(id) || 0) !== controlEpoch) throw new Error(RELEASED_MSG)
    if (expectedNavGen !== undefined && (S.mainNavGeneration.get(id) || 0) !== expectedNavGen) {
      throw new Error('BATCH_NAVIGATED 页面在步骤之间已变化或刷新，已停止后续步骤')
    }
    if (typeof check === 'function') check()
  })
  guard()
  if (noReattach && !S.attached.has(id)) throw new Error(RELEASED_MSG)
  await within(ensure(id), Math.max(1, timeoutMs), '等待调试器超时')
  const seq = S.attachSeq.get(id)
  const session = () => {
    if (S.paused) throw new Error('PAUSED ' + PAUSED_MSG)
    guard()
    if (!S.attached.has(id) || S.attachSeq.get(id) !== seq) throw new Error('target_closed / ' + RELEASED_MSG)
  }
  const needBefore = receipt || batchBound
  if (batchBound && expectedNavGen === undefined) expectedNavGen = S.mainNavGeneration.get(id) || 0
  const before = needBefore && await receiptState(id, deadline, session)
  if (batchBound) {
    if (!before || before.reason || before.docToken == null ||
        (S.mainNavGeneration.get(id) || 0) !== expectedNavGen ||
        (expectedUrl && before.url !== expectedUrl) ||
        (expectedUrlHash && hashUrl(before.url) !== expectedUrlHash) ||
        (expectedDocToken != null && before.docToken !== expectedDocToken)) {
      throw new Error('BATCH_NAVIGATED 页面在步骤之间已变化或刷新，已停止后续步骤')
    }
  }
  function cancelObserver(token) {
    if (!S.attached.has(id) || S.attachSeq.get(id) !== seq) return
    void chrome.debugger.sendCommand({ tabId: id }, 'Runtime.evaluate', {
      expression: `window.__dshWaits?.get(${JSON.stringify(token)})?.()`,
    }).catch(() => {})
  }
  async function observe(page, remaining) {
    const token = crypto.randomUUID(), generation = S.frameGeneration.get(id)
    const expr = `(${observeCondition})(${JSON.stringify(args)},${remaining},${JSON.stringify(originOf(page.url))},${JSON.stringify(token)})`
    let timer, settledInDocument = false
    const signal = new Promise((resolve, reject) => {
      timer = setInterval(() => {
        try {
          session()
          if (S.frameGeneration.get(id) !== generation || S.dialogs.has(id)) resolve(null)
          else if (Date.now() >= deadline) resolve(false)
        } catch (error) { reject(error) }
      }, 25)
    })
    try {
      const result = evaluate(id, expr, false, remaining + 100, session).then(value => {
        settledInDocument = true
        return value
      })
      return await Promise.race([result, signal])
    } catch (error) {
      session()
      if (!/context.*(?:destroyed|not found)|cannot find context|navigat|inspected target navigated/i.test(error.message)) throw error
      return null
    } finally {
      clearInterval(timer)
      if (!settledInDocument) cancelObserver(token)
    }
  }

  while (Date.now() < deadline) {
    session()
    const page = await pageAccess(id)
    if (page.reason === 'protected') throw new Error('USER_DENIED_SENSITIVE')
    if (page.reason === 'dialog') break
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    const matched = await observe(page, remaining)
    session()
    if (matched === false) break
    if (!matched) { await sleep(16); continue }
    const after = await pageAccess(id)
    if (after.reason === 'protected') throw new Error('USER_DENIED_SENSITIVE')
    if (after.reason || after.url !== page.url) continue
    if (phase === 'idle') {
      const idleStart = Date.now()
      let quiet = false
      while (Date.now() < deadline) {
        session()
        const busy = [...S.netPending.values()].some(r => r.tabId === id && !['EventSource', 'WebSocket'].includes(r.type))
        if (!busy && Date.now() - Math.max(idleStart, S.netChanged.get(id) || 0) >= 500) {
          quiet = true
          break
        }
        await sleep(Math.min(25, Math.max(1, deadline - Date.now())))
      }
      if (!quiet) break
    }
    session()
    const out = { matched: true, waitedMs: Date.now() - at }
    if (before) {
      const after = await receiptState(id, Math.max(Date.now() + 500, deadline), session, [], originOf(before.url), before.url)
      session()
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
  session()
  const out = { matched: false, waitedMs: Date.now() - at }
  if (before && (receipt || batchBound)) {
    const after = await receiptState(id, Math.max(Date.now() + 500, deadline), session, [], originOf(before.url), before.url)
    session()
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

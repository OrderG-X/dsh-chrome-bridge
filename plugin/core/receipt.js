import { call, callInfo, resolveEndpoint } from './transport.js'
import { getExtVersion, hasCap, isExtAtLeast } from './ext.js'
import { hashUrl } from '../vendor/extension/sw/page-access.js'
import { pageContent, short, WAIT_MAX_MS } from './tooldef.js'
import { t } from './locale.js'
import { closedActionError, observationBaseline, snapshot, staleRefHint } from '../refs.js'
import { isFrameRef } from '../features/frames.js'
import { waitForCondition } from '../nav.js'
import { RELEASED_MSG } from '../vendor/extension/sw/cursor.js'

export const observeParam = () => ({
  type: 'string', enum: ['diff', 'viewport', 'page', 'none'], default: 'diff', description: t('param.observe'),
})
export const expectParam = () => ({
  type: 'object', description: t('param.expect'), additionalProperties: false,
  properties: {
    selector: { type: 'string', minLength: 1 }, text: { type: 'string', minLength: 1 }, url: { type: 'string', minLength: 1 },
    gone: { type: 'boolean' }, timeoutMs: { type: 'integer', minimum: 1, maximum: WAIT_MAX_MS },
  },
})
export const navWaitParam = () => ({
  type: 'string', enum: ['dom', 'load', 'idle', 'none'], default: 'dom', description: t('param.navWait'),
})

export function validateNavWait(wait = 'dom') {
  if (!['dom', 'load', 'idle', 'none'].includes(wait)) throw new Error(t('err.navWait'))
  return wait
}

export function validateExpect(expect) {
  if (expect === undefined) return
  if (!expect || typeof expect !== 'object' || Array.isArray(expect) ||
      !Object.keys(expect).every((key) => Object.hasOwn(expectParam().properties, key)) ||
      ['selector', 'text', 'url'].filter((key) => expect[key]).length !== 1 ||
      ['selector', 'text', 'url'].some((key) => expect[key] !== undefined && (typeof expect[key] !== 'string' || !expect[key].trim())) ||
      (expect.gone !== undefined && typeof expect.gone !== 'boolean') ||
      (expect.timeoutMs !== undefined && (!Number.isInteger(expect.timeoutMs) || expect.timeoutMs < 1 || expect.timeoutMs > WAIT_MAX_MS))) {
    throw new Error(t('err.expect'))
  }
}

const ACTION_STATE_JS = `(() => {
  const live = [];
  for (const el of document.querySelectorAll('[role="alert"], [aria-live="assertive"], [aria-live="polite"]')) {
    const style = getComputedStyle(el);
    if (!el.getClientRects().length || style.visibility !== 'visible' || style.opacity === '0' ||
        el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) continue;
    const text = (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
    if (text && !live.includes(text)) live.push(text);
    if (live.length >= 30) break;
  }
  return { url: location.href, urlHash: (${hashUrl})(location.href), title: document.title, documentToken: globalThis.performance?.timeOrigin ?? (window.__dshDocToken ||= Math.random().toString(36).slice(2)), live };
})()`

export function originOf(url) {
  try {
    const origin = new URL(url).origin
    return origin === 'null' ? '' : origin
  } catch { return '' }
}

export const blocksObservation = (receipt) => !receipt || receipt.protectedSite || receipt.originChanged ||
  receipt.pendingDialog || receipt.unverified

export function inBatch() {
  return Boolean(callInfo.getStore()?.batch)
}

const actionTimeout = (expect) => 95_000 + (expect?.timeoutMs ?? (expect ? 15000 : 0))

export async function probeState(tabId, { strict = false, quiet = false, noReattach = false, controlEpoch } = {}) {
  try {
    const r = await call('eval', {
      tabId, expression: ACTION_STATE_JS, userGesture: false,
      ...(strict ? { requireControl: true } : {}),
      ...(noReattach ? { noReattach: true } : {}),
      ...(Number.isInteger(controlEpoch) ? { controlEpoch } : {}),
    }, quiet ? 2200 : 65_000, true)
    return r.value ? {
      ...r.value, controlEpoch: r.controlEpoch,
      ...(Number.isInteger(r.navGeneration) ? { navGeneration: r.navGeneration } : {}),
    } : undefined
  } catch (error) {
    if (strict || ['USER_ACTIVE', 'USER_DENIED_SENSITIVE', 'CONFIRM_LATE', 'NO_TAB'].includes(error.code)) throw error
  }
}

async function legacyReceipt(tabId, before, result, { opened = false } = {}) {
  const beforeUrl = before?.url
  const beforeTitle = before?.title
  const direct = result?.url
  const state = { beforeUrl, beforeTitle, url: direct, title: result?.title, navigated: result?.navigated,
    protectedSite: result?.protectedSite, pendingDialog: result?.pendingDialog, openedTabs: result?.openedTabs }
  const expected = originOf(beforeUrl)
  if (expected && direct && originOf(direct) !== expected) state.originChanged = true
  if (blocksObservation(state)) return state

  // Legacy eval/info can raise a confirmation prompt or re-attach on release. Tabs and panel do not read page content.
  try {
    if (!expected) return { ...state, unverified: true }
    const [panel, tabs, modern] = await Promise.all([
      call('panel', {}, 1500, true), call('tabs', {}, 1500, true), hasCap('actV1'),
    ])
    if (panel?.protectedCount !== 0) return { ...state, unverified: true }
    const tab = tabs.find((entry) => entry.id === tabId)
    if (!tab || !originOf(tab.url)) return { ...state, unverified: true }
    if (originOf(tab.url) !== expected) return { ...state, url: originOf(tab.url), originChanged: true, navigated: !opened }
    const hasEpoch = Number.isInteger(before?.controlEpoch)
    if (!modern && !getExtVersion()) return { ...state, unverified: true }
    if (!modern && isExtAtLeast(2, 0) && !hasEpoch) return { ...state, unverified: true }
    const epochOpt = hasEpoch ? { controlEpoch: before.controlEpoch } : {}
    if (modern || !isExtAtLeast(2, 0)) {
      const info = await call('info', { tabId, ...(modern ? { noReattach: true } : {}), ...epochOpt }, 2200, true)
      if (originOf(info.url) !== expected) return { ...state, url: originOf(info.url), originChanged: true, navigated: !opened }
      if (info.pendingDialog) return { ...state, url: info.url, title: info.title, pendingDialog: info.pendingDialog }
    }
    const after = await probeState(tabId, { quiet: true, ...(modern ? { noReattach: true } : {}), ...epochOpt })
    if (!after) return { ...state, unverified: true }
    if (originOf(after.url) !== expected) return { ...state, url: originOf(after.url), originChanged: true, navigated: !opened }
    return {
      ...state, url: after.url, urlHash: after.urlHash ?? hashUrl(after.url), title: after.title, documentToken: after.documentToken,
      ...(Number.isInteger(after.controlEpoch) ? { controlEpoch: after.controlEpoch } : epochOpt),
      ...(Number.isInteger(after.navGeneration) ? { navGeneration: after.navGeneration } : {}),
      navigated: state.navigated ?? (!opened && (after.url !== beforeUrl ||
        (before?.documentToken != null && after.documentToken !== before.documentToken))),
      liveUpdate: before?.live && after.live?.find((text) => !before.live.includes(text)),
      legacySafe: true,
    }
  } catch (error) {
    return { ...state, unverified: true, error }
  }
}

export async function actionReceipt(tabId, before, result, options) {
  return result?.receipt ?? legacyReceipt(tabId, before, result, options)
}

export function receiptText(receipt, result) {
  if (!receipt) return ''
  const { beforeUrl, beforeTitle, url, title, navigated, originChanged, protectedSite, pendingDialog, liveUpdate, openedTabs } = receipt
  const lines = []
  if (url && (originChanged || protectedSite || navigated || beforeUrl && (url !== beforeUrl || title !== beforeTitle))) {
    const destination = originChanged || protectedSite ? [originOf(url)] : [short(title, 100), short(url, 250)]
    const label = destination.filter(Boolean).join(' ')
    if (label) lines.push(`→ ${label}`)
  }
  if (!originChanged && !protectedSite && openedTabs?.length) {
    const tabs = openedTabs.slice(0, 4).map((tb) => `[${tb.tabId ?? tb.id}] ${short(tb.url, 120)}`)
    if (openedTabs.length > tabs.length) tabs.push(`+${openedTabs.length - tabs.length}`)
    lines.push(t('res.action.tabs', { tabs: tabs.join(' · ') }))
  }
  const notes = []
  if (!protectedSite && !originChanged && result?.occluded) {
    const { tag, text } = result.occluded
    notes.push(t('res.action.occluded', { target: [short(tag, 30), short(text, 80)].filter(Boolean).join(' ') || '—' }))
  }
  if (pendingDialog) {
    notes.push(t('res.action.dialog', { type: short(pendingDialog.type), message: protectedSite || originChanged ? '' : short(pendingDialog.message, 120) }))
  } else if (!protectedSite && !originChanged && liveUpdate) {
    notes.push(t('res.action.live', { text: short(liveUpdate, 120) }))
  }
  if (notes.length) lines.push(notes.join(' · '))
  return lines.length ? '\n' + lines.join('\n') : ''
}

export function observeFollowup(observe) {
  const batch = callInfo.getStore()?.batch
  return batch ? batch.observe !== 'none' : observe !== 'none'
}

export async function releaseSecretTokens(tabId, tokens) {
  const pending = (tokens || []).filter(Boolean)
  if (!pending.length) return
  tokens.length = 0
  await call('frameObserve', { tabId, discard: true, secretTokens: pending }, 1500, true).catch(() => null)
}

export async function observeResult(tabId, receipt, observe = 'diff', controlEpoch, secretTokens) {
  try {
    if (observe === 'none' || blocksObservation(receipt) || !originOf(receipt.url)) return ''
    const modern = await hasCap('snapshotV2')
    if (!modern && !receipt.legacySafe) return ''
    const epoch = Number.isInteger(controlEpoch) ? controlEpoch : receipt?.controlEpoch
    const opts = {
      autoObserve: true, expectedOrigin: originOf(receipt.url), details: true,
      ...(Number.isInteger(epoch) ? { controlEpoch: epoch } : {}),
      ...(secretTokens?.length ? { secretTokens } : {}),
    }
    const base = !receipt.navigated && observe === 'diff' && observationBaseline(tabId, receipt.beforeUrl || receipt.url)
    if (base) {
      const change = await snapshot(call, tabId, { ...opts, scope: base.scope, diff: true, maxChars: 2000 })
      if (change.skipped) return ''
      if (change.unchanged && change.incremental) return '\n' + t('res.action.unchanged')
      if (change.incremental && !change.more && change.rows.length) return '\n' + pageContent(change.rows.join('\n'))
      if (!change.incremental && base.scope === 'viewport' && !change.more) return '\n' + pageContent(change.text)
    }
    const view = await snapshot(call, tabId, {
      ...opts, scope: observe === 'page' ? 'all' : 'viewport',
      mode: observe === 'page' ? 'page' : 'interactive', maxChars: 2300,
    })
    return view.skipped || !view.text ? '' : '\n' + pageContent(view.text.slice(0, 2500))
  } catch { return '' } finally {
    await releaseSecretTokens(tabId, secretTokens)
  }
}

export async function beginFrameObservation(tabId, refs, observe, before, lockUnobserved = false) {
  const observations = []
  if (observe === 'none' && !lockUnobserved || callInfo.getStore()?.batch) return { observations }
  const targets = new Map()
  for (const ref of refs) if (isFrameRef(ref)) targets.set(Math.floor(ref / 10000), ref)
  if (!targets.size || !await hasCap('frameReceiptV1')) return { observations }
  const lock = await call('frameObserve', { tabId, lockOnly: true, controlEpoch: before?.controlEpoch }, 3000, true)
  if (!Number.isInteger(lock?.controlEpoch) || !Number.isInteger(lock?.releaseAllEpoch)) throw new Error(t('err.batchControl'))
  if (observe === 'none') return { observations, ...lock }
  try {
    for (const ref of targets.values()) {
      const reply = await call('frameObserve', { tabId, ref, ...lock,
        expectedOrigin: originOf(before?.url) || undefined }, 3000, true).catch(error => {
        if (error.message.includes(RELEASED_MSG)) throw error
        return null
      })
      observations.push({ ref, token: reply?.token })
    }
  } catch (error) {
    await releaseFrameObservations(tabId, observations)
    throw error
  }
  return { observations, ...lock }
}

export async function releaseFrameObservations(tabId, observations) {
  const pending = (observations || []).filter(item => item?.token && !item.disposed)
  if (!pending.length) return
  for (const item of pending) item.disposed = true
  await Promise.all(pending.map(({ ref, token }) =>
    call('frameObserve', { tabId, ref, token, discard: true }, 1500, true).catch(() => null)))
}

async function frameObservationText(tabId, receipt, observations) {
  const lines = []
  try {
    for (const item of observations) {
      const { ref, token } = item
      let diff = null
      if (token && !blocksObservation(receipt) && !receipt.navigated) {
        try {
          diff = await call('frameObserve', { tabId, ref, token, controlEpoch: receipt.controlEpoch }, 3000, true)
          if (diff && !diff.skipped) item.disposed = true
        } catch {
          diff = null
        }
      }
      if (!Array.isArray(diff?.rows)) lines.push(t('res.action.frameUnverified', { ref }))
      else if (!diff.rows.length && !diff.more) lines.push(t('res.action.frameUnchanged', { ref }))
      else lines.push(t('res.action.frameChanges', { ref }) + '\n' +
        pageContent(diff.rows.map((line, i) => diff.updated?.includes(i) ? line + ' ' + t('res.action.valueUpdated') : line)
          .join('\n') + (diff.more ? '\n…' : '')))
    }
  } finally {
    await releaseFrameObservations(tabId, observations)
  }
  return lines.length ? '\n' + lines.join('\n') : ''
}

const lastReceipts = new Map()
const receiptKey = (tabId) => {
  try {
    const endpoint = resolveEndpoint()
    return JSON.stringify([endpoint.id || endpoint.socket, tabId])
  } catch { return null }
}
export const lastReceipt = (tabId) => lastReceipts.get(receiptKey(tabId))

export async function finishAction(tabId, text, { before, result, observe = 'diff', expect, opened, error, skipObservation, frameObservations = [] } = {}) {
  const store = callInfo.getStore()
  const secretTokens = result?.secretToken ? [result.secretToken] : []
  if (store?.batch && secretTokens.length) store.batch.secretTokens.push(...secretTokens)
  try {
    const receipt = await actionReceipt(tabId, before ?? store?.batch?.current, result, { opened })
    const key = receiptKey(tabId)
    if (key && receipt.url) {
      lastReceipts.delete(key)
      lastReceipts.set(key, receipt)
      if (lastReceipts.size > 256) lastReceipts.delete(lastReceipts.keys().next().value)
    }
    let expectMet = result?.expectMet
    if (expect && expectMet === undefined && !error) {
      if (!blocksObservation(receipt)) {
        try {
          const [modernWait, modernAct] = await Promise.all([hasCap('inPageWait'), hasCap('actV1')])
          if (!modernAct) {
            expectMet = false
          } else {
            const epoch = receipt?.controlEpoch ?? before?.controlEpoch
            await waitForCondition(call, tabId, expect, modernWait, {
              ...(Number.isInteger(epoch) ? { controlEpoch: epoch } : {}),
              noReattach: true,
            })
            expectMet = true
          }
        } catch (e) {
          error ??= e
          expectMet = false
        }
      } else {
        expectMet = false
      }
    }
    if (store?.batch) {
      store.batch.receipt = receipt
      store.batch.error = error ?? receipt.error
      store.batch.skipObservation = Boolean(skipObservation)
      if (expectMet === false && !store.batch.error) store.batch.error = new Error(t('res.action.expectUnmet'))
    }
    const note = expectMet === true ? '\n' + t('res.action.expectMet')
      : expectMet === false ? '\n' + t('res.action.expectUnmet') : ''
    const local = observe === 'none' || store?.batch || skipObservation ? ''
      : await frameObservationText(tabId, receipt, frameObservations)
    const closed = observe === 'diff' && result?.closedValue
    let closedText = ''
    if (closed && !store?.batch && !error && !skipObservation && !blocksObservation(receipt)) {
      closedText = '\n' + (!closed.role || receipt.navigated
        ? t('res.action.closedUnverified', closed)
        : t('res.action.closedValue', closed) + (closed.hasValue ? ' = ••••' : '') +
          ' ' + (closed.changed ? t('res.action.valueUpdated') : t('res.action.valueUnchanged')))
    }
    const targetOnly = observe === 'diff' && (closed || frameObservations.length)
    const view = store?.batch || error || skipObservation || targetOnly ? ''
      : await observeResult(tabId, receipt, observe, undefined, secretTokens)
    return { text: text + receiptText(receipt, result) + note +
      view + local + closedText }
  } finally {
    await releaseFrameObservations(tabId, frameObservations)
    if (!store?.batch) await releaseSecretTokens(tabId, secretTokens)
  }
}

export { closedActionError }

export async function performAct(tabId, args) {
  try {
    return await call('act', { tabId, ...args, receipt: true, timeoutMs: actionTimeout(args.expect) - 65_000 }, actionTimeout(args.expect))
  } catch (error) {
    if (error.message === 'AX_REF_COVERED') throw new Error(t('err.axCovered'), { cause: error })
    if (error.message === 'AX_REF_OUTSIDE') throw new Error(t('err.axOutside'), { cause: error })
    if (error.message === 'AX_REF_FOCUS') throw new Error(t('err.axFocus'), { cause: error })
    if (error.message === 'FRAME_REF_FOCUS') throw Object.assign(new Error(t('err.frameFocus'), { cause: error }), { code: 'FRAME_REF_FOCUS' })
    if (error.message === 'CLOSED_SHADOW_UNSUPPORTED_ACTION') throw closedActionError()
    if (/\bTARGET_CHANGED\b/.test(error.message)) throw new Error(t('err.targetChanged'), { cause: error })
    const match = /\bREF_GONE\s+(\d+)\b/.exec(error.message)
    if (!match) throw error
    const ref = Number(match[1])
    const hint = inBatch() ? '' : await staleRefHint(call, tabId, ref).catch(() => '')
    throw new Error(t('err.refGone', { ref }) + hint, { cause: error })
  }
}

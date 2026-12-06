import { areAllFramesAllowed, hasProtectedSites, isUrlAllowed, loadProtectedSites, matchesProtectedSite } from './confirm.js'
import { evaluate } from './cdp.js'
import { isSensitiveField } from './frames.js'
import { clearClosedSecretsUnverified, clearRecentSecrets, getRecentSecrets, hasUnverifiedClosedSecrets, rememberSecrets } from './recent-secrets.js'
import { S } from './state.js'
import { isExtUrl, timeLeft } from './util.js'

export function originOf(url) {
  try { return new URL(url).origin } catch { return '' }
}

export function isOpaqueOrigin(origin) {
  return !origin || origin === 'null'
}

export function hashUrl(url) {
  const s = String(url || '')
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193)
    h2 = Math.imul(h2 ^ c, 0x85ebca6b)
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')
}

// Metadata is inspected outside the document. Protected titles, paths, dialogs and live regions never enter a receipt.
export async function pageAccess(id, { autoObserve = false, expectedOrigin, expectedUrl, frames = true } = {}) {
  let tab
  try { tab = await chrome.tabs.get(id) } catch (error) {
    if (autoObserve) return { url: '', title: '', reason: 'protected' }
    throw error
  }
  const pendingUrl = tab.pendingUrl || ''
  const committedUrl = tab.url || ''
  const url = pendingUrl || committedUrl
  const urls = [pendingUrl, committedUrl, S.tabUrl.get(id)].filter(Boolean)
  let protectedSite = urls.some(isExtUrl)
  if (!protectedSite && hasProtectedSites()) {
    protectedSite = !await loadProtectedSites() || !urls.length ||
      urls.some(u => !isUrlAllowed(id, u) || (autoObserve && matchesProtectedSite(u))) ||
      (frames && !await areAllFramesAllowed(id, autoObserve))
  }
  if (protectedSite) return { url: originOf(urls.find(u => isExtUrl(u) || !isUrlAllowed(id, u) || (autoObserve && matchesProtectedSite(u))) || url), committedUrl: '', committedSameOrigin: false, title: '', reason: 'protected' }
  const urlOrigin = originOf(url)
  const committedOrigin = originOf(committedUrl)
  const committedSameOrigin = Boolean(committedUrl) && (!pendingUrl || (!isOpaqueOrigin(committedOrigin) && committedOrigin === urlOrigin) || committedUrl === url)
  const originMismatch = expectedOrigin !== undefined && (isOpaqueOrigin(expectedOrigin)
    ? (!expectedUrl || url !== expectedUrl || (Boolean(committedUrl) && committedUrl !== expectedUrl))
    : (isOpaqueOrigin(urlOrigin) || expectedOrigin !== urlOrigin || (Boolean(committedUrl) && committedOrigin !== expectedOrigin)))
  if (originMismatch) {
    return { url: urlOrigin, committedUrl, committedSameOrigin, title: '', reason: 'origin_changed' }
  }
  return {
    url,
    committedUrl,
    committedSameOrigin,
    title: committedSameOrigin ? (tab.title || '') : '',
    ...(committedSameOrigin && S.dialogs.has(id) && { reason: 'dialog' }),
  }
}

function liveRegions(masked) {
  const secrets = new Set()
  const collectSecrets = (root) => {
    for (const el of root.querySelectorAll('*')) {
      if (secrets.size >= 50) return
      if (el.shadowRoot) collectSecrets(el.shadowRoot)
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        try { if (el.contentDocument?.body) collectSecrets(el.contentDocument) } catch {}
      }
      if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !el.isContentEditable) continue
      const view = el.ownerDocument?.defaultView || window
      if (masked(el, view.getComputedStyle(el), true)) {
        const value = el.isContentEditable ? el.innerText : el.value
        if (value && String(value).length >= 4) secrets.add(String(value).slice(0, 512))
      }
    }
  }
  collectSecrets(document)
  const selfOrigin = typeof self !== 'undefined' && typeof self.origin === 'string' ? self.origin : location.origin
  const live = []
  const regions = document.querySelectorAll('[role="alert"],[role="status"],[aria-live="polite"],[aria-live="assertive"]')
  if (!regions.length) return { live, secrets: [...secrets], selfOrigin }
  const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const enc = typeof TextEncoder === 'function' ? new TextEncoder() : null
  const buildRegex = (secret) => {
    if (!enc || secret.length > 256) return null
    let pat = ''
    for (const ch of secret) {
      if (ch === ' ') { pat += '(?: |%20|\\+)'; continue }
      if (/^[a-zA-Z0-9]$/.test(ch)) { pat += ch; continue }
      let pct = ''
      for (const b of enc.encode(ch)) {
        const h = b.toString(16).padStart(2, '0')
        pct += '%' + h.replace(/[a-f]/g, c => '[' + c + c.toUpperCase() + ']')
      }
      pat += '(?:' + escRe(ch) + '|' + pct + ')'
    }
    return new RegExp(pat, 'g')
  }
  const rules = [...secrets].sort((a, b) => b.length - a.length).map(value => {
    const re = buildRegex(value)
    if (re) return { value, re, extras: [] }
    const extras = new Set()
    try {
      const e1 = encodeURIComponent(value)
      if (e1 && e1 !== value) { extras.add(e1); if (e1.includes('%20')) extras.add(e1.replace(/%20/g, '+')) }
      const e2 = typeof URLSearchParams === 'function' ? new URLSearchParams([['x', value]]).toString().slice(2) : ''
      if (e2 && e2 !== value) { extras.add(e2); if (e2.includes('+')) extras.add(e2.replace(/\+/g, '%20')) }
    } catch {}
    return { value, re: null, extras: [...extras].map(v => new RegExp(escRe(v), 'gi')) }
  })
  for (const el of regions) {
    const st = getComputedStyle(el)
    if (!el.getClientRects().length || st.visibility !== 'visible' || st.opacity === '0') continue
    if ([el, ...el.querySelectorAll('input,textarea,[contenteditable]')].some(node => masked(node, getComputedStyle(node), true))) continue
    let safe = el.innerText || ''
    for (const { value, re, extras } of rules) {
      if (re) safe = safe.replace(re, '••••')
      else {
        safe = safe.replaceAll(value, '••••')
        for (const x of extras) safe = safe.replace(x, '••••')
      }
    }
    const normText = safe.replace(/\s+/g, ' ').trim()
    const text = normText.length > 16384 ? '__DSH_TOO_LONG__' : normText
    if (text && !live.includes(text)) live.push(text)
    if (live.length >= 30) break
  }
  return { live, secrets: [...secrets], selfOrigin }
}

export async function receiptState(id, deadline, guard, _secrets = [], beforeOrigin, beforeUrl, metadataOnly = false) {
  const accessOpts = beforeOrigin !== undefined
    ? { expectedOrigin: beforeOrigin, ...(isOpaqueOrigin(beforeOrigin) && beforeUrl ? { expectedUrl: beforeUrl } : {}) }
    : {}
  const page = await pageAccess(id, accessOpts)
  if (page.reason) return { ...page, selfOrigin: '', navGeneration: S.mainNavGeneration.get(Number(id)) || 0, live: [], secrets: [] }
  const expected = originOf(page.url)
  const opaque = isOpaqueOrigin(expected)
  const originCheck = opaque ? `location.href === ${JSON.stringify(page.url)}` : `location.origin === ${JSON.stringify(expected)}`
  // Never serialize cached SW secrets into any page world; SW redacts complete fields before truncation.
  const stateFields = metadataOnly
    ? "selfOrigin: typeof self !== 'undefined' && typeof self.origin === 'string' ? self.origin : location.origin"
    : `...(${liveRegions})(${isSensitiveField})`
  const expression = `${originCheck} ? { docToken: (globalThis.performance?.timeOrigin ?? (window.__dshDocToken ||= Math.random().toString(36).slice(2))), ${stateFields} } : null`
  let state
  try { state = await evaluate(id, expression, false, Math.min(1200, timeLeft(deadline)), guard) }
  catch { guard?.() }
  const after = await pageAccess(id, accessOpts)
  if (after.reason === 'protected' || after.reason === 'origin_changed') {
    return { ...after, selfOrigin: '', navGeneration: S.mainNavGeneration.get(Number(id)) || 0, live: [], secrets: [] }
  }
  const valid = !after.reason && page.url === after.url && state && typeof state === 'object'
  const selfOrigin = valid && typeof state.selfOrigin === 'string' ? state.selfOrigin : ''
  const foundSecrets = valid && Array.isArray(state.secrets) ? state.secrets : []
  if (isOpaqueOrigin(selfOrigin) || opaque) {
    clearRecentSecrets(id)
  } else if (foundSecrets.length && !after.reason) {
    rememberSecrets(id, selfOrigin, foundSecrets)
  }
  return {
    ...after,
    selfOrigin,
    navGeneration: S.mainNavGeneration.get(Number(id)) || 0,
    docToken: valid ? state.docToken : undefined,
    live: valid && Array.isArray(state.live) ? state.live : [],
    secrets: foundSecrets,
  }
}

export { clearRecentSecrets, getRecentSecrets, rememberSecrets }

export function makeSecretRedactor(secrets, minLen = 4) {
  const ordered = [...new Set((secrets || []).filter(v => typeof v === 'string' && v.length >= minLen))]
  const protectedRules = [...new Set((secrets || []).filter(v => v?.redact && (v.minimum === 1 || v.length >= minLen)))]
  const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const enc = new TextEncoder()
  const rules = ordered.map(value => {
    if (value.length <= 256) {
      let pat = ''
      for (const ch of value) {
        if (ch === ' ') { pat += '(?: |%20|\\+)'; continue }
        if (/^[a-zA-Z0-9]$/.test(ch)) { pat += ch; continue }
        let pct = ''
        for (const b of enc.encode(ch)) {
          const h = b.toString(16).padStart(2, '0')
          pct += '%' + h.replace(/[a-f]/g, c => '[' + c + c.toUpperCase() + ']')
        }
        pat += '(?:' + escRe(ch) + '|' + pct + ')'
      }
      const re = new RegExp(pat, 'g')
      return { length: value.length, redact: text => text.replace(re, '••••') }
    }
    const extras = new Set()
    try {
      const e1 = encodeURIComponent(value)
      if (e1 && e1 !== value) { extras.add(e1); if (e1.includes('%20')) extras.add(e1.replace(/%20/g, '+')) }
      const e2 = new URLSearchParams([['x', value]]).toString().slice(2)
      if (e2 && e2 !== value) { extras.add(e2); if (e2.includes('+')) extras.add(e2.replace(/\+/g, '%20')) }
    } catch {}
    const encodedRules = [...extras].map(v => new RegExp(escRe(v), 'gi'))
    return { length: value.length, redact(text) {
      let out = text.replaceAll(value, '••••')
      for (const re of encodedRules) out = out.replace(re, '••••')
      return out
    } }
  })
  rules.push(...protectedRules)
  rules.sort((a, b) => b.length - a.length)
  return text => {
    let out = String(text ?? '')
    for (const rule of rules) out = rule.redact(out)
    return out
  }
}

export function receiptOf(id, before, after, openedTabs, secrets = [], allowOriginChange = false,
  { closedRules = [], metadataOnly = false, unverifiedSecrets = false } = {}) {
  const protectedSite = after.reason === 'protected'
  const originReason = after.reason === 'origin_changed'
  const liveUpdate = after.live?.find(line => before.live && !before.live.includes(line)) || null
  const beforeOrigin = originOf(before?.url)
  const afterOrigin = originOf(after?.url)
  const effBeforeOrigin = before?.selfOrigin !== undefined ? before.selfOrigin : beforeOrigin
  const effAfterOrigin = after?.selfOrigin !== undefined ? after.selfOrigin : afterOrigin
  const cacheOpaque = isOpaqueOrigin(afterOrigin) || isOpaqueOrigin(beforeOrigin) || isOpaqueOrigin(effAfterOrigin) || isOpaqueOrigin(effBeforeOrigin)
  const hardOpaque = isOpaqueOrigin(afterOrigin) || isOpaqueOrigin(beforeOrigin) || after?.selfOrigin === 'null' || before?.selfOrigin === 'null'
  const unverifiedOrigin = isOpaqueOrigin(effAfterOrigin) || isOpaqueOrigin(effBeforeOrigin)
  const sameOrigin = !originReason && !cacheOpaque && effBeforeOrigin === effAfterOrigin && beforeOrigin === afterOrigin
  const navGenChanged = before?.navGeneration != null && after?.navGeneration != null && before.navGeneration !== after.navGeneration
  const sameUrlReload = (before.docToken != null && after.docToken != null && before.docToken !== after.docToken) || navGenChanged
  const navigated = before.url !== after.url || sameUrlReload
  const prior = sameOrigin ? getRecentSecrets(id, effAfterOrigin) : []
  // Never store or reuse cached secrets when the actual security origin is opaque or unverified (e.g. dialog early return / sandboxed HTTPS).
  if (protectedSite || originReason || isOpaqueOrigin(afterOrigin) || isOpaqueOrigin(effAfterOrigin)) {
    clearRecentSecrets(id)
    if (protectedSite || originReason || isOpaqueOrigin(afterOrigin) || (!S.dialogs.has(id) && isOpaqueOrigin(effAfterOrigin))) {
      clearClosedSecretsUnverified(id)
    }
  } else if (sameOrigin && !navigated) {
    const sameOriginSecrets = [...(secrets || []), ...(before?.secrets || []), ...(after?.secrets || [])]
    if (sameOriginSecrets.length) rememberSecrets(id, effAfterOrigin, sameOriginSecrets)
  } else {
    clearRecentSecrets(id)
    if (!sameOrigin || (before.docToken != null && after.docToken != null && before.docToken !== after.docToken)) {
      clearClosedSecretsUnverified(id)
    }
    if (after?.secrets?.length) rememberSecrets(id, effAfterOrigin, after.secrets)
  }
  const allSecrets = [...(secrets || []), ...(before?.secrets || []), ...(after?.secrets || []), ...prior, ...closedRules]
  const redactMeta = makeSecretRedactor(allSecrets, 6)
  const redactText = makeSecretRedactor(allSecrets, 4)
  const committedOrigin = after.committedUrl ? originOf(after.committedUrl) : ''
  const committedMatches = after.committedSameOrigin !== undefined
    ? Boolean(after.committedSameOrigin)
    : after.committedUrl !== undefined
      ? (Boolean(after.committedUrl) && (!isOpaqueOrigin(committedOrigin) ? committedOrigin === afterOrigin : after.committedUrl === after.url))
      : true
  const originChanged = protectedSite || originReason || (hardOpaque
    ? (Boolean(before?.url) && (before.url !== after.url || sameUrlReload))
    : (beforeOrigin !== afterOrigin || (unverifiedOrigin && sameUrlReload) || (before?.selfOrigin && after?.selfOrigin && before.selfOrigin !== after.selfOrigin)))
  const hideDest = protectedSite || originReason || (!allowOriginChange && originChanged)
  const unverifiedClosed = hasUnverifiedClosedSecrets(id, !isOpaqueOrigin(effAfterOrigin) ? effAfterOrigin : afterOrigin)
  const hideMeta = metadataOnly || unverifiedSecrets || unverifiedClosed
  const dialog = !hideDest && committedMatches && S.dialogs.get(id)
  const safeLive = hideDest || hideMeta || !committedMatches || !liveUpdate
    ? null
    : liveUpdate === '__DSH_TOO_LONG__'
      ? (allSecrets.length ? '••••' : null)
      : redactText(liveUpdate).slice(0, 120)
  const safeOrigin = origin => isOpaqueOrigin(origin) ? '' : redactMeta(origin)
  return {
    beforeUrl: hideMeta ? safeOrigin(beforeOrigin) : redactMeta(before.url),
    beforeTitle: hideMeta ? '' : redactMeta(before.title),
    url: hideDest || hideMeta ? safeOrigin(afterOrigin) : redactMeta(after.url),
    title: hideDest || !committedMatches || hideMeta ? '' : redactMeta(after.title),
    documentToken: after.docToken, urlHash: after.url ? hashUrl(after.url) : '',
    navigated, originChanged,
    protectedSite, pendingDialog: dialog ? { type: dialog.type, message: hideMeta ? '' : redactText(dialog.message || ''), at: dialog.at } : null,
    liveUpdate: safeLive,
    controlEpoch: S.controlEpoch.get(id) || 0, navGeneration: S.mainNavGeneration.get(id) || 0,
    ...(openedTabs?.length && { openedTabs: openedTabs.map(t => ({ ...t,
      url: hideMeta ? safeOrigin(originOf(t.url)) : redactMeta(t.url),
      title: hideMeta ? '' : redactMeta(t.title || ''),
    })) }),
  }
}

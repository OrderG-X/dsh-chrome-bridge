import { send } from './cdp.js'
import { hasProtectedSites } from './confirm.js'
import { isSensitiveField } from './frames.js'
import { getRecentSecrets, hashUrl, makeSecretRedactor, originOf, pageAccess, rememberSecrets } from './page-access.js'
import { clearClosedSecretsUnverified, markClosedSecretsUnverified } from './recent-secrets.js'
import { AX_REF_BASE } from './ref-space.js'
import { S } from './state.js'
import { timeLeft } from './util.js'

const MAX_NODES = 1500
const MAX_CONTROLS = 60
const MAX_REFS = 1200
const ROLES = /^(button|link|textbox|searchbox|combobox|listbox|option|checkbox|radio|switch|slider|spinbutton|tab|menuitem(?:checkbox|radio)?|treeitem)$/

// Runs against a CDP-resolved element. A sensitive value is returned only
// during scanning, for transient redaction before any rows leave the worker.
function inspectClosedNode(args, isSensitive, hash, roles) {
  const el = this
  if (!el.isConnected || el.ownerDocument !== document || typeof self.origin === 'string' && self.origin !== args.origin ||
      location.origin !== args.origin || (performance.timeOrigin ?? window.__dshDocToken) !== args.docToken ||
      window.__dshSnap?.documentId !== args.documentId) return { gone: true }
  let closed = false
  for (let root = el.getRootNode(); root.host; root = root.host.getRootNode()) closed ||= root.mode === 'closed'
  if (!closed) return { gone: true }
  const ga = (key) => el.getAttribute(key) || ''
  const tag = el.tagName.toLowerCase()
  const type = el.type || ''
  const style = getComputedStyle(el)
  const isEditable = el.isContentEditable || tag === 'input' || tag === 'textarea'
  const sensitive = isSensitive(el, style, true) || (isEditable &&
    isSensitive({ tagName: 'INPUT', type, getAttribute: key => key === 'name' ? el.getAttributeNames().join(' ') : '' }, style, true, true))
  const value = isEditable ? String(el.isContentEditable ? el.innerText || '' : el.value || '') : ''
  const values = sensitive ? [value, tag === 'textarea' && el.defaultValue].filter(Boolean) : []
  const secrets = values.some(text => text.length > 16384) ? { incomplete: true } : { needles: values }
  const declaredRole = ga('role').trim().split(/\s+/)[0]
  const form = /^(input|select|textarea)$/.test(tag)
  const native = /^(button|a|input|select|textarea|summary)$/.test(tag)
  const parent = el.parentElement || el.getRootNode().host
  const interactive = native
    ? (tag !== 'a' || el.hasAttribute('href') || el.hasAttribute('onclick')) && !(tag === 'input' && type === 'hidden')
    : roles.test(declaredRole) || el.isContentEditable && !el.parentElement?.isContentEditable ||
      el.hasAttribute('onclick') || el.hasAttribute('tabindex') && el.tabIndex >= 0 && declaredRole !== 'dialog' ||
      style.cursor === 'pointer' && (!parent || getComputedStyle(parent).cursor !== 'pointer')
  const inScope = () => {
    if (!args.selector || el.closest(args.selector)) return true
    for (let host = el.getRootNode().host; host; host = host.getRootNode().host) if (host.closest(args.selector)) return true
    return false
  }
  if (args.identity === undefined && (args.collectOnly || !interactive || !inScope())) return { interactive, ...secrets }
  const boundedText = (node) => {
    if (!node) return ''
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
    let text = '', child
    for (let i = 0; (child = walker.nextNode()); i++) {
      if (i >= 32 || text.length + child.nodeValue.length >= 16384) return '••••'
      text += ' ' + child.nodeValue
    }
    return text
  }
  const labelledBy = ga('aria-labelledby').trim().split(/\s+/).slice(0, 8)
    .map(id => id && boundedText(el.getRootNode().getElementById?.(id))).join(' ').trim()
  const placeholder = ga('placeholder')
  const name = (ga('aria-label') || labelledBy || boundedText(el.labels?.[0]).trim() ||
    (!isEditable ? boundedText(el).trim() : '') ||
    (tag === 'input' && ['button', 'submit', 'reset'].includes(type) && !sensitive ? ga('value') : '') ||
    placeholder || ga('title')).replace(/\s+/g, ' ').trim()
  const role = (roles.test(declaredRole) ? declaredRole : '') || ({ a: 'link', button: 'button', select: 'combobox', textarea: 'textbox', summary: 'button' })[tag] ||
    (tag === 'input' ? ['checkbox', 'radio', 'button'].includes(type) ? type : ['submit', 'reset'].includes(type) ? 'button' : 'textbox' : 'clickable')
  // Match the dynamic text rules of the DOM scanner.
  const scrubDynamic = (s) => String(s || '')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)(?:\s+ago)?\b/gi, '')
    .replace(/\d+(?:\.\d+)?\s*(?:秒|分钟?|小时|天)(?:前|后)?/g, '')
    .replace(/\d+(?:\.\d+)?\s*(?:сек(?:унд[ауы]?)?|мин(?:ут[ауы]?)?|час(?:а|ов)?|дн(?:я|ей)?)(?:\s+назад)?/gi, '')
    .replace(/\d+(?:\.\d+)?%/g, '')
    .replace(/\(\s*\d+\+?\s*\)/g, '').replace(/\s+/g, ' ').trim()
  const parentOf = node => node.assignedSlot || node.parentElement || node.getRootNode().host
  const rowKeys = []
  let row
  for (let node = el; node; node = parentOf(node)) {
    const key = node.getAttribute('data-row-key')?.trim()
    if (key) rowKeys.push(key)
    if (!row && node.matches('tr, [role="row"], [role="listitem"], li, [data-index], [aria-rowindex]')) row = node
  }
  let rowContext
  if (!rowKeys.length && row) {
    const parts = []
    const counter = /^[($£€¥￥₹₽+\-.,\s]?\d[\d.,:\s+/%]*[)）+]?$/
    let size = 0, visited = 0
    const readRow = node => {
      if (++visited > 256 || size >= 512) return
      if (node.nodeType === 3) {
        const text = scrubDynamic(node.nodeValue)
        if (text && !counter.test(text)) { parts.push(text.slice(0, 512 - size)); size += text.length + 1 }
      } else if (node.nodeType === 1 && !/^(INPUT|SELECT|TEXTAREA|TIME|PROGRESS|SCRIPT|STYLE|NOSCRIPT|TEMPLATE|HEAD|META|LINK)$/.test(node.tagName) &&
          !node.isContentEditable && !node.matches('[role="timer"],[role="status"],[role="progressbar"],[aria-live]:not([aria-live="off"]),[data-countdown]')) {
        for (const child of node.childNodes) {
          readRow(child)
          if (visited >= 256 || size >= 512) break
        }
      }
    }
    readRow(row)
    rowContext = [row.getAttribute('data-index') || row.getAttribute('aria-rowindex'), parts.join(' ')]
  }
  const staticSensitive = isSensitive(el, style, true, true)
  const identity = hash(JSON.stringify([tag, role, type, staticSensitive ? '' : scrubDynamic(name),
    staticSensitive, ga('id'), ga('name'), ga('href'), rowKeys, rowContext]))
  const rect = el.getBoundingClientRect()
  const visible = rect.width >= 1 && rect.height >= 1 && style.visibility === 'visible' && style.display !== 'none' &&
    (form || Number(style.opacity) !== 0) &&
    el.checkVisibility?.({ checkOpacity: !form, checkVisibilityCSS: true }) !== false
  const disabled = el.matches(':disabled') || ga('aria-disabled') === 'true'
  const editable = (el.isContentEditable || tag === 'textarea' ||
    tag === 'input' && /^(text|search|email|tel|password|url|number)$/.test(type)) &&
    !el.readOnly && ga('aria-readonly') !== 'true'
  const focused = () => {
    let node = el
    for (let root = node.getRootNode(); node; root = node?.getRootNode()) {
      if (root.activeElement !== node) return false
      node = root.host
    }
    return true
  }
  if (args.identity !== undefined) {
    if (!interactive || args.identity !== identity) return { changed: true }
    if (args.action === 'scroll') el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
    if (args.point) {
      const { x, y } = args.point
      const contains = (node, hit) => {
        for (; hit; hit = hit.getRootNode().host) if (node.contains(hit)) return true
        return false
      }
      if (!visible || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return { outside: true }
      let node = el
      for (let root = node.getRootNode(); node; root = node?.getRootNode()) {
        if (!contains(node, root.elementFromPoint?.(x, y))) return { covered: true }
        node = root.host
      }
    }
    if (args.action === 'focus' || args.action === 'focusType') {
      if (disabled || args.action === 'focusType' && !editable) return { focusFailed: true }
      el.focus({ preventScroll: true })
      if (!focused()) return { focusFailed: true }
    } else if (args.action === 'focused' || args.action === 'selectText') {
      if (!focused() || disabled || !editable) return { focusFailed: true }
      if (args.action === 'selectText') {
        if (el.isContentEditable) {
          const range = document.createRange()
          range.selectNodeContents(el)
          const selection = el.getRootNode().getSelection?.() || document.getSelection()
          selection.removeAllRanges()
          selection.addRange(range)
        } else el.select()
      }
    }
    if (args.valueSalt || args.readSecret) {
      return {
        ...(args.valueSalt && { hasValue: Boolean(value), valueStamp: hash(args.valueSalt + value) }),
        ...(args.readSecret && sensitive && value && { needle: value.slice(0, 16384) }),
      }
    }
    return { identity, disabled }
  }
  const ariaChecked = ga('aria-checked')
  const checked = (['true', 'false', 'mixed'].includes(ariaChecked) ? ariaChecked : '') || (['checkbox', 'radio'].includes(type) ? el.indeterminate ? 'mixed' : String(el.checked) : '')
  return { tag, role, identity, sensitive, ...secrets, name: sensitive || name.length > 16384 ? '••••' : name,
    placeholder: sensitive ? '' : placeholder.length > 16384 ? '••••' : placeholder, checked, disabled, visible,
    hasValue: Boolean(value),
    inViewport: rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight }
}

function freshRef() {
  let ref
  do {
    const [hi, lo] = crypto.getRandomValues(new Uint32Array(2))
    ref = AX_REF_BASE + (hi & 0xfffff) * 2 ** 32 + lo
  } while (S.axRefs.has(ref))
  return ref
}

async function withObjects(tabId, deadline, guard, work) {
  const objectGroup = 'dsh-closed-' + crypto.randomUUID()
  let used = false
  const seq = S.attachSeq.get(tabId)
  const command = async (method, params) => {
    const result = await send(tabId, method, params, timeLeft(deadline), guard)
    guard()
    return result
  }
  const inspect = async (backendNodeId, args) => {
    used = true
    const { object } = await command('DOM.resolveNode', { backendNodeId, objectGroup })
    if (!object?.objectId) return null
    const { result, exceptionDetails } = await command('Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration: `function (args) { return (${inspectClosedNode}).call(this, args, ${isSensitiveField}, ${hashUrl}, ${ROLES}) }`,
      arguments: [{ value: args }], returnByValue: true, silent: true,
    })
    return exceptionDetails ? null : result?.value
  }
  try {
    return await work(command, inspect)
  } finally {
    if (used && S.attached.has(tabId) && S.attachSeq.get(tabId) === seq) {
      await send(tabId, 'Runtime.releaseObjectGroup', { objectGroup }, 50, () => {
        if (!S.attached.has(tabId) || S.attachSeq.get(tabId) !== seq || S.releasing.has(tabId)) throw new Error('detached')
      }).catch(() => {})
    }
  }
}

export async function closedShadowRows(tabId, args, main, page, deadline, check) {
  const budget = Math.min(deadline, Date.now() + 1500)
  const navGen = S.mainNavGeneration.get(tabId) || 0
  const frameGen = S.frameGeneration.get(tabId)
  const list = S.protectedListEpoch, attach = S.attachSeq.get(tabId)
  const origin = originOf(page.url)
  const guard = () => {
    check()
    if (!S.attached.has(tabId) || S.attachSeq.get(tabId) !== attach ||
        (S.mainNavGeneration.get(tabId) || 0) !== navGen) throw new Error('页面已变化')
    if (hasProtectedSites() && S.frameGeneration.get(tabId) !== frameGen ||
        S.protectedListEpoch !== list) throw new Error('页面已变化')
  }
  const existing = new Map([...S.axRefs].filter(([, entry]) =>
    entry.tabId === tabId && entry.documentId === main.documentId && entry.owner === args.refOwner && entry.navGen === navGen)
    .map(([ref, entry]) => [entry.backendNodeId, { ref, entry }]))
  const controls = []
  const needles = new Set()
  let secretChars = 0
  let complete = true
  let capped = false
  let docToken
  try {
    await withObjects(tabId, budget, guard, async (command, inspect) => {
      const response = await command('Runtime.evaluate', {
        expression: `location.origin === ${JSON.stringify(origin)} && location.href === ${JSON.stringify(page.committedUrl)} &&
          window.__dshSnap?.documentId === ${JSON.stringify(main.documentId)} ? (performance.timeOrigin ?? window.__dshDocToken) : null`,
        returnByValue: true, silent: true,
      })
      docToken = response.result?.value
      if (typeof docToken !== 'number' && typeof docToken !== 'string') throw new Error('页面已变化')
      // Expand containers one level at a time. Leaf nodes consume no describe budget.
      const { root } = await command('DOM.getDocument', { depth: 0, pierce: true })
      if (!root?.backendNodeId) throw new Error('DOM.getDocument unavailable')
      const stack = [{ node: root }]
      const seen = new Set()
      let visited = 0
      const describe = async backendNodeId => {
        if (++visited > MAX_NODES || Date.now() >= budget) {
          capped = true
          complete = false
          return null
        }
        let node
        try { ({ node } = await command('DOM.describeNode', { backendNodeId, depth: 2, pierce: false })) }
        catch { guard() }
        if (!node) complete = false
        return node
      }
      while (stack.length) {
        if (Date.now() >= budget || visited >= MAX_NODES) { capped = true; complete = false; break }
        const { node, closed = false } = stack.pop()
        if (!node || seen.has(node.backendNodeId) || ![1, 9, 11].includes(node.nodeType)) continue
        seen.add(node.backendNodeId)
        if (closed && node.nodeType === 1) {
          visited++
          let info
          const collectOnly = controls.length >= MAX_CONTROLS
          try { info = await inspect(node.backendNodeId, { origin, documentId: main.documentId, docToken, selector: args.selector, collectOnly }) }
          catch { guard() }
          if (!info || info.gone || info.incomplete) complete = false
          for (const value of info?.needles || []) {
            for (const text of [value, value.replace(/\s+/g, ' ').trim()]) {
              if (!text || needles.has(text)) continue
              if (secretChars + text.length > 64_000) { complete = false; capped = true; break }
              needles.add(text)
              secretChars += text.length
            }
          }
          if (info) delete info.needles
          if (collectOnly) capped = true
          else if (info?.visible && (args.scope !== 'viewport' || info.inViewport)) controls.push([node.backendNodeId, info])
        }
        const expanded = !node.children && (node.childNodeCount > 0 || node.nodeType === 9 || node.nodeType === 11)
          ? await describe(node.backendNodeId) : node
        const children = expanded?.children || []
        for (let i = children.length - 1; i >= 0; i--) {
          if ([1, 9, 11].includes(children[i].nodeType)) stack.push({ node: children[i], closed })
        }
        for (const shadow of expanded?.shadowRoots || node.shadowRoots || []) {
          if (shadow.shadowRootType === 'user-agent') continue
          stack.push({ node: shadow, closed: closed || shadow.shadowRootType === 'closed' })
        }
        // Deliberately never traverse contentDocument, including same-origin frames.
      }
    })
  } catch {
    guard()
    complete = false
    if (Date.now() >= budget) capped = true
  }
  const after = await pageAccess(tabId, { expectedOrigin: origin })
  guard()
  if (after.reason || !after.committedSameOrigin || after.committedUrl !== page.committedUrl) {
    throw new Error(after.reason === 'protected' ? 'USER_DENIED_SENSITIVE' : '页面已变化')
  }
  const secrets = [...needles]
  const storedAll = rememberSecrets(tabId, origin, secrets, 1)
  if (!complete || !storedAll) {
    complete = false
    markClosedSecretsUnverified(tabId, origin, main.documentId)
  } else {
    clearClosedSecretsUnverified(tabId)
  }
  const mask = complete ? makeSecretRedactor([...secrets, ...(main.transientSecrets || []), ...getRecentSecrets(tabId, origin)], 1)
    : text => text ? '••••' : ''
  const rows = []
  for (const [backendNodeId, { tag, role, identity, name, sensitive, placeholder, disabled, checked, hasValue }] of controls) {
    const safeName = sensitive ? '••••' : mask(name).slice(0, 80)
    const safePlaceholder = mask(placeholder).slice(0, 80)
    if (args.query && ![role, safeName, safePlaceholder].some(text => text.toLowerCase().includes(args.query))) continue
    const previous = existing.get(backendNodeId)
    const ref = previous?.entry.identity === identity ? previous.ref : freshRef()
    S.axRefs.delete(ref)
    S.axRefs.set(ref, { tabId, backendNodeId, documentId: main.documentId, owner: args.refOwner, origin, attach,
      navGen, docToken, tag, role, name: safeName, identity, sensitive })
    const status = [disabled && 'disabled', checked && ('checked=' + checked),
      safePlaceholder && safePlaceholder !== safeName && ('placeholder=' + JSON.stringify(safePlaceholder))].filter(Boolean).join(' ')
    rows.push({ ref, line: `[${ref}] ${role} ${JSON.stringify(safeName)} (closed-shadow)${status ? ' ' + status : ''}${hasValue ? ' = ••••' : ''}` })
  }
  while (S.axRefs.size > MAX_REFS) S.axRefs.delete(S.axRefs.keys().next().value)
  return { rows, complete, status: capped ? 'capped' : !complete ? 'unavailable' : undefined, secrets }
}

export async function useClosedRef(ctx, args, work) {
  const { id, deadline } = ctx
  const ref = Number(args.ref)
  const entry = S.axRefs.get(ref)
  const gone = () => new Error('REF_GONE ' + ref)
  if (!entry || entry.tabId !== id || entry.documentId !== args.expectedDocId && args.expectedDocId !== undefined ||
      entry.owner !== args.refOwner) throw gone()
  const check = () => {
    ctx.guard()
    if (S.axRefs.get(ref) !== entry || !S.attached.has(id) || S.attachSeq.get(id) !== entry.attach ||
        (S.mainNavGeneration.get(id) || 0) !== entry.navGen) throw gone()
  }
  await ctx.verifyFrames()
  check()
  if (ctx.verifyDoc) await ctx.verifyDoc()
  const access = await pageAccess(id, { expectedOrigin: entry.origin })
  check()
  if (access.reason === 'protected') throw new Error('USER_DENIED_SENSITIVE')
  if (access.reason || !access.committedSameOrigin) throw gone()
  return withObjects(id, deadline, check, async (command, inspect) => {
    const verify = async (extra = {}) => {
      await ctx.verifyFrames()
      check()
      let info
      try {
        const { node } = await command('DOM.describeNode', { backendNodeId: entry.backendNodeId })
        if (node?.backendNodeId !== entry.backendNodeId || node.nodeName.toLowerCase() !== entry.tag) throw gone()
        info = await inspect(entry.backendNodeId, {
          origin: entry.origin, documentId: entry.documentId, docToken: entry.docToken, identity: entry.identity, ...extra,
        })
      } catch (error) {
        check()
        if (/node|object|REF_GONE/i.test(error.message)) throw gone()
        throw error
      }
      if (!info || info.gone) throw gone()
      if (info.changed) throw new Error('TARGET_CHANGED')
      if (info.covered) throw new Error('AX_REF_COVERED')
      if (info.outside) throw new Error('AX_REF_OUTSIDE')
      if (info.focusFailed) throw new Error('AX_REF_FOCUS')
      return info
    }
    const point = async () => {
      await verify({ action: 'scroll' })
      const quad = (await command('DOM.getBoxModel', { backendNodeId: entry.backendNodeId })).model?.border
      if (quad?.length !== 8 || !quad.every(Number.isFinite)) throw new Error('AX_REF_OUTSIDE')
      const x = Math.round((quad[0] + quad[2] + quad[4] + quad[6]) / 4)
      const y = Math.round((quad[1] + quad[3] + quad[5] + quad[7]) / 4)
      await verify({ point: { x, y } })
      return { x, y, tag: entry.tag, text: makeSecretRedactor(getRecentSecrets(id, entry.origin))(entry.name) }
    }
    return work({ verify, point, check, entry })
  })
}

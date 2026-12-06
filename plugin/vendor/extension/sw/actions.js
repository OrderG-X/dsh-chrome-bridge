import { ensure, evaluate, POINT_HELPER, send } from './cdp.js'
import { useClosedRef } from './closed-shadow.js'
import { isAxRef } from './ref-space.js'
import { waitCondition } from './conditions.js'
import { areAllFramesAllowed, hasProtectedSites, isUrlAllowed } from './confirm.js'
import { clickPoint, cursorFx, cursorMove, makeClickGuard, moveForAction, RELEASED_MSG } from './cursor.js'
import { trackOpened } from './dispatch.js'
import { focusedFrameInput, frameAction, isSensitiveField, sensitiveValue } from './frames.js'
import { getOps } from './ops.js'
import { hashUrl, isOpaqueOrigin, makeSecretRedactor, originOf, pageAccess, receiptOf, receiptState, rememberSecrets } from './page-access.js'
import { getActionSecrets, hasUnverifiedClosedSecrets, holdActionSecrets, markClosedSecretsUnverified, protectSecrets, retainRecentSecrets } from './recent-secrets.js'
import { S } from './state.js'
import { isExtUrl, timeLeft, within } from './util.js'
import { labels } from './tabui.js'

async function control(id, deadline, controlEpoch, releaseAllEpoch = S.releaseAllEpoch) {
  let seq
  const check = makeClickGuard(id, undefined, () => {
    if (S.releaseAllEpoch !== releaseAllEpoch ||
        controlEpoch !== undefined && (S.controlEpoch.get(id) || 0) !== controlEpoch) throw new Error(RELEASED_MSG)
    if (seq !== undefined && (!S.attached.has(id) || S.attachSeq.get(id) !== seq)) throw new Error('target_closed / ' + RELEASED_MSG)
  })
  check()
  await within(ensure(id), timeLeft(deadline), '等待调试器超时')
  check()
  seq = S.attachSeq.get(id)
  const page = await pageAccess(id)
  const forbid = () => { throw new Error('USER_DENIED_SENSITIVE') }
  if (page.reason === 'protected') forbid()
  const origin = originOf(page.url)
  let frameGeneration = -1
  let verifiedListEpoch = -1
  const baseGuard = () => {
    check()
    timeLeft(deadline)
    const url = S.tabUrl.get(id)
    if (isExtUrl(url) || (hasProtectedSites() && url && !isUrlAllowed(id, url))) forbid()
    if (ctxRef.expectedNavGen !== undefined && (S.mainNavGeneration.get(id) || 0) !== ctxRef.expectedNavGen) {
      throw new Error('BATCH_NAVIGATED 页面在步骤之间已变化或刷新，已停止后续步骤')
    }
  }
  const ctxRef = { expectedNavGen: undefined }
  const guard = () => {
    baseGuard()
    if (hasProtectedSites() && (frameGeneration !== S.frameGeneration.get(id) || verifiedListEpoch !== S.protectedListEpoch)) forbid()
  }
  const verifyFramesOnly = async () => {
    if (!hasProtectedSites()) return
    for (let tries = 0; tries < 3; tries++) {
      const targetGen = S.frameGeneration.get(id)
      const listEpoch = S.protectedListEpoch
      if (frameGeneration === targetGen && verifiedListEpoch === listEpoch) return
      if (!await areAllFramesAllowed(id, false, true)) forbid()
      if (S.frameGeneration.get(id) === targetGen && S.protectedListEpoch === listEpoch) {
        frameGeneration = targetGen
        verifiedListEpoch = listEpoch
        return
      }
    }
    forbid()
  }
  const verifyFrames = async () => {
    baseGuard()
    await verifyFramesOnly()
    baseGuard()
  }
  const read = async (body, gesture = false) => {
    await verifyFrames()
    const value = await evaluate(id, `(async () => {
      if (location.origin !== ${JSON.stringify(origin)}) throw new Error('页面已变化');
      ${body}
    })()`, gesture, timeLeft(deadline), baseGuard)
    await verifyFrames()
    return value
  }
  await verifyFramesOnly()
  guard()
  return { id, deadline, check, baseGuard, guard, verifyFrames, verifyFramesOnly, read, setExpectedNavGen(g) { ctxRef.expectedNavGen = g } }
}

// Stored weak refs and the reverse map must name the same, still-active document.
function resolveRef(ref, docId) {
  const state = window.__dshSnap, el = state?.refs?.get(ref)?.deref()
  let view = el?.ownerDocument?.defaultView
  if (!el?.isConnected || !view || state.ids?.get(el) !== ref ||
      (docId !== undefined && state.documentId !== docId)) throw new Error('REF_GONE ' + ref)
  while (view !== window) {
    const frame = view.frameElement
    if (!frame?.isConnected || frame.contentDocument !== view.document) throw new Error('REF_GONE ' + ref)
    view = frame.ownerDocument.defaultView
  }
  if (!state.matches) throw new Error('REF_GONE ' + ref)
  if (!state.matches(ref, el)) throw new Error('TARGET_CHANGED 目标内容已变化，请重新读取快照')
  return el
}

function elementJS(args) {
  if (args.ref !== undefined && args.ref !== null) return `(${resolveRef})(${JSON.stringify(Number(args.ref))}, ${JSON.stringify(args.expectedDocId)})`
  if (args.activeElement) {
    return `(() => {
      let el = document.activeElement;
      for (let i = 0; el && i < 32; i++) {
        const next = el.shadowRoot?.activeElement || (() => { try { return el.contentDocument?.activeElement; } catch { return null; } })();
        if (!next || next === el) break;
        el = next;
      }
      return el;
    })()`
  }
  return `document.querySelector(${JSON.stringify(args.selector)})`
}

// Bounding-box offsets are only meaningful for positive axis-aligned transforms.
function framePoint(frame, x, y) {
  const view = frame.ownerDocument.defaultView
  for (let n = frame; n; n = n.assignedSlot || n.parentElement || n.getRootNode().host) {
    const style = view.getComputedStyle(n)
    if ((style.perspective && style.perspective !== 'none') || (style.rotate && style.rotate !== 'none') ||
        (style.scale && style.scale !== 'none' && style.scale.split(/\s+/).some(v => parseFloat(v) <= 0)))
      throw new Error('框架变换无法安全定位')
    if (style.transform && style.transform !== 'none') {
      const m = new view.DOMMatrixReadOnly(style.transform)
      if (!m.is2D || m.b || m.c || m.a <= 0 || m.d <= 0) throw new Error('框架变换无法安全定位')
    }
  }
  const r = frame.getBoundingClientRect(), st = view.getComputedStyle(frame)
  return {
    x: r.left + (x + frame.clientLeft + (parseFloat(st.paddingLeft) || 0)) * r.width / frame.offsetWidth,
    y: r.top + (y + frame.clientTop + (parseFloat(st.paddingTop) || 0)) * r.height / frame.offsetHeight,
  }
}

function refPointBody(args, beforePress) {
  const expr = elementJS(args)
  return `${POINT_HELPER}
    const el = ${expr};
    const frames = [];
    for (let view = el.ownerDocument.defaultView; view !== window; view = view.parent) frames.push(view.frameElement);
    ${beforePress ? '' : `
      for (const frame of [...frames].reverse()) await __dsh_scroll_wait(frame);
      await __dsh_scroll_wait(el);
    `}
    if (${expr} !== el) throw new Error('REF_GONE ' + ${JSON.stringify(args.ref)});
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) throw new Error('目标元素不可见');
    let x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const covered = (node, x, y) => {
      const root = node.getRootNode();
      const hit = root.elementFromPoint?.(x, y);
      return !hit || !(hit === node || node.contains(hit));
    };
    if (covered(el, x, y)) {
      ${beforePress ? '' : `
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        await new Promise(res => { requestAnimationFrame(() => requestAnimationFrame(res)); setTimeout(res, 120); });
        if (${expr} !== el) throw new Error('REF_GONE ' + ${JSON.stringify(args.ref)});
        const r2 = el.getBoundingClientRect();
        if (r2.width <= 0 || r2.height <= 0) throw new Error('目标元素不可见');
        x = r2.left + r2.width / 2; y = r2.top + r2.height / 2;
      `}
      if (covered(el, x, y)) throw new Error('目标元素被遮挡');
    }
    for (const frame of frames) {
      ({ x, y } = (${framePoint})(frame, x, y));
      if (covered(frame, x, y)) throw new Error('目标框架被遮挡');
    }
    if (!__dsh_in_view(x, y)) throw new Error('目标元素在视口外');
    const masked = (${isSensitiveField})(el, el.ownerDocument.defaultView.getComputedStyle(el), true);
    return { x: Math.round(x), y: Math.round(y), tag: el.tagName.toLowerCase(), documentId: window.__dshSnap.documentId,
      text: masked ? '••••' : (el.getAttribute('aria-label') || el.innerText || '').slice(0, 512) };
  `
}

const refPoint = (ctx, args) => ctx.read(refPointBody(args, false))

async function closedRefAction(ctx, args, options) {
  return useClosedRef(ctx, args, async ({ verify, point, check, entry }) => {
    const target = await point()
    const verifyPoint = async () => { await verify({ point: { x: target.x, y: target.y } }) }
    const bound = { ...options, check: ctx.baseGuard, pressCheck: check,
      expectedNavGen: entry.navGen, docBinding: { ...ctx.docBinding, expectedDocToken: entry.docToken } }
    if (args.kind === 'clickRef') {
      const hit = await clickPoint(ctx.id, target.x, target.y, {
        ...bound, button: args.button, clickCount: args.clickCount, chooser: args.chooser,
        beforePress: verifyPoint, verifyPressTarget: verifyPoint,
        cursor: args.noCursor ? null : { label: labels[S.UI_LANG].click + ' [' + args.ref + ']' },
      })
      return { ...hit, target }
    }
    if (args.kind === 'hover') {
      return { ...await getOps().hover({ ...args, selector: undefined, x: target.x, y: target.y },
        { ...bound, beforePress: verifyPoint, verifyPressTarget: verifyPoint }), target }
    }
    await verify({ action: args.kind === 'type' ? 'focusType' : 'focus', point: target })
    if (args.kind === 'focusAxRef') return { target }
    const valueSalt = args.closedObservation ? crypto.randomUUID() : undefined
    const collectValue = async () => {
      const info = await verify({ valueSalt, readSecret: true })
      if (info.needle) ctx.closedSecrets.add(info.needle)
      return info
    }
    const before = await collectValue()
    let after
    const focused = async () => { await verify({ action: 'focused', point: target }) }
    const result = await getOps().type({ ...args, selector: undefined }, {
      ...bound, beforePress: focused, verifyPressTarget: focused, maskLabel: true,
      onSensitive: value => { if (entry.sensitive || sensitiveValue(value)) ctx.closedSecrets.add(value) },
      selectText: async () => { await verify({ action: 'selectText', point: target }); return { ok: true } },
      onTyped: async () => { after = await collectValue().catch(() => null) },
    })
    if (result.submitted) after = await collectValue().catch(() => null)
    if (valueSalt) {
      result.closedValue = after ? { ref: args.ref, role: entry.role, hasValue: after.hasValue,
        changed: before.valueStamp !== after.valueStamp } : { ref: args.ref }
    }
    return result
  })
}

async function clickRef(ctx, args) {
  const target = await refPoint(ctx, args)
  const pressTargetJs = `const now = (() => { ${refPointBody({ ...args, expectedDocId: target.documentId }, true)} })();
    if (now.x !== ${target.x} || now.y !== ${target.y}) throw new Error('目标位置已变化');`
  const hit = await clickPoint(ctx.id, target.x, target.y, { button: args.button, clickCount: args.clickCount, chooser: args.chooser,
    deadline: ctx.deadline, check: ctx.baseGuard, pressCheck: ctx.guard,
    verifyFrames: ctx.verifyFrames, verifyFramesOnly: ctx.verifyFramesOnly, pressTargetJs, docBinding: ctx.docBinding, expectedNavGen: ctx.expectedNavGen,
    releaseBinding: ctx.releaseBinding, releaseNavGen: ctx.releaseNavGen,
    cursor: args.noCursor ? null : { label: labels[S.UI_LANG].click + ' [' + args.ref + ']' } })
  return { ...hit, target }
}

async function clickFrameRef(ctx, args) {
  if (args.expectedDocId !== undefined) await ctx.read(`
    if (window.__dshSnap?.documentId !== ${JSON.stringify(args.expectedDocId)}) throw new Error('REF_GONE ' + ${JSON.stringify(args.ref)});
  `)
  const target = await getOps().frameLocate({ tabId: ctx.id, ref: args.ref, timeoutMs: timeLeft(ctx.deadline) })
  if (!target || target.gone) throw new Error('REF_GONE ' + args.ref)
  const pressX = Math.round(target.x), pressY = Math.round(target.y)
  let verifiedFrameGen = null
  const beforePress = async () => {
    await ctx.verifyFrames()
    if (ctx.verifyDoc) await ctx.verifyDoc()
    const startFrameGen = S.frameGeneration.get(ctx.id) || 0
    const now = await getOps().frameLocate({
      tabId: ctx.id, ref: args.ref, verifyHit: true, verifyPoint: { x: pressX, y: pressY }, timeoutMs: timeLeft(ctx.deadline),
    })
    if (!now || now.gone) throw new Error(now?.reason === 'moved' ? '目标位置已变化' : 'REF_GONE ' + args.ref)
    if ((target.documentId && now.documentId !== target.documentId) ||
        Math.round(now.x) !== pressX || Math.round(now.y) !== pressY ||
        (S.frameGeneration.get(ctx.id) || 0) !== startFrameGen) {
      throw new Error('目标位置已变化')
    }
    verifiedFrameGen = startFrameGen
    if ((S.frameGeneration.get(ctx.id) || 0) !== verifiedFrameGen) throw new Error('目标位置已变化')
  }
  const framePressCheck = () => {
    ctx.guard()
    if (verifiedFrameGen !== null && (S.frameGeneration.get(ctx.id) || 0) !== verifiedFrameGen) {
      throw new Error('目标位置已变化')
    }
  }
  const frameVerifyFramesOnly = async () => {
    framePressCheck()
    await ctx.verifyFramesOnly()
    framePressCheck()
  }
  const hit = await clickPoint(ctx.id, pressX, pressY, { button: args.button, clickCount: args.clickCount, chooser: args.chooser,
    deadline: ctx.deadline, check: ctx.baseGuard, pressCheck: framePressCheck,
    verifyFrames: ctx.verifyFrames, verifyFramesOnly: ctx.verifyFramesOnly, pressVerifyFramesOnly: frameVerifyFramesOnly, beforePress,
    verifyPressTarget: async () => { framePressCheck(); await beforePress() }, docBinding: ctx.docBinding, expectedNavGen: ctx.expectedNavGen,
    releaseBinding: ctx.releaseBinding, releaseNavGen: ctx.releaseNavGen,
    cursor: args.noCursor ? null : { label: labels[S.UI_LANG].click + ' [' + args.ref + ']' } })
  return { ...hit, target: { ...target, x: pressX, y: pressY } }
}

function buildDocGuardJs(args) {
  return (args.expectedDocToken != null || args.expectedUrl != null || args.expectedUrlHash != null)
    ? `const __tok = globalThis.performance?.timeOrigin ?? window.__dshDocToken;
       const __hash = (${hashUrl})(location.href);
       if (__tok == null ||
           (${args.expectedDocToken != null} && __tok !== ${JSON.stringify(args.expectedDocToken)}) ||
           (${Boolean(args.expectedUrl)} && location.href !== ${JSON.stringify(args.expectedUrl || '')}) ||
           (${Boolean(args.expectedUrlHash)} && __hash !== ${JSON.stringify(args.expectedUrlHash || '')})) return { navigated: true };`
    : ''
}

async function fillFields(ctx, args) {
  const filledRefs = []
  let selected
  const docGuardJs = buildDocGuardJs(args)
  for (const field of args.fields) {
    ctx.baseGuard()
    const expr = elementJS({ ...field, expectedDocId: args.expectedDocId })
    const result = await ctx.read(`
      ${docGuardJs}
      let el;
      try { el = ${expr}; } catch (e) { if (String(e).includes('REF_GONE')) return { gone: true }; if (String(e).includes('TARGET_CHANGED')) return { changed: true }; throw e; }
      if (!el) return { missing: true };
      const isMasked = () => (${isSensitiveField})(el, el.ownerDocument.defaultView.getComputedStyle(el), true);
      const masked = isMasked();
      const status = await (${frameAction})(0, ${JSON.stringify(field.action)}, ${JSON.stringify({ value: String(field.value ?? ''), checked: field.checked !== false })}, el);
      const options = status === 'noOption' && el.tagName === 'SELECT' ? [...el.options].map(o => o.value).slice(0, 20) : undefined;
      return { ok: status === 'ok' || (typeof status === 'object' && status !== null), status, options, masked: masked || isMasked() };
    `, true)
    ctx.baseGuard()
    if (result?.navigated) throw new Error('BATCH_NAVIGATED 页面在步骤之间已变化或刷新，已停止后续步骤')
    if (!result?.ok) {
      const target = field.ref ?? field.selector ?? 'active'
      const reason = result?.gone ? 'REF_GONE ' + field.ref
        : result?.changed ? 'TARGET_CHANGED'
        : result?.missing ? '找不到元素' : '字段未接受修改'
      return { filledRefs, failedRef: target, status: result?.gone ? 'gone' : result?.changed ? 'changed' : result?.missing ? 'missing' : result?.status, options: result?.options, reason }
    }
    if (result.status && typeof result.status === 'object') selected = result.status
    if (typeof field.value === 'string' && field.value && (result.masked || sensitiveValue(field.value))) ctx.secrets.add(field.value)
    filledRefs.push(field.ref ?? field.selector ?? 'active')
  }
  if (args.submitRef == null) return { filledRefs, submitted: false, ...(selected && { selected }) }
  try {
    const submit = { ...args, kind: 'clickRef', ref: args.submitRef }
    const hit = isAxRef(args.submitRef) ? await runAction(ctx, submit) : await clickRef(ctx, submit)
    return { ...hit, filledRefs, submitted: true, ...(selected && { selected }) }
  } catch (error) {
    if (!error.message.includes('REF_GONE') && !error.message.includes('TARGET_CHANGED')) throw error
    return { filledRefs, failedRef: args.submitRef, submitted: false, reason: error.message.includes('TARGET_CHANGED') ? 'TARGET_CHANGED' : 'REF_GONE ' + args.submitRef }
  }
}

async function typeFrameRef(ctx, args, options) {
  const target = await clickFrameRef(ctx, { ...args, button: 'left', clickCount: 1, chooser: false })
  const focus = async (selectText = false) => {
    await ctx.verifyFrames()
    if (ctx.verifyDoc) await ctx.verifyDoc()
    const state = await focusedFrameInput(ctx.id, args.ref, target.target.documentId, selectText)
    ctx.guard()
    if (!state) throw new Error('REF_GONE ' + args.ref)
    if (!state.focused) throw new Error('FRAME_REF_FOCUS')
    if (args.text && (state.sensitive || sensitiveValue(args.text))) ctx.secrets.add(args.text)
    return { ok: true }
  }
  await focus()
  const beforePress = () => focus()
  return await getOps().type({ ...args, selector: undefined }, { ...options, maskLabel: true, onSensitive: undefined,
    docBinding: ctx.docBinding || ctx.releaseBinding, beforePress, verifyPressTarget: beforePress, selectText: () => focus(true) })
}

async function runAction(ctx, args) {
  const { kind } = args
  const options = {
    deadline: ctx.deadline, check: ctx.baseGuard, pressCheck: ctx.guard,
    verifyFrames: ctx.verifyFrames, verifyFramesOnly: ctx.verifyFramesOnly,
    docBinding: ctx.docBinding, docGuardJs: buildDocGuardJs(args), expectedNavGen: ctx.expectedNavGen,
    releaseBinding: ctx.releaseBinding, releaseNavGen: ctx.releaseNavGen,
    beforePress: async () => {
      await ctx.verifyFrames()
      if (ctx.verifyDoc) await ctx.verifyDoc()
    },
    onSensitive: value => ctx.secrets.add(value),
  }
  if (closedKinds.has(kind) && isAxRef(args.ref)) return closedRefAction(ctx, args, options)
  if (kind === 'focusAxRef') throw new Error('REF_GONE ' + Number(args.ref))
  if (kind === 'clickRef') return clickRef(ctx, args)
  if (kind === 'clickFrameRef') return clickFrameRef(ctx, args)
  if (kind === 'typeFrameRef') return typeFrameRef(ctx, args, options)
  if (kind === 'frameField') {
    if (args.expectedDocId !== undefined) await ctx.read(`
      if (window.__dshSnap?.documentId !== ${JSON.stringify(args.expectedDocId)}) throw new Error('REF_GONE ' + ${JSON.stringify(args.ref)});
    `)
    const op = args.action === 'select' ? 'frameSelect' : 'frameSetField'
    const result = await getOps()[op](args, { check: ctx.guard, verifyDoc: ctx.verifyDoc })
    if (result.gone) throw new Error('REF_GONE ' + args.ref)
    return result
  }
  if (kind === 'fillFields') return fillFields(ctx, args)
  if (kind === 'scroll' && (args.ref != null || args.selector)) {
    const out = await ctx.read(`${buildDocGuardJs(args)}
      const el = ${elementJS(args)};
      if (!el) throw new Error('找不到滚动元素');
      return { res: (${frameAction})(0, 'scroll', ${JSON.stringify({ dx: args.deltaX, dy: args.deltaY })}, el) };`)
    if (out?.navigated) throw new Error('BATCH_NAVIGATED 页面在步骤之间已变化或刷新，已停止后续步骤')
    return out?.res
  }
  if (args.ref != null && kind === 'hover') {
    const pt = await refPoint(ctx, args)
    await ctx.verifyFrames()
    if (ctx.verifyDoc) await ctx.verifyDoc()
    return { ...await getOps().hover({ ...args, selector: undefined, x: pt.x, y: pt.y }, options), target: pt }
  }
  if (args.ref != null && kind === 'type') {
    const out = await ctx.read(`${buildDocGuardJs(args)}
      const el = ${elementJS(args)}; el.focus(); return { ok: el.getRootNode().activeElement === el };`)
    if (out?.navigated) throw new Error('BATCH_NAVIGATED 页面在步骤之间已变化或刷新，已停止后续步骤')
    if (!out?.ok) throw new Error('聚焦失败')
    args = { ...args, selector: undefined }
  }
  await ctx.verifyFrames()
  return getOps()[kind](args, options)
}

function expectedCondition(expect) {
  if (expect === undefined) return null
  if (!expect || typeof expect !== 'object') throw new Error('Invalid expect')
  const { kind, timeoutMs } = expect
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 1)) throw new Error('Invalid expect timeout')
  if (['dom', 'load', 'idle'].includes(kind)) return { phase: kind, timeoutMs }
  if (kind !== undefined && !['selector', 'text', 'url', 'gone'].includes(kind)) throw new Error('Invalid expect kind')
  const keys = ['selector', 'text', 'url'].filter(key => typeof expect[key] === 'string' && expect[key].length)
  if (keys.length !== 1 || (kind && kind !== 'gone' && kind !== keys[0])) throw new Error('Expected one selector, text or URL')
  return { [keys[0]]: expect[keys[0]], visible: expect.visible, gone: kind === 'gone' || expect.gone === true, timeoutMs }
}

const closedKinds = new Set(['clickRef', 'type', 'hover', 'focusAxRef'])
const kinds = new Set(['click', 'clickEl', 'clickText', 'clickRef', 'clickFrameRef', 'typeFrameRef', 'type', 'key', 'hover', 'focusAxRef', 'scroll', 'fillFields', 'frameField'])
export async function act(args) {
  if (!kinds.has(args.kind)) throw new Error('Invalid act kind')
  if (isAxRef(args.ref) && !closedKinds.has(args.kind) || Array.isArray(args.fields) && args.fields.some(field => isAxRef(field?.ref))) {
    throw new Error('CLOSED_SHADOW_UNSUPPORTED_ACTION')
  }
  const expect = expectedCondition(args.expect)
  if (args.kind === 'fillFields' && (!Array.isArray(args.fields) || !args.fields.length || args.fields.some(field =>
    !((Number.isSafeInteger(field?.ref) && field.ref > 0) ||
      (field?.ref == null && typeof field?.selector === 'string' && field.selector.length > 0) ||
      (field?.ref == null && !field?.selector && field?.activeElement === true && field.action !== 'select')) ||
    !['fill', 'check', 'select'].includes(field.action) ||
    (field.action === 'check' ? typeof field.checked !== 'boolean' : typeof field.value !== 'string')))) throw new Error('Invalid fields')
  const id = Number(args.tabId), deadline = Date.now() + (args.timeoutMs ?? 30000)
  const ctx = await control(id, deadline, args.controlEpoch, args.releaseAllEpoch)
  ctx.secrets = new Set()
  ctx.closedSecrets = new Set()
  const batchBound = args.expectedDocToken != null || args.expectedUrl != null || args.expectedUrlHash != null || Number.isInteger(args.expectedNavGen)
  const needBefore = args.receipt !== false || batchBound
  const startNavGen = batchBound ? (Number.isInteger(args.expectedNavGen) ? args.expectedNavGen : (S.mainNavGeneration.get(id) || 0)) : undefined
  if (batchBound) {
    if ((S.mainNavGeneration.get(id) || 0) !== startNavGen) {
      throw new Error('BATCH_NAVIGATED 页面在步骤之间已变化或刷新，已停止后续步骤')
    }
    ctx.setExpectedNavGen(startNavGen)
    ctx.expectedNavGen = startNavGen
    ctx.docBinding = {
      ...(args.expectedDocToken != null && { expectedDocToken: args.expectedDocToken }),
      ...(args.expectedUrl && { expectedUrl: args.expectedUrl }),
      ...(args.expectedUrlHash && { expectedUrlHash: args.expectedUrlHash }),
    }
  }
  const frameOnly = args.frameOnlyReceipt === true && ['clickFrameRef', 'typeFrameRef', 'frameField'].includes(args.kind)
  const before = needBefore && await receiptState(id, deadline, batchBound ? ctx.baseGuard : ctx.check, [], undefined, undefined, frameOnly)
  const validTok = (tok) => (typeof tok === 'number' && Number.isFinite(tok)) || (typeof tok === 'string' && tok.length > 0)
  const validBeforeTok = validTok(before?.docToken)
  if (batchBound) {
    if (!before || before.reason || !validBeforeTok ||
        (S.mainNavGeneration.get(id) || 0) !== startNavGen ||
        (args.expectedUrl && before.url !== args.expectedUrl) ||
        (args.expectedUrlHash && hashUrl(before.url) !== args.expectedUrlHash) ||
        (args.expectedDocToken != null && before.docToken !== args.expectedDocToken)) {
      throw new Error('BATCH_NAVIGATED 页面在步骤之间已变化或刷新，已停止后续步骤')
    }
    ctx.docBinding = {
      ...ctx.docBinding,
      expectedDocToken: before.docToken,
      ...(before.url && !ctx.docBinding.expectedUrl && !ctx.docBinding.expectedUrlHash ? { expectedUrlHash: hashUrl(before.url) } : {}),
    }
    ctx.verifyDoc = async () => {
      ctx.baseGuard()
      const cur = await evaluate(id, `({ url: location.href, urlHash: (${hashUrl})(location.href), docToken: (globalThis.performance?.timeOrigin ?? window.__dshDocToken) })`, false, Math.min(1000, timeLeft(deadline)), ctx.baseGuard).catch(() => null)
      if (!cur || !validTok(cur.docToken) ||
          (S.mainNavGeneration.get(id) || 0) !== startNavGen ||
          (args.expectedUrl && cur.url !== args.expectedUrl) ||
          (args.expectedUrlHash && cur.urlHash !== args.expectedUrlHash) ||
          cur.docToken !== before.docToken) {
        throw new Error('BATCH_NAVIGATED 页面在步骤之间已变化或刷新，已停止后续步骤')
      }
    }
  }
  ctx.releaseNavGen = ctx.expectedNavGen ?? (S.mainNavGeneration.get(id) || 0)
  ctx.releaseBinding = ctx.docBinding || (validBeforeTok
    ? { expectedDocToken: before.docToken, ...(before.url ? { expectedUrlHash: hashUrl(before.url) } : {}) }
    : undefined)
  const beforeOriginInit = before ? originOf(before.url) : ''
  const priorClosedRules = before ? retainRecentSecrets(id, beforeOriginInit, 1) : []
  const batchSecretRules = before && args.secretTokens?.length
    ? getActionSecrets(args.secretTokens, args.refOwner, id, beforeOriginInit, { retain: true })
    : []
  const batchSecretsMissing = Boolean(before && args.secretTokens?.length && batchSecretRules === null)
  try {
    const clicks = ['click', 'clickRef', 'clickFrameRef', 'clickEl', 'clickText', 'key'].includes(args.kind) || args.submit || args.submitRef != null
    const run = () => runAction(ctx, args)
    const result = clicks ? await trackOpened(id, run, !!args.chooser) : await run()
    ctx.check()
    if (expect && result.failedRef === undefined) {
      const after = await pageAccess(id)
      result.expectMet = false
      if (!after.reason && Date.now() < deadline) {
        try {
          const { matched } = await waitCondition({ ...expect, tabId: id,
            timeoutMs: Math.min(expect.timeoutMs ?? 15000, deadline - Date.now()) }, { check: ctx.check, phase: expect.phase })
          result.expectMet = matched
        } catch (error) {
          if (!error.message.includes('USER_DENIED_SENSITIVE') || (await pageAccess(id)).reason !== 'protected') throw error
        }
      }
    }
    const scrubTarget = (obj, redact) => {
      if (!obj || typeof obj !== 'object') return
      if (typeof obj.text === 'string') obj.text = redact(obj.text).slice(0, 60)
      if (obj.occluded && typeof obj.occluded.text === 'string') obj.occluded.text = redact(obj.occluded.text).slice(0, 80)
    }
    if (before) {
      const secrets = [...new Set([...ctx.secrets, ...(before.secrets || [])])]
      const beforeOrigin = originOf(before.url)
      const after = await receiptState(id, deadline, ctx.check, [], beforeOrigin, before.url, frameOnly)
      const closedSecrets = [...ctx.closedSecrets]
      const closedMatch = protectSecrets(closedSecrets)
      try {
        const allClosedRules = [...priorClosedRules, ...(batchSecretRules || []), ...closedMatch.rules]
        const unverifiedSecrets = batchSecretsMissing || allClosedRules.some(rule => rule.expired)
        const targetOrigin = !isOpaqueOrigin(after.selfOrigin) ? after.selfOrigin : beforeOrigin
        const targetRedact = unverifiedSecrets || hasUnverifiedClosedSecrets(id, targetOrigin)
          ? (text => text ? '••••' : '')
          : makeSecretRedactor([...allClosedRules, ...secrets], 1)
        scrubTarget(result.target, targetRedact)
        scrubTarget(result, targetRedact)
        result.receipt = receiptOf(id, before, after, result.openedTabs, secrets, false,
          { closedRules: allClosedRules, metadataOnly: frameOnly, unverifiedSecrets })
        const sameOriginAfter = !after.reason && !isOpaqueOrigin(after.selfOrigin) &&
          !isOpaqueOrigin(originOf(after.url)) && after.selfOrigin === before.selfOrigin &&
          originOf(after.url) === beforeOrigin
        if (sameOriginAfter) {
          const sameDoc = before.docToken === after.docToken &&
            before.navGeneration === after.navGeneration && before.url === after.url
          if (sameDoc && closedSecrets.length) {
            const variants = [...new Set(closedSecrets.flatMap(value => [value, value.replace(/\s+/g, ' ').trim()]).filter(Boolean))]
            if (!rememberSecrets(id, after.selfOrigin, variants, 1)) {
              markClosedSecretsUnverified(id, after.selfOrigin)
            }
          }
          if (!unverifiedSecrets && allClosedRules.length && args.observeFollowup !== false) {
            result.secretToken = holdActionSecrets(id, args.refOwner, after.selfOrigin, allClosedRules)
          }
        }
      } finally {
        closedMatch.erase()
        ctx.closedSecrets.clear()
      }
      if (batchBound && (S.mainNavGeneration.get(id) || 0) !== startNavGen) result.receipt.navigated = true
      if (result.openedTabs) result.openedTabs = result.receipt.openedTabs
    } else if (result?.target || result?.occluded) {
      const targetRedact = makeSecretRedactor([...priorClosedRules, ...(batchSecretRules || []), ...ctx.secrets], 1)
      scrubTarget(result.target, targetRedact)
      scrubTarget(result, targetRedact)
    }
    return result
  } finally {
    for (const rule of priorClosedRules) rule.erase()
    for (const rule of batchSecretRules || []) rule.erase()
  }
}

async function planDrag(args, resolve, scroll, project, token) {
  const byElement = end => end.ref != null || Boolean(end.selector) || Boolean(end.text)
  const norm = v => String(v || '').replace(/\s+/g, ' ').trim()
  const target = end => {
    if (end.ref != null) return resolve(Number(end.ref), args.expectedDocId)
    if (end.selector) return document.querySelector(end.selector)
    if (end.text) {
      const want = norm(end.text)
      if (!want) return null
      let best = null, area = Infinity, exact = false
      for (const el of document.body.querySelectorAll('*')) {
        const s = norm(el.innerText)
        if (!s || !s.includes(want)) continue
        const r = el.getBoundingClientRect(), size = r.width * r.height
        if (!size || (exact && s !== want) || ((s === want) === exact && size >= area)) continue
        best = el; area = size; exact = s === want
      }
      return best
    }
    if (![end.x, end.y].every(Number.isFinite)) throw new Error('Invalid drag coordinates')
    return document.elementFromPoint(end.x, end.y)
  }
  const src = target(args.from), dst = target(args.to)
  if (byElement(args.from) && !src) throw new Error('DRAG_MISSING_FROM')
  if (byElement(args.to) && !dst) throw new Error('DRAG_MISSING_TO')
  if (byElement(args.from) && byElement(args.to) && src === dst) throw new Error('DRAG_SAME_TARGET')
  const chain = el => {
    const frames = []
    for (let view = el.ownerDocument.defaultView; view && view !== window; view = view.parent) frames.push(view.frameElement)
    return frames
  }
  if (byElement(args.from)) {
    for (const frame of chain(src).reverse()) await scroll(frame)
    await scroll(src)
  }
  const position = (el, end) => {
    if (!byElement(end)) return { x: Math.round(end.x), y: Math.round(end.y) }
    if (!el.isConnected) throw new Error('拖拽目标已失效')
    if (end.ref != null && resolve(Number(end.ref), args.expectedDocId) !== el) throw new Error('REF_GONE ' + end.ref)
    const r = el.getBoundingClientRect()
    let x = r.left + r.width / 2, y = r.top + r.height / 2
    if (!r.width || !r.height) throw new Error('拖拽目标不可见')
    for (const f of chain(el)) {
      const point = project(f, x, y)
      x = point.x
      y = point.y
    }
    return { x: Math.round(x), y: Math.round(y) }
  }
  const from = position(src, args.from), to = position(dst, args.to)
  const inView = p => p.x >= 0 && p.y >= 0 && p.x < innerWidth && p.y < innerHeight
  if (!inView(from)) throw new Error('DRAG_START_OFFSCREEN')
  if (!inView(to)) throw new Error('DRAG_END_OFFSCREEN')
  if (from.x === to.x && from.y === to.y) throw new Error('DRAG_SAME_TARGET')
  const startEl = byElement(args.from) ? src : (src || document.elementFromPoint(from.x, from.y))
  const endEl = byElement(args.to) ? dst : document.elementFromPoint(to.x, to.y)
  const draggable = startEl?.closest?.('[draggable="true"]')
  const html5 = Boolean(args.html5 || draggable)
  if (html5) {
    if (!startEl) throw new Error('DRAG_MISSING_FROM')
    if (!endEl) throw new Error('DRAG_NO_TARGET')
    const source = draggable || startEl, transfer = new DataTransfer()
    const dispatch = type => {
      const el = type === 'dragstart' || type === 'dragend' ? source : endEl
      if (!el.isConnected) throw new Error('拖拽目标已失效')
      const pt = type === 'dragstart' ? from : to
      const box = el.getBoundingClientRect()
      const xy = el.ownerDocument.defaultView === window ? pt : { x: box.left + box.width / 2, y: box.top + box.height / 2 }
      return !el.dispatchEvent(new el.ownerDocument.defaultView.DragEvent(type, { bubbles: true, composed: true,
        cancelable: true, clientX: xy.x, clientY: xy.y, dataTransfer: transfer }))
    }
    const expiry = setTimeout(() => { if (window.__dshDrag?.token === token) delete window.__dshDrag }, args.timeoutMs)
    window.__dshDrag = { token, dispatch, clear() { clearTimeout(expiry); delete window.__dshDrag } }
  }
  return { from, to, html5 }
}

export async function dragGesture(args) {
  if (isAxRef(args.from?.ref) || isAxRef(args.to?.ref)) throw new Error('CLOSED_SHADOW_UNSUPPORTED_ACTION')
  const id = Number(args.tabId), deadline = Date.now() + (args.timeoutMs ?? 15000)
  const ctx = await control(id, deadline, args.controlEpoch)
  const before = args.receipt && await receiptState(id, deadline, ctx.check)
  const token = crypto.randomUUID()
  const endpoints = {
    from: { ...args.from, ...(args.fromSelector && { selector: args.fromSelector }) },
    to: { ...args.to, ...(args.toSelector && { selector: args.toSelector }) },
    html5: args.html5, expectedDocId: args.expectedDocId, timeoutMs: timeLeft(deadline),
  }
  const plan = await ctx.read(`${POINT_HELPER}
    return (${planDrag})(${JSON.stringify(endpoints)}, ${resolveRef}, __dsh_scroll_wait, ${framePoint}, ${JSON.stringify(token)});`)
  const { from, to } = plan
  const steps = Math.max(1, Math.min(60, Math.trunc(args.steps) || 10))
  const cursor = !args.noCursor && S.showCursor
  const fx = name => cursorFx(id, `(window.__dshCursor.${name}(), 1)`, deadline)
  const startReleaseAll = S.releaseAllEpoch
  const press = {}
  let p = from, htmlStarted = false, htmlEnded = false, primaryErr = null, releaseErr = null
  const mouse = async (type, pos, buttons, meta) => {
    await ctx.verifyFrames()
    return send(id, 'Input.dispatchMouseEvent', {
      type, x: pos.x, y: pos.y, button: buttons ? 'left' : 'none', buttons, ...(type === 'mousePressed' && { clickCount: 1 }),
    }, timeLeft(deadline), ctx.guard, meta)
  }
  try {
    if (cursor) {
      await ctx.verifyFrames()
      await moveForAction(id, from.x, from.y, { deadline, agentMs: 1500, check: ctx.baseGuard })
      await ctx.verifyFrames()
      await fx('down')
      await ctx.verifyFrames()
      await cursorMove(id, to.x, to.y, { deadline, straight: true, duration: steps * 16 })
    }
    if (plan.html5) {
      for (const type of ['dragstart', 'dragenter', 'dragover', 'drop', 'dragend']) {
        const cancelled = await ctx.read(`const drag = window.__dshDrag;
          if (drag?.token !== ${JSON.stringify(token)}) throw new Error('拖拽目标已失效');
          return drag.dispatch(${JSON.stringify(type)});`, true)
        if (type === 'dragstart') htmlStarted = true
        if (type === 'dragend') htmlEnded = true
        if (type === 'dragover') plan.accepted = cancelled
      }
    } else {
      await mouse('mouseMoved', from, 0)
      await mouse('mousePressed', from, 1, press)
      for (let i = 1; i <= steps; i++) {
        p = { x: Math.round(from.x + (to.x - from.x) * i / steps), y: Math.round(from.y + (to.y - from.y) * i / steps) }
        await mouse('mouseMoved', p, 1)
      }
    }
    await ctx.verifyFrames()
  } catch (err) {
    primaryErr = err
    throw err
  } finally {
    // Never use send() for cleanup. It would reattach a released debugger.
    const canRelease = () => press.attachSeq && S.attached.has(id) && press.attachSeq === S.attachSeq.get(id) &&
      !S.releasing.has(id) && !S.paused && S.releaseAllEpoch === startReleaseAll
    if (canRelease()) {
      try {
        await ctx.verifyFramesOnly()
        if (canRelease()) {
          await within(chrome.debugger.sendCommand({ tabId: id }, 'Input.dispatchMouseEvent',
            { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', buttons: 0, clickCount: 1 }),
            Math.max(1, deadline - Date.now()), '释放拖拽超时')
          S.postReleaseAt.set(id, Date.now())
        }
      } catch (err) {
        if (!primaryErr) releaseErr = err
      }
    }
    if (plan.html5 || cursor) {
      try {
        await ctx.verifyFrames()
        if (plan.html5) await ctx.read(`const drag = window.__dshDrag;
          if (drag?.token === ${JSON.stringify(token)}) {
            try { if (${htmlStarted && !htmlEnded}) drag.dispatch('dragend') } finally { drag.clear() }
          }`)
        if (cursor) {
          await fx('up')
        }
      } catch { /* user takeover also hides the cursor */ }
    }
  }
  if (releaseErr) throw releaseErr
  ctx.check()
  if (before) plan.receipt = receiptOf(id, before, await receiptState(id, deadline, ctx.check, [], originOf(before.url), before.url))
  return plan
}

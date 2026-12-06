import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { defineTool, present, textOutput } from '../core/tooldef.js'
import { recordAction, chooserKey, pruneEntries, chooserIds, CHOOSER_TTL, sessionCwd } from '../core/session.js'
import { hasCap, emulateFocus, withCursor } from '../core/ext.js'
import { probeState, finishAction, observeParam, performAct, inBatch, beginFrameObservation, releaseFrameObservations, observeFollowup, closedActionError } from '../core/receipt.js'
import { chooserNote, uploadable, uploadError } from '../core/upload.js'
import { isAxRef } from '../vendor/extension/sw/ref-space.js'
import { checkFrameFieldResult, isFrameRef } from '../features/frames.js'
import { expectedDocId, locate, focusShadow, selectInPage, setField, scrollElement, staleRefHint } from '../refs.js'

export function buildInput({ resolveTab, TAB, REF, companion = () => false }) {
  return defineTool({
    name: 'browser_input',
    description: t('tool.input.desc'),
    parameters: {
      action: {
        type: 'string', required: true, enum: ['type', 'fill', 'check', 'key', 'select', 'upload', 'focus', 'hover', 'scroll'],
        description: t('tool.input.action'),
      },
      observe: observeParam(),
      clear: { type: 'boolean', description: t('tool.input.clear') },
      submit: { type: 'boolean', description: t('tool.input.submit') },
      tab: { type: 'string', description: TAB },
      text: { type: 'string', description: t('tool.input.text') },
      ref: { type: 'integer', description: t('tool.input.ref', { ref: REF }) },
      selector: { type: 'string', description: t('tool.input.selector') },
      key: { type: 'string', description: t('tool.input.key') },
      value: { type: 'string', description: t('tool.input.value') },
      checked: { type: 'boolean', description: t('tool.input.checked') },
      files: { type: 'array', items: { type: 'string' }, description: t('tool.input.files') },
      dy: { type: 'integer', description: t('tool.input.dy') },
      dx: { type: 'integer', description: t('tool.input.dx') },
      x: { type: 'integer', description: t('tool.input.x') },
      y: { type: 'integer', description: t('tool.input.y') },
    },
    output: textOutput,
    presentCall: present('input', 'browser_input'),
    async execute(args, exec) {
      const tabId = await resolveTab(args.tab)
      recordAction(tabId)
      const { action, ref, observe } = args
      if (isAxRef(ref) && !['type', 'focus', 'hover'].includes(action)) throw closedActionError()
      if (action === 'type' && typeof args.text !== 'string') throw new Error(t('err.typeNeedsText'))
      if (action === 'key' && !args.key) throw new Error(t('err.keyNeedsKey'))
      if (action === 'hover' && ref == null && !args.selector && (args.x === undefined || args.y === undefined)) {
        throw new Error(t('err.hoverNeedsTarget'))
      }
      if (['type', 'hover', 'scroll'].includes(action) && ref != null && (!Number.isInteger(Number(ref)) || Number(ref) < 1)) {
        throw new Error(t('err.refNotInt', { ref }))
      }
      const targetLabel = ref != null ? `[${ref}]` : args.selector
      const typed = (r) => t('res.input.typed', { n: r.typed ?? args.text.length }) +
        (targetLabel ? t('res.input.typedAfterFocus', { target: targetLabel }) : '') + chooserNote(r, tabId, () => companion(exec))
      const hovered = (r) => t('res.input.hovered', { x: r.x, y: r.y }) +
        (r.target ? t('res.input.hoveredEl', { tag: r.target.tag, text: r.target.text }) : '')
      const scrolled = (r) => targetLabel ? t('res.input.scrolledEl', r)
        : t('res.input.scrolled', { dy: `${r.deltaY}px`, scrollY: r.scrollY, pageHeight: r.pageHeight })
      const pressed = (r) => t('res.input.pressedKey', { key: args.key }) + chooserNote(r, tabId, () => companion(exec))
      if (action === 'focus' && isAxRef(ref) && await hasCap('closedShadowV1')) {
        const r = await performAct(tabId, { kind: 'focusAxRef', ref, expectedDocId: expectedDocId(tabId) })
        return finishAction(tabId, t('res.input.focused', { target: targetLabel }), { result: r, observe })
      }
      if (action === 'type' && isFrameRef(ref) && await hasCap('frameReceiptV1')) {
        const documentId = expectedDocId(tabId)
        const { observations: frameObservations, ...control } = await beginFrameObservation(tabId, [ref], observe)
        try {
          const r = await performAct(tabId, { kind: 'typeFrameRef', ref, text: args.text, clear: args.clear, submit: args.submit,
            chooser: args.submit === true, expectedDocId: documentId, ...control,
            frameOnlyReceipt: frameObservations.length > 0 && (observe === undefined || observe === 'diff') })
          return await finishAction(tabId, typed(r), { result: r, observe, frameObservations })
        } finally {
          await releaseFrameObservations(tabId, frameObservations)
        }
      }
      if (isFrameRef(ref) && ['fill', 'check', 'select', 'focus'].includes(action) && await hasCap('frameReceiptV1')) {
        const value = action === 'fill' ? args.value ?? args.text : args.value
        if (action === 'fill' && value === undefined) throw new Error(t('err.typeNeedsText'))
        if (action === 'check' && typeof args.checked !== 'boolean') throw new Error(t('err.checkedNeeded'))
        if (action === 'select' && value === undefined) throw new Error(t('err.selectNeedsValue'))
        const documentId = expectedDocId(tabId)
        const { observations: frameObservations, ...control } = await beginFrameObservation(tabId, [ref], observe)
        try {
          const r = await performAct(tabId, { kind: 'frameField', action, ref, expectedDocId: documentId,
            value: value === undefined ? undefined : String(value), checked: args.checked, ...control,
            frameOnlyReceipt: frameObservations.length > 0 && (observe === undefined || observe === 'diff') })
          const field = checkFrameFieldResult(r.result)
          const text = action === 'select' ? t('res.input.selected', field) :
            t(action === 'focus' ? 'res.input.focused' : 'res.input.fieldDone', { target: targetLabel })
          return await finishAction(tabId, text, { result: r, observe, frameObservations })
        } finally {
          await releaseFrameObservations(tabId, frameObservations)
        }
      }
      if (['type', 'key', 'hover', 'scroll'].includes(action) && !isFrameRef(ref) && await hasCap('actV1')) {
        const hasTarget = action !== 'key'
        const r = await performAct(tabId, {
          kind: action, ref: hasTarget ? ref : undefined, selector: hasTarget ? args.selector : undefined,
          expectedDocId: hasTarget && ref != null ? expectedDocId(tabId) : undefined,
          text: action === 'type' ? args.text : undefined, clear: args.clear, submit: args.submit, key: args.key,
          closedObservation: action === 'type' && isAxRef(ref) && (observe === undefined || observe === 'diff') && !inBatch(),
          observeFollowup: observeFollowup(observe),
          chooser: action === 'key' || action === 'type' && args.submit === true,
          x: args.x, y: args.y, deltaX: action === 'scroll' ? Number(args.dx || 0) : undefined,
          deltaY: action === 'scroll' ? Number(args.dy ?? 600) : undefined,
        })
        const formats = { type: typed, key: pressed, hover: hovered, scroll: scrolled }
        return finishAction(tabId, formats[action](r), { result: r, observe })
      }
      if (['fill', 'check', 'select'].includes(action) && !isFrameRef(ref) && (ref != null || args.selector || action !== 'select') && await hasCap('actV1')) {
        if (ref != null && (!Number.isInteger(Number(ref)) || Number(ref) < 1)) throw new Error(t('err.refNotInt', { ref }))
        const value = action === 'fill' ? (args.value ?? args.text) : args.value
        if (action === 'fill' && value === undefined) throw new Error(t('err.typeNeedsText'))
        if (action === 'check' && typeof args.checked !== 'boolean') throw new Error(t('err.checkedNeeded'))
        if (action === 'select' && value === undefined) throw new Error(t('err.selectNeedsValue'))
        const field = {
          ...(ref != null ? { ref: Number(ref) } : args.selector ? { selector: args.selector } : { activeElement: true }),
          action,
          ...(action === 'check' ? { checked: args.checked } : { value: String(value) }),
        }
        const r = await performAct(tabId, {
          kind: 'fillFields', fields: [field], expectedDocId: ref != null ? expectedDocId(tabId) : undefined,
        })
        if (r.failedRef !== undefined) {
          if (r.status === 'gone') {
            const hint = inBatch() ? '' : await staleRefHint(call, tabId, Number(ref)).catch(() => '')
            throw new Error(t('err.refGone', { ref: Number(ref) }) + hint)
          }
          if (r.status === 'missing') throw new Error(t('err.noElement', { sel: args.selector || t('res.input.active') }))
          if (r.status === 'disabled') throw new Error(t('err.fieldDisabled'))
          if (action === 'select') {
            const why = r.status === 'noOption' ? t('err.selectNoOption') : t('err.selectNotSelect')
            const options = r.options ? t('err.selectOptions', { options: r.options.join(', ') }) : ''
            throw new Error(t('err.selectFailed', { why, options }))
          }
          if (r.status === 'wrong') throw new Error(t('err.fieldWrong'))
          throw new Error(t('err.fieldRejected'))
        }
        const text = action === 'select'
          ? t('res.input.selected', { label: r.selected?.label ?? '', value: r.selected?.value ?? String(value) })
          : t('res.input.fieldDone', { target: targetLabel || t('res.input.active') })
        return finishAction(tabId, text, { result: r, observe })
      }
      if (action !== 'scroll') await emulateFocus(tabId)
      const before = action === 'upload' && !args.files?.length ? undefined : await probeState(tabId)
      const { observations: frameObservations, ...control } = await beginFrameObservation(tabId, [ref], observe, before)
      const guardedCall = (op, params, ...rest) => call(op, { ...params, ...control }, ...rest)
      const done = (text, result) => finishAction(tabId, text, { before, result, observe, frameObservations })
      try {
        // 有编号就先把它换成选择器；shadow DOM / iframe 里的元素换不成，下面各自按坐标/页内处理
        const hasRef = args.ref !== undefined && args.ref !== null &&
          ['type', 'select', 'upload', 'focus', 'hover'].includes(args.action)
        const el = hasRef ? await locate(guardedCall, tabId, args.ref) : null
        const selector = el ? el.selector : args.selector
        const target = hasRef ? `[${args.ref}]` : args.selector
        const noShadow = (what) => {
          if (el && el.shadow) throw new Error(t('err.shadowUnsupported', { ref: args.ref, action: what }))
        }
        switch (args.action) {
          case 'type': {
            const epoch = Number.isInteger(before?.controlEpoch) ? { controlEpoch: before.controlEpoch } : {}
            let clicked
            if (el?.shadow) clicked = await call('click', { tabId, x: el.x, y: el.y, ...withCursor(), ...epoch })
            else if (args.clear && selector) clicked = await call('clickEl', { tabId, selector, ...withCursor(), ...epoch })
            if (args.clear) {
              await call('key', { tabId, key: process.platform === 'darwin' ? 'Meta+a' : 'Ctrl+a', ...epoch })
              await call('key', { tabId, key: 'Backspace', ...epoch })
            }
            const r = await call('type', {
              tabId, text: args.text, selector: !clicked ? selector || undefined : undefined, ...withCursor(),
              ...(args.clear || args.submit ? epoch : {}),
            })
            const submitted = args.submit ? await call('key', { tabId, key: 'Enter', chooser: true, ...epoch }) : null
            const result = { ...clicked, ...r, ...submitted }
            const text = el?.shadow ? t('res.input.typedAfterClick', { n: r.typed, target }) + chooserNote(result, tabId, () => companion(exec)) : typed(result)
            return await done(text, result)
          }
          case 'fill':
          case 'check': {
            const { ref, action, checked } = args
            const value = args.value ?? args.text
            if (action === 'fill' && value === undefined) throw new Error(t('err.typeNeedsText'))
            if (action === 'check' && typeof checked !== 'boolean') throw new Error(t('err.checkedNeeded'))
            await setField(call, tabId, { action, ref, selector: args.selector, value, checked })
            return await done(t('res.input.fieldDone', { target: ref != null ? `[${ref}]` : args.selector || t('res.input.active') }))
          }
          case 'key': {
            if (!args.key) throw new Error(t('err.keyNeedsKey'))
            const r = await call('key', { tabId, key: args.key, chooser: true })
            return await done(pressed(r), r)
          }
          case 'select': {
            if (!selector && !el) throw new Error(t('err.selectNeedsTarget'))
            if (args.value === undefined) throw new Error(t('err.selectNeedsValue'))
            const r = el?.shadow
              ? await selectInPage(call, tabId, args.ref, args.value)
              : await call('select', { tabId, selector, value: args.value })
            return await done(t('res.input.selected', { label: r.label, value: r.value }), r)
          }
          case 'upload': {
            if (!args.files?.length) throw new Error(t('err.uploadNeedsFiles'))
            noShadow('upload')
            const files = uploadable(args.files, sessionCwd(exec))
            if (!selector && !el) {
              // 没给目标：塞给本会话刚才点击时拦下的那个选文件框（带着点击回话里的 id 去，扩展核对）
              const key = chooserKey(tabId)
              pruneEntries(chooserIds, CHOOSER_TTL)
              const used = chooserIds.get(key)
              let r
              try { r = await call('upload', { tabId, files, chooserId: used?.value }) } catch (e) { throw uploadError(e, true, () => companion(exec)) }
              if (!r || !r.chooser) throw new Error(t('err.uploadNeedsTarget'))
              // 等回包时这个会话可能又点开了新框（存了新 id）：只删这次用掉的
              if (chooserIds.get(key) === used) chooserIds.delete(key)
              return await done(t('res.input.uploadedChooser', { n: r.files.length }), r)
            }
            let r
            try { r = await call('upload', { tabId, selector, files }) } catch (e) { throw uploadError(e, false, () => companion(exec)) }
            return await done(t('res.input.uploaded', { n: r.files.length, target }), r)
          }
          case 'focus': {
            if (!selector && !el) throw new Error(t('err.focusNeedsTarget'))
            if (el && el.shadow) await focusShadow(call, tabId, args.ref)
            else await call('focus', { tabId, selector })
            return await done(t('res.input.focused', { target }))
          }
          case 'hover': {
            const byPoint = el && el.shadow
            if (!selector && !byPoint && (args.x === undefined || args.y === undefined)) {
              throw new Error(t('err.hoverNeedsTarget'))
            }
            const r = await guardedCall('hover', {
              tabId,
              x: byPoint ? el.x : selector ? undefined : Number(args.x),
              y: byPoint ? el.y : selector ? undefined : Number(args.y),
              selector: byPoint ? undefined : selector || undefined,
              ...withCursor(),
            })
            return await done(hovered(r), r)
          }
          case 'scroll': {
            const r = targetLabel ? await scrollElement(guardedCall, tabId, args)
              : await call('scroll', { tabId, deltaY: Number(args.dy ?? 600), deltaX: Number(args.dx || 0) })
            return await done(scrolled(r), r)
          }
          default:
            throw new Error(t('err.unknownAction', { action: args.action }))
        }
      } finally {
        await releaseFrameObservations(tabId, frameObservations)
      }
    },
  })
}

import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { defineTool, present, textOutput } from '../core/tooldef.js'
import { recordAction } from '../core/session.js'
import { hasCap, emulateFocus, withCursor, hasBuiltinCursor } from '../core/ext.js'
import { probeState, finishAction, observeParam, expectParam, validateExpect, performAct, inBatch, beginFrameObservation, releaseFrameObservations, observeFollowup } from '../core/receipt.js'
import { chooserNote } from '../core/upload.js'
import { isFrameRef } from '../features/frames.js'
import { expectedDocId, locate, staleRefHint } from '../refs.js'

export function buildClick({ resolveTab, TAB, REF, companion = () => false }) {
  return defineTool({
    name: 'browser_click',
    description: t('tool.click.desc'),
    parameters: {
      observe: observeParam(),
      expect: expectParam(),
      tab: { type: 'string', description: TAB },
      ref: { type: 'integer', description: REF },
      selector: { type: 'string', description: t('tool.click.selector') },
      text: { type: 'string', description: t('tool.click.text') },
      x: { type: 'integer', description: t('tool.click.x') },
      y: { type: 'integer', description: t('tool.click.y') },
      count: { type: 'integer', description: t('tool.click.count') },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: t('tool.click.button') },
    },
    output: textOutput,
    presentCall: present('click', 'browser_click'),
    async execute(args, exec) {
      validateExpect(args.expect)
      const count = Number(args.count || 1)
      const { ref, selector, text, x, y, button, expect, observe } = args
      const kind = ref != null ? 'clickRef' : selector ? 'clickEl' : text ? 'clickText'
        : x !== undefined && y !== undefined ? 'click' : null
      if (!kind) throw new Error(t('err.clickNeeds'))
      if (ref != null && (!Number.isInteger(Number(ref)) || Number(ref) < 1)) throw new Error(t('err.refNotInt', { ref }))
      const tabId = await resolveTab(args.tab)
      recordAction(tabId)
      const { observations: frameObservations, ...control } = await beginFrameObservation(tabId, [ref], observe)
      const done = (text, result, before) => finishAction(tabId, text + chooserNote(result, tabId, () => companion(exec)),
        { before, result, expect, observe, frameObservations })
      try {
        const modernAct = await hasCap('actV1')
        if (modernAct) {
          const actKind = isFrameRef(ref) ? 'clickFrameRef' : kind
          const r = await performAct(tabId, {
            kind: actKind, ref: ref == null ? undefined : Number(ref), expectedDocId: ref == null ? undefined : expectedDocId(tabId),
            frameOnlyReceipt: frameObservations.length > 0 && (observe === undefined || observe === 'diff'),
            observeFollowup: observeFollowup(observe),
            ...control, selector, text, exact: kind === 'clickText' ? false : undefined, x, y, clickCount: count, button, chooser: true, expect,
          })
          if (kind === 'click') return await done(t('res.click.atCoords', { x: r.x, y: r.y }), r)
          const details = { ref, tag: r.target?.tag ?? '', text: r.target?.text ?? '', x: r.x, y: r.y, count }
          return await done(t(ref == null ? 'res.click.byTag' : count > 1 ? 'res.click.atRefCount' : 'res.click.atRef', details), r)
        }
        await emulateFocus(tabId)
        const options = { tabId, clickCount: count, button, ...withCursor(), chooser: true }
        const before = await probeState(tabId)
        if (args.ref != null) {
          const legacyPoint = !hasBuiltinCursor() && (count > 1 || (args.button && args.button !== 'left'))
          let el
          try { el = await locate(call, tabId, args.ref, { wantPoint: legacyPoint }) }
          catch (error) {
            if (inBatch() || error.code !== 'REF_GONE' && error.message !== t('err.refGone', { ref })) throw error
            const hint = await staleRefHint(call, tabId, Number(args.ref)).catch(() => '')
            if (hint) throw new Error(error.message + hint, { cause: error })
            throw error
          }
          const r = el.selector && !legacyPoint
            ? await call('clickEl', { ...options, selector: el.selector })
            : await call('click', { ...options, x: el.x, y: el.y })
          const target = r.target || el
          const details = { ref: args.ref, tag: target.tag, text: target.text, x: r.x, y: r.y, count }
          return await done(count > 1 ? t('res.click.atRefCount', details) : t('res.click.atRef', details), r, before)
        }
        if (args.selector || args.text) {
          const r = args.selector
            ? await call('clickEl', { ...options, selector: args.selector })
            : await call('clickText', { ...options, text: args.text, exact: false })
          return await done(t('res.click.byTag', { tag: r.target.tag, text: r.target.text, x: r.x, y: r.y }), r, before)
        }
        if (args.x !== undefined && args.y !== undefined) {
          const r = await call('click', { ...options, x: Number(args.x), y: Number(args.y) })
          return await done(t('res.click.atCoords', { x: r.x, y: r.y }), r, before)
        }
        throw new Error(t('err.clickNeeds'))
      } finally {
        await releaseFrameObservations(tabId, frameObservations)
      }
    },
  })
}

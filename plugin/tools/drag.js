import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { defineTool, present, textOutput } from '../core/tooldef.js'
import { hasCap, emulateFocus, withCursor, hasBuiltinCursor } from '../core/ext.js'
import { isFrameRef } from '../features/frames.js'
import { closedActionError, expectedDocId, locate, staleRefHint } from '../refs.js'
import { finishAction, observeParam, probeState, inBatch } from '../core/receipt.js'
import { describeDragEnd, drag } from '../drag.js'
import { isAxRef } from '../vendor/extension/sw/ref-space.js'

export function buildDrag({ resolveTab, TAB, REF }) {
  return defineTool({
    name: 'browser_drag',
    description: t('tool.drag.desc'),
    parameters: {
      observe: observeParam(),
      tab: { type: 'string', description: TAB },
      fromRef: { type: 'integer', description: t('tool.drag.fromRef', { ref: REF }) },
      fromSelector: { type: 'string', description: t('tool.drag.fromSelector') },
      fromText: { type: 'string', description: t('tool.drag.fromText') },
      fromX: { type: 'integer', description: t('tool.drag.fromX') },
      fromY: { type: 'integer', description: t('tool.drag.fromY') },
      toRef: { type: 'integer', description: t('tool.drag.toRef') },
      toSelector: { type: 'string', description: t('tool.drag.toSelector') },
      toText: { type: 'string', description: t('tool.drag.toText') },
      toX: { type: 'integer', description: t('tool.drag.toX') },
      toY: { type: 'integer', description: t('tool.drag.toY') },
      steps: { type: 'integer', description: t('tool.drag.steps') },
    },
    output: textOutput,
    presentCall: present('drag', 'browser_drag'),
    async execute(args) {
      if (isAxRef(args.fromRef) || isAxRef(args.toRef)) throw closedActionError()
      const tabId = await resolveTab(args.tab)
      const end = (p) => {
        const ref = args[`${p}Ref`]
        if (ref !== undefined && ref !== null) return { ref: Number(ref) }
        if (args[`${p}Selector`]) return { selector: args[`${p}Selector`] }
        if (args[`${p}Text`]) return { text: args[`${p}Text`] }
        const x = args[`${p}X`]
        const y = args[`${p}Y`]
        if (x !== undefined && x !== null && y !== undefined && y !== null) return { x: Number(x), y: Number(y) }
        throw new Error(t('err.dragNeedsEnd', {
          which: p === 'from' ? t('which.start') : t('which.end'),
          ref: `${p}Ref`, sel: `${p}Selector`, txt: `${p}Text`, xy: `${p}X+${p}Y`,
        }))
      }
      const from = end('from')
      const to = end('to')
      if (!isFrameRef(from.ref) && !isFrameRef(to.ref) && await hasCap('swDrag')) {
        let r
        try {
          r = await call('dragGesture', {
            tabId, from, to, steps: args.steps ?? 12, fromSelector: from.selector, toSelector: to.selector,
            expectedDocId: from.ref != null || to.ref != null ? expectedDocId(tabId) : undefined, receipt: true,
          })
        } catch (error) {
          const msg = String(error?.message || '')
          const match = /\bREF_GONE\s+(\d+)\b/.exec(msg)
          if (match) {
            const refNum = Number(match[1])
            const hint = inBatch() ? '' : await staleRefHint(call, tabId, refNum).catch(() => '')
            throw new Error(t('err.refGone', { ref: refNum }) + hint, { cause: error })
          }
          if (/\bDRAG_MISSING_FROM\b/.test(msg)) {
            throw new Error(t('err.dragNotFound', { end: t('which.start'), desc: describeDragEnd(from) }) + (from.ref != null ? t('err.dragRefStale') : ''), { cause: error })
          }
          if (/\bDRAG_MISSING_TO\b/.test(msg)) {
            throw new Error(t('err.dragNotFound', { end: t('which.end'), desc: describeDragEnd(to) }) + (to.ref != null ? t('err.dragRefStale') : ''), { cause: error })
          }
          if (/\bDRAG_SAME_TARGET\b/.test(msg)) {
            throw new Error(t('err.dragSame', { from: describeDragEnd(from), to: describeDragEnd(to) }), { cause: error })
          }
          if (/\bDRAG_START_OFFSCREEN\b/.test(msg)) {
            throw new Error(t('err.dragStartOffscreen', { from: describeDragEnd(from) }), { cause: error })
          }
          if (/\bDRAG_END_OFFSCREEN\b/.test(msg)) {
            throw new Error(t('err.dragOffscreen', { to: describeDragEnd(to) }), { cause: error })
          }
          if (/\bDRAG_NO_TARGET\b/.test(msg)) {
            throw new Error(t('err.dragNoTarget'), { cause: error })
          }
          throw error
        }
        const ends = { from: describeDragEnd(from), to: describeDragEnd(to) }
        const text = r.html5 || r.native
          ? t('res.drag.doneHtml5', { ...ends, verdict: t(r.accepted ? 'res.drag.accepted' : 'res.drag.notAccepted') })
          : t('res.drag.doneCoords', {
            ...ends, x1: r.from?.x ?? r.x1 ?? from.x ?? '—', y1: r.from?.y ?? r.y1 ?? from.y ?? '—',
            x2: r.to?.x ?? r.x2 ?? to.x ?? '—', y2: r.to?.y ?? r.y2 ?? to.y ?? '—',
          })
        return finishAction(tabId, text, { result: r, observe: args.observe })
      }
      await emulateFocus(tabId)
      const before = await probeState(tabId)
      for (const target of [from, to]) {
        if (target.ref != null && isFrameRef(target.ref)) {
          const located = await locate(call, tabId, target.ref)
          target.label = `[${target.ref}]`
          target.crossFrame = true
          target.frameId = located.frameId
          target.draggable = Boolean(located.draggable)
          delete target.ref
          target.x = located.x
          target.y = located.y
        }
      }
      if (from.crossFrame && to.crossFrame) {
        throw new Error(t('err.dragCrossFrameUnsupported'))
      }
      const cursorArgs = withCursor()
      const cursor = hasBuiltinCursor() || cursorArgs.script
        ? {
          move: async (x, y, o = {}) => (await call('cursor', {
            tabId, action: 'move', x: Math.round(x), y: Math.round(y), duration: o.duration, straight: o.straight, text: o.label,
            ...(Number.isInteger(o.controlEpoch) ? { controlEpoch: o.controlEpoch } : {}),
            ...cursorArgs,
          })).duration,
          down: (o = {}) => call('cursor', { tabId, action: 'down', ...(Number.isInteger(o.controlEpoch) ? { controlEpoch: o.controlEpoch } : {}), ...cursorArgs }),
          up: (o = {}) => call('cursor', { tabId, action: 'up', ...(Number.isInteger(o.controlEpoch) ? { controlEpoch: o.controlEpoch } : {}), ...cursorArgs }),
        }
        : undefined
      const text = await drag(call, tabId, from, to, { steps: args.steps, cursor })
      return finishAction(tabId, text, { before, observe: args.observe })
    },
  })
}

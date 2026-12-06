import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { defineTool, present, textOutput } from '../core/tooldef.js'
import { recordAction } from '../core/session.js'
import { hasCap, emulateFocus, withCursor } from '../core/ext.js'
import { probeState, finishAction, observeParam, expectParam, validateExpect, performAct, inBatch, beginFrameObservation, releaseFrameObservations, observeFollowup, closedActionError } from '../core/receipt.js'
import { chooserNote } from '../core/upload.js'
import { checkFrameFieldResult, isFrameRef } from '../features/frames.js'
import { isAxRef } from '../vendor/extension/sw/ref-space.js'
import { expectedDocId, locate, setField, setFields, staleRefHint } from '../refs.js'

export function buildFill({ resolveTab, TAB, companion = () => false }) {
  return defineTool({
    name: 'browser_fill',
    description: t('tool.fill.desc'),
    parameters: {
      observe: observeParam(),
      expect: expectParam(),
      tab: { type: 'string', description: TAB },
      fields: {
        type: 'array', required: true, minItems: 1, maxItems: 30,
        description: t('tool.fill.fields'),
        items: {
          type: 'object', required: ['ref'], additionalProperties: false,
          properties: {
            ref: { type: 'integer', minimum: 1 },
            value: { type: 'string' },
            action: { type: 'string', enum: ['fill', 'select', 'check'], default: 'fill' },
            checked: { type: 'boolean' },
          },
        },
      },
      submitRef: { type: 'integer', minimum: 1, description: t('tool.fill.submitRef') },
    },
    output: textOutput,
    presentCall: present('fill', 'browser_fill'),
    async execute({ tab, fields, submitRef, expect, observe }, exec) {
      validateExpect(expect)
      const validRef = (ref) => Number.isSafeInteger(ref) && ref > 0
      if (!Array.isArray(fields) || fields.length < 1 || fields.length > 30) throw new Error(t('err.fillCount'))
      const fieldAction = (f) => f?.action !== undefined ? f.action : (typeof f?.checked === 'boolean' && f?.value === undefined ? 'check' : 'fill')
      for (const field of fields) {
        const action = fieldAction(field)
        if (!validRef(field?.ref) || typeof action !== 'string' || !['fill', 'select', 'check'].includes(action) ||
            (action === 'check' ? typeof field.checked !== 'boolean' : typeof field.value !== 'string')) {
          throw new Error(t('err.fillField', { ref: field?.ref ?? '?' }))
        }
      }
      if (submitRef !== undefined && !validRef(submitRef)) throw new Error(t('err.refNotInt', { ref: submitRef }))
      if (fields.some(field => isAxRef(field.ref))) throw closedActionError()

      const tabId = await resolveTab(tab)
      recordAction(tabId)
      const normalized = fields.map((field) => ({
        ref: field.ref, action: fieldAction(field), value: field.value, checked: field.checked,
      }))
      let frameObservations = []
      const observedSlots = new Set()
      const markObserved = ref => { if (isFrameRef(ref)) observedSlots.add(Math.floor(ref / 10000)) }
      const done = (text, result, before, error) => finishAction(tabId, text, { before, result, observe, expect: error ? undefined : expect, error,
        frameObservations: frameObservations.filter(({ ref }) => observedSlots.has(Math.floor(ref / 10000))) })
      const filled = []
      const summary = () => t('res.fill.done', { refs: filled.join(', ') || '—' })
      if (await hasCap('actV1') && !isFrameRef(submitRef) && normalized.every(({ ref }) => !isFrameRef(ref))) {
        const r = await performAct(tabId, {
          kind: 'fillFields', fields: normalized, submitRef, expectedDocId: expectedDocId(tabId), chooser: submitRef !== undefined, expect,
        })
        const completed = r.filledRefs || r.filled || normalized.map(({ ref }) => ref)
        if (Array.isArray(completed)) filled.push(...completed.map((ref) => `[${ref}]`))
        const failedRef = r.failedRef ?? r.stoppedAt
        let error
        if (failedRef !== undefined) {
          const goneMatch = /\bREF_GONE\s+(\d+)\b/.exec(String(r.reason || ''))
          if (goneMatch) {
            const refNum = Number(goneMatch[1])
            const hint = inBatch() ? '' : await staleRefHint(call, tabId, refNum).catch(() => '')
            error = new Error(t('err.refGone', { ref: refNum }) + hint)
          } else if (/\bTARGET_CHANGED\b/.test(String(r.reason || ''))) {
            error = new Error(t('err.targetChanged'))
          } else {
            error = new Error(String(r.reason || r.error || t('err.fieldRejected')))
          }
        }
        const note = error
          ? (failedRef === submitRef && filled.length === normalized.length
            ? t('res.fill.submitFailed', { ref: submitRef, reason: error.message })
            : t('res.fill.stopped', { ref: failedRef, reason: error.message }))
          : submitRef !== undefined ? t('res.fill.submitted', { ref: submitRef }) : ''
        return done(summary() + (note ? '\n' + note : '') + chooserNote(r, tabId, () => companion(exec)), r, undefined, error)
      }

      const modernFrame = await hasCap('frameReceiptV1')
      if (!modernFrame) await emulateFocus(tabId)
      const before = modernFrame ? undefined : await probeState(tabId)
      const { observations, ...control } = await beginFrameObservation(tabId, [...normalized.map(({ ref }) => ref), submitRef], observe, before, true)
      frameObservations = observations
      try {
        const frameOnlyReceipt = observations.length > 0 && (observe === undefined || observe === 'diff')
        const epoch = Number.isInteger(before?.controlEpoch) ? { controlEpoch: before.controlEpoch } : {}
        const guardedCall = (op, args, ...rest) => call(op, { ...args, ...epoch, ...control }, ...rest)
        let lastResult
        for (let i = 0; i < normalized.length;) {
          const field = normalized[i]
          let failedRef = field.ref
          try {
            if (isFrameRef(field.ref)) {
              if (modernFrame) {
                lastResult = await performAct(tabId, { kind: 'frameField', ...field, ...control,
                  expectedDocId: expectedDocId(tabId), frameOnlyReceipt })
                checkFrameFieldResult(lastResult.result)
              } else await setField(guardedCall, tabId, field)
              markObserved(field.ref)
              filled.push(`[${field.ref}]`)
              i++
              continue
            }
            let end = i + 1
            while (end < normalized.length && !isFrameRef(normalized[end].ref)) end++
            const chunk = normalized.slice(i, end)
            const partial = await setFields(guardedCall, tabId, chunk)
            filled.push(...chunk.slice(0, partial.completed).map(({ ref }) => `[${ref}]`))
            if (partial.error) {
              failedRef = chunk[partial.completed].ref
              throw partial.error
            }
            i = end
          } catch (error) {
            if (error.code === 'NO_TAB') throw error
            return await done(summary() + '\n' + t('res.fill.stopped', { ref: failedRef, reason: error.message }), lastResult, before, error)
          }
        }
        if (submitRef === undefined) return await done(summary(), lastResult, before)
        try {
          let r
          if (modernFrame) {
            r = await performAct(tabId, { kind: isFrameRef(submitRef) ? 'clickFrameRef' : 'clickRef', ref: submitRef,
              expectedDocId: expectedDocId(tabId), chooser: true, expect, ...control, frameOnlyReceipt,
              observeFollowup: observeFollowup(observe) })
          } else {
            const el = await locate(guardedCall, tabId, submitRef)
            r = el.selector
              ? await guardedCall('clickEl', { tabId, selector: el.selector, ...withCursor(), chooser: true })
              : await guardedCall('click', { tabId, x: el.x, y: el.y, ...withCursor(), chooser: true })
          }
          markObserved(submitRef)
          return await done(summary() + '\n' + t('res.fill.submitted', { ref: submitRef }) + chooserNote(r, tabId, () => companion(exec)), r, before)
        } catch (error) {
          if (error.code === 'NO_TAB') throw error
          return await done(summary() + '\n' + t('res.fill.submitFailed', { ref: submitRef, reason: error.message }), lastResult, before, error)
        }
      } finally {
        await releaseFrameObservations(tabId, frameObservations)
      }
    },
  })
}

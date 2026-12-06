import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { defineTool, present, textOutput } from '../core/tooldef.js'
import { recordAction } from '../core/session.js'
import { hasCap, emulateFocus, withCursor } from '../core/ext.js'
import { probeState, finishAction, observeParam, expectParam, validateExpect, performAct, inBatch } from '../core/receipt.js'
import { chooserNote } from '../core/upload.js'
import { isFrameRef } from '../features/frames.js'
import { expectedDocId, locate, setField, setFields, staleRefHint } from '../refs.js'

export function buildFill({ resolveTab, TAB }) {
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
    async execute({ tab, fields, submitRef, expect, observe }) {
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

      const tabId = await resolveTab(tab)
      recordAction(tabId)
      const normalized = fields.map((field) => ({
        ref: field.ref, action: fieldAction(field), value: field.value, checked: field.checked,
      }))
      const done = (text, result, before, error) => finishAction(tabId, text, { before, result, observe, expect: error ? undefined : expect, error })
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
        return done(summary() + (note ? '\n' + note : '') + chooserNote(r, tabId), r, undefined, error)
      }

      await emulateFocus(tabId)
      const before = await probeState(tabId)
      const epoch = Number.isInteger(before?.controlEpoch) ? { controlEpoch: before.controlEpoch } : {}
      const guardedCall = (op, args, ...rest) => call(op, { ...args, ...epoch }, ...rest)
      for (let i = 0; i < normalized.length;) {
        const field = normalized[i]
        let failedRef = field.ref
        try {
          if (isFrameRef(field.ref)) {
            await setField(guardedCall, tabId, field)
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
          return done(summary() + '\n' + t('res.fill.stopped', { ref: failedRef, reason: error.message }), undefined, before, error)
        }
      }
      if (submitRef === undefined) return done(summary(), undefined, before)
      try {
        const el = await locate(guardedCall, tabId, submitRef)
        const r = el.selector
          ? await guardedCall('clickEl', { tabId, selector: el.selector, ...withCursor(), chooser: true })
          : await guardedCall('click', { tabId, x: el.x, y: el.y, ...withCursor(), chooser: true })
        return done(summary() + '\n' + t('res.fill.submitted', { ref: submitRef }) + chooserNote(r, tabId), r, before)
      } catch (error) {
        if (error.code === 'NO_TAB') throw error
        return done(summary() + '\n' + t('res.fill.submitFailed', { ref: submitRef, reason: error.message }), undefined, before, error)
      }
    },
  })
}

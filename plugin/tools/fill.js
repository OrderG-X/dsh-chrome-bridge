import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { defineTool, present, textOutput } from '../core/tooldef.js'
import { recordAction } from '../core/session.js'
import { cursorReady, emulateFocus, withCursor } from '../core/ext.js'
import { probeState, actionReceipt } from '../core/receipt.js'
import { chooserNote } from '../core/upload.js'
import { locate, setField } from '../refs.js'

export function buildFill({ resolveTab, TAB }) {
  return defineTool({
    name: 'browser_fill',
    description: t('tool.fill.desc'),
    parameters: {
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
    async execute({ tab, fields, submitRef }) {
      const validRef = (ref) => Number.isSafeInteger(ref) && ref > 0
      if (!Array.isArray(fields) || fields.length < 1 || fields.length > 30) throw new Error(t('err.fillCount'))
      const fieldAction = (f) => f?.action ?? (typeof f?.checked === 'boolean' && f?.value === undefined ? 'check' : 'fill')
      for (const field of fields) {
        const action = fieldAction(field)
        if (!validRef(field?.ref) || !['fill', 'select', 'check'].includes(action) ||
            (action === 'check' ? typeof field.checked !== 'boolean' : typeof field.value !== 'string')) {
          throw new Error(t('err.fillField', { ref: field?.ref ?? '?' }))
        }
      }
      if (submitRef !== undefined && !validRef(submitRef)) throw new Error(t('err.refNotInt', { ref: submitRef }))

      const tabId = await resolveTab(tab)
      recordAction(tabId)
      if (submitRef !== undefined) await cursorReady()
      await emulateFocus(tabId)
      const before = await probeState(tabId)
      const done = async (text, result) => ({ text: text + await actionReceipt(tabId, before, result) })
      const filled = []
      const summary = () => t('res.fill.done', { refs: filled.join(', ') || '—' })

      for (const field of fields) {
        const { ref, value, checked } = field
        const action = fieldAction(field)
        try {
          await setField(call, tabId, { ref, value, action, checked })
          filled.push(`[${ref}]`)
        } catch (error) {
          return done(summary() + '\n' + t('res.fill.stopped', { ref, reason: error.message }))
        }
      }
      if (submitRef === undefined) return done(summary())
      try {
        const el = await locate(call, tabId, submitRef)
        const r = el.selector
          ? await call('clickEl', { tabId, selector: el.selector, ...withCursor(), chooser: true })
          : await call('click', { tabId, x: el.x, y: el.y, ...withCursor(), chooser: true })
        return done(summary() + '\n' + t('res.fill.submitted', { ref: submitRef }) + chooserNote(r, tabId), r)
      } catch (error) {
        return done(summary() + '\n' + t('res.fill.submitFailed', { ref: submitRef, reason: error.message }))
      }
    },
  })
}

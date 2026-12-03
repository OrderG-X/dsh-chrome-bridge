import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { defineTool, present, textOutput } from '../core/tooldef.js'
import { recordAction } from '../core/session.js'
import { cursorReady, emulateFocus, withCursor, hasBuiltinCursor } from '../core/ext.js'
import { probeState, actionReceipt } from '../core/receipt.js'
import { chooserNote } from '../core/upload.js'
import { locate } from '../refs.js'

export function buildClick({ resolveTab, TAB, REF }) {
  return defineTool({
    name: 'browser_click',
    description: t('tool.click.desc'),
    parameters: {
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
    async execute(args) {
      const tabId = await resolveTab(args.tab)
      recordAction(tabId)
      await cursorReady()
      await emulateFocus(tabId)
      const count = Number(args.count || 1)
      const options = { tabId, clickCount: count, button: args.button, ...withCursor(), chooser: true }
      const before = await probeState(tabId)
      const done = async (text, r) => ({ text: text + chooserNote(r, tabId) + await actionReceipt(tabId, before, r) })
      if (args.ref != null) {
        const legacyPoint = !hasBuiltinCursor() && (count > 1 || (args.button && args.button !== 'left'))
        const el = await locate(call, tabId, args.ref, { wantPoint: legacyPoint })
        const r = el.selector && !legacyPoint
          ? await call('clickEl', { ...options, selector: el.selector })
          : await call('click', { ...options, x: el.x, y: el.y })
        const target = r.target || el
        const details = { ref: args.ref, tag: target.tag, text: target.text, x: r.x, y: r.y, count }
        return done(count > 1 ? t('res.click.atRefCount', details) : t('res.click.atRef', details), r)
      }
      if (args.selector || args.text) {
        const r = args.selector
          ? await call('clickEl', { ...options, selector: args.selector })
          : await call('clickText', { ...options, text: args.text, exact: false })
        return done(t('res.click.byTag', { tag: r.target.tag, text: r.target.text, x: r.x, y: r.y }), r)
      }
      if (args.x !== undefined && args.y !== undefined) {
        const r = await call('click', { ...options, x: Number(args.x), y: Number(args.y) })
        return done(t('res.click.atCoords', { x: r.x, y: r.y }), r)
      }
      throw new Error(t('err.clickNeeds'))
    },
  })
}

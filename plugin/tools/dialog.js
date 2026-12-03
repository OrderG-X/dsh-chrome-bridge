import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { defineTool, present, textOutput } from '../core/tooldef.js'

export function buildDialog({ resolveTab, TAB }) {
  return defineTool({
    name: 'browser_dialog',
    description: t('tool.dialog.desc'),
    parameters: {
      action: { type: 'string', required: true, enum: ['accept', 'dismiss'], description: t('tool.dialog.action') },
      tab: { type: 'string', description: TAB },
      text: { type: 'string', description: t('tool.dialog.text') },
    },
    output: textOutput,
    presentCall: present('dialog', 'browser_dialog'),
    async execute(args) {
      const tabId = await resolveTab(args.tab)
      const r = await call('dialog', { tabId, action: args.action, text: args.text || undefined })
      return { text: r.action === 'accept' ? t('res.dialog.accepted') : t('res.dialog.dismissed') }
    },
  })
}

import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { hasCap } from '../core/ext.js'
import { finishAction, lastReceipt, observeParam } from '../core/receipt.js'
import { defineTool, present, textOutput } from '../core/tooldef.js'

export function buildDialog({ resolveTab, TAB }) {
  return defineTool({
    name: 'browser_dialog',
    description: t('tool.dialog.desc'),
    parameters: {
      action: { type: 'string', required: true, enum: ['accept', 'dismiss'], description: t('tool.dialog.action') },
      observe: observeParam(),
      tab: { type: 'string', description: TAB },
      text: { type: 'string', description: t('tool.dialog.text') },
    },
    output: textOutput,
    presentCall: present('dialog', 'browser_dialog'),
    async execute(args) {
      const tabId = await resolveTab(args.tab)
      const modern = await hasCap('actV1')
      const known = lastReceipt(tabId)
      const before = modern
        ? known
        : known?.pendingDialog ? known : (await call('tabs', {}, 1500, true).catch(() => []))
          .find(({ id }) => id === tabId)
      const epochOpt = Number.isInteger(known?.controlEpoch) ? { controlEpoch: known.controlEpoch } : {}
      const r = await call('dialog', {
        tabId, action: args.action, text: args.text || undefined,
        ...(modern ? { receipt: true } : {}),
        ...epochOpt,
      })
      return finishAction(tabId, r.action === 'accept' ? t('res.dialog.accepted') : t('res.dialog.dismissed'), {
        before: !modern && !Number.isInteger(before?.controlEpoch) ? undefined : before,
        result: r, observe: args.observe,
      })
    },
  })
}

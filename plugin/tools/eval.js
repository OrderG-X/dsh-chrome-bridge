import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { defineTool, present, textOutput, clip } from '../core/tooldef.js'

export function buildEval({ resolveTab, TAB }) {
  return defineTool({
    name: 'browser_eval',
    description: t('tool.eval.desc'),
    parameters: {
      expression: { type: 'string', required: true, description: t('tool.eval.expression') },
      tab: { type: 'string', description: TAB },
    },
    output: textOutput,
    presentCall: present('eval', 'browser_eval'),
    async execute(args) {
      const tabId = await resolveTab(args.tab)
      const r = await call('eval', { tabId, expression: args.expression })
      const v = r.value
      return { text: typeof v === 'string' ? clip(v) : clip(JSON.stringify(v, null, 2) ?? 'undefined') }
    },
  })
}

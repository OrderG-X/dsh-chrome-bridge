import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { defineTool, present, textOutput } from '../core/tooldef.js'
import { recordAction } from '../core/session.js'
import { probeState, actionReceipt } from '../core/receipt.js'
import { historyNav } from '../nav.js'

export function buildNav({ resolveTab, TAB }) {
  return defineTool({
    name: 'browser_nav',
    description: t('tool.nav.desc'),
    parameters: {
      action: {
        type: 'string', enum: ['go', 'back', 'forward', 'reload'],
        description: t('tool.nav.action'),
      },
      url: { type: 'string', description: t('tool.nav.url') },
      tab: { type: 'string', description: TAB },
    },
    output: textOutput,
    presentCall: present('nav', 'browser_nav'),
    async execute(args) {
      const tabId = await resolveTab(args.tab)
      recordAction(tabId)
      const action = args.action || 'go'
      const before = await probeState(tabId)
      if (action === 'go') {
        if (!args.url) throw new Error(t('err.navNeedsUrl'))
        const r = await call('nav', { tabId, url: args.url, wait: true }, 60000)
        const late = r.loaded === false ? t('res.nav.late') : ''
        return {
          text: t('res.nav.go', {
            url: r.url,
            title: r.title ? t('res.nav.subtitle', { title: r.title }) : '',
            late,
          }) + await actionReceipt(tabId, before, r),
        }
      }
      const r = await historyNav(call, tabId, action)
      const verb = {
        back: t('res.nav.back'),
        forward: t('res.nav.forward'),
        reload: t('res.nav.reload'),
      }[action]
      if (!verb) throw new Error(t('err.unknownAction', { action }))
      const late = r.done ? '' : t('res.nav.late')
      return {
        text: t('res.nav.history', {
          verb,
          url: r.url,
          title: r.title ? t('res.nav.subtitle', { title: r.title }) : '',
          late,
        }) + await actionReceipt(tabId, before, r),
      }
    },
  })
}

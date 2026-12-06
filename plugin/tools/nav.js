import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { defineTool, present, textOutput } from '../core/tooldef.js'
import { recordAction } from '../core/session.js'
import { hasCap } from '../core/ext.js'
import { probeState, finishAction, navWaitParam, observeParam, expectParam, validateNavWait, validateExpect, originOf } from '../core/receipt.js'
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
      observe: observeParam(),
      expect: expectParam(),
      wait: navWaitParam(),
      tab: { type: 'string', description: TAB },
    },
    output: textOutput,
    presentCall: present('nav', 'browser_nav'),
    async execute(args) {
      const action = args.action || 'go'
      const { expect, observe } = args
      const wait = validateNavWait(args.wait)
      validateExpect(expect)
      if (!['go', 'back', 'forward', 'reload'].includes(action)) throw new Error(t('err.unknownAction', { action }))
      if (action === 'go' && !args.url) throw new Error(t('err.navNeedsUrl'))
      const tabId = await resolveTab(args.tab)
      recordAction(tabId)
      if (action === 'go') {
        const modern = await hasCap('navLifecycle')
        const r = await call('nav', { tabId, url: args.url, wait: modern ? wait : wait !== 'none',
          ...(modern ? { receipt: true } : {}) }, modern ? 95_000 : 60_000)
        const late = wait !== 'none' && r.loaded === false ? t('res.nav.late') : ''
        const url = r.receipt?.url || r.url || args.url
        const originChanged = r.receipt?.originChanged ?? (Boolean(originOf(args.url)) && originOf(args.url) !== originOf(url))
        const privateDestination = r.receipt?.protectedSite || r.protectedSite || originChanged
        const text = t('res.nav.go', {
          url: privateDestination ? originOf(url) || '—' : url,
          title: !privateDestination && r.title ? t('res.nav.subtitle', { title: r.title }) : '',
          late,
        })
        const result = r.receipt
          ? { ...r, receipt: { ...r.receipt, navigated: true } }
          : { ...r, navigated: true }
        return finishAction(tabId, text, { before: { url: args.url }, result, observe, expect, skipObservation: wait === 'none' || r.loaded === false })
      }
      const verb = {
        back: t('res.nav.back'),
        forward: t('res.nav.forward'),
        reload: t('res.nav.reload'),
      }[action]
      const atomicHistory = await hasCap('navLifecycle')
      if (wait === 'none') {
        const r = await historyNav(call, tabId, action, 20000, 'none', { atomic: atomicHistory, requireEpoch: !atomicHistory })
        const text = t('res.nav.history', { verb, url: '—', title: '', late: '' })
        return finishAction(tabId, text, {
          result: { ...r, receipt: { beforeUrl: '', url: '', title: '', navigated: false, unverified: true } },
          observe, expect, skipObservation: true,
        })
      }
      const before = await probeState(tabId)
      const r = await historyNav(call, tabId, action, 20000, wait, { controlEpoch: before?.controlEpoch, atomic: atomicHistory, requireEpoch: !atomicHistory })
      const late = !r.done ? t('res.nav.late') : ''
      const originChanged = before?.url && originOf(before.url) !== originOf(r.url)
      const text = t('res.nav.history', {
        verb,
        url: originChanged ? originOf(r.url) || '—' : r.url,
        title: !originChanged && r.title ? t('res.nav.subtitle', { title: r.title }) : '',
        late,
      })
      return finishAction(tabId, text, { before, result: { ...r, navigated: r.done }, observe, expect, skipObservation: !r.done })
    },
  })
}

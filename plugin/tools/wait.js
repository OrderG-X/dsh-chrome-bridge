import { t } from '../core/locale.js'
import { call, callInfo } from '../core/transport.js'
import { defineTool, present, textOutput, WAIT_MAX_MS } from '../core/tooldef.js'
import { lastActionAt } from '../core/session.js'
import { hasCap } from '../core/ext.js'
import { waitForExtension, waitForCondition } from '../nav.js'

export function buildWait({ resolveTab, TAB }) {
  return defineTool({
    name: 'browser_wait',
    description: t('tool.wait.desc'),
    parameters: {
      selector: { type: 'string', description: t('tool.wait.selector') },
      text: { type: 'string', description: t('tool.wait.text') },
      url: { type: 'string', description: t('tool.wait.url') },
      gone: { type: 'boolean', description: t('tool.wait.gone') },
      network: { type: 'string', enum: ['idle'], description: t('tool.wait.network') },
      responseUrl: { type: 'string', description: t('tool.wait.responseUrl') },
      newTab: { type: 'boolean', description: t('tool.wait.newTab') },
      tab: { type: 'string', description: TAB },
      timeoutMs: { type: 'integer', description: t('tool.wait.timeoutMs', { max: WAIT_MAX_MS }) },
    },
    output: textOutput,
    presentCall: present('wait', 'browser_wait'),
    async execute(args) {
      const tabId = await resolveTab(args.tab)
      const timeoutMs = Math.min(Number(args.timeoutMs || 15000), WAIT_MAX_MS)
      const has = (v) => v !== undefined && v !== null && v !== ''
      const extensionWait = args.network === 'idle' || has(args.responseUrl) || args.newTab === true
      const given = [args.selector, args.text, !args.newTab ? args.url : undefined, args.network, args.responseUrl].filter(has).length +
        Number(args.newTab === true)
      if (given !== 1 || (extensionWait && args.gone)) throw new Error(t('err.waitNeedsOne'))
      const batch = callInfo.getStore()?.batch
      const onReceipt = batch ? (rct) => { if (rct) batch.receipt = rct } : undefined
      const modern = await hasCap('inPageWait')
      if (extensionWait) {
        return { text: await waitForExtension(call, tabId, {
          ...args, timeoutMs, since: lastActionAt.get(tabId), receipt: Boolean(batch && modern), onReceipt,
        }) }
      }
      if (!modern && has(args.selector) && !args.gone) {
        // 客户端超时 = 确认上限 60 秒 + 执行时限 + 传输余量
        const r = await call('waitFor', { tabId, selector: args.selector, timeoutMs, visible: true }, timeoutMs + 65_000)
        return {
          text: t('res.wait.selector', {
            sel: args.selector,
            x: r.x,
            y: r.y,
            text: r.text,
            ms: `${r.waitedMs}ms`,
          }),
        }
      }
      const text = await waitForCondition(call, tabId, {
        selector: has(args.selector) ? args.selector : undefined,
        text: has(args.text) ? args.text : undefined,
        url: has(args.url) ? args.url : undefined,
        gone: !!args.gone,
        timeoutMs,
      }, modern, { receipt: Boolean(batch), onReceipt })
      return { text }
    },
  })
}

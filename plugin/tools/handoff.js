import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { defineTool, present, textOutput, short } from '../core/tooldef.js'
import { requireExtensionOp } from '../nav.js'

export function buildHandoff({ resolveTab, TAB }) {
  return defineTool({
    name: 'browser_handoff',
    description: t('tool.handoff.desc'),
    parameters: {
      reason: { type: 'string', required: true, description: t('tool.handoff.reason') },
      tab: { type: 'string', description: TAB },
      timeoutSec: { type: 'integer', minimum: 10, maximum: 600, default: 300, description: t('tool.handoff.timeout') },
      focus: { type: 'boolean', default: true, description: t('tool.handoff.focus') },
    },
    output: textOutput,
    presentCall: present('handoff', 'browser_handoff'),
    async execute(args) {
      if (typeof args.reason !== 'string' || !args.reason.trim()) throw new Error(t('err.handoffReason'))
      const timeoutSec = args.timeoutSec ?? 300
      if (!Number.isInteger(timeoutSec) || timeoutSec < 10 || timeoutSec > 600) throw new Error(t('err.handoffTimeout'))
      const timeoutMs = timeoutSec * 1000
      const tabId = await resolveTab(args.tab)
      let r
      try {
        r = await requireExtensionOp(call, 'handoff', {
          tabId, reason: args.reason, timeoutMs, focus: args.focus !== false,
        }, timeoutMs + 15_000, () => t('err.handoffUpgrade'))
      } catch (error) {
        // The host caps its own deadline at 600 seconds. At that limit it can
        // report the timeout before the extension finishes clearing the handoff.
        if (timeoutSec === 600 && error.code === 'EXTENSION_TIMEOUT') return { text: t('res.handoff.timeout') }
        throw error
      }
      if (!r.done) return { text: r.timedOut ? t('res.handoff.timeout') : t('res.handoff.interrupted') }
      const page = [short(r.title, 100), short(r.url, 250)].filter(Boolean).join(' ') || '—'
      return { text: t('res.handoff.done', { page }) }
    },
  })
}

import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { formatTabId, isMultiHost, resolveHost, scanHosts } from '../core/hosts.js'
import { defineTool, present, textOutput } from '../core/tooldef.js'
import { hasCap } from '../core/ext.js'
import { finishAction, navWaitParam, observeParam, validateNavWait, originOf } from '../core/receipt.js'
import { bindCallHost, forgetTab, getSessionHost, getSessionTab, rememberHost, rememberTab } from '../core/session.js'

function pickTargetHost(profile) {
  const target = profile
    ? resolveHost({ profile })
    : resolveHost({ sessionHost: getSessionHost() })
  if (target.id) {
    bindCallHost(target.id)
    if (profile) rememberHost(target.id)
  }
  return target
}

function formatTabCol(tabId, hostId, multi) {
  const ref = formatTabId(tabId, hostId, multi)
  return multi ? ref : ref.padStart(5)
}

export function buildTabs({ resolveTab, userTab }) {
  return defineTool({
    name: 'browser_tabs',
    description: t('tool.tabs.desc'),
    parameters: {
      action: {
        type: 'string', required: true, enum: ['list', 'find', 'open', 'close', 'activate', 'profiles'],
        description: t('tool.tabs.action'),
      },
      query: { type: 'string', description: t('tool.tabs.query') },
      url: { type: 'string', description: t('tool.tabs.url') },
      tab: { type: 'string', description: t('tool.tabs.tab') },
      wait: navWaitParam(),
      observe: observeParam(),
      profile: { type: 'string', description: t('tool.tabs.profile') },
    },
    output: textOutput,
    presentCall: present('tabs', 'browser_tabs'),
    async execute(args) {
      switch (args.action) {
        case 'profiles': {
          const { hosts } = scanHosts()
          if (!hosts.length) return { text: t('res.tabs.profilesEmpty') }
          const lines = hosts.map((p) => {
            const mark = p.default ? '*' : ' '
            const name = [p.browser || 'Chrome', p.label].filter(Boolean).join(' / ')
            const ver = p.extVersion ? ` v${p.extVersion}` : ''
            const tags = []
            if (p.default) tags.push(t('res.tabs.profileDefault'))
            if (p.focused) tags.push(t('res.tabs.profileFocused'))
            if (!p.extConnected) tags.push(t('res.tabs.profileDisconnected'))
            const tagStr = tags.length ? ` [${tags.join(', ')}]` : ''
            const dupStr = p.duplicate
              ? ` (${t('res.tabs.profileDuplicate', { dropped: p.duplicate.droppedVersion || p.duplicate.droppedId })})`
              : ''
            return `${mark} ${p.id}  ${name}${ver}${tagStr}${dupStr}`
          })
          return { text: `${lines.join('\n')}\n${t('res.tabs.profilesFootnote')}` }
        }
        case 'list': {
          const target = pickTargetHost(args.profile)
          const multi = isMultiHost()
          const tabs = await call('tabs', {}, 60000, false, target.id ? { host: target.id } : {})
          const mine = userTab(tabs)
          const lines = tabs.map((tb) =>
            `${tb === mine ? '*' : ' '} ${formatTabCol(tb.id, target.id, multi)} ${(tb.title || '').slice(0, 50)} — ${tb.url.slice(0, 80)}${tb.agentWindow ? t('res.tabs.agentWindow') : ''}`)
          const text = lines.join('\n') || t('res.tabs.empty')
          return { text: lines.length ? `${text}\n${t('res.tabs.footnote')}` : text }
        }
        case 'find': {
          const target = pickTargetHost(args.profile)
          const multi = isMultiHost()
          const q = String(args.query || '').toLowerCase()
          const tabs = (await call('tabs', {}, 60000, false, target.id ? { host: target.id } : {})).filter((tb) =>
            (tb.title || '').toLowerCase().includes(q) || (tb.url || '').toLowerCase().includes(q))
          return {
            text:
              tabs.map((tb) => `${formatTabCol(tb.id, target.id, multi)} ${tb.title} — ${tb.url}`).join('\n') ||
              t('res.tabs.noMatch'),
          }
        }
        case 'open': {
          if (!args.url) throw new Error(t('err.openNeedsUrl'))
          const target = pickTargetHost(args.profile)
          const wait = validateNavWait(args.wait)
          const modern = await hasCap('navLifecycle')
          const r = await call('open', { url: args.url, ...(modern ? { wait, receipt: true } : {}) },
            modern ? 95_000 : 65_000, false, target.id ? { host: target.id } : {})
          rememberTab(r.tabId, target.id)
          const where = r.window === 'agent' ? t('res.tabs.agentHint') : t('res.tabs.background')
          const displayId = formatTabId(r.tabId, target.id, isMultiHost())
          const url = r.receipt?.url || r.url || args.url
          const privateDestination = r.receipt?.protectedSite || r.protectedSite ||
            (r.receipt?.originChanged ?? originOf(url) !== originOf(args.url))
          const text = t('res.tabs.opened', { id: displayId, where, url: privateDestination ? originOf(url) || '—' : url })
          return finishAction(r.tabId, text, {
            before: { url: args.url }, result: r, observe: args.observe, opened: true,
            skipObservation: wait === 'none' || r.loaded === false,
          })
        }
        case 'close': {
          const tabSpec = args.profile && args.tab && !String(args.tab).includes(':')
            ? `${args.profile}:${args.tab}`
            : args.tab
          if (args.profile && !args.tab) {
            const target = resolveHost({ profile: args.profile })
            const cur = getSessionTab()
            if (cur && cur.host && target.id && cur.host !== target.id) {
              throw new Error(t('err.tabWrongProfile', { current: cur.host, target: target.id }))
            }
            pickTargetHost(args.profile)
          }
          const tabId = await resolveTab(tabSpec)
          const hostId = getSessionHost()
          await call('close', { tabId })
          forgetTab(tabId, hostId)
          return { text: t('res.tabs.closed', { id: formatTabId(tabId, hostId, isMultiHost()) }) }
        }
        case 'activate': {
          const tabSpec = args.profile && args.tab && !String(args.tab).includes(':')
            ? `${args.profile}:${args.tab}`
            : args.tab
          if (args.profile && !args.tab) {
            const target = resolveHost({ profile: args.profile })
            const cur = getSessionTab()
            if (cur && cur.host && target.id && cur.host !== target.id) {
              throw new Error(t('err.tabWrongProfile', { current: cur.host, target: target.id }))
            }
            pickTargetHost(args.profile)
          }
          const tabId = await resolveTab(tabSpec)
          const hostId = getSessionHost()
          await call('activate', { tabId })
          return { text: t('res.tabs.activated', { id: formatTabId(tabId, hostId, isMultiHost()) }) }
        }
        default:
          throw new Error(t('err.unknownAction', { action: args.action }))
      }
    },
  })
}

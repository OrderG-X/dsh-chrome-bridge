import { t } from '../core/locale.js'
import { call, callInfo, lastConnectedEndpoint } from '../core/transport.js'
import { formatTabId, isMultiHost, resolveHost, scanHosts } from '../core/hosts.js'
import { defineTool, present, textOutput } from '../core/tooldef.js'
import { hasCap } from '../core/ext.js'
import { finishAction, navWaitParam, observeParam, validateNavWait, originOf } from '../core/receipt.js'
import { bindCallHost, epochUnchanged, forgetTab, getSessionHost, getSessionTab, rememberTab, startEpochGuard, syncDiscoveryHost } from '../core/session.js'

function pickTargetHost(profile) {
  if (profile !== undefined && profile !== null && String(profile).trim() !== '') {
    const target = resolveHost({ profile })
    if (target.id) {
      bindCallHost(target.id, true)
      syncDiscoveryHost(target.id)
    }
    return { explicit: true, id: target.id || null }
  }
  return { explicit: false, id: null }
}

function resolvedCallHostId(target) {
  return (target && target.id) || callInfo.getStore()?.host || lastConnectedEndpoint()?.id || getSessionHost() || null
}

function formatTabCol(tabId, hostId, multi) {
  const ref = formatTabId(tabId, hostId, multi)
  return multi ? ref : ref.padStart(5)
}

export function buildTabs({ resolveTab, userTab }) {
  return defineTool({
    name: 'browser_tabs',
    timeoutMs: 150_000, // whole invocation, including discovery, navigation and observation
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
          const ep0 = startEpochGuard()
          const tabs = await call('tabs', {}, 60000, false, target.explicit && target.id ? { host: target.id } : {})
          const hostId = resolvedCallHostId(target)
          if (!target.explicit && hostId && epochUnchanged(ep0)) syncDiscoveryHost(hostId)
          const mine = userTab(tabs)
          const lines = tabs.map((tb) =>
            `${tb === mine ? '*' : ' '} ${formatTabCol(tb.id, hostId, multi)} ${(tb.title || '').slice(0, 50)} — ${tb.url.slice(0, 80)}${tb.agentWindow ? t('res.tabs.agentWindow') : ''}`)
          const text = lines.join('\n') || t('res.tabs.empty')
          return { text: lines.length ? `${text}\n${t('res.tabs.footnote')}` : text }
        }
        case 'find': {
          const target = pickTargetHost(args.profile)
          const multi = isMultiHost()
          const q = String(args.query || '').toLowerCase()
          const ep0 = startEpochGuard()
          const tabs = (await call('tabs', {}, 60000, false, target.explicit && target.id ? { host: target.id } : {})).filter((tb) =>
            (tb.title || '').toLowerCase().includes(q) || (tb.url || '').toLowerCase().includes(q))
          const hostId = resolvedCallHostId(target)
          if (!target.explicit && hostId && epochUnchanged(ep0)) syncDiscoveryHost(hostId)
          return {
            text:
              tabs.map((tb) => `${formatTabCol(tb.id, hostId, multi)} ${tb.title} — ${tb.url}`).join('\n') ||
              t('res.tabs.noMatch'),
          }
        }
        case 'open': {
          if (!args.url) throw new Error(t('err.openNeedsUrl'))
          const target = pickTargetHost(args.profile)
          const ep0 = startEpochGuard()
          const wait = validateNavWait(args.wait)
          const modern = await hasCap('navLifecycle')
          const r = await call('open', { url: args.url, ...(modern ? { wait, receipt: true } : {}) },
            modern ? 95_000 : 65_000, false, target.explicit && target.id ? { host: target.id } : {})
          const hostId = resolvedCallHostId(target)
          if (epochUnchanged(ep0)) {
            rememberTab(r.tabId, hostId, hostId ? null : (lastConnectedEndpoint()?.token || null))
          }
          const where = r.window === 'agent' ? t('res.tabs.agentHint') : t('res.tabs.background')
          const displayId = formatTabId(r.tabId, hostId, isMultiHost())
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
            if (cur && target.id && (cur.legacyOnly || !cur.host || cur.host !== target.id)) {
              throw new Error(t('err.tabWrongProfile', { current: cur.host || 'legacy', target: target.id }))
            }
            pickTargetHost(args.profile)
          }
          const tabId = await resolveTab(tabSpec)
          await call('close', { tabId })
          const hostId = resolvedCallHostId(null)
          forgetTab(tabId, hostId)
          return { text: t('res.tabs.closed', { id: formatTabId(tabId, hostId, isMultiHost()) }) }
        }
        case 'activate': {
          const ep0 = startEpochGuard()
          const tabSpec = args.profile && args.tab && !String(args.tab).includes(':')
            ? `${args.profile}:${args.tab}`
            : args.tab
          if (args.profile && !args.tab) {
            const target = resolveHost({ profile: args.profile })
            const cur = getSessionTab()
            if (cur && target.id && (cur.legacyOnly || !cur.host || cur.host !== target.id)) {
              throw new Error(t('err.tabWrongProfile', { current: cur.host || 'legacy', target: target.id }))
            }
            pickTargetHost(args.profile)
          }
          const tabId = await resolveTab(tabSpec)
          await call('activate', { tabId })
          const hostId = resolvedCallHostId(null)
          if (epochUnchanged(ep0)) rememberTab(tabId, hostId)
          return { text: t('res.tabs.activated', { id: formatTabId(tabId, hostId, isMultiHost()) }) }
        }
        default:
          throw new Error(t('err.unknownAction', { action: args.action }))
      }
    },
  })
}

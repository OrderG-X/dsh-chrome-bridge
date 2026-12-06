import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { defineTool, present, textOutput, clip, pageContent } from '../core/tooldef.js'
import { snapshot, frameTexts, readStructured } from '../refs.js'

export function buildRead({ resolveTab, TAB }) {
  return defineTool({
    name: 'browser_read',
    description: t('tool.read.desc'),
    parameters: {
      what: { type: 'string', required: true, enum: ['snapshot', 'text', 'html', 'markdown', 'table', 'attr', 'info'], description: t('tool.read.what') },
      tab: { type: 'string', description: TAB },
      selector: { type: 'string', description: t('tool.read.selector') },
      name: { type: 'string', description: t('tool.read.name') },
      limit: { type: 'integer', minimum: 1, description: t('tool.read.limit') },
      scope: { type: 'string', enum: ['all', 'viewport'], description: t('tool.read.scope') },
      source: { type: 'string', enum: ['dom', 'ax'], default: 'dom', description: t('tool.read.source') },
      mode: { type: 'string', enum: ['interactive', 'page'], default: 'interactive', description: t('tool.read.mode') },
      diff: { type: 'boolean', description: t('tool.read.diff') },
      query: { type: 'string', description: t('tool.read.query') },
      cursor: { type: 'integer', minimum: 0, description: t('tool.read.cursor') },
    },
    output: textOutput,
    presentCall: present('read', 'browser_read'),
    async execute(args) {
      const tabId = await resolveTab(args.tab)
      const limit = Math.max(1, Number(args.limit) || (args.what === 'snapshot' ? 300 : 6000))
      switch (args.what) {
        case 'snapshot': {
          const text = await snapshot(call, tabId, {
            selector: args.selector || undefined,
            scope: args.scope,
            mode: args.mode,
            source: args.source,
            diff: args.diff,
            query: args.query,
            cursor: Math.max(0, Number(args.cursor) || 0),
            limit,
          })
          return { text: pageContent(text) }
        }
        case 'text': {
          const r = await call('text', { tabId, selector: args.selector || undefined, limit })
          let text = r.text || ''
          // 整页读时把同源 iframe 里的字接在后面（innerText 不含框架内容）；跨站的给一行提示
          if (!args.selector) {
            for (const f of await frameTexts(call, tabId).catch(() => [])) {
              text += f.cross
                ? t('res.read.iframeCross', { src: f.src })
                : f.text ? `\n\n[iframe] ${f.src}\n${f.text}` : ''
            }
          }
          return { text: pageContent(clip(text.trim(), limit) || t('res.read.noText')) }
        }
        case 'html': {
          const r = await call('html', { tabId, selector: args.selector || 'body', limit })
          return { text: pageContent(clip(r.html, limit)) }
        }
        case 'markdown':
        case 'table': {
          const text = await readStructured(call, tabId, { what: args.what, selector: args.selector, limit })
          return { text: pageContent(clip(text, limit) || t('res.read.noText')) }
        }
        case 'attr': {
          if (!args.selector || !args.name) throw new Error(t('err.attrNeeds'))
          const r = await call('attr', { tabId, selector: args.selector, name: args.name })
          return { text: r.value === null ? t('res.read.noAttr') : String(r.value) }
        }
        case 'info': {
          const r = await call('info', { tabId })
          const v = r.viewport
            ? t('res.read.viewport', {
                w: r.viewport.w,
                h: r.viewport.h,
                scrollYpx: `${r.viewport.scrollY}px`,
              })
            : ''
          const d = r.pendingDialog
            ? t('res.read.dialog', {
                type: r.pendingDialog.type,
                message: r.pendingDialog.message,
              })
            : ''
          return { text: `${r.title}\n${r.url}${v}${d}` }
        }
        default:
          throw new Error(t('err.unknownWhat', { what: args.what }))
      }
    },
  })
}

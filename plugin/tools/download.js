import { downloadHint } from '../core/companion.js'
import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { defineTool, present, textOutput } from '../core/tooldef.js'
import { sessionCwd } from '../core/session.js'
import { download, downloadsDir, humanSize } from '../download.js'

export function buildDownload({ resolveTab, TAB, REF, companion = () => false }) {
  return defineTool({
    name: 'browser_download',
    description: t('tool.download.desc'),
    parameters: {
      ref: { type: 'integer', description: REF },
      selector: { type: 'string', description: t('tool.download.selector') },
      url: { type: 'string', description: t('tool.download.url') },
      tab: { type: 'string', description: TAB },
      filename: { type: 'string', description: t('tool.download.filename') },
      click: { type: 'boolean', description: t('tool.download.click') },
      to: { type: 'string', enum: ['downloads', 'workdir'], description: t('tool.download.to') },
    },
    output: textOutput,
    presentCall: present('download', 'browser_download'),
    async execute(args, exec) {
      const tabId = await resolveTab(args.tab)
      let dir = downloadsDir()
      if (args.to === 'workdir') {
        dir = sessionCwd(exec)
        if (!dir) throw new Error(t('err.noWorkdir'))
      }
      const r = await download(call, tabId, {
        url: args.url || undefined,
        ref: args.ref ?? undefined,
        selector: args.selector || undefined,
        filename: args.filename || undefined,
        click: args.click,
        dir,
      })
      const type = (r.type || '').split(';')[0].trim()
      const warn = (/^text\/html/i.test(type) ? t('res.dl.warnHtml') : '') +
        (r.cookieDegraded ? t('res.dl.cookieDegraded') : '')
      return {
        text: t('res.dl.done', {
          file: r.file,
          size: humanSize(r.size),
          type: type ? t('res.dl.typePart', { type }) : '',
          warn,
        }) + downloadHint(companion(exec)),
      }
    },
  })
}

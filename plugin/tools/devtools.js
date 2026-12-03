import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { defineTool, present, textOutput, WAIT_MAX_MS } from '../core/tooldef.js'
import { consoleLog, networkLog, responseBody, clearLogs, mockHarAction } from '../devtools.js'

export function buildDevtools({ resolveTab, TAB }) {
  return defineTool({
    name: 'browser_devtools',
    description: t('tool.devtools.desc'),
    parameters: {
      action: {
        type: 'string', required: true, enum: ['console', 'network', 'response', 'clear', 'mock', 'unmock', 'mocks', 'har_start', 'har_export'],
        description: t('tool.devtools.action'),
      },
      tab: { type: 'string', description: TAB },
      level: {
        type: 'string', enum: ['all', 'warning', 'error'],
        description: t('tool.devtools.level'),
      },
      filter: { type: 'string', description: t('tool.devtools.filter') },
      reload: {
        type: 'boolean',
        description: t('tool.devtools.reload'),
      },
      waitMs: { type: 'integer', minimum: 0, maximum: WAIT_MAX_MS, description: t('tool.devtools.waitMs') },
      request: { type: 'string', description: t('tool.devtools.request') },
      limit: { type: 'integer', description: t('tool.devtools.limit') },
      urlPattern: { type: 'string', description: t('tool.devtools.urlPattern') },
      method: { type: 'string', description: t('tool.devtools.method') },
      status: { type: 'integer', minimum: 200, maximum: 599, description: t('tool.devtools.status') },
      body: { type: 'string', description: t('tool.devtools.body') },
      contentType: { type: 'string', description: t('tool.devtools.contentType') },
      headers: { type: 'object', additionalProperties: { type: 'string' }, description: t('tool.devtools.headers') },
      delayMs: { type: 'integer', minimum: 0, maximum: 30_000, description: t('tool.devtools.delayMs') },
      abort: { type: 'boolean', description: t('tool.devtools.abort') },
      mockId: { type: 'string', description: t('tool.devtools.mockId') },
      to: { type: 'string', enum: ['downloads', 'workdir'], description: t('tool.download.to') },
      filename: { type: 'string', description: t('tool.devtools.filename') },
      includeBodies: { type: 'boolean', description: t('tool.devtools.includeBodies') },
      clear: { type: 'boolean', description: t('tool.devtools.harClear') },
    },
    output: textOutput,
    presentCall: present('devtools', 'browser_devtools'),
    async execute(args, exec) {
      const tabId = await resolveTab(args.tab)
      const limit = args.limit ? Number(args.limit) : undefined
      switch (args.action) {
        case 'console':
          return { text: await consoleLog(call, tabId, { level: args.level || 'all', filter: args.filter, limit }) }
        case 'network':
          return { text: await networkLog(call, tabId, { filter: args.filter, reload: !!args.reload, waitMs: args.waitMs, limit }) }
        case 'response':
          return { text: await responseBody(call, tabId, args.request, limit) }
        case 'clear':
          return { text: await clearLogs(call, tabId) }
        default:
          return { text: await mockHarAction(call, tabId, args, exec) }
      }
    },
  })
}

import { mkdir, open, unlink } from 'node:fs/promises'
import { t } from '../core/locale.js'
import { downloadsDir, humanSize, safeName, uniquePath } from '../download.js'
import { requireExtensionOp } from '../nav.js'

async function netOp(call, op, args, timeoutMs) {
  try {
    return await requireExtensionOp(call, op, args, timeoutMs, () => t('err.devtools.extension200'))
  } catch (error) {
    const messages = Object.assign(Object.create(null), {
      MOCK_INVALID: () => t('err.devtools.mockInvalid'),
      MOCK_LIMIT: () => t('err.devtools.mockLimit'),
      HAR_INACTIVE: () => t('err.devtools.harInactive'),
    })
    if (messages[error.message]) throw new Error(messages[error.message](), { cause: error })
    throw error
  }
}

export async function writeHar(dir, filename, har) {
  const base = safeName(String(filename || '').replace(/\.har$/i, '')) || 'network'
  await mkdir(dir, { recursive: true })
  const data = Buffer.from(JSON.stringify(har, null, 2) + '\n')
  for (let i = 0; i < 1000; i++) {
    const file = uniquePath(dir, base + '.har')
    let handle
    try {
      handle = await open(file, 'wx', 0o600)
    } catch (error) {
      if (error.code === 'EEXIST') continue
      throw error
    }
    try {
      if (process.platform !== 'win32') await handle.chmod(0o600)
      await handle.writeFile(data)
      await handle.close()
      return { file, bytes: data.length, count: har.log.entries.length }
    } catch (error) {
      await handle.close().catch(() => {})
      await unlink(file).catch(() => {})
      throw error
    }
  }
  throw new Error(t('err.dlTooManyNames', { dir, name: base + '.har' }))
}

export async function mockHarAction(call, tabId, args, exec) {
  switch (args.action) {
    case 'mock': {
      const { urlPattern, method, status, headers, body, contentType, delayMs, abort } = args
      if (typeof urlPattern !== 'string' || !urlPattern.trim()) throw new Error(t('err.devtools.mockPattern'))
      const result = await netOp(call, 'mockSet', { tabId, urlPattern, method, status, headers, body, contentType, delayMs, abort })
      return t('res.devtools.mockSet', result)
    }
    case 'unmock': {
      const result = await netOp(call, 'mockClear', { tabId, id: args.mockId })
      return t('res.devtools.mockClear', result)
    }
    case 'mocks': {
      const { rules } = await netOp(call, 'mockList', { tabId })
      if (!rules.length) return t('res.devtools.mocksEmpty')
      return [t('res.devtools.mocksCount', { n: rules.length }), ...rules.map(rule =>
        t('res.devtools.mockRule', { ...rule, method: rule.method || '*', seconds: Math.ceil(rule.expiresInMs / 1000) }))].join('\n')
    }
    case 'har_start':
      await netOp(call, 'harStart', { tabId })
      return t('res.devtools.harStart')
    case 'har_export': {
      let dir
      if (args.to === 'workdir') {
        const { sessionCwd } = await import('../core/session.js')
        dir = sessionCwd(exec)
      } else {
        dir = downloadsDir()
      }
      if (!dir) throw new Error(t('err.noWorkdir'))
      const har = await netOp(call, 'harExport', { tabId, includeBodies: !!args.includeBodies, clear: !!args.clear }, 75_000)
      if (har?.log?.version !== '1.2' || !Array.isArray(har.log.entries)) throw new Error(t('err.devtools.harInvalid'))
      const { count, bytes, file } = await writeHar(dir, args.filename, har)
      return t('res.devtools.harSaved', { count, size: humanSize(bytes), file })
    }
    default:
      throw new Error(t('err.unknownAction', { action: args.action }))
  }
}

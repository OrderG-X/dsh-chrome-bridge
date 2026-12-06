import { tt } from '../i18n/index.js'
import { isAxRef } from '../vendor/extension/sw/ref-space.js'

// Only the explicit legacy dispatcher error means that the extension lacks this op.
async function frameOp(call, operation, tabId, args = {}) {
  try {
    return await call(operation, { ...args, tabId })
  } catch (error) {
    if (new RegExp('(?:未知操作|unknown (?:operation|op))\\s*[:：]\\s*' + operation + '\\b', 'i').test(error.message)) return null
    throw error
  }
}

// Multiples of 10000 are reserved for overflow of the main document's ref space.
export const isFrameRef = n => !isAxRef(n) && Number(n) >= 10000 && Number(n) % 10000 !== 0

export async function frameField(call, tabId, operation, args) {
  const ref = Number(args.ref)
  const reply = await frameOp(call, operation, tabId, { ...args, ref })
  if (!reply || reply.gone) throw new Error(tt('err.refGone', { ref }))
  return checkFrameFieldResult(reply.result)
}

export function checkFrameFieldResult(result) {
  if (typeof result === 'object' || result === 'ok') return result
  const errors = { disabled: 'err.fieldDisabled', wrong: 'err.fieldWrong', noOption: 'err.selectNoOption' }
  throw new Error(tt(errors[result] || 'err.fieldRejected'))
}

export async function mergeFrameSnapshot(call, tabId, v, scope, query, mode = 'interactive') {
  const paths = v.rows.filter(row => row.crossPath).map(row => row.crossPath)
  if (paths.length) {
    const extra = await frameOp(call, 'frameSnapshot', tabId, {
      paths, scope, query: query.trim().toLowerCase(),
      ...(mode && mode !== 'interactive' ? { mode } : {}),
    })
    const byPath = new Map()
    for (const group of extra?.groups || []) {
      const key = group.path.join('.')
      if (!byPath.has(key)) byPath.set(key, [])
      byPath.get(key).push(...group.rows)
      v.count += group.count
      v.outside += group.outside
      v.capped ||= group.capped
    }
    v.rows = v.rows.flatMap(row => byPath.get(row.crossPath?.join('.')) || (row.line ? [row] : []))
  }
}

export async function mergeFrameTexts(call, tabId, rows) {
  const paths = rows.filter(row => row.cross).map(row => row.path)
  if (!paths.length) return rows
  const extra = await frameOp(call, 'frameTexts', tabId, { paths })
  return rows.flatMap(({ path, ...row }) => {
    if (!row.cross) return [row]
    const matches = extra?.groups?.filter(f => f.path.join('.') === path.join('.'))
    return matches?.length ? matches.map(({ src, text }) => ({ src, text })) : [row]
  }).slice(0, 30)
}

export async function locateFrame(call, tabId, ref) {
  const point = await frameOp(call, 'frameLocate', tabId, { ref })
  if (!point || point.gone) throw new Error(tt('err.refGone', { ref }))
  return point
}

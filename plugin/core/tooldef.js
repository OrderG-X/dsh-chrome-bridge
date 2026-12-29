import crypto from 'node:crypto'
import { callInfo, BASE_CLIENT, trace, operationSignal } from './transport.js'
import { sessionOf, sessionTitle } from './session.js'
import { t } from './locale.js'

/**
 * 这里刻意不 import 任何外部包——不碰 `@deepseek-ai/dsh-tools`。
 *
 * 原因：profile 上下文里那个包解析不到（裸 node 实测 ERR_MODULE_NOT_FOUND），
 * 一旦解析失败，整个插件模块加载失败、行直接挂掉，而且错误只留在 app 进程里，
 * 外面完全看不到。所以工具对象在这里按 dsh-tools 的产出形状手搓：
 *   parameters —— 属性表编译成 JSON Schema（等价 parameterSchemaSpecToJsonSchema）
 *   output     —— { schema, render }，schema 直接写成 JSON Schema
 */

/** 属性表 → JSON Schema：{ [name]: { type, required?, description?, ... } } */
export function specToJsonSchema(spec) {
  const properties = {}
  const required = []
  for (const [key, node] of Object.entries(spec)) {
    const { required: isRequired, ...rest } = node
    properties[key] = rest
    if (isRequired) required.push(key)
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}) }
}

let execProbed = false
function probeExec(exec) {
  if (execProbed || !exec) return
  execProbed = true
  try {
    const a = exec.agent
    trace(`exec 键: ${Object.keys(exec).join(',')}｜agent 键: ${a ? Object.keys(a).join(',') : '-'}`)
  } catch {}
}

export const short = (v, n = 40) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim()
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}

/** 一眼看得懂的一句话：「[3]」「「加载完成」」「back」「https://…」 */
export function hintOf(name, a = {}) {
  const el = (p = '') => {
    const ref = a[p ? `${p}Ref` : 'ref']
    if (ref !== undefined && ref !== null) return `[${ref}]`
    const sel = a[p ? `${p}Selector` : 'selector']
    if (sel) return short(sel, 30)
    const text = a[p ? `${p}Text` : 'text']
    if (text) return t('res.hint.quoted', { text: short(text, 20) })
    const x = a[p ? `${p}X` : 'x']
    const y = a[p ? `${p}Y` : 'y']
    return x !== undefined && y !== undefined ? `(${x}, ${y})` : ''
  }
  switch (name) {
    case 'browser_tabs': return [a.action, a.profile ? `@${short(a.profile, 20)}` : '', short(a.url || a.query || '', 40)].filter(Boolean).join(' ')
    case 'browser_read': return [a.what, a.selector ? short(a.selector, 30) : ''].filter(Boolean).join(' ')
    case 'browser_click': return el()
    case 'browser_input':
      // 只记字数：这句会显示在扩展弹窗的「最近动作」里，打的可能是密码
      return ['type', 'fill'].includes(a.action)
        ? t('res.hint.typing', { n: String(a.text ?? a.value ?? '').length }) + (a.ref != null || a.selector ? ` → ${el()}` : '')
        : a.action === 'key' ? t('res.hint.key', { key: a.key || '' })
          : `${a.action} ${el()}`.trim()
    case 'browser_batch': return t('res.hint.steps', { n: a.steps?.length || 0 })
    case 'browser_fill': return t('res.hint.fields', { n: a.fields?.length || 0 })
    case 'browser_nav': return (a.action && a.action !== 'go') ? a.action : short(a.url, 50)
    case 'browser_screenshot': return [a.mode === 'element' ? t('res.hint.element', { el: el() }) : a.mode || '', a.marks ? 'marks' : ''].filter(Boolean).join(' ')
    case 'browser_eval': return short(a.expression, 40)
    case 'browser_handoff': return short(a.reason, 50)
    case 'browser_wait':
      if (a.newTab) return t('res.hint.newTab', { url: short(a.url, 30) }).trim()
      if (a.responseUrl) return t('res.hint.response', { url: short(a.responseUrl, 30) })
      if (a.network === 'idle') return t('res.wait.networkIdleHint')
      return (
        (a.gone ? t('res.hint.waitGone') : '') +
        (a.text
          ? t('res.hint.quoted', { text: short(a.text, 20) })
          : a.url ? t('res.hint.url', { url: short(a.url, 30) }) : short(a.selector, 30))
      )
    case 'browser_dialog': return a.action || ''
    case 'browser_drag': return `${el('from')} → ${el('to')}`
    case 'browser_download': return a.ref !== undefined && a.ref !== null ? `[${a.ref}]` : short(a.selector || a.url || '', 50)
    case 'browser_devtools': return [
      a.action,
      a.level && a.level !== 'all' ? a.level : '',
      a.filter ? t('res.hint.quoted', { text: short(a.filter, 16) }) : '',
      a.urlPattern ? short(a.urlPattern, 24) : '',
      a.mockId ? short(a.mockId, 16) : '',
      a.filename ? short(a.filename, 24) : '',
    ].filter(Boolean).join(' ')
    case 'browser_record': return [a.action, a.format || '', a.durationSec ? `${a.durationSec}s` : ''].filter(Boolean).join(' ')
    default: return ''
  }
}

/** 等价于 dsh-tools 的 defineTool（只用它的产出形状，不依赖它） */
const toolImplementations = new WeakMap()

export function executeInScope(tool, args, exec) {
  return toolImplementations.get(tool)(args, exec)
}

// The host supplies exec.signal. The local deadline also covers old hosts and a
// tool waiting on shared helpers rather than on its own transport connection.
async function withToolDeadline(hostSignal, timeoutMs, run) {
  if (hostSignal?.aborted) throw new DOMException(t('err.cancelledCall'), 'AbortError')
  const controller = new AbortController()
  const cancel = () => controller.abort(new DOMException(t('err.cancelledCall'), 'AbortError'))
  const deadline = setTimeout(() => controller.abort(new DOMException(
    t('err.timeout', { ms: timeoutMs + 'ms' }), 'TimeoutError')), timeoutMs)
  let interrupt
  try {
    hostSignal?.addEventListener('abort', cancel, { once: true })
    const stopped = new Promise((_, reject) => {
      interrupt = () => reject(controller.signal.reason)
      controller.signal.addEventListener('abort', interrupt, { once: true })
    })
    return await Promise.race([stopped, operationSignal.run(controller.signal, run)])
  } finally {
    clearTimeout(deadline)
    hostSignal?.removeEventListener('abort', cancel)
    if (interrupt) controller.signal.removeEventListener('abort', interrupt)
  }
}

export function defineTool(options) {
  const tool = {
    name: options.name,
    description: options.description,
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    parameters: specToJsonSchema(options.parameters),
    output: { schema: options.output.schema, render: options.output.render },
    ...(options.presentCall ? { presentCall: options.presentCall } : {}),
    execute(args, exec) {
      probeExec(exec)
      let hint = ''
      try { hint = hintOf(options.name, args || {}) } catch {}
      const info = {
        ...BASE_CLIENT,
        session: sessionOf(exec),
        title: sessionTitle(exec),
        tool: options.name,
        call: (exec && exec.callId) || crypto.randomUUID(),
        hint,
      }
      const invoke = () => callInfo.run(info, () => options.execute(args, exec))
      if (!options.timeoutMs) return invoke()
      return withToolDeadline(exec?.signal, options.timeoutMs, invoke)
    },
  }
  toolImplementations.set(tool, options.execute)
  return tool
}

export const pageContent = (text) => `${t('res.pageUntrusted')}\n${text}`

export const clip = (s, n = 6000) => (s.length > n ? s.slice(0, n) + t('res.read.truncated', { n: s.length }) : s)

/** browser_wait 最多等多久：再长就该换个思路（或者分几次等），别把一次工具调用挂几分钟 */
export const WAIT_MAX_MS = 120_000

// ── 工具通用外壳 ────────────────────────────────────────────────────────────

export const textOutput = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
  render: (_args, value) => [{ type: 'text', text: value.text }],
}

export const present = (key, toolName) => (args) => ({
  card: 'generic', title: t('card.' + key), subtitle: hintOf(toolName, args) || undefined, kind: 'other', rawInput: args,
})

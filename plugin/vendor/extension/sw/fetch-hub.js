import { ensure, onTabAttached, onTabDetached, shouldKeepAlive } from './cdp.js'
import { PAUSED_MSG, S } from './state.js'
import { log, within } from './util.js'

const CONFIG_TIMEOUT = 2000
const PAUSE_TIMEOUT = 5000
const RECENT_LIMIT = 2048
const tabs = new Map()
let debuggerEvents

// Match Chrome's glob semantics, including escaped wildcards and '?' matching zero or one character.
function urlMatcher(pattern) {
  const segments = []
  let literal = '', gap = 0
  for (const token of pattern.match(/\\[\s\S]|[\s\S]/gu) || []) {
    if (token === '*' || token === '?') {
      if (literal) { segments.push({ literal, gap }); literal = ''; gap = 0 }
      gap = token === '*' || gap === Infinity ? Infinity : gap + 1
    } else if (token !== '\\') literal += token.startsWith('\\') ? token.slice(1) : token
  }
  return url => {
    let offset = 0
    for (const part of segments) {
      const next = part.gap === 0
        ? (url.startsWith(part.literal, offset) ? offset : -1)
        : url.indexOf(part.literal, offset)
      if (next < 0 || next - offset > part.gap) return false
      offset = next + part.literal.length
    }
    const end = url.length - literal.length
    return end >= offset && end - offset <= gap && url.endsWith(literal)
  }
}

function reconcile(id, tab) {
  const operation = tab.queue.catch(() => {}).then(async () => {
    if (tabs.get(id) !== tab || !S.attached.has(id)) return
    const patterns = [...new Map([...tab.consumers.values()].flatMap(c => c.patterns)
      .map(p => [JSON.stringify(p), p])).values()]
    const signature = patterns.length ? JSON.stringify(patterns) : ''
    if (signature && S.paused) throw new Error(PAUSED_MSG)
    if (signature === tab.applied) return
    const generation = tab.generation
    // Keep the listener armed even if Chrome applied the command and its reply timed out.
    const enabled = tab.applied
    tab.applied = null
    if (signature || enabled !== '') {
      if (!signature) await Promise.all([...tab.pending.values()].map(request => request.done))
      if (generation !== tab.generation) return
      await within(chrome.debugger.sendCommand({ tabId: id },
        signature ? 'Fetch.enable' : 'Fetch.disable', signature ? { patterns } : {}), CONFIG_TIMEOUT, 'Fetch configuration timed out')
    }
    if (generation === tab.generation) tab.applied = signature
  })
  tab.queue = operation
  return operation.finally(() => {
    if (tab.queue === operation && !tab.consumers.size && tab.applied === '' && tabs.get(id) === tab) {
      tabs.delete(id)
    }
  })
}

async function dispatch(src, event, tab, stage, request) {
  const { requestId } = event
  const { signal } = request.controller
  const resume = stage === 'Response' ? 'Fetch.continueResponse' : 'Fetch.continueRequest'
  const command = (method, params = {}) =>
    chrome.debugger.sendCommand(src, method, { ...params, requestId })
  let completed = false
  let terminal
  try {
    for (const consumer of tab.consumers.values()) {
      if (S.paused) break
      if (tab.consumers.get(consumer.id) !== consumer) continue
      if (!consumer.matches.some(match => match(event, stage))) continue
      const run = consumer.onPaused(event, stage, src)
      if (!run) continue
      request.owner = consumer
      const cancel = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      const task = Promise.resolve().then(() => run({
        signal,
        getResponseBody() {
          signal.throwIfAborted()
          if (S.paused) throw new Error(PAUSED_MSG)
          return command('Fetch.getResponseBody')
        },
        finish(method, params) {
          signal.throwIfAborted()
          if (S.paused) throw new Error(PAUSED_MSG)
          terminal ??= Promise.resolve(command(method, params)).then(() => { completed = true })
          return terminal
        },
      }))
      await within(Promise.race([task, cancel]), consumer.timeoutMs ?? PAUSE_TIMEOUT, 'Fetch consumer timed out')
      if (terminal) await within(terminal, CONFIG_TIMEOUT, 'Fetch completion timed out')
      break
    }
  } catch {
    // Failed claims also release the pause.
  } finally {
    request.controller.abort()
    if (!completed && request.generation === tab.generation) {
      try { await within(command(resume), CONFIG_TIMEOUT, 'Fetch continuation timed out') }
      catch (error) {
        // Older Chrome accepts continueRequest at the response stage.
        if (stage === 'Response' && request.generation === tab.generation &&
            /-32601|method not found|wasn't found/i.test(String(error))) {
          await within(command('Fetch.continueRequest'), CONFIG_TIMEOUT, 'Fetch continuation timed out').catch(() => {})
        }
      }
    }
  }
}

async function recoverPause(src, requestId, stage) {
  const resume = method => within(chrome.debugger.sendCommand(src, method, { requestId }),
    CONFIG_TIMEOUT, 'Fetch continuation timed out')
  try {
    if (stage === 'Response') await resume('Fetch.continueResponse').catch(() => resume('Fetch.continueRequest'))
    else await resume('Fetch.continueRequest')
  } finally {
    // A new consumer may have enabled Fetch while the continuation was in flight.
    if (!tabs.has(src.tabId)) {
      await within(chrome.debugger.sendCommand(src, 'Fetch.disable', {}), CONFIG_TIMEOUT,
        'Fetch configuration timed out').catch(() => {})
    }
  }
}

function handleEvent(src, method, event) {
  if (method !== 'Fetch.requestPaused') return
  if (!event.requestId) return
  const stage = event.responseStatusCode != null || event.responseErrorReason != null ? 'Response' : 'Request'
  const tab = tabs.get(src.tabId)
  if (!tab) {
    void recoverPause(src, event.requestId, stage).catch(() => {})
    return
  }
  const key = JSON.stringify([src.sessionId, event.requestId, stage])
  if (tab.pending.has(key) || tab.recent.has(key)) return
  const request = { controller: new AbortController(), generation: tab.generation }
  tab.pending.set(key, request)
  request.done = Promise.resolve().then(() => {
    if (request.generation === tab.generation) return dispatch(src, event, tab, stage, request)
  }).finally(() => {
    if (tab.pending.get(key) !== request) return
    tab.pending.delete(key)
    tab.recent.add(key)
    if (tab.recent.size > RECENT_LIMIT) tab.recent.delete(tab.recent.values().next().value)
  })
}

function detached(id, reason) {
  const tab = tabs.get(id)
  if (!tab) return
  tab.generation++
  tab.applied = ''
  for (const { controller } of tab.pending.values()) controller.abort()
  tab.pending.clear()
  tab.recent.clear()
  if (reason === 'target_closed') tab.consumers.clear()
  if (!tab.consumers.size) {
    tabs.delete(id)
  }
}

export function initFetchHub() {
  const event = chrome.debugger.onEvent
  if (debuggerEvents === event) return
  debuggerEvents = event
  // Register at worker startup even when no in-memory consumers survived.
  event.addListener(handleEvent)
  onTabAttached(id => {
    const tab = tabs.get(id)
    if (tab?.consumers.size) void reconcile(id, tab).catch(() => log('Fetch configuration failed after reattach'))
  })
  onTabDetached(detached)
  shouldKeepAlive(id => [...(tabs.get(id)?.consumers.values() || [])].some(c => c.persistent))
}

/**
 * onPaused(event, stage, src) returns a handler to claim the pause, or undefined to pass.
 * Only the winning handler receives commands. The unregister function's ready
 * promise resolves after Chrome has installed the merged patterns.
 */
export function registerFetchConsumer(tabId, { id, priority = 0, patterns, onPaused, persistent = false, timeoutMs }) {
  initFetchHub()
  const tabKey = Number(tabId)
  let tab = tabs.get(tabKey)
  if (!tab) {
    tab = { consumers: new Map(), pending: new Map(), recent: new Set(), generation: 0, applied: '', queue: Promise.resolve() }
    tabs.set(tabKey, tab)
  }
  if (tab.consumers.has(id)) throw new Error('Duplicate Fetch consumer')
  const normalized = patterns.map(({ urlPattern = '*', requestStage = 'Request', resourceType }) =>
    ({ urlPattern, requestStage, ...(resourceType && { resourceType }) }))
  const matches = normalized.map(p => {
    const matchesUrl = urlMatcher(p.urlPattern)
    return (event, stage) => p.requestStage === stage &&
      (!p.resourceType || p.resourceType === event.resourceType) &&
      matchesUrl(event.request?.url || '')
  })
  const consumer = { id, priority, patterns: normalized, matches, onPaused, persistent, timeoutMs }
  tab.consumers.set(id, consumer)
  tab.consumers = new Map([...tab.consumers].sort((a, b) => b[1].priority - a[1].priority))

  let released
  function unregister() {
    if (released) return released
    if (tab.consumers.get(id) !== consumer) return Promise.resolve()
    tab.consumers.delete(id)
    for (const request of tab.pending.values()) {
      if (request.owner === consumer) request.controller.abort()
    }
    released = reconcile(tabKey, tab)
    return released
  }

  unregister.ready = ensure(tabKey).then(() => reconcile(tabKey, tab)).catch(error => {
    void unregister().catch(() => {})
    throw error
  })
  return unregister
}

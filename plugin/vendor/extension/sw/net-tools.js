import { ensure, onCdpEvent, onTabAttached, onTabDetached, shouldKeepAlive } from './cdp.js'
import { areAllFramesAllowed, hasProtectedSites, isUrlAllowed } from './confirm.js'
import { registerFetchConsumer } from './fetch-hub.js'
import { getOps, registerOps } from './ops.js'
import { S } from './state.js'
import { subscribe, within } from './util.js'

const MOCK_LIMIT = 20
const MOCK_BODY_LIMIT = 5 * 1024 * 1024
const MAX_DELAY = 30_000
const HAR_LIMIT = 500
const POST_LIMIT = 64 * 1024
const BODY_LIMIT = 256 * 1024
const RESPONSE_READ_LIMIT = 8 * 1024 * 1024
const REDACTED = '[REDACTED]'
const SECRET_KEY = /token|key|secret|password|passwd|pwd|auth|code|session|jwt|sig/i
const SECRET_HEADER = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token|api-key)$/i
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const TEXT_TYPE = /^(?:text\/|[^;]+[+/](?:json|xml|javascript|x-www-form-urlencoded)(?:;|$))/i
const encoder = new TextEncoder()
const mocks = new Map()
const recordings = new Map()
let stopHarEvents, stopTabUpdates

function base64(bytes) {
  let str = ''
  for (let i = 0; i < bytes.length; i += 8192) str += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(str)
}

function decodeBytes(binary) {
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new TextDecoder().decode(bytes)
}

function decodeBody(result) {
  if (!result.base64Encoded) return result.body
  if (result.body.length > Math.ceil(RESPONSE_READ_LIMIT / 3) * 4) return REDACTED
  return decodeBytes(atob(result.body))
}

function requestPostData(request) {
  if (typeof request.postData === 'string') return request.postData
  if (!request.postDataEntries?.length) return
  let binary = ''
  try {
    for (const { bytes } of request.postDataEntries) {
      if (typeof bytes !== 'string' || bytes.length > Math.ceil(POST_LIMIT / 3) * 4) return
      binary += atob(bytes)
      if (binary.length > POST_LIMIT) return
    }
    return decodeBytes(binary)
  } catch { /* Unsupported or incomplete upload. */ }
}

function delay(ms, signal) {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

async function removeMock(tabId, id) {
  const rules = mocks.get(tabId)
  const rule = rules?.get(id)
  if (!rule) return false
  rules.delete(id)
  clearTimeout(rule.timer)
  if (!rules.size) mocks.delete(tabId)
  await rule.release()
  return true
}

async function mockSet({
  tabId, urlPattern, method, status = 200, headers = {}, body = '', contentType = 'application/json',
  delayMs = 0, abort = false, ttlMs = 600_000,
}) {
  tabId = Number(tabId)
  if (typeof urlPattern !== 'string' || !urlPattern.trim() || urlPattern.length > 2048 ||
      (method != null && (typeof method !== 'string' || !HEADER_NAME.test(method))) ||
      !Number.isInteger(status) || status < 200 || status > 599 ||
      !Number.isInteger(delayMs) || delayMs < 0 || delayMs > MAX_DELAY ||
      !Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 2_147_483_647 ||
      typeof abort !== 'boolean' || typeof body !== 'string' || body.length > MOCK_BODY_LIMIT ||
      !headers || typeof headers !== 'object' || Array.isArray(headers) ||
      typeof contentType !== 'string' || /[\r\n\0]/.test(contentType)) throw new Error('MOCK_INVALID')

  const responseHeaders = Object.entries(headers).map(([name, value]) => {
    if (!HEADER_NAME.test(name) || typeof value !== 'string' || /[\r\n\0]/.test(value)) throw new Error('MOCK_INVALID')
    return { name, value }
  })
  if (contentType && !responseHeaders.some(h => h.name.toLowerCase() === 'content-type')) {
    responseHeaders.push({ name: 'Content-Type', value: contentType })
  }
  const bytes = encoder.encode(body)
  if (bytes.length > MOCK_BODY_LIMIT) throw new Error('MOCK_INVALID')
  const responseBody = base64(bytes)
  let rules = mocks.get(tabId)
  if (rules?.size >= MOCK_LIMIT) throw new Error('MOCK_LIMIT')
  if (!rules) { rules = new Map(); mocks.set(tabId, rules) }
  const id = crypto.randomUUID()
  const rule = { id, urlPattern, method: method?.toUpperCase(), status, expires: Date.now() + ttlMs }
  rule.release = registerFetchConsumer(tabId, {
    id, priority: 100, persistent: true, timeoutMs: delayMs + 5000,
    patterns: [{ urlPattern, requestStage: 'Request' }],
    onPaused(event) {
      const pageUrl = S.tabUrl.get(tabId) || ''
      const referer = event.request?.headers?.Referer || event.request?.headers?.referer || ''
      if (!isUrlAllowed(tabId, event.request?.url) ||
          (pageUrl && !isUrlAllowed(tabId, pageUrl)) ||
          (referer && !isUrlAllowed(tabId, referer))) return
      if (Date.now() >= rule.expires || (rule.method && event.request?.method !== rule.method)) return
      return async ({ signal, finish }) => {
        if (delayMs) await delay(delayMs, signal)
        if (signal.aborted || Date.now() >= rule.expires) return
        const livePage = S.tabUrl.get(tabId) || ''
        if (!isUrlAllowed(tabId, event.request?.url) ||
            (livePage && !isUrlAllowed(tabId, livePage)) ||
            (referer && !isUrlAllowed(tabId, referer))) return
        const tab = await chrome.tabs?.get?.(tabId).catch(() => null)
        if (tab && [tab.url, tab.pendingUrl].some(u => u && !isUrlAllowed(tabId, u))) return
        if (hasProtectedSites() && !(await areAllFramesAllowed(tabId))) return
        if (abort) await finish('Fetch.failRequest', { errorReason: 'InternetDisconnected' })
        else await finish('Fetch.fulfillRequest', {
          responseCode: status, responsePhrase: 'Mock Response', responseHeaders, body: responseBody,
        })
      }
    },
  })
  rules.set(id, rule)
  rule.timer = setTimeout(() => { void removeMock(tabId, id).catch(() => {}) }, ttlMs)
  try { await rule.release.ready }
  catch (error) { await removeMock(tabId, id).catch(() => {}); throw error }
  return { id, count: mockList({ tabId }).rules.length }
}

async function mockClear({ tabId, id }) {
  tabId = Number(tabId)
  const ids = id != null ? [id] : [...(mocks.get(tabId)?.keys() || [])]
  const removed = await Promise.all(ids.map(key => removeMock(tabId, key)))
  return { removed: removed.filter(Boolean).length, count: mockList({ tabId }).rules.length }
}

function mockList({ tabId }) {
  const now = Date.now()
  const rules = [...(mocks.get(Number(tabId))?.values() || [])]
    .filter(rule => rule.expires > now)
    .map(({ id, urlPattern, method, status, expires }) => ({ id, urlPattern, method, status, expiresInMs: expires - now }))
  return { rules }
}

function redactUrl(raw, relative = false) {
  try {
    const url = relative ? new URL(raw, 'https://har.invalid') : new URL(raw)
    if (!/^(?:https?|wss?):$/.test(url.protocol)) return { url: REDACTED, queryString: [] }
    if (url.username) url.username = REDACTED
    if (url.password) url.password = REDACTED
    url.hash = ''
    const queryString = [...url.searchParams].map(([name, value]) => ({ name, value: SECRET_KEY.test(name) ? REDACTED : value }))
    if (queryString.some(({ name }) => SECRET_KEY.test(name))) {
      url.search = new URLSearchParams(queryString.map(({ name, value }) => [name, value])).toString()
    }
    const safe = relative && !/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(raw)
      ? url.pathname + url.search : url.href
    return { url: safe, queryString }
  } catch { return { url: REDACTED, queryString: [] } }
}

function safeHeaders(headers = {}) {
  const list = []
  const pairs = Array.isArray(headers) ? headers.map(({ name, value }) => [name, value]) : Object.entries(headers)
  for (const [name, raw] of pairs) {
    let value = String(raw)
    if (SECRET_HEADER.test(name) || SECRET_KEY.test(name)) value = REDACTED
    else if (/^(?:referer|location|content-location)$/i.test(name)) value = redactUrl(value, true).url
    else if (/^(?:link|refresh)$/i.test(name)) value = REDACTED
    list.push({ name, value })
  }
  return list
}

function mergeHeaders(initial, extra) {
  if (!extra) return initial
  const provided = new Set(extra.map(h => h.name.toLowerCase()))
  return initial.filter(h => !provided.has(h.name.toLowerCase())).concat(extra)
}

const header = (headers, name) => headers.find(h => h.name.toLowerCase() === name)?.value
const byteLength = text => encoder.encode(text).length

function clipUtf8(text, limit) {
  // Drop any incomplete character at the byte boundary.
  const clipped = encoder.encode(text.slice(0, limit)).subarray(0, limit)
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(clipped, { stream: true })
}

function redactJson(key, value) {
  if (SECRET_KEY.test(key)) return REDACTED
  if (typeof value !== 'string') return value
  const url = value.trim()
  if (/^https?:\/\//i.test(url)) return redactUrl(url).url
  const query = url.indexOf('?')
  if (query !== -1 && [...new URLSearchParams(url.slice(query + 1).split('#')[0]).keys()].some(name => SECRET_KEY.test(name))) {
    return redactUrl(url, true).url
  }
  return value
}

function sanitizeBody(raw, mimeType, limit, allowText = false) {
  const type = mimeType.split(';')[0].trim().toLowerCase()
  const json = /[/+]json$/.test(type) || /^[\s\uFEFF]*(?:\{|\[)/.test(raw)
  const form = type === 'application/x-www-form-urlencoded'
  if (raw.length > (allowText ? RESPONSE_READ_LIMIT : limit)) return { text: REDACTED }
  try {
    if (json) {
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
      const text = JSON.stringify(parsed, redactJson)
      return { text: allowText ? clipUtf8(text, limit) : byteLength(text) <= limit ? text : REDACTED }
    }
    if (form) {
      const params = [...new URLSearchParams(raw)].map(([name, value]) => ({ name, value: SECRET_KEY.test(name) ? REDACTED : value }))
      return { params }
    }
    if (type === 'multipart/form-data') {
      const boundary = /;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(mimeType)
      if (!boundary) return { text: REDACTED }
      const params = raw.split('--' + (boundary[1] || boundary[2])).slice(1, -1).map(part => {
        const split = part.indexOf('\r\n\r\n')
        const disposition = /^content-disposition:\s*form-data([^\r\n]*)/im.exec(part.slice(0, split))
        const name = /;\s*name="([^"]*)"/i.exec(disposition?.[1] || '')?.[1]
        if (split < 0 || name == null) throw new Error('Malformed multipart body')
        const file = /;\s*filename\*?=/i.test(disposition[1])
        return { name, value: file || SECRET_KEY.test(name) ? REDACTED : part.slice(split + 4).replace(/\r\n$/, '') }
      })
      return params.length ? { params } : { text: REDACTED }
    }
  } catch { return { text: REDACTED } }
  if (!allowText) return { text: REDACTED }
  return { text: clipUtf8(raw, limit) }
}

function milliseconds(start, end) {
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, Math.round((end - start) * 1000)) : 0
}

function timings(entry, time) {
  const t = entry.response?.timing
  const delta = (start, end) => start >= 0 && end >= start ? end - start : -1
  const send = delta(t?.sendStart, t?.sendEnd)
  const wait = delta(t?.sendEnd, t?.receiveHeadersEnd)
  const phases = {
    blocked: t?.sendStart >= 0 ? Math.max(0, t.sendStart - Math.max(0, delta(t.dnsStart, t.dnsEnd)) -
      Math.max(0, delta(t.connectStart, t.connectEnd))) : -1,
    dns: delta(t?.dnsStart, t?.dnsEnd),
    connect: delta(t?.connectStart, t?.connectEnd),
    ssl: delta(t?.sslStart, t?.sslEnd),
    send: Math.max(0, send),
    wait: wait >= 0 ? wait : milliseconds(entry.timestamp, entry.responseAt),
    receive: 0,
  }
  let used = 0
  for (const name of ['blocked', 'dns', 'connect', 'send', 'wait']) {
    if (phases[name] < 0) continue
    phases[name] = Math.min(phases[name], time - used)
    used += phases[name]
  }
  if (phases.ssl >= 0) phases.ssl = Math.min(phases.ssl, Math.max(0, phases.connect))
  phases.receive = time - used
  return phases
}

function responseData(response) {
  if (!response) return undefined
  return {
    headers: safeHeaders(response.headers), status: response.status, statusText: response.statusText,
    mimeType: response.mimeType, protocol: response.protocol, timing: response.timing,
  }
}

function bindExtra(flow) {
  for (const side of ['request', 'response']) {
    const extras = flow.extra[side]
    for (const entry of flow.entries) {
      const expects = side === 'request' ? entry.expectsReqExtra : entry.expectsResExtra
      if (!extras.length || expects === undefined) break
      if (!expects || entry.extra[side]) continue
      entry.extra[side] = extras.shift()
    }
  }
}

const pageUrls = tab => [tab.url, tab.pendingUrl].filter(Boolean)
const allowedPage = (tabId, urls) => !!urls?.length && urls.every(url => isUrlAllowed(tabId, url))
const allowedEntry = (tabId, entry) => !entry.blocked && [entry.url, entry.documentUrl, entry.responseUrl]
  .every(url => !url || isUrlAllowed(tabId, url))

function blockFlow(recording, flow) {
  flow.blocked = true
  if (flow.entries.length) {
    for (const entry of flow.entries) entry.blocked = true
    recording.entries = recording.entries.filter(entry => !entry.blocked)
    flow.entries.length = 0
  }
  flow.extra.request.length = 0
  flow.extra.response.length = 0
}

function recordEvent(src, event, p) {
  const recording = recordings.get(src.tabId)
  if (!recording) return
  if (event === 'Page.frameNavigated' && !src.sessionId && p.frame && !p.frame.parentId) {
    recording.pageUrls = [p.frame.url]
    return
  }
  if (!event.startsWith('Network.') || !p.requestId) return
  const key = JSON.stringify([src.sessionId, p.requestId])
  let flow = recording.flows.get(key)
  if (!flow && ['Network.requestWillBeSent', 'Network.requestWillBeSentExtraInfo', 'Network.responseReceivedExtraInfo'].includes(event)) {
    flow = { entries: [], extra: { request: [], response: [] } }
    recording.flows.set(key, flow)
    if (recording.flows.size > HAR_LIMIT * 2) recording.flows.delete(recording.flows.keys().next().value)
  }
  if (!flow || flow.blocked) return
  const current = flow.entries.at(-1)
  const urls = [p.request?.url, p.documentURL, p.redirectResponse?.url, p.response?.url]
  if (!allowedPage(src.tabId, recording.pageUrls) || (current && !allowedEntry(src.tabId, current)) ||
      urls.some(url => url && !isUrlAllowed(src.tabId, url))) {
    // ExtraInfo has no URL and shares the request ID across redirects.
    // Discard the chain so buffered headers cannot attach to a public hop.
    blockFlow(recording, flow)
    return
  }
  if (event === 'Network.requestWillBeSent' && p.request) {
    if (current && p.redirectResponse) {
      current.response = responseData(p.redirectResponse)
      current.end = p.timestamp
      current.redirected = true
      current.expectsReqExtra = !!p.redirectHasExtraInfo
      current.expectsResExtra = !!p.redirectHasExtraInfo
    }
    const { url, queryString } = redactUrl(p.request.url)
    const headers = safeHeaders(p.request.headers)
    const mimeType = header(headers, 'content-type') || ''
    const body = requestPostData(p.request)
    const started = Number.isFinite(p.wallTime) && Math.abs(p.wallTime) < 8.64e12 ? p.wallTime * 1000 : Date.now()
    const entry = {
      key, src, requestId: p.requestId, timestamp: p.timestamp, started,
      method: p.request.method, url, queryString, headers, extra: {},
      documentUrl: p.documentURL && redactUrl(p.documentURL).url,
      postData: typeof body === 'string' || p.request.hasPostData || p.request.postDataEntries?.length
        ? { mimeType, ...(typeof body === 'string' ? sanitizeBody(body, mimeType, POST_LIMIT) : { text: REDACTED }) } : undefined,
      postSize: typeof body === 'string' && body.length <= POST_LIMIT ? byteLength(body) : -1,
    }
    recording.entries.push(entry)
    flow.entries.push(entry)
    if (recording.entries.length > HAR_LIMIT) {
      const removed = recording.entries.shift()
      const old = recording.flows.get(removed.key)
      if (old?.entries[0] === removed) {
        old.entries.shift()
        if (!old.entries.length) recording.flows.delete(removed.key)
      }
    }
  } else if (event === 'Network.requestWillBeSentExtraInfo' || event === 'Network.responseReceivedExtraInfo') {
    const side = event === 'Network.requestWillBeSentExtraInfo' ? 'request' : 'response'
    const queue = flow.extra[side]
    if (queue.length < 20) queue.push({ headers: safeHeaders(p.headers), status: p.statusCode })
  } else if (current && event === 'Network.responseReceived') {
    current.response = responseData(p.response)
    current.responseAt = p.timestamp
    current.responseUrl = p.response?.url && redactUrl(p.response.url).url
    current.expectsReqExtra = true
    current.expectsResExtra = !!p.hasExtraInfo
  } else if (current && event === 'Network.dataReceived') {
    current.size = (current.size || 0) + (p.dataLength || 0)
  } else if (current && (event === 'Network.loadingFinished' || event === 'Network.loadingFailed')) {
    current.end = p.timestamp
    current.finished = event === 'Network.loadingFinished'
    current.expectsReqExtra ??= true
    if (!current.finished) {
      current.error = /^net::ERR_[A-Z0-9_]+$/.test(p.errorText) ? p.errorText : 'Request failed'
      // A blocked response can have ExtraInfo but no responseReceived.
      current.expectsResExtra ??= true
    }
  }
  bindExtra(flow)
}

function harEntry(entry) {
  const { response = {}, extra } = entry
  const headers = mergeHeaders(response.headers || [], extra.response?.headers)
  const mimeType = response.mimeType || header(headers, 'content-type') || ''
  const pendingTime = Math.max(0, Date.now() - entry.started)
  const time = entry.end === undefined ? pendingTime : milliseconds(entry.timestamp, entry.end)
  return {
    startedDateTime: new Date(entry.started).toISOString(), time,
    request: {
      method: entry.method, url: entry.url, httpVersion: response.protocol || '',
      cookies: [], headers: mergeHeaders(entry.headers, extra.request?.headers), queryString: entry.queryString,
      ...(entry.postData && { postData: entry.postData }),
      headersSize: -1, bodySize: entry.postData ? entry.postSize : 0,
    },
    response: {
      status: extra.response?.status ?? response.status ?? 0, statusText: response.statusText || '', httpVersion: response.protocol || '',
      cookies: [], headers, content: { size: entry.size || 0, mimeType },
      redirectURL: header(headers, 'location') || '', headersSize: -1, bodySize: -1,
      ...(entry.error && { _error: entry.error }),
    },
    cache: {}, timings: timings(entry, time),
  }
}

function stopRecording(tabId, recording) {
  if (!recording || recordings.get(tabId) !== recording) return
  recordings.delete(tabId)
  if (!recordings.size) {
    stopHarEvents?.()
    stopTabUpdates?.()
    stopHarEvents = stopTabUpdates = undefined
  }
}

const allowPostData = tabId => within(chrome.debugger.sendCommand({ tabId }, 'Network.enable', { maxPostDataSize: POST_LIMIT }), 2000, 'HAR setup timed out')

async function harStart({ tabId }) {
  tabId = Number(tabId)
  const existing = recordings.get(tabId)
  if (existing) {
    await existing.ready
    await ensure(tabId)
    await existing.setup
    return { recording: true }
  }
  const recording = { entries: [], flows: new Map(), generation: 0 }
  recordings.set(tabId, recording)
  stopHarEvents ??= onCdpEvent(recordEvent)
  stopTabUpdates ??= subscribe(S.tabUpdated, (id, _change, tab) => {
    const active = recordings.get(id)
    if (active) active.pageUrls = pageUrls(tab)
  })
  recording.ready = chrome.tabs.get(tabId).then(tab => {
    recording.pageUrls ??= pageUrls(tab)
    return ensure(tabId)
  }).then(() => {
    if (recordings.get(tabId) !== recording) throw new Error('HAR_INACTIVE')
    return recording.setup ??= allowPostData(tabId)
  }).then(() => ({ recording: true })).catch(error => {
    stopRecording(tabId, recording)
    throw error
  })
  return recording.ready
}

async function harExport({ tabId, clear = false, includeBodies = false }) {
  tabId = Number(tabId)
  const recording = recordings.get(tabId)
  const tab = recording && await chrome.tabs.get(tabId).catch(() => null)
  const canExport = () => tab && allowedPage(tabId, pageUrls(tab)) && allowedPage(tabId, recording.pageUrls)
  const source = canExport() ? recording.entries.filter(entry => allowedEntry(tabId, entry)) : []
  const exported = source.map(entry => ({ entry, result: harEntry(entry) }))
  if (includeBodies && recording && S.attached.has(tabId)) {
    const generation = recording.generation
    const candidates = exported.filter(({ entry, result }) => entry.finished && !entry.redirected && !entry.disconnected &&
      TEXT_TYPE.test(result.response.content.mimeType) && result.response.content.size <= RESPONSE_READ_LIMIT)
      .slice(0, 50)
    for (let i = 0; i < candidates.length && generation === recording.generation && canExport(); i += 5) {
      await Promise.all(candidates.slice(i, i + 5).map(async ({ entry, result: { response: { content } } }) => {
        if (!allowedEntry(tabId, entry)) return
        try {
          const result = await within(chrome.debugger.sendCommand(entry.src, 'Network.getResponseBody',
            { requestId: entry.requestId }), 2000, 'HAR body timed out')
          if (generation !== recording.generation || !canExport() || !allowedEntry(tabId, entry) ||
              typeof result?.body !== 'string') return
          const sanitized = sanitizeBody(decodeBody(result), content.mimeType, BODY_LIMIT, true)
          content.text = sanitized.params
            ? clipUtf8(new URLSearchParams(sanitized.params.map(({ name, value }) => [name, value])).toString(), BODY_LIMIT)
            : sanitized.text
        } catch { /* CDP may have already evicted the response body. */ }
      }))
    }
  }
  const entries = canExport() ? exported.filter(({ entry }) => allowedEntry(tabId, entry)).map(({ result }) => result) : []
  if (clear) stopRecording(tabId, recording)
  return { log: { version: '1.2', creator: { name: 'DSH Chrome Bridge', version: '2.0' }, entries } }
}

export function initNetTools() {
  if (getOps().harStart === harStart) return
  registerOps({ mockSet, mockClear, mockList, harStart, harExport })
  shouldKeepAlive(tabId => recordings.has(tabId))
  onTabAttached(tabId => {
    const recording = recordings.get(tabId)
    if (recording) {
      recording.setup = allowPostData(tabId)
      void recording.setup.catch(() => {})
    }
  })
  const close = tabId => {
    stopRecording(tabId, recordings.get(tabId))
    void mockClear({ tabId }).catch(() => {})
  }
  onTabDetached((tabId, reason) => {
    const recording = recordings.get(tabId)
    if (recording) {
      recording.generation++
      recording.setup = null
      for (const entry of recording.entries) {
        entry.disconnected = true
        if (entry.end === undefined) {
          entry.end = entry.timestamp + Math.max(0, Date.now() - entry.started) / 1000
          entry.error = 'Debugger detached'
        }
      }
      recording.flows.clear()
    }
    if (reason === 'target_closed') close(tabId)
  })
  chrome.tabs.onRemoved.addListener(close)
}

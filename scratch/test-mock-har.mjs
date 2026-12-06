import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import vm from 'node:vm'

import { setPluginLocale } from '../plugin/core/locale.js'
import { mockHarAction, writeHar } from '../plugin/features/mock-har.js'
import { DICTS } from '../plugin/i18n/index.js'
import { networkLog } from '../plugin/devtools.js'
import { buildDevtools } from '../plugin/tools/devtools.js'
import { detachIdle, ensure, forgetAttached, handleCdpEvent } from '../plugin/vendor/extension/sw/cdp.js'
import { addProtectedSite, resetConfirm, restoreProtectedSites } from '../plugin/vendor/extension/sw/confirm.js'
import { initFetchHub, registerFetchConsumer } from '../plugin/vendor/extension/sw/fetch-hub.js'
import { initNetTools } from '../plugin/vendor/extension/sw/net-tools.js'
import { getOps } from '../plugin/vendor/extension/sw/ops.js'
import { resetState, S } from '../plugin/vendor/extension/sw/state.js'
import { notify } from '../plugin/vendor/extension/sw/util.js'

const url = 'https://example.test/api/tasks'
const redact = '[REDACTED]'
const next = () => new Promise(resolve => setImmediate(resolve))

async function world(t) {
  resetState()
  resetConfirm()
  const original = globalThis.chrome
  const calls = []
  const w = {
    calls,
    tabUrl: 'https://example.test/',
    navigate(url, tabId = 1) {
      w.tabUrl = url
      w.emit('Page.frameNavigated', { frame: { url } }, tabId)
    },
    command: async () => ({}),
    emit(method, args, tabId = 1) {
      const src = { tabId }
      w.fetchEvent?.(src, method, args)
      handleCdpEvent(src, method, args)
      notify(S.cdpEvents, src, method, args)
    },
    pause(requestId, request = { url, method: 'GET' }, response, tabId) {
      w.emit('Fetch.requestPaused', { requestId, request, ...response }, tabId)
    },
    actions: (id) => calls.filter(call => call.params.requestId === id).map(call => call.method),
  }
  globalThis.chrome = {
    tabs: {
      onRemoved: { addListener() {} },
      get: async id => ({ id, url: w.tabUrl, pinned: true }),
    },
    storage: { local: { get: async () => ({}), set: async () => {} } },
    scripting: { executeScript: async () => [{ frameId: 0, result: w.tabUrl }] },
    debugger: {
      onEvent: { addListener(fn) { w.fetchEvent = fn } },
      attach: async () => {},
      detach: async () => {},
      sendCommand: async ({ tabId }, method, params) => {
        calls.push({ tabId, method, params })
        const res = await w.command(method, params, tabId)
        if (method === 'Runtime.evaluate' && res && typeof res === 'object' && !('result' in res) && !('exceptionDetails' in res) &&
            String(params?.expression || '').includes('__dshDocToken')) {
          return { result: { value: vm.runInNewContext(params.expression, { window: {}, performance: { timeOrigin: 1000 + tabId }, location: { href: w.tabUrl } }) } }
        }
        return res
      },
    },
  }
  await restoreProtectedSites()
  initFetchHub()
  initNetTools()
  initNetTools()
  w.ops = getOps()
  t.after(async () => {
    for (const tabId of [1, 2]) {
      await w.ops.mockClear({ tabId })
      await w.ops.harExport({ tabId, clear: true })
      forgetAttached(tabId, 'target_closed')
    }
    resetConfirm()
    globalThis.chrome = original
  })
  return w
}

test('mock and clickAndDownload share interception, with a single decision per pause stage', async t => {
  const w = await world(t)
  const { id } = await w.ops.mockSet({ tabId: 1, urlPattern: 'https://example.test/api/*', method: 'get', status: 201, body: '{"name":"示例"}' })
  w.command = async (method, p) => {
    if (method === 'Fetch.getResponseBody') return { body: 'x,y\n1,2', base64Encoded: false }
    if (p.type === 'mouseReleased') {
      w.pause('mock')
      w.pause('mock') // duplicate event
      const request = { url, method: 'POST' }
      w.pause('pass', request)
      w.pause('pass', request, { responseStatusCode: 204, resourceType: 'Fetch' })
      w.pause('file', { url: 'https://example.test/export.csv' }, {
        responseStatusCode: 200, resourceType: 'Document',
        responseHeaders: [{ name: 'Content-Disposition', value: 'attachment; filename="export.csv"' }],
      })
    }
    return {}
  }
  const download = await w.ops.clickAndDownload({ tabId: 1, x: 4, y: 4, timeoutMs: 1000 })
  assert.equal(download.pageUrl, 'https://example.test/')
  assert.equal(download.body, 'x,y\n1,2')
  assert.deepEqual(w.actions('mock'), ['Fetch.fulfillRequest'])
  assert.deepEqual(w.actions('pass'), ['Fetch.continueRequest', 'Fetch.continueResponse'])
  assert.deepEqual(w.actions('file'), ['Fetch.getResponseBody', 'Fetch.failRequest'])
  const fulfilled = w.calls.find(({ method }) => method === 'Fetch.fulfillRequest').params
  assert.equal(fulfilled.responseCode, 201)
  assert.equal(Buffer.from(fulfilled.body, 'base64').toString(), '{"name":"示例"}')
  const configs = w.calls.filter(({ method }) => method === 'Fetch.enable').map(({ params }) => params.patterns)
  assert.deepEqual(configs.map(p => p.map(r => r.requestStage)), [['Request'], ['Request', 'Response'], ['Request']])
  assert.ok(!w.calls.some(({ method }) => method === 'Fetch.disable'))
  w.pause('still-mocked')
  await next()
  assert.deepEqual(w.actions('still-mocked'), ['Fetch.fulfillRequest'])
  assert.deepEqual(await w.ops.mockClear({ tabId: 1, id }), { removed: 1, count: 0 })
  assert.equal(w.calls.at(-1).method, 'Fetch.disable')
})

test('persistent mock survives idle and reattach, aborts matching requests and expires', async t => {
  const w = await world(t)
  const { id } = await w.ops.mockSet({ tabId: 1, urlPattern: url, abort: true, ttlMs: 1000 })
  S.lastUsed.set(1, 0)
  await detachIdle()
  assert.ok(S.attached.has(1))
  await w.ops.detach({ tabId: 1 })
  assert.ok(!S.attached.has(1))
  assert.equal(w.ops.mockList({ tabId: 1 }).rules[0].id, id)
  await ensure(1)
  await next()
  assert.equal(w.calls.filter(({ method }) => method === 'Fetch.enable').length, 2)
  w.pause('offline')
  await next()
  assert.deepEqual(w.actions('offline'), ['Fetch.failRequest'])
  assert.equal(w.calls.find(({ params }) => params.requestId === 'offline').params.errorReason, 'InternetDisconnected')

  await w.ops.mockClear({ tabId: 1 })
  const count = w.calls.filter(({ method }) => method === 'Fetch.disable').length
  await w.ops.mockSet({ tabId: 1, urlPattern: url, ttlMs: 50, delayMs: 400 })
  w.pause('expires-while-paused')
  await wait(65)
  assert.deepEqual(w.actions('expires-while-paused'), ['Fetch.continueRequest'])
  assert.deepEqual(w.ops.mockList({ tabId: 1 }), { rules: [] })
  assert.equal(w.calls.filter(({ method }) => method === 'Fetch.disable').length, count + 1)
  S.lastUsed.set(1, 0)
  await detachIdle()
  assert.ok(!S.attached.has(1))
})

test('the hub falls through on errors and timeout, suppressing a late claim command', async t => {
  const w = await world(t)
  const patterns = [{ requestStage: 'Request' }]
  let unblock, lateError
  const stalled = registerFetchConsumer(1, {
    id: 'stalled', priority: 100, timeoutMs: 30, patterns,
    onPaused: () => async ({ finish }) => {
      await new Promise(resolve => { unblock = resolve })
      try { await finish('Fetch.failRequest', { errorReason: 'Aborted' }) }
      catch (error) { lateError = error }
    },
  })
  const lower = registerFetchConsumer(1, {
    id: 'lower', patterns, onPaused: () => () => assert.fail('A second consumer must not receive a claimed pause'),
  })
  t.after(async () => { await stalled(); await lower() })
  await Promise.all([stalled.ready, lower.ready])
  assert.equal(w.calls.find(({ method }) => method === 'Fetch.enable').params.patterns.length, 1)
  w.pause('stalled')
  await wait(40)
  assert.deepEqual(w.actions('stalled'), ['Fetch.continueRequest'])
  unblock()
  await next()
  assert.equal(lateError.name, 'AbortError')
  assert.deepEqual(w.actions('stalled'), ['Fetch.continueRequest'])
  await stalled()
  await lower()
  const broken = registerFetchConsumer(1, { id: 'broken', patterns: [{ requestStage: 'Response' }],
    onPaused: () => { throw new Error('broken') } })
  try {
    await broken.ready
    w.pause('broken', { url }, { responseErrorReason: 'Failed' })
    await next()
    assert.deepEqual(w.actions('broken'), ['Fetch.continueResponse'])
  } finally { await broken() }
})

test('orphaned pauses resume without a registered consumer and disable stale Fetch', async t => {
  const w = await world(t)
  w.command = async method => {
    if (method === 'Fetch.continueResponse') throw new Error('Cannot continue response')
    return {}
  }
  w.pause('orphan-request')
  w.pause('orphan-response', { url }, { responseStatusCode: 200 }, 2)
  await next()
  assert.deepEqual(w.actions('orphan-request'), ['Fetch.continueRequest'])
  assert.deepEqual(w.actions('orphan-response'), ['Fetch.continueResponse', 'Fetch.continueRequest'])
  assert.deepEqual(w.calls.filter(({ method }) => method === 'Fetch.disable').map(({ tabId }) => tabId).sort(), [1, 2])
})

test('Fetch rules anchor literal URLs while allowing an explicit leading wildcard', async t => {
  const w = await world(t)
  const disguised = { url: 'https://public.test/?next=' + url, method: 'GET' }
  for (const pattern of [url, url + '*']) {
    await w.ops.mockSet({ tabId: 1, urlPattern: pattern })
    const key = String(pattern.length)
    w.pause('literal-' + key)
    w.pause('suffix-' + key, disguised)
    await next()
    assert.deepEqual(w.actions('literal-' + key), ['Fetch.fulfillRequest'])
    assert.deepEqual(w.actions('suffix-' + key), ['Fetch.continueRequest'])
    await w.ops.mockClear({ tabId: 1 })
  }
  await w.ops.mockSet({ tabId: 1, urlPattern: '*' + url })
  w.pause('wildcard', disguised)
  await next()
  assert.deepEqual(w.actions('wildcard'), ['Fetch.fulfillRequest'])
})

test('protected requests pass mocks and protected downloads are blocked before a body read', async t => {
  const w = await world(t)
  const locked = 'https://secure.test/file'
  await addProtectedSite('secure.test')
  await w.ops.mockSet({ tabId: 1, urlPattern: '*' })
  w.pause('protected-mock', { url: locked })
  await next()
  assert.deepEqual(w.actions('protected-mock'), ['Fetch.continueRequest'])

  for (const mode of ['direct', 'fetch-redirect', 'network-redirect']) {
    w.command = async (method, p) => {
      if (p.type !== 'mouseReleased') return {}
      if (mode === 'fetch-redirect') {
        w.pause('redirect-source', { url: locked }, {
          responseStatusCode: 302, responseHeaders: [{ name: 'Location', value: url }], resourceType: 'Document',
        })
      }
      if (mode === 'network-redirect') {
        w.emit('Network.requestWillBeSent', {
          requestId: 'redirect-network', request: { url, method: 'GET' }, redirectResponse: { url: locked },
        })
      }
      w.pause(mode, { url: mode === 'direct' ? locked : url }, {
        responseStatusCode: 200, resourceType: 'Document',
        responseHeaders: [{ name: 'Content-Disposition', value: 'attachment' }],
        ...(mode === 'fetch-redirect' && { redirectedRequestId: 'redirect-source' }),
        ...(mode === 'network-redirect' && { networkId: 'redirect-network' }),
      })
      return {}
    }
    await assert.rejects(w.ops.clickAndDownload({ tabId: 1, x: 4, y: 4, timeoutMs: 1000 }), /USER_DENIED_SENSITIVE/)
    assert.deepEqual(w.actions(mode), ['Fetch.failRequest'])
    assert.equal(w.calls.find(({ params }) => params.requestId === mode).params.errorReason, 'BlockedByClient')
  }
  assert.ok(!w.calls.some(({ method }) => method === 'Fetch.getResponseBody'))
})

test('per-tab mock rules are bounded and a failed setup rolls back', async t => {
  const w = await world(t)
  await assert.rejects(w.ops.mockSet({ tabId: 1, urlPattern: url, headers: { Test: 'a\r\nb' } }), /MOCK_INVALID/)
  await assert.rejects(w.ops.mockSet({ tabId: 1, urlPattern: url, body: '汉'.repeat(2 * 1024 * 1024) }), /MOCK_INVALID/)
  w.command = async (method, params) => {
    if (method === 'Fetch.enable' && params.patterns.some(p => p.urlPattern === 'bad')) throw new Error('setup failed')
    return {}
  }
  await assert.rejects(w.ops.mockSet({ tabId: 1, urlPattern: 'bad' }), /setup failed/)
  assert.deepEqual(w.ops.mockList({ tabId: 1 }), { rules: [] })
  for (let n = 0; n < 20; n++) await w.ops.mockSet({ tabId: 1, urlPattern: url + n })
  await assert.rejects(w.ops.mockSet({ tabId: 1, urlPattern: url }), /MOCK_LIMIT/)
  assert.equal((await w.ops.mockSet({ tabId: 2, urlPattern: url })).count, 1)
  assert.deepEqual(await w.ops.mockClear({ tabId: 1 }), { removed: 20, count: 0 })
  assert.equal(w.ops.mockList({ tabId: 2 }).rules.length, 1)
})

test('HAR 1.2 contains sanitized headers, query, redirect and structured bodies', async t => {
  const w = await world(t)
  await w.ops.harStart({ tabId: 1 })
  S.lastUsed.set(1, 0)
  await detachIdle()
  assert.ok(S.attached.has(1))
  w.emit('Network.requestWillBeSentExtraInfo', { requestId: 'form', headers: [
    { name: 'COOKIE', value: 'raw-cookie' }, { name: 'X-Access-Token', value: 'raw-access-token' },
  ] })
  w.emit('Network.requestWillBeSent', {
    requestId: 'form', wallTime: 1_700_000_000, timestamp: 6,
    request: {
      method: 'POST', url: url + '?t%6Fken=raw-query&keep=visible',
      headers: { Authorization: 'Bearer raw-auth', 'Content-Type': 'application/x-www-form-urlencoded' },
      postData: 'PaSSwOrd=raw-password&pwd=raw-pwd&field=visible',
    },
  })
  w.emit('Network.responseReceivedExtraInfo', {
    requestId: 'form', statusCode: 302,
    headers: { 'Set-Cookie': 'raw-set-cookie', Location: '/done?sig=raw-signature&keep=visible' },
  })
  w.emit('Network.requestWillBeSent', {
    requestId: 'form', wallTime: 1_700_000_001, timestamp: 6.2, redirectHasExtraInfo: true,
    redirectResponse: { status: 302, mimeType: 'text/html' },
    request: { method: 'GET', url: 'https://example.test/done?sig=raw-signature&keep=visible' },
  })
  w.emit('Network.requestWillBeSentExtraInfo', { requestId: 'form', headers: { 'X-Trace': 'visible' } })
  w.emit('Network.responseReceived', {
    requestId: 'form', timestamp: 6.23, hasExtraInfo: false,
    response: { status: 200, statusText: 'OK', protocol: 'h2', mimeType: 'application/json',
      headers: [{ name: 'X-Session-Id', value: 'raw-session-id' }] },
  })
  w.emit('Network.loadingFinished', { requestId: 'form', timestamp: 6.25 })
  w.emit('Network.requestWillBeSent', {
    requestId: 'json', timestamp: 7,
    request: {
      method: 'POST', url, headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'raw-api' },
      postData: '{"rows":[{"userPassword":"raw-json","name":"visible","link":"https://example.test/?token=raw-post&keep=visible"}]}',
    },
  })
  w.emit('Network.loadingFailed', { requestId: 'json', timestamp: 7.1, errorText: 'net::ERR_INTERNET_DISCONNECTED' })
  w.command = async method => method === 'Network.getResponseBody'
    ? { body: '{"sessionToken":"raw-session","name":"visible","links":["/next?%73ig=raw-response","https://example.test/?pwd=raw-url"]}' } : {}
  const metadata = await w.ops.harExport({ tabId: 1 })
  assert.equal(w.calls.filter(({ method }) => method === 'Network.getResponseBody').length, 0)
  assert.equal(metadata.log.entries[1].response.content.text, undefined)
  const har = await w.ops.harExport({ tabId: 1, includeBodies: true, clear: true })
  assert.equal(har.log.version, '1.2')
  assert.equal(har.log.creator.name, 'DSH Chrome Bridge')
  const [form, redirect, json] = har.log.entries
  assert.deepEqual(Object.keys(form), ['startedDateTime', 'time', 'request', 'response', 'cache', 'timings'])
  assert.equal(form.startedDateTime, '2023-11-14T22:13:20.000Z')
  assert.equal(form.time, 200)
  assert.equal(Object.entries(form.timings).filter(([k, v]) => k !== 'ssl' && v >= 0).reduce((n, [, v]) => n + v, 0), form.time)
  assert.equal(form.response.status, 302)
  assert.equal(redirect.response.status, 200)
  assert.equal(json.response.status, 0)
  assert.equal(json.response._error, 'net::ERR_INTERNET_DISCONNECTED')
  assert.equal(new URL(form.request.url).searchParams.get('token'), redact)
  assert.deepEqual(form.request.queryString, [{ name: 'token', value: redact }, { name: 'keep', value: 'visible' }])
  assert.deepEqual(form.request.headers.filter(h => /authorization|cookie/i.test(h.name)).map(h => h.value), [redact, redact])
  assert.equal(form.response.headers.find(h => h.name === 'Set-Cookie').value, redact)
  assert.equal(form.request.headers.find(h => h.name === 'X-Access-Token').value, redact)
  assert.equal(redirect.response.headers.find(h => h.name === 'X-Session-Id').value, redact)
  assert.equal(redirect.request.headers.find(h => h.name === 'X-Trace').value, 'visible')
  assert.deepEqual(form.request.postData.params.map(p => p.value), [redact, redact, 'visible'])
  assert.equal(JSON.parse(json.request.postData.text).rows[0].userPassword, redact)
  assert.equal(new URL(JSON.parse(json.request.postData.text).rows[0].link).searchParams.get('token'), redact)
  const response = JSON.parse(redirect.response.content.text)
  assert.equal(response.sessionToken, redact)
  assert.equal(new URL(response.links[0], url).searchParams.get('sig'), redact)
  assert.equal(new URL(response.links[1]).searchParams.get('pwd'), redact)
  assert.doesNotMatch(JSON.stringify(har), /raw-/)
  assert.equal((await w.ops.harExport({ tabId: 1 })).log.entries.length, 0)
  assert.equal(w.calls.filter(({ method }) => method === 'Network.getResponseBody').length, 1)
  S.lastUsed.set(1, 0)
  await detachIdle()
  assert.ok(!S.attached.has(1))
})

test('HAR skips protected requests, redirect chains and requests made on protected pages', async t => {
  const w = await world(t)
  const secure = 'https://secure.test/'
  await w.ops.harStart({ tabId: 1 })
  await addProtectedSite('secure.test')
  const request = (requestId, requestUrl, extra = {}) => w.emit('Network.requestWillBeSent', {
    requestId, request: { url: requestUrl, method: 'GET' }, ...extra,
  })
  const finish = requestId => {
    w.emit('Network.responseReceived', { requestId, response: { status: 200, mimeType: 'text/plain' } })
    w.emit('Network.loadingFinished', { requestId })
  }
  request('public', url)
  finish('public')
  request('locked-later', 'https://later.test/data')
  finish('locked-later')
  await addProtectedSite('later.test')
  w.emit('Network.requestWillBeSentExtraInfo', { requestId: 'redirect', headers: { 'X-Private': 'protected-value' } })
  request('redirect', secure)
  request('redirect', url, { redirectHasExtraInfo: true, redirectResponse: { url: secure, status: 302 } })
  finish('redirect')
  request('becomes-protected', url)
  request('becomes-protected', secure, { redirectResponse: { url, status: 302 } })
  finish('becomes-protected')
  request('protected-iframe', url, { documentURL: secure })
  finish('protected-iframe')
  w.navigate(secure)
  request('public-from-protected', url)
  finish('public-from-protected')
  assert.deepEqual((await w.ops.harExport({ tabId: 1, includeBodies: true })).log.entries, [])
  assert.ok(!w.calls.some(({ method }) => method === 'Network.getResponseBody'))

  w.navigate('https://example.test/')
  w.command = async method => method === 'Network.getResponseBody' ? { body: 'public body' } : {}
  const { log } = await w.ops.harExport({ tabId: 1, includeBodies: true })
  assert.deepEqual(log.entries.map(entry => entry.request.url), [url])
  assert.equal(log.entries[0].response.content.text, 'public body')
  assert.deepEqual(w.calls.filter(({ method }) => method === 'Network.getResponseBody')
    .map(({ params }) => params.requestId), ['public'])
})

test('HAR retains at most 500 requests and fetches at most 50 capped UTF-8 bodies', async t => {
  const w = await world(t)
  await w.ops.harStart({ tabId: 1 })
  for (let i = 0; i < 501; i++) {
    const requestId = String(i)
    w.emit('Network.requestWillBeSent', { requestId, timestamp: i, request: { url: url + '/' + i, method: 'GET' } })
    w.emit('Network.responseReceived', { requestId, timestamp: i + 0.1, response: { status: 200, mimeType: 'text/plain' } })
    w.emit('Network.loadingFinished', { requestId, timestamp: i + 0.2 })
  }
  w.command = async method => method === 'Network.getResponseBody' ? { body: '汉'.repeat(90_000) } : {}
  const { log } = await w.ops.harExport({ tabId: 1, includeBodies: true, clear: true })
  assert.equal(log.entries.length, 500)
  assert.equal(log.entries[0].request.url, url + '/1')
  const bodies = log.entries.flatMap(e => e.response.content.text || [])
  assert.equal(bodies.length, 50)
  assert.equal(w.calls.filter(({ method }) => method === 'Network.getResponseBody').length, 50)
  for (const text of bodies) {
    assert.equal(Buffer.byteLength(text), 256 * 1024 - 1)
    assert.ok(!text.includes('\uFFFD'))
  }
})

test('HAR files use exclusive names and mode 0600, and tool output contains only a summary', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-har-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(path.join(dir, 'network.har'), 'existing')
  const har = { log: { version: '1.2', creator: { name: 'test', version: '1' }, entries: [{ request: { url } }] } }
  const exports = await Promise.all([writeHar(dir, 'network', har), writeHar(dir, 'network.har', har)])
  assert.deepEqual(exports.map(r => path.basename(r.file)).sort(), ['network (1).har', 'network (2).har'])
  assert.equal(await readFile(path.join(dir, 'network.har'), 'utf8'), 'existing')
  for (const { file } of exports) {
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), har)
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600)
  }
  const summaryKey = 'res.devtools.harSaved', upgradeKey = 'err.devtools.extension200'
  // The integration owner supplies production translations.
  const previous = [DICTS.en[summaryKey], DICTS.en[upgradeKey]]
  DICTS.en[summaryKey] = '%count requests, %size, %file, redacted'
  DICTS.en[upgradeKey] = 'Update the Chrome extension to v2.0'
  setPluginLocale('en')
  t.after(() => {
    for (const [i, key] of [summaryKey, upgradeKey].entries()) {
      if (previous[i] === undefined) delete DICTS.en[key]
      else DICTS.en[key] = previous[i]
    }
    setPluginLocale('zh')
  })
  const exec = { agent: { session: { header: { cwd: dir } } } }
  const summary = await mockHarAction(async (op, args, timeoutMs) => {
    assert.equal(timeoutMs, 75_000)
    assert.equal(op, 'harExport')
    assert.deepEqual(args, { tabId: 1, includeBodies: true, clear: false })
    return har
  }, 1, { action: 'har_export', to: 'workdir', filename: 'network', includeBodies: true }, exec)
  assert.match(summary, /1 requests.*network \(3\)\.har, redacted/)
  assert.ok(!summary.includes(url))
  await assert.rejects(mockHarAction(async () => { throw new Error('未知操作: harStart') },
    1, { action: 'har_start' }), /v2\.0/)
  const tool = buildDevtools({ resolveTab: async () => 1, TAB: 'Tab' })
  assert.deepEqual(tool.parameters.properties.action.enum,
    ['console', 'network', 'response', 'clear', 'mock', 'unmock', 'mocks', 'har_start', 'har_export'])
})

test('network log allows the protected-site confirmation window to complete', async () => {
  for (const reload of [false, true]) {
    await networkLog(async (op, args, timeoutMs) => {
      assert.equal(op, 'network')
      assert.equal(args.reload, reload)
      assert.ok(timeoutMs >= 65_000)
      return { requests: [] }
    }, 1, { reload })
  }
})

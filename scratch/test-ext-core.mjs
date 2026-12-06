// Exercise the complete service worker using local Chrome event and CDP doubles.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import vm from 'node:vm'

import { S, resetState, MAX_INBOX_BYTES } from '../plugin/vendor/extension/sw/state.js'
import { boot, getOps } from '../plugin/vendor/extension/sw/boot.js'
import { addPreHook, handle } from '../plugin/vendor/extension/sw/dispatch.js'
import { detachIdle, onCdpEvent, onTabAttached, onTabDetached, shouldKeepAlive } from '../plugin/vendor/extension/sw/cdp.js'
import { registerOps } from '../plugin/vendor/extension/sw/ops.js'
import { connect, sweepInbox } from '../plugin/vendor/extension/sw/native.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
const noop = async () => {}
function event() {
  const listeners = new Set()
  return {
    addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn),
    emit: (...args) => [...listeners].map(fn => fn(...args)), listeners,
  }
}

async function world(t, { debugged = [], lang = 'en' } = {}) {
  const calls = [], posted = [], injections = [], badges = [], detached = [], saved = {}, timers = new Set()
  const tab = id => ({ id, title: 'Test ' + id, url: 'https://example.test/' + id, windowId: 1, pinned: true })
  const port = { postMessage: msg => posted.push(msg), onMessage: event(), onDisconnect: event() }
  const store = { get: async () => saved, set: async values => Object.assign(saved, values) }
  const chrome = {
    runtime: { id: 'test', getManifest: () => ({ version: '1.16.0' }), connectNative: () => port,
      onMessage: event(), onStartup: event(), onInstalled: event() },
    storage: { local: store, session: store }, i18n: { getUILanguage: () => lang },
    action: { setBadgeText: ({ text }) => badges.push(text), setBadgeBackgroundColor: noop, setIcon: noop, setTitle: noop },
    tabs: { get: async id => tab(id), query: async () => [tab(1), tab(2)], update: noop,
      onRemoved: event(), onCreated: event(), onUpdated: event() },
    tabGroups: { query: async () => [] }, windows: { onRemoved: event(), update: noop },
    commands: { onCommand: event(), getAll: async () => [{ name: 'emergency-stop', shortcut: 'Ctrl+Q' }] },
    alarms: { create() {}, onAlarm: event() },
    debugger: { getTargets: async () => debugged.map(tabId => ({ tabId, attached: true })),
      attach: noop, detach: async ({ tabId }) => detached.push(tabId), onDetach: event(), onEvent: event() },
    scripting: { executeScript: async details => { injections.push(details) } },
  }
  const docContexts = new Map()
  const docCtx = id => {
    if (!docContexts.has(id)) docContexts.set(id, vm.createContext({ window: {}, performance: { timeOrigin: 1000 + id }, location: { href: tab(id).url } }))
    return docContexts.get(id)
  }
  const w = { chrome, port, calls, posted, saved, injections, badges, detached, tab, timers, command: async () => ({}) }
  chrome.debugger.sendCommand = async ({ tabId }, method, params) => {
    calls.push({ tabId, method, params })
    const res = await w.command(method, params, tabId)
    if (method === 'Runtime.evaluate' && res && typeof res === 'object' && !('result' in res) && !('exceptionDetails' in res) &&
        String(params?.expression || '').includes('__dshDocToken')) {
      return { result: { value: vm.runInContext(params.expression, docCtx(tabId)) } }
    }
    return res
  }
  const originalChrome = globalThis.chrome
  globalThis.chrome = chrome
  t.after(() => { globalThis.chrome = originalChrome })
  resetState()
  const schedule = globalThis.setTimeout
  const cancel = globalThis.clearTimeout
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    const timer = schedule(() => { timers.delete(timer); fn(...args) }, ms)
    timers.add(timer)
    return timer
  })
  t.mock.method(globalThis, 'clearTimeout', timer => { cancel(timer); timers.delete(timer) })
  t.after(() => { for (const timer of timers) cancel(timer) })
  boot()
  w.ops = getOps()
  w.bridge = (msg, tabId = 1, id = 'test') => chrome.runtime.onMessage.emit(msg, { id, tab: tab(tabId) }, () => {})
  w.popup = msg => new Promise(resolve => chrome.runtime.onMessage.emit(msg, { id: 'test' }, resolve))
  w.request = async (op, args = {}, extra = {}) => {
    const id = randomUUID()
    await handle({ id, op, args, ...extra })
    const reply = posted.find(m => m.id === id)
    if (!reply.ok) throw new Error(reply.error)
    return reply.result
  }
  await tick()
  return w
}

test('CDP allowlist, cookie URL scope, extension-page precedence, gestures and upload paths', async t => {
  const w = await world(t)
  for (const method of ['Target.createTarget', 'Browser.close', 'Storage.getCookies', 'DOM.setFileInputFiles',
    'Network.getAllCookies', 'Page.addScriptToEvaluateOnNewDocument', 'Debugger.enable', 'Security.enable',
    'Fetch.enable', 'Runtime.compileScript', 'SystemInfo.getInfo']) {
    await assert.rejects(w.request('cdp', { tabId: 1, method }), new RegExp('CDP 方法不在允许列表内: ' + method))
  }
  await assert.rejects(w.request('cdp', { tabId: 1, method: 'Target.createTarget', params: { url: 'chrome-extension://test/' } }), /扩展页面/)
  for (const urls of [undefined, [], ['file:///tmp/a'], ['https://ok.test', 'chrome://settings']])
    await assert.rejects(w.request('cdp', { tabId: 1, method: 'Network.getCookies', params: { urls } }), /urls/)
  for (const method of ['DOM.getDocument', 'Accessibility.getFullAXTree', 'Input.dispatchKeyEvent', 'CSS.enable',
    'Overlay.enable', 'Emulation.setFocusEmulationEnabled', 'Log.enable', 'Network.getCookies',
    'Network.getResponseBody', 'Runtime.evaluate', 'Page.getFrameTree'])
    await w.request('cdp', { tabId: 1, method, params: { urls: ['https://example.test/'] } })
  for (const userGesture of [undefined, true, 'true']) {
    await w.request('eval', { tabId: 1, expression: '1', userGesture })
    assert.equal(w.calls.at(-1).params.userGesture, userGesture === true)
  }
  for (const path of ['a', '/tmp/.hidden/a', '/tmp/../a', '/tmp/a\0b', 'C:\\tmp\\.x']) {
    await assert.rejects(w.ops.upload({ files: [path], tabId: 1 }), /路径/)
    if (!path.includes('.hidden') && !path.endsWith('.x')) await assert.rejects(w.ops.clickAndDownload({ downloadDir: path }), /路径/)
  }
  await w.request('dialog', { tabId: 1, text: '' })
  assert.equal(w.calls.at(-1).params.promptText, '')
})

test('attach single flight, generation invalidation and worker-restart idle release', async t => {
  const w = await world(t, { debugged: [9] })
  assert(S.attached.has(9) && S.lastUsed.has(9))
  let attaches = 0, release
  w.chrome.debugger.attach = async () => { attaches++ }
  w.command = async method => {
    if (method === 'Emulation.setFocusEmulationEnabled') await new Promise(r => { release = r })
    return {}
  }
  const a = w.ops.attach({ tabId: '1' }), b = w.ops.attach({ tabId: 1 })
  await tick()
  assert(!S.attached.has(1))
  assert.equal(w.calls.filter(c => c.method.endsWith('.enable')).length, 5)
  release()
  await Promise.all([a, b])
  assert.equal(attaches, 1)
  const invalid = w.ops.attach({ tabId: 2 })
  await tick()
  w.chrome.debugger.onDetach.emit({ tabId: 2 }, 'target_closed')
  release()
  await assert.rejects(invalid, /断开/)
  assert(!(S.attached.has(2) || S.ensureInflight.has(2)))
  S.lastUsed.set(1, 0)
  S.lastUsed.set(9, 0)
  S.choosers.set(1, { at: Date.now() })
  await detachIdle()
  assert(w.detached.includes(9))
  assert(!w.detached.includes(1))
})

test('yellow-bar stop, shortcut and popup release tabs and preserve pause authority', async t => {
  const w = await world(t, { debugged: [1, 2] })
  S.dialogs.set(1,{})
  w.chrome.debugger.onDetach.emit({ tabId: 1 }, 'canceled_by_user')
  await tick()
  const st = await w.ops.panel({})
  assert.equal(st.pauseReason, 'canceled_by_user')
  assert.equal(w.saved.paused, true)
  assert.equal(w.badges.at(-1), '⏸')
  assert(!S.dialogs.has(1))
  assert(w.detached.includes(2))
  await assert.rejects(w.ops.panel({ action: 'pause', on: false }), /只能/)
  await assert.rejects(w.request('key', { tabId: 1, key: 'Enter' }), /暂停/)
  assert.equal((await w.request('diagnostics')).paused, true)
  w.chrome.commands.onCommand.emit('emergency-stop')
  await tick()
  assert.equal(w.saved.pauseReason, 'shortcut')
  const result = await w.popup({ popup: 'emergencyStop' })
  assert.equal(result.shortcut, 'Ctrl+Q')
  assert.equal(result.pauseReason, 'popup-stop')
})

test('writes serialize per tab, reads and other tabs proceed while a write is pending', async t => {
  const w = await world(t)
  const entered = []
  let release
  w.ops.focus = async ({ tabId, selector }) => {
    entered.push(selector)
    if (selector === 'a') await new Promise(r => { release = r })
    return { tabId }
  }
  const first = w.request('focus', { tabId: 1, selector: 'a' })
  const second = w.request('focus', { tabId: 1, selector: 'b' })
  await w.request('focus', { tabId: 2, selector: 'c' })
  await w.request('ping')
  assert.deepEqual(entered, ['a', 'c'])
  release()
  await Promise.all([first, second])
  assert.deepEqual(entered, ['a', 'c', 'b'])
  assert.equal(S.tabQueues.size, 0)
})

test('chunk assembly accepts empty strings once, enforces TTL, id and total byte bounds', async t => {
  const w = await world(t)
  const part = (id, seq, data, total = 2) => w.port.onMessage.emit({ id, chunk: { seq, total }, data })
  part('c', 0, '')
  part('c', 0, '')
  assert.equal(S.inbox.get("c").received, 1)
  part('c', 1, '{"op":"ping","id":"reassembled"}')
  await tick()
  assert(w.posted.find(m => m.id === 'reassembled')?.ok)
  for (let i = 0; i < 65; i++) part(i + 1, 0, '字')
  assert.equal(S.inbox.size, 64)
  assert.equal(S.inbox.get(1).bytes, 3)
  S.inbox.get(1).at -= 30001
  sweepInbox()
  assert(!S.inbox.has(1))
  S.inbox.get(2).bytes = MAX_INBOX_BYTES - 1
  part(70, 0, '字')
  assert(!S.inbox.has(70))
})

function pageDouble() {
  const seen = []
  const cursor = { version: 5, move: () => 0, click() {}, beginAgent: ms => seen.push(ms),
    endAgent: ms => seen.push(ms), label: str => seen.push(str), takeover: () => null }
  const style = { visibility: 'visible', display: 'block', opacity: '1', webkitTextSecurity: 'none' }
  const win = { __dshCursor: cursor, getComputedStyle: () => style }
  const node = (tag, text) => ({ tagName: tag, innerText: text, getRootNode: () => ({}),
    contains(other) { return this === other }, getAttribute: () => '', scrollIntoView() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 40 }) })
  const target = node('BUTTON', 'Save'), cover = { ...node('DIV', 'Overlay'), id: 'cover' }
  const input = { tagName: 'INPUT', type: 'text', ownerDocument: { defaultView: win } }
  const document = { querySelector: () => target, querySelectorAll: () => [target], activeElement: input,
    elementFromPoint: () => cover, createTreeWalker: () => ({ nextNode: () => null }) }
  const env = vm.createContext({ window: win, document, getComputedStyle: () => style, NodeFilter: { SHOW_TEXT: 4 },
    setTimeout: () => {}, requestAnimationFrame: cb => cb() })
  return { seen, cursor, input, style, command: async (method, params) => method === 'Runtime.evaluate'
    ? { result: { value: await vm.runInContext(params.expression, env) } } : {} }
}

test('local cursor, right double clicks, cover hints, opened tabs, takeover and redacted labels', async t => {
  const w = await world(t), page = pageDouble()
  w.command = async (method, params) => {
    if (params.type === 'mouseReleased') w.chrome.tabs.onCreated.emit({ ...w.tab(2), openerTabId: 1 })
    return page.command(method, params)
  }
  for (const op of ['clickEl', 'clickText']) {
    const result = await w.request(op, { tabId: 1, text: 'Save', selector: '#save', clickCount: 2, button: 'right', script: 'throw Error("remote source")' })
    assert.equal(result.occluded.id, 'cover')
    assert.equal(result.openedTabs[0].id, 2)
    const click = w.calls.findLast(c => c.params.type === 'mousePressed')
    assert.equal(click.params.clickCount, 2)
    assert.equal(click.params.buttons, 2)
    assert.equal(click.params.button, 'right')
  }
  assert(w.injections.some(i => i.world === 'MAIN' && i.files?.[0] === 'in-page-cursor.js'))
  assert(page.seen.includes('Click Save'))
  page.cursor.takeover = () => ({ type: 'keydown', at: Date.now() })
  await w.request('type', { tabId: 1, text: 'foo' })
  S.agentInputUntil.clear()
  w.bridge({ bridgeEvent: 'userInput', type: 'keydown' })
  await assert.rejects(w.request('type', { tabId: 1, text: 'foo' }), /^Error: USER_ACTIVE /)
  for (const [fields, text, expected] of [
    [{}, 'hello', 'hello'], [{ type: 'tel' }, 'hello', '••••••'], [{ name: 'account-pin' }, 'short', '••••••'],
    [{ id: 'api_key' }, 'short', '••••••'], [{ autocomplete: 'one-time-code' }, 'test', '••••••'],
    [{ inputMode: 'numeric' }, 'abc', '••••••'], [{}, '1234', '••••••'],
    ...['verification', 'mfa', '2fa', 'userPin', 'cvc', 'passcode'].map(id => [{ id }, 'short', '••••••']),
    [{}, '1 2 3 4 5 6', '••••••'], [{}, 'sk-exampleCredential', '••••••'],
  ]) {
    Object.assign(page.input, { type: 'text', name: '', id: '', autocomplete: '', inputMode: '' }, fields)
    await w.request('type', { tabId: 1, text, force: true })
    assert.equal(page.seen.filter(x => typeof x === 'string').at(-1), 'Type ' + expected)
  }
})

test('navigation errors clean waiters immediately and concurrent waiters survive a failed navigation', async t => {
  const w = await world(t)
  w.command = async (method, params) => params.url === 'bad' ? { errorText: 'net::ERR_CONNECTION_REFUSED' } : {}
  const one = w.ops.nav({ tabId: 1, url: 'ok' })
  await assert.rejects(w.ops.nav({ tabId: 1, url: 'bad' }), /ERR_CONNECTION_REFUSED/)
  assert.equal(S.loadWaiters.get(1).size, 1)
  w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.loadEventFired', {})
  assert((await one).loaded)
  assert.equal(S.loadWaiters.size, 0)
})

test('download intercepts target Fetch attachments and page blobs, cleans hooks on error and timeout', async t => {
  const w = await world(t)
  let mode = 'fetch', targetUrl = 'https://example.test/export'
  let responseBody = { body: Buffer.from('a,b\n1,2\n').toString('base64'), base64Encoded: true }
  let capturedDlId = ''
  const continued = []
  const failedReq = []
  w.command = async (method, p) => {
    if (method === 'Runtime.evaluate' && p.expression?.includes('__dshClickDl = state')) {
      capturedDlId = /const id = "([^"]+)"/.exec(p.expression)?.[1] || ''
      return { result: { value: true } }
    }
    if (method === 'Runtime.evaluate' && p.expression === 'window.__dshClickDl || null') {
      if (mode === 'blob') return { result: { value: { id: capturedDlId, status: 'done', url: 'blob:https://example.test/1', filename: 'b.txt', type: 'text/plain', size: 7 } } }
      return { result: { value: { id: capturedDlId, status: 'idle' } } }
    }
    if (method === 'Fetch.continueResponse') { continued.push(p.requestId); return {} }
    if (method === 'Fetch.failRequest') { failedReq.push(p.requestId); return {} }
    if (method === 'Fetch.getResponseBody') return responseBody
    if (p.type === 'mouseReleased') {
      const emit = (tabId, ev) => w.chrome.debugger.onEvent.emit({ tabId }, 'Fetch.requestPaused', ev)
      if (mode === 'fetch') {
        emit(2, { requestId: 'other-tab', resourceType: 'Document', responseStatusCode: 200, responseHeaders: [{ name: 'Content-Disposition', value: 'attachment; filename="x.csv"' }], request: { url: 'https://example.test/x.csv' } })
        emit(1, { requestId: 'xhr-pass', resourceType: 'Fetch', responseStatusCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], request: { url: 'https://example.test/api' } })
        emit(1, { requestId: 'dl-1', resourceType: 'Document', responseStatusCode: 200, responseHeaders: [{ name: 'Content-Disposition', value: 'attachment; filename="a.csv"' }, { name: 'Content-Type', value: 'text/csv' }], request: { url: targetUrl } })
      } else if (mode === 'huge') {
        emit(1, { requestId: 'dl-huge', resourceType: 'Document', responseStatusCode: 200, responseHeaders: [{ name: 'Content-Disposition', value: 'attachment' }, { name: 'Content-Length', value: String(45 * 1024 * 1024 + 1) }], request: { url: 'https://example.test/huge.bin' } })
      } else if (mode === 'private-nip') {
        emit(1, { requestId: 'dl-nip', resourceType: 'Document', responseStatusCode: 200, responseHeaders: [{ name: 'Content-Disposition', value: 'attachment' }], request: { url: 'http://127.0.0.1.nip.io/secret.csv' } })
      } else if (mode === 'private-ip') {
        w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Network.requestWillBeSent', { requestId: 'net-priv', request: { method: 'GET', url: 'https://rebind.example/secret.csv' }, type: 'Document' })
        w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Network.responseReceived', { requestId: 'net-priv', type: 'Document', response: { status: 200, mimeType: 'text/csv', remoteIPAddress: '127.0.0.1' } })
        emit(1, { requestId: 'dl-priv', networkId: 'net-priv', resourceType: 'Document', responseStatusCode: 200, responseHeaders: [{ name: 'Content-Disposition', value: 'attachment' }], request: { url: 'https://rebind.example/secret.csv' } })
      }
    }
    return {}
  }
  const count = w.chrome.debugger.onEvent.listeners.size
  const download = (timeoutMs = 1000) => w.ops.clickAndDownload({ tabId: 1, x: 4, y: 4, timeoutMs })
  const attach = w.chrome.debugger.attach
  w.chrome.debugger.attach = async () => { throw new Error('attach failed') }
  await assert.rejects(download(), /attach failed/)
  assert.equal(S.activeDownload, null)
  w.chrome.debugger.attach = attach
  const r1 = await download()
  assert.equal(r1.source, 'fetch')
  assert.equal(r1.disposition, 'attachment; filename="a.csv"')
  assert.equal(Buffer.from(r1.body, 'base64').toString('utf8'), 'a,b\n1,2\n')
  assert.ok(continued.includes('xhr-pass'))
  assert.ok(failedReq.includes('dl-1'))

  for (targetUrl of ['data:text/csv,hello', 'file:///x', 'http://127.1/a', 'http://192.168.1.1/', 'http://[::1]/', 'http://[::ffff:a00:1]/', 'http://localtest.me/a']) {
    await assert.rejects(download(), /来源/)
  }
  assert.equal(w.calls.filter(c => c.method === 'Fetch.getResponseBody').length, 1)
  targetUrl = 'https://example.test/export'
  responseBody = { body: '文'.repeat(15 * 1024 * 1024 + 1), base64Encoded: false }
  await assert.rejects(download(), /45MB/)
  responseBody = { body: 'A'.repeat(60 * 1024 * 1024) + 'AA==', base64Encoded: true }
  await assert.rejects(download(), /45MB/)
  responseBody = null

  mode = 'blob'
  const r2 = await download()
  assert.equal(r2.source, 'page')
  assert.equal(r2.suggestedFilename, 'b.txt')
  assert.equal(r2.size, 7)

  assert.equal(w.injections.at(-1).args[1], false)
  mode = 'huge'
  await assert.rejects(download(), /45MB/)

  mode = 'private-nip'
  await assert.rejects(download(), /不允许抓取/)

  mode = 'private-ip'
  await assert.rejects(download(), /不允许抓取/)

  mode = 'timeout'
  await assert.rejects(download(100), /超时/)
  assert.equal(w.injections.at(-1).args[1], true)
  assert.ok(w.calls.some(c => c.method === 'Fetch.disable'))
  assert.equal(w.chrome.debugger.onEvent.listeners.size, count)
  assert.equal(S.cdpEvents.size, 0)
})

test('handoff page, popup, replacement, deadline and pause', async t => {
  const w = await world(t)
  w.command = async () => ({ result: { value: 'done' } })
  const handoff = (timeoutMs = 1200) => w.ops.handoff({ tabId: 1, reason: 'Review', timeoutMs })
  const old = handoff()
  const current = handoff()
  assert((await old).aborted)
  await tick()
  const state = await w.popup({ popup: 'state' })
  assert.equal(state.handoff.reason, 'Review')
  assert.equal(w.badges.at(-1), '✋')
  assert.equal((await w.popup({ popup: 'handoffDone', id: 'stale' })).handoffConfirmed, false)
  assert(S.activeHandoff)
  assert.equal((await w.popup({ popup: 'handoffDone', id: state.handoff.id })).handoffConfirmed, true)
  const done = await current
  assert.equal(done.by, 'popup')
  assert.equal(done.url, w.tab(1).url)
  const resumed = handoff()
  await tick()
  const id = S.activeHandoff.id
  const mounts = () => w.injections.filter(i => i.world === 'ISOLATED' && i.args?.[0]?.id === id)
  w.chrome.tabs.onUpdated.emit(1, { status: 'complete' }, w.tab(1))
  w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.loadEventFired', {})
  assert.equal(mounts().length, 3)
  for (const op of ['click', 'clickEl', 'clickText', 'type', 'key', 'select', 'upload', 'focus', 'hover', 'scroll', 'nav', 'clickAndDownload', 'eval', 'cdp'])
    await assert.rejects(w.request(op, { tabId: '1', force: true }), /正在等待用户完成交接/)
  await w.request('eval', { tabId: 2, expression: '1' })
  const msg = { bridgeEvent: 'handoffDone', id }
  w.bridge(msg, 2)
  w.bridge(msg, 1, 'other')
  w.bridge({ ...msg, id: 'stale' })
  await tick()
  assert.equal(S.activeHandoff.id, id)
  // Exercise the actual injected button callback against a closed shadow root.
  let button, shadowMode, removed = false, stopped = false
  const node = () => ({ style: {}, append() {}, setAttribute() {}, addEventListener(type, fn) { button = fn },
    attachShadow({ mode }) { shadowMode = mode; return node() }, remove() { removed = true } })
  const ctx = { document: { createElement: node, documentElement: node() },
    chrome: { runtime: { sendMessage: async m => w.bridge(m) } } }
  const injection = mounts()[0]
  vm.runInNewContext('(' + injection.func + ')(' + JSON.stringify(injection.args[0]) + ')', ctx)
  assert.equal(shadowMode, 'closed')
  button({ isTrusted: false })
  assert.equal(removed, false)
  button({ isTrusted: true, stopPropagation() { stopped = true } })
  assert(removed && stopped)
  assert.equal((await resumed).by, 'page')
  assert.equal((await handoff(25)).timedOut, true)
  const last = handoff()
  await tick()
  await w.popup({ popup: 'emergencyStop' })
  assert((await last).aborted)
  assert.equal(S.activeHandoff, null)
  assert(w.injections.some(i => i.world === 'ISOLATED' && String(i.func).includes('delete globalThis.__dshHandoff')))
})

test('network idle, matched requests, and new-tab filters including initially empty URLs', async t => {
  const w = await world(t)
  const network = (id, method, params) => w.chrome.debugger.onEvent.emit({ tabId: id }, 'Network.' + method, params)
  const req = { requestId: '1', request: { method: 'GET', url: 'https://example.test/data' }, type: 'Fetch' }
  network(1, 'requestWillBeSent', req)
  network(2, 'requestWillBeSent', req)
  await assert.rejects(w.ops.networkIdle({ tabId: 1, timeoutMs: 25 }), /超时/)
  network(1, 'responseReceived', { requestId: '1', response: { status: 201 } })
  network(1, 'loadingFinished', { requestId: '1' })
  S.NET.forEach(r => { r.at -= 10000 })
  await assert.rejects(w.ops.networkIdle({ tabId: 1, urlFilter: '/data', since: Date.now(), timeoutMs: 10 }), /超时/)
  const found = await w.ops.networkIdle({ tabId: 1, urlFilter: '/data' })
  assert.equal(found.status, 201)
  assert.equal(found.method, 'GET')
  network(1, 'requestWillBeSent', { ...req, type: 'EventSource' })
  assert((await w.ops.networkIdle({ tabId: 1, idleMs: 10 })).idle)
  const wait = w.ops.waitNewTab({ openerTabId: 1, urlFilter: '/match' })
  w.chrome.tabs.onCreated.emit({ id: 2, openerTabId: 3, url: 'https://example.test/match' })
  w.chrome.tabs.onCreated.emit({ id: 3, openerTabId: 1 })
  w.chrome.tabs.onUpdated.emit(3, {}, { id: 3, url: 'https://example.test/match', title: 'match' })
  assert.equal((await wait).tabId, 3)
  assert.equal((await w.ops.waitNewTab({ openerTabId: 1, urlFilter: '/match', timeoutMs: 10 })).tabId, 3)
  w.chrome.tabs.onRemoved.emit(3)
  await assert.rejects(w.ops.waitNewTab({ openerTabId: 1, timeoutMs: 10 }), /超时/)
  assert.equal(w.chrome.tabs.onCreated.listeners.size + w.chrome.tabs.onUpdated.listeners.size, 2)
  assert.equal(S.tabCreated.size + S.tabUpdated.size, 0)
})

test('disconnect diagnostics retain host error until first new message', async t => {
  const w = await world(t)
  w.chrome.runtime.lastError = { message: 'Specified native messaging host not found.' }
  w.port.onDisconnect.emit()
  const state = await w.popup({ popup: 'state' })
  assert.equal(state.disconnectReason, 'hostNotFound')
  assert.equal(state.disconnectError, w.chrome.runtime.lastError.message)
  connect()
  w.port.onMessage.emit({ hostPong: true })
  const report = await w.ops.diagnostics()
  assert.equal(report.disconnectReason, null)
  assert.equal(report.version, '1.16.0')
  assert(report.text.includes('DSH Bridge') && Array.isArray(report.logs))
})

test('transport timeout reaches CDP and settled commands clear their watchdogs', async t => {
  const w = await world(t)
  const baseline = w.timers.size
  await w.request('eval', { tabId: 1, expression: 'true' }, { timeoutMs: 600000 })
  assert.equal(w.timers.size, baseline)
  w.command = () => new Promise(() => {})
  const at = Date.now()
  await assert.rejects(w.request('shot', { tabId: 1 }, { timeoutMs: 1000 }), /没回应/)
  assert(Date.now() - at < 4000)
  assert.equal(S.inflight.size, 0)
  assert(w.timers.size <= baseline)
})

test('closing a handoff tab aborts and restores its badge', async t => {
  const w = await world(t)
  const handoff = w.ops.handoff({ tabId: 1, focus: false })
  await tick()
  w.chrome.tabs.onRemoved.emit(1)
  assert((await handoff).aborted)
  assert.equal((await w.ops.panel({})).handoff, null)
  assert.notEqual(w.badges.at(-1), '✋')
})

test('isolated trusted input is idempotent in every frame, even with cursor off, and raw drag input yields no takeover', async t => {
  const w = await world(t)
  S.showCursor = false
  await w.ops.attach({ tabId: 1 })
  const inputScripts = () => w.injections.filter(i => i.world === 'ISOLATED' && i.target.tabId === 1 && i.target.allFrames)
  assert.equal(inputScripts().length, 1)
  w.chrome.tabs.onUpdated.emit(1, { status: 'complete' }, w.tab(1))
  w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.loadEventFired', {})
  assert.equal(inputScripts().length, 3)
  const handlers = new Map(), messages = []
  let now = 1000
  const ctx = vm.createContext({ performance: { now: () => now },
    window: { addEventListener(type, fn, opts) {
      assert(opts.passive && opts.capture && !handlers.has(type))
      handlers.set(type, fn)
    } }, chrome: { runtime: { sendMessage: async msg => { messages.push(msg); w.bridge(msg) } } } })
  for (const injection of inputScripts()) vm.runInContext('(' + injection.func + ')()', ctx)
  const fire = (type, trusted = true, extra = {}) => handlers.get(type)({ type, isTrusted: trusted, ...extra })
  fire('keydown', false)
  assert.equal(messages.length, 0)
  w.command = async method => {
    if (method.startsWith('Input.')) fire('pointerdown')
    return {}
  }
  await w.request('cdp', { tabId: 1, method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed' } })
  assert.equal(messages.length, 1)
  assert.equal(S.userTakeover.size, 0)
  S.agentInputUntil.set(1, 0)
  fire('keydown', true, { key: 'a', code: 'KeyA' })
  assert.equal(messages.length, 2)
  assert.equal(S.userTakeover.get(1).type, 'keydown')
  fire('keydown', true, { key: 'a', code: 'KeyA', repeat: true })
  assert.equal(messages.length, 3)
  fire('keydown', true, { key: 'a', code: 'KeyA', repeat: true })
  assert.equal(messages.length, 3)
  now += 201
  fire('keydown', true, { key: 'a', code: 'KeyA', repeat: true })
  assert.equal(messages.length, 4)
  assert.equal(S.userTakeover.get(1).type, 'keydown')
  await assert.rejects(w.request('key', { tabId: 1, key: 'Enter' }), /USER_ACTIVE/)
  S.userTakeover.get(1).at -= 12001
  await w.request('key', { tabId: 1, key: 'Enter' })
  await w.ops.detach({ tabId: 1 })
  assert.equal(S.userTakeover.size + S.agentInputUntil.size, 0)
  w.bridge({ bridgeEvent: 'userInput', type: 'keydown' })
  assert.equal(S.userTakeover.size, 0)
})

test('transport deadline caps navigation, panel pause records its source and cookies stay on host', async t => {
  const w = await world(t)
  w.ops.nav = async ({ timeoutMs }) => ({ timeoutMs })
  for (const [asked, host, expected] of [[undefined, 60000, 30000], [45000, 60000, 45000], [15000, 11000, 9500]]) {
    const r = await w.request('nav', { tabId: 1, timeoutMs: asked }, { timeoutMs: host })
    assert(r.timeoutMs <= expected && r.timeoutMs > expected - 1000)
  }
  for (const suffix of ['com.cn', 'co.uk', 'github.io']) {
    const url = 'https://a.' + suffix
    w.chrome.tabs.get = async id => ({ ...w.tab(id), url })
    const getCookies = urls => w.request('cdp', { tabId: 1, method: 'Network.getCookies', params: { urls } })
    await getCookies([url + '/download'])
    await assert.rejects(getCookies([url, 'https://b.' + suffix]), /同主机/)
  }
  await w.ops.panel({ action: 'pause', on: true })
  assert.equal(w.saved.pauseReason, 'panel')
})

test('FileSaver detached-anchor dispatch captures bytes, restores prototypes and drops interrupted buffers', async t => {
  const w = await world(t)
  class Target { dispatchEvent() { return true } }
  class Anchor extends Target { click() {} }
  const originalDispatch = Target.prototype.dispatchEvent, originalClick = Anchor.prototype.click
  let signal, releaseBody, deferBody = false, timedOut = false
  const page = vm.createContext({ window: {}, EventTarget: Target, HTMLAnchorElement: Anchor,
    URL: { revokeObjectURL() {} }, document: { addEventListener() {}, removeEventListener() {} },
    AbortController, fetch: async (_url, opts) => {
      signal = opts.signal
      return { ok: true, headers: { get: () => 'text/csv' },
        arrayBuffer: async () => deferBody ? new Promise(r => { releaseBody = r }) : new Uint8Array([65]).buffer }
    } })
  const execute = js => vm.runInContext(js, page)
  w.command = async (method, params) => {
    if (method === 'Runtime.evaluate') return { result: { value: execute(params.expression) } }
    if (params.type === 'mouseReleased') {
      const a = Object.assign(new Anchor(), { href: 'blob:https://example.test/export', download: 'report.csv' })
      assert.equal(a.dispatchEvent({ type: 'click' }), false)
    }
    return {}
  }
  const inject = w.chrome.scripting.executeScript
  w.chrome.scripting.executeScript = async i => {
    if (i.func && i.args?.length === 2 && i.world === 'MAIN') {
      execute('(' + i.func + ')(...' + JSON.stringify(i.args) + ')')
      timedOut = i.args[1]
    } else await inject(i)
  }
  const run = timeoutMs => w.ops.clickAndDownload({ tabId: 1, x: 1, y: 2, timeoutMs })
  const ok = await run(1000)
  assert.deepEqual([ok.source, ok.suggestedFilename, ok.size], ['page', 'report.csv', 1])
  assert.equal(page.window.__dshDl[ok.dlId].buf[0], 65)
  assert.equal(Anchor.prototype.click, originalClick)
  assert.equal(Target.prototype.dispatchEvent, originalDispatch)
  deferBody = true
  await assert.rejects(run(200), /超时/)
  assert(timedOut && signal.aborted)
  releaseBody(new ArrayBuffer(1))
  await tick()
  assert.deepEqual(Object.keys(page.window.__dshDl), [ok.dlId])
  assert.equal(Target.prototype.dispatchEvent, originalDispatch)
})

test('registered operations, request gates and CDP subscriptions use the running dispatcher', async t => {
  const w = await world(t)
  registerOps({ echo: async ({ value }) => value })
  const removeGate = addPreHook(async ({ op }) => {
    if (op === 'echo') throw new Error('confirmation required')
  })
  await assert.rejects(w.request('echo', { value: 42 }), /confirmation required/)
  removeGate()
  assert.equal(await w.request('echo', { value: 42 }), 42)

  const lifecycle = [], events = []
  const removeAttach = onTabAttached(id => lifecycle.push(['attach', id]))
  const removeDetach = onTabDetached((id, reason) => lifecycle.push(['detach', id, reason]))
  const removeEvent = onCdpEvent((src, method) => events.push([src.tabId, method]))
  await w.ops.attach({ tabId: 1 })
  await w.ops.attach({ tabId: 1 })
  w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Test.first', {})
  removeEvent()
  w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Test.second', {})
  assert.deepEqual(events, [[1, 'Test.first']])

  S.lastUsed.set(1, 0)
  const release = shouldKeepAlive(id => id === 1)
  await detachIdle()
  assert(S.attached.has(1))
  release()
  await detachIdle()
  w.chrome.debugger.onDetach.emit({ tabId: 1 }, 'target_closed')
  assert.deepEqual(lifecycle, [['attach', 1], ['detach', 1, 'idle']])
  removeAttach()
  removeDetach()
})

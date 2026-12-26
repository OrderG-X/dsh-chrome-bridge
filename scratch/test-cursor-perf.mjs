// Regression tests for cursor visibility/recovery, offscreen clickText,
// stale-click guards, shot --sel, and v2.0.2 performance optimizations.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { CHOOSER_WAIT_MS, S, resetState } from '../plugin/vendor/extension/sw/state.js'
import { boot, getOps } from '../plugin/vendor/extension/sw/boot.js'
import { handle } from '../plugin/vendor/extension/sw/dispatch.js'
import { releaseAllTabs, releaseTab } from '../plugin/vendor/extension/sw/popup-api.js'
import { downscaleBitmap } from '../plugin/vendor/extension/sw/imaging.js'
import { addProtectedSite, getPendingConfirm, removeProtectedSite, resolveConfirmation } from '../plugin/vendor/extension/sw/confirm.js'
import { locate, scrollElement } from '../plugin/refs.js'
import { drag } from '../plugin/drag.js'
import { buildDrag } from '../plugin/tools/drag.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CURSOR_SRC = fs.readFileSync(path.join(root, 'plugin/vendor/extension/in-page-cursor.js'), 'utf8')
const tick = () => new Promise(resolve => setImmediate(resolve))
const noop = async () => {}

function event() {
  const listeners = new Set()
  return {
    addListener: fn => listeners.add(fn),
    removeListener: fn => listeners.delete(fn),
    emit: (...args) => [...listeners].map(fn => fn(...args)),
    listeners,
  }
}

async function world(t) {
  const calls = [], posted = [], injections = [], badges = [], saved = {}, timers = new Set()
  const tab = id => ({ id, title: 'Test ' + id, url: 'https://example.test/' + id, windowId: 1, pinned: true })
  const port = { postMessage: msg => posted.push(msg), onMessage: event(), onDisconnect: event() }
  const store = { get: async () => saved, set: async values => Object.assign(saved, values) }
  const chrome = {
    runtime: {
      id: 'test', getManifest: () => ({ version: '2.0.2' }), connectNative: () => port,
      onMessage: event(), onStartup: event(), onInstalled: event(),
    },
    storage: { local: store, session: store },
    i18n: { getUILanguage: () => 'en' },
    action: { setBadgeText: ({ text }) => badges.push(text), setBadgeBackgroundColor: noop, setIcon: noop, setTitle: noop },
    tabs: {
      get: async id => tab(id), query: async () => [tab(1)], update: noop,
      onRemoved: event(), onCreated: event(), onUpdated: event(),
    },
    tabGroups: { query: async () => [] },
    windows: { onRemoved: event(), update: noop },
    commands: { onCommand: event(), getAll: async () => [] },
    alarms: { create() {}, onAlarm: event() },
    debugger: {
      getTargets: async () => [],
      attach: noop, detach: noop, onDetach: event(), onEvent: event(),
    },
    scripting: { executeScript: async details => { injections.push(details) } },
    extension: { isAllowedFileSchemeAccess: async () => true },
  }
  const docContexts = new Map()
  const docCtx = id => {
    if (!docContexts.has(id)) docContexts.set(id, vm.createContext({ window: {}, performance: { timeOrigin: 1000 + id }, location: { href: tab(id).url } }))
    return docContexts.get(id)
  }
  const w = { chrome, port, calls, posted, saved, injections, badges, tab, timers, command: async () => ({}) }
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

/** Minimal DOM harness to execute the real in-page-cursor.js with fake clock. */
function cursorDomHarness() {
  let now = 100_000
  let nextTid = 1
  const timers = new Map()
  const winListeners = new Map()
  const docListeners = new Map()

  class ClassList {
    constructor() { this.set = new Set() }
    add(...xs) { for (const x of xs) if (x) this.set.add(x) }
    remove(...xs) { for (const x of xs) this.set.delete(x) }
    toggle(x, force) {
      if (force === undefined) {
        if (this.set.has(x)) { this.set.delete(x); return false }
        this.set.add(x); return true
      }
      if (force) this.set.add(x); else this.set.delete(x)
      return !!force
    }
    contains(x) { return this.set.has(x) }
  }

  class Node {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase()
      this.classList = new ClassList()
      this.attrs = new Map()
      this.children = []
      this.parentNode = null
      this.style = { cssText: '', transform: '', maxWidth: '' }
      this.animations = []
      this.textContent = ''
      this.offsetWidth = 60
      this.scrollWidth = 40
      this.popoverOpen = false
    }
    set className(v) {
      this.classList.set.clear()
      for (const s of String(v || '').split(/\s+/).filter(Boolean)) this.classList.add(s)
    }
    get className() { return [...this.classList.set].join(' ') }
    get isConnected() {
      let cur = this
      while (cur) {
        if (cur === document.body || cur === document.documentElement) return true
        cur = cur.parentNode
      }
      return false
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)) }
    hasAttribute(k) { return this.attrs.has(k) }
    append(...nodes) {
      for (const n of nodes) {
        if (n.parentNode) n.remove()
        n.parentNode = this
        this.children.push(n)
      }
    }
    appendChild(n) { this.append(n); return n }
    remove() {
      if (!this.parentNode) return
      const i = this.parentNode.children.indexOf(this)
      if (i >= 0) this.parentNode.children.splice(i, 1)
      this.parentNode = null
      this.popoverOpen = false
    }
    attachShadow() {
      this.shadowRoot = new Node('#shadow')
      this.shadowRoot.adoptedStyleSheets = []
      this.shadowRoot.querySelector = sel => findByClass(this.shadowRoot, sel)
      return this.shadowRoot
    }
    showPopover() { this.popoverOpen = true }
    hidePopover() { this.popoverOpen = false }
    matches(sel) { return sel === ':popover-open' && this.popoverOpen }
    animate(keyframes, opts = {}) {
      const anim = {
        keyframes, opts, playState: 'running', cancelled: false,
        cancel() { this.cancelled = true; this.playState = 'idle' },
      }
      this.animations.push(anim)
      return anim
    }
    getAnimations() { return this.animations.filter(a => !a.cancelled) }
    addEventListener() {}
  }

  function findByClass(rootNode, sel) {
    const cls = sel.startsWith('.') ? sel.slice(1) : null
    const walk = n => {
      for (const ch of n.children || []) {
        if (cls && ch.classList.contains(cls)) return ch
        const hit = walk(ch)
        if (hit) return hit
      }
      return null
    }
    return walk(rootNode)
  }

  const documentElement = new Node('html')
  documentElement.clientWidth = 1280
  documentElement.clientHeight = 800
  const body = new Node('body')
  documentElement.append(body)

  const document = {
    documentElement,
    body,
    fullscreenElement: null,
    createElement: tag => new Node(tag),
    createElementNS: (_ns, tag) => new Node(tag),
    querySelector: sel => body.children.find(c => c.tagName === sel.toUpperCase()) || null,
    querySelectorAll: sel => body.children.filter(c => c.tagName === sel.toUpperCase()),
    getElementById: () => null,
    addEventListener: (type, fn) => { (docListeners.get(type) || docListeners.set(type, []).get(type)).push(fn) },
    removeEventListener: (type, fn) => {
      const list = docListeners.get(type)
      if (list) docListeners.set(type, list.filter(x => x !== fn))
    },
  }

  const FakeDate = class extends Date {
    static now() { return now }
  }

  const windowObj = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: (type, fn) => { (winListeners.get(type) || winListeners.set(type, []).get(type)).push(fn) },
    removeEventListener: (type, fn) => {
      const list = winListeners.get(type)
      if (list) winListeners.set(type, list.filter(x => x !== fn))
    },
  }

  const ctx = vm.createContext({
    window: windowObj,
    document,
    Date: FakeDate,
    Math,
    Number,
    String,
    Array,
    CSSStyleSheet: class { replaceSync() {} },
    DOMMatrixReadOnly: class { constructor() { this.m41 = 0; this.m42 = 0 } },
    matchMedia: () => ({ matches: false }),
    getComputedStyle: () => ({ opacity: '0.9', paddingLeft: '0', transform: 'none' }),
    setTimeout: (fn, ms = 0) => {
      const id = nextTid++
      timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn })
      return id
    },
    clearTimeout: id => { timers.delete(id) },
  })
  vm.runInContext(CURSOR_SRC, ctx)

  const advance = ms => {
    const target = now + ms
    while (true) {
      let next = null
      for (const [id, t] of timers) {
        if (t.at <= target && (!next || t.at < next.t.at)) next = { id, t }
      }
      if (!next) break
      now = next.t.at
      timers.delete(next.id)
      next.t.fn()
    }
    now = target
  }

  const emitWin = (type, ev) => {
    for (const fn of [...(winListeners.get(type) || [])]) fn(ev)
  }

  const host = () => document.querySelector('dsh-cursor')
  const cur = () => host()?.shadowRoot?.querySelector('.cur')
  return { window: windowObj, document, host, cur, advance, emitWin }
}

test('v7 edge glow, target outline and screenshot veil', () => {
  const h = cursorDomHarness()
  const c = h.window.__dshCursor
  const q = sel => h.host().shadowRoot.querySelector(sel)
  let rect = { left: 100, top: 100, width: 120, height: 40 }
  const target = { closest: () => target, getBoundingClientRect: () => rect }
  h.document.elementFromPoint = () => target
  const spin = () => q('.edge').children[0].getAnimations().length

  c.place(10, 10)
  c.move(150, 120)
  assert.equal(q('.edge').style.opacity, '1')
  assert.equal(spin(), 1)
  assert.equal(q('.lock').style.left, '96px')

  // Fast mode clicks without waiting for the glide: the ripple waits for the cursor instead of running ahead.
  const glide = h.cur().animations.at(-1)
  Object.assign(glide, { currentTime: 0, effect: { getTiming: () => glide.opts } })
  c.click()
  assert.equal(q('.ring'), null)
  h.advance(400)
  assert(q('.ring'))

  // Screenshots: hidden on demand, and back on their own if nobody restores them.
  c.veil(true)
  assert(q('.stage').classList.contains('veil'))
  h.advance(3000)
  assert(!q('.stage').classList.contains('veil'))

  // Outline goes away on scroll and never frames something close to the whole page.
  c.move(200, 120)
  h.emitWin('scroll', {})
  h.advance(300)
  assert.equal(q('.lock'), null)
  rect = { left: 0, top: 0, width: 1280, height: 700 }
  c.move(300, 300)
  assert.equal(q('.lock'), null)

  // Idle dims, dormant turns off and stops the animation; a human taking over turns it off at once.
  h.advance(6100)
  assert.equal(q('.edge').style.opacity, '0.45')
  h.advance(10000)
  assert.equal(q('.edge').style.opacity, '0')
  assert.equal(spin(), 0)
  c.move(400, 300)
  assert.equal(spin(), 1)
  h.emitWin('pointerdown', { isTrusted: true, clientX: 5, clientY: 5, composedPath: () => [] })
  assert.equal(q('.edge').style.opacity, '0')
  h.advance(7000)
  assert.equal(q('.edge').style.opacity, '0', 'the idle timer must not light the glow up again after a human took over')

  // A ripple still waiting for the cursor dies with hide(), even if the cursor comes straight back.
  c.move(600, 300)
  Object.assign(h.cur().animations.at(-1), { currentTime: 0, effect: { getTiming: () => ({ duration: 380 }) } })
  h.advance(1000)
  c.click()
  c.hide()
  c.move(700, 300)
  h.advance(400)
  assert.equal(q('.ring'), null)

  // Handing over with a ripple still pending must not light everything up again.
  c.move(800, 300)
  Object.assign(h.cur().animations.at(-1), { currentTime: 0, effect: { getTiming: () => ({ duration: 380 }) } })
  c.click()
  c.rest()
  h.advance(400)
  assert.equal(q('.edge').style.opacity, '0')
  c.__teardown()
  assert.equal(h.host(), null)
})

test('screenshots hide the glow, survive a stuck page, and re-check release and protected sites around the wait', async t => {
  const w = await world(t)
  const log = []
  let onVeil = async () => {}, onShot = async () => {}
  w.command = async (method, params) => {
    if (method === 'Runtime.evaluate' && params.expression.includes('veil?.(')) {
      const on = params.expression.includes('(true')
      log.push(on ? 'hide' : 'show')
      if (on) await onVeil()
      return { result: {} }
    }
    if (method === 'Page.captureScreenshot') { log.push('shot'); await onShot(); return { data: 'iVBORw0KGgo=' } }
    return { result: { value: {} } }
  }
  const attach = w.chrome.debugger.attach
  let attaches = 0
  w.chrome.debugger.attach = async (...a) => { attaches++; return attach(...a) }
  const ready = async (id = 1) => { await w.ops.attach({ tabId: id }); S.cursorReady.add(id); log.length = 0; attaches = 0 }
  const shots = {
    shot: () => w.request('shot', { tabId: 1 }),
    shotMarked: () => w.request('shotMarked', { tabId: 1, format: 'png', maxWidth: 0 }),
    cdp: () => w.request('cdp', { tabId: 1, method: 'Page.captureScreenshot', params: { format: 'png' } }),
  }
  for (const [name, take] of Object.entries(shots)) {
    onVeil = async () => {}
    await ready()
    await take()
    assert.deepEqual(log, ['hide', 'shot', 'show'], name)

    // The user lets go while we are waiting: no capture and, above all, no silent re-attach.
    await ready()
    onVeil = () => releaseTab(1)
    await assert.rejects(take(), /放开/, name)
    assert(!log.includes('shot'), name)
    assert.equal(attaches, 0, name)
  }

  // Two at once: the glow only comes back after the last one.
  onVeil = async () => {}
  await ready()
  let release
  onShot = () => new Promise(r => { release = r })
  const slow = w.ops.shot({ tabId: 1 })
  while (!release) await tick()
  onShot = async () => {}
  await w.ops.shot({ tabId: 1 })
  assert(!log.includes('show'))
  release()
  await slow
  assert.equal(log.at(-1), 'show')

  // A stuck page costs a fraction of a second, not the screenshot.
  await ready()
  onVeil = () => new Promise(() => {})
  const t0 = Date.now()
  await shots.shot()
  assert(log.includes('shot') && Date.now() - t0 < 900)

  // The page jumps to a protected site while hiding or while capturing: no picture comes back.
  let href = 'https://example.test/1'
  const inject = w.chrome.scripting.executeScript
  w.chrome.scripting.executeScript = async d => (d.target.allFrames ? [{ frameId: 0, result: href }] : inject(d))
  await addProtectedSite('bank.test')
  const jump = async (id = 1) => { href = 'https://bank.test/'; S.tabUrl.set(id, href); S.mainNavGeneration.set(id, (S.mainNavGeneration.get(id) || 0) + 1) }
  for (const when of ['hide', 'capture']) {
    href = 'https://example.test/1'
    S.tabUrl.set(1, href)
    onVeil = when === 'hide' ? () => jump() : async () => {}
    onShot = when === 'capture' ? () => jump() : async () => {}
    await ready()
    await assert.rejects(w.ops.shot({ tabId: 1 }), /USER_DENIED_SENSITIVE/, when)
    assert.equal(log.includes('shot'), when === 'capture')
  }

  // Preparation counts too: letting go or jumping away while the element is being measured.
  onVeil = onShot = async () => {}
  const command = w.command
  let onMeasure
  w.command = async (method, params) => {
    if (method === 'Runtime.evaluate' && params.expression.includes('scrollIntoView')) { await onMeasure(); return { result: { value: { x: 0, y: 0, width: 9, height: 9 } } } }
    return command(method, params)
  }
  let id = 20   // a fresh tab each time: frame lists are cached for a second
  for (const op of ['shot', 'shotMarked']) {
    for (const [event, error] of [[releaseTab, /放开/], [jump, /USER_DENIED_SENSITIVE/]]) {
      href = 'https://example.test/' + ++id
      S.tabUrl.set(id, href)
      await ready(id)
      onMeasure = () => event(id)
      await assert.rejects(w.request(op, { tabId: id, selector: '#row', format: 'png' }), error, op)
      assert(!log.includes('shot'), op)
      assert.equal(attaches, 0, op)
    }
  }
  w.command = command

  // Earlier still: letting go while the protected-site gate is checking, before the operation itself starts.
  const gate = w.chrome.scripting.executeScript
  for (const op of ['shot', 'shotMarked', 'cdp']) {
    href = 'https://example.test/' + ++id
    S.tabUrl.set(id, href)
    await ready(id)
    let done = false
    w.chrome.scripting.executeScript = async d => { if (d.target.allFrames && !done) { done = true; await releaseTab(id) } return gate(d) }
    await assert.rejects(w.request(op, { tabId: id, format: 'png', ...(op === 'cdp' && { method: 'Page.captureScreenshot', params: { format: 'png' } }) }), /放开/, op)
    assert(done && !log.includes('shot') && attaches === 0, op)
  }
  w.chrome.scripting.executeScript = gate

  // Another ordinary page: a measured element is no longer where we measured it, a plain viewport shot is still fine.
  const swap = tab => S.mainDocuments.set(tab, { id: 'main', loaderId: 'next' })
  for (const op of ['shot', 'shotMarked']) {
    for (const located of [true, false]) {
      href = 'https://example.test/' + ++id
      S.tabUrl.set(id, href)
      await ready(id)
      S.mainDocuments.set(id, { id: 'main', loaderId: 'first' })
      w.command = async (m, p) => (p?.expression?.includes('scrollIntoView') ? { result: { value: { x: 0, y: 0, width: 9, height: 9 } } } : command(m, p))
      onShot = async () => swap(id)
      const take = w.request(op, { tabId: id, format: 'png', maxWidth: 0, ...(located && { selector: '#row' }) })
      if (located) await assert.rejects(take, /页面换了/, op)
      else assert.ok(await take, op)
    }
  }
  w.command = command
  onShot = async () => {}

  // First take-over: the page is only known once attached. A jump while re-checking frames must not pass as "the same page".
  for (const op of ['shot', 'shotMarked']) {
    href = 'https://example.test/' + ++id
    const tab = id
    S.tabUrl.set(tab, href)
    let loader = 'first', measured = false
    const probe = w.chrome.scripting.executeScript
    w.command = async (m, p) => {
      if (m === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', loaderId: loader, url: href } } }
      if (p?.expression?.includes('scrollIntoView')) {
        measured = true
        S.frameGeneration.set(tab, (S.frameGeneration.get(tab) || 0) + 1)
        return { result: { value: { x: 0, y: 0, width: 9, height: 9 } } }
      }
      return command(m, p)
    }
    w.chrome.scripting.executeScript = async d => { if (d.target.allFrames && measured) S.mainDocuments.set(tab, { id: 'main', loaderId: 'next' }); return probe(d) }
    log.length = 0
    await assert.rejects(w.request(op, { tabId: tab, selector: '#row', format: 'png', maxWidth: 0 }), /页面换了/, op)
    assert(!log.includes('shot'), op)
    w.chrome.scripting.executeScript = probe
  }
  w.command = command

  // Letting go after the capture, while the picture is still being scaled down, must not hand it over.
  href = 'https://example.test/' + ++id
  S.tabUrl.set(id, href)
  await ready(id)
  const { createImageBitmap: bitmap, OffscreenCanvas: canvas } = globalThis
  globalThis.OffscreenCanvas = class { getContext() { return null } }
  let scaling = false
  globalThis.createImageBitmap = async () => { scaling = true; await releaseTab(id); throw new Error('no canvas here') }
  try { await assert.rejects(w.request('shotMarked', { tabId: id, format: 'jpeg', maxWidth: 100 }), /放开/) }
  finally { Object.assign(globalThis, { createImageBitmap: bitmap, OffscreenCanvas: canvas }) }
  assert(scaling)

  // Several shots waiting on one confirmation all go through once the user allows it.
  href = 'https://bank.test/x'
  const bank = ++id
  const getTab = w.chrome.tabs.get
  w.chrome.tabs.get = async t => (t === bank ? { ...(await getTab(t)), url: href } : getTab(t))
  w.chrome.runtime.getURL = p => 'chrome-extension://test/' + p
  w.chrome.windows.remove = async () => {}
  w.chrome.windows.create = async ({ url }) => {
    const ask = new URL(url).searchParams.get('id')
    setTimeout(() => resolveConfirmation({ id: ask, nonce: getPendingConfirm(ask).nonce, allow: true }), 5)
    return { id: 99 }
  }
  S.tabUrl.set(bank, href)
  await ready(bank)
  const slowGate = w.chrome.scripting.executeScript
  w.chrome.scripting.executeScript = async d => { if (d.target.allFrames) await new Promise(r => setTimeout(r, 5)); return slowGate(d) }
  await Promise.all([1, 2, 3].map(() => w.request('shot', { tabId: bank })))
  w.chrome.scripting.executeScript = slowGate
  w.chrome.tabs.get = getTab

  // An ordinary frame loading during two concurrent shots is not a protected site.
  href = 'https://example.test/' + ++id
  S.tabUrl.set(id, href)
  await ready(id)
  const slowInject = w.chrome.scripting.executeScript
  w.chrome.scripting.executeScript = async d => { if (d.target.allFrames) await new Promise(r => setTimeout(r, 5)); return slowInject(d) }
  onVeil = async () => { S.frameGeneration.set(id, (S.frameGeneration.get(id) || 0) + 1) }
  await Promise.all([1, 2, 3].map(() => w.ops.shot({ tabId: id })))

  await removeProtectedSite('bank.test')
})

test('P1-1 & P1-2: in-page cursor ignores agent input during beginAgent, clears .near after 4s, and recovers from hide()', () => {
  const h = cursorDomHarness()
  const c = h.window.__dshCursor
  c.move(200, 200)
  assert(h.host().isConnected)
  assert(!h.cur().classList.contains('yield'))
  assert(!h.cur().classList.contains('near'))

  // Agent input within beginAgent window must NOT trigger .near or .yield.
  c.beginAgent(1500)
  h.emitWin('pointermove', { isTrusted: true, clientX: 200, clientY: 200 })
  h.emitWin('pointerdown', { isTrusted: true, clientX: 200, clientY: 200, composedPath: () => [] })
  assert(!h.cur().classList.contains('near'), 'agent mouseMoved must not fade cursor via .near')
  assert(!h.cur().classList.contains('yield'), 'agent mousePressed must not hide cursor via .yield')

  // After agent window expires, real human pointermove near cursor enables .near and auto-clears after 4s.
  h.advance(1600)
  h.emitWin('pointermove', { isTrusted: true, clientX: 210, clientY: 205 })
  assert(h.cur().classList.contains('near'))
  h.advance(4100)
  assert(!h.cur().classList.contains('near'), '.near must clear automatically after 4s')

  // Hide then immediately move (<200ms): must cancel pending hideAnim and hideTimer so host stays connected.
  c.hide()
  const fadeAnim = h.cur().animations.at(-1)
  assert.equal(fadeAnim.cancelled, false)
  h.advance(50)
  c.move(320, 240)
  assert.equal(fadeAnim.cancelled, true, 'move() must cancel pending hide fade animation')
  h.advance(300)
  assert(h.host()?.isConnected, 'stale 200ms hide timer must not delete revived host')

  // Hide and let 200ms elapse (>200ms): host removed AND hideAnim cancelled; next move() cleanly revives it.
  c.hide()
  const fadeAnim2 = h.cur().animations.at(-1)
  h.advance(250)
  assert.equal(h.host(), null)
  assert.equal(fadeAnim2.cancelled, true, 'completed hide must cancel fill:forwards animation')
  c.move(400, 300)
  assert(h.host()?.isConnected, 'move() after completed hide must re-mount host')
  assert(!h.cur().classList.contains('yield'))
})

test('P1-1 & P1-2 (SW): click syncs beginAgent before Input.*, raw drag throttles sync, and userInput clears cursorReady', async t => {
  const w = await world(t)
  const events = []
  const cursor = {
    version: 5,
    beginAgent: ms => { events.push(['beginAgent', ms]); return true },
    move: (x, y) => { events.push(['move', x, y]); return 0 },
    click: (x, y, n) => { events.push(['click', x, y, n]); return 1 },
    label: s => { events.push(['label', s]); return 1 },
    hide: () => { events.push(['hide']) },
  }
  const ctx = vm.createContext({ window: { __dshCursor: cursor } })
  w.command = async (method, params) => {
    if (method === 'Runtime.evaluate') {
      return { result: { value: await vm.runInContext(params.expression, ctx) } }
    }
    if (method.startsWith('Input.')) events.push(['cdp', method, params.type])
    return {}
  }

  await w.request('click', { tabId: 1, x: 100, y: 120 })
  const beginIdx = events.findIndex(e => e[0] === 'beginAgent')
  const firstInputIdx = events.findIndex(e => e[0] === 'cdp')
  assert(beginIdx >= 0 && beginIdx < firstInputIdx, 'beginAgent must run before Input.dispatchMouseEvent')
  assert(S.cursorReady.has(1))

  // Repeated raw Input.dispatchMouseEvent (like drag) throttles beginAgent sync.
  events.length = 0
  S.pageAgentUntil.delete(1)
  for (let i = 0; i < 6; i++) {
    await w.request('cdp', { tabId: 1, method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 100 + i * 10, y: 120 } })
  }
  assert.equal(events.filter(e => e[0] === 'beginAgent').length, 1, 'drag loop should throttle beginAgent sync to 1 call')

  // Human userInput invalidates cursorReady so next click re-checks/re-injects cursor.
  S.agentInputUntil.clear()
  w.bridge({ bridgeEvent: 'userInput', type: 'pointerdown' })
  assert(!S.cursorReady.has(1), 'userInput must clear S.cursorReady')
  assert(!S.pageAgentUntil.has(1), 'userInput must clear S.pageAgentUntil')
  await w.request('click', { tabId: 1, x: 150, y: 160, force: true })
  assert(S.cursorReady.has(1))
})

test('P1-3: clickText scrolls before measuring textRect and rejects offscreen elements without clicking', async t => {
  const w = await world(t)
  const makePage = (scrollMovesIntoView) => {
    let scrolled = 0
    let y = 1570
    const el = {
      tagName: 'BUTTON',
      innerText: 'Deploy',
      getRootNode: () => ({}),
      contains(other) { return other === this },
      getAttribute: () => '',
      scrollIntoView() { scrolled++; if (scrollMovesIntoView) y = 260 },
      getBoundingClientRect: () => ({ left: 40, top: y, x: 40, y, width: 100, height: 32 }),
    }
    const textNode = { nodeValue: 'Deploy', parentElement: el, isConnected: true }
    const win = {
      innerWidth: 800, innerHeight: 600,
      __dshCursor: { version: 5, beginAgent() {}, move: () => 0, click() {}, label() {} },
    }
    const document = {
      querySelectorAll: () => [el],
      elementFromPoint: (px, py) => (px >= 0 && px <= 800 && py >= 0 && py <= 600 ? el : null),
      createTreeWalker: () => {
        let done = false
        return { nextNode: () => (done ? null : (done = true, textNode)) }
      },
      createRange: () => ({
        selectNodeContents() {},
        getBoundingClientRect: () => ({ left: 50, top: y + 4, x: 50, y: y + 4, width: 80, height: 20 }),
      }),
    }
    const ctx = vm.createContext({
      window: win, document, getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
      NodeFilter: { SHOW_TEXT: 4 }, setTimeout: () => {}, requestAnimationFrame: cb => cb(),
    })
    return {
      scrolled: () => scrolled,
      command: async (method, params) => method === 'Runtime.evaluate'
        ? { result: { value: await vm.runInContext(params.expression, ctx) } } : {},
    }
  }

  // Case A: offscreen element scrolls into view and is clicked at scrolled coordinate.
  const p1 = makePage(true)
  w.command = p1.command
  const res = await w.request('clickText', { tabId: 1, text: 'Deploy' })
  assert.equal(p1.scrolled(), 1, 'clickText must scroll before reading textRect')
  assert.equal(res.x, 90)
  assert.equal(res.y, 274)

  // Case B: still offscreen after scroll -> reject loudly and send 0 mouse events.
  const p2 = makePage(false)
  const beforeInputs = w.calls.filter(c => c.method === 'Input.dispatchMouseEvent').length
  w.command = p2.command
  await assert.rejects(w.request('clickText', { tabId: 1, text: 'Deploy' }), /视口外/)
  assert.equal(w.calls.filter(c => c.method === 'Input.dispatchMouseEvent').length, beforeInputs)
})

test('P1-4: click aborts if human takes over during glide or cursor injection exceeds deadline', async t => {
  const w = await world(t)
  const cursor = {
    version: 5,
    beginAgent() {},
    move: () => 220, // forces settle wait (~240ms)
    click() {},
    label() {},
  }
  const ctx = vm.createContext({ window: { __dshCursor: cursor } })
  w.command = async (method, params) => method === 'Runtime.evaluate'
    ? { result: { value: await vm.runInContext(params.expression, ctx) } } : {}

  // Case A: human presses mouse mid-glide -> click aborts with USER_ACTIVE and sends 0 Input events.
  const clickPromise = w.request('click', { tabId: 1, x: 300, y: 300 })
  await new Promise(r => setTimeout(r, 40))
  S.agentInputUntil.clear()
  w.bridge({ bridgeEvent: 'userInput', type: 'pointerdown' })
  await assert.rejects(clickPromise, /USER_ACTIVE/)
  assert.equal(w.calls.filter(c => c.method === 'Input.dispatchMouseEvent').length, 0)

  // Case B: slow cursor injection exceeds request budget -> aborts near budget, never clicks, frees queue.
  S.userTakeover.clear()
  S.cursorReady.clear()
  w.chrome.scripting.executeScript = async details => {
    if (details.files?.[0] === 'in-page-cursor.js') {
      await new Promise(r => setTimeout(r, 900))
    }
  }
  const t0 = Date.now()
  await assert.rejects(w.request('click', { tabId: 1, x: 100, y: 100, timeoutMs: 1000 }), /超时/)
  assert(Date.now() - t0 < 1400, 'deadline must bound cursor injection')
  assert.equal(w.calls.filter(c => c.method === 'Input.dispatchMouseEvent').length, 0)
})

test('P1-5: shot --sel works without __dsh_cover and rejects immediately on DOM error', async t => {
  const w = await world(t)
  let throwInRect = false
  const boxEl = {
    scrollIntoView() {},
    getBoundingClientRect() {
      if (throwInRect) throw new Error('boom')
      return { left: 10, top: 20, width: 120, height: 80 }
    },
  }
  const ctx = vm.createContext({
    document: { querySelector: sel => (sel === '#box' ? boxEl : null) },
    requestAnimationFrame: cb => cb(),
    setTimeout: () => {},
  })
  w.command = async (method, params) => {
    if (method === 'Runtime.evaluate') return { result: { value: await vm.runInContext(params.expression, ctx) } }
    if (method === 'Page.captureScreenshot') return { data: 'AA==' }
    return {}
  }

  const shot = await w.request('shot', { tabId: 1, selector: '#box' })
  assert.deepEqual(shot.clip, { x: 10, y: 20, width: 120, height: 80, scale: 1 })
  assert.equal(w.calls.filter(c => c.method === 'Page.captureScreenshot').length, 1)

  throwInRect = true
  const t0 = Date.now()
  await assert.rejects(w.request('shot', { tabId: 1, selector: '#box', timeoutMs: 5000 }), /boom/)
  assert(Date.now() - t0 < 1000, 'DOM error inside shot --sel must reject immediately instead of hanging')
})

test('P2: noCursor skips animation, locate payload is compact, downscaleBitmap avoids bitmap decode, and cross-frame drag/scroll work', async t => {
  const w = await world(t)
  let moveCalls = 0
  const ctx = vm.createContext({
    window: { __dshCursor: { version: 5, beginAgent() {}, move: () => { moveCalls++; return 200 }, click() {}, label() {} } },
  })
  w.command = async (method, params) => method === 'Runtime.evaluate'
    ? { result: { value: await vm.runInContext(params.expression, ctx) } } : {}

  const t0 = Date.now()
  await w.request('click', { tabId: 1, x: 50, y: 60, noCursor: true })
  assert.equal(moveCalls, 0, 'noCursor must skip cursorMove')
  assert(Date.now() - t0 < 220, 'noCursor click should not wait for settle animation')

  // locate() payload must be compact (< 2.5 KB vs old 16.7 KB) and still mask sensitive fields.
  let locateExpr = ''
  const fakeCall = async (op, args) => {
    if (op === 'eval') {
      locateExpr = args.expression
      return { value: { shadow: false, selector: '[data-dsh-ref="1"]', tag: 'input', text: '••••' } }
    }
    if (op === 'frameLocate') return { x: 420, y: 310, shadow: true, crossFrame: true, frameId: 7, tag: 'div', text: 'Frame' }
    if (op === 'frameScroll') return { result: { scrollTop: 320, scrollHeight: 1200 } }
    return {}
  }
  await locate(fakeCall, 1, 1)
  assert(locateExpr.length < 5500, `locate() expression should stay compact (was 16.7 KB), got ${locateExpr.length} bytes`)

  // Cross-frame scrollElement delegates to frameScroll inside the owning iframe (never scrolling outer page).
  const scrollCalls = []
  const scrolled = await scrollElement(async (op, args) => {
    scrollCalls.push([op, args])
    return fakeCall(op, args)
  }, 1, { ref: 10001, dy: 300, dx: 10 })
  assert.deepEqual(scrolled, { scrollTop: 320, scrollHeight: 1200 })
  assert.deepEqual(scrollCalls.at(-1), ['frameScroll', { ref: 10001, dx: 10, dy: 300, tabId: 1 }])

  // Cross-frame browser_drag rejects cross-origin HTML5 drag and dual cross-frame drags, and enforces aIn.
  const dragTool = buildDrag({ resolveTab: async () => 1, TAB: 'tab', REF: 'ref' })
  assert.equal(dragTool.name, 'browser_drag')
  const planCalls = []
  const dragResult = await drag(async (op, args) => {
    planCalls.push([op, args])
    if (op === 'eval') return { value: { a: { x: 420, y: 310 }, b: { x: 520, y: 310 }, native: false, aIn: true, bIn: true } }
    return {}
  }, 1, { x: 420, y: 310, label: '[10001]', crossFrame: true }, { x: 520, y: 310 }, { steps: 2 })
  assert(dragResult.includes('[10001]'))
  await assert.rejects(
    drag(async () => ({ value: { a: { x: 100, y: 100 }, b: { x: 420, y: 310 }, native: true, aIn: true, bIn: true } }),
      1, { selector: '#drag' }, { x: 420, y: 310, label: '[10001]', crossFrame: true }),
    /iframe|跨站/i,
  )
  await assert.rejects(
    drag(async () => ({ value: { a: { x: -10, y: 100 }, b: { x: 200, y: 200 }, native: false, aIn: false, bIn: true } }),
      1, { x: -10, y: 100 }, { x: 200, y: 200 }),
    /起点|start/i,
  )

  // downscaleBitmap with known width <= maxWidth must skip createImageBitmap entirely.
  // Minimal 1x1 JPEG header with SOF0 (width=640, height=480)
  const fakeJpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]).toString('base64')
  let bitmapCalls = 0
  const origBitmap = globalThis.createImageBitmap
  const origCanvas = globalThis.OffscreenCanvas
  globalThis.createImageBitmap = async () => { bitmapCalls++; throw new Error('should not decode') }
  globalThis.OffscreenCanvas = class {}
  try {
    const out = await downscaleBitmap(fakeJpeg, 'image/jpeg', 1280, 'jpeg', 75, { width: 640, height: 480 })
    assert.equal(out.data, fakeJpeg)
    assert.equal(out.width, 640)
    assert.equal(out.height, 480)
    assert.equal(bitmapCalls, 0, 'downscaleBitmap must skip createImageBitmap when width <= maxWidth')

    w.command = async method => (method === 'Page.captureScreenshot' ? { data: fakeJpeg } : {})
    const shotOut = await w.ops.shotMarked({ tabId: 1, format: 'jpeg', quality: 75, maxWidth: 1280 })
    assert.equal(shotOut.data, fakeJpeg)
    assert.equal(shotOut.width, 640)
    assert.equal(shotOut.height, 480)
    assert.equal(bitmapCalls, 0, 'shotMarked must skip createImageBitmap when screenshot already fits maxWidth')
  } finally {
    globalThis.createImageBitmap = origBitmap
    globalThis.OffscreenCanvas = origCanvas
  }
})

test('Review fixes: releaseTab aborts mid-glide, raw mouseMoved never swallows pointerdown, type guards takeover/timeout/aria-label/noCursor', async t => {
  const w = await world(t)
  const labelsSeen = []
  const input = {
    tagName: 'INPUT',
    type: 'text',
    value: '',
    name: '',
    id: '',
    autocomplete: '',
    inputMode: '',
    getAttribute(k) { return k === 'aria-label' ? 'Verification code' : '' },
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 120, height: 30 }),
    ownerDocument: { defaultView: null },
  }
  const win = {
    __dshCursor: {
      version: 6,
      beginAgent() { return true },
      move: () => 220,
      click() {},
      label: s => labelsSeen.push(s),
      scroll() {},
    },
    getComputedStyle: () => ({ webkitTextSecurity: 'none' }),
  }
  input.ownerDocument.defaultView = win
  const ctx = vm.createContext({
    window: win,
    document: { activeElement: input },
    getComputedStyle: win.getComputedStyle,
  })
  w.command = async (method, params) => method === 'Runtime.evaluate'
    ? { result: { value: await vm.runInContext(params.expression, ctx) } } : {}

  // 1. Clicking "放开" (releaseTab) during cursor glide must NOT reconnect or send mousePressed.
  let attachCount = 0
  const origAttach = w.chrome.debugger.attach
  w.chrome.debugger.attach = async (...a) => { attachCount++; return origAttach(...a) }
  await w.ops.attach({ tabId: 1 })
  assert.equal(attachCount, 1)
  const clickPromise = w.request('click', { tabId: 1, x: 50, y: 60 })
  await new Promise(r => setTimeout(r, 40))
  await releaseTab(1)
  await assert.rejects(clickPromise, /放开|断开|中止/)
  assert.equal(w.calls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed').length, 0)
  assert.equal(attachCount, 1, 'released click must not re-attach debugger')

  // 2. Raw mouseMoved must NOT suppress a real human pointerdown.
  await w.ops.attach({ tabId: 1 })
  await w.request('cdp', { tabId: 1, method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 10, y: 10 } })
  w.bridge({ bridgeEvent: 'userInput', type: 'pointerdown' })
  assert.equal(S.userTakeover.get(1)?.type, 'pointerdown', 'human pointerdown after raw mouseMoved must trigger takeover')

  // 3. type() masks aria-label="Verification code" and honors noCursor even when cursor is ready.
  await w.request('type', { tabId: 1, text: 'Demo7A', force: true })
  assert.equal(labelsSeen.at(-1), 'Type ••••••', 'aria-label="Verification code" must be masked on cursor badge')
  const countBeforeNoCursor = labelsSeen.length
  await w.request('type', { tabId: 1, text: 'plain', noCursor: true })
  assert.equal(labelsSeen.length, countBeforeNoCursor, 'noCursor type must not update cursor label')

  // 4. type() aborts before Input.insertText if user takes over while locating activeElement, or on timeout.
  S.cursorReady.delete(1)
  S.agentInputUntil.clear()
  const insertsBefore = w.calls.filter(c => c.method === 'Input.insertText').length
  w.command = async (method, params) => {
    if (method === 'Runtime.evaluate' && params.expression.includes('activeElement')) {
      w.bridge({ bridgeEvent: 'userInput', type: 'keydown' })
      return { result: { value: { x: 40, y: 40 } } }
    }
    if (method === 'Runtime.evaluate') return { result: { value: await vm.runInContext(params.expression, ctx) } }
    return {}
  }
  await assert.rejects(w.request('type', { tabId: 1, text: 'blocked' }), /USER_ACTIVE/)
  assert.equal(w.calls.filter(c => c.method === 'Input.insertText').length, insertsBefore)

  S.userTakeover.delete(1)
  S.cursorReady.delete(1)
  w.command = async (method, params) => {
    if (method === 'Runtime.evaluate' && params.expression.includes('activeElement')) {
      await new Promise(r => setTimeout(r, 1200))
      return { result: { value: { x: 40, y: 40 } } }
    }
    return {}
  }
  await assert.rejects(w.ops.type({ tabId: 1, text: 'late', timeoutMs: 180 }), /超时|没回应/)
  assert.equal(w.calls.filter(c => c.method === 'Input.insertText').length, insertsBefore)

  // 5. Failed raw Input.* beginAgent sync must NOT cache pageAgentUntil.
  S.userTakeover.delete(1)
  S.cursorReady.add(1)
  S.pageAgentUntil.delete(1)
  let syncAttempts = 0
  w.command = async (method, params) => {
    if (method === 'Runtime.evaluate' && params.expression.includes('beginAgent')) {
      syncAttempts++
      if (syncAttempts === 1) throw new Error('temp eval failure')
      return { result: { value: true } }
    }
    return {}
  }
  await w.request('cdp', { tabId: 1, method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 1, y: 1 } })
  assert.equal(S.pageAgentUntil.has(1), false, 'failed beginAgent sync must not populate cache')
  await w.request('cdp', { tabId: 1, method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 2, y: 2 } })
  assert.equal(syncAttempts, 2, 'second Input.* should retry beginAgent after first failure')
})

test('Review fixes: clickText virtual list removal, scrolled shot --sel clip, hung favicon, v6 upgrade & hide race, chooser/tab window', async t => {
  const w = await world(t)
  // 1. Virtual-list element disappearing during scroll must NOT click (0, 0), and x === innerWidth must be rejected.
  let vanishOnScroll = true
  let rectAfterScroll = { left: 0, top: 0, width: 0, height: 0 }
  const btn = {
    tagName: 'BUTTON',
    innerText: 'Row 42',
    isConnected: true,
    getAttribute: () => '',
    getRootNode: () => ({}),
    contains: () => true,
    scrollIntoView() { if (vanishOnScroll) { this.isConnected = false } },
    getBoundingClientRect() { return this.isConnected ? { left: 20, top: 20, width: 80, height: 30 } : rectAfterScroll },
  }
  const textNode = { nodeValue: 'Row 42', parentElement: btn, isConnected: true }
  const doc = {
    querySelector: () => btn,
    querySelectorAll: () => [btn],
    elementFromPoint: () => btn,
    createTreeWalker: () => {
      let yielded = false
      return { nextNode: () => (yielded ? null : (yielded = true, textNode)) }
    },
    createRange: () => ({
      selectNodeContents() {},
      getBoundingClientRect: () => (btn.isConnected ? { x: 760, y: 20, left: 760, top: 20, width: 80, height: 30 } : { x: 0, y: 0, left: 0, top: 0, width: 0, height: 0 }),
    }),
  }
  const env = vm.createContext({
    window: { innerWidth: 800, innerHeight: 600, scrollX: 50, scrollY: 1000 },
    document: doc,
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    NodeFilter: { SHOW_TEXT: 4 },
    requestAnimationFrame: cb => cb(),
    setTimeout: fn => fn(),
  })
  w.command = async (method, params) => {
    if (method === 'Runtime.evaluate') return { result: { value: await vm.runInContext(params.expression, env) } }
    if (method === 'Page.captureScreenshot') return { data: 'iVBORw0KGgo=' }
    return {}
  }
  await assert.rejects(w.request('clickText', { tabId: 1, text: 'Row 42' }), /没找到目标元素/)

  // Text node center at x = 800 === innerWidth must be rejected as offscreen (strict <), never falling back to el center.
  vanishOnScroll = false
  btn.isConnected = true
  await assert.rejects(w.request('clickText', { tabId: 1, text: 'Row 42' }), /视口外/)

  // 2. shot --sel and shotMarked(selector) include scrollX/scrollY document offsets.
  const shotRes = await w.request('shot', { tabId: 1, selector: '#row' })
  assert.deepEqual(shotRes.clip, { x: 70, y: 1020, width: 80, height: 30, scale: 1 })
  const markedRes = await w.ops.shotMarked({ tabId: 1, selector: '#row', format: 'png', maxWidth: 0 })
  assert.deepEqual(markedRes.clip, { x: 70, y: 1020, width: 80, height: 30, scale: 1 })

  // 3. Hung favicon executeScript must NOT block click past timeout or stall queue.
  S.cursorReady.delete(1)
  const origExec = w.chrome.scripting.executeScript
  w.chrome.scripting.executeScript = async (details) => {
    if (details?.args?.[0] === true && typeof details?.args?.[1] === 'string' && details.args[1].startsWith('data:image/png')) {
      return new Promise(() => {}) // permanently hung favicon script
    }
    return origExec(details)
  }
  const cEnv = vm.createContext({
    window: { __dshCursor: { version: 6, beginAgent() { return true }, move: () => 0, click() {}, label() {} } },
  })
  w.command = async (method, params) => method === 'Runtime.evaluate'
    ? { result: { value: await vm.runInContext(params.expression, cEnv) } } : {}
  const tClick = Date.now()
  await w.request('click', { tabId: 1, x: 40, y: 40, timeoutMs: 800 })
  assert(Date.now() - tClick < 500, 'hung favicon injection must not delay click or stall queue')
  w.chrome.scripting.executeScript = origExec

  // 4. v7 in-page-cursor upgrades old v5 and press/label/scroll after hide() do not cancel removal.
  const dom = cursorDomHarness()
  const c6 = dom.window.__dshCursor
  assert.equal(c6.version, 7)
  c6.move(100, 100, { duration: 0 })
  c6.hide()
  c6.press()
  c6.label('late label')
  c6.scroll(1)
  dom.advance(250)
  assert.equal(dom.host(), null, 'in-flight press/label/scroll after hide() must not keep cursor stuck')

  // 5. CHOOSER_WAIT_MS is 100ms and trackOpened catches a 110ms delayed tab on chooser click.
  assert.equal(CHOOSER_WAIT_MS, 100)
  w.chrome.extension = { isAllowedFileSchemeAccess: async () => true }
  w.command = async (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      setTimeout(() => w.chrome.tabs.onCreated.emit({ ...w.tab(9), openerTabId: 1 }), 110)
    }
    if (method === 'Runtime.evaluate') return { result: { value: await vm.runInContext(params.expression, cEnv) } }
    return {}
  }
  const openedRes = await w.request('click', { tabId: 1, x: 40, y: 40, chooser: true, noCursor: true })
  assert.equal(openedRes.openedTabs?.[0]?.id, 9, 'delayed 110ms tab on chooser click must be reported')
})

test('Round-2 review fixes: queued click & mid-press release, drag epoch, type keydown, virtual list text swap, Chinese aria-label, late inject seq', async t => {
  const w = await world(t)
  let attachCount = 0
  const origAttach = w.chrome.debugger.attach
  w.chrome.debugger.attach = async (...a) => { attachCount++; return origAttach(...a) }

  // 1. Two clicks queued on the same tab; releasing during click #1 must also cancel queued click #2 without re-attaching.
  const cEnv = vm.createContext({
    window: { __dshCursor: { version: 6, beginAgent() { return true }, move: () => 200, click() {}, label() {} } },
  })
  w.command = async (method, params) => method === 'Runtime.evaluate'
    ? { result: { value: await vm.runInContext(params.expression, cEnv) } } : {}
  await w.ops.attach({ tabId: 1 })
  assert.equal(attachCount, 1)
  const c1 = w.request('click', { tabId: 1, x: 20, y: 20 })
  const c2 = w.request('click', { tabId: 1, x: 30, y: 30 })
  await new Promise(r => setTimeout(r, 35))
  await releaseTab(1)
  await assert.rejects(c1, /放开|中止|断开/)
  await assert.rejects(c2, /放开|中止|断开/)
  assert.equal(attachCount, 1, 'queued click #2 must not re-attach after releaseTab')
  assert.equal(w.calls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed').length, 0)

  // 2. Releasing between mousePressed and mouseReleased must NOT re-attach for mouseReleased.
  await w.ops.attach({ tabId: 1 })
  const attachBeforePress = attachCount
  w.command = async (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') {
      void releaseTab(1)
      return {}
    }
    return {}
  }
  await assert.rejects(w.request('click', { tabId: 1, x: 25, y: 25, noCursor: true }), /放开|中止/)
  assert.equal(attachCount, attachBeforePress, 'mouseReleased must not re-attach after releaseTab')

  // 3. Releasing while mouseWheel is in flight must NOT re-attach to read scrollY or run scrollBy.
  await w.ops.attach({ tabId: 1 })
  const attachBeforeScroll = attachCount
  let scrollByCalled = false
  w.command = async (method, params) => {
    if (method === 'Runtime.evaluate' && params.expression === 'Math.round(window.scrollY)') return { result: { value: 0 } }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseWheel') {
      await releaseTab(1)
      return {}
    }
    if (method === 'Runtime.evaluate' && params.expression.includes('scrollBy')) {
      scrollByCalled = true
      return { result: { value: { scrollY: 600, pageHeight: 2000 } } }
    }
    return { result: { value: { scrollY: 0, pageHeight: 2000 } } }
  }
  await assert.rejects(w.request('scroll', { tabId: 1, deltaY: 300, noCursor: true }), /放开|中止/)
  assert.equal(attachCount, attachBeforeScroll, 'scroll must not re-attach after releaseTab during mouseWheel')
  assert.equal(scrollByCalled, false, 'scroll must not execute JS scrollBy after releaseTab')

  // 4. browser_drag shares controlEpoch: release during glide prevents subsequent mousePressed and reconnect.
  await w.ops.attach({ tabId: 1 })
  const attachBeforeDrag = attachCount
  w.command = async (method, params) => {
    if (method === 'Runtime.evaluate' && params.expression.includes('const native =')) {
      return { result: { value: { a: { x: 10, y: 10 }, b: { x: 80, y: 80 }, native: false, aIn: true, bIn: true } } }
    }
    return {}
  }
  await assert.rejects(
    drag(
      (op, args) => w.request(op, args),
      1,
      { x: 10, y: 10 },
      { x: 80, y: 80 },
      {
        steps: 2,
        cursor: {
          async move() { await releaseTab(1); return 0 },
          async down() {},
          async up() {},
        },
      },
    ),
    /放开|中止/,
  )
  assert.equal(attachCount, attachBeforeDrag, 'drag must not re-attach after releaseTab during cursor glide')

  // 5. Human keydown during type() cursor beginAgent sync must trigger takeover and block Input.insertText;
  //    Chinese aria-label="验证码" must be masked on cursor badge.
  await w.ops.attach({ tabId: 1 })
  const labelsSeen = []
  const zhInput = {
    tagName: 'INPUT',
    type: 'text',
    value: '',
    name: '',
    id: '',
    autocomplete: '',
    inputMode: '',
    getAttribute(k) { return k === 'aria-label' ? '验证码' : '' },
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 120, height: 30 }),
    ownerDocument: { defaultView: null },
  }
  const zhWin = {
    __dshCursor: { version: 6, beginAgent() { return true }, move: () => 0, click() {}, label: s => labelsSeen.push(s) },
    getComputedStyle: () => ({ webkitTextSecurity: 'none' }),
  }
  zhInput.ownerDocument.defaultView = zhWin
  const zhCtx = vm.createContext({ window: zhWin, document: { activeElement: zhInput }, getComputedStyle: zhWin.getComputedStyle })
  w.command = async (method, params) => method === 'Runtime.evaluate'
    ? { result: { value: await vm.runInContext(params.expression, zhCtx) } } : {}
  await w.request('type', { tabId: 1, text: 'A7bK', force: true })
  assert.equal(labelsSeen.at(-1), 'Type ••••••', 'Chinese aria-label="验证码" must be masked on cursor label')

  // Human keydown during send() beginAgent sync before Input.insertText must NOT be swallowed.
  S.pageAgentUntil.delete(1)
  const insertsBefore = w.calls.filter(c => c.method === 'Input.insertText').length
  w.command = async (method, params) => {
    if (method === 'Runtime.evaluate' && params.expression.includes('beginAgent(1500), true')) {
      w.bridge({ bridgeEvent: 'userInput', type: 'keydown' })
      return { result: { value: true } }
    }
    return {}
  }
  await assert.rejects(w.request('type', { tabId: 1, text: 'oops', noCursor: true }), /USER_ACTIVE|放开|中止/)
  assert.equal(w.calls.filter(c => c.method === 'Input.insertText').length, insertsBefore)

  // 6. clickText("Row A") reused text node mutated to "Row B" during scroll must abort without clicking.
  S.userTakeover.delete(1)
  const reusedText = { nodeValue: 'Row A', isConnected: true }
  const reusedBtn = {
    tagName: 'BUTTON',
    get innerText() { return reusedText.nodeValue },
    isConnected: true,
    getAttribute: () => '',
    getRootNode: () => ({}),
    contains: n => n === reusedText,
    scrollIntoView() { reusedText.nodeValue = 'Row B' },
    getBoundingClientRect: () => ({ left: 20, top: 20, width: 80, height: 30 }),
  }
  reusedText.parentElement = reusedBtn
  const reuseEnv = vm.createContext({
    window: { innerWidth: 800, innerHeight: 600 },
    document: {
      querySelectorAll: () => [reusedBtn],
      elementFromPoint: () => reusedBtn,
      createTreeWalker: () => {
        let done = false
        return { nextNode: () => (done ? null : (done = true, reusedText)) }
      },
      createRange: () => ({
        selectNodeContents() {},
        getBoundingClientRect: () => ({ left: 20, top: 20, width: 60, height: 20 }),
      }),
    },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    NodeFilter: { SHOW_TEXT: 4 },
    requestAnimationFrame: cb => cb(),
    setTimeout: fn => fn(),
  })
  const pressedBeforeReuse = w.calls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed').length
  w.command = async (method, params) => method === 'Runtime.evaluate'
    ? { result: { value: await vm.runInContext(params.expression, reuseEnv) } } : {}
  await assert.rejects(w.request('clickText', { tabId: 1, text: 'Row A' }), /没找到目标元素/)
  assert.equal(w.calls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed').length, pressedBeforeReuse)
})

test('Round-3 review fixes: startup/releaseAll cancel, key guard, session-paired release, drag takeover during plan, hover row swap, label/labelledby mask', async t => {
  const w = await world(t)
  let attachCount = 0
  const origAttach = w.chrome.debugger.attach
  w.chrome.debugger.attach = async (...a) => { attachCount++; return origAttach(...a) }

  // 1. Click arriving during startupReady, then releaseAllTabs -> must abort without attaching.
  let finishStartup
  S.startupReady = new Promise(r => { finishStartup = r })
  const earlyClick = w.request('click', { tabId: 1, x: 10, y: 10, noCursor: true })
  await releaseAllTabs()
  finishStartup()
  await assert.rejects(earlyClick, /放开|中止/)
  assert.equal(attachCount, 0, 'click received before startupReady must abort after releaseAllTabs')

  // 2. key() releasing while chooser arming is in flight -> must NOT re-attach or press key.
  await w.ops.attach({ tabId: 1 })
  const attachBeforeKey = attachCount
  w.chrome.extension = { isAllowedFileSchemeAccess: async () => { await releaseTab(1); return true } }
  const keysBefore = w.calls.filter(c => c.method === 'Input.dispatchKeyEvent').length
  await assert.rejects(w.request('key', { tabId: 1, key: 'Enter', chooser: true }), /放开|中止/)
  assert.equal(attachCount, attachBeforeKey, 'key() must not re-attach after releaseTab during chooser arming')
  assert.equal(w.calls.filter(c => c.method === 'Input.dispatchKeyEvent').length, keysBefore)

  // 3. Click presses in session 1; releaseTab + another attach starts session 2 -> stale click must NOT release into session 2.
  await w.ops.attach({ tabId: 1 })
  let releasedInSession2 = false
  w.command = async (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') {
      void releaseTab(1).then(() => w.ops.attach({ tabId: 1 }))
      return {}
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      releasedInSession2 = true
    }
    return {}
  }
  await assert.rejects(w.request('click', { tabId: 1, x: 15, y: 15, noCursor: true }), /放开|中止/)
  assert.equal(releasedInSession2, false, 'stale click must not dispatch mouseReleased into a different debugger session')

  // 4. Coordinate drag: human keydown after mousePressed aborts drag AND still cleanly releases held mouse button in original session.
  await w.ops.attach({ tabId: 1 })
  let dragReleaseCount = 0
  w.command = async (method, params) => {
    if (method === 'Runtime.evaluate' && params.expression.includes('const native =')) {
      return { result: { value: { a: { x: 10, y: 10 }, b: { x: 90, y: 90 }, native: false, aIn: true, bIn: true } } }
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') {
      w.bridge({ bridgeEvent: 'userInput', type: 'keydown' })
      return {}
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      dragReleaseCount++
      return {}
    }
    return {}
  }
  await assert.rejects(drag((op, args) => w.request(op, args), 1, { x: 10, y: 10 }, { x: 90, y: 90 }, { steps: 2 }), /USER_ACTIVE|放开|中止/)
  assert.equal(dragReleaseCount, 1, 'drag cleanup must release held mouse button when original session is still attached')

  // 5. HTML5 drag: human keydown during PLAN_JS must reject before NATIVE_JS runs.
  S.userTakeover.delete(1)
  let nativeRan = false
  w.command = async (method, params) => {
    if (method === 'Runtime.evaluate' && params.expression.includes('const native =')) {
      w.bridge({ bridgeEvent: 'userInput', type: 'keydown' })
      return { result: { value: { a: { x: 10, y: 10 }, b: { x: 90, y: 90 }, native: true, aIn: true, bIn: true } } }
    }
    if (method === 'Runtime.evaluate' && params.expression.includes('DataTransfer')) {
      nativeRan = true
      return { result: { value: { accepted: true } } }
    }
    return {}
  }
  await assert.rejects(drag((op, args) => w.request(op, args), 1, { x: 10, y: 10 }, { x: 90, y: 90 }), /USER_ACTIVE|放开|中止/)
  assert.equal(nativeRan, false, 'HTML5 drop must not run after human keydown during PLAN_JS')

  // 6. clickText: hover (mouseMoved) triggers virtual-list row swap from Row A -> Row B -> must abort before mousePressed.
  S.userTakeover.delete(1)
  const swapText = { nodeValue: 'Row A', isConnected: true }
  const swapBtn = {
    tagName: 'BUTTON',
    get innerText() { return swapText.nodeValue },
    isConnected: true,
    getAttribute: () => '',
    getRootNode: () => ({}),
    contains: n => n === swapText,
    scrollIntoView() {},
    getBoundingClientRect: () => ({ left: 20, top: 20, width: 80, height: 30 }),
  }
  swapText.parentElement = swapBtn
  const swapEnv = vm.createContext({
    window: { innerWidth: 800, innerHeight: 600 },
    document: {
      querySelectorAll: () => [swapBtn],
      elementFromPoint: () => swapBtn,
      createTreeWalker: () => {
        let done = false
        return { nextNode: () => (done ? null : (done = true, swapText)) }
      },
      createRange: () => ({
        selectNodeContents() {},
        getBoundingClientRect: () => ({ left: 20, top: 20, width: 60, height: 20 }),
      }),
    },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    NodeFilter: { SHOW_TEXT: 4 },
    requestAnimationFrame: cb => cb(),
    setTimeout: fn => fn(),
  })
  const pressedBeforeSwap = w.calls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed').length
  w.command = async (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved') {
      swapText.nodeValue = 'Row B'
      return {}
    }
    if (method === 'Runtime.evaluate') return { result: { value: await vm.runInContext(params.expression, swapEnv) } }
    return {}
  }
  await assert.rejects(w.request('clickText', { tabId: 1, text: 'Row A', noCursor: true }), /已变化/)
  assert.equal(w.calls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed').length, pressedBeforeSwap)

  // 7. <label for> and aria-labelledby "验证码" mask both snapshot/isSensitiveField and type() cursor badge.
  const labelsSeen = []
  const labelNode = { innerText: '验证码', textContent: '验证码' }
  const labeledInput = {
    tagName: 'INPUT',
    type: 'text',
    id: 'plainBox',
    value: 'A7bK',
    name: '',
    autocomplete: '',
    inputMode: '',
    labels: [labelNode],
    getAttribute: k => (k === 'id' ? 'plainBox' : ''),
    getRootNode: () => ({}),
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 120, height: 30 }),
    ownerDocument: null,
  }
  const byIdInput = {
    tagName: 'INPUT',
    type: 'text',
    id: 'otherBox',
    value: 'X9q2',
    name: '',
    autocomplete: '',
    inputMode: '',
    getAttribute: k => (k === 'aria-labelledby' ? 'lbl-code' : ''),
    getRootNode: () => ({ getElementById: id => (id === 'lbl-code' ? labelNode : null) }),
    getBoundingClientRect: () => ({ left: 10, top: 60, width: 120, height: 30 }),
    ownerDocument: null,
  }
  const maskWin = {
    __dshCursor: { version: 6, beginAgent() { return true }, move: () => 0, click() {}, label: s => labelsSeen.push(s) },
    getComputedStyle: () => ({ webkitTextSecurity: 'none' }),
  }
  const maskDoc = { activeElement: labeledInput, defaultView: maskWin, getElementById: id => (id === 'lbl-code' ? labelNode : null) }
  labeledInput.ownerDocument = maskDoc
  byIdInput.ownerDocument = maskDoc
  const maskCtx = vm.createContext({ window: maskWin, document: maskDoc, getComputedStyle: maskWin.getComputedStyle })
  w.command = async (method, params) => method === 'Runtime.evaluate'
    ? { result: { value: await vm.runInContext(params.expression, maskCtx) } } : {}
  await w.request('type', { tabId: 1, text: 'A7bK', force: true })
  assert.equal(labelsSeen.at(-1), 'Type ••••••', '<label for> "验证码" must mask cursor label')
  maskDoc.activeElement = byIdInput
  await w.request('type', { tabId: 1, text: 'X9q2', force: true })
  assert.equal(labelsSeen.at(-1), 'Type ••••••', 'aria-labelledby "验证码" must mask cursor label')
})

test('Final review fixes: same-text row reorder, human keydown aborts multi-key, delayed press reply session mismatch, skipped drag release rejects', async t => {
  const w = await world(t)

  // 1. Two rows both have "删除"; mouseMoved reorders list so rowB is now at rowA's coords -> must abort before mousePressed.
  const rowA = {
    tagName: 'BUTTON', innerText: '删除', isConnected: true, getAttribute: () => '',
    getRootNode: () => ({}), contains(n) { return n === this || n === textA }, scrollIntoView() {},
    getBoundingClientRect: () => ({ left: 20, top: 20, width: 60, height: 28 }),
  }
  const textA = { nodeValue: '删除', parentElement: rowA, isConnected: true }
  const rowB = {
    tagName: 'BUTTON', innerText: '删除', isConnected: true, getAttribute: () => '',
    getRootNode: () => ({}), contains(n) { return n === this }, scrollIntoView() {},
    getBoundingClientRect: () => ({ left: 20, top: 20, width: 60, height: 28 }),
  }
  let hitEl = rowA
  const dupEnv = vm.createContext({
    window: { innerWidth: 800, innerHeight: 600 },
    document: {
      querySelectorAll: () => [rowA, rowB],
      elementFromPoint: () => hitEl,
      createTreeWalker: () => {
        let done = false
        return { nextNode: () => (done ? null : (done = true, textA)) }
      },
      createRange: () => ({
        selectNodeContents() {},
        getBoundingClientRect: () => ({ left: 20, top: 20, width: 40, height: 20 }),
      }),
    },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    NodeFilter: { SHOW_TEXT: 4 },
    requestAnimationFrame: cb => cb(),
    setTimeout: fn => fn(),
  })
  const pressedBeforeDup = w.calls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed').length
  w.command = async (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved') { hitEl = rowB; return {} }
    if (method === 'Runtime.evaluate') return { result: { value: await vm.runInContext(params.expression, dupEnv) } }
    return {}
  }
  await assert.rejects(w.request('clickText', { tabId: 1, text: '删除', noCursor: true }), /已变化/)
  assert.equal(w.calls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed').length, pressedBeforeDup)

  // 2. Repeated key("Enter", times=4): human keydown at first keyUp interrupts remaining 3 presses.
  await w.ops.attach({ tabId: 1 })
  let enterDowns = 0
  w.command = async (method, params) => {
    if (method === 'Input.dispatchKeyEvent' && params?.type === 'keyDown') {
      enterDowns++
      w.bridge({ bridgeEvent: 'userInput', type: 'keydown', key: 'Enter', code: 'Enter' }) // agent's own echo
      return {}
    }
    if (method === 'Input.dispatchKeyEvent' && params?.type === 'keyUp' && enterDowns === 1) {
      w.bridge({ bridgeEvent: 'userInput', type: 'keydown', key: 'Enter', code: 'Enter' }) // human keydown right after!
      return {}
    }
    return {}
  }
  await assert.rejects(w.request('key', { tabId: 1, key: 'Enter', times: 4 }), /USER_ACTIVE|放开|中止/)
  assert.equal(enterDowns, 1, 'human keydown at first keyUp must stop remaining 3 Enter presses')

  // 3. Delayed mousePressed reply resolving after detach + re-attach to session 2 must NOT send mouseReleased to session 2.
  S.userTakeover.delete(1)
  await w.ops.attach({ tabId: 1 })
  let releaseCalledOnS2 = false
  w.command = async (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') {
      await releaseTab(1)
      await w.ops.attach({ tabId: 1 })
      return {}
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      releaseCalledOnS2 = true
    }
    return {}
  }
  await assert.rejects(w.request('click', { tabId: 1, x: 10, y: 10, noCursor: true }), /放开|中止/)
  assert.equal(releaseCalledOnS2, false, 'delayed mousePressed reply must remember dispatch attachSeq and never release into session 2')

  // 4. Drag released right after final mouseMoved (mouseReleased skipped) must throw instead of reporting success.
  await w.ops.attach({ tabId: 1 })
  let moveSteps = 0
  w.command = async (method, params) => {
    if (method === 'Runtime.evaluate' && params.expression.includes('const native =')) {
      return { result: { value: { a: { x: 10, y: 10 }, b: { x: 80, y: 80 }, native: false, aIn: true, bIn: true } } }
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved' && params?.buttons === 1) {
      moveSteps++
      if (moveSteps === 2) await releaseTab(1)
      return {}
    }
    return {}
  }
  await assert.rejects(drag((op, args) => w.request(op, args), 1, { x: 10, y: 10 }, { x: 80, y: 80 }, { steps: 2 }), /中断|放开|interrupted/)

  // 5. Initially occluded Row A ("删除"): hover dismisses overlay and moves Row B ("删除") into (x,y) -> must abort before mousePressed.
  const overlay = { tagName: 'DIV', innerText: 'Tip', id: 'tip', getAttribute: () => '', getRootNode: () => ({}), contains(n) { return n === this } }
  hitEl = overlay
  const pressedBeforeOcc = w.calls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed').length
  w.command = async (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved') { hitEl = rowB; return {} }
    if (method === 'Runtime.evaluate') return { result: { value: await vm.runInContext(params.expression, dupEnv) } }
    return {}
  }
  await assert.rejects(w.request('clickText', { tabId: 1, text: '删除', noCursor: true }), /已变化/)
  assert.equal(w.calls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed').length, pressedBeforeOcc)

  // 6. Real installInputListener delivers human Enter 12ms after agent Enter (no 200ms drop on non-repeat),
  //    AND child-iframe pointerdown at local (25, 30) for CDP top-viewport (125, 90) does NOT false-trigger takeover!
  await w.ops.attach({ tabId: 1 })
  const listenerInj = w.injections.findLast(i => i.world === 'ISOLATED' && i.target?.allFrames)
  assert(listenerInj, 'installInputListener should have been injected')
  let fakeNow = 1000
  const makeFrameListener = (isTop, frameId) => {
    const handlers = new Map()
    const winObj = {
      addEventListener: (type, fn) => handlers.set(type, fn),
    }
    winObj.top = isTop ? winObj : {}
    const ctx = vm.createContext({
      performance: { now: () => fakeNow },
      window: winObj,
      chrome: {
        runtime: {
          sendMessage: async msg => {
            w.chrome.runtime.onMessage.emit(msg, { id: w.chrome.runtime.id, tab: w.tab(1), frameId }, () => {})
          },
        },
      },
    })
    vm.runInContext('(' + listenerInj.func + ')()', ctx)
    return (type, ev) => handlers.get(type)({ type, isTrusted: true, ...ev })
  }
  const fireTop = makeFrameListener(true, 0)
  const fireIframe = makeFrameListener(false, 7)

  // Iframe drag start: CDP dispatches top-viewport (125, 90), child frame reports local (25, 30) -> NOT a takeover!
  w.command = async (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') {
      fireIframe('pointerdown', { button: 0, clientX: 25, clientY: 30 })
    }
    return {}
  }
  await w.request('cdp', { tabId: 1, method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', button: 'left', x: 125, y: 90 } })
  assert.equal(S.userTakeover.size, 0, 'child iframe pointerdown with local coords must match agent drag start without false takeover')

  // Repeated Enter x4 via real page listener: human Enter 12ms later MUST interrupt remaining 3 presses!
  let realEnterCount = 0
  w.command = async (method, params) => {
    if (method === 'Input.dispatchKeyEvent' && params?.type === 'keyDown') {
      realEnterCount++
      fireTop('keydown', { key: 'Enter', code: 'Enter', repeat: false })
      return {}
    }
    if (method === 'Input.dispatchKeyEvent' && params?.type === 'keyUp' && realEnterCount === 1) {
      fakeNow += 12
      fireTop('keydown', { key: 'Enter', code: 'Enter', repeat: false })
      return {}
    }
    return {}
  }
  await assert.rejects(w.request('key', { tabId: 1, key: 'Enter', times: 4 }), /USER_ACTIVE|放开|中止/)
  assert.equal(realEnterCount, 1, 'real page listener must forward human Enter 12ms after agent Enter')

  // 7. Tooltip inside Row B's button covers Row A; hover hides tooltip -> Row B must NOT be treated as same cover!
  S.userTakeover.delete(1)
  const tipInsideB = { tagName: 'SPAN', innerText: 'Tip', id: 'tip-in-b', getAttribute: () => '', getRootNode: () => ({}), contains(n) { return n === this } }
  const rowBWithTip = {
    tagName: 'BUTTON', innerText: '删除', isConnected: true, getAttribute: () => '',
    getRootNode: () => ({}), contains(n) { return n === this || n === tipInsideB }, scrollIntoView() {},
    getBoundingClientRect: () => ({ left: 20, top: 20, width: 60, height: 28 }),
  }
  hitEl = tipInsideB
  const pressedBeforeTip = w.calls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed').length
  w.command = async (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved') { hitEl = rowBWithTip; return {} }
    if (method === 'Runtime.evaluate') return { result: { value: await vm.runInContext(params.expression, dupEnv) } }
    return {}
  }
  await assert.rejects(w.request('clickText', { tabId: 1, text: '删除', noCursor: true }), /已变化/)
  assert.equal(w.calls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed').length, pressedBeforeTip)

  // 8. Failed agent mousePressed dispatch immediately cancels pending token so immediate human click in iframe IS detected!
  w.command = async (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') throw new Error('dispatch failed')
    return {}
  }
  await assert.rejects(
    w.request('cdp', { tabId: 1, method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', button: 'left', x: 125, y: 90 } }),
    /dispatch failed/,
  )
  fireIframe('pointerdown', { button: 0, clientX: 5, clientY: 5 })
  assert.equal(S.userTakeover.get(1)?.type, 'pointerdown', 'human iframe click right after failed agent dispatch must trigger takeover')

  // 9. Same-origin iframe with CSS transform: scale(2): local (50, 30) in iframe at (100, 60) maps to top-viewport (200, 120) -> NOT a takeover!
  S.userTakeover.delete(1)
  const scaledHandlers = new Map()
  const parentWin = { getComputedStyle: () => ({ paddingLeft: '0px', paddingTop: '0px', transform: 'matrix(2, 0, 0, 2, 0, 0)' }) }
  parentWin.top = parentWin
  const scaledFrameEl = {
    offsetWidth: 200,
    offsetHeight: 150,
    clientLeft: 0,
    clientTop: 0,
    getBoundingClientRect: () => ({ left: 100, top: 60, width: 400, height: 300 }),
  }
  const scaledWin = {
    top: parentWin,
    parent: parentWin,
    frameElement: scaledFrameEl,
    addEventListener: (type, fn) => scaledHandlers.set(type, fn),
  }
  const scaledCtx = vm.createContext({
    performance: { now: () => fakeNow },
    window: scaledWin,
    chrome: {
      runtime: {
        sendMessage: async msg => {
          w.chrome.runtime.onMessage.emit(msg, { id: w.chrome.runtime.id, tab: w.tab(1), frameId: 9 }, () => {})
        },
      },
    },
  })
  vm.runInContext('(' + listenerInj.func + ')()', scaledCtx)
  w.command = async (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') {
      scaledHandlers.get('pointerdown')({ type: 'pointerdown', isTrusted: true, button: 0, clientX: 50, clientY: 30 })
    }
    return {}
  }
  await w.request('cdp', { tabId: 1, method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', button: 'left', x: 200, y: 120 } })
  assert.equal(S.userTakeover.size, 0, 'scaled same-origin iframe pointerdown must map to top-viewport coords (200, 120) without false takeover')

  // 10. Mirrored iframe (`scale: -1 1`), mirrored ancestor (`transform: scaleX(-1)`), slotted shadow ancestor, and >64-depth chain
  //     all degrade coordsTop=false without false takeover (assertions verified in test body, not inside sendMessage).
  const deepRoot = { parentElement: null }
  let deepCur = deepRoot
  for (let i = 0; i < 65; i++) deepCur = { parentElement: deepCur }
  const slotOuter = { parentElement: null }
  const slotNode = { parentElement: slotOuter }
  for (const [label, makeFrame] of [
    ['iframe scale: -1 1', () => ({
      fEl: { offsetWidth: 200, offsetHeight: 150, clientLeft: 0, clientTop: 0, parentElement: null, getBoundingClientRect: () => ({ left: 100, top: 60, width: 200, height: 150 }) },
      styleOf: () => ({ paddingLeft: '0px', paddingTop: '0px', transform: 'none', scale: '-1 1' }),
    })],
    ['ancestor transform: scaleX(-1)', () => {
      const ancEl = { parentElement: null }
      const fEl = { offsetWidth: 200, offsetHeight: 150, clientLeft: 0, clientTop: 0, parentElement: ancEl, getBoundingClientRect: () => ({ left: 100, top: 60, width: 200, height: 150 }) }
      return {
        fEl,
        styleOf: (el) => (el === ancEl ? { transform: 'matrix(-1, 0, 0, 1, 0, 0)' } : { paddingLeft: '0px', paddingTop: '0px', transform: 'none', scale: 'none' }),
      }
    }],
    ['slotted shadow ancestor mirror', () => {
      const fEl = { offsetWidth: 200, offsetHeight: 150, clientLeft: 0, clientTop: 0, parentElement: null, assignedSlot: slotNode, getBoundingClientRect: () => ({ left: 100, top: 60, width: 200, height: 150 }) }
      return {
        fEl,
        styleOf: (el) => (el === slotOuter ? { transform: 'matrix(-1, 0, 0, 1, 0, 0)' } : { paddingLeft: '0px', paddingTop: '0px', transform: 'none', scale: 'none' }),
      }
    }],
    ['>64 ancestor depth fail-safe', () => {
      const fEl = { offsetWidth: 200, offsetHeight: 150, clientLeft: 0, clientTop: 0, parentElement: deepCur, getBoundingClientRect: () => ({ left: 100, top: 60, width: 200, height: 150 }) }
      return {
        fEl,
        styleOf: () => ({ paddingLeft: '0px', paddingTop: '0px', transform: 'none', scale: 'none' }),
      }
    }],
  ]) {
    S.userTakeover.delete(1)
    const hMap = new Map()
    const sent = []
    const { fEl, styleOf } = makeFrame()
    const pWin = { getComputedStyle: styleOf }
    pWin.top = pWin
    const mWin = { top: pWin, parent: pWin, frameElement: fEl, addEventListener: (type, fn) => hMap.set(type, fn) }
    const mCtx = vm.createContext({
      performance: { now: () => fakeNow },
      window: mWin,
      chrome: {
        runtime: {
          sendMessage: async msg => {
            sent.push(msg)
            w.chrome.runtime.onMessage.emit(msg, { id: w.chrome.runtime.id, tab: w.tab(1), frameId: 10 }, () => {})
          },
        },
      },
    })
    vm.runInContext('(' + listenerInj.func + ')()', mCtx)
    w.command = async (method, params) => {
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') {
        hMap.get('pointerdown')({ type: 'pointerdown', isTrusted: true, button: 0, clientX: 50, clientY: 30 })
      }
      return {}
    }
    await w.request('cdp', { tabId: 1, method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', button: 'left', x: 250, y: 90 } })
    assert.equal(sent.length, 1, `${label} must send pointerdown message`)
    assert.equal(sent[0].coordsTop, false, `${label} must report coordsTop=false`)
    assert.equal(S.userTakeover.size, 0, `${label} must not false-trigger takeover`)
  }
})

// End-to-end regression suite for v2.1.0 P0+P1 speed & model-efficiency upgrade:
// real plugin tools ↔ real socket ↔ real extension SW (dispatch/actions/conditions/snapshot/page-access/cursor/confirm).
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'

import { DETACH_IDLE_MS, S, resetState } from '../plugin/vendor/extension/sw/state.js'
import { boot, getOps } from '../plugin/vendor/extension/sw/boot.js'
import { handle } from '../plugin/vendor/extension/sw/dispatch.js'
import { addProtectedSite, removeProtectedSite, resetConfirm } from '../plugin/vendor/extension/sw/confirm.js'
import { setCursorPace, setShowCursor, releaseTab } from '../plugin/vendor/extension/sw/popup-api.js'
import { getRecentSecrets, makeSecretRedactor, receiptOf, rememberSecrets } from '../plugin/vendor/extension/sw/page-access.js'
import { callInfo } from '../plugin/core/transport.js'
import { expectedDocId } from '../plugin/refs.js'
import { apply } from '../plugin/index.js'
import { hasDesktopCompanion, downloadHint } from '../plugin/core/companion.js'
import { chooserNote, uploadError } from '../plugin/core/upload.js'
import { setPluginLocale } from '../plugin/core/locale.js'
import { isAxRef } from '../plugin/vendor/extension/sw/ref-space.js'

const tick = () => new Promise((r) => setImmediate(r))
const noop = async () => {}

function event() {
  const listeners = new Set()
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    emit: (...args) => [...listeners].map((fn) => fn(...args)),
    listeners,
  }
}

/** Tiny DOM + VM page that runs real scanPage, resolveRef, frameAction, observeCondition, liveRegions. */
function makePage(initialUrl = 'https://app.example.org/home', initialTitle = 'Home') {
  let timeOrigin = 1000
  let scrollY = 0
  const listeners = new Map()
  const observers = new Set()
  const notifyMutations = () => { for (const obs of observers) obs._fire() }

  class Event {
    constructor(type, opts = {}) { this.type = type; this.bubbles = !!opts.bubbles; this.composed = !!opts.composed }
  }
  class DragEvent extends Event {
    constructor(type, opts = {}) { super(type, opts); this.clientX = opts.clientX; this.clientY = opts.clientY; this.dataTransfer = opts.dataTransfer }
  }
  class DataTransfer {
    constructor() { this.store = new Map() }
    setData(k, v) { this.store.set(k, v) }
    getData(k) { return this.store.get(k) || '' }
  }
  class MutationObserver {
    constructor(cb) { this.cb = cb; this.active = false }
    observe() { this.active = true; observers.add(this) }
    disconnect() { this.active = false; observers.delete(this) }
    _fire() { if (this.active) queueMicrotask(() => { if (this.active) this.cb([], this) }) }
  }

  class Element {
    constructor(tag, attrs = {}, text = '') {
      this.nodeType = 1
      this.tagName = tag.toUpperCase()
      this.attrs = new Map()
      this.children = []
      this.parentElement = null
      this.ownerDocument = doc
      this.isConnected = false
      this._text = text
      this._value = ''
      this.checked = false
      this.indeterminate = false
      this.disabled = false
      this.readOnly = false
      this.type = attrs.type || (this.tagName === 'INPUT' ? 'text' : '')
      this.rect = { left: 20, top: 20, width: 120, height: 32, right: 140, bottom: 52 }
      this.style = { display: 'block', visibility: 'visible', opacity: '1', cursor: 'default', overflowY: 'visible', overflowX: 'visible' }
      this.options = []
      this.scrollTop = 0
      this.scrollHeight = 800
      this.clientHeight = 800
      this.scrollWidth = 800
      this.clientWidth = 800
      this.offsetWidth = 120
      this.offsetHeight = 32
      this.clientLeft = 0
      this.clientTop = 0
      this._listeners = new Map()
      for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v)
    }
    get id() { return this.attrs.get('id') || '' }
    get name() { return this.attrs.get('name') || '' }
    get tabIndex() { return this.attrs.has('tabindex') ? Number(this.attrs.get('tabindex')) : -1 }
    get innerText() {
      if (this._text) return this._text
      return this.children.map((c) => c.innerText).filter(Boolean).join(' ')
    }
    set innerText(v) { this._text = String(v); notifyMutations() }
    get textContent() { return this.innerText }
    set textContent(v) { this._text = String(v); notifyMutations() }
    get value() { return this._value }
    set value(v) { this._value = String(v); notifyMutations() }
    get selectedOptions() { return this.options.filter((o) => o.value === this._value) }
    get childNodes() { return this.children }
    setAttribute(k, v) {
      this.attrs.set(k, String(v))
      if (k === 'type') this.type = String(v)
      if (k === 'disabled') this.disabled = true
      notifyMutations()
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null }
    hasAttribute(k) { return this.attrs.has(k) }
    removeAttribute(k) { this.attrs.delete(k); notifyMutations() }
    append(...nodes) {
      for (const n of nodes) {
        n.parentElement = this
        n.ownerDocument = doc
        this.children.push(n)
        const mark = (x, connected) => { x.isConnected = connected; for (const c of x.children) mark(c, connected) }
        if (this.isConnected) mark(n, true)
      }
      notifyMutations()
    }
    remove() {
      if (!this.parentElement) return
      const i = this.parentElement.children.indexOf(this)
      if (i >= 0) this.parentElement.children.splice(i, 1)
      this.parentElement = null
      const mark = (x) => { x.isConnected = false; for (const c of x.children) mark(c) }
      mark(this)
      notifyMutations()
    }
    contains(other) {
      let cur = other
      while (cur) { if (cur === this) return true; cur = cur.parentElement }
      return false
    }
    getRootNode() { return doc }
    getBoundingClientRect() { return { ...this.rect } }
    getClientRects() { return this.rect.width > 0 && this.rect.height > 0 ? [this.rect] : [] }
    scrollIntoView() {}
    scrollBy({ top = 0 } = {}) { this.scrollTop += top }
    focus() { doc.activeElement = this }
    select() { this._selected = true }
    click() {
      if (this.tagName === 'INPUT' && this.type === 'checkbox') this.checked = !this.checked
      this.dispatchEvent(new Event('click', { bubbles: true }))
    }
    addEventListener(type, fn) {
      const list = this._listeners.get(type) || []
      list.push(fn)
      this._listeners.set(type, list)
    }
    dispatchEvent(ev) {
      for (const fn of this._listeners.get(ev.type) || []) fn(ev)
      notifyMutations()
      return true
    }
    matches(sel) {
      if (sel.includes(',')) return sel.split(',').some(part => this.matches(part.trim()))
      if (sel === ':disabled') return this.disabled
      if (sel.startsWith('#')) return this.id === sel.slice(1)
      if (sel.startsWith('[') && sel.endsWith(']')) {
        const eq = sel.indexOf('=')
        if (eq > 0) {
          const k = sel.slice(1, eq).trim()
          const v = sel.slice(eq + 1, -1).trim().replace(/^["']|["']$/g, '')
          return this.getAttribute(k) === v
        }
        return this.hasAttribute(sel.slice(1, -1).trim())
      }
      return this.tagName === sel.toUpperCase()
    }
    closest(sel) {
      let cur = this
      while (cur) {
        if (sel.split(',').some((s) => cur.matches(s.trim()))) return cur
        cur = cur.parentElement
      }
      return null
    }
    querySelectorAll(sel) {
      const parts = sel.split(',').map((s) => s.trim()).filter(Boolean)
      const out = []
      const walk = (n) => {
        for (const c of n.children) {
          if (parts.some((p) => p === '*' || c.matches(p))) out.push(c)
          walk(c)
        }
      }
      walk(this)
      return out
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
  }

  class HTMLInputElement extends Element {}
  Object.defineProperty(HTMLInputElement.prototype, 'value', {
    get() { return this._value },
    set(v) { this._value = String(v); notifyMutations() },
    configurable: true,
  })
  class HTMLTextAreaElement extends Element {}
  Object.defineProperty(HTMLTextAreaElement.prototype, 'value', {
    get() { return this._value },
    set(v) { this._value = String(v); notifyMutations() },
    configurable: true,
  })
  class HTMLSelectElement extends Element {}
  Object.defineProperty(HTMLSelectElement.prototype, 'value', {
    get() { return this._value },
    set(v) { this._value = String(v); notifyMutations() },
    configurable: true,
  })

  const doc = {
    title: initialTitle,
    readyState: 'complete',
    activeElement: null,
    defaultView: null,
    documentElement: null,
    body: null,
    scrollingElement: null,
    getElementById(id) { return doc.body.querySelector('#' + id) },
    querySelector(sel) { return doc.body.querySelector(sel) },
    querySelectorAll(sel) { return doc.body.querySelectorAll(sel) },
    elementFromPoint(x, y) {
      let hit = doc.body
      const walk = (n) => {
        for (const c of n.children) {
          const r = c.rect
          if (x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height) hit = c
          walk(c)
        }
      }
      walk(doc.body)
      return hit
    },
    createElement(tag) {
      const u = tag.toUpperCase()
      if (u === 'INPUT') return new HTMLInputElement(tag)
      if (u === 'TEXTAREA') return new HTMLTextAreaElement(tag)
      if (u === 'SELECT') return new HTMLSelectElement(tag)
      return new Element(tag)
    },
    createTreeWalker() { return { nextNode: () => null } },
  }
  doc.documentElement = new Element('HTML')
  doc.documentElement.isConnected = true
  doc.documentElement.scrollHeight = 2400
  doc.body = new Element('BODY')
  doc.body.isConnected = true
  doc.body.rect = { left: 0, top: 0, width: 1280, height: 800 }
  doc.documentElement.append(doc.body)
  doc.scrollingElement = doc.documentElement

  const loc = {
    _href: initialUrl,
    get href() { return this._href },
    set href(v) { this._href = v },
    get origin() { try { return new URL(this._href).origin } catch { return 'null' } },
    get protocol() { try { return new URL(this._href).protocol } catch { return '' } },
    get host() { try { return new URL(this._href).host } catch { return '' } },
    get pathname() { try { return new URL(this._href).pathname } catch { return '' } },
    get search() { try { return new URL(this._href).search } catch { return '' } },
    get hash() { try { return new URL(this._href).hash } catch { return '' } },
  }

  const sandbox = {
    URL, URLSearchParams, TextEncoder, Map, Set, WeakMap, WeakRef, Promise, Date, Math, Number, String, Boolean, Array, Object, JSON, RegExp, Error,
    Uint32Array, crypto: globalThis.crypto,
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    requestAnimationFrame: (fn) => setTimeout(fn, 1),
    innerWidth: 1280, innerHeight: 800,
    get scrollY() { return scrollY },
    get scrollX() { return 0 },
    scrollBy(_dx, dy) { scrollY = Math.max(0, scrollY + (dy || 0)) },
    document: doc,
    location: loc,
    performance: { get timeOrigin() { return timeOrigin } },
    NodeFilter: { SHOW_TEXT: 4 },
    Event, DragEvent, DataTransfer, MutationObserver,
    HTMLInputElement, HTMLTextAreaElement, HTMLSelectElement,
    DOMMatrixReadOnly: class { constructor() { this.is2D = true; this.a = 1; this.b = 0; this.c = 0; this.d = 1 } },
    getComputedStyle: (el) => el.style,
    addEventListener: (type, fn) => { const s = listeners.get(type) || new Set(); s.add(fn); listeners.set(type, s) },
    removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
    __dshCursor: {
      version: 6,
      beginAgentCalls: 0,
      moveCalls: [],
      beginAgent() { this.beginAgentCalls++ },
      move(x, y, opts) { this.moveCalls.push({ x, y, opts }); return opts?.duration ?? 180 },
      label() {}, click() {}, down() {}, up() {}, scroll() {}, hide() {}, pos() { return { x: 0, y: 0 } }, place() {},
    },
  }
  const ctx = vm.createContext(sandbox)
  const win = vm.runInContext('this', ctx)
  win.window = win
  win.self = win
  doc.defaultView = win

  const makeEl = (tag, attrs = {}, text = '', rect) => {
    const u = tag.toUpperCase()
    const el = u === 'INPUT' ? new HTMLInputElement(tag, attrs, text)
      : u === 'TEXTAREA' ? new HTMLTextAreaElement(tag, attrs, text)
        : u === 'SELECT' ? new HTMLSelectElement(tag, attrs, text)
          : new Element(tag, attrs, text)
    if (rect) el.rect = rect
    return el
  }

  return {
    ctx, sandbox, doc, loc, makeEl,
    bumpDocument(newUrl, newTitle) {
      timeOrigin += 500
      if (newUrl) loc._href = newUrl
      if (newTitle !== undefined) doc.title = newTitle
      vm.runInContext('delete window.__dshSnap; delete window.__dshScan; delete window.__dshDocToken;', ctx)
      delete sandbox.__dshSnap
      delete sandbox.__dshScan
      delete sandbox.__dshDocToken
    },
    setScrollY(v) { scrollY = v },
    getScrollY() { return scrollY },
    async evalExpr(expression) {
      const value = await vm.runInContext(expression, ctx)
      return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
    },
  }
}

async function createBridgeWorld(t, { url = 'https://app.example.org/home', title = 'Home', active = true, focused = true } = {}) {
  const page = makePage(url, title)
  const calls = []
  const posted = []
  const saved = {}
  const pendingReplies = new Map()
  let confirmWindowsOpened = 0
  let tabUrl = url
  let tabTitle = title
  const tabState = { id: 1, get url() { return tabUrl }, get title() { return tabTitle }, windowId: 1, active, pinned: false }

  const port = {
    postMessage: (msg) => {
      posted.push(msg)
      if (msg.id && pendingReplies.has(msg.id)) {
        const resolve = pendingReplies.get(msg.id)
        pendingReplies.delete(msg.id)
        resolve(msg)
      }
    },
    onMessage: event(),
    onDisconnect: event(),
  }
  const store = {
    get: async (keys) => {
      if (!keys) return { ...saved }
      const list = Array.isArray(keys) ? keys : [keys]
      const out = {}
      for (const k of list) if (k in saved) out[k] = saved[k]
      return out
    },
    set: async (values) => Object.assign(saved, values),
  }
  const chrome = {
    runtime: {
      id: 'dsh-v21-test',
      getManifest: () => ({ version: '2.2.0' }),
      getURL: (p) => `chrome-extension://dsh-v21-test/${p}`,
      connectNative: () => port,
      onMessage: event(),
      onStartup: event(),
      onInstalled: event(),
    },
    storage: { local: store, session: store, onChanged: event() },
    i18n: { getUILanguage: () => 'en' },
    action: { setBadgeText: noop, setBadgeBackgroundColor: noop, setIcon: noop, setTitle: noop },
    tabs: {
      get: async () => ({ ...tabState }),
      query: async () => [{ ...tabState }],
      create: async ({ url: u }) => ({ id: 1, url: u || 'about:blank', pendingUrl: u || 'about:blank', windowId: 1, active }),
      update: noop,
      remove: noop,
      onRemoved: event(),
      onCreated: event(),
      onUpdated: event(),
    },
    tabGroups: { query: async () => [] },
    windows: {
      get: async () => ({ id: 1, focused }),
      getLastFocused: async () => ({ id: 1, focused }),
      create: async (opts) => {
        if (String(opts?.url || '').includes('confirm.html')) confirmWindowsOpened++
        return { id: 99 }
      },
      remove: noop,
      update: noop,
      onRemoved: event(),
    },
    commands: { onCommand: event(), getAll: async () => [] },
    alarms: { create() {}, onAlarm: event() },
    debugger: {
      getTargets: async () => [],
      attach: noop,
      detach: noop,
      onDetach: event(),
      onEvent: event(),
      sendCommand: async ({ tabId }, method, params) => {
        calls.push({ tabId, method, params, at: Date.now() })
        if (w.onCdp) {
          const custom = await w.onCdp(method, params, tabId)
          if (custom !== undefined) return custom
        }
        if (method === 'Runtime.evaluate') {
          try {
            const value = await page.evalExpr(params.expression)
            return { result: { value } }
          } catch (err) {
            return { exceptionDetails: { text: err.message, exception: { description: err.message } } }
          }
        }
        if (method === 'Input.dispatchMouseEvent') {
          if (params.type === 'mouseWheel') return new Promise(() => {}) // mimics Chrome 155 no-reply wheel
          if (params.type === 'mousePressed') {
            const hit = page.doc.elementFromPoint(params.x, params.y)
            if (hit) hit.click()
          }
          return {}
        }
        if (method === 'Input.insertText') {
          const el = page.doc.activeElement
          if (el) el.value = (el.value || '') + (params.text || '')
          return {}
        }
        if (method === 'Input.dispatchKeyEvent') {
          if (params.type === 'rawKeyDown' || params.type === 'keyDown') {
            if (params.key === 'Backspace' && page.doc.activeElement) page.doc.activeElement.value = ''
            if (params.key === 'Enter' && page.doc.activeElement) {
              page.doc.activeElement.dispatchEvent(new page.sandbox.Event('submit', { bubbles: true }))
            }
          }
          return {}
        }
        if (method === 'Page.navigate') {
          const nextUrl = w.redirectMap?.[params.url] || params.url
          tabUrl = nextUrl
          tabTitle = w.titleMap?.[nextUrl] || 'Navigated'
          page.bumpDocument(nextUrl, tabTitle)
          const frame = { frameId: 'main-frame', loaderId: 'loader-' + calls.length }
          queueMicrotask(() => {
            chrome.debugger.onEvent.emit({ tabId }, 'Page.frameNavigated', { frame: { id: frame.frameId, loaderId: frame.loaderId, url: nextUrl } })
            chrome.debugger.onEvent.emit({ tabId }, 'Page.lifecycleEvent', { name: 'DOMContentLoaded', frameId: frame.frameId, loaderId: frame.loaderId })
            if (!w.hangLoadEvent) {
              setTimeout(() => {
                chrome.debugger.onEvent.emit({ tabId }, 'Page.lifecycleEvent', { name: 'load', frameId: frame.frameId, loaderId: frame.loaderId })
              }, 30)
            }
          })
          return frame
        }
        return {}
      },
    },
    scripting: {
      executeScript: async (details) => {
        if (details.files?.includes('in-page-cursor.js')) return [{ result: 'ready' }]
        if (details.func && details.target?.allFrames) return [{ result: tabUrl }]
        return [{ result: undefined }]
      },
    },
    extension: { isAllowedFileSchemeAccess: async () => true },
  }

  const w = {
    chrome, page, calls, posted, saved, redirectMap: {}, titleMap: {}, hangLoadEvent: false,
    get confirmWindowsOpened() { return confirmWindowsOpened },
    setTab(nextUrl, nextTitle) {
      tabUrl = nextUrl
      if (nextTitle !== undefined) tabTitle = nextTitle
      page.bumpDocument(nextUrl, nextTitle)
    },
    setTitle(nextTitle) { tabTitle = page.doc.title = nextTitle },
    onCdp: null,
  }

  const origChrome = globalThis.chrome
  globalThis.chrome = chrome
  resetConfirm()
  resetState()
  boot()
  await tick()

  // Spin up real Unix socket / Windows named pipe wiring plugin transport directly into SW handle()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v21-'))
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700)
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\dsh-v21-${randomUUID()}` : path.join(dir, 'bridge.sock')
  const tokenFile = path.join(dir, 'bridge.token')
  fs.writeFileSync(tokenFile, 'tok-v21\n' + socket, { mode: 0o600 })

  const opLog = []
  let legacyMode = false
  let versionReply = null
  const server = net.createServer((conn) => {
    let buf = ''
    conn.setEncoding('utf8')
    conn.on('data', async (chunk) => {
      buf += chunk
      const idx = buf.indexOf('\n')
      if (idx < 0) return
      const req = JSON.parse(buf.slice(0, idx))
      opLog.push({ op: req.op, args: req.args })
      if (req.op === 'version' && versionReply) {
        conn.end(JSON.stringify({ id: req.id, ...versionReply() }) + '\n')
        return
      }
      if (legacyMode && req.op === 'version') {
        conn.end(JSON.stringify({ id: req.id, ok: true, result: { version: '2.0.3', id: 'dsh-v21-test' } }) + '\n')
        return
      }
      if (legacyMode && ['act', 'dragGesture', 'waitCondition', 'snapshotScan', 'historyNav'].includes(req.op)) {
        conn.end(JSON.stringify({ id: req.id, ok: false, error: `不认识的操作: ${req.op}` }) + '\n')
        return
      }
      if (legacyMode && (req.op === 'info' || req.op === 'cdp' || req.op === 'eval') && req.args) {
        req.args = { ...req.args }
        delete req.args.noReattach
      }
      const replyPromise = new Promise((resolve) => pendingReplies.set(req.id, resolve))
      handle(req)
      const reply = await replyPromise
      if (legacyMode && reply?.ok && reply.result && typeof reply.result === 'object' && (req.op === 'cdp' || req.op === 'eval')) {
        const clean = { ...reply.result }
        if (req.op === 'cdp') delete clean.controlEpoch
        delete clean.navGeneration
        conn.end(JSON.stringify({ ...reply, result: clean }) + '\n')
        return
      }
      conn.end(JSON.stringify(reply) + '\n')
    })
  })
  await new Promise((res, rej) => server.listen(socket, res).once('error', rej))

  const prevEnv = {
    DSH_BRIDGE_DIR: process.env.DSH_BRIDGE_DIR,
    DSH_BRIDGE_SOCK: process.env.DSH_BRIDGE_SOCK,
    DSH_BRIDGE_TOKEN: process.env.DSH_BRIDGE_TOKEN,
  }
  process.env.DSH_BRIDGE_DIR = dir
  process.env.DSH_BRIDGE_SOCK = socket
  process.env.DSH_BRIDGE_TOKEN = tokenFile

  const tools = new Map()
  const origExists = fs.existsSync
  try {
    fs.existsSync = (f) => !String(f).endsWith(path.join('vendor', 'extension', 'manifest.json')) && origExists(f)
    apply({ tools: { register: (tool) => tools.set(tool.name, tool) }, on() {}, get: () => undefined }, { locale: 'en' })
  } finally {
    fs.existsSync = origExists
  }

  t.after(async () => {
    await new Promise((res) => server.close(res))
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(dir, { recursive: true, force: true })
    resetConfirm()
    resetState()
    globalThis.chrome = origChrome
  })

  w.tools = tools
  w.opLog = opLog
  w.setLegacyMode = (on) => { legacyMode = on }
  w.setVersionReply = (fn) => { versionReply = fn }
  w.run = (name, args = {}, sessionId = 'v21-sess') => tools.get(name).execute({ tab: '1', ...args }, { sessionId })
  w.request = async (op, args = {}) => {
    const id = randomUUID()
    const replyPromise = new Promise((resolve) => pendingReplies.set(id, resolve))
    handle({ id, op, args })
    const r = await replyPromise
    if (!r.ok) throw new Error(r.error)
    return r.result
  }
  return w
}

test('1. version().caps, DETACH_IDLE_MS=300s, and parallel ensure() CDP enables', async (t) => {
  assert.equal(DETACH_IDLE_MS, 300_000)
  const w = await createBridgeWorld(t)
  const ver = await w.request('version')
  assert.deepEqual(ver.caps, {
    actV1: true, navLifecycle: true, fastScroll: true, inPageWait: true, swDrag: true, snapshotV2: true, cursorPace: true,
    closedShadowV1: true, frameReceiptV1: true,
  })
  const inflight = []
  let maxConcurrent = 0
  const releaseGates = []
  w.onCdp = (method) => {
    if (method.endsWith('.enable') || method === 'Emulation.setFocusEmulationEnabled' || method === 'Page.setLifecycleEventsEnabled') {
      inflight.push(method)
      maxConcurrent = Math.max(maxConcurrent, inflight.length)
      return new Promise((res) => {
        releaseGates.push(() => {
          inflight.splice(inflight.indexOf(method), 1)
          res({})
        })
        if (releaseGates.length >= 7) releaseGates.forEach((fn) => fn())
      })
    }
  }
  await w.request('attach', { tabId: 1 })
  assert.equal(maxConcurrent, 7, 'all 7 CDP enables must run concurrently in Promise.all')
})

test('2. cursorPace 3-mode (fast/smooth/off) & showCursor backward compatibility', async (t) => {
  const w = await createBridgeWorld(t)
  const btn = w.page.makeEl('BUTTON', { id: 'go' }, 'Go', { left: 40, top: 40, width: 80, height: 30 })
  w.page.doc.body.append(btn)

  assert.equal(S.cursorPace, 'fast')
  assert.equal(S.showCursor, true)
  await w.request('attach', { tabId: 1 })
  const tFast0 = Date.now()
  await w.request('click', { tabId: 1, x: 60, y: 55 })
  const fastMs = Date.now() - tFast0
  assert.ok(fastMs < 160, `fast mode should not wait settle(180), got ${fastMs}ms`)
  assert.ok(w.page.sandbox.__dshCursor.beginAgentCalls > 0, 'fast mode must keep beginAgent synchronous')

  await setCursorPace('smooth', 'test')
  assert.equal(S.cursorPace, 'smooth')
  assert.equal(S.showCursor, true)
  const tSmooth0 = Date.now()
  await w.request('click', { tabId: 1, x: 60, y: 55 })
  const smoothMs = Date.now() - tSmooth0
  assert.ok(smoothMs >= 180 && smoothMs - fastMs >= 100, `smooth mode should wait settle(180) over fast (${fastMs}ms vs ${smoothMs}ms)`)

  await setCursorPace('off', 'test')
  assert.equal(S.cursorPace, 'off')
  assert.equal(S.showCursor, false)
  await setShowCursor(true, 'test')
  assert.equal(S.cursorPace, 'smooth', 'showCursor=true should restore lastCursorPace')
  assert.equal(S.showCursor, true)
})

test('3. fast scroll completes <200ms via JS fallback when mouseWheel has no reply', async (t) => {
  const w = await createBridgeWorld(t)
  const t0 = Date.now()
  const out = await w.run('browser_input', { action: 'scroll', dy: 500, observe: 'none' })
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 250, `scroll should finish far under 250ms (was 1500ms), got ${elapsed}ms`)
  assert.equal(w.page.getScrollY(), 500)
  assert.match(out.text, /500px/)
})

test('4. single-hop act (clickRef, type clear+submit, fillFields) + default observe=diff + same-URL reload detection', async (t) => {
  const w = await createBridgeWorld(t)
  const inp = w.page.makeEl('INPUT', { id: 'q', type: 'text', placeholder: 'Search' }, '', { left: 20, top: 20, width: 200, height: 30 })
  inp.value = 'old'
  const btn = w.page.makeEl('BUTTON', { id: 'add' }, 'Add item', { left: 20, top: 70, width: 100, height: 30 })
  const reloadBtn = w.page.makeEl('BUTTON', { id: 'reload' }, 'Same-URL Reload', { left: 20, top: 120, width: 140, height: 30 })
  btn.addEventListener('click', () => {
    const added = w.page.makeEl('BUTTON', { id: 'new-btn' }, 'Created!', { left: 20, top: 170, width: 100, height: 30 })
    w.page.doc.body.append(added)
  })
  reloadBtn.addEventListener('click', () => {
    w.page.bumpDocument('https://app.example.org/home', 'Home')
  })
  w.page.doc.body.append(inp, btn, reloadBtn)

  const snap = await w.run('browser_read', { what: 'snapshot' })
  const addRef = Number(/\[(\d+)\]\s+button "Add item"/.exec(snap.text)[1])
  const inpRef = Number(/\[(\d+)\]\s+textbox/.exec(snap.text)[1])
  const reloadRef = Number(/\[(\d+)\]\s+button "Same-URL Reload"/.exec(snap.text)[1])

  w.opLog.length = 0
  const clicked = await w.run('browser_click', { ref: addRef })
  assert.deepEqual(w.opLog.map((x) => x.op), ['act', 'snapshotScan'], 'clickRef with default observe=diff should use only act + snapshotScan')
  assert.match(clicked.text, /\[\+\].*button "Created!"/, 'default observe=diff should surface newly added element')

  // Unchanged click returns compact unchanged note
  const noopBtn = w.page.makeEl('BUTTON', { id: 'noop' }, 'Noop', { left: 20, top: 220, width: 80, height: 30 })
  w.page.doc.body.append(noopBtn)
  const snap2 = await w.run('browser_read', { what: 'snapshot' })
  const noopRef = Number(/\[(\d+)\]\s+button "Noop"/.exec(snap2.text)[1])
  const unchanged = await w.run('browser_click', { ref: noopRef })
  assert.match(unchanged.text, /unchanged/i)

  // type with clear + submit in single act
  let submitted = false
  inp.addEventListener('submit', () => { submitted = true })
  await w.run('browser_input', { action: 'type', ref: inpRef, text: 'fresh', clear: true, submit: true, observe: 'none' })
  assert.equal(inp.value, 'fresh')
  assert.equal(submitted, true)

  // Same-URL reload sets navigated=true in receipt
  const reloadRes = await w.request('act', { tabId: 1, kind: 'clickRef', ref: reloadRef, receipt: true })
  assert.equal(reloadRes.receipt.navigated, true, 'same-URL reload must report navigated=true via docToken')
})

test('5. nav lifecycle dom wait + explicit nav auto-observes while unexpected cross-origin redirect blocks', async (t) => {
  const w = await createBridgeWorld(t)
  w.hangLoadEvent = true // loadEvent never fires; dom wait must finish quickly
  w.titleMap['https://other.example.org/docs'] = 'Docs Page'

  const t0 = Date.now()
  const navOk = await w.run('browser_nav', { action: 'go', url: 'https://other.example.org/docs', wait: 'dom' })
  assert.ok(Date.now() - t0 < 500, 'wait=dom must not stall waiting for load event')
  assert.match(navOk.text, /https:\/\/other\.example\.org\/docs/)
  assert.match(navOk.text, /Docs Page/)

  // Now simulate unexpected cross-origin redirect to untrusted origin
  w.redirectMap['https://other.example.org/login'] = 'https://sso.third.example/secret-token?code=123'
  w.titleMap['https://sso.third.example/secret-token?code=123'] = 'Secret SSO Title'
  const navRedir = await w.run('browser_nav', { action: 'go', url: 'https://other.example.org/login', wait: 'dom' })
  assert.doesNotMatch(navRedir.text, /Secret SSO Title/)
  assert.doesNotMatch(navRedir.text, /secret-token/)
  assert.match(navRedir.text, /https:\/\/sso\.third\.example/)
})

test('6. waitCondition resolves via MutationObserver + dragGesture runs in 1 SW call with attachSeq safety', async (t) => {
  const w = await createBridgeWorld(t)
  setTimeout(() => {
    const done = w.page.makeEl('DIV', { id: 'ready-banner' }, 'All Ready!', { left: 10, top: 10, width: 100, height: 24 })
    w.page.doc.body.append(done)
  }, 25)
  const t0 = Date.now()
  const waited = await w.run('browser_wait', { text: 'All Ready!', timeoutMs: 2000 })
  assert.ok(Date.now() - t0 < 400, 'inPageWait MutationObserver should wake fast')
  assert.match(waited.text, /All Ready!/)

  // SW dragGesture single-hop
  const src = w.page.makeEl('DIV', { id: 'drag-src' }, 'Src', { left: 20, top: 20, width: 40, height: 40 })
  const dst = w.page.makeEl('DIV', { id: 'drag-dst' }, 'Dst', { left: 200, top: 200, width: 40, height: 40 })
  w.page.doc.body.append(src, dst)
  w.opLog.length = 0
  const dragged = await w.run('browser_drag', { fromSelector: '#drag-src', toSelector: '#drag-dst', steps: 4, observe: 'none' })
  assert.deepEqual(w.opLog.map((x) => x.op), ['dragGesture'])
  assert.match(dragged.text, /40, 40.*220, 220/)

  // Verify attachSeq mismatch prevents mouseReleased on a different debugger session
  let releasedAfterSwap = false
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
      S.attachSeq.set(1, (S.attachSeq.get(1) || 0) + 99) // simulate session swap mid-drag
    }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
      releasedAfterSwap = true
    }
  }
  await assert.rejects(w.request('dragGesture', { tabId: 1, from: { x: 40, y: 40 }, to: { x: 220, y: 220 }, steps: 2 }))
  assert.equal(releasedAfterSwap, false, 'mouseReleased must NEVER fire across a different attachSeq')
})

test('7. snapshotScan mode=page + 5000-node unchanged diff stays tiny (<500 bytes)', async (t) => {
  const w = await createBridgeWorld(t)
  const h1 = w.page.makeEl('H1', {}, 'Dashboard Overview', { left: 10, top: 10, width: 300, height: 40 })
  const p = w.page.makeEl('P', {}, 'Important quarterly summary text.', { left: 10, top: 60, width: 400, height: 24 })
  w.page.doc.body.append(h1, p)
  for (let i = 0; i < 5000; i++) {
    w.page.doc.body.append(w.page.makeEl('BUTTON', {}, `Item ${i}`, { left: 10, top: 100 + i * 20, width: 80, height: 18 }))
  }

  const pageSnap = await w.run('browser_read', { what: 'snapshot', mode: 'page', limit: 10 })
  assert.match(pageSnap.text, /Dashboard Overview/)
  assert.match(pageSnap.text, /Important quarterly summary text/)

  const first = await w.request('snapshotScan', { tabId: 1, scope: 'all', mode: 'interactive', limit: 50 })
  const second = await w.request('snapshotScan', {
    tabId: 1, scope: 'all', mode: 'interactive', diff: true, limit: 50,
    prevSnapshotId: first.snapshotId, prevRevision: first.revision,
  })
  const wireBytes = Buffer.byteLength(JSON.stringify(second), 'utf8')
  assert.equal(second.unchanged, true)
  assert.ok(wireBytes < 500, `5000-node unchanged diff payload must be <500 bytes, got ${wireBytes}`)
})

test('8. browser_batch end-to-end: multi-step + unrelated protected site + forbidden ops + same-URL reload & takeover stops', async (t) => {
  const w = await createBridgeWorld(t)
  // Configure an unrelated protected site to ensure batch wait/fill/select never false-triggers unverified!
  await addProtectedSite('bank.example.com')

  const input = w.page.makeEl('INPUT', { id: 'name', type: 'text' }, '', { left: 20, top: 20, width: 150, height: 28 })
  const sel = w.page.makeEl('SELECT', { id: 'plan' }, '', { left: 20, top: 60, width: 150, height: 28 })
  sel.options = [
    { value: 'free', textContent: 'Free', disabled: false },
    { value: 'pro', textContent: 'Pro', disabled: false },
  ]
  const btn = w.page.makeEl('BUTTON', { id: 'save' }, 'Save', { left: 20, top: 100, width: 80, height: 28 })
  btn.addEventListener('click', () => {
    setTimeout(() => {
      w.page.doc.body.append(w.page.makeEl('DIV', { id: 'saved-ok' }, 'Saved!', { left: 20, top: 140, width: 80, height: 24 }))
    }, 15)
  })
  w.page.doc.body.append(input, sel, btn)

  const snap = await w.run('browser_read', { what: 'snapshot' })
  const inputRef = Number(/\[(\d+)\]\s+textbox/.exec(snap.text)[1])
  const selectRef = Number(/\[(\d+)\]\s+combobox/.exec(snap.text)[1])
  const btnRef = Number(/\[(\d+)\]\s+button "Save"/.exec(snap.text)[1])

  w.opLog.length = 0
  const batchRes = await w.run('browser_batch', {
    steps: [
      { action: 'fill', ref: inputRef, value: 'Alice' },
      { action: 'select', ref: selectRef, value: 'pro' },
      { action: 'click', ref: btnRef },
      { action: 'wait', text: 'Saved!', timeoutMs: 2000 },
    ],
  })
  assert.equal(input.value, 'Alice')
  assert.equal(sel.value, 'pro')
  assert.match(batchRes.text, /Completed the first 4 steps/)
  assert.equal(w.opLog.filter((x) => x.op === 'snapshotScan').length, 1, 'batch must observe ONCE at the end')
  assert.equal(w.confirmWindowsOpened, 0)

  // Forbidden actions & javascript: nav rejected before running anything
  for (const badStep of [
    { action: 'eval', code: '1+1' },
    { action: 'handoff', reason: 'no' },
    { action: 'upload', files: ['/etc/passwd'] },
    { action: 'download', url: 'https://app.example.org/a' },
    { action: 'dialog', action: 'accept' },
    { action: 'nav', url: 'javascript:alert(1)' },
    { action: 'nav', url: 'data:text/html,hi' },
  ]) {
    const bad = await w.run('browser_batch', { steps: [badStep] })
    assert.match(bad.text, /Stopped at step 1/)
  }

  // Same-URL reload stops batch on stopOnNav=true
  let secondClicked = false
  const reloader = w.page.makeEl('BUTTON', { id: 'reloader' }, 'Reload Here', { left: 20, top: 190, width: 100, height: 28 })
  const afterBtn = w.page.makeEl('BUTTON', { id: 'after' }, 'After', { left: 20, top: 230, width: 80, height: 28 })
  reloader.addEventListener('click', () => w.page.bumpDocument('https://app.example.org/home', 'Home'))
  afterBtn.addEventListener('click', () => { secondClicked = true })
  w.page.doc.body.append(reloader, afterBtn)
  const snapR = await w.run('browser_read', { what: 'snapshot' })
  const relRef = Number(/\[(\d+)\]\s+button "Reload Here"/.exec(snapR.text)[1])
  const afterRef = Number(/\[(\d+)\]\s+button "After"/.exec(snapR.text)[1])
  const stopReload = await w.run('browser_batch', {
    steps: [{ action: 'click', ref: relRef }, { action: 'click', ref: afterRef }],
    stopOnNav: true,
  })
  assert.equal(secondClicked, false, 'same-URL reload must stop subsequent batch steps')
  assert.match(stopReload.text, /Stopped at step 1/)

  // USER_ACTIVE stops batch immediately
  S.userTakeover.set(1, { at: Date.now(), type: 'pointerdown' })
  const takeoverRes = await w.run('browser_batch', { steps: [{ action: 'click', selector: '#after' }] })
  assert.match(takeoverRes.text, /Stopped at step 1/)
  S.userTakeover.delete(1)

  // controlEpoch bump mid-batch aborts next step
  const step1 = w.page.makeEl('BUTTON', { id: 's1' }, 'S1', { left: 20, top: 270, width: 60, height: 28 })
  step1.addEventListener('click', () => { void releaseTab(1) })
  w.page.doc.body.append(step1)
  const epochRes = await w.run('browser_batch', {
    steps: [{ action: 'click', selector: '#s1' }, { action: 'click', selector: '#after' }],
  })
  assert.match(epochRes.text, /Stopped at step/)
})

test('9. observe=diff fail-closed on protected sites (ZERO confirm popups, ZERO leaked content) + legacy fallback', async (t) => {
  const w = await createBridgeWorld(t)
  await addProtectedSite('bank.example.com')

  // Clicking a button that redirects to a protected site must NEVER open a confirm window or leak DOM via autoObserve
  const payBtn = w.page.makeEl('BUTTON', { id: 'pay' }, 'Go to Bank', { left: 20, top: 20, width: 100, height: 28 })
  payBtn.addEventListener('click', () => {
    w.setTab('https://bank.example.com/account/balance', 'Secret Balance $99,999')
    w.page.doc.body.append(w.page.makeEl('BUTTON', { id: 'wire' }, 'Wire $99,999', { left: 20, top: 70, width: 120, height: 28 }))
  })
  w.page.doc.body.append(payBtn)

  const out = await w.run('browser_click', { selector: '#pay' })
  assert.equal(w.confirmWindowsOpened, 0, 'autoObserve must NEVER trigger a protected-site confirmation popup')
  assert.doesNotMatch(out.text, /Secret Balance/)
  assert.doesNotMatch(out.text, /Wire \$99,999/)
  assert.doesNotMatch(out.text, /\/account\/balance/)

  // Direct snapshotScan with autoObserve=true on protected tab fails closed silently
  const scan = await w.request('snapshotScan', { tabId: 1, autoObserve: true, expectedOrigin: 'https://bank.example.com' })
  assert.equal(scan.skipped, true)
  assert.equal(scan.reason, 'protected')
  assert.equal(w.confirmWindowsOpened, 0)

  // Legacy extension (no caps) falls back cleanly and skips autoObserve when protectedCount > 0
  w.setTab('https://app.example.org/legacy', 'Legacy')
  const legBtn = w.page.makeEl('BUTTON', { id: 'leg' }, 'Legacy Click', { left: 20, top: 20, width: 100, height: 28 })
  w.page.doc.body.append(legBtn)
  w.setLegacyMode(true)
  // Force fresh version probe by using a fresh isolated world check via direct ops check
  const legWorld = await createBridgeWorld(t, { url: 'https://app.example.org/legacy', title: 'Legacy' })
  await addProtectedSite('bank.example.com')
  legWorld.setLegacyMode(true)
  const lb = legWorld.page.makeEl('BUTTON', { id: 'leg' }, 'Legacy Click', { left: 20, top: 20, width: 100, height: 28 })
  legWorld.page.doc.body.append(lb)
  const legOut = await legWorld.run('browser_click', { selector: '#leg' })
  assert.match(legOut.text, /Legacy Click/)
  assert.ok(legWorld.opLog.some((x) => x.op === 'clickEl'), 'legacy extension without caps must fall back to clickEl')
  assert.ok(!legWorld.opLog.some((x) => x.op === 'act'), 'legacy extension must not call act')
  assert.ok(!legWorld.opLog.some((x) => x.op === 'snapshotScan'), 'legacy extension must not call snapshotScan')
  assert.equal(legWorld.confirmWindowsOpened, 0)
})

test('10. clickText substring match (exact:false), zero oneOf in tool schemas, compact browser_batch schema', async (t) => {
  const w = await createBridgeWorld(t)
  // Verify ZERO tool uses oneOf anywhere in its JSON schema & browser_batch schema stays compact (<2500 bytes)
  for (const [name, tool] of w.tools) {
    const json = JSON.stringify(tool.parameters)
    assert.equal(json.includes('"oneOf"'), false, `${name} schema must not use oneOf`)
  }
  const batchBytes = Buffer.byteLength(JSON.stringify(w.tools.get('browser_batch').parameters), 'utf8')
  assert.ok(batchBytes < 2500, `browser_batch schema should be compact (<2500B), got ${batchBytes}B`)

  // clickText modern act path supports substring match (exact: false)
  let clicked = false
  const orderBtn = w.page.makeEl('BUTTON', { id: 'order' }, 'Submit order now', { left: 30, top: 30, width: 150, height: 32 })
  orderBtn.addEventListener('click', () => { clicked = true })
  w.page.doc.body.append(orderBtn)
  const out = await w.run('browser_click', { text: 'Submit order', observe: 'none' })
  assert.equal(clicked, true, 'modern clickText must match substring with exact:false')
  assert.match(out.text, /Submit order now/)
})

test('11. secret redaction: form + / !()~ & fragment/path encoding, body links, nav page secrets, short numeric safe', async (t) => {
  const w = await createBridgeWorld(t, { url: 'https://127.0.0.1:3000/v1/items#a+b%20c!d?pw=my+pass%21word', title: 'Item 1 Pay my pass!word' })
  const qty = w.page.makeEl('INPUT', { id: 'qty', inputmode: 'numeric' }, '', { left: 20, top: 20, width: 80, height: 28 })
  qty.value = '1'
  const pw1 = w.page.makeEl('INPUT', { id: 'pw1', type: 'password' }, '', { left: 20, top: 55, width: 120, height: 28 })
  pw1.value = 'my pass!word'
  const pw2 = w.page.makeEl('INPUT', { id: 'pw2', type: 'password' }, '', { left: 20, top: 85, width: 120, height: 28 })
  pw2.value = 'a+b c!d'
  const leakLink = w.page.makeEl('A', { href: '/go#a+b%20c!d' }, 'my+pass%21word', { left: 20, top: 115, width: 160, height: 24 })
  const leakFrame = w.page.makeEl('IFRAME', { src: 'https://child.example/embed#a+b%20c!d' }, '', { left: 20, top: 180, width: 200, height: 80 })
  const btn = w.page.makeEl('BUTTON', { id: 'b1' }, 'Order 1 item', { left: 20, top: 145, width: 120, height: 28 })
  w.page.doc.body.append(qty, pw1, pw2, leakLink, leakFrame, btn)

  const snap = await w.run('browser_read', { what: 'snapshot' })
  assert.match(snap.text, /https:\/\/127\.0\.0\.1:3000\/v1\/items/, 'short numeric value "1" must not corrupt URL')
  assert.doesNotMatch(snap.text, /my\+pass%21word|pass!word|a\+b%20c!d/, 'encoded secrets in snapshot URL, title, href, and body text must all be redacted')
  assert.match(snap.text, /Item 1/, 'short numeric value "1" must not corrupt title')
  assert.match(snap.text, /Order 1 item/, 'short numeric value "1" must not corrupt other labels')

  // nav({ receipt: true }) collects page secrets automatically and redacts beforeUrl/beforeTitle/url/title
  const navOut = await w.request('nav', { tabId: 1, url: 'https://127.0.0.1:3000/v1/next', wait: 'dom', receipt: true })
  assert.doesNotMatch(navOut.receipt.beforeUrl, /my\+pass%21word|a\+b%20c!d/, 'nav beforeUrl must redact page password secrets')
  assert.doesNotMatch(navOut.receipt.beforeTitle, /pass!word/, 'nav beforeTitle must redact page password secrets')

  // Verify receiptOf: length thresholds (>=6 URL/title, >=4 live/dialog), form/fragment/path encodings, longest-first PIN+card
  const { receiptOf } = await import('../plugin/vendor/extension/sw/page-access.js')
  const rct = receiptOf(1,
    { url: 'http://localhost:5173/pay#a+b%20c!d?pw=my+pass%21word&c=4111222233334444', title: 'Pay 1 item 4111222233334444', live: [] },
    { url: 'http://localhost:5173/done#p@ss%20word?c=4111222233334444', title: 'Done 1', live: ['Card 4111222233334444 PIN 4111 pw my+pass%21word'] },
    null,
    ['1', '5173', '4111', '4111222233334444', 'my pass!word', 'a+b c!d', 'p@ss word'],
  )
  assert.match(rct.url, /^http:\/\/localhost:5173\/done/, 'short numeric "1" / "5173" must NEVER corrupt receipt URL or origin')
  assert.doesNotMatch(rct.beforeUrl, /my\+pass|pass%21word|a\+b%20c!d|4111222233334444/)
  assert.doesNotMatch(rct.url, /p@ss%20word|4111222233334444/)
  assert.doesNotMatch(rct.beforeTitle, /4111222233334444/)
  assert.equal(rct.title, 'Done 1')
  assert.doesNotMatch(rct.liveUpdate, /4111222233334444|4111|my\+pass|pass%21word/, 'liveUpdate must redact longest-first and encoded secrets')
})

test('12. releaseTab stops mouseReleased, legacy drag cleanup, nav receipt re-attach, and autoObserve re-attach', async (t) => {
  const w = await createBridgeWorld(t)
  let attachCount = 0
  const origAttach = w.chrome.debugger.attach
  w.chrome.debugger.attach = async (...a) => { attachCount++; return origAttach(...a) }

  // 1. releaseTab right after mousePressed must NOT send mouseReleased even if detach is slow
  let mouseReleasedSent = false
  w.chrome.debugger.detach = () => new Promise((res) => setTimeout(res, 80)) // slow detach > 24ms
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') void releaseTab(1)
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') mouseReleasedSent = true
  }
  await assert.rejects(w.request('click', { tabId: 1, x: 50, y: 50, noCursor: true }), /放开|中止/)
  assert.equal(mouseReleasedSent, false, 'mouseReleased must not fire after releaseTab')

  // 2. Legacy drag releaseOnlyForAttachSeq must skip when releasing
  S.releasing.add(1)
  const legacySkip = await w.request('cdp', {
    tabId: 1, method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x: 50, y: 50, button: 'left', buttons: 0 },
    releaseOnlyForAttachSeq: S.attachSeq.get(1) || 1,
  })
  assert.equal(legacySkip.skipped, true)
  S.releasing.delete(1)

  // 3. autoObserve snapshotScan after releaseTab must NOT re-attach debugger
  await new Promise((res) => setTimeout(res, 90))
  const attachesBefore = attachCount
  const skipped = await w.request('snapshotScan', { tabId: 1, autoObserve: true, expectedOrigin: 'https://app.example.org' })
  assert.equal(skipped.skipped, true)
  assert.equal(skipped.reason, 'detached')
  assert.equal(attachCount, attachesBefore, 'autoObserve must never re-attach a detached tab')

  // 4. nav receipt after releaseTab (both queued and post-load) must abort and NOT re-attach debugger
  w.chrome.debugger.detach = noop
  w.onCdp = (method) => {
    if (method === 'Page.navigate') {
      queueMicrotask(() => {
        w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.lifecycleEvent', { name: 'DOMContentLoaded', frameId: 'f1', loaderId: 'l1' })
      })
      return { frameId: 'f1', loaderId: 'l1' }
    }
  }
  await w.request('attach', { tabId: 1 })
  const attachesBeforeNav = attachCount
  const navP = w.request('nav', { tabId: 1, url: 'https://app.example.org/p2', wait: 'dom', receipt: true })
  await releaseTab(1)
  await assert.rejects(navP, /放开|松手|中止/)
  assert.equal(attachCount, attachesBeforeNav, 'queued nav must never re-attach after releaseTab')

  // 5. Post-load releaseTab right before nav receiptState must abort without re-attaching
  await w.request('attach', { tabId: 1 })
  const attachesPostLoad = attachCount
  w.onCdp = (method) => {
    if (method === 'Page.navigate') {
      setTimeout(() => {
        w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.lifecycleEvent', { name: 'load', frameId: 'f2', loaderId: 'l2' })
        void releaseTab(1)
      }, 10)
      return { frameId: 'f2', loaderId: 'l2' }
    }
  }
  await assert.rejects(w.request('nav', { tabId: 1, url: 'https://app.example.org/p3', wait: 'load', receipt: true }), /放开|松手|中止/)
  assert.equal(attachCount, attachesPostLoad, 'nav post-load receipt must never re-attach after releaseTab')
})

test('13. sticky header re-scroll, harmless iframe churn under protectedSites, secondary redirect loaderId rebind, failed open cleanup', async (t) => {
  const w = await createBridgeWorld(t)
  await addProtectedSite('bank.example.com')

  // 1. Sticky header covering button inside viewport triggers scrollIntoView and succeeds
  const header = w.page.makeEl('DIV', { id: 'sticky' }, 'Header', { left: 0, top: 0, width: 1280, height: 60 })
  const target = w.page.makeEl('BUTTON', { id: 'under' }, 'Click Me', { left: 40, top: 10, width: 100, height: 30 })
  let scrolledIntoCenter = false
  target.scrollIntoView = () => { scrolledIntoCenter = true; target.rect = { left: 40, top: 300, width: 100, height: 30, right: 140, bottom: 330 } }
  let targetClicked = false
  target.addEventListener('click', () => { targetClicked = true })
  // Append target BEFORE header so elementFromPoint hits header at (90, 25) until scrolled!
  w.page.doc.body.append(target, header)
  const snap = await w.run('browser_read', { what: 'snapshot' })
  const targetRef = Number(/\[(\d+)\]\s+button "Click Me"/.exec(snap.text)[1])
  await w.run('browser_click', { ref: targetRef, observe: 'none' })
  assert.equal(scrolledIntoCenter, true, 'occluded in-viewport element must scrollIntoView to center')
  assert.equal(targetClicked, true)

  // 2. Harmless iframe event firing during act/snapshotScan with protectedSites configured must NOT throw USER_DENIED_SENSITIVE
  let adChurns13 = 0
  w.onCdp = (method, params) => {
    if (method === 'Runtime.evaluate' && (!String(params?.expression || '').includes('const synced =') || adChurns13++ < 2)) {
      w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameAttached', { frameId: 'ad-frame', parentFrameId: 'main-frame' })
    }
  }
  const churnRes = await w.run('browser_click', { ref: targetRef })
  assert.match(churnRes.text, /Click Me/, 'harmless ad iframe churn must not false-trigger USER_DENIED_SENSITIVE')
  w.onCdp = null

  // 3. Secondary JS redirect changing loaderId rebinds watchLifecycle so wait=load completes cleanly
  w.onCdp = (method, params, tabId) => {
    if (method === 'Page.navigate') {
      queueMicrotask(() => {
        // First loader never finishes load; JS redirect starts loader-2 which DOES finish load!
        w.chrome.debugger.onEvent.emit({ tabId }, 'Page.frameNavigated', { frame: { id: 'main-frame', loaderId: 'loader-2', url: params.url } })
        setTimeout(() => {
          w.chrome.debugger.onEvent.emit({ tabId }, 'Page.lifecycleEvent', { name: 'load', frameId: 'main-frame', loaderId: 'loader-2' })
        }, 20)
      })
      return { frameId: 'main-frame', loaderId: 'loader-1' }
    }
  }
  const tRedir = Date.now()
  const navRes = await w.request('nav', { tabId: 1, url: 'https://app.example.org/step2', wait: 'load', timeoutMs: 2000 })
  assert.equal(navRes.loaded, true)
  assert.ok(Date.now() - tRedir < 500, 'rebound loader-2 load event should finish promptly without timeout')

  // 4. Failed open({ wait: 'dom' }) cleans up the blank tab
  const removed = []
  const origGet = w.chrome.tabs.get
  w.chrome.tabs.create = async () => ({ id: 77, url: 'about:blank', pendingUrl: 'about:blank', windowId: 1, active: false })
  w.chrome.tabs.get = async (id) => id === 77 ? { id: 77, url: 'about:blank', pendingUrl: 'https://nope.invalid/', windowId: 1, active: false } : origGet(id)
  w.chrome.tabs.remove = async (id) => { removed.push(id) }
  w.onCdp = (method) => { if (method === 'Page.navigate') return { errorText: 'net::ERR_NAME_NOT_RESOLVED' } }
  await assert.rejects(w.request('open', { url: 'https://nope.invalid/', wait: 'dom', active: true }), /ERR_NAME_NOT_RESOLVED/)
  assert.deepEqual(removed, [77], 'failed waited open must remove its blank tab')
})

test('14. Astra audit P1-1..P1-9 regressions (release safety, batch docToken, dynamic protected iframe, frameTexts JSON-only, recentSecrets, cross-origin wire, profile cache, clipped clickEl)', async (t) => {
  const w = await createBridgeWorld(t)

  // P1-1: Releasing during open(wait="load") after target committed MUST NOT remove the tab
  const removed = []
  let tab78Url = 'about:blank'
  const origCreate = w.chrome.tabs.create
  const origGet = w.chrome.tabs.get
  const origRemove = w.chrome.tabs.remove
  w.chrome.tabs.create = async () => ({ id: 78, url: 'about:blank', pendingUrl: 'about:blank', windowId: 1, active: false })
  w.chrome.tabs.get = async (id) => id === 78
    ? { id: 78, url: tab78Url, pendingUrl: '', title: 'Target', windowId: 1, active: false }
    : origGet(id)
  w.chrome.tabs.remove = async (id) => { removed.push(id) }
  w.onCdp = (method, _params, tabId) => {
    if (method === 'Page.navigate' && tabId === 78) {
      tab78Url = 'https://app.example.org/opened'
      setTimeout(() => void releaseTab(78), 10)
      return { frameId: 'f78', loaderId: 'l78' }
    }
  }
  await assert.rejects(w.request('open', { url: 'https://app.example.org/opened', wait: 'load', active: true }), /放开|松手|中止|断开/)
  assert.deepEqual(removed, [], 'P1-1: release during waited open must NOT remove committed tab')
  w.chrome.tabs.create = origCreate
  w.chrome.tabs.get = origGet
  w.chrome.tabs.remove = origRemove
  w.onCdp = null

  // P1-2: browser_dialog(observe="none") followed immediately by releaseTab must NOT re-attach debugger
  await w.request('attach', { tabId: 1 })
  S.dialogs.set(1, { type: 'confirm', message: 'Proceed?', at: Date.now() })
  let attachCount = 0
  const origAttach = w.chrome.debugger.attach
  w.chrome.debugger.attach = async (...a) => { attachCount++; return origAttach(...a) }
  w.onCdp = (method) => {
    if (method === 'Page.handleJavaScriptDialog') {
      void releaseTab(1)
      return {}
    }
  }
  const dlgRes = await w.run('browser_dialog', { action: 'accept', observe: 'none' })
  assert.match(dlgRes.text, /确定|accept|подтвержд/i)
  assert.equal(attachCount, 0, 'P1-2: dialog + releaseTab must NOT re-attach debugger')
  w.onCdp = null
  // Also verify info/eval with noReattach=true refuse to re-attach a detached tab
  await assert.rejects(w.request('info', { tabId: 1, noReattach: true }), /放开|松手|中止/)
  await assert.rejects(w.request('eval', { tabId: 1, expression: '1', noReattach: true }), /放开|松手|中止/)
  assert.equal(attachCount, 0, 'P1-2: noReattach info/eval must NOT re-attach')
  w.chrome.debugger.attach = origAttach

  // P1-3: Inter-step same-URL reload between step 1 receipt and step 2 stops batch BEFORE step 2 clicks
  const b1 = w.page.makeEl('BUTTON', { id: 'b1' }, 'Step One', { left: 10, top: 10, width: 100, height: 30 })
  const b2 = w.page.makeEl('BUTTON', { id: 'b2' }, 'Step Two', { left: 10, top: 60, width: 100, height: 30 })
  let b1Clicks = 0, b2Clicks = 0
  b1.addEventListener('click', () => { b1Clicks++ })
  b2.addEventListener('click', () => { b2Clicks++ })
  w.page.doc.body.append(b1, b2)
  // Trigger a deterministic same-URL document swap after step 1's receipt completes, right before step 2 reads before-state
  let postStep1DocReads = 0
  const origEvalHook = w.onCdp
  w.onCdp = (method, params) => {
    if (method === 'Runtime.evaluate' && b1Clicks === 1 && String(params?.expression || '').includes('docToken')) {
      postStep1DocReads++
      if (postStep1DocReads === 2) w.page.bumpDocument()
    }
    return origEvalHook?.(method, params)
  }
  const batchReload = await w.run('browser_batch', {
    steps: [
      { action: 'click', selector: '#b1' },
      { action: 'click', selector: '#b2' },
    ],
    stopOnNav: true,
    observe: 'none',
  })
  w.onCdp = null
  assert.equal(b1Clicks, 1, 'P1-3: step 1 should run once')
  assert.equal(b2Clicks, 0, 'P1-3: step 2 must NOT click after inter-step same-URL reload')
  assert.match(batchReload.text, /第 2 步|step 2|шаг 2/i)

  // P1-4: Dynamic protected iframe appearing right before raw click blocks input
  await addProtectedSite('bank.example.com')
  let dynFrameResults = [{ result: 'https://app.example.org/' }]
  const origExecP14 = w.chrome.scripting.executeScript
  w.chrome.scripting.executeScript = async (spec) => {
    if (spec.target?.allFrames && spec.func && String(spec.func).includes('location.href')) return dynFrameResults
    return origExecP14(spec)
  }
  let rawPressCount = 0
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved') {
      // Protected iframe loads dynamically right after move, before press!
      dynFrameResults = [{ result: 'https://app.example.org/' }, { result: 'https://bank.example.com/pay' }]
      w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'f99', parentId: 'main-frame', url: 'https://bank.example.com/pay' } })
    }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') rawPressCount++
  }
  await assert.rejects(w.run('browser_click', { x: 40, y: 20, observe: 'none' }), /protected site|受保护|защищ/i)
  assert.equal(rawPressCount, 0, 'P1-4: dynamic protected iframe must block raw mousePressed')
  w.onCdp = null
  w.chrome.scripting.executeScript = origExecP14
  resetConfirm()

  // P1-5: Cross-frame frameTexts uses JSON-only executeScript args & redacts parent secrets in iframe src
  const origExecScript = w.chrome.scripting.executeScript
  w.chrome.scripting.executeScript = async (spec) => {
    if (spec.args) {
      for (const a of spec.args) {
        if (typeof a === 'function') throw new TypeError('executeScript args must be JSON-serializable')
      }
    }
    if (spec.target?.documentIds?.includes('child-doc')) {
      return [{ documentId: 'child-doc', result: { href: 'https://child.example.net/pay#my%20pass!word', text: 'Child Safe Text' } }]
    }
    return origExecScript(spec)
  }
  const pwInput = w.page.makeEl('INPUT', { type: 'password', id: 'p5' }, '', { left: 10, top: 120, width: 140, height: 24 })
  pwInput.value = 'my pass!word'
  const crossIframe = w.page.makeEl('IFRAME', { src: 'https://child.example.net/pay#my%20pass!word' }, '', { left: 10, top: 160, width: 200, height: 80 })
  crossIframe.contentDocument = null
  crossIframe.contentWindow = {}
  w.page.doc.defaultView.frames = [crossIframe.contentWindow]
  w.page.doc.body.append(pwInput, crossIframe)
  const ftPlugin = await w.run('browser_read', { what: 'text' })
  assert.ok(!ftPlugin.text.includes('my pass!word') && !ftPlugin.text.includes('my%20pass!word'), 'P1-5: cross-origin iframe src secret must not leak in browser_read(text)')
  w.chrome.scripting.executeScript = origExecScript

  // P1-6: Post-submit echo redacted by recentSecrets + >256-char encoded secret redacted
  const longSecret = 'SecretChunk_' + 'A B!'.repeat(70) // >280 chars
  pwInput.value = 'EchoPass!99'
  const submitBtn = w.page.makeEl('BUTTON', { id: 'sub6' }, 'Submit', { left: 10, top: 260, width: 100, height: 30 })
  submitBtn.addEventListener('click', () => {
    // Remove password input AND echo secret in new button text!
    pwInput.value = ''
    w.page.doc.body.children = w.page.doc.body.children.filter((c) => c !== pwInput)
    pwInput.parentElement = null
    const echoBtn = w.page.makeEl('BUTTON', { id: 'echo6' }, 'Saved EchoPass!99', { left: 10, top: 300, width: 160, height: 30 })
    w.page.doc.body.append(echoBtn)
  })
  w.page.doc.body.append(submitBtn)
  const subRes = await w.run('browser_click', { selector: '#sub6', observe: 'viewport' })
  assert.ok(!subRes.text.includes('EchoPass!99'), 'P1-6: autoObserve snapshot must redact post-submit echo via recentSecrets')
  const { makeSecretRedactor } = await import('../plugin/vendor/extension/sw/page-access.js')
  const redactLong = makeSecretRedactor([longSecret], 6)
  const encodedLong = encodeURIComponent(longSecret)
  assert.ok(!redactLong(`https://app.example.org/?q=${encodedLong}`).includes('SecretChunk_'), 'P1-6: >256-char encoded secret must be redacted')

  // P1-7: Unexpected cross-origin redirect skips receiptState & returns origin-only over wire
  let evalOnOtherOrigin = false
  w.onCdp = (method, _params, tabId) => {
    if (method === 'Page.navigate') {
      w.setTab('https://other.example.net/private?tok=xyz', 'Secret Private Inbox')
      queueMicrotask(() => {
        w.chrome.debugger.onEvent.emit({ tabId }, 'Page.frameNavigated', { frame: { id: 'main-frame', loaderId: 'l-cross', url: 'https://other.example.net/private?tok=xyz' } })
        w.chrome.debugger.onEvent.emit({ tabId }, 'Page.lifecycleEvent', { name: 'load', frameId: 'main-frame', loaderId: 'l-cross' })
      })
      return { frameId: 'main-frame', loaderId: 'l-cross' }
    }
    if (method === 'Runtime.evaluate' && w.page.loc.href.startsWith('https://other.example.net')) {
      evalOnOtherOrigin = true
    }
  }
  const navCross = await w.request('nav', { tabId: 1, url: 'https://app.example.org/bounce', wait: 'load', receipt: true })
  w.onCdp = null
  assert.equal(evalOnOtherOrigin, false, 'P1-7: SW must skip receiptState eval on unexpected cross-origin redirect')
  assert.equal(navCross.url, 'https://other.example.net')
  assert.equal(navCross.title, '')
  assert.equal(navCross.receipt.url, 'https://other.example.net')
  assert.equal(navCross.receipt.title, '')
  assert.equal(navCross.receipt.originChanged, true)
  w.setTab('https://app.example.org/', 'Home')

  // P1-8: Explicit profile selection must NOT reuse implicit fallback cache
  const { resolveEndpoint, setSessionHostGetter } = await import('../plugin/core/transport.js')
  const prevHostsDir = process.env.DSH_BRIDGE_DIR
  const tmpHostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p18-'))
  if (process.platform !== 'win32') fs.chmodSync(tmpHostDir, 0o700)
  fs.mkdirSync(path.join(tmpHostDir, 'hosts'), { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') fs.chmodSync(path.join(tmpHostDir, 'hosts'), 0o700)
  const fakeSock = process.platform === 'win32'
    ? `\\\\.\\pipe\\dsh-p18-${process.pid}-${Date.now()}`
    : path.join(tmpHostDir, 'default.sock')
  const fakeSrv = net.createServer()
  await new Promise((res, rej) => fakeSrv.listen(fakeSock, res).once('error', rej))
  fs.writeFileSync(path.join(tmpHostDir, 'hosts', 'default.json'), JSON.stringify({
    id: 'default', pid: process.pid, socket: fakeSock, token: 'tok', extConnected: true, lastSeenAt: Date.now(), startedAt: Date.now(),
  }), { mode: 0o600 })
  process.env.DSH_BRIDGE_DIR = tmpHostDir
  const origSockEnv = process.env.DSH_BRIDGE_SOCK
  const origTokEnv = process.env.DSH_BRIDGE_TOKEN
  delete process.env.DSH_BRIDGE_SOCK
  delete process.env.DSH_BRIDGE_TOKEN
  setSessionHostGetter(() => 'work')
  try {
    const implicit = resolveEndpoint()
    assert.equal(implicit.id, 'default', 'implicit route falls back to default')
    assert.throws(() => resolveEndpoint('work'), /work/, 'P1-8: explicit profile "work" must NOT hit implicit default cache')
  } finally {
    setSessionHostGetter(null)
    if (origSockEnv !== undefined) process.env.DSH_BRIDGE_SOCK = origSockEnv
    if (origTokEnv !== undefined) process.env.DSH_BRIDGE_TOKEN = origTokEnv
    if (prevHostsDir !== undefined) process.env.DSH_BRIDGE_DIR = prevHostsDir
    else delete process.env.DSH_BRIDGE_DIR
    await new Promise((res) => fakeSrv.close(res))
    fs.rmSync(tmpHostDir, { recursive: true, force: true })
  }

  // P1-9: Button inside viewport rect but clipped by inner scroll container (elementFromPoint -> body) MUST scroll & click
  const clippedBtn = w.page.makeEl('BUTTON', { id: 'clip-btn' }, 'Clipped Go', { left: 40, top: 400, width: 100, height: 30 })
  let clipScrolled = false, clipClicked = false
  clippedBtn.scrollIntoView = () => { clipScrolled = true }
  clippedBtn.addEventListener('click', () => { clipClicked = true })
  w.page.doc.body.append(clippedBtn)
  const origEfp = w.page.doc.elementFromPoint.bind(w.page.doc)
  w.page.doc.elementFromPoint = (x, y) => (!clipScrolled && x >= 40 && x <= 140 && y >= 400 && y <= 430) ? w.page.doc.body : origEfp(x, y)
  await w.run('browser_click', { selector: '#clip-btn', observe: 'none' })
  assert.equal(clipScrolled, true, 'P1-9: button clipped by inner scroll container (hit=body) must trigger scrollIntoView')
  assert.equal(clipClicked, true, 'P1-9: button must receive click after scrolling out of clip')
  // And if STILL clipped by body even after scrollIntoView -> must abort instead of false success!
  const stuckBtn = w.page.makeEl('BUTTON', { id: 'stuck-btn' }, 'Stuck', { left: 40, top: 460, width: 100, height: 30 })
  stuckBtn.scrollIntoView = () => {}
  w.page.doc.body.append(stuckBtn)
  w.page.doc.elementFromPoint = (x, y) => (x >= 40 && x <= 140 && y >= 460 && y <= 490) ? w.page.doc.body : origEfp(x, y)
  await assert.rejects(w.run('browser_click', { selector: '#stuck-btn', observe: 'none' }), /遮挡|裁切|中止/)
  w.page.doc.elementFromPoint = origEfp
})

test('15. Astra audit P2-1..P2-5 regressions (idle lifecycle & historyNav wait, drag release error, batch pre-validation, nested scroll, page-mode interactive span)', async (t) => {
  const w = await createBridgeWorld(t)

  // P2-1a: nav(wait="idle") must NOT resolve on DOMContentLoaded-only or stale loader's load
  S.mainDocuments.set(1, { id: 'main-frame', loaderId: 'old-loader' })
  w.onCdp = (method, _params, tabId) => {
    if (method === 'Page.navigate') {
      setTimeout(() => {
        // Stale loader's load + new loader's DOMContentLoaded only -> must NOT finish idle!
        w.chrome.debugger.onEvent.emit({ tabId }, 'Page.lifecycleEvent', { name: 'load', frameId: 'main-frame', loaderId: 'old-loader' })
        w.chrome.debugger.onEvent.emit({ tabId }, 'Page.lifecycleEvent', { name: 'DOMContentLoaded', frameId: 'main-frame', loaderId: 'new-loader' })
      }, 15)
      return { frameId: 'main-frame', loaderId: 'new-loader' }
    }
  }
  const idleTimeout = await w.request('nav', { tabId: 1, url: 'https://app.example.org/slow', wait: 'idle', timeoutMs: 140 })
  assert.equal(idleTimeout.loaded, false, 'P2-1: wait=idle must NOT resolve on DOMContentLoaded-only or stale loader load')
  // Now emit new-loader load + networkIdle -> resolves quickly!
  w.onCdp = (method, _params, tabId) => {
    if (method === 'Page.navigate') {
      setTimeout(() => {
        w.chrome.debugger.onEvent.emit({ tabId }, 'Page.lifecycleEvent', { name: 'load', frameId: 'main-frame', loaderId: 'new-loader-2' })
        w.chrome.debugger.onEvent.emit({ tabId }, 'Page.lifecycleEvent', { name: 'networkIdle', frameId: 'main-frame', loaderId: 'new-loader-2' })
      }, 15)
      return { frameId: 'main-frame', loaderId: 'new-loader-2' }
    }
  }
  const idleOk = await w.request('nav', { tabId: 1, url: 'https://app.example.org/fast', wait: 'idle', timeoutMs: 1000 })
  assert.equal(idleOk.loaded, true, 'P2-1: wait=idle resolves after matching loader load + networkIdle')
  w.onCdp = null

  // P2-1b: browser_nav(action="reload", wait="none") returns immediately without polling readyState
  let reloadCalled = false
  w.onCdp = (method) => { if (method === 'Page.reload') { reloadCalled = true; return {} } }
  const reloadNone = await w.run('browser_nav', { action: 'reload', wait: 'none', observe: 'none' })
  w.onCdp = null
  assert.equal(reloadCalled, true)
  assert.ok(!/超时|timeout/i.test(reloadNone.text), 'P2-1: historyNav wait=none must return immediately')

  // P2-2: dragGesture surfaces mouseReleased failure when primary steps succeeded
  const d1 = w.page.makeEl('DIV', { id: 'd1' }, 'From', { left: 20, top: 20, width: 60, height: 30 })
  const d2 = w.page.makeEl('DIV', { id: 'd2' }, 'To', { left: 200, top: 20, width: 60, height: 30 })
  w.page.doc.body.append(d1, d2)
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
      return Promise.reject(new Error('synthetic mouseReleased failure'))
    }
  }
  await assert.rejects(w.request('dragGesture', {
    tabId: 1, from: { x: 40, y: 35 }, to: { x: 220, y: 35 }, steps: 2, noCursor: true,
  }), /synthetic mouseReleased failure/, 'P2-2: dragGesture must not swallow sole mouseReleased failure')
  w.onCdp = null

  // P2-3: browser_batch pre-validation rejects invalid step 2 BEFORE step 1 executes
  const preBtn = w.page.makeEl('BUTTON', { id: 'pre-btn' }, 'Do Not Run', { left: 20, top: 80, width: 100, height: 30 })
  let preClicks = 0
  preBtn.addEventListener('click', () => { preClicks++ })
  w.page.doc.body.append(preBtn)
  const badBatch1 = await w.run('browser_batch', {
    steps: [{ action: 'click', selector: '#pre-btn' }, { action: 'click' }],
    observe: 'none',
  })
  assert.equal(preClicks, 0, 'P2-3: step 1 must NOT run when step 2 misses required click target')
  assert.match(badBatch1.text, /第 2 步|step 2|шаг 2/i)
  const badBatch2 = await w.run('browser_batch', {
    steps: [{ action: 'click', selector: '#pre-btn' }, { action: 'wait', selector: '#a', text: 'b' }],
    observe: 'none',
  })
  assert.equal(preClicks, 0, 'P2-3: step 1 must NOT run when step 2 has mutually exclusive wait args')
  assert.match(badBatch2.text, /第 2 步|step 2|шаг 2/i)
  const badBatch3 = await w.run('browser_batch', {
    steps: [{ action: 'click', selector: '#pre-btn' }, { action: 'fill', fields: [{ ref: 1, action: 'check' }] }],
    observe: 'none',
  })
  assert.equal(preClicks, 0, 'P2-3: step 1 must NOT run when step 2 has invalid nested fill field')
  assert.match(badBatch3.text, /第 2 步|step 2|шаг 2/i)

  // P2-4: Nested scroll container moving on mouseWheel skips window.scrollBy fallback
  const innerBox = w.page.makeEl('DIV', { id: 'inner-scroll' }, 'Scrollable', { left: 100, top: 100, width: 300, height: 200 })
  innerBox.scrollHeight = 1200
  innerBox.clientHeight = 200
  innerBox.scrollTop = 0
  innerBox.scrollLeft = 0
  w.page.doc.body.append(innerBox)
  w.page.setScrollY(0)
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseWheel') {
      innerBox.scrollTop = 100
      return {}
    }
  }
  const nestedRes = await w.request('scroll', { tabId: 1, x: 200, y: 200, deltaY: 100, noCursor: true })
  w.onCdp = null
  assert.equal(nestedRes.via, 'wheel', 'P2-4: inner scroll container movement must not trigger window.scrollBy fallback')
  assert.equal(w.page.getScrollY(), 0, 'P2-4: window must remain at 0 when inner container scrolled')

  // P2-5: mode="page" preserves ref for clickable/focusable <span> inside <p>
  const para = w.page.makeEl('P', {}, '', { left: 20, top: 340, width: 400, height: 30 })
  const clickSpan = w.page.makeEl('SPAN', { tabindex: '0', onclick: 'void 0' }, 'Tap Inline', { left: 20, top: 340, width: 90, height: 20 })
  para.append(clickSpan)
  w.page.doc.body.append(para)
  const pageSnap = await w.request('snapshotScan', { tabId: 1, mode: 'page', scope: 'all' })
  assert.ok(pageSnap.count >= 1, 'P2-5: mode=page must count interactive span inside paragraph')
  assert.ok(pageSnap.rows.some((r) => /\[(\d+)\].*Tap Inline/.test(r.line || r)), 'P2-5: mode=page must preserve [ref] for clickable span inside <p>')
})

test('16. Astra round-2 + Sol audit regressions (open race, v2.0.3 dialog/expect no-reattach, batch click->wait->click, staleRefHint doc binding, mouseMoved/release frames, tel/label frameTexts, long secret pre-truncation, secondary cross-origin redirect, clickText ancestor clip, idle networkAlmostIdle, batch strict pre-check, iframe scroll, shadow page-mode, frameSnapshot mode)', async (t) => {
  const w = await createBridgeWorld(t)

  // 1. P1-1: releaseTab arriving while open() is awaiting chrome.tabs.get + empty URL never removed
  const removed = []
  const origCreate = w.chrome.tabs.create, origGet = w.chrome.tabs.get, origRemove = w.chrome.tabs.remove
  w.chrome.tabs.create = async () => ({ id: 79, url: 'about:blank', pendingUrl: 'about:blank', windowId: 1, active: false })
  w.chrome.tabs.get = async (id) => {
    if (id === 79) {
      await releaseTab(79)
      return { id: 79, url: 'about:blank', pendingUrl: '', windowId: 1, active: false }
    }
    return origGet(id)
  }
  w.chrome.tabs.remove = async (id) => { removed.push(id) }
  w.onCdp = (method, _p, tabId) => { if (method === 'Page.navigate' && tabId === 79) return { errorText: 'net::ERR_FAILED' } }
  await assert.rejects(w.request('open', { url: 'https://app.example.org/x', wait: 'dom', active: true }))
  assert.deepEqual(removed, [], 'P1-1: release during tabs.get must prevent tabs.remove')
  // Empty URL must not be treated as deletable blank
  w.chrome.tabs.get = async (id) => id === 79 ? { id: 79, url: '', pendingUrl: '', windowId: 1, active: false } : origGet(id)
  await assert.rejects(w.request('open', { url: 'https://app.example.org/x', wait: 'dom', active: true }))
  assert.deepEqual(removed, [], 'P1-1: empty tab.url must NOT trigger tabs.remove')
  w.chrome.tabs.create = origCreate; w.chrome.tabs.get = origGet; w.chrome.tabs.remove = origRemove; w.onCdp = null

  // 2. Sol P1-4: dialog queued behind preHook aborts cleanly after releaseTab without attaching
  await w.request('attach', { tabId: 1 })
  let dlgAttach = 0, dlgCmd = 0
  const origAttach = w.chrome.debugger.attach
  w.chrome.debugger.attach = async (...a) => { dlgAttach++; return origAttach(...a) }
  w.onCdp = (method) => { if (method === 'Page.handleJavaScriptDialog') dlgCmd++ }
  const { addPreHook } = await import('../plugin/vendor/extension/sw/dispatch.js')
  const unsubHook = addPreHook(async ({ op }) => {
    if (op === 'dialog') await releaseTab(1)
  })
  await assert.rejects(w.request('dialog', { tabId: 1, action: 'accept', receipt: true }), /放开|松手|中止/)
  unsubHook()
  assert.equal(dlgAttach, 0, 'Sol P1-4: released dialog must not re-attach')
  assert.equal(dlgCmd, 0, 'Sol P1-4: released dialog must not send Page.handleJavaScriptDialog')
  w.chrome.debugger.attach = origAttach; w.onCdp = null

  // 3. Astra P1-3 + Sol P1-1: click -> wait -> click stops at step 2 when same-URL reload happens before wait
  const s1 = w.page.makeEl('BUTTON', { id: 's1' }, 'First', { left: 10, top: 10, width: 90, height: 30 })
  const s3 = w.page.makeEl('BUTTON', { id: 's3' }, 'Third', { left: 10, top: 50, width: 90, height: 30 })
  let s1Clicks = 0, s3Clicks = 0
  s1.addEventListener('click', () => { s1Clicks++ })
  s3.addEventListener('click', () => { s3Clicks++ })
  w.page.doc.body.append(s1, s3)
  let waitDocReads = 0
  w.onCdp = (method, params) => {
    if (method === 'Runtime.evaluate' && s1Clicks === 1 && String(params?.expression || '').includes('docToken')) {
      waitDocReads++
      if (waitDocReads === 2) w.page.bumpDocument()
    }
  }
  const waitBatch = await w.run('browser_batch', {
    steps: [
      { action: 'click', selector: '#s1' },
      { action: 'wait', selector: '#s3' },
      { action: 'click', selector: '#s3' },
    ],
    stopOnNav: true, observe: 'none',
  })
  w.onCdp = null
  assert.equal(s1Clicks, 1)
  assert.equal(s3Clicks, 0, 'Sol P1-1: click->wait->click must stop before step 3 after inter-step reload')
  assert.match(waitBatch.text, /第 2 步|step 2|шаг 2/i)

  // 5. Sol P1-2: staleRefHint must NOT rebind tabDocs to new document
  const snapBefore = await w.run('browser_read', { what: 'snapshot' })
  const oldRef = Number(/\[(\d+)\]\s+button "First"/.exec(snapBefore.text)[1])
  w.page.bumpDocument()
  let newBtnClicked = false
  s1.remove(); s3.remove()
  w.page.doc.body.children = []
  const newBtn = w.page.makeEl('BUTTON', { id: 'other-btn' }, 'Different Action', { left: 10, top: 10, width: 120, height: 30 })
  newBtn.addEventListener('click', () => { newBtnClicked = true })
  w.page.doc.body.append(newBtn)
  await assert.rejects(w.run('browser_click', { ref: oldRef, observe: 'none' }), /no longer valid|失效|stale|устарел|REF_GONE/i)
  await assert.rejects(w.run('browser_click', { ref: oldRef, observe: 'none' }), /no longer valid|失效|stale|устарел|REF_GONE/i, 'Sol P1-2: second click on stale ref must STILL fail after staleRefHint')
  assert.equal(newBtnClicked, false, 'Sol P1-2: staleRefHint must not cause old ref to click new page button')

  // 6. Astra P1-4: dynamic protected iframe arriving before mouseMoved blocks mouseMoved & mousePressed
  await addProtectedSite('bank.example.com')
  let frameResP14 = [{ result: 'https://app.example.org/' }]
  const origExec16 = w.chrome.scripting.executeScript
  w.chrome.scripting.executeScript = async (spec) => {
    if (spec.target?.allFrames && spec.func && String(spec.func).includes('location.href')) return frameResP14
    return origExec16(spec)
  }
  let movedAfterIframe = 0, pressedAfterIframe = 0, iframeInjected = false
  w.onCdp = (method, params) => {
    if (!iframeInjected && method === 'Runtime.evaluate' && String(params?.expression || '').includes('__dshCursor')) {
      iframeInjected = true
      frameResP14 = [{ result: 'https://app.example.org/' }, { result: 'https://bank.example.com/vault' }]
      w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'f-bank', parentId: 'main-frame', url: 'https://bank.example.com/vault' } })
    }
    if (iframeInjected && method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved') movedAfterIframe++
    if (iframeInjected && method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') pressedAfterIframe++
  }
  await assert.rejects(w.run('browser_click', { x: 30, y: 20, observe: 'none' }), /protected site|受保护|защищ/i)
  assert.equal(movedAfterIframe, 0, 'P1-4: dynamic protected iframe must block CDP mouseMoved too')
  assert.equal(pressedAfterIframe, 0, 'P1-4: dynamic protected iframe must block CDP mousePressed')
  w.onCdp = null; w.chrome.scripting.executeScript = origExec16; resetConfirm()

  // 7. Astra P1-6: >100-char secret removed on submit and echoed in button (80-char cut) + live region (120-char cut)
  const longEcho = 'LONG_SECRET_PREFIX_' + 'X9!'.repeat(35) // 124 chars
  const pw6 = w.page.makeEl('INPUT', { type: 'password', id: 'pw16' }, '', { left: 10, top: 80, width: 120, height: 24 })
  pw6.value = longEcho
  const sub16 = w.page.makeEl('BUTTON', { id: 'sub16' }, 'Save Secret', { left: 10, top: 120, width: 100, height: 30 })
  sub16.addEventListener('click', () => {
    pw6.value = ''
    w.page.doc.body.children = w.page.doc.body.children.filter((c) => c !== pw6)
    const echoedBtn = w.page.makeEl('BUTTON', { id: 'eb16' }, 'Echo: ' + longEcho, { left: 10, top: 160, width: 180, height: 30 })
    const liveEl = w.page.makeEl('DIV', { role: 'alert', id: 'al16' }, 'Notice: ' + longEcho, { left: 10, top: 200, width: 300, height: 30 })
    w.page.doc.body.append(echoedBtn, liveEl)
  })
  w.page.doc.body.append(pw6, sub16)
  const echoRes = await w.run('browser_click', { selector: '#sub16', observe: 'viewport' })
  assert.ok(!echoRes.text.includes('LONG_SECRET_PREFIX_'), 'P1-6: long secret echoed in button (80-char cut) & live region (120-char cut) must be redacted BEFORE truncation')

  // 8. Astra P1-7 + Sol P1-3: secondary redirect between initial pageAccess and receiptState + non-receipt nav
  let navReads = 0
  w.onCdp = (method, _p, tabId) => {
    if (method === 'Page.navigate') {
      navReads = 0
      w.setTab('https://app.example.org/mid', 'Mid')
      queueMicrotask(() => {
        w.chrome.debugger.onEvent.emit({ tabId }, 'Page.frameNavigated', { frame: { id: 'main-frame', loaderId: 'l-sec', url: 'https://app.example.org/mid' } })
        w.chrome.debugger.onEvent.emit({ tabId }, 'Page.lifecycleEvent', { name: 'load', frameId: 'main-frame', loaderId: 'l-sec' })
      })
      return { frameId: 'main-frame', loaderId: 'l-sec' }
    }
    if (method === 'Runtime.evaluate' && navReads++ === 0) {
      // Mid-receipt secondary cross-origin redirect!
      w.setTab('https://evil.example.net/secret?tok=9', 'Private Secret')
    }
  }
  const secCross = await w.request('nav', { tabId: 1, url: 'https://app.example.org/mid', wait: 'load', receipt: true })
  assert.equal(secCross.url, 'https://evil.example.net', 'Sol P1-3: secondary redirect must return origin-only url')
  assert.equal(secCross.title, '', 'Sol P1-3: secondary redirect must hide title')
  assert.equal(secCross.receipt.originChanged, true, 'Sol P1-3: secondary redirect must set originChanged=true')
  // Non-receipt nav (cb nav) unexpected cross-origin redirect
  w.onCdp = (method, _p, tabId) => {
    if (method === 'Page.navigate') {
      w.setTab('https://other.example.net/private?x=1', 'Other Secret')
      queueMicrotask(() => {
        w.chrome.debugger.onEvent.emit({ tabId }, 'Page.lifecycleEvent', { name: 'load', frameId: 'main-frame', loaderId: 'l-cb' })
      })
      return { frameId: 'main-frame', loaderId: 'l-cb' }
    }
  }
  const cbNavCross = await w.request('nav', { tabId: 1, url: 'https://app.example.org/go', wait: 'load', receipt: false })
  assert.equal(cbNavCross.url, 'https://other.example.net', 'P1-7: non-receipt nav must strip cross-origin path')
  assert.equal(cbNavCross.title, '', 'P1-7: non-receipt nav must strip cross-origin title')
  w.onCdp = null; w.setTab('https://app.example.org/', 'Home')

  // 9. Astra P1-9: clickText on button clipped by ancestor <div> aborts with 0 clicks
  const clipWrap = w.page.makeEl('DIV', { id: 'clip-wrap' }, '', { left: 10, top: 240, width: 200, height: 40 })
  const innerBtn = w.page.makeEl('BUTTON', { id: 'clip-txt-btn' }, 'Clipped Label', { left: 10, top: 245, width: 120, height: 30 })
  let wrapClicks = 0, innerBtnClicks = 0
  clipWrap.addEventListener('click', () => { wrapClicks++ })
  innerBtn.addEventListener('click', () => { innerBtnClicks++ })
  innerBtn.scrollIntoView = () => {}
  clipWrap.append(innerBtn)
  w.page.doc.body.append(clipWrap)
  const origEfp16 = w.page.doc.elementFromPoint.bind(w.page.doc)
  w.page.doc.elementFromPoint = (x, y) => (x >= 10 && x <= 130 && y >= 245 && y <= 275) ? clipWrap : origEfp16(x, y)
  await assert.rejects(w.run('browser_click', { text: 'Clipped Label', observe: 'none' }), /变化|遮挡|中止/)
  assert.equal(wrapClicks, 0, 'P1-9: ancestor clip container must receive 0 clicks')
  assert.equal(innerBtnClicks, 0, 'P1-9: clipped button must receive 0 clicks')
  w.page.doc.elementFromPoint = origEfp16

  // 10. Astra P2-1: wait=idle ignores pre-load networkIdle and post-load networkAlmostIdle while network busy
  S.netPending.set('1/req-busy', { tabId: 1, type: 'XHR', at: Date.now() })
  w.onCdp = (method, _p, tabId) => {
    if (method === 'Page.navigate') {
      setTimeout(() => {
        w.chrome.debugger.onEvent.emit({ tabId }, 'Page.lifecycleEvent', { name: 'networkIdle', frameId: 'main-frame', loaderId: 'l-idle-busy' })
        w.chrome.debugger.onEvent.emit({ tabId }, 'Page.lifecycleEvent', { name: 'load', frameId: 'main-frame', loaderId: 'l-idle-busy' })
        w.chrome.debugger.onEvent.emit({ tabId }, 'Page.lifecycleEvent', { name: 'networkAlmostIdle', frameId: 'main-frame', loaderId: 'l-idle-busy' })
      }, 10)
      return { frameId: 'main-frame', loaderId: 'l-idle-busy' }
    }
  }
  const busyIdle = await w.request('nav', { tabId: 1, url: 'https://app.example.org/busy', wait: 'idle', timeoutMs: 120 })
  assert.equal(busyIdle.loaded, false, 'P2-1: wait=idle must NOT resolve on pre-load networkIdle or networkAlmostIdle while busy')
  S.netPending.delete('1/req-busy')
  w.onCdp = null

  // 11. Astra P2-3 + Sol P2-1: batch rejects conflicting targets, invalid fill.checked type, unsupported key ctrl+F13, invalid nav URL before step 1
  const guardBtn = w.page.makeEl('BUTTON', { id: 'guard16' }, 'Guard', { left: 10, top: 300, width: 80, height: 30 })
  let guardClicks = 0
  guardBtn.addEventListener('click', () => { guardClicks++ })
  w.page.doc.body.append(guardBtn)
  for (const badStep of [
    { action: 'click', ref: 1, selector: '#guard16' },
    { action: 'fill', fields: [{ ref: 1, action: 'fill', value: 'ok', checked: true }] },
    { action: 'key', key: 'ctrl+F13' },
    { action: 'nav', url: 'not-a-valid-url' },
  ]) {
    const res = await w.run('browser_batch', { steps: [{ action: 'click', selector: '#guard16' }, badStep], observe: 'none' })
    assert.match(res.text, /第 2 步|step 2|шаг 2/i)
  }
  assert.equal(guardClicks, 0, 'P2-3/Sol P2-1: step 1 must NOT execute on any invalid step 2')

  // 12. Astra P2-4: wheel over cross-origin unobservable iframe skips outer window.scrollBy
  const xFrame = w.page.makeEl('IFRAME', { src: 'https://child.example.net/' }, '', { left: 150, top: 150, width: 200, height: 200 })
  xFrame.contentDocument = null
  xFrame.contentWindow = null
  w.page.doc.body.append(xFrame)
  w.page.setScrollY(0)
  const iframeScroll = await w.request('scroll', { tabId: 1, x: 200, y: 200, deltaY: 120, noCursor: true })
  assert.equal(iframeScroll.via, 'wheel', 'P2-4: unobservable cross-origin iframe must skip outer JS scrollBy')
  assert.equal(w.page.getScrollY(), 0, 'P2-4: outer window must stay at 0 over cross-origin iframe')

  // 13. Astra P2-5: mode=page preserves ref for interactive span inside open shadowRoot inside <p>
  const pShadow = w.page.makeEl('P', {}, '', { left: 10, top: 380, width: 300, height: 30 })
  const widget = w.page.makeEl('DIV', { id: 'my-widget' }, '', { left: 10, top: 380, width: 120, height: 24 })
  const shadowSpan = w.page.makeEl('SPAN', { tabindex: '0', onclick: 'void 0' }, 'Open choices', { left: 10, top: 380, width: 100, height: 20 })
  widget.shadowRoot = {
    children: [shadowSpan],
    querySelectorAll: () => [shadowSpan],
  }
  pShadow.append(widget)
  w.page.doc.body.append(pShadow)
  const shadowPageSnap = await w.request('snapshotScan', { tabId: 1, mode: 'page', scope: 'all' })
  assert.ok(shadowPageSnap.rows.some((r) => /\[(\d+)\].*Open choices/.test(r.line || r)), 'P2-5: mode=page must preserve interactive span inside open shadowRoot')

  // 14. Sol P2-2: historyNav wait=none does NOT print old URL or trigger info probe
  w.setTab('https://app.example.org/old-page', 'Old Page')
  w.opLog.length = 0
  w.onCdp = (method) => {
    if (method === 'Page.getNavigationHistory') return { currentIndex: 1, entries: [{ id: 1, url: 'https://app.example.org/prev' }, { id: 2, url: 'https://app.example.org/old-page' }] }
    if (method === 'Page.navigateToHistoryEntry') return {}
  }
  const backNone = await w.run('browser_nav', { action: 'back', wait: 'none', observe: 'none' })
  w.onCdp = null
  assert.ok(!backNone.text.includes('old-page'), 'Sol P2-2: historyNav wait=none must not print old URL as destination')
  assert.equal(w.opLog.some((x) => x.op === 'info'), false, 'Sol P2-2: historyNav wait=none must not trigger info receipt probe')

  // 14b. Astra P1-5: sw frameTexts collects <input type="tel"> & <label for> secrets (JSON-only args) and redacts BOTH child src and child body text
  const telIn = w.page.makeEl('INPUT', { type: 'tel', id: 'phone16' }, '', { left: 10, top: 410, width: 120, height: 24 })
  telIn.value = '13800138000'
  const lbl = w.page.makeEl('LABEL', { for: 'lbl-sec16' }, '口令', { left: 10, top: 440, width: 60, height: 20 })
  const lblIn = w.page.makeEl('INPUT', { type: 'text', id: 'lbl-sec16' }, '', { left: 80, top: 440, width: 120, height: 24 })
  lblIn.value = 'LabelPass!42'
  lblIn.labels = [lbl]
  w.page.doc.body.append(telIn, lbl, lblIn)
  const origExecP15 = w.chrome.scripting.executeScript
  w.chrome.scripting.executeScript = async (spec) => {
    if (spec.args) {
      for (const a of spec.args) {
        if (typeof a === 'function') throw new TypeError('executeScript args must be JSON-serializable')
      }
    }
    const fnStr = String(spec.func || '')
    if (spec.target?.allFrames && spec.world === 'ISOLATED') {
      return [
        { frameId: 0, documentId: 'main-doc', result: { path: [], href: 'https://app.example.org/', origin: 'https://app.example.org', width: 1280, height: 800, children: [{ x: 10, y: 10, sx: 1, sy: 1, left: 10, top: 10, right: 210, bottom: 110, aligned: true }] } },
        { frameId: 2, documentId: 'child-doc-p15', result: { path: [0], href: 'https://child.example.net/f?p=13800138000&s=LabelPass%2142', origin: 'https://child.example.net', width: 200, height: 100 } },
      ]
    }
    if (spec.target?.documentIds?.includes('main-doc') && fnStr.includes('isMasked')) {
      const secrets = await vm.runInContext(`(${fnStr})()`, w.page.ctx)
      return [{ frameId: 0, documentId: 'main-doc', result: secrets }]
    }
    if (spec.target?.documentIds?.includes('child-doc-p15')) {
      const extraSecrets = spec.args?.[4]?.extraSecrets || []
      const { scanPage } = await import('../plugin/vendor/extension/sw/frames.js')
      const childPage = makePage('https://child.example.net/f?p=13800138000&s=LabelPass%2142', 'Child')
      childPage.doc.body.append(childPage.makeEl('DIV', {}, 'Child Safe Text phone=13800138000 pass=LabelPass!42', { left: 0, top: 0, width: 180, height: 30 }))
      const val = await childPage.evalExpr(`(${scanPage})(null, 'frameText', '', {}, ${JSON.stringify({ extraSecrets })})`)
      return [{ frameId: 2, documentId: 'child-doc-p15', result: val }]
    }
    return origExecP15(spec)
  }
  const origTabsGetP15 = w.chrome.tabs.get
  w.chrome.tabs.get = async (id) => ({ ...(await origTabsGetP15(id)), width: 1280, height: 800 })
  const ftSw = await w.request('frameTexts', { tabId: 1, paths: [[0]] })
  w.chrome.scripting.executeScript = origExecP15
  w.chrome.tabs.get = origTabsGetP15
  assert.equal(ftSw.groups.length, 1, 'P1-5: must return cross-origin child frame text')
  assert.ok(ftSw.groups[0].text.includes('Child Safe Text'), 'P1-5: child safe text must be preserved')
  assert.ok(!ftSw.groups[0].text.includes('13800138000') && !ftSw.groups[0].text.includes('LabelPass!42'), 'P1-5: child body text must redact parent tel & label secrets')
  assert.ok(!ftSw.groups[0].src.includes('13800138000') && !ftSw.groups[0].src.includes('LabelPass'), 'P1-5: child src must redact parent tel & label secrets')

  // 15. Sol P2-3: mergeFrameSnapshot forwards mode='page' into frameSnapshot
  const { mergeFrameSnapshot } = await import('../plugin/features/frames.js')
  const seenFrameOps = []
  await mergeFrameSnapshot(
    async (op, args) => { seenFrameOps.push({ op, args }); return { groups: [{ path: [0], rows: [{ line: 'Frame paragraph' }], count: 0, outside: 0, capped: false }] } },
    1,
    { rows: [{ crossPath: [0], line: null }], count: 0, outside: 0, capped: false },
    'all',
    '',
    'page',
  )
  assert.equal(seenFrameOps[0]?.op, 'frameSnapshot')
  assert.equal(seenFrameOps[0]?.args?.mode, 'page', 'Sol P2-3: mergeFrameSnapshot must pass mode=page to frameSnapshot')

  // 16. Astra P1-2 + Sol P1-5: isolated v2.0.3 world without actV1 skips info/eval on dialog when no controlEpoch
  const legW = await createBridgeWorld(t)
  legW.setLegacyMode(true)
  await legW.request('detach', { tabId: 1 }).catch(() => {})
  legW.opLog.length = 0
  const legDlg = await legW.run('browser_dialog', { action: 'accept', observe: 'none' })
  assert.match(legDlg.text, /确定|accept|подтвержд/i)
  assert.equal(legW.opLog.some((x) => x.op === 'info'), false, 'P1-2: legacy v2.0.3 dialog without controlEpoch must NOT call info')
})

test('17. Astra round-3 + Sol round-2 audit regressions (P0 cross-origin secret leak, open pendingUrl, unknown-ver/legacy-expect/historyNav no-reattach, mainNavGeneration mid-key & wait cross-origin, untargeted batch fill/check, redacted-URL urlHash, direct CLI protected-iframe, 4-char subframe path redaction & fail-closed, pendingUrl/committedUrl title+dialog strip, pointer-events+clip, same-doc idle busy, fill action:null, scaled iframe wheel, historyNav wait=none 0 evals)', async (t) => {
  const w = await createBridgeWorld(t)

  // 1. P0: cross-origin navigation must NOT leak previous-origin password into S.recentSecrets or next-origin snapshotScan extraSecrets
  const loginPw = w.page.makeEl('INPUT', { type: 'password', id: 'p0-pw' }, '', { left: 10, top: 10, width: 140, height: 24 })
  loginPw.value = 'CrossOriginSecret!99'
  const goCross = w.page.makeEl('BUTTON', { id: 'p0-go' }, 'Jump Cross', { left: 10, top: 50, width: 120, height: 30 })
  goCross.addEventListener('click', () => {
    w.setTab('https://other.example.net/dashboard?ref=CrossOriginSecret!99', 'Other Dashboard')
    w.page.doc.body.children = [w.page.makeEl('BUTTON', { id: 'other-btn' }, 'Other Action', { left: 10, top: 10, width: 120, height: 30 })]
  })
  w.page.doc.body.append(loginPw, goCross)
  await w.run('browser_click', { selector: '#p0-go', observe: 'none' })
  const cachedAfterCross = S.recentSecrets.get(1)
  assert.ok(!cachedAfterCross?.values?.includes('CrossOriginSecret!99'), 'P0: cross-origin nav must NOT retain prior origin secret in S.recentSecrets')
  const seenScanExprs = []
  w.onCdp = (method, params) => {
    if (method === 'Runtime.evaluate' && String(params?.expression || '').includes('__dshScan')) {
      seenScanExprs.push(String(params.expression))
    }
  }
  await w.request('snapshotScan', { tabId: 1, scope: 'all' })
  w.onCdp = null
  assert.ok(seenScanExprs.length > 0 && seenScanExprs.every((e) => !e.includes('CrossOriginSecret!99')), 'P0: new origin snapshotScan must NEVER receive prior origin secret')
  w.setTab('https://app.example.org/home', 'Home')
  w.page.doc.body.children = []

  // 2. P1-1: open() failure must NOT remove tab when user typed a different pendingUrl
  const removed17 = []
  const origCreate17 = w.chrome.tabs.create, origGet17 = w.chrome.tabs.get, origRemove17 = w.chrome.tabs.remove
  w.chrome.tabs.create = async () => ({ id: 81, url: 'about:blank', pendingUrl: 'about:blank', windowId: 1, active: true })
  w.chrome.tabs.get = async (id) => id === 81
    ? { id: 81, url: 'about:blank', pendingUrl: 'https://user-typed.example/page', windowId: 1, active: true }
    : origGet17(id)
  w.chrome.tabs.remove = async (id) => { removed17.push(id) }
  w.onCdp = (method, _p, tabId) => { if (method === 'Page.navigate' && tabId === 81) return { errorText: 'net::ERR_ABORTED' } }
  await assert.rejects(w.request('open', { url: 'https://app.example.org/target', wait: 'dom', active: true }))
  assert.deepEqual(removed17, [], 'P1-1: user-initiated pendingUrl must NOT be closed on open failure')
  w.chrome.tabs.create = origCreate17; w.chrome.tabs.get = origGet17; w.chrome.tabs.remove = origRemove17; w.onCdp = null

  // 3. P1-2 + Sol P1-5: historyNav passes initial controlEpoch + noReattach and aborts cleanly on releaseTab without re-attaching
  await w.request('attach', { tabId: 1 })
  let histAttach = 0
  const origAttach17 = w.chrome.debugger.attach
  w.chrome.debugger.attach = async (...a) => { histAttach++; return origAttach17(...a) }
  w.onCdp = async (method) => {
    if (method === 'Page.getNavigationHistory') {
      await releaseTab(1)
      return { currentIndex: 1, entries: [{ id: 1, url: 'https://app.example.org/prev' }, { id: 2, url: 'https://app.example.org/home' }] }
    }
  }
  await assert.rejects(w.run('browser_nav', { action: 'back', wait: 'load', observe: 'none' }), /放开|松手|中止|release|control/i)
  assert.equal(histAttach, 0, 'P1-2: historyNav must NOT re-attach after releaseTab')
  w.chrome.debugger.attach = origAttach17; w.onCdp = null

  // 4. P1-3 + Sol P1-1: click -> wait -> key aborts BEFORE Input.dispatchKeyEvent(Enter) when Page.frameNavigated fires mid-step
  await w.request('attach', { tabId: 1 })
  const kBtn = w.page.makeEl('BUTTON', { id: 'k-btn' }, 'Start Key Batch', { left: 10, top: 10, width: 120, height: 30 })
  const kIn = w.page.makeEl('INPUT', { id: 'k-in' }, '', { left: 10, top: 50, width: 140, height: 24 })
  let enterSent = 0, keyStepVerifyFired = false, kBtnClicked = false
  kBtn.addEventListener('click', () => { kBtnClicked = true })
  w.page.doc.body.append(kBtn, kIn)
  kIn.focus()
  w.opLog.length = 0
  w.onCdp = (method, params) => {
    const inKeyStep = w.opLog.some((x) => x.op === 'act' && x.args?.kind === 'key')
    if (inKeyStep && !keyStepVerifyFired && method === 'Runtime.evaluate' && String(params?.expression || '').includes('docToken:')) {
      keyStepVerifyFired = true
      w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'main-frame', loaderId: 'reload-mid-key', url: 'https://app.example.org/home' } })
    }
    if (method === 'Input.dispatchKeyEvent' && params.key === 'Enter') enterSent++
  }
  const keyBatch = await w.run('browser_batch', {
    steps: [
      { action: 'click', selector: '#k-btn' },
      { action: 'wait', selector: '#k-in' },
      { action: 'key', key: 'Enter' },
    ],
    stopOnNav: true, observe: 'none',
  })
  w.onCdp = null
  assert.equal(keyStepVerifyFired, true, 'Sol P1-1: hook must have fired inside step 3 key')
  assert.equal(enterSent, 0, 'Sol P1-1: mid-key Page.frameNavigated must block Input.dispatchKeyEvent(Enter)')
  assert.match(keyBatch.text, /第 3 步|step 3|шаг 3/i)

  // 4b. waitCondition and networkIdle reject with BATCH_NAVIGATED on mid-wait cross-origin jump
  const curTok = w.page.sandbox.performance.timeOrigin
  const baseUrl = 'https://app.example.org/home'
  setTimeout(() => {
    w.setTab('https://evil.example.net/secret', 'Evil Secret')
    w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'main-frame', loaderId: 'l-wc-cross', url: 'https://evil.example.net/secret' } })
  }, 15)
  await assert.rejects(
    w.request('waitCondition', { tabId: 1, text: 'NeverAppears', timeoutMs: 400, expectedDocToken: curTok, expectedUrl: baseUrl }),
    /BATCH_NAVIGATED/,
    'Sol P1-1: waitCondition must throw BATCH_NAVIGATED on cross-origin jump during wait',
  )
  w.setTab(baseUrl, 'Home')
  const curTok2 = w.page.sandbox.performance.timeOrigin
  S.netPending.set('1/req-cross-idle', { tabId: 1, type: 'XHR', at: Date.now() })
  setTimeout(() => {
    S.netPending.delete('1/req-cross-idle')
    w.setTab('https://evil.example.net/secret2', 'Evil Secret 2')
    w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'main-frame', loaderId: 'l-ni-cross', url: 'https://evil.example.net/secret2' } })
  }, 15)
  await assert.rejects(
    w.request('networkIdle', { tabId: 1, idleMs: 20, timeoutMs: 400, expectedDocToken: curTok2, expectedUrl: baseUrl }),
    /BATCH_NAVIGATED/,
    'Sol P1-1: networkIdle must throw BATCH_NAVIGATED on cross-origin jump during wait',
  )
  w.setTab(baseUrl, 'Home')

  // 4c. Untargeted fill/check in browser_batch stops atomically on reload via act fillFields without touching new doc
  w.page.doc.body.children = []
  const trigBtn = w.page.makeEl('BUTTON', { id: 'u-trig' }, 'Trigger', { left: 10, top: 10, width: 100, height: 30 })
  const activeIn = w.page.makeEl('INPUT', { id: 'u-in' }, '', { left: 10, top: 50, width: 120, height: 24 })
  w.page.doc.body.append(trigBtn, activeIn)
  activeIn.focus()
  let untargetedReloaded = false
  w.onCdp = (method, params) => {
    if (!untargetedReloaded && method === 'Runtime.evaluate' && String(params?.expression || '').includes('__dshDocToken') && String(params?.expression || '').includes('activeElement')) {
      untargetedReloaded = true
      w.page.bumpDocument()
    }
  }
  const untargetedBatch = await w.run('browser_batch', {
    steps: [
      { action: 'click', selector: '#u-trig' },
      { action: 'fill', value: 'SHOULD_NOT_WRITE' },
    ],
    stopOnNav: true, observe: 'none',
  })
  w.onCdp = null
  assert.equal(activeIn.value, '', 'P1-3: untargeted batch fill must NOT write to new document after reload')
  assert.match(untargetedBatch.text, /第 2 步|step 2|шаг 2|导航|navigat|переход/i)

  // 4d. Redacted URL in batch does NOT falsely trigger BATCH_NAVIGATED (matched via opaque urlHash)
  w.setTab('https://app.example.org/reset?tok=SecretToken!88', 'Reset')
  w.page.doc.body.children = []
  const rPw = w.page.makeEl('INPUT', { type: 'password', id: 'r-pw' }, '', { left: 10, top: 10, width: 120, height: 24 })
  rPw.value = 'SecretToken!88'
  const rB1 = w.page.makeEl('BUTTON', { id: 'r-b1' }, 'Step One', { left: 10, top: 50, width: 100, height: 30 })
  const rB2 = w.page.makeEl('BUTTON', { id: 'r-b2' }, 'Step Two', { left: 10, top: 90, width: 100, height: 30 })
  let r1 = 0, r2 = 0
  rB1.addEventListener('click', () => { r1++ })
  rB2.addEventListener('click', () => { r2++ })
  w.page.doc.body.append(rPw, rB1, rB2)
  const hashBatch = await w.run('browser_batch', {
    steps: [{ action: 'click', selector: '#r-b1' }, { action: 'click', selector: '#r-b2' }],
    stopOnNav: true, observe: 'none',
  })
  assert.equal(r1, 1); assert.equal(r2, 1, 'urlHash: batch on page with redacted secret in URL must NOT falsely stop as navigated')
  assert.ok(!hashBatch.text.includes('SecretToken!88'), 'urlHash: redacted secret must stay masked in output')
  w.setTab(baseUrl, 'Home')
  w.page.doc.body.children = []

  // 5. P1-4: Direct CLI w.request('click', ...) (not act) blocks mouseMoved/mousePressed when dynamic protected iframe appears
  await addProtectedSite('vault.example.com')
  let cliFrameRes = [{ result: 'https://app.example.org/home' }]
  const origExecCli = w.chrome.scripting.executeScript
  w.chrome.scripting.executeScript = async (spec) => {
    if (spec.target?.allFrames && spec.func && String(spec.func).includes('location.href')) return cliFrameRes
    return origExecCli(spec)
  }
  let cliMoved = 0, cliPressed = 0, cliInjected = false
  w.onCdp = (method, params) => {
    if (!cliInjected && method === 'Runtime.evaluate' && String(params?.expression || '').includes('__dshCursor')) {
      cliInjected = true
      cliFrameRes = [{ result: 'https://app.example.org/home' }, { result: 'https://vault.example.com/frame' }]
      w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'f-vault', parentId: 'main-frame', url: 'https://vault.example.com/frame' } })
    }
    if (cliInjected && method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved') cliMoved++
    if (cliInjected && method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') cliPressed++
  }
  await assert.rejects(w.request('click', { tabId: 1, x: 30, y: 20 }), /USER_DENIED_SENSITIVE|受保护|protected|защищ/i)
  assert.equal(cliMoved, 0, 'P1-4: direct CLI click must block mouseMoved when dynamic protected iframe appears')
  assert.equal(cliPressed, 0, 'P1-4: direct CLI click must block mousePressed when dynamic protected iframe appears')
  w.onCdp = null; w.chrome.scripting.executeScript = origExecCli; resetConfirm()

  // 6. P1-5: 4-char OTP redacted in subframe path/query/hash while port preserved, cross-origin child gets empty extraSecrets, and mainSecretsFailed fails closed
  const otp4 = w.page.makeEl('INPUT', { type: 'text', autocomplete: 'one-time-code', id: 'otp4' }, '', { left: 10, top: 10, width: 100, height: 24 })
  otp4.value = '4829'
  const portOtp = w.page.makeEl('INPUT', { type: 'text', name: 'otp', id: 'otp-port' }, '', { left: 10, top: 40, width: 100, height: 24 })
  portOtp.value = '5173'
  w.page.doc.body.append(otp4, portOtp)
  let childReceivedSecrets = null
  let failMainSecrets = false
  const origExec17 = w.chrome.scripting.executeScript
  const origTabsGet17 = w.chrome.tabs.get
  w.chrome.tabs.get = async (id) => ({ ...(await origTabsGet17(id)), width: 1280, height: 800 })
  w.chrome.scripting.executeScript = async (spec) => {
    const fnStr = String(spec.func || '')
    if (spec.target?.allFrames && spec.world === 'ISOLATED') {
      return [
        { frameId: 0, documentId: 'main-17', result: { path: [], href: 'https://app.example.org/home', origin: 'https://app.example.org', width: 1280, height: 800, children: [{ x: 10, y: 10, sx: 1, sy: 1, left: 10, top: 10, right: 210, bottom: 110, aligned: true }] } },
        { frameId: 2, documentId: 'child-17', result: { path: [0], href: 'https://child.example.net:5173/v/4829?code=4829#4829', origin: 'https://child.example.net:5173', width: 200, height: 100 } },
      ]
    }
    if (spec.target?.documentIds?.includes('main-17') && fnStr.includes('isMasked')) {
      if (failMainSecrets) throw new Error('main secrets failed')
      const secrets = await vm.runInContext(`(${fnStr})()`, w.page.ctx)
      return [{ frameId: 0, documentId: 'main-17', result: secrets }]
    }
    if (spec.target?.documentIds?.includes('child-17')) {
      childReceivedSecrets = spec.args?.[4]?.extraSecrets || []
      const { scanPage } = await import('../plugin/vendor/extension/sw/frames.js')
      const childPage = makePage('https://child.example.net:5173/v/4829?code=4829#4829', 'Child17')
      childPage.doc.body.append(childPage.makeEl('DIV', {}, 'OTP is 4829 on child', { left: 0, top: 0, width: 180, height: 30 }))
      const val = await childPage.evalExpr(`(${scanPage})(null, 'frameText', '', {}, ${JSON.stringify({ extraSecrets: childReceivedSecrets })})`)
      return [{ frameId: 2, documentId: 'child-17', result: val }]
    }
    return origExec17(spec)
  }
  const ft17 = await w.request('frameTexts', { tabId: 1, paths: [[0]] })
  assert.deepEqual(childReceivedSecrets, [], 'P0: cross-origin child frame scanPage must NEVER receive parent origin secrets')
  assert.ok(ft17.groups[0].src.startsWith('https://child.example.net:5173/'), 'P1-5: subframe origin port :5173 must be preserved')
  assert.ok(!ft17.groups[0].src.includes('4829'), 'P1-5: 4-char OTP in subframe path/query/hash must be redacted')
  assert.ok(!ft17.groups[0].text.includes('4829'), 'P1-5: 4-char OTP in subframe body text must be redacted in SW')
  failMainSecrets = true
  const ftFail = await w.request('frameTexts', { tabId: 1, paths: [[0]] })
  assert.equal(ftFail.groups[0].text, '', 'P1-5: mainSecretsFailed must fail-closed with empty child text')
  assert.equal(ftFail.groups[0].src, 'https://child.example.net:5173', 'P1-5: mainSecretsFailed must strip subframe src to origin only')
  w.chrome.scripting.executeScript = origExec17; w.chrome.tabs.get = origTabsGet17

  // 7. P1-7 + Sol P1-3: pendingUrl matches reqOrigin while committed tab.url is cross-origin -> strip title & dialog
  const origTabsGetNav = w.chrome.tabs.get
  S.dialogs.set(1, { type: 'alert', message: 'Secret Cross-Origin Dialog' })
  w.chrome.tabs.get = async (id) => ({
    ...(await origTabsGetNav(id)),
    url: 'https://other.example.net/private',
    pendingUrl: 'https://app.example.org/next',
    title: 'Other Private Title',
  })
  w.onCdp = (method) => {
    if (method === 'Page.navigate') return { frameId: 'main-frame', loaderId: 'l-pend' }
  }
  const pendNav = await w.request('nav', { tabId: 1, url: 'https://app.example.org/next', wait: 'none', receipt: true })
  assert.equal(pendNav.title, '', 'Sol P1-3: pendingUrl/committedUrl mismatch must strip cross-origin title')
  assert.ok(!JSON.stringify(pendNav).includes('Other Private Title'), 'Sol P1-3: committed cross-origin title must not leak')
  assert.ok(!JSON.stringify(pendNav).includes('Secret Cross-Origin Dialog'), 'Sol P1-3: committed cross-origin dialog must not leak')
  S.dialogs.delete(1); w.chrome.tabs.get = origTabsGetNav; w.onCdp = null

  // 8. P1-9: pointer-events:none button clipped outside clickable overflow:hidden ancestor is rejected with 0 clicks
  w.page.doc.body.children = []
  const clipAnc = w.page.makeEl('DIV', { id: 'clip-anc-17' }, '', { left: 10, top: 10, width: 120, height: 30, right: 130, bottom: 40 })
  clipAnc.style.overflowY = 'hidden'
  clipAnc.style.cursor = 'pointer'
  const clipBtn = w.page.makeEl('BUTTON', { id: 'clip-pe-btn' }, 'Hidden PE Btn', { left: 10, top: 70, width: 120, height: 30, right: 130, bottom: 100 })
  clipBtn.style.pointerEvents = 'none'
  let ancClicks17 = 0, btnClicks17 = 0
  clipAnc.addEventListener('click', () => { ancClicks17++ })
  clipBtn.addEventListener('click', () => { btnClicks17++ })
  clipAnc.append(clipBtn)
  w.page.doc.body.append(clipAnc)
  const origEfp17 = w.page.doc.elementFromPoint.bind(w.page.doc)
  w.page.doc.elementFromPoint = (x, y) => (x >= 10 && x <= 130 && y >= 70 && y <= 100) ? clipAnc : origEfp17(x, y)
  await assert.rejects(w.run('browser_click', { selector: '#clip-pe-btn', observe: 'none' }), /变化|遮挡|中止/)
  assert.equal(ancClicks17, 0, 'P1-9: clipped ancestor must receive 0 clicks')
  assert.equal(btnClicks17, 0, 'P1-9: clipped pointer-events:none button must receive 0 clicks')
  w.page.doc.elementFromPoint = origEfp17

  // 9. P2-1: same-doc nav(wait='idle') (no loaderId) and act expect { kind: 'idle' } return loaded/expectMet=false while S.netPending busy
  S.netPending.set('1/req-samedoc-busy', { tabId: 1, type: 'XHR', at: Date.now() })
  w.onCdp = (method) => { if (method === 'Page.navigate') return { frameId: 'main-frame' } }
  const sameDocIdle = await w.request('nav', { tabId: 1, url: 'https://app.example.org/home#section', wait: 'idle', timeoutMs: 120 })
  assert.equal(sameDocIdle.loaded, false, 'P2-1: same-doc nav(wait=idle) must return loaded=false when network busy')
  w.onCdp = null
  const idleBtn = w.page.makeEl('BUTTON', { id: 'idle-btn-17' }, 'Idle Check', { left: 10, top: 10, width: 100, height: 30 })
  w.page.doc.body.children = []
  w.page.doc.body.append(idleBtn)
  const actIdle = await w.request('act', { tabId: 1, kind: 'clickEl', selector: '#idle-btn-17', expect: { kind: 'idle', timeoutMs: 120 }, noCursor: true })
  assert.equal(actIdle.expectMet, false, 'P2-1: act expect { kind: idle } must return expectMet=false when network busy')
  S.netPending.delete('1/req-samedoc-busy')

  // 10. P2-3 + Sol P2-1: fill.fields[].action: null rejected before step 1 executes
  w.page.doc.body.children = []
  const pre17 = w.page.makeEl('BUTTON', { id: 'pre17' }, 'Pre', { left: 10, top: 10, width: 80, height: 30 })
  let pre17Clicks = 0
  pre17.addEventListener('click', () => { pre17Clicks++ })
  w.page.doc.body.append(pre17)
  const nullActionBatch = await w.run('browser_batch', {
    steps: [{ action: 'click', selector: '#pre17' }, { action: 'fill', fields: [{ ref: 1, action: null, value: 'x' }] }],
    observe: 'none',
  })
  assert.equal(pre17Clicks, 0, 'P2-3: step 1 must NOT run when step 2 fill field has action: null')
  assert.match(nullActionBatch.text, /第 2 步|step 2|шаг 2/i)

  // 11. P2-4: 50%-scaled same-origin iframe maps wheel coordinates by scale and skips outer window.scrollBy
  const scaledIframe = w.page.makeEl('IFRAME', { id: 'scaled-if' }, '', { left: 100, top: 100, width: 200, height: 150, right: 300, bottom: 250 })
  scaledIframe.offsetWidth = 400
  scaledIframe.offsetHeight = 300
  const innerScrollable = w.page.makeEl('DIV', { id: 'if-scroll' }, 'Inner', { left: 150, top: 100, width: 200, height: 150 })
  innerScrollable.scrollHeight = 1000
  innerScrollable.clientHeight = 150
  innerScrollable.scrollTop = 0
  let mappedCoord = null
  scaledIframe.contentDocument = {
    scrollingElement: null,
    elementFromPoint(ix, iy) {
      mappedCoord = { ix, iy }
      return (ix >= 150 && ix <= 350 && iy >= 100 && iy <= 250) ? innerScrollable : null
    },
  }
  scaledIframe.contentWindow = { scrollX: 0, scrollY: 0 }
  w.page.doc.body.append(scaledIframe)
  w.page.setScrollY(0)
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseWheel') {
      innerScrollable.scrollTop = 80
      return {}
    }
  }
  const scaledRes = await w.request('scroll', { tabId: 1, x: 200, y: 175, deltaY: 100, noCursor: true })
  w.onCdp = null
  assert.deepEqual(mappedCoord, { ix: 200, iy: 150 }, 'P2-4: 50%-scaled iframe must divide local coords by 0.5')
  assert.equal(scaledRes.via, 'wheel', 'P2-4: scaled iframe inner scroll must NOT trigger outer window.scrollBy')
  assert.equal(w.page.getScrollY(), 0, 'P2-4: outer window must stay at 0 when scaled iframe inner scroller moved')

  // 12. Sol P2-2: historyNav wait='none' emits ZERO eval and ZERO info calls
  w.opLog.length = 0
  w.calls.length = 0
  w.onCdp = (method) => {
    if (method === 'Page.getNavigationHistory') return { currentIndex: 1, entries: [{ id: 1, url: 'https://app.example.org/prev' }, { id: 2, url: 'https://app.example.org/home' }] }
    if (method === 'Page.navigateToHistoryEntry') return {}
  }
  await w.run('browser_nav', { action: 'back', wait: 'none', observe: 'none' })
  w.onCdp = null
  assert.equal(w.opLog.some((x) => x.op === 'eval' || x.op === 'info'), false, 'Sol P2-2: historyNav wait=none must emit 0 eval and 0 info ops')
  assert.equal(w.calls.some((c) => c.method === 'Runtime.evaluate'), false, 'Sol P2-2: historyNav wait=none must emit 0 Runtime.evaluate calls')

  // 13. P1-2: unknown extension version (version probe failure) skips info/eval & legacy v2.0.3 expect skips auto-wait without re-attaching
  const unkW = await createBridgeWorld(t)
  unkW.setVersionReply(() => ({ ok: false, error: 'version failed' }))
  await unkW.request('detach', { tabId: 1 }).catch(() => {})
  unkW.opLog.length = 0
  await unkW.run('browser_dialog', { action: 'accept', observe: 'none' })
  assert.equal(unkW.opLog.some((x) => x.op === 'info' || x.op === 'eval'), false, 'P1-2: unknown extension version must NOT call info or eval')

  const legExpW = await createBridgeWorld(t)
  legExpW.setLegacyMode(true)
  const expBtn = legExpW.page.makeEl('BUTTON', { id: 'exp-btn' }, 'Go', { left: 10, top: 10, width: 80, height: 30 })
  legExpW.page.doc.body.append(expBtn)
  legExpW.opLog.length = 0
  const legExpRes = await legExpW.run('browser_click', { selector: '#exp-btn', expect: { text: 'Done', timeoutMs: 300 }, observe: 'none' })
  assert.equal(legExpW.opLog.some((x) => x.op === 'waitCondition'), false, 'P1-2: legacy v2.0.3 expect must NOT call waitCondition')
  assert.match(legExpRes.text, /预期未|unmet|not met|не выполн/i)
})

test('18. Astra round-4 + Sol round-3 audit regressions (P0 opaque data: origin isolation, cold cross-origin frameSnapshot pre-truncation redaction, direct CLI initial frameGen race, pendingUrl/committedUrl dialog strip, atomic historyNav wait=none, batch cross-origin frameRef click & legacyReceipt navGeneration, late-nav Enter docBinding & keyUp guard, zero-height overflow clip, subframe navigatedWithinDocument, open without tabs.get, CSS scale:-1 1 iframe, waitCondition/networkIdle timeout BATCH_NAVIGATED, type clear select guard)', async (t) => {
  const w = await createBridgeWorld(t)

  // 1. Astra P0: opaque data: ("null") cross-doc navigation must NOT cache or pass previous doc's secret into next data: doc
  w.setTab('data:text/html,docA', 'Doc A')
  w.page.doc.body.children = []
  const dataPw = w.page.makeEl('INPUT', { type: 'password', id: 'data-pw' }, '', { left: 10, top: 10, width: 120, height: 24 })
  dataPw.value = 'DataOpaqueSecret!77'
  const dataGo = w.page.makeEl('BUTTON', { id: 'data-go' }, 'To Doc B', { left: 10, top: 50, width: 100, height: 30 })
  dataGo.addEventListener('click', () => {
    w.setTab('data:text/html,docB', 'Doc B')
    w.page.doc.body.children = []
    w.page.doc.body.append(w.page.makeEl('BUTTON', { id: 'docb-btn' }, 'Doc B Btn', { left: 10, top: 10, width: 100, height: 30 }))
  })
  w.page.doc.body.append(dataPw, dataGo)
  const dataExprs = []
  w.onCdp = (method, params) => {
    if (method === 'Runtime.evaluate' && w.page.loc.href === 'data:text/html,docB') dataExprs.push(String(params?.expression || ''))
  }
  const dataAct = await w.request('act', { tabId: 1, kind: 'clickEl', selector: '#data-go', receipt: true, noCursor: true })
  assert.equal(S.recentSecrets.get(1), undefined, 'P0: opaque origin ("null") must NEVER cache secrets in S.recentSecrets')
  assert.equal(dataAct.receipt.originChanged, true, 'P0: navigating between two distinct data: docs must set originChanged=true')
  await w.request('snapshotScan', { tabId: 1, scope: 'all' })
  w.onCdp = null
  assert.ok(dataExprs.every((e) => !e.includes('DataOpaqueSecret!77')), 'P0: docB evaluation and snapshotScan must NEVER receive docA secret')
  w.setTab('https://app.example.org/home', 'Home')
  w.page.doc.body.children = []

  // 2. Astra P1: cold-cache cross-origin frameSnapshot redacts >80-char main secret BEFORE truncation without passing extraSecrets to child
  S.recentSecrets.delete(1)
  const coldLong = 'COLD_LONG_SECRET_' + 'Z8!'.repeat(35) // 122 chars
  const coldPw = w.page.makeEl('INPUT', { type: 'password', id: 'cold-pw' }, '', { left: 10, top: 10, width: 120, height: 24 })
  coldPw.value = coldLong
  w.page.doc.body.append(coldPw)
  let childSnapSecrets = null
  const origExec18 = w.chrome.scripting.executeScript
  const origTabsGet18 = w.chrome.tabs.get
  w.chrome.tabs.get = async (id) => ({ ...(await origTabsGet18(id)), width: 1280, height: 800 })
  w.chrome.scripting.executeScript = async (spec) => {
    const fnStr = String(spec.func || '')
    if (spec.target?.allFrames && spec.world === 'ISOLATED') {
      return [
        { frameId: 0, documentId: 'main-18', result: { path: [], href: 'https://app.example.org/home', origin: 'https://app.example.org', width: 1280, height: 800, children: [{ x: 10, y: 10, sx: 1, sy: 1, left: 10, top: 10, right: 310, bottom: 210, aligned: true }] } },
        { frameId: 2, documentId: 'child-18', result: { path: [0], href: 'https://child.example.net/widget', origin: 'https://child.example.net', width: 300, height: 200 } },
      ]
    }
    if (spec.target?.documentIds?.includes('main-18') && fnStr.includes('isMasked')) {
      const secrets = await vm.runInContext(`(${fnStr})()`, w.page.ctx)
      return [{ frameId: 0, documentId: 'main-18', result: secrets }]
    }
    if (spec.target?.documentIds?.includes('child-18')) {
      const optsArg = spec.args?.[4] || {}
      childSnapSecrets = optsArg.extraSecrets || []
      const { scanPage } = await import('../plugin/vendor/extension/sw/frames.js')
      const childPage = makePage('https://child.example.net/widget', 'Child18')
      childPage.doc.body.append(childPage.makeEl('BUTTON', { id: 'cf-btn' }, 'Confirm ' + coldLong, { left: 5, top: 5, width: 200, height: 30 }))
      const val = await childPage.evalExpr(`(${scanPage})(null, 'all', '', { clip: { left: 0, top: 0, right: 300, bottom: 200 } }, ${JSON.stringify(optsArg)})`)
      return [{ frameId: 2, documentId: 'child-18', result: val }]
    }
    return origExec18(spec)
  }
  const fSnap = await w.request('frameSnapshot', { tabId: 1, paths: [[0]], scope: 'all' })
  w.chrome.scripting.executeScript = origExec18; w.chrome.tabs.get = origTabsGet18
  assert.deepEqual(childSnapSecrets, [], 'P1: cross-origin frameSnapshot must NOT pass main secrets to child')
  assert.equal(fSnap.groups.length, 1)
  const childBtnLine = fSnap.groups[0].rows.map((r) => r.line).join('\n')
  assert.ok(!childBtnLine.includes('COLD_LONG_SECRET_'), 'P1: >80-char main secret in cross-origin frameSnapshot button must be redacted BEFORE truncation')
  assert.match(childBtnLine, /Confirm ••••/)
  w.page.doc.body.children = []

  // 3. Astra P1: direct CLI click with protected iframe appearing between preHook and ops.click still verifies frames (initial frameGen = -1)
  await addProtectedSite('secret-cli.example.com')
  let cliPreCalls = 0
  const origExecCli18 = w.chrome.scripting.executeScript
  w.chrome.scripting.executeScript = async (spec) => {
    if (spec.target?.allFrames && spec.func && String(spec.func).includes('location.href')) {
      cliPreCalls++
      // 1st call = dispatch preHook (safe); 2nd call = ops.click initial frameGen=-1 verify (protected iframe appeared in gap!)
      return cliPreCalls === 1
        ? [{ result: 'https://app.example.org/home' }]
        : [{ result: 'https://app.example.org/home' }, { result: 'https://secret-cli.example.com/vault' }]
    }
    return origExecCli18(spec)
  }
  let cli18Inputs = 0
  w.onCdp = (method) => { if (method === 'Input.dispatchMouseEvent') cli18Inputs++ }
  await assert.rejects(w.request('click', { tabId: 1, x: 40, y: 40, noCursor: true }), /USER_DENIED_SENSITIVE/)
  assert.equal(cli18Inputs, 0, 'P1: direct CLI click must verify frames on first input even when protected iframe appeared after preHook')
  w.onCdp = null; w.chrome.scripting.executeScript = origExecCli18; delete w.saved.protectedSites; resetConfirm()

  // 4. Astra P1 + Sol P1: pendingUrl cross-origin mismatch strips old committed page's pendingDialog (including type & at) on receiptState/act, nav, and open
  S.dialogs.set(1, { type: 'confirm', message: 'Old Secret Confirm', at: 12345 })
  const origTabsGetDlg = w.chrome.tabs.get
  w.chrome.tabs.get = async (id) => ({
    ...(await origTabsGetDlg(id)),
    url: 'https://old.example.org/page',
    pendingUrl: 'https://new.example.net/next',
    title: 'Old Secret Title',
  })
  const { receiptState, receiptOf } = await import('../plugin/vendor/extension/sw/page-access.js')
  const stCross = await receiptState(1, Date.now() + 2000, () => {}, [], 'https://old.example.org', 'https://old.example.org/page')
  assert.equal(stCross.committedSameOrigin, false, 'P1: receiptState early origin_changed return must preserve committedSameOrigin=false')
  const rctCross = receiptOf(1, { url: 'https://old.example.org/page', title: 'Old', live: [] }, stCross)
  assert.equal(rctCross.pendingDialog, null, 'P1: receiptOf must NOT attach old committed page dialog when pendingUrl is cross-origin')
  w.onCdp = (method) => { if (method === 'Page.navigate') return { frameId: 'main-frame', loaderId: 'l-dlg' } }
  const navCrossDlg = await w.request('nav', { tabId: 1, url: 'https://new.example.net/next', wait: 'none', receipt: true })
  assert.equal(navCrossDlg.receipt.pendingDialog, null, 'Sol P1: nav cross-origin receipt must drop old page dialog completely (no type/at)')
  const origCreateDlg = w.chrome.tabs.create
  w.chrome.tabs.create = async () => ({ id: 1, url: 'https://old.example.org/page', pendingUrl: 'https://new.example.net/next', windowId: 1, active: false })
  const openCrossDlg = await w.request('open', { url: 'https://new.example.net/next', wait: 'none', active: true, receipt: true })
  assert.equal(openCrossDlg.receipt.pendingDialog, null, 'Sol P1: open cross-origin receipt must drop old page dialog completely (no type/at)')
  S.dialogs.delete(1); w.chrome.tabs.get = origTabsGetDlg; w.chrome.tabs.create = origCreateDlg; w.onCdp = null

  // 5. Astra P1 + Sol P1: atomic historyNav (back + wait='none') aborts without re-attaching or navigating if user releases after getNavigationHistory
  await w.request('attach', { tabId: 1 })
  let histNavAttach = 0, histNavSent = 0
  const origAttach18 = w.chrome.debugger.attach
  w.chrome.debugger.attach = async (...a) => { histNavAttach++; return origAttach18(...a) }
  w.opLog.length = 0
  w.onCdp = async (method) => {
    if (method === 'Page.getNavigationHistory') {
      await releaseTab(1)
      return { currentIndex: 1, entries: [{ id: 1, url: 'https://app.example.org/prev' }, { id: 2, url: 'https://app.example.org/home' }] }
    }
    if (method === 'Page.navigateToHistoryEntry') { histNavSent++; return {} }
  }
  await assert.rejects(w.run('browser_nav', { action: 'back', wait: 'none', observe: 'none' }), /放开|松手|中止|release/i)
  assert.equal(histNavAttach, 0, 'Sol P1: back wait=none must NOT re-attach after releaseTab')
  assert.equal(histNavSent, 0, 'Sol P1: back wait=none must NOT call Page.navigateToHistoryEntry after releaseTab')
  assert.equal(w.opLog.some((x) => x.op === 'eval' || x.op === 'info'), false, 'Sol P1: atomic historyNav wait=none keeps 0 eval and 0 info')
  w.chrome.debugger.attach = origAttach18; w.onCdp = null

  // 6. Astra P1: batch cross-origin frame ref click aborts if main doc navigates between locate and coordinate click
  await w.request('attach', { tabId: 1 })
  const fBtn1 = w.page.makeEl('BUTTON', { id: 'fb1' }, 'Step 1', { left: 10, top: 10, width: 90, height: 30 })
  w.page.doc.body.append(fBtn1)
  const opsRef = getOps()
  const origFrameLocate = opsRef.frameLocate
  let frameClickPressed = 0
  opsRef.frameLocate = async () => {
    w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'main-frame', loaderId: 'l-frame-nav', url: 'https://app.example.org/other' } })
    return { x: 60, y: 60, tag: 'button', text: 'FrameBtn' }
  }
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed' && params.x === 60 && params.y === 60) frameClickPressed++
  }
  const frameBatch = await w.run('browser_batch', {
    steps: [{ action: 'click', selector: '#fb1' }, { action: 'click', ref: 10001 }],
    stopOnNav: true, observe: 'none',
  })
  opsRef.frameLocate = origFrameLocate; w.onCdp = null
  assert.equal(frameClickPressed, 0, 'P1: batch cross-origin frame ref click must NOT press coords after mid-step main navigation')
  assert.match(frameBatch.text, /第 2 步|step 2|шаг 2/i)

  // 7a. Sol P1: late-notification same-URL reload (bumpDocument WITHOUT Page.frameNavigated!) caught by cdp.js:110 docBinding before Enter keyDown
  w.page.doc.body.children = []
  const lnBtn = w.page.makeEl('BUTTON', { id: 'ln-btn' }, 'Late Nav', { left: 10, top: 10, width: 90, height: 30 })
  const lnIn = w.page.makeEl('INPUT', { id: 'ln-in' }, '', { left: 10, top: 50, width: 120, height: 24 })
  w.page.doc.body.append(lnBtn, lnIn)
  lnIn.focus()
  let lateEnterCount = 0, lateReloaded = false
  w.opLog.length = 0
  w.onCdp = (method, params) => {
    const inKey = w.opLog.some((x) => x.op === 'act' && x.args?.kind === 'key')
    // Bump document right when cdp.js:110 docBinding eval runs (NO Page.frameNavigated emitted!)
    if (inKey && !lateReloaded && method === 'Runtime.evaluate' && String(params?.expression || '').includes('const synced =')) {
      lateReloaded = true
      w.page.bumpDocument()
    }
    if (method === 'Input.dispatchKeyEvent' && params.key === 'Enter') lateEnterCount++
  }
  const lateKeyBatch = await w.run('browser_batch', {
    steps: [{ action: 'click', selector: '#ln-btn' }, { action: 'wait', selector: '#ln-in' }, { action: 'key', key: 'Enter' }],
    stopOnNav: true, observe: 'none',
  })
  w.onCdp = null
  assert.equal(lateReloaded, true, 'Sol P1: docBinding hook must have executed in step 3')
  assert.equal(lateEnterCount, 0, 'Sol P1: late-notification reload must block Enter before Input.dispatchKeyEvent')
  assert.match(lateKeyBatch.text, /第 3 步|step 3|шаг 3/i)

  // 7b. Sol P1: navigation event arriving between keyDown and keyUp skips keyUp on new document
  let keyUpSent = 0
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchKeyEvent' && (params.type === 'keyDown' || params.type === 'rawKeyDown')) {
      w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'main-frame', loaderId: 'l-keyup', url: 'https://app.example.org/after-key' } })
      return {}
    }
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp') { keyUpSent++; return {} }
  }
  const keyUpAct = await w.request('act', {
    tabId: 1, kind: 'key', key: 'Enter', receipt: true,
    expectedDocToken: w.page.sandbox.performance.timeOrigin, expectedNavGen: S.mainNavGeneration.get(1) || 0,
  })
  w.onCdp = null
  assert.equal(keyUpSent, 0, 'Sol P1: keyUp must NOT fire on new document after navigation between keyDown and keyUp')
  assert.equal(keyUpAct.receipt.navigated, true, 'Sol P1: receipt must report navigated=true when mainNavGeneration changed')

  // 8. Astra P1: zero-height overflow-y:hidden container rejects pointer-events:none target inside clickable ancestor
  w.page.doc.body.children = []
  const zeroClip = w.page.makeEl('DIV', { id: 'zero-clip' }, '', { left: 10, top: 10, width: 120, height: 0, right: 130, bottom: 10 })
  zeroClip.style.overflowY = 'hidden'
  zeroClip.style.cursor = 'pointer'
  const hiddenBtn = w.page.makeEl('BUTTON', { id: 'zero-pe-btn' }, 'Zero Clipped', { left: 10, top: 10, width: 120, height: 30, right: 130, bottom: 40 })
  hiddenBtn.style.pointerEvents = 'none'
  let zeroAncClicks = 0
  zeroClip.addEventListener('click', () => { zeroAncClicks++ })
  zeroClip.append(hiddenBtn)
  w.page.doc.body.append(zeroClip)
  const origEfp18 = w.page.doc.elementFromPoint.bind(w.page.doc)
  w.page.doc.elementFromPoint = (x, y) => (x >= 10 && x <= 130 && y >= 10 && y <= 40) ? zeroClip : origEfp18(x, y)
  await assert.rejects(w.run('browser_click', { selector: '#zero-pe-btn', observe: 'none' }), /变化|遮挡|中止/)
  assert.equal(zeroAncClicks, 0, 'P1: zero-height overflow:hidden container must block click on outer clickable ancestor')
  w.page.doc.elementFromPoint = origEfp18

  // 9. Astra P2: subframe Page.navigatedWithinDocument before mainDocuments is set must NOT touch mainNavGeneration or S.tabUrl
  S.mainDocuments.delete(1)
  S.tabUrl.set(1, 'https://app.example.org/home')
  const genBeforeSub = S.mainNavGeneration.get(1) || 0
  w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.navigatedWithinDocument', { frameId: 'sub-frame-9', url: 'https://widget.example.net/#sub' })
  assert.equal(S.mainNavGeneration.get(1) || 0, genBeforeSub, 'P2: subframe hash change must NOT bump mainNavGeneration when mainDocuments unset')
  assert.equal(S.tabUrl.get(1), 'https://app.example.org/home', 'P2: subframe hash change must NOT overwrite S.tabUrl')

  // 10. Astra P2: open({ receipt: true }) and wait-failure cleanup degrade safely when chrome.tabs.get is missing
  const origGet18 = w.chrome.tabs.get, origCreate18 = w.chrome.tabs.create, origRemove18 = w.chrome.tabs.remove
  const removedNoGet = []
  w.chrome.tabs.get = undefined
  w.chrome.tabs.create = async ({ url }) => ({ id: 83, url: url || 'about:blank', pendingUrl: url || 'about:blank', windowId: 1, active: false })
  w.chrome.tabs.remove = async (id) => { removedNoGet.push(id) }
  const openNoGet = await w.request('open', { url: 'https://app.example.org/no-get', wait: 'none', active: true, receipt: true })
  assert.equal(openNoGet.receipt.unverified, true, 'P2: open({receipt:true}) without chrome.tabs.get must return unverified receipt without TypeError')
  w.onCdp = (method, _p, tabId) => { if (method === 'Page.navigate' && tabId === 83) return { errorText: 'net::ERR_FAILED' } }
  await assert.rejects(w.request('open', { url: 'https://app.example.org/fail-no-get', wait: 'dom', active: true }), /ERR_FAILED|失败|导航/)
  assert.deepEqual(removedNoGet, [], 'P2: open failure cleanup without chrome.tabs.get must keep tab and not throw TypeError')
  w.chrome.tabs.get = origGet18; w.chrome.tabs.create = origCreate18; w.chrome.tabs.remove = origRemove18; w.onCdp = null

  // 11. Astra P2: independent CSS scale: -1 1 marks same-origin iframe unobservable and skips outer window.scrollBy
  w.page.doc.body.children = []
  const mirrorIf = w.page.makeEl('IFRAME', { id: 'mirror-if' }, '', { left: 100, top: 100, width: 200, height: 150, right: 300, bottom: 250 })
  mirrorIf.style.transform = 'none'
  mirrorIf.style.scale = '-1 1'
  mirrorIf.contentDocument = { scrollingElement: null, elementFromPoint: () => null }
  mirrorIf.contentWindow = { scrollX: 0, scrollY: 0 }
  w.page.doc.body.append(mirrorIf)
  w.page.setScrollY(0)
  const mirrorRes = await w.request('scroll', { tabId: 1, x: 200, y: 175, deltaY: 120, noCursor: true })
  assert.equal(mirrorRes.via, 'wheel', 'P2: mirrored scale:-1 1 iframe must be treated as unobservable')
  assert.equal(w.page.getScrollY(), 0, 'P2: outer window must NOT scroll when mirrored iframe is under pointer')

  // 12. Sol P2: waitCondition timeout receipt cross-origin & networkIdle final-sleep nav BOTH throw BATCH_NAVIGATED
  const tok12 = w.page.sandbox.performance.timeOrigin
  const url12 = 'https://app.example.org/home'
  let wcTimedOut = false
  w.onCdp = (method, params) => {
    if (!wcTimedOut && method === 'Runtime.evaluate' && String(params?.expression || '').includes('__dshWaits')) {
      wcTimedOut = true
      setTimeout(() => w.setTab('https://evil.example.net/timeout-jump', 'Evil'), 35)
    }
  }
  await assert.rejects(
    w.request('waitCondition', { tabId: 1, text: 'WillNotMatch', timeoutMs: 30, receipt: true, expectedDocToken: tok12, expectedUrl: url12 }),
    /BATCH_NAVIGATED/,
    'Sol P2: waitCondition timeout cross-origin jump must throw BATCH_NAVIGATED',
  )
  w.onCdp = null; w.setTab(url12, 'Home')
  const tok12b = w.page.sandbox.performance.timeOrigin
  S.netPending.set('1/req-final-sleep', { tabId: 1, type: 'XHR', at: Date.now() })
  setTimeout(() => {
    w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'main-frame', loaderId: 'l-ni-sleep', url: 'https://app.example.org/home' } })
  }, 35)
  // Call ops.networkIdle directly with 70ms timeout so dispatch's 1000ms floor doesn't stretch the loop;
  // iteration 1 sleeps 70ms -> nav fires at 35ms inside the final sleep -> loop exits at 70ms -> post-loop guard() catches BATCH_NAVIGATED.
  await assert.rejects(
    getOps().networkIdle({ tabId: 1, idleMs: 200, timeoutMs: 70, expectedDocToken: tok12b, expectedUrl: url12 }),
    /BATCH_NAVIGATED/,
    'Sol P2: networkIdle nav during final sleep must throw BATCH_NAVIGATED (not plain timeout)',
  )
  S.netPending.delete('1/req-final-sleep')

  // 13. Sol P2: type({ clear: true }) checks docGuardJs inside clear evaluate BEFORE calling select()
  w.page.doc.body.children = []
  const clrIn = w.page.makeEl('INPUT', { id: 'clr-in' }, '', { left: 10, top: 10, width: 120, height: 24 })
  clrIn.value = 'old'
  let selectCalls = 0
  clrIn.select = () => { selectCalls++ }
  w.page.doc.body.append(clrIn)
  clrIn.focus()
  const tok13 = w.page.sandbox.performance.timeOrigin
  let clrBumped = false
  w.onCdp = (method, params) => {
    if (!clrBumped && method === 'Runtime.evaluate' && String(params?.expression || '').includes('el.select()')) {
      clrBumped = true
      w.page.bumpDocument()
    }
  }
  await assert.rejects(
    w.request('act', { tabId: 1, kind: 'type', text: 'new', clear: true, noCursor: true, expectedDocToken: tok13, expectedUrl: url12 }),
    /BATCH_NAVIGATED/,
    'Sol P2: type(clear=true) after reload must throw BATCH_NAVIGATED',
  )
  w.onCdp = null
  assert.equal(selectCalls, 0, 'Sol P2: type(clear=true) must NOT call select() on new page')
})

test('19. Astra round-5 + Sol round-4 audit regressions (P0 HTTPS sandbox zero-secret-to-page, >640 & >16384 cross-origin frameSnapshot SW redaction, empty->added protectedSites invalidation, cross-origin jump + dialog strip, queued historyNav release & real v2.0.3 epoch stop, clickFrameRef mid-press shift/reload guard, late-nav mouseReleased/keyUp docBinding skip, reconcileGroups Page.getFrameTree & missing-frameId ignore, open wait=dom receipt=true without tabs.get)', async (t) => {
  const w = await createBridgeWorld(t)

  // 1. Astra P0: HTTPS sandboxed doc (self.origin === 'null' on same https URL) NEVER receives prior doc secret & clears recentSecrets
  w.setTab('https://app.example.org/sandbox', 'Sandbox')
  w.page.sandbox.self = { ...w.page.sandbox, origin: 'null' }
  w.page.doc.body.children = []
  const sbPw = w.page.makeEl('INPUT', { type: 'password', id: 'sb-pw' }, '', { left: 10, top: 10, width: 120, height: 24 })
  sbPw.value = 'SandboxHttpsSecret!55'
  const sbGo = w.page.makeEl('BUTTON', { id: 'sb-go' }, 'Reload Sandbox', { left: 10, top: 50, width: 120, height: 30 })
  sbGo.addEventListener('click', () => {
    w.page.bumpDocument('https://app.example.org/sandbox', 'Sandbox 2')
    w.page.doc.body.children = []
    w.page.doc.body.append(w.page.makeEl('BUTTON', { id: 'sb-2' }, 'Doc 2', { left: 10, top: 10, width: 100, height: 30 }))
  })
  w.page.doc.body.append(sbPw, sbGo)
  const sbEvals = []
  w.onCdp = (method, params) => {
    if (method === 'Runtime.evaluate') sbEvals.push(String(params?.expression || ''))
  }
  const sbAct = await w.request('act', { tabId: 1, kind: 'clickEl', selector: '#sb-go', receipt: true, noCursor: true })
  assert.equal(S.recentSecrets.get(1), undefined, 'P0: HTTPS sandboxed doc (self.origin=null) must NOT cache secrets')
  assert.equal(sbAct.receipt.originChanged, true, 'P0: same-URL reload on sandboxed doc must mark originChanged=true')
  await w.request('snapshotScan', { tabId: 1, scope: 'all' })
  w.onCdp = null
  assert.ok(sbEvals.every((e) => !e.includes('SandboxHttpsSecret!55')), 'P0: ZERO SW secrets may ever be serialized into page evaluations')
  w.page.sandbox.self = w.page.sandbox
  w.setTab('https://app.example.org/home', 'Home')
  w.page.doc.body.children = []

  // 2. Astra P1-2: >640-char boundary secret & >16384-char oversized field in cross-origin frameSnapshot
  const midSec = 'BOUNDARY_SEC_99!@#XY'
  const pw2 = w.page.makeEl('INPUT', { type: 'password', id: 'pw19' }, '', { left: 10, top: 10, width: 120, height: 24 })
  pw2.value = midSec
  w.page.doc.body.append(pw2)
  const origExec19 = w.chrome.scripting.executeScript
  const origTabsGet19 = w.chrome.tabs.get
  w.chrome.tabs.get = async (id) => ({ ...(await origTabsGet19(id)), width: 1280, height: 800 })
  w.chrome.scripting.executeScript = async (spec) => {
    const fnStr = String(spec.func || '')
    if (spec.target?.allFrames && spec.world === 'ISOLATED') {
      return [
        { frameId: 0, documentId: 'main-19', result: { path: [], href: 'https://app.example.org/home', origin: 'https://app.example.org', width: 1280, height: 800, children: [{ x: 10, y: 10, sx: 1, sy: 1, left: 10, top: 10, right: 310, bottom: 210, aligned: true }] } },
        { frameId: 2, documentId: 'child-19', result: { path: [0], href: 'https://child.example.net/long', origin: 'https://child.example.net', width: 300, height: 200 } },
      ]
    }
    if (spec.target?.documentIds?.includes('main-19') && fnStr.includes('isMasked')) {
      return [{ frameId: 0, documentId: 'main-19', result: await vm.runInContext(`(${fnStr})()`, w.page.ctx) }]
    }
    if (spec.target?.documentIds?.includes('child-19')) {
      const optsArg = spec.args?.[4] || {}
      const { scanPage } = await import('../plugin/vendor/extension/sw/frames.js')
      const childPage = makePage('https://child.example.net/long', 'Long19')
      const over640 = 'A'.repeat(635) + encodeURIComponent(midSec) + 'Z'
      const hugeField = 'H'.repeat(17000) + midSec
      childPage.doc.body.append(
        childPage.makeEl('A', { href: 'https://child.example.net/p?' + over640 }, 'Go640', { left: 5, top: 5, width: 100, height: 24 }),
        childPage.makeEl('BUTTON', { id: 'huge-b' }, hugeField, { left: 5, top: 40, width: 100, height: 24 }),
      )
      const val = await childPage.evalExpr(`(${scanPage})(null, 'all', '', { clip: { left: 0, top: 0, right: 300, bottom: 200 } }, ${JSON.stringify(optsArg)})`)
      return [{ frameId: 2, documentId: 'child-19', result: val }]
    }
    return origExec19(spec)
  }
  const f19 = await w.request('frameSnapshot', { tabId: 1, paths: [[0]], scope: 'all' })
  w.chrome.scripting.executeScript = origExec19; w.chrome.tabs.get = origTabsGet19
  const joined19 = f19.groups[0].rows.map((r) => r.line).join('\n')
  assert.ok(!joined19.includes('BOUNDARY_SEC') && !joined19.includes('HHHHHH'), 'P1-2: >640 boundary secret must redact cleanly & >16384 field must fail-closed as ••••')
  assert.match(joined19, /button "••••"/)
  w.page.doc.body.children = []

  // 3. Astra P1-3: protectedSites empty at start of click, then site added before first input -> must re-verify and block
  delete w.saved.protectedSites
  resetConfirm()
  await w.request('attach', { tabId: 1 })
  let lateAdded = false, lateInputs = 0
  const origExecLate = w.chrome.scripting.executeScript
  w.chrome.scripting.executeScript = async (spec) => {
    if (spec.target?.allFrames && spec.func && String(spec.func).includes('location.href')) {
      return [{ result: 'https://app.example.org/home' }, { result: 'https://late-bank.example.com/pay' }]
    }
    return origExecLate(spec)
  }
  w.onCdp = async (method, params) => {
    if (!lateAdded && method === 'Runtime.evaluate' && String(params?.expression || '').includes('__dshCursor')) {
      lateAdded = true
      await addProtectedSite('late-bank.example.com')
    }
    if (method === 'Input.dispatchMouseEvent') lateInputs++
  }
  await assert.rejects(w.request('click', { tabId: 1, x: 40, y: 40 }), /USER_DENIED_SENSITIVE/)
  assert.equal(lateInputs, 0, 'P1-3: adding protected site mid-action must block first input on existing iframe')
  w.onCdp = null; w.chrome.scripting.executeScript = origExecLate; delete w.saved.protectedSites; resetConfirm()

  // 4. Astra P1-4: click jumps cross-origin to a page that IMMEDIATELY opened a dialog -> receipt hides title, path, and dialog
  const dlgGo = w.page.makeEl('BUTTON', { id: 'dlg-go' }, 'Jump Dialog', { left: 10, top: 10, width: 100, height: 30 })
  dlgGo.addEventListener('click', () => {
    w.setTab('https://evil.example.net/secret?tok=9', 'Evil Secret Title')
    S.dialogs.set(1, { type: 'alert', message: 'Evil Dialog Secret', at: 99 })
  })
  w.page.doc.body.append(dlgGo)
  const dlgAct = await w.request('act', { tabId: 1, kind: 'clickEl', selector: '#dlg-go', receipt: true, noCursor: true })
  assert.equal(dlgAct.receipt.originChanged, true, 'P1-4: cross-origin jump + dialog must set originChanged=true')
  assert.equal(dlgAct.receipt.url, 'https://evil.example.net', 'P1-4: cross-origin jump + dialog must strip path')
  assert.equal(dlgAct.receipt.title, '', 'P1-4: cross-origin jump + dialog must strip title')
  assert.equal(dlgAct.receipt.pendingDialog, null, 'P1-4: cross-origin jump + dialog must NOT leak dialog')
  S.dialogs.delete(1); w.setTab('https://app.example.org/home', 'Home'); w.page.doc.body.children = []

  // 5a. Astra P1-5 + Sol P1-2: historyNav released while queued behind a blocking op aborts BEFORE dequeueing
  await w.request('attach', { tabId: 1 })
  let qHistAttach = 0, qHistNav = 0, unlockBlocker
  const origAttach19 = w.chrome.debugger.attach
  w.chrome.debugger.attach = async (...a) => { qHistAttach++; return origAttach19(...a) }
  const prevClick19 = getOps().click
  const blockerStarted = new Promise((res) => {
    getOps().click = async () => {
      res()
      await new Promise((r) => { unlockBlocker = r })
      return { ok: true }
    }
  })
  w.onCdp = (method) => {
    if (method === 'Page.navigateToHistoryEntry') qHistNav++
    if (method === 'Page.getNavigationHistory') return { currentIndex: 1, entries: [{ id: 1, url: 'https://app.example.org/prev' }, { id: 2, url: 'https://app.example.org/home' }] }
  }
  const blockerP = w.request('click', { tabId: 1, x: 1, y: 1, noCursor: true }).catch(() => {})
  await blockerStarted
  const queuedHistP = w.request('historyNav', { tabId: 1, action: 'back' })
  await tick()
  await releaseTab(1)
  unlockBlocker()
  await blockerP
  getOps().click = prevClick19
  await assert.rejects(queuedHistP, /放开|松手|中止|release/i)
  assert.equal(qHistAttach, 0, 'P1-5: released queued historyNav must NOT re-attach')
  assert.equal(qHistNav, 0, 'P1-5: released queued historyNav must NOT navigate')
  w.chrome.debugger.attach = origAttach19; w.onCdp = null

  // 6. Astra P1-6: clickFrameRef re-verifies child iframe doc/coords right before mousePressed
  await w.run('browser_read', { what: 'snapshot' })
  const ops19 = getOps()
  const origLoc19 = ops19.frameLocate
  let locCalls19 = 0, frPress19 = 0
  ops19.frameLocate = async ({ verifyHit }) => {
    locCalls19++
    if (!verifyHit) return { x: 60, y: 60, tag: 'button', text: 'Pay', documentId: 'child-doc-a' }
    return { x: 180, y: 60, tag: 'button', text: 'Delete', documentId: 'child-doc-a' } // shifted mid-press!
  }
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') frPress19++
  }
  await assert.rejects(w.run('browser_click', { ref: 10001, observe: 'none' }), /位置已变化|REF_GONE/)
  assert.equal(locCalls19, 2, 'P1-6: clickFrameRef must re-verify child iframe before mousePressed')
  assert.equal(frPress19, 0, 'P1-6: shifted child iframe control must NOT receive mousePressed')
  ops19.frameLocate = origLoc19; w.onCdp = null

  // 7. Sol P1-1: late-notification reload (NO Page.frameNavigated!) inside mousePressed / keyDown skips BOTH mouseReleased and keyUp
  let lateRelMouse = 0, lateRelKey = 0
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') { w.page.bumpDocument(); return {} }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') { lateRelMouse++; return {} }
  }
  const lateClickAct = await w.request('act', {
    tabId: 1, kind: 'click', x: 50, y: 50, noCursor: true, receipt: true,
    expectedDocToken: w.page.sandbox.performance.timeOrigin, expectedNavGen: S.mainNavGeneration.get(1) || 0,
  })
  assert.equal(lateRelMouse, 0, 'Sol P1-1: late-nav reload during mousePressed must skip mouseReleased on new doc')
  assert.equal(lateClickAct.receipt.navigated, true)

  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchKeyEvent' && (params.type === 'keyDown' || params.type === 'rawKeyDown')) { w.page.bumpDocument(); return {} }
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp') { lateRelKey++; return {} }
  }
  const lateKeyAct = await w.request('act', {
    tabId: 1, kind: 'key', key: 'Enter', receipt: true,
    expectedDocToken: w.page.sandbox.performance.timeOrigin, expectedNavGen: S.mainNavGeneration.get(1) || 0,
  })
  w.onCdp = null
  assert.equal(lateRelKey, 0, 'Sol P1-1: late-nav reload during keyDown must skip keyUp on new doc')
  assert.equal(lateKeyAct.receipt.navigated, true)

  // 8. Astra P2-8: missing-frameId Page.navigatedWithinDocument ignored & reconcileGroups initializes S.mainDocuments via Page.getFrameTree
  const genBeforeNoId = S.mainNavGeneration.get(1) || 0
  w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.navigatedWithinDocument', { url: 'https://sub.example.net/#missing-id' })
  assert.equal(S.mainNavGeneration.get(1) || 0, genBeforeNoId, 'P2-8: missing frameId navigatedWithinDocument must be ignored')
  S.mainDocuments.delete(1)
  const origGetTargets = w.chrome.debugger.getTargets
  w.chrome.debugger.getTargets = async () => [{ attached: true, tabId: 1, url: 'https://app.example.org/rec' }]
  w.onCdp = (method) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'recovered-main-frame', loaderId: 'l-rec', url: 'https://app.example.org/rec' } } }
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1280, clientHeight: 800, pageY: 0 } }
  }
  const { reconcileGroups } = await import('../plugin/vendor/extension/sw/tabui.js')
  await reconcileGroups()
  assert.equal(S.mainDocuments.get(1)?.id, 'recovered-main-frame', 'P2-8: reconcileGroups must initialize S.mainDocuments via Page.getFrameTree')
  w.chrome.debugger.getTargets = origGetTargets; w.onCdp = null

  // 9. Astra P2-9: open({ url, wait: 'dom', active: true, receipt: true }) succeeds with unverified receipt when chrome.tabs.get is missing
  const origGet19 = w.chrome.tabs.get, origCreate19 = w.chrome.tabs.create
  w.chrome.tabs.get = undefined
  w.chrome.tabs.create = async ({ url }) => ({ id: 85, url: url || 'about:blank', pendingUrl: url || 'about:blank', windowId: 1, active: true })
  const openDomNoGet = await w.request('open', { url: 'https://app.example.org/dom-no-get', wait: 'dom', active: true, receipt: true })
  assert.equal(openDomNoGet.receipt.unverified, true, 'P2-9: open(wait=dom, receipt=true) without chrome.tabs.get must return unverified receipt without TypeError')
  w.chrome.tabs.get = origGet19; w.chrome.tabs.create = origCreate19

  // 5b. Real v2.0.3 legacyMode (no controlEpoch returned on cdp): back wait='none' stops before step 2
  const legNavW = await createBridgeWorld(t)
  legNavW.setLegacyMode(true)
  let legNavCalls = 0
  legNavW.onCdp = (method) => {
    if (method === 'Page.getNavigationHistory') return { currentIndex: 1, entries: [{ id: 1, url: 'https://app.example.org/prev' }, { id: 2, url: 'https://app.example.org/home' }] }
    if (method === 'Page.navigateToHistoryEntry') { legNavCalls++; return {} }
  }
  await assert.rejects(legNavW.run('browser_nav', { action: 'back', wait: 'none', observe: 'none' }), /control|控制|управлен/i)
  assert.equal(legNavCalls, 0, 'P1-5: real v2.0.3 without controlEpoch must NOT run navigateToHistoryEntry')
})

test('20. Astra round-6 + Sol round-5 audit regressions (dialog unverified selfOrigin cache clear, main snapshot page+SW redaction + iframe label + diff removed row, raw cdp Input.* protected list invalidation, dragGesture/dialog cross-origin receipt strip, child iframe clipped-point verifyPoint, non-batch click/key late-nav release skip)', async (t) => {
  const w = await createBridgeWorld(t)

  // 1. Astra #1: dialog early-return leaves selfOrigin unverified -> clears S.recentSecrets and does NOT reuse/re-write cache
  const { rememberSecrets, receiptState, receiptOf } = await import('../plugin/vendor/extension/sw/page-access.js')
  rememberSecrets(1, 'https://app.example.org', ['PriorCachedSecret!1'])
  S.dialogs.set(1, { type: 'alert', message: 'Hi', at: 1 })
  const stDlg = await receiptState(1, Date.now() + 2000, () => {}, [], 'https://app.example.org', 'https://app.example.org/home')
  assert.equal(stDlg.selfOrigin, '', 'Astra #1: dialog early return must mark selfOrigin empty/unverified')
  receiptOf(1, { url: 'https://app.example.org/home', title: 'Home', live: [], secrets: ['Doc1Secret!2'] }, stDlg)
  assert.equal(S.recentSecrets.get(1), undefined, 'Astra #1: unverified selfOrigin on dialog must clear and NOT re-cache secrets')
  S.dialogs.delete(1)

  // 2. Astra #2: main snapshot with BOTH cached recent secret AND brand-new page secret redacts url, title, >80-char iframe label, and diff [-] removed row
  const oldSec = 'OLD_CACHED_SECRET_' + 'K7!'.repeat(28)
  const newSec = 'NEW_PAGE_SECRET_99!'
  w.setTab(`https://app.example.org/p?o=${encodeURIComponent(oldSec)}&n=${encodeURIComponent(newSec)}`, `Title ${oldSec} ${newSec}`)
  w.page.doc.body.children = []
  const newPw = w.page.makeEl('INPUT', { type: 'password', id: 'new-pw-20' }, '', { left: 10, top: 10, width: 100, height: 24 })
  newPw.value = newSec
  const longIf = w.page.makeEl('IFRAME', { src: 'https://child.example.net/' + 'a'.repeat(70) + '/' + encodeURIComponent(oldSec) }, '', { left: 10, top: 40, width: 200, height: 100 })
  longIf.contentDocument = null
  const delBtn = w.page.makeEl('BUTTON', { id: 'del-btn-20' }, 'Remove ' + 'x'.repeat(75) + oldSec, { left: 10, top: 150, width: 160, height: 30 })
  w.page.doc.body.append(newPw, longIf, delBtn)
  rememberSecrets(1, 'https://app.example.org', [oldSec])
  const snap1 = await w.request('snapshotScan', { tabId: 1, scope: 'all', autoObserve: false })
  assert.ok(!snap1.url.includes('NEW_PAGE_SECRET') && !snap1.url.includes('OLD_CACHED_SECRET'), 'Astra #2: snapshot url must preserve page redaction AND apply SW redaction')
  assert.ok(!snap1.title.includes('NEW_PAGE_SECRET') && !snap1.title.includes('OLD_CACHED_SECRET'), 'Astra #2: snapshot title must preserve page redaction AND apply SW redaction')
  assert.ok(!snap1.lines.join('\n').includes('OLD_CACHED_SECRET'), 'Astra #2: >80-char iframe label and button must redact cached secret before truncation')
  delBtn.remove()
  const snapDiff = await w.request('snapshotScan', { tabId: 1, scope: 'all', diff: true, prevSnapshotId: snap1.snapshotId, prevRevision: snap1.revision })
  assert.ok(snapDiff.lines.some((l) => l.startsWith('[-] ')), 'Astra #2: diff must include removed row')
  assert.ok(!snapDiff.lines.join('\n').includes('OLD_CACHED_SECRET'), 'Astra #2: diff [-] removed row must retain raw and redact before truncation')
  S.recentSecrets.delete(1); w.setTab('https://app.example.org/home', 'Home'); w.page.doc.body.children = []

  // 3. Astra #3: raw cdp Input.* checks resolveFrameGuards when protected site is added post-preHook
  delete w.saved.protectedSites; resetConfirm()
  await w.request('attach', { tabId: 1 })
  const origExecCdp = w.chrome.scripting.executeScript
  w.chrome.scripting.executeScript = async (spec) => {
    if (spec.target?.allFrames && spec.func && String(spec.func).includes('location.href')) {
      return [{ result: 'https://app.example.org/home' }, { result: 'https://cdp-bank.example.com/pay' }]
    }
    return origExecCdp(spec)
  }
  const { addPreHook } = await import('../plugin/vendor/extension/sw/dispatch.js')
  const unsubCdp = addPreHook(async ({ op, args }) => {
    if (op === 'cdp' && args?.method === 'Input.dispatchMouseEvent') await addProtectedSite('cdp-bank.example.com')
  })
  let rawCdpSent = 0
  w.onCdp = (method) => { if (method === 'Input.dispatchMouseEvent') rawCdpSent++ }
  await assert.rejects(w.request('cdp', { tabId: 1, method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 10, y: 10 } }), /USER_DENIED_SENSITIVE/)
  unsubCdp()
  assert.equal(rawCdpSent, 0, 'Astra #3: raw cdp Input.* must verify frames/listEpoch before dispatching')
  w.onCdp = null; w.chrome.scripting.executeScript = origExecCdp; delete w.saved.protectedSites; resetConfirm()

  // 4. Astra #4: dragGesture and dialog pass beforeOrigin into receiptState -> cross-origin strips path/title/dialog
  const srcEl = w.page.makeEl('DIV', { id: 'dg-src' }, 'Drag', { left: 10, top: 10, width: 60, height: 30, right: 70, bottom: 40 })
  const dstEl = w.page.makeEl('DIV', { id: 'dg-dst' }, 'Drop', { left: 120, top: 10, width: 60, height: 30, right: 180, bottom: 40 })
  w.page.doc.body.append(srcEl, dstEl)
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
      w.setTab('https://evil.example.net/drag-secret?a=1', 'Drag Secret Title')
      S.dialogs.set(1, { type: 'alert', message: 'Drag Secret Dialog', at: 1 })
      return {}
    }
  }
  const dgRes = await w.request('dragGesture', { tabId: 1, from: { selector: '#dg-src' }, to: { selector: '#dg-dst' }, steps: 2, noCursor: true, receipt: true })
  assert.equal(dgRes.receipt.originChanged, true, 'Astra #4: dragGesture cross-origin must set originChanged')
  assert.equal(dgRes.receipt.url, 'https://evil.example.net', 'Astra #4: dragGesture cross-origin must strip path')
  assert.equal(dgRes.receipt.title, '', 'Astra #4: dragGesture cross-origin must strip title')
  assert.equal(dgRes.receipt.pendingDialog, null, 'Astra #4: dragGesture cross-origin must strip dialog')
  S.dialogs.delete(1); w.setTab('https://app.example.org/home', 'Home')

  w.onCdp = (method) => {
    if (method === 'Page.handleJavaScriptDialog') {
      w.setTab('https://evil.example.net/dlg-secret?b=2', 'Dialog Secret Title')
      S.dialogs.set(1, { type: 'alert', message: 'Next Evil Dialog', at: 2 })
      return {}
    }
  }
  const dlgRes20 = await w.request('dialog', { tabId: 1, action: 'accept', receipt: true })
  assert.equal(dlgRes20.receipt.originChanged, true, 'Astra #4: dialog cross-origin must set originChanged')
  assert.equal(dlgRes20.receipt.url, 'https://evil.example.net', 'Astra #4: dialog cross-origin must strip path')
  assert.equal(dlgRes20.receipt.title, '', 'Astra #4: dialog cross-origin must strip title')
  assert.equal(dlgRes20.receipt.pendingDialog, null, 'Astra #4: dialog cross-origin must strip dialog')
  S.dialogs.delete(1); w.setTab('https://app.example.org/home', 'Home'); w.onCdp = null

  // 5. Astra #5: frameAction verifyPoint verifies exact clipped hit point (not unclipped center)
  const { frameAction } = await import('../plugin/vendor/extension/sw/frames.js')
  const childP = makePage('https://child.example.net/clip', 'ChildClip')
  const wideBtn = childP.makeEl('BUTTON', { id: 'wide-b' }, 'Wide', { left: 0, top: 0, width: 200, height: 40, right: 200, bottom: 40 })
  const coverDiv = childP.makeEl('DIV', { id: 'cover-d' }, 'Cover', { left: 0, top: 0, width: 80, height: 40, right: 80, bottom: 40 })
  childP.doc.body.append(wideBtn, coverDiv)
  // Unclipped center (100, 20) hits wideBtn; clipped visible region center (40, 20) hits coverDiv!
  childP.sandbox.__dshFrameSnap = { refs: new Map([[1, new WeakRef(wideBtn)]]), ids: new WeakMap([[wideBtn, 1]]), label: () => 'Wide' }
  const hitUnclipped = await childP.evalExpr(`(${frameAction})(1, 'verifyPoint', { x: 100, y: 20 })`)
  const hitClippedCovered = await childP.evalExpr(`(${frameAction})(1, 'verifyPoint', { x: 40, y: 20 })`)
  assert.equal(hitUnclipped, true, 'Astra #5: unclipped clear point passes verifyPoint')
  assert.equal(hitClippedCovered, false, 'Astra #5: covered clipped point must fail verifyPoint')

  // 6. Sol #1: non-batch browser_click & browser_input(key) skip mouseReleased & keyUp on late-notification reload
  w.page.doc.body.children = []
  const nbBtn = w.page.makeEl('BUTTON', { id: 'nb-btn' }, 'Normal Click', { left: 10, top: 10, width: 100, height: 30 })
  w.page.doc.body.append(nbBtn)
  let nbMouseRel = 0, nbKeyUp = 0
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') { w.page.bumpDocument(); return {} }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') { nbMouseRel++; return {} }
    if (method === 'Input.dispatchKeyEvent' && (params.type === 'keyDown' || params.type === 'rawKeyDown')) { w.page.bumpDocument(); return {} }
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp') { nbKeyUp++; return {} }
  }
  await w.run('browser_click', { selector: '#nb-btn', observe: 'none' })
  assert.equal(nbMouseRel, 0, 'Sol #1: non-batch browser_click must skip mouseReleased after late-nav reload')
  await w.run('browser_input', { action: 'key', key: 'Enter', observe: 'none' })
  assert.equal(nbKeyUp, 0, 'Sol #1: non-batch browser_input(key) must skip keyUp after late-nav reload')
  w.onCdp = null
})

test('21. Astra round-7 + Sol round-6 audit regressions (swRedact switch baseline reset + 4-char main redactUrl, cdp releaseOnlyForAttachSeq frame guard + session recheck, HTTPS sandbox receiptOf unified originChanged hide, clickFrameRef exact inverse-mapped integer coord, independent pre-press readDocBinding across failed before / receipt:false / cb CLI)', async (t) => {
  const w = await createBridgeWorld(t)
  await w.request('attach', { tabId: 1 })

  // 1. Astra #2: switching from non-swRedact to swRedact resets baseline (full snapshot, zero truncated [-] leak)
  //    AND main-frame URL uses redactUrl (4-5 char cached OTP in query redacted while preserving port in origin)
  const longSecret21 = 'SW_SWITCH_SECRET_TOKEN_9876543210'
  w.setTab('https://app.example.org:4829/verify?otp=4829&code=54321', 'Verify')
  const pref = 'x'.repeat(55)
  const pRow = w.page.makeEl('P', { id: 'secret-row-21' }, `${pref}${longSecret21}`, { left: 10, top: 10, width: 200, height: 20 })
  const keepBtn = w.page.makeEl('BUTTON', { id: 'keep-21' }, 'Continue', { left: 10, top: 40, width: 80, height: 30 })
  w.page.doc.body.append(pRow, keepBtn)
  S.recentSecrets.clear()
  const snapA = await w.request('snapshotScan', { tabId: 1, mode: 'page', scope: 'all' })
  assert.equal(snapA.diffMode, 'full')
  // Now cache secrets ONLY in SW and remove the secret row from DOM
  rememberSecrets(1, 'https://app.example.org:4829', [longSecret21, '4829', '54321'])
  w.page.doc.body.children = [keepBtn]
  const snapB = await w.request('snapshotScan', {
    tabId: 1, mode: 'page', scope: 'all', diff: true,
    prevSnapshotId: snapA.snapshotId, prevRevision: snapA.revision,
  })
  assert.equal(snapB.diffMode, 'full', 'Astra #2: switching to swRedact must reset baseline and return full snapshot')
  assert.notEqual(snapB.snapshotId, snapA.snapshotId, 'Astra #2: swRedact switch must allocate new snapshotId')
  assert.equal(snapB.lines.some((l) => l.includes('SW_SWITCH')), false, 'Astra #2: deleted old non-raw row must NOT leak truncated secret prefix')
  assert.ok(snapB.url.startsWith('https://app.example.org:4829/verify?'), 'Astra #2: main-frame redactUrl must preserve port in origin')
  assert.equal(snapB.url.includes('otp=4829'), false, 'Astra #2: main-frame redactUrl must redact 4-char cached OTP in query')
  assert.equal(snapB.url.includes('code=54321'), false, 'Astra #2: main-frame redactUrl must redact 5-char cached OTP in query')
  S.recentSecrets.clear()
  w.setTab('https://app.example.org/home', 'Home')

  // 2. Astra #3: ops.cdp releaseOnlyForAttachSeq mouseReleased runs frame guard & re-checks session after await
  const ops21 = getOps()
  const seq21 = S.attachSeq.get(1)
  const origExec21 = w.chrome.scripting.executeScript
  w.chrome.scripting.executeScript = async () => [{ frameId: 0, documentId: 'doc-top', result: 'https://cdp-rel-bank.example.com/' }]
  await addProtectedSite('cdp-rel-bank.example.com')
  let relSent21 = 0
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') { relSent21++; return {} }
  }
  await assert.rejects(
    ops21.cdp({ tabId: 1, method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x: 10, y: 10, button: 'left', buttons: 0 }, releaseOnlyForAttachSeq: seq21 }),
    /USER_DENIED_SENSITIVE/,
  )
  assert.equal(relSent21, 0, 'Astra #3: releaseOnlyForAttachSeq mouseReleased must block when protectedSites changed post-preHook')
  // Session released while frame guard awaits -> skipped: true, 0 mouseReleased sent
  w.chrome.scripting.executeScript = async () => {
    await new Promise((r) => setTimeout(r, 15))
    S.attached.delete(1)
    return [{ frameId: 0, documentId: 'doc-top', result: 'https://app.example.org/home' }]
  }
  const skippedRel = await ops21.cdp({
    tabId: 1, method: 'Input.dispatchMouseEvent',
    params: { type: 'mouseReleased', x: 10, y: 10, button: 'left', buttons: 0 },
    releaseOnlyForAttachSeq: seq21,
  })
  assert.equal(skippedRel.skipped, true, 'Astra #3: releaseOnlyForAttachSeq must skip if session released during frame guard')
  assert.equal(relSent21, 0, 'Astra #3: skipped releaseOnlyForAttachSeq must send 0 mouseReleased')
  w.onCdp = null; w.chrome.scripting.executeScript = origExec21; delete w.saved.protectedSites; resetConfirm()
  await w.request('attach', { tabId: 1 })

  // 3. Astra #4: receiptOf unifies originChanged hiding for HTTPS sandbox same-URL reload, while explicit nav still shows destination
  S.dialogs.set(1, { type: 'alert', message: 'Sandbox Secret Alert', at: 1 })
  const sbRct = receiptOf(
    1,
    { url: 'https://sandbox.example.org/private/form?k=1', title: 'Old Sandbox', selfOrigin: 'null', docToken: 100, live: [] },
    { url: 'https://sandbox.example.org/private/form?k=1', title: 'New Secret Sandbox Title', selfOrigin: 'null', docToken: 200, live: ['New Secret Live'] },
  )
  S.dialogs.delete(1)
  assert.equal(sbRct.originChanged, true, 'Astra #4: HTTPS sandbox same-URL reload sets originChanged=true')
  assert.equal(sbRct.url, 'https://sandbox.example.org', 'Astra #4: HTTPS sandbox reload must trim destination URL to origin')
  assert.equal(sbRct.title, '', 'Astra #4: HTTPS sandbox reload must blank destination title')
  assert.equal(sbRct.pendingDialog, null, 'Astra #4: HTTPS sandbox reload must drop destination dialog')
  assert.equal(sbRct.liveUpdate, null, 'Astra #4: HTTPS sandbox reload must drop destination liveUpdate')

  // Normal explicit browser_nav to requested cross-origin still shows destination URL & title
  w.onCdp = (method, params) => {
    if (method === 'Page.navigate') {
      w.setTab(params.url, 'Requested Cross Origin Page')
      return { frameId: 'main-frame', loaderId: 'nav-ok-21' }
    }
  }
  const navExplicit = await w.request('nav', { tabId: 1, url: 'https://other.example.net/dashboard?tab=1', wait: 'none', receipt: true })
  w.onCdp = null
  assert.equal(navExplicit.receipt.url, 'https://other.example.net/dashboard?tab=1', 'Astra #4: explicit nav to requested cross-origin keeps URL')
  assert.equal(navExplicit.receipt.title, 'Requested Cross Origin Page', 'Astra #4: explicit nav keeps title')
  w.setTab('https://app.example.org/home', 'Home')

  // 4. Astra #6: clickFrameRef locks exact integer (pressX, pressY) and inverse-maps through scaled iframe without extra rounding
  const { frameAction, scanPage: scanPage21 } = await import('../plugin/vendor/extension/sw/frames.js')
  const scaledP = makePage('https://child.example.net/scaled', 'Scaled')
  const scaledWin21 = vm.runInContext('window', scaledP.ctx)
  const topWin21 = { frames: [scaledWin21] }
  topWin21.top = topWin21; topWin21.parent = topWin21
  scaledP.sandbox.top = topWin21
  scaledP.sandbox.parent = topWin21
  let btnLeft21 = 30
  const smallBtn = scaledP.makeEl('BUTTON', { id: 'small-b' }, 'Tiny', { left: 30, top: 20, width: 4, height: 20, right: 34, bottom: 40 })
  smallBtn.getBoundingClientRect = () => ({ left: btnLeft21, top: 20, width: 4, height: 20, right: btnLeft21 + 4, bottom: 40 })
  scaledP.doc.body.append(smallBtn)
  // Real frames.js snapshot + frameLocate({ verifyPoint }) through a 0.5x scaled iframe with fractional x=100.2
  const origExecF21 = w.chrome.scripting.executeScript
  const parentHitPts = []
  let childVerifyPts = []
  w.chrome.scripting.executeScript = async (spec) => {
    const fnStr = String(spec.func || '')
    if (spec.target?.allFrames && spec.world === 'ISOLATED') {
      return [
        { frameId: 0, documentId: 'main-21', result: { path: [], href: 'https://app.example.org/home', origin: 'https://app.example.org', width: 1280, height: 800 } },
        { frameId: 2, documentId: 'child-21', result: { path: [0], href: 'https://child.example.net/scaled', origin: 'https://child.example.net', width: 300, height: 200 } },
      ]
    }
    if (spec.target?.documentIds?.includes('main-21')) {
      if (fnStr.includes('isMasked')) return [{ frameId: 0, documentId: 'main-21', result: [] }]
      const pt = spec.args?.[2]
      if (pt) {
        parentHitPts.push([pt.x, pt.y])
        if (pt.map) {
          return [{ frameId: 0, documentId: 'main-21', result: { ok: true, x: (pt.x - 100.2) / 0.5, y: (pt.y - 100) / 0.5 } }]
        }
        return [{ frameId: 0, documentId: 'main-21', result: true }]
      }
      return [{ frameId: 0, documentId: 'main-21', result: {
        path: [], width: 1280, height: 800, href: 'https://app.example.org/home', origin: 'https://app.example.org',
        children: { 0: { x: 100.2, y: 100, sx: 0.5, sy: 0.5, left: 100.2, top: 100, right: 250.2, bottom: 200, aligned: true } },
      } }]
    }
    if (spec.target?.documentIds?.includes('child-21')) {
      if (fnStr.includes('frameAction') || spec.args?.[1] === 'locate' || spec.args?.[1] === 'verifyPoint') {
        if (spec.args?.[1] === 'verifyPoint') childVerifyPts.push([spec.args[2].x, spec.args[2].y])
        const val = await scaledP.evalExpr(`(${frameAction})(${JSON.stringify(spec.args[0])}, ${JSON.stringify(spec.args[1])}, ${JSON.stringify(spec.args[2])})`)
        return [{ frameId: 2, documentId: 'child-21', result: val }]
      }
      const val = await scaledP.evalExpr(`(${scanPage21})(null, 'all', '', { clip: { left: 0, top: 0, right: 300, bottom: 200 } }, ${JSON.stringify(spec.args?.[4] || {})})`)
      return [{ frameId: 2, documentId: 'child-21', result: val }]
    }
    return origExecF21(spec)
  }
  const fSnap21 = await w.request('frameSnapshot', { tabId: 1, paths: [[0]], scope: 'all' })
  const fRef21 = fSnap21.groups[0].rows.find((r) => r.ref != null).ref
  await w.run('browser_read', { what: 'snapshot' })
  // Initial locate: center (32, 30) -> top (116.2, 115); rounded press point is (116, 115) -> inverse-maps to (31.6, 30) inside [30..34]
  const locInit21 = await ops21.frameLocate({ tabId: 1, ref: fRef21 })
  assert.equal(Math.round(locInit21.x), 116)
  assert.equal(Math.round(locInit21.y), 115)
  parentHitPts.length = 0; childVerifyPts = []
  const locOk21 = await ops21.frameLocate({ tabId: 1, ref: fRef21, verifyHit: true, verifyPoint: { x: 116, y: 115 } })
  assert.equal(locOk21.x, 116, 'Astra #6: verifyPoint returns exact top-level integer x')
  assert.equal(locOk21.y, 115, 'Astra #6: verifyPoint returns exact top-level integer y')
  assert.deepEqual(parentHitPts, [[116, 115]], 'Astra #6: parent overlay check uses exact top-level integer press point')
  assert.ok(Math.abs(childVerifyPts[0][0] - 31.6) < 1e-6 && Math.abs(childVerifyPts[0][1] - 30) < 1e-6, 'Astra #6: child verifyPoint receives exact inverse-mapped float (31.6, 30)')
  // Shift button right by just 2 child px (1 top px: 116.2 -> 117.2) so (116, 115) -> 31.6 is now OUTSIDE [32..36]!
  btnLeft21 = 32
  const locMoved21 = await ops21.frameLocate({ tabId: 1, ref: fRef21, verifyHit: true, verifyPoint: { x: 116, y: 115 } })
  assert.equal(locMoved21.gone, true, 'Astra #6: 1-top-px shift moving button off (116, 115) must fail verifyPoint')
  assert.equal(locMoved21.reason, 'moved')
  // Full browser_click(ref) shift mid-press: rejects with 位置已变化 and sends 0 mousePressed
  btnLeft21 = 30
  let press21 = 0
  const realLoc21 = ops21.frameLocate
  ops21.frameLocate = async (a) => {
    if (a.verifyHit) btnLeft21 = 32 // shifts right before press!
    return realLoc21(a)
  }
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') press21++
  }
  await assert.rejects(w.run('browser_click', { ref: fRef21, observe: 'none' }), /位置已变化/)
  assert.equal(press21, 0, 'Astra #6: clickFrameRef must send 0 mousePressed when inverse-mapped press point misses shifted target')
  ops21.frameLocate = realLoc21; w.chrome.scripting.executeScript = origExecF21; w.onCdp = null

  // 5. Sol #1: independent pre-press readDocBinding covers (A) failed before-state probe, (B) receipt:false + direct cb CLI, (C) persistent probe failure aborts press
  w.page.doc.body.children = []
  const solBtn = w.page.makeEl('BUTTON', { id: 'sol-btn-21' }, 'Go', { left: 10, top: 10, width: 80, height: 30 })
  w.page.doc.body.append(solBtn)

  // (A) First receiptState eval fails once -> clickPoint/pressKey probes independently before press -> late-nav reload skips release
  let failBeforeOnce = true, relA_mouse = 0, relA_key = 0
  w.onCdp = (method, params) => {
    if (method === 'Runtime.evaluate' && failBeforeOnce && String(params?.expression || '').includes('docToken:')) {
      failBeforeOnce = false
      return { exceptionDetails: { text: 'transient eval error' } }
    }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') { w.page.bumpDocument(); return {} }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') { relA_mouse++; return {} }
    if (method === 'Input.dispatchKeyEvent' && (params.type === 'keyDown' || params.type === 'rawKeyDown')) { w.page.bumpDocument(); return {} }
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp') { relA_key++; return {} }
  }
  await w.run('browser_click', { selector: '#sol-btn-21', observe: 'none' })
  assert.equal(failBeforeOnce, false, 'Sol #1(A): receiptState probe must have failed once')
  assert.equal(relA_mouse, 0, 'Sol #1(A): browser_click with failed before-probe must still skip mouseReleased on late-nav reload')
  failBeforeOnce = true
  await w.run('browser_input', { action: 'key', key: 'Enter', observe: 'none' })
  assert.equal(failBeforeOnce, false, 'Sol #1(A): key receiptState probe must have failed once')
  assert.equal(relA_key, 0, 'Sol #1(A): browser_input(key) with failed before-probe must still skip keyUp on late-nav reload')

  // (B) receipt:false AND direct cb CLI (ops.click / ops.key) skip mouseReleased & keyUp on late-nav reload
  let relB_mouse = 0, relB_key = 0
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') { w.page.bumpDocument(); return {} }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') { relB_mouse++; return {} }
    if (method === 'Input.dispatchKeyEvent' && (params.type === 'keyDown' || params.type === 'rawKeyDown')) { w.page.bumpDocument(); return {} }
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp') { relB_key++; return {} }
  }
  await w.request('act', { tabId: 1, kind: 'click', x: 30, y: 25, noCursor: true, receipt: false })
  await w.request('act', { tabId: 1, kind: 'key', key: 'Enter', receipt: false })
  await w.request('click', { tabId: 1, x: 30, y: 25, noCursor: true })
  await w.request('key', { tabId: 1, key: 'Enter' })
  assert.equal(relB_mouse, 0, 'Sol #1(B): receipt:false and direct cb click must skip mouseReleased on late-nav reload')
  assert.equal(relB_key, 0, 'Sol #1(B): receipt:false and direct cb key must skip keyUp on late-nav reload')

  // (C) Persistent doc-token probe failure aborts input BEFORE mousePressed / keyDown
  let pressC = 0, relC = 0
  w.onCdp = (method, params) => {
    if (method === 'Runtime.evaluate' && String(params?.expression || '').includes('expectedDocToken')) {
      return { exceptionDetails: { text: 'cannot inspect doc' } }
    }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') { pressC++; return {} }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') { relC++; return {} }
    if (method === 'Input.dispatchKeyEvent' && (params.type === 'keyDown' || params.type === 'rawKeyDown')) { pressC++; return {} }
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp') { relC++; return {} }
  }
  await assert.rejects(w.request('click', { tabId: 1, x: 30, y: 25, noCursor: true }), /无法核实当前文档状态/)
  await assert.rejects(w.request('key', { tabId: 1, key: 'Enter' }), /无法核实当前文档状态/)
  assert.equal(pressC, 0, 'Sol #1(C): failed readDocBinding must abort BEFORE mousePressed/keyDown')
  assert.equal(relC, 0, 'Sol #1(C): failed readDocBinding must send 0 release events')
  w.onCdp = null
})

test('22. Astra round-8 + Sol round-7 audit regressions (snapshotV2 stays on snapshotScan with unexpanded iframe, releaseOnlyForAttachSeq locks controlEpoch against takeover during frame check, dialog navGeneration unverified reload hide, verifyPoint pointer-events:none + visibleInClip + atomic frameInfo map, strict readDocBinding no stub/empty token, reload-during-probe blocks press, partial batch docBinding merges before.docToken for key times:3)', async (t) => {
  const w = await createBridgeWorld(t)
  await w.request('attach', { tabId: 1 })
  const ops22 = getOps()

  // 1. Astra #2: unexpanded cross-origin iframe MUST keep snapshotV2 diff & pagination on snapshotScan (0 legacy evals, 0 truncated [-] leak)
  const unexpSec = 'UNEXP_IFRAME_SECRET_TOKEN_777888'
  const origExec22 = w.chrome.scripting.executeScript
  w.chrome.scripting.executeScript = async (spec) => {
    if (spec.target?.allFrames && spec.world === 'ISOLATED') {
      // Return only top frame so cross-origin iframe [0] stays unexpanded!
      return [{ frameId: 0, documentId: 'main-u22', result: { path: [], href: 'https://app.example.org/home', origin: 'https://app.example.org', width: 1280, height: 800 } }]
    }
    if (spec.target?.documentIds?.includes('main-u22') && String(spec.func || '').includes('isMasked')) {
      return [{ frameId: 0, documentId: 'main-u22', result: [] }]
    }
    return origExec22(spec)
  }
  const xFrame = w.page.makeEl('IFRAME', { src: 'https://cross.example.net/embed' }, '', { left: 10, top: 10, width: 200, height: 100 })
  xFrame.contentWindow = { tag: 'x-win' }
  Object.defineProperty(xFrame, 'contentDocument', { get() { throw new Error('cross-origin') } })
  w.page.sandbox.frames = [xFrame.contentWindow]
  w.page.sandbox.length = 1
  const pref22 = 'z'.repeat(60)
  const secP22 = w.page.makeEl('P', { id: 'sec-p22' }, `${pref22}${unexpSec}`, { left: 10, top: 120, width: 200, height: 20 })
  const okBtn22 = w.page.makeEl('BUTTON', { id: 'ok-b22' }, 'Proceed', { left: 10, top: 150, width: 90, height: 30 })
  w.page.doc.body.append(xFrame, secP22, okBtn22)
  S.recentSecrets.clear()
  await w.run('browser_read', { what: 'snapshot', mode: 'page' })
  // Now cache secret in SW only and delete the secret row from DOM
  rememberSecrets(1, 'https://app.example.org', [unexpSec])
  w.page.doc.body.children = [xFrame, okBtn22]
  w.opLog.length = 0
  const diffUnexp = await w.run('browser_read', { what: 'snapshot', mode: 'page', diff: true })
  assert.equal(w.opLog.some((x) => x.op === 'eval'), false, 'Astra #2: snapshotV2 diff with unexpanded iframe must stay on snapshotScan, never fallback to legacy eval')
  assert.equal(w.opLog.some((x) => x.op === 'snapshotScan'), true, 'Astra #2: must use snapshotScan')
  assert.equal(diffUnexp.text.includes('UNEXP_IFRAME'), false, 'Astra #2: unexpanded iframe diff must NOT leak truncated secret prefix')
  w.opLog.length = 0
  await w.run('browser_read', { what: 'snapshot', mode: 'page', cursor: 1 })
  assert.equal(w.opLog.some((x) => x.op === 'eval'), false, 'Astra #2: snapshotV2 pagination with unexpanded iframe must stay on snapshotScan')
  S.recentSecrets.clear()
  w.chrome.scripting.executeScript = origExec22
  w.page.sandbox.frames = []; w.page.sandbox.length = 0
  w.page.doc.body.children = []

  // 2. Astra #3: releaseOnlyForAttachSeq (WITHOUT controlEpoch, matching drag.js) locks startEpoch before verifyFramesOnly -> takeover during check skips mouseReleased
  const seq22 = S.attachSeq.get(1)
  await addProtectedSite('other-bank.example.com')
  w.chrome.scripting.executeScript = async () => {
    await new Promise((r) => setTimeout(r, 15))
    // User takes over during frame check -> bumps controlEpoch!
    w.chrome.runtime.onMessage.emit({ bridgeEvent: 'userInput', type: 'keydown' }, { id: w.chrome.runtime.id, tab: { id: 1 } }, () => {})
    return [{ frameId: 0, documentId: 'doc-top', result: 'https://app.example.org/home' }]
  }
  let relSent22 = 0
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') { relSent22++; return {} }
  }
  const takeoverRel = await ops22.cdp({
    tabId: 1, method: 'Input.dispatchMouseEvent',
    params: { type: 'mouseReleased', x: 20, y: 20, button: 'left', buttons: 0 },
    releaseOnlyForAttachSeq: seq22,
  })
  assert.equal(takeoverRel.skipped, true, 'Astra #3: user takeover during verifyFramesOnly must skip mouseReleased even when controlEpoch was omitted')
  assert.equal(relSent22, 0, 'Astra #3: skipped takeover release must send 0 mouseReleased')
  w.onCdp = null; w.chrome.scripting.executeScript = origExec22; delete w.saved.protectedSites; resetConfirm()
  S.userTakeover.clear()

  // 3. Astra #4: ops.dialog records pre-dialog navGeneration; same-URL reload after dialog hides destination path/title/dialog when origin is sandboxed or unverified
  w.setTab('https://sandbox.example.org/private/secret?k=1', 'Before Dialog')
  S.dialogs.set(1, { type: 'confirm', message: 'Proceed?', at: 1 })
  w.onCdp = (method) => {
    if (method === 'Page.handleJavaScriptDialog') {
      // Reload on EXACT SAME URL -> bumps mainNavGeneration; new doc is HTTPS sandbox (self.origin === 'null')
      w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'main-frame', loaderId: 'sb-dlg-reload', url: 'https://sandbox.example.org/private/secret?k=1' } })
      w.setTab('https://sandbox.example.org/private/secret?k=1', 'Secret New Sandbox Title')
      w.page.sandbox.self.origin = 'null'
      return {}
    }
  }
  const dlgSb = await w.request('dialog', { tabId: 1, action: 'accept', receipt: true })
  assert.equal(dlgSb.receipt.originChanged, true, 'Astra #4: dialog same-URL reload into HTTPS sandbox sets originChanged')
  assert.equal(dlgSb.receipt.url, 'https://sandbox.example.org', 'Astra #4: dialog sandbox reload trims URL to origin')
  assert.equal(dlgSb.receipt.title, '', 'Astra #4: dialog sandbox reload blanks title')
  // Also when post-dialog reload immediately opens another dialog (after.selfOrigin === '' unverified!)
  w.page.sandbox.self.origin = 'https://sandbox.example.org'
  S.dialogs.set(1, { type: 'confirm', message: 'First', at: 2 })
  w.onCdp = (method) => {
    if (method === 'Page.handleJavaScriptDialog') {
      w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'main-frame', loaderId: 'sb-dlg-reload-2', url: 'https://sandbox.example.org/private/secret?k=1' } })
      w.setTab('https://sandbox.example.org/private/secret?k=1', 'Second Secret Title')
      queueMicrotask(() => { S.dialogs.set(1, { type: 'alert', message: 'Second Secret Alert', at: 3 }) })
      return {}
    }
  }
  const dlgUnv = await w.request('dialog', { tabId: 1, action: 'accept', receipt: true })
  assert.equal(dlgUnv.receipt.originChanged, true, 'Astra #4: dialog same-URL reload with unverified origin sets originChanged')
  assert.equal(dlgUnv.receipt.url, 'https://sandbox.example.org', 'Astra #4: unverified reload trims URL to origin')
  assert.equal(dlgUnv.receipt.title, '', 'Astra #4: unverified reload blanks title')
  assert.equal(dlgUnv.receipt.pendingDialog, null, 'Astra #4: unverified reload drops new dialog')
  S.dialogs.delete(1); w.onCdp = null; w.setTab('https://app.example.org/home', 'Home')

  // 4. Astra #6: verifyPoint rejects pointer-events:none hitting body, accepts clickable <button> ancestor, enforces overflow:hidden clip, and frameInfo(map:true) atomically checks geometry + hitAt
  const { frameAction } = await import('../plugin/vendor/extension/sw/frames.js')
  const pePage = makePage('https://child.example.net/pe', 'PE')
  const peSpan = pePage.makeEl('SPAN', { id: 'pe-span' }, 'Label', { left: 10, top: 10, width: 60, height: 24, right: 70, bottom: 34 })
  peSpan.style.pointerEvents = 'none'
  pePage.doc.body.append(peSpan)
  // elementFromPoint hits document.body when pointerEvents is none on standalone span
  const origEfp = pePage.doc.elementFromPoint
  pePage.doc.elementFromPoint = () => pePage.doc.body
  pePage.sandbox.__dshFrameSnap = { refs: new Map([[1, new WeakRef(peSpan)]]), ids: new WeakMap([[peSpan, 1]]), label: () => 'Label' }
  assert.equal(await pePage.evalExpr(`(${frameAction})(1, 'verifyPoint', { x: 40, y: 20 })`), false, 'Astra #6: pointer-events:none hitting body must fail verifyPoint')
  // Inside a clickable <button> ancestor -> passes!
  const clickWrap = pePage.makeEl('BUTTON', { id: 'pe-btn' }, '', { left: 10, top: 10, width: 60, height: 24, right: 70, bottom: 34 })
  clickWrap.append(peSpan)
  pePage.doc.body.children = [clickWrap]
  pePage.doc.elementFromPoint = () => clickWrap
  assert.equal(await pePage.evalExpr(`(${frameAction})(1, 'verifyPoint', { x: 40, y: 20 })`), true, 'Astra #6: pointer-events:none inside clickable <button> passes verifyPoint')
  // Clipped by overflow:hidden parent -> fails!
  const clipBox = pePage.makeEl('DIV', { id: 'pe-clip' }, '', { left: 0, top: 0, width: 20, height: 20, right: 20, bottom: 20 })
  clipBox.style.overflowX = 'hidden'
  clipBox.style.overflowY = 'hidden'
  clipBox.append(clickWrap)
  pePage.doc.body.children = [clipBox]
  assert.equal(await pePage.evalExpr(`(${frameAction})(1, 'verifyPoint', { x: 40, y: 20 })`), false, 'Astra #6: overflow:hidden clipped point must fail verifyPoint')
  pePage.doc.elementFromPoint = origEfp

  // 5. Sol #1: readDocBinding rejects missing `result` ({}) AND empty string token "" -> aborts BEFORE press (0 press, 0 release)
  let sol1Press = 0, sol1Rel = 0
  w.onCdp = (method, params) => {
    if (method === 'Runtime.evaluate' && String(params?.expression || '').includes('expectedDocToken')) return {}
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') { sol1Press++; return {} }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') { sol1Rel++; return {} }
    if (method === 'Input.dispatchKeyEvent' && (params.type === 'keyDown' || params.type === 'rawKeyDown')) { sol1Press++; return {} }
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp') { sol1Rel++; return {} }
  }
  await assert.rejects(w.request('click', { tabId: 1, x: 20, y: 20, noCursor: true }), /无法核实当前文档状态/)
  await assert.rejects(w.request('key', { tabId: 1, key: 'Enter' }), /无法核实当前文档状态/)
  w.onCdp = (method, params) => {
    if (method === 'Runtime.evaluate' && String(params?.expression || '').includes('expectedDocToken')) return { result: { value: { expectedDocToken: '' } } }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') { sol1Press++; return {} }
    if (method === 'Input.dispatchKeyEvent' && (params.type === 'keyDown' || params.type === 'rawKeyDown')) { sol1Press++; return {} }
  }
  await assert.rejects(w.request('click', { tabId: 1, x: 20, y: 20, noCursor: true }), /无法核实当前文档状态/)
  await assert.rejects(w.request('key', { tabId: 1, key: 'Enter' }), /无法核实当前文档状态/)
  assert.equal(sol1Press, 0, 'Sol #1: missing result or empty token must abort BEFORE press')
  assert.equal(sol1Rel, 0, 'Sol #1: missing result or empty token must send 0 release')

  // 6. Sol #2: reload DURING readDocBinding (both navGen bump & late-nav bumpDocument) aborts BEFORE mousePressed / keyDown
  let sol2Press = 0
  w.onCdp = (method, params) => {
    if (method === 'Runtime.evaluate' && String(params?.expression || '').includes('expectedDocToken')) {
      const res = { result: { value: vm.runInContext(params.expression, w.page.ctx) } }
      w.page.bumpDocument() // late-notification reload right after readDocBinding returns old token!
      return res
    }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') { sol2Press++; return {} }
    if (method === 'Input.dispatchKeyEvent' && (params.type === 'keyDown' || params.type === 'rawKeyDown')) { sol2Press++; return {} }
  }
  await assert.rejects(w.request('click', { tabId: 1, x: 20, y: 20, noCursor: true }), /无法核实当前文档状态/)
  await assert.rejects(w.request('key', { tabId: 1, key: 'Enter' }), /无法核实当前文档状态/)
  w.onCdp = (method, params) => {
    if (method === 'Runtime.evaluate' && String(params?.expression || '').includes('expectedDocToken')) {
      const res = { result: { value: vm.runInContext(params.expression, w.page.ctx) } }
      w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'main-frame', loaderId: 'probe-nav', url: 'https://app.example.org/home' } })
      return res
    }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') { sol2Press++; return {} }
    if (method === 'Input.dispatchKeyEvent' && (params.type === 'keyDown' || params.type === 'rawKeyDown')) { sol2Press++; return {} }
  }
  await assert.rejects(w.request('click', { tabId: 1, x: 20, y: 20, noCursor: true }), /无法核实当前文档状态/)
  await assert.rejects(w.request('key', { tabId: 1, key: 'Enter' }), /无法核实当前文档状态/)
  assert.equal(sol2Press, 0, 'Sol #2: reload during readDocBinding (late-nav or frameNavigated) must block press')

  // 7. Sol #3: act with ONLY expectedUrl or ONLY expectedNavGen merges before.docToken -> late-nav same-URL reload skips keyUp & stops key(times: 3) after 1 press
  let sol3Downs = 0, sol3Ups = 0
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchKeyEvent' && (params.type === 'keyDown' || params.type === 'rawKeyDown')) {
      sol3Downs++
      w.page.bumpDocument() // same-URL reload with NO Page.frameNavigated
      return {}
    }
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp') { sol3Ups++; return {} }
  }
  await w.request('act', { tabId: 1, kind: 'key', key: 'Enter', times: 3, expectedUrl: 'https://app.example.org/home', receipt: false })
  assert.equal(sol3Downs, 1, 'Sol #3(URL-only): key(times: 3) must stop after 1 press on late-nav same-URL reload')
  assert.equal(sol3Ups, 0, 'Sol #3(URL-only): keyUp must be skipped on late-nav same-URL reload')
  sol3Downs = 0; sol3Ups = 0
  await w.request('act', { tabId: 1, kind: 'key', key: 'Enter', times: 3, expectedNavGen: S.mainNavGeneration.get(1) || 0, receipt: false })
  assert.equal(sol3Downs, 1, 'Sol #3(navGen-only): key(times: 3) must stop after 1 press on late-nav same-URL reload')
  assert.equal(sol3Ups, 0, 'Sol #3(navGen-only): keyUp must be skipped on late-nav same-URL reload')
  w.onCdp = null
})

test('23. Astra round-9 + Sol round-8 final audit regressions (dispatch locks reqEpoch for releaseOnlyForAttachSeq before confirm preHook, sibling iframe index shift rejected by live expectedPath in verifyPoint, late-nav reload during cdp verifyFramesOnly re-checks docBinding before Input.*)', async (t) => {
  const w = await createBridgeWorld(t)
  await w.request('attach', { tabId: 1 })
  const ops23 = getOps()

  // 1. Astra #3: user takeover DURING dispatch/confirm preHook frameUrls skips releaseOnlyForAttachSeq mouseReleased (0 sent)
  const seq23 = S.attachSeq.get(1)
  await addProtectedSite('other-bank-23.example.com')
  const origExec23 = w.chrome.scripting.executeScript
  let tookOverInPreHook = false
  w.chrome.scripting.executeScript = async () => {
    if (!tookOverInPreHook) {
      tookOverInPreHook = true
      await new Promise((r) => setTimeout(r, 10))
      w.chrome.runtime.onMessage.emit({ bridgeEvent: 'userInput', type: 'keydown' }, { id: w.chrome.runtime.id, tab: { id: 1 } }, () => {})
    }
    return [{ frameId: 0, documentId: 'doc-top', result: 'https://app.example.org/home' }]
  }
  let relSent23 = 0
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') { relSent23++; return {} }
  }
  // Goes through full dispatch.js + confirm.js preHook (NOT direct ops23.cdp!) without controlEpoch
  const preHookRel = await w.request('cdp', {
    tabId: 1, method: 'Input.dispatchMouseEvent',
    params: { type: 'mouseReleased', x: 20, y: 20, button: 'left', buttons: 0 },
    releaseOnlyForAttachSeq: seq23,
  })
  assert.equal(tookOverInPreHook, true, 'Astra #3: takeover must have occurred during confirm preHook frameUrls')
  assert.equal(preHookRel.skipped, true, 'Astra #3: dispatch reqEpoch must skip mouseReleased after preHook takeover')
  assert.equal(relSent23, 0, 'Astra #3: must send 0 mouseReleased after preHook takeover')
  w.onCdp = null; w.chrome.scripting.executeScript = origExec23; delete w.saved.protectedSites; resetConfirm()
  S.userTakeover.clear()

  // 2. Astra #6: sibling iframe prepended before child doc shifts its live path [0] -> [1] -> verifyPoint rejects even if parent hits new [0]
  const { frameAction: frameAction23, scanPage: scanPage23 } = await import('../plugin/vendor/extension/sw/frames.js')
  const child23 = makePage('https://child.example.net/sib', 'Sib')
  const childWin23 = vm.runInContext('window', child23.ctx)
  const topWin23 = { frames: [childWin23] }
  topWin23.top = topWin23; topWin23.parent = topWin23
  child23.sandbox.top = topWin23; child23.sandbox.parent = topWin23
  const btn23 = child23.makeEl('BUTTON', { id: 'sib-b' }, 'Submit', { left: 20, top: 20, width: 40, height: 24, right: 60, bottom: 44 })
  child23.doc.body.append(btn23)
  let shiftSibling23 = false
  w.chrome.scripting.executeScript = async (spec) => {
    const fnStr = String(spec.func || '')
    if (spec.target?.allFrames && spec.world === 'ISOLATED') {
      return [
        { frameId: 0, documentId: 'main-23', result: { path: [], href: 'https://app.example.org/home', origin: 'https://app.example.org', width: 1280, height: 800 } },
        { frameId: 2, documentId: 'child-23', result: { path: [0], href: 'https://child.example.net/sib', origin: 'https://child.example.net', width: 300, height: 200 } },
      ]
    }
    if (spec.target?.documentIds?.includes('main-23')) {
      if (fnStr.includes('isMasked')) return [{ frameId: 0, documentId: 'main-23', result: [] }]
      const pt = spec.args?.[2]
      if (pt?.map) {
        if (shiftSibling23) topWin23.frames = [{ tag: 'new-sibling-0' }, childWin23]
        return [{ frameId: 0, documentId: 'main-23', result: { ok: true, x: 40, y: 32 } }]
      }
      if (pt) return [{ frameId: 0, documentId: 'main-23', result: true }]
      return [{ frameId: 0, documentId: 'main-23', result: {
        path: [], width: 1280, height: 800, href: 'https://app.example.org/home', origin: 'https://app.example.org',
        children: { 0: { x: 100, y: 100, sx: 1, sy: 1, left: 100, top: 100, right: 400, bottom: 300, aligned: true } },
      } }]
    }
    if (spec.target?.documentIds?.includes('child-23')) {
      if (fnStr.includes('frameAction') || spec.args?.[1] === 'locate' || spec.args?.[1] === 'verifyPoint') {
        const val = await child23.evalExpr(`(${frameAction23})(${JSON.stringify(spec.args[0])}, ${JSON.stringify(spec.args[1])}, ${JSON.stringify(spec.args[2])})`)
        return [{ frameId: 2, documentId: 'child-23', result: val }]
      }
      const val = await child23.evalExpr(`(${scanPage23})(null, 'all', '', { clip: { left: 0, top: 0, right: 300, bottom: 200 } }, ${JSON.stringify(spec.args?.[4] || {})})`)
      return [{ frameId: 2, documentId: 'child-23', result: val }]
    }
    return origExec23(spec)
  }
  const fSnap23 = await w.request('frameSnapshot', { tabId: 1, paths: [[0]], scope: 'all' })
  const fRef23 = fSnap23.groups[0].rows.find((r) => r.ref != null).ref
  await w.run('browser_read', { what: 'snapshot' })
  // Control check: BEFORE sibling shift, verifyPoint succeeds!
  const beforeShift23 = await ops23.frameLocate({ tabId: 1, ref: fRef23, verifyHit: true, verifyPoint: { x: 140, y: 132 } })
  assert.equal(beforeShift23.x, 140, 'Astra #6 control: unshifted path [0] must pass verifyPoint')
  // Now shift sibling before click -> must reject!
  shiftSibling23 = true
  let press23 = 0
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') press23++
  }
  await assert.rejects(w.run('browser_click', { ref: fRef23, observe: 'none' }), /位置已变化/)
  assert.equal(press23, 0, 'Astra #6: sibling iframe index shift must cancel click with 0 mousePressed')
  w.chrome.scripting.executeScript = origExec23; w.onCdp = null

  // 3. Sol #2: late-notification same-URL reload DURING cdp.js verifyFramesOnly() re-checks docBinding and blocks mousePressed & keyDown
  await addProtectedSite('other-bank-23b.example.com')
  let frameBumpOnce = true, reloadInVerify = false, sol23Press = 0
  w.chrome.scripting.executeScript = async () => {
    if (reloadInVerify) {
      reloadInVerify = false
      w.page.bumpDocument() // late-notification same-URL reload during cross-frame verify!
    }
    return [{ frameId: 0, documentId: 'doc-top', result: 'https://app.example.org/home' }]
  }
  w.onCdp = (method, params) => {
    if (method === 'Runtime.evaluate' && frameBumpOnce && String(params?.expression || '').includes('const synced =')) {
      frameBumpOnce = false
      reloadInVerify = true
      w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameAttached', { frameId: 'sub-23', parentFrameId: 'main-frame' })
    }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') { sol23Press++; return {} }
    if (method === 'Input.dispatchKeyEvent' && (params.type === 'keyDown' || params.type === 'rawKeyDown')) { sol23Press++; return {} }
  }
  await assert.rejects(w.request('click', { tabId: 1, x: 20, y: 20, noCursor: true }), /无法核实当前文档状态/)
  frameBumpOnce = true
  await assert.rejects(w.request('key', { tabId: 1, key: 'Enter' }), /无法核实当前文档状态/)
  assert.equal(sol23Press, 0, 'Sol #2: late-nav reload during verifyFramesOnly must re-verify docBinding and send 0 press')
  w.onCdp = null; w.chrome.scripting.executeScript = origExec23; delete w.saved.protectedSites; resetConfirm()
})

test('24. Astra round-10 + Sol round-9 final micro-closures (post-verifyPoint frameGeneration shift cancels clickFrameRef with 0 mousePressed, removing last protected site during checkDocOnce triggers re-convergence)', async (t) => {
  const w = await createBridgeWorld(t)
  await w.run('browser_read', { what: 'snapshot' })
  const ops24 = getOps()

  // 1. Astra #6: sibling iframe shifts AFTER verifyPoint succeeded, right before mousePressed -> framePressCheck cancels with 0 mousePressed
  const origLoc24 = ops24.frameLocate
  let press24 = 0, verifiedOnce24 = false
  ops24.frameLocate = async ({ verifyHit, verifyPoint }) => {
    if (!verifyHit) return { x: 140, y: 132, tag: 'button', text: 'Pay', documentId: 'doc-f24' }
    verifiedOnce24 = true
    return { x: verifyPoint.x, y: verifyPoint.y, tag: 'button', text: 'Pay', documentId: 'doc-f24' }
  }
  w.onCdp = (method, params) => {
    if (verifiedOnce24 && method === 'Runtime.evaluate' && String(params?.expression || '').includes('const synced =')) {
      // Frame tree mutates AFTER verifyPoint succeeded, right before synchronous mousePressed!
      w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameAttached', { frameId: 'late-sib-24', parentFrameId: 'main-frame' })
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') press24++
  }
  await assert.rejects(w.run('browser_click', { ref: 10001, observe: 'none' }), /位置已变化/)
  assert.equal(verifiedOnce24, true, 'Astra #6: verifyPoint must have run')
  assert.equal(press24, 0, 'Astra #6: post-verifyPoint frameGeneration shift must send 0 mousePressed')
  // Unrelated iframe attaching AFTER mousePressed (on mousedown) must NOT block mouseReleased (both with & without protectedSites)
  for (const withProt of [false, true]) {
    if (withProt) await addProtectedSite('other-24.example.com')
    let pCount = 0, rCount = 0
    w.onCdp = (method, params) => {
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') {
        pCount++
        w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameAttached', { frameId: 'post-press-ad-' + withProt, parentFrameId: 'main-frame' })
        return {}
      }
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') { rCount++; return {} }
    }
    await w.run('browser_click', { ref: 10001, observe: 'none' })
    assert.equal(pCount, 1, `Astra #6(post-press iframe, prot=${withProt}): 1 mousePressed`)
    assert.equal(rCount, 1, `Astra #6(post-press iframe, prot=${withProt}): 1 mouseReleased must still fire`)
    if (withProt) { delete w.saved.protectedSites; resetConfirm() }
  }
  ops24.frameLocate = origLoc24; w.onCdp = null

  // 2. Sol #2: removing the LAST protected site during checkDocOnce still triggers re-convergence (re-runs checkDocOnce!)
  await addProtectedSite('last-site-24.example.com')
  let removedLast = false, docChecks24 = 0, press24b = 0
  w.onCdp = async (method, params) => {
    if (method === 'Runtime.evaluate' && String(params?.expression || '').includes('const synced =')) {
      docChecks24++
      if (!removedLast) {
        removedLast = true
        const val = vm.runInContext(params.expression, w.page.ctx)
        await removeProtectedSite('last-site-24.example.com')
        w.page.bumpDocument() // late-nav reload paired with removing last protected site right as checkDocOnce #1 returns!
        return { result: { value: val } }
      }
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') { press24b++; return {} }
  }
  await assert.rejects(w.request('click', { tabId: 1, x: 20, y: 20, noCursor: true }), /无法核实当前文档状态/)
  assert.equal(removedLast, true)
  assert.equal(docChecks24, 2, 'Sol #2: removing last protected site during checkDocOnce must re-verify docBinding on retry')
  assert.equal(press24b, 0, 'Sol #2: re-check must catch late-nav reload and send 0 mousePressed')
  w.onCdp = null; delete w.saved.protectedSites; resetConfirm()
})

test('25. v2.1.1 CI regressions (relative iframe src preservation + redaction, dragGesture i18n errors & canvas drag, ops.open synthetic about:blank history cleanup + redirect fallback)', async (t) => {
  const w = await createBridgeWorld(t)

  // 1. Relative iframe src="/frame" stays "[iframe] /frame ↓", protocol-relative strips userinfo, title stays plain, secrets still redacted
  const { rememberSecrets } = await import('../plugin/vendor/extension/sw/page-access.js')
  w.setTab('https://app.example.org/page', 'Iframe Test')
  w.page.doc.body.children = []
  const pw25 = w.page.makeEl('INPUT', { type: 'password', id: 'pw-25' }, '', { left: 10, top: 10, width: 100, height: 24 })
  pw25.value = 'PageSec25!'
  const relIf = w.page.makeEl('IFRAME', { src: '/frame' }, '', { left: 10, top: 40, width: 200, height: 100 })
  const relBody = w.page.makeEl('BODY', {}, '', { left: 0, top: 0, width: 200, height: 100 })
  relIf.contentDocument = {
    body: relBody,
    querySelectorAll: (sel) => relBody.querySelectorAll(sel),
    defaultView: { origin: w.page.doc.defaultView.origin, getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }), frames: [] },
  }
  const relBtn = w.page.makeEl('BUTTON', { id: 'fb-25' }, '框架按钮', { left: 10, top: 10, width: 80, height: 24 })
  relBody.append(relBtn)
  relBtn.ownerDocument = relIf.contentDocument
  relBody.ownerDocument = relIf.contentDocument
  const relSecretIf = w.page.makeEl('IFRAME', { src: '/sec?k=PageSec25!&c=Cached25!' }, '', { left: 10, top: 150, width: 200, height: 40 })
  relSecretIf.contentDocument = null
  const protoIf = w.page.makeEl('IFRAME', { src: '//alice:toppass@child.example.net/f?t=PageSec25!' }, '', { left: 10, top: 200, width: 200, height: 40 })
  protoIf.contentDocument = null
  const titleIf = w.page.makeEl('IFRAME', { title: 'My Widget' }, '', { left: 10, top: 250, width: 200, height: 40 })
  titleIf.contentDocument = null
  w.page.doc.body.append(pw25, relIf, relSecretIf, protoIf, titleIf)
  rememberSecrets(1, 'https://app.example.org', ['Cached25!'])
  const snap25 = await w.request('snapshotScan', { tabId: 1, scope: 'all', autoObserve: false })
  const snapText25 = snap25.lines.join('\n')
  assert.ok(snapText25.includes('[iframe] /frame ↓'), `relative iframe src must stay /frame: ${snapText25}`)
  assert.ok(snapText25.includes('[iframe] /sec?k=••••&c=••••'), `relative iframe query must redact both page and SW secrets: ${snapText25}`)
  assert.ok(snapText25.includes('[iframe] //child.example.net/f?t=••••'), `protocol-relative iframe must strip userinfo and redact secret: ${snapText25}`)
  assert.ok(!snapText25.includes('toppass'), 'protocol-relative iframe must not leak password')
  assert.ok(snapText25.includes('[iframe] My Widget'), `title-only iframe must not get base origin prepended: ${snapText25}`)
  S.recentSecrets.delete(1)
  w.page.doc.body.children = []

  // 2. dragGesture i18n error mapping (missing from/to, same element, offscreen) + canvas coordinate drag on same element
  const itemA = w.page.makeEl('DIV', { id: 'd25-a' }, 'Item A', { left: 20, top: 20, width: 80, height: 30 })
  const itemB = w.page.makeEl('DIV', { id: 'd25-b' }, 'Item B', { left: 20, top: 80, width: 80, height: 30 })
  const offEl = w.page.makeEl('DIV', { id: 'd25-off' }, 'Off', { left: 5000, top: 20, width: 80, height: 30 })
  const canvas = w.page.makeEl('CANVAS', { id: 'd25-canvas' }, '', { left: 10, top: 150, width: 400, height: 200 })
  w.page.doc.body.append(itemA, itemB, offEl, canvas)
  await assert.rejects(w.run('browser_drag', { fromSelector: '#nope25', toSelector: '#d25-b', observe: 'none' }), /没找到起点|could not find the start/)
  await assert.rejects(w.run('browser_drag', { fromSelector: '#d25-a', toSelector: '#nope25', observe: 'none' }), /没找到终点|could not find the end/)
  await assert.rejects(w.run('browser_drag', { fromText: 'Item B', toText: 'Item B', observe: 'none' }), /同一个元素|same element/)
  await assert.rejects(w.run('browser_drag', { fromSelector: '#d25-a', toSelector: '#d25-off', observe: 'none' }), /终点.*不在当前屏幕里|end #d25-off is off screen/)
  await assert.rejects(w.run('browser_drag', { fromX: -10, fromY: 10, toX: 100, toY: 100, observe: 'none' }), /起点.*不在当前屏幕里|start \(-10, 10\) is off screen/)
  const canvasDrag = await w.run('browser_drag', { fromX: 30, fromY: 180, toX: 250, toY: 180, steps: 2, observe: 'none' })
  assert.match(canvasDrag.text, /30, 180.*250, 180/, 'coordinate drag across same canvas element must succeed')

  // 3. ops.open(wait='dom') prunes synthetic about:blank via Page.resetNavigationHistory
  let histEntries = []
  let histIdx = 0
  let resetCalls = 0
  w.onCdp = (method, params) => {
    if (method === 'Page.navigate') {
      histEntries = [{ id: 10, url: 'about:blank' }, { id: 11, url: params.url }]
      histIdx = 1
      return undefined // fall through to default lifecycle emission
    }
    if (method === 'Page.getNavigationHistory') {
      return { currentIndex: histIdx, entries: histEntries }
    }
    if (method === 'Page.resetNavigationHistory') {
      resetCalls++
      histEntries = [histEntries[histIdx]]
      histIdx = 0
      return {}
    }
  }
  const opened25a = await w.request('open', { url: 'https://app.example.org/p1', wait: 'dom', active: true })
  assert.equal(resetCalls, 1, 'ops.open(wait=dom) must call Page.resetNavigationHistory when entries=[about:blank, url]')
  assert.equal(S.inflight.has(opened25a.tabId), false, 'Astra/GLM: S.inflight key must be deleted when count reaches 0')
  assert.equal(histEntries.length, 1)
  assert.equal(histIdx, 0)
  await assert.rejects(w.request('historyNav', { tabId: opened25a.tabId, action: 'back' }), /NAV_HISTORY_FIRST/)

  // 4. Redirect chain [about:blank, p1, p2] must NOT wipe p1, and must still block back into synthetic about:blank
  resetCalls = 0
  w.onCdp = (method, params) => {
    if (method === 'Page.navigate') {
      histEntries = [{ id: 20, url: 'about:blank' }, { id: 21, url: params.url }, { id: 22, url: 'https://app.example.org/p2' }]
      histIdx = 2
      return undefined
    }
    if (method === 'Page.getNavigationHistory') {
      return { currentIndex: histIdx, entries: histEntries }
    }
    if (method === 'Page.resetNavigationHistory') {
      resetCalls++
      return {}
    }
    if (method === 'Page.navigateToHistoryEntry') {
      const idx = histEntries.findIndex((e) => e.id === params.entryId)
      if (idx >= 0) histIdx = idx
      return {}
    }
  }
  const opened25b = await w.request('open', { url: 'https://app.example.org/p1', wait: 'dom', active: true })
  assert.equal(resetCalls, 0, 'redirect chain must NOT call Page.resetNavigationHistory')
  assert.equal(S.syntheticBlankEntry.get(opened25b.tabId), 20, 'synthetic about:blank entry id must be recorded')
  await w.request('historyNav', { tabId: opened25b.tabId, action: 'back' })
  assert.equal(histIdx, 1, 'first back must land on p1')
  await assert.rejects(w.request('historyNav', { tabId: opened25b.tabId, action: 'back' }), /NAV_HISTORY_FIRST/)
  // Cleanup on tab close
  w.chrome.tabs.onRemoved.emit(opened25b.tabId)
  assert.equal(S.syntheticBlankEntry.has(opened25b.tabId), false, 'syntheticBlankEntry must clean up on tab removal')

  // 5. Astra #1: release during open(wait=dom, receipt=true) history check must throw RELEASED_MSG and NOT re-attach debugger
  let attachCount25 = 0
  const origAttach25 = w.chrome.debugger.attach
  w.chrome.debugger.attach = async (...a) => { attachCount25++; return origAttach25(...a) }
  w.onCdp = async (method, params, cdpTabId) => {
    if (method === 'Page.navigate') {
      histEntries = [{ id: 30, url: 'about:blank' }, { id: 31, url: params.url }]
      histIdx = 1
      return undefined
    }
    if (method === 'Page.getNavigationHistory') {
      // Simulate user clicking Release while history check is in flight
      await w.request('detach', { tabId: cdpTabId })
      return { currentIndex: histIdx, entries: histEntries }
    }
  }
  await assert.rejects(w.request('open', { url: 'https://app.example.org/rel25', wait: 'dom', active: true, receipt: true }), /放开|松手/)
  assert.equal(attachCount25, 1, 'Astra #1: open must NOT attach debugger a second time after release during history check')
  w.chrome.debugger.attach = origAttach25

  // 6. Astra #3 + Grok red-team: leading whitespace, backslash protocol-relative, https:secret without //, malformed auth, and •••• with 0 cached secrets
  w.setTab('https://app.example.org/page', 'NoCache Test')
  w.page.doc.body.children = []
  S.recentSecrets.delete(1)
  const pw25b = w.page.makeEl('INPUT', { type: 'password', id: 'pw-25b' }, '', { left: 10, top: 10, width: 80, height: 20 })
  pw25b.value = 'GrokSec25!'
  const spProto = w.page.makeEl('IFRAME', { src: '  //bob:pw99@child.example.net/f?k=••••' }, '', { left: 10, top: 40, width: 200, height: 30 })
  spProto.contentDocument = null
  const bulletUrl = w.page.makeEl('IFRAME', { src: ' https://child.example.net/x?m=••••' }, '', { left: 10, top: 80, width: 200, height: 30 })
  bulletUrl.contentDocument = null
  const bsProto = w.page.makeEl('IFRAME', { src: '\\\\u1:topsecret@child.example.net/b' }, '', { left: 10, top: 120, width: 200, height: 30 })
  bsProto.contentDocument = null
  const mixProto = w.page.makeEl('IFRAME', { src: '/\\u2:topsecret2@child.example.net/m' }, '', { left: 10, top: 160, width: 200, height: 30 })
  mixProto.contentDocument = null
  const noSlashScheme = w.page.makeEl('IFRAME', { src: 'https:GrokSec25!' }, '', { left: 10, top: 200, width: 200, height: 30 })
  noSlashScheme.contentDocument = null
  const badAuthUrl = w.page.makeEl('IFRAME', { src: '//u3:badsecret@bad host/z' }, '', { left: 10, top: 240, width: 200, height: 30 })
  badAuthUrl.contentDocument = null
  w.page.doc.body.append(pw25b, spProto, bulletUrl, bsProto, mixProto, noSlashScheme, badAuthUrl)
  const snapNoCache = await w.request('snapshotScan', { tabId: 1, scope: 'all', autoObserve: false })
  const snapNoCacheText = snapNoCache.lines.join('\n')
  assert.ok(!snapNoCacheText.includes('bob:pw99') && snapNoCacheText.includes('[iframe] //child.example.net/f?k=••••'), `Astra #3: leading-space // src must strip auth and preserve ••••: ${snapNoCacheText}`)
  assert.ok(snapNoCacheText.includes('[iframe] https://child.example.net/x?m=••••'), `Astra #3: absolute URL with •••• must not percent-encode bullets: ${snapNoCacheText}`)
  assert.ok(!snapNoCacheText.includes('topsecret') && snapNoCacheText.includes('[iframe] //child.example.net/b'), `Grok: \\\\user:pass@host must strip auth: ${snapNoCacheText}`)
  assert.ok(!snapNoCacheText.includes('topsecret2') && snapNoCacheText.includes('[iframe] //child.example.net/m'), `Grok: /\\user:pass@host must strip auth: ${snapNoCacheText}`)
  assert.ok(!snapNoCacheText.includes('GrokSec25!') && !snapNoCacheText.toLowerCase().includes('groksec25'), `Grok: https:secret without // must redact secret: ${snapNoCacheText}`)
  assert.ok(!snapNoCacheText.includes('badsecret'), `Grok: malformed //user:pass@bad host must fail closed: ${snapNoCacheText}`)

  // 7. Astra #4: redirect to protected site skips history check during open, still blocks back to about:blank once unprotected
  await addProtectedSite('prot25.example.com')
  w.redirectMap = { 'https://app.example.org/to-prot': 'https://prot25.example.com/vault' }
  let histCallsProt = 0
  w.onCdp = (method) => {
    if (method === 'Page.navigate') {
      histEntries = [{ id: 40, url: 'about:blank' }, { id: 41, url: 'https://prot25.example.com/vault' }]
      histIdx = 1
      return undefined
    }
    if (method === 'Page.getNavigationHistory') { histCallsProt++; return { currentIndex: histIdx, entries: histEntries } }
  }
  const openedProt = await w.request('open', { url: 'https://app.example.org/to-prot', wait: 'dom', active: true })
  assert.equal(histCallsProt, 0, 'Astra #4: protected redirect must NOT call Page.getNavigationHistory during open')
  assert.equal(S.syntheticBlankEntry.get(openedProt.tabId), true, 'Astra #4: protected redirect must retain pending synthetic blank mark')
  await removeProtectedSite('prot25.example.com')
  await assert.rejects(w.request('historyNav', { tabId: openedProt.tabId, action: 'back' }), /NAV_HISTORY_FIRST/)
  assert.equal(S.syntheticBlankEntry.get(openedProt.tabId), 40, 'Astra #4: first allowed historyNav must pin exact about:blank entry id')
  w.redirectMap = null; delete w.saved.protectedSites; resetConfirm()

  // 8. A v2.1.1 scanner already installed in the page must be replaced by version 5.
  w.onCdp = null
  w.setTab('https://app.example.org/upgrade', 'Upgrade Test')
  w.page.doc.body.children = []
  const upIf = w.page.makeEl('IFRAME', { src: '/frame' }, '', { left: 10, top: 10, width: 200, height: 40 })
  upIf.contentDocument = null
  w.page.doc.body.append(upIf)
  vm.runInContext('window.__dshScan = { version: 4, read: () => ({ snapshotId: "old", revision: 1, lines: ["[iframe] https://app.example.org/frame"] }) };', w.page.ctx)
  const snapUp = await w.request('snapshotScan', { tabId: 1, scope: 'all', autoObserve: false })
  assert.equal(vm.runInContext('window.__dshScan.version', w.page.ctx), 5, 'scanner version must upgrade from 4 to 5')
  assert.ok(snapUp.lines.join('\n').includes('[iframe] /frame'), `Astra #5: upgraded scanner must output relative /frame: ${snapUp.lines.join('\n')}`)

  // 9. Astra Round-2 #1: Release All during tabs.create must NOT attach debugger; release during pageAccess with waited=true, receipt=false must reject
  let attachR2 = 0
  const origAttachR2 = w.chrome.debugger.attach
  w.chrome.debugger.attach = async (...a) => { attachR2++; return origAttachR2(...a) }
  const origCreateR2 = w.chrome.tabs.create
  w.chrome.tabs.create = async (spec) => {
    S.releaseAllEpoch++
    return origCreateR2(spec)
  }
  await assert.rejects(w.request('open', { url: 'https://app.example.org/relall25', wait: 'dom', active: true }), /放开|松手/)
  assert.equal(attachR2, 0, 'Astra R2 #1: Release All during tabs.create must attach debugger 0 times')
  w.chrome.tabs.create = origCreateR2
  const origTabsGetR2 = w.chrome.tabs.get
  let getCallsR2 = 0
  w.chrome.tabs.get = async (id) => {
    getCallsR2++
    const res = await origTabsGetR2(id)
    if (getCallsR2 === 2) S.releaseAllEpoch++ // release during post-nav pageAccess(frames:false)
    return res
  }
  await assert.rejects(w.request('open', { url: 'https://app.example.org/relpost25', wait: 'dom', active: true, receipt: false }), /放开|松手/)
  // Astra R3 #1: release during first pageAccess with receipt=true & protectedSites enabled must stop BEFORE receiptState probes frames
  await addProtectedSite('other25r3.example.com')
  let frameProbeR3 = 0
  const origExecR3 = w.chrome.scripting.executeScript
  w.chrome.scripting.executeScript = async (spec) => {
    if (spec.target?.allFrames) frameProbeR3++
    return origExecR3(spec)
  }
  getCallsR2 = 0
  await assert.rejects(w.request('open', { url: 'https://app.example.org/relpost25r3', wait: 'dom', active: true, receipt: true }), /放开|松手/)
  assert.equal(frameProbeR3, 0, 'Astra R3 #1: release during landed pageAccess must reject before receiptState probes frames')
  w.chrome.scripting.executeScript = origExecR3
  delete w.saved.protectedSites; resetConfirm()
  w.chrome.tabs.get = origTabsGetR2
  w.chrome.debugger.attach = origAttachR2

  // 10. Astra Round-2 #2, #3, #4 + Round-3 #2: custom scheme userinfo, blob:https: base, spaced nested blob: depth limit, cross-origin frameText src preserves ••••
  const { redactUrlWith } = await import('../plugin/vendor/extension/sw/frames.js')
  const redFn25 = (s) => String(s ?? '').replaceAll('MainSec25!', '••••')
  assert.equal(redactUrlWith('custom://alice:pw@host/path', redFn25, 'https://app.example.org/'), '••••', 'Astra R2 #2: custom scheme with userinfo must fail closed')
  assert.equal(redactUrlWith('sftp://:pw@host/path', redFn25, 'https://app.example.org/'), '••••', 'Astra R2 #2: custom scheme with password must fail closed')
  assert.equal(redactUrlWith('//child.example/path', redFn25, 'blob:https://example.com/uuid-1'), '//child.example/path', 'Astra R2 #3: blob:https: base must keep //child.example/path')
  assert.equal(redactUrlWith('blob:  blob:https://example.com/x', redFn25, 'https://app.example.org/'), '••••', 'Astra R3 #2: spaced nested blob: must stop at depth 1 and return ••••')
  assert.equal(redactUrlWith('blob:https://user:pw@example.com/uuid-MainSec25!', redFn25, 'https://app.example.org/'), 'blob:https://example.com/uuid-••••', 'blob: inner URL strips userinfo and redacts secret')
  assert.equal(redactUrlWith('https://child.example/p?a=••••&b=MainSec25!', redFn25, 'https://child.example/p'), 'https://child.example/p?a=••••&b=••••', 'Astra R2 #4: cross-frame src redaction must preserve •••• without percent-encoding')
  // Also verify in-page scanPage on blob:https: document + custom:// userinfo
  w.setTab('blob:https://example.com/uuid-25', 'Blob Page')
  w.page.doc.body.children = []
  const blobProtoIf = w.page.makeEl('IFRAME', { src: '//child.example/path' }, '', { left: 10, top: 10, width: 200, height: 30 })
  blobProtoIf.contentDocument = null
  const customAuthIf = w.page.makeEl('IFRAME', { src: 'custom://user:secretpw@host/x' }, '', { left: 10, top: 50, width: 200, height: 30 })
  customAuthIf.contentDocument = null
  w.page.doc.body.append(blobProtoIf, customAuthIf)
  const snapBlob = await w.request('snapshotScan', { tabId: 1, scope: 'all', autoObserve: false })
  const snapBlobText = snapBlob.lines.join('\n')
  assert.ok(snapBlobText.includes('[iframe] //child.example/path'), `Astra R2 #3 in-page: blob:https: must keep //child.example/path: ${snapBlobText}`)
  assert.ok(!snapBlobText.includes('secretpw'), `Astra R2 #2 in-page: custom:// userinfo must not leak: ${snapBlobText}`)
  w.onCdp = null
})






test('26. Session-scoped refs, diffs and cursor invalidation on the same tab', async (t) => {
  const w = await createBridgeWorld(t)
  const read = (session, args = {}) => w.run('browser_read', { what: 'snapshot', ...args }, session)
  const binding = (session) => callInfo.run({ session }, () => expectedDocId(1))
  const newButton = (text, top) => w.page.makeEl('BUTTON', {}, text, { left: 20, top, width: 120, height: 30 })
  w.page.doc.body.append(newButton('Document A', 20), newButton('Another A target', 60))
  const a = await read('A', { limit: 1 })
  assert.match(a.text, /\[1\] button "Document A"/)
  const aDoc = binding('A')
  assert.ok(aDoc)

  w.page.doc.body.children = []
  w.setTab('https://app.example.org/home', 'Same URL reload')
  const btn = newButton('Document B', 20)
  let clicked = 0
  btn.addEventListener('click', () => clicked++)
  w.page.doc.body.append(btn, newButton('Document A', 60))
  assert.match((await read('B')).text, /\[1\] button "Document B"/)
  const bDoc = binding('B')
  assert.notEqual(aDoc, bDoc)
  assert.equal(binding('A'), aDoc)

  const presses = () => w.calls.filter(call => call.params?.type === 'mousePressed').length
  const start = presses()
  await assert.rejects(w.run('browser_click', { ref: 1, observe: 'none' }, 'A'), error => {
    assert.match(error.message, /no longer valid/)
    assert.doesNotMatch(error.message, /A similar element/)
    return true
  })
  assert.equal(w.opLog.findLast(row => row.op === 'act').args.expectedDocId, aDoc)
  const batch = await w.run('browser_batch', { steps: [{ action: 'click', ref: 1 }], observe: 'none' }, 'A')
  assert.match(batch.text, /no longer valid/)
  await assert.rejects(read('A', { limit: 1, cursor: 1 }), /snapshot expired/)
  await assert.rejects(w.run('browser_click', { ref: 1, observe: 'none' }, 'unread'), /no usable snapshot/)
  assert.equal(presses(), start)
  await w.run('browser_click', { ref: 1, observe: 'none' }, 'B')
  assert.equal(clicked, 1)

  await read('A')
  w.page.doc.body.append(newButton('B added a control', 100))
  await read('B', { diff: true })
  assert.match((await read('A', { diff: true })).text, /\[\+\].*B added a control/)
  // Evict A's view from the page scanner while the plugin still has its old cursor baseline.
  for (let i = 0; i < 9; i++) await read(`other-${i}`)
  await assert.rejects(read('A', { cursor: 1 }), /snapshot expired/)
  assert.equal(binding('A'), bDoc)
})

test('27. Recycled ref identity is checked before scrolling and at the actual press boundary', async (t) => {
  const w = await createBridgeWorld(t)
  await setCursorPace('off', 'test')
  const page = w.page
  const row = page.makeEl('TR', { 'data-index': '0' })
  const label = page.makeEl('TD', {}, 'Customer A', { left: 10, top: 10, width: 100, height: 30 })
  const edit = page.makeEl('BUTTON', {}, 'Edit', { left: 200, top: 10, width: 70, height: 30 })
  const toggle = page.makeEl('INPUT', { type: 'checkbox', 'aria-label': 'Enabled' }, '', { left: 200, top: 60, width: 70, height: 30 })
  const field = page.makeEl('INPUT', { placeholder: 'Reference' }, '', { left: 200, top: 110, width: 70, height: 30 })
  const masked = page.makeEl('INPUT', { type: 'password', 'aria-label': 'PrivateLabel' }, '', { left: 200, top: 160, width: 70, height: 30 })
  masked.value = 'PrivateValue'
  row.append(label, edit, toggle, field, masked)
  page.doc.body.append(row)
  const read = () => w.run('browser_read', { what: 'snapshot' })
  const refOf = el => Number(el.getAttribute('data-dsh-ref'))
  const presses = () => w.calls.filter(call => call.params?.type === 'mousePressed').length
  const click = ref => w.run('browser_click', { ref, observe: 'none' })
  await read()
  const first = refOf(edit)
  const privateIdentity = vm.runInContext(`window.__dshSnap.identities.get(${refOf(masked)})`, page.ctx)
  assert.match(privateIdentity, /••••/)
  assert.doesNotMatch(privateIdentity, /PrivateLabel|PrivateValue/)

  edit.innerText = 'Delete'
  await assert.rejects(click(first), /TARGET_CHANGED/)
  assert.equal(presses(), 0)
  edit.innerText = 'Edit'
  await read()
  const original = refOf(edit)
  w.onCdp = (method, params) => {
    if (method === 'Runtime.evaluate' && params.expression.includes('const synced =')) label.innerText = 'Customer B'
  }
  await assert.rejects(click(original), /TARGET_CHANGED/)
  assert.equal(presses(), 0, 'same ref, document and coordinates must not click the recycled row')
  w.onCdp = null

  const afterRecycle = await read()
  assert.notEqual(refOf(edit), original)
  assert.match(afterRecycle.text, new RegExp(`\\[${refOf(edit)}\\] button "Edit"`))
  await assert.rejects(click(original), /no longer valid/)
  assert.equal(presses(), 0)

  const toggleRef = refOf(toggle), fieldRef = refOf(field)
  toggle.checked = true
  toggle.setAttribute('aria-expanded', 'true')
  field.value = '123456789012'
  field.setAttribute('aria-selected', 'true')
  await click(toggleRef)
  await click(fieldRef)
  await read()
  assert.equal(refOf(toggle), toggleRef)
  assert.equal(refOf(field), fieldRef)
  assert.equal(presses(), 2)
})

test('28. AX names are bounded, redacted, and used only for unnamed explicit snapshot rows', async (t) => {
  const w = await createBridgeWorld(t)
  const page = w.page
  const named = page.makeEl('BUTTON', { 'aria-label': 'Named in DOM' })
  const read = (args = {}) => w.run('browser_read', { what: 'snapshot', ...args })
  const axCalls = () => w.calls.filter(call => call.method.startsWith('Accessibility.'))
  page.doc.body.append(named)
  assert.match((await read()).text, /Named in DOM/)
  assert.equal(axCalls().length, 0)

  const secret = page.makeEl('INPUT', { type: 'password' })
  secret.value = 'AxLocalSecret'
  rememberSecrets(1, 'https://app.example.org', ['AxRecentSecret'])
  page.doc.body.append(secret)
  for (let i = 0; i < 17; i++) page.doc.body.append(page.makeEl('BUTTON', { id: `icon-${i}` }))
  let descriptions = 0
  const initialFrames = S.frameGeneration.get(1)
  w.onCdp = (method, params) => {
    if (method === 'Runtime.evaluate' && params.objectGroup) {
      const el = vm.runInContext(params.expression, page.ctx)
      return { result: el ? { objectId: el.id } : { value: null } }
    }
    if (method === 'DOM.describeNode') {
      descriptions++
      assert.match(params.objectId, /^icon-/)
      return { node: { backendNodeId: Number(params.objectId.slice(5)) + 1 } }
    }
    if (method === 'Accessibility.getPartialAXTree') {
      assert.equal(params.fetchRelatives, false)
      if (params.backendNodeId === 1) w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameAttached', { frameId: 'unrelated-ad' })
      if (params.backendNodeId === 2) throw new Error('AX unavailable for this node')
      return { nodes: [{ backendDOMNodeId: params.backendNodeId, name: { value: `Icon ${params.backendNodeId} AxLocalSecret AxRecentSecret` } }] }
    }
  }
  const view = await read()
  assert.match(view.text, /button "Icon 1 •••• ••••"/)
  assert.match(view.text, /button "Icon 3 •••• ••••"/)
  assert.match(view.text, new RegExp(`\\[${page.doc.getElementById('icon-1').getAttribute('data-dsh-ref')}\\] button$`, 'm'))
  assert.doesNotMatch(view.text, /AxLocalSecret|AxRecentSecret/)
  assert.equal(axCalls().length, 15)
  assert.equal(descriptions, 15)
  assert.notEqual(S.frameGeneration.get(1), initialFrames, 'the unrelated iframe attached during AX name lookup')
  assert.equal(w.calls.filter(call => call.method === 'DOM.getDocument').length, 0)
  assert.ok(axCalls().every(call => call.method === 'Accessibility.getPartialAXTree'))
  assert.equal(w.calls.filter(call => call.method === 'Runtime.releaseObjectGroup').length, 1)
  await w.request('snapshotScan', { tabId: 1, autoObserve: true, expectedOrigin: 'https://app.example.org' })
  assert.equal(axCalls().length, 15, 'automatic observation must not query AX')
})

test('29. Large visible canvas gives a hint only on a sparse page', async (t) => {
  const w = await createBridgeWorld(t)
  const page = w.page
  const canvas = page.makeEl('CANVAS', {}, '', { left: 100, top: 70, width: 1000, height: 650, right: 1100, bottom: 720 })
  page.doc.body.append(canvas)
  const read = () => w.run('browser_read', { what: 'snapshot' })
  assert.match((await read()).text, /canvas covers.*browser_screenshot\(marks: true\)/i)
  canvas.rect = { left: 1400, top: 70, width: 1000, height: 650, right: 2400, bottom: 720 }
  assert.doesNotMatch((await read()).text, /canvas covers/i)
  canvas.rect = { left: 100, top: 70, width: 1000, height: 650, right: 1100, bottom: 720 }
  for (let i = 0; i < 6; i++) page.doc.body.append(page.makeEl('BUTTON', {}, `Control ${i}`))
  assert.doesNotMatch((await read()).text, /canvas covers/i)
})

test('30. v2.1.2 review closures: dynamic timers/placeholders/id toggles stay clickable, link href & AX control errors enforced', async (t) => {
  const w = await createBridgeWorld(t)
  await setCursorPace('off', 'test')
  const page = w.page
  const search = page.makeEl('INPUT', { placeholder: 'Hot search 1' }, '', { left: 10, top: 10, width: 160, height: 30 })
  const standalone = page.makeEl('BUTTON', { id: 'toggle-btn' }, 'Follow', { left: 10, top: 50, width: 100, height: 30 })
  const row = page.makeEl('LI', {}, '', { left: 0, top: 96, width: 600, height: 36 })
  const title = page.makeEl('SPAN', {}, 'Order #1001', { left: 10, top: 100, width: 100, height: 24 })
  const clock = page.makeEl('SPAN', {}, '剩余 23:59:59', { left: 120, top: 100, width: 90, height: 24 })
  const badge = page.makeEl('SPAN', {}, '3', { left: 220, top: 100, width: 20, height: 24 })
  const live = page.makeEl('SPAN', { 'aria-live': 'polite' }, 'Streaming chunk 1', { left: 250, top: 100, width: 120, height: 24 })
  const action = page.makeEl('BUTTON', {}, 'Open', { left: 390, top: 100, width: 70, height: 24 })
  const orderLink = page.makeEl('A', { href: '/orders/1001' }, 'Order detail', { left: 470, top: 100, width: 90, height: 24 })
  row.append(title, clock, badge, live, action, orderLink)
  page.doc.body.append(search, standalone, row)

  const read = () => w.run('browser_read', { what: 'snapshot' })
  const refOf = el => Number(el.getAttribute('data-dsh-ref'))
  const presses = () => w.calls.filter(call => call.params?.type === 'mousePressed').length
  await read()

  // Rotating placeholder must not cause TARGET_CHANGED
  search.setAttribute('placeholder', 'Hot search 2')
  await w.run('browser_click', { ref: refOf(search), observe: 'none' })
  // Standalone #id button updating its own label keeps ref valid
  const btnRef = refOf(standalone)
  standalone.innerText = 'Following'
  await w.run('browser_click', { ref: btnRef, observe: 'none' })
  await read()
  assert.equal(refOf(standalone), btnRef)
  // Row countdown / unread badge / aria-live updates must not block clicks
  const actionRef = refOf(action)
  clock.innerText = '剩余 23:59:58'
  badge.innerText = '4'
  live.innerText = 'Streaming chunk 2'
  await w.run('browser_click', { ref: actionRef, observe: 'none' })
  assert.equal(presses(), 3)

  // Changing link href with identical text must still trigger TARGET_CHANGED
  const linkRef = refOf(orderLink)
  orderLink.setAttribute('href', '/orders/1002')
  await assert.rejects(w.run('browser_click', { ref: linkRef, observe: 'none' }), /TARGET_CHANGED/)
  assert.equal(presses(), 3)
  // Changing real row title (Order #1001 -> Order #1002) must still trigger TARGET_CHANGED
  title.innerText = 'Order #1002'
  await assert.rejects(w.run('browser_click', { ref: actionRef, observe: 'none' }), /TARGET_CHANGED/)
  assert.equal(presses(), 3)

  // AX names must propagate pause/release errors and frame changes when protection is enabled.
  const icon = page.makeEl('BUTTON', { id: 'ax-cancel-icon' })
  page.doc.body.append(icon)
  w.onCdp = (method, params) => {
    if (method === 'Runtime.evaluate' && params.objectGroup) {
      const el = vm.runInContext(params.expression, page.ctx)
      return { result: el ? { objectId: el.id } : { value: null } }
    }
    if (method === 'DOM.describeNode') {
      S.paused = true
      return { node: { backendNodeId: 99 } }
    }
  }
  await assert.rejects(w.request('snapshotScan', { tabId: 1 }), /放开|停止|页面已变化/)
  S.paused = false

  await addProtectedSite('unrelated.example.org')
  const releasesBefore = w.calls.filter(call => call.method === 'Runtime.releaseObjectGroup').length
  w.onCdp = (method, params) => {
    if (method === 'Runtime.evaluate' && params.objectGroup) {
      const el = vm.runInContext(params.expression, page.ctx)
      return { result: el ? { objectId: el.id } : { value: null } }
    }
    if (method === 'DOM.describeNode') {
      S.frameGeneration.set(1, (S.frameGeneration.get(1) || 0) + 1)
      return { node: { backendNodeId: 99 } }
    }
  }
  await assert.rejects(w.request('snapshotScan', { tabId: 1 }), /页面已变化/)
  assert.equal(w.calls.filter(call => call.method === 'Runtime.releaseObjectGroup').length, releasesBefore + 1, 'objectGroup must still be released when frame changes')
  await removeProtectedSite('unrelated.example.org')
  w.onCdp = null

  // formatRedactedRow must preserve diff prefixes ([+] / [~] / [-]) on non-raw cross-origin rows
  const { formatRedactedRow } = await import('../plugin/vendor/extension/sw/frames.js')
  const red = formatRedactedRow({ ref: 50001, line: '[+] [50001] button "SecretToken"' }, s => s.replaceAll('SecretToken', '••••'), u => u, 'interactive', true)
  assert.equal(red.line, '[+] [50001] button "••••"')
})

test('31. v2.2 closed shadow snapshots bind CDP action targets to the current document and session', async (t) => {
  const w = await createBridgeWorld(t)
  await setCursorPace('off', 'test')
  const { page } = w
  const host = page.makeEl('widget-host', { id: 'closed-host' })
  const record = page.makeEl('div', { 'data-row-key': 'record-A' })
  const timer = page.makeEl('button', { 'aria-label': 'Skip 0:12' })
  const button = page.makeEl('button', { 'aria-label': 'Activate AXRecentSecret' })
  const secret = page.makeEl('input', { type: 'password', name: 'login-password', 'aria-label': 'AXExistingSecret' })
  const custom = page.makeEl('div', { 'aria-label': 'Pointer deck' })
  custom.style.cursor = 'pointer'
  const transparent = page.makeEl('input', { type: 'checkbox', 'aria-label': 'Transparent checkbox' })
  transparent.style.opacity = '0'
  transparent.checkVisibility = ({ checkOpacity }) => !checkOpacity
  button.rect = { left: 20, top: 20, right: 140, bottom: 52, width: 120, height: 32 }
  secret.rect = { left: 20, top: 80, right: 140, bottom: 112, width: 120, height: 32 }
  secret.value = 'AXExistingSecret'
  rememberSecrets(1, 'https://app.example.org', ['AXRecentSecret'])
  page.doc.body.append(record, page.makeEl('button', { 'aria-label': 'Main control' }))
  record.append(host)
  const root = { mode: 'closed', host, getElementById: () => null,
    elementFromPoint: (x, y) => y >= 70 ? secret : x > 145 ? timer : button }
  let overlay = false
  let mutateBeforePress = false
  const domHit = page.doc.elementFromPoint
  page.doc.elementFromPoint = (x, y) => overlay ? page.doc.body : y < 120 ? host : domHit(x, y)
  timer.rect = { left: 150, top: 20, right: 240, bottom: 52, width: 90, height: 32 }
  const noncontrols = [
    page.makeEl('div', { tabindex: '-1', 'aria-label': 'Negative tab index' }),
    page.makeEl('div', { contenteditable: 'false', 'aria-label': 'Not editable' }),
    page.makeEl('div', { role: 'dialog', tabindex: '0', 'aria-label': 'Dialog container' }),
    page.makeEl('a', { 'aria-label': 'Anchor without destination' }),
    ...Array.from({ length: 61 }, () => page.makeEl('button', { 'aria-label': 'Transparent noise' })),
  ]
  for (const element of noncontrols.slice(4)) element.style.opacity = '0'
  let overlayOnFocus = false
  const extras = Array.from({ length: 61 }, () => page.makeEl('button', { 'aria-label': 'Extra control' }))
  for (const element of [button, secret, timer, custom, transparent, ...noncontrols, ...extras]) {
    element.isConnected = true
    element.getRootNode = () => root
    element.getAttributeNames = () => [...element.attrs.keys()]
    element.focus = () => {
      root.activeElement = element
      page.doc.activeElement = host
      if (overlayOnFocus) overlay = true
    }
  }
  const testsById = new Map([[4, button], [5, secret], [6, timer], [7, custom], [8, transparent],
    ...noncontrols.map((element, i) => [20 + i, element]), ...extras.map((element, i) => [200 + i, element])])
  const nodes = new Map([
    [1, { nodeType: 9, nodeName: '#document', backendNodeId: 1, nodeId: 1, childNodeCount: 1 }],
    [2, { nodeType: 1, nodeName: 'WIDGET-HOST', backendNodeId: 2, childNodeCount: 0,
      shadowRoots: [{ nodeType: 11, nodeName: '#document-fragment', backendNodeId: 3, shadowRootType: 'closed', childNodeCount: 2 }] }],
    [4, { nodeType: 1, nodeName: 'BUTTON', backendNodeId: 4 }],
    [5, { nodeType: 1, nodeName: 'INPUT', backendNodeId: 5, attributes: ['type', 'password', 'value', secret.value] }],
    [6, { nodeType: 1, nodeName: 'BUTTON', backendNodeId: 6 }],
  ])
  for (const [id, element] of [...testsById].slice(3)) {
    nodes.set(id, { nodeType: 1, nodeName: element.tagName, backendNodeId: id, attributes: [...element.attrs].flat() })
  }
  let failDoc = false
  let oversized = false
  let invalidNode = false
  let frameChurn = false
  let capControls = false
  let failSecret = false
  let submitEffect
  w.onCdp = async (method, params) => {
    const id = params.backendNodeId
    if (method === 'Runtime.evaluate' && params.objectGroup) return { result: { objectId: 'unnamed-main' } }
    if (method === 'Accessibility.getPartialAXTree') {
      w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameAttached', { frameId: 'ad-during-ax-name' })
      return { nodes: [{ backendDOMNodeId: id, name: { value: 'Main AX name' } }] }
    }
    if (method === 'DOM.getDocument') {
      assert.deepEqual(params, { depth: 0, pierce: true })
      if (failDoc) throw new Error('Unsupported')
      return { root: nodes.get(1) }
    }
    if (method === 'DOM.describeNode') {
      if (params.objectId === 'unnamed-main') return { node: { backendNodeId: 98 } }
      if (params.nodeId === 2) return { node: nodes.get(2) }
      if (id === 1) {
        const branch = Array.from({ length: 1600 }, (_, i) => ({ nodeType: oversized ? 1 : i % 2 ? 1 : 3,
          nodeName: oversized || i % 2 ? 'DIV' : '#text', backendNodeId: 1000 + i, childNodeCount: oversized ? 1 : 0 }))
        if (invalidNode) branch.unshift({ nodeType: 1, nodeName: 'DIV', backendNodeId: 95, childNodeCount: 1 })
        return { node: { children: [...branch, nodes.get(2)] } }
      }
      if (id === 95) throw new Error('No node with given id')
      if (id === 3) {
        if (frameChurn) w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameAttached', { frameId: 'ad' })
        return { node: { children: capControls ? [...extras.map((_, i) => nodes.get(200 + i)), nodes.get(5)]
          : [...noncontrols.map((_, i) => nodes.get(20 + i)), ...[4, 5, 6, 7, 8].map(i => nodes.get(i))] } }
      }
      if (id === 4 && !button.isConnected) throw new Error('No node with given id')
      return { node: nodes.get(id) }
    }
    if (method === 'DOM.resolveNode') {
      if (id === 4 && invalidNode) throw new Error('Node disappeared during scan')
      if (id === 5 && failSecret) throw new Error('Password node could not be verified')
      return { object: { objectId: String(id) } }
    }
    if (method === 'Runtime.callFunctionOn') {
      page.sandbox.closedTestNode = testsById.get(Number(params.objectId))
      page.sandbox.closedTestArgs = params.arguments[0].value
      return { result: { value: await page.evalExpr(`(${params.functionDeclaration}).call(closedTestNode, closedTestArgs)`) } }
    }
    if (method === 'DOM.getBoxModel') {
      const { left, top, right, bottom } = testsById.get(id).rect
      return { model: { border: [left, top, right, top, right, bottom, left, bottom] } }
    }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved' && mutateBeforePress) {
      button.setAttribute('aria-label', 'Repurposed control')
    }
    if (method === 'Input.insertText' && root.activeElement === secret) {
      secret.value += params.text
      return {}
    }
    if (method === 'Input.dispatchKeyEvent' && params.key === 'Backspace' && params.type === 'rawKeyDown') {
      assert.equal(secret._selected, true)
      secret.value = ''
      return {}
    }
    if (method === 'Input.dispatchKeyEvent' && params.key === 'Enter' && params.type === 'keyDown') {
      submitEffect?.()
      return {}
    }
  }
  const read = (source, extra) => w.run('browser_read', { what: 'snapshot', source, ...extra })
  const presses = () => w.calls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed').length
  const rootReads = () => w.calls.filter(c => c.method === 'DOM.getDocument').length
  assert.doesNotMatch((await read()).text, /closed-shadow/)
  assert.equal(rootReads(), 0)
  const echo = page.makeEl('button', { 'aria-label': 'Main echo AXExistingSecret' })
  const openPassword = page.makeEl('input', { type: 'password' })
  openPassword.value = 'ExistingSecret'
  page.doc.body.append(echo, openPassword, page.makeEl('button'))
  w.setTab('https://app.example.org/home?echo=AXExistingSecret', 'Title AXExistingSecret')
  const generationBeforeAx = S.frameGeneration.get(1)
  const shown = (await read('ax')).text
  const clicked = Number(shown.match(/\[(\d+)\] button "Activate ••••" \(closed-shadow\)/)?.[1])
  const typed = Number(shown.match(/\[(\d+)\] textbox "••••" \(closed-shadow\)/)?.[1])
  assert.ok(isAxRef(clicked) && isAxRef(typed), shown)
  const timerRef = Number(shown.match(/\[(\d+)\] button "Skip 0:12"/)?.[1])
  assert.ok(isAxRef(timerRef))
  assert.match(shown, /Main echo ••••/)
  assert.match(shown, /Title ••••/)
  assert.match(shown, /button "Main AX name"/)
  assert.notEqual(S.frameGeneration.get(1), generationBeforeAx)
  assert.match(shown, /\[\d+\] clickable "Pointer deck" \(closed-shadow\)/)
  assert.match(shown, /\[\d+\] checkbox "Transparent checkbox" \(closed-shadow\)/)
  assert.match(shown, /\?echo=••••/)
  assert.doesNotMatch(shown, /Negative tab index|Not editable|Dialog container|Anchor without destination|Transparent noise|reached its limit/)
  assert.doesNotMatch(shown, /AXExistingSecret|AXRecentSecret/)
  assert.doesNotMatch(JSON.stringify([...S.axRefs]), /AXExistingSecret|AXRecentSecret/)
  assert.doesNotMatch(JSON.stringify([...S.frameSnapshots]), /AXExistingSecret|AXRecentSecret/)
  assert.equal(w.calls.filter(c => c.method === 'DOM.describeNode' && c.params.backendNodeId >= 1000).length, 0)
  assert.equal(rootReads(), 1)
  const domAfterAx = (await read('dom')).text
  assert.match(domAfterAx, /Main echo ••••/)
  assert.doesNotMatch(domAfterAx, /AXExistingSecret|Main echo AX/)
  assert.equal(rootReads(), 1)
  const firstPage = (await read('ax', { limit: 1 })).text
  const cursor = Number(firstPage.match(/cursor=(\d+)/)?.[1])
  assert.ok(cursor)
  assert.match((await read('ax', { cursor })).text, /closed-shadow/)
  assert.equal(rootReads(), 2)
  assert.match((await read('ax', { diff: true })).text, /no changes/i)
  await w.request('snapshotScan', { tabId: 1, source: 'ax', autoObserve: true, expectedOrigin: 'https://app.example.org' })
  assert.equal(rootReads(), 3)
  await w.run('browser_input', { action: 'focus', ref: typed, observe: 'none' })
  assert.equal(root.activeElement, secret)
  const opsBeforeType = w.opLog.length
  const typedReply = await w.run('browser_input', { action: 'type', ref: typed, text: 'NewAxPassword!', clear: true })
  assert.equal(secret.value, 'NewAxPassword!')
  assert.match(typedReply.text, /Closed shadow field .* = ••••.*value updated/)
  assert.doesNotMatch(typedReply.text, /NewAxPassword!|unchanged/i)
  assert.equal(w.opLog.slice(opsBeforeType).some(c => c.op === 'snapshotScan'), false)
  const cached = S.recentSecrets.get(1)
  assert.ok(cached.values.size)
  for (const value of cached.values) assert.notEqual(typeof value, 'string')
  assert.doesNotMatch(JSON.stringify([...cached.values]), /NewAxPassword!/)
  submitEffect = () => { secret.value = '' }
  const submitClears = await w.run('browser_input', { action: 'type', ref: typed, text: 'ClearedOnEnter!', clear: true, submit: true })
  assert.equal(secret.value, '')
  assert.match(submitClears.text, /Closed shadow field .*\(value updated\)/)
  assert.doesNotMatch(submitClears.text, / = ••••|ClearedOnEnter!/)
  submitEffect = undefined
  const inputsBeforeOverlay = w.calls.filter(c => c.method === 'Input.insertText' || c.method === 'Input.dispatchKeyEvent').length
  overlayOnFocus = true
  await assert.rejects(w.run('browser_input', { action: 'type', ref: typed, text: 'Blocked', clear: true, submit: true }), /occluded/)
  assert.equal(w.calls.filter(c => c.method === 'Input.insertText' || c.method === 'Input.dispatchKeyEvent').length, inputsBeforeOverlay)
  overlayOnFocus = overlay = false
  for (const action of ['fill', 'check', 'select', 'scroll', 'upload']) {
    await assert.rejects(w.run('browser_input', { action, ref: typed }), { code: 'CLOSED_SHADOW_UNSUPPORTED_ACTION' })
  }
  await assert.rejects(w.run('browser_fill', { fields: [{ ref: typed, value: 'Blocked' }] }), { code: 'CLOSED_SHADOW_UNSUPPORTED_ACTION' })
  await assert.rejects(w.run('browser_screenshot', { mode: 'element', ref: typed }), { code: 'CLOSED_SHADOW_UNSUPPORTED_ACTION' })
  await assert.rejects(getOps().act({ kind: 'scroll', tabId: 1, ref: typed }), /CLOSED_SHADOW_UNSUPPORTED_ACTION/)
  await w.run('browser_input', { action: 'hover', ref: clicked, observe: 'none' })
  const click = (ref, session) => w.run('browser_click', { ref, observe: 'none' }, session)
  record.setAttribute('data-row-key', 'record-B')
  await assert.rejects(getOps().act({ kind: 'clickRef', tabId: 1, ref: clicked, refOwner: S.axRefs.get(clicked).owner }), /TARGET_CHANGED/)
  assert.equal(presses(), 0)
  record.setAttribute('data-row-key', 'record-A')
  timer.setAttribute('aria-label', 'Skip 0:11')
  let instant = false
  timer.scrollIntoView = ({ behavior }) => { instant = behavior === 'instant' }
  await click(timerRef)
  assert.ok(instant)
  await click(clicked)
  assert.equal(presses(), 2)
  assert.equal(w.calls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseReleased').length, 2)
  await w.run('browser_read', { what: 'snapshot' }, 'other-session')
  await assert.rejects(click(clicked, 'other-session'), /no longer valid/)
  overlay = true
  await assert.rejects(click(clicked), /occluded/)
  overlay = false
  mutateBeforePress = true
  await assert.rejects(click(clicked), /changed/i)
  mutateBeforePress = false
  const renamed = Number((await read('ax')).text.match(/\[(\d+)\] button "Repurposed control"/)?.[1])
  assert.ok(isAxRef(renamed))
  button.isConnected = false
  await assert.rejects(click(renamed), /no longer valid/)
  assert.equal(presses(), 2)
  invalidNode = frameChurn = true
  assert.match((await read('ax')).text, /closed-shadow[\s\S]*could not be read/)
  invalidNode = frameChurn = false
  assert.match((await read('ax', { selector: '#closed-host' })).text, /closed-shadow/)
  w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', {
    frame: { id: 'main-frame', loaderId: 'next', url: 'https://app.example.org/home' },
  })
  assert.equal(S.axRefs.size, 0)
  assert.equal(S.recentSecrets.size, 0)
  await assert.rejects(click(typed), /no longer valid/)
  assert.equal(presses(), 2)
  oversized = true
  secret.value = 'HiddenBeyondNodeBudget'
  echo.setAttribute('aria-label', 'Main echo ' + secret.value)
  const exhausted = (await read('ax')).text
  assert.match(exhausted, /reached its limit/)
  assert.doesNotMatch(exhausted, /HiddenBeyondNodeBudget|Main echo/)
  assert.doesNotMatch(JSON.stringify([...S.frameSnapshots]), /HiddenBeyondNodeBudget/)
  oversized = false
  failDoc = true
  assert.match((await read('ax')).text, /could not be read/)
  const beforeDenied = rootReads()
  await addProtectedSite('app.example.org')
  await assert.rejects(getOps().snapshotScan({ tabId: 1, source: 'ax' }), /USER_DENIED_SENSITIVE/)
  assert.equal(rootReads(), beforeDenied)

  await removeProtectedSite('app.example.org')
  failDoc = false
  w.setTab('https://app.example.org/cap', 'Closed scan cap')
  w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', {
    frame: { id: 'main-frame', loaderId: 'closed-cap', url: 'https://app.example.org/cap' },
  })
  capControls = true
  secret.value = 'PasswordAfterSixty'
  echo.setAttribute('aria-label', 'Main echo ' + secret.value)
  w.setTitle('Title ' + secret.value)
  const capped = (await read('ax')).text
  assert.equal(capped.match(/\(closed-shadow\)/g)?.length, 60)
  assert.match(capped, /Main echo ••••/)
  assert.match(capped, /reached its limit/)
  const rootReadsAfterCap = rootReads()
  const domAfterCap = (await read('dom')).text
  assert.match(domAfterCap, /Main echo ••••/)
  for (const text of [capped, domAfterCap, JSON.stringify([...S.frameSnapshots])]) {
    assert.doesNotMatch(text, /PasswordAfterSixty/)
  }
  assert.equal(rootReads(), rootReadsAfterCap)

  failSecret = true
  secret.value = 'UnverifiedClosedValue'
  echo.setAttribute('aria-label', 'Main echo ' + secret.value)
  w.setTitle('Title ' + secret.value)
  const unverified = await w.request('snapshotScan', { tabId: 1, source: 'ax', diff: true })
  assert.doesNotMatch(JSON.stringify(unverified), /UnverifiedClosedValue|Main echo/)
  assert.doesNotMatch(JSON.stringify([...S.frameSnapshots]), /UnverifiedClosedValue/)
  const rootReadsAfterFailure = rootReads()
  assert.doesNotMatch((await read('dom')).text, /UnverifiedClosedValue|Main echo/)
  assert.equal(rootReads(), rootReadsAfterFailure)

  failSecret = capControls = false
  const pinRef = Number((await read('ax')).text.match(/\[(\d+)\] textbox "••••" \(closed-shadow\)/)?.[1])
  assert.ok(isAxRef(pinRef))
  submitEffect = () => {
    const destination = 'https://app.example.org/complete?pin=' + secret.value
    w.setTab(destination, 'Accepted PIN ' + secret.value)
    w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', {
      frame: { id: 'main-frame', loaderId: 'pin-complete', url: destination },
    })
  }
  const pinReceipt = await w.run('browser_input', { action: 'type', ref: pinRef, text: '4827', clear: true, submit: true })
  assert.match(pinReceipt.text, /Accepted PIN ••••/)
  assert.match(pinReceipt.text, /\/complete\?pin=••••/)
  assert.doesNotMatch(pinReceipt.text, /4827/)

  const pinRef2 = Number((await read('ax')).text.match(/\[(\d+)\] textbox "••••" \(closed-shadow\)/)?.[1])
  assert.ok(isAxRef(pinRef2))
  submitEffect = () => {
    const destination = 'https://app.example.org/done?pin=' + secret.value
    echo.setAttribute('aria-label', 'Done echo ' + secret.value)
    w.setTab(destination, 'Done PIN ' + secret.value)
    w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', {
      frame: { id: 'main-frame', loaderId: 'pin-page', url: destination },
    })
  }
  const pinPageReceipt = await w.run('browser_input', { action: 'type', ref: pinRef2, text: '7391', clear: true, submit: true, observe: 'page' })
  assert.match(pinPageReceipt.text, /Done PIN ••••/)
  assert.match(pinPageReceipt.text, /\/done\?pin=••••/)
  assert.match(pinPageReceipt.text, /Done echo ••••/)
  assert.doesNotMatch(pinPageReceipt.text, /7391/)
  assert.equal(S.actionSecrets.size, 0, 'action secretToken must be consumed once observe=page finishes')

  // Astra R4 #1, #2, #3 + R5 #1, #3, #4, #5, #6: separate type (with consecutive spaces) then click submit whose label echoes PIN + concurrent isolation + missing token skip + stopOnNav=false batch step 2 + alert preserves unverified doc
  const submitBtn = page.makeEl('button', { id: 'pin-submit', 'aria-label': 'Submit PIN' })
  submitBtn.rect = { left: 20, top: 200, right: 140, bottom: 232, width: 120, height: 32 }
  page.doc.body.append(submitBtn)
  let onMainClick
  const origOnCdp31 = w.onCdp
  w.onCdp = async (method, params) => {
    const res = await origOnCdp31(method, params)
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') onMainClick?.()
    return res
  }
  const snapBeforeSep = (await read('ax')).text
  const pinRef3 = Number(snapBeforeSep.match(/\[(\d+)\] textbox "••••" \(closed-shadow\)/)?.[1])
  assert.ok(isAxRef(pinRef3))
  await w.run('browser_input', { action: 'type', ref: pinRef3, text: '61  94', clear: true, observe: 'none' })
  submitBtn.setAttribute('aria-label', 'Confirm 61 94')
  onMainClick = () => {
    const destination = 'https://app.example.org/after-click?pin=61+94'
    echo.setAttribute('aria-label', 'Click echo 61 94')
    w.setTab(destination, 'Click PIN 61 94')
    w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', {
      frame: { id: 'main-frame', loaderId: 'pin-click', url: destination },
    })
  }
  const sepClick = await w.run('browser_click', { selector: '#pin-submit', observe: 'page' })
  onMainClick = undefined
  submitBtn.setAttribute('aria-label', 'Submit PIN')
  assert.match(sepClick.text, /Click PIN ••••/)
  assert.match(sepClick.text, /\/after-click\?pin=••••/)
  assert.match(sepClick.text, /Click echo ••••/)
  assert.doesNotMatch(sepClick.text, /61\s+94/)
  assert.equal(S.actionSecrets.size, 0)

  // Missing/cleared secretToken skips autoObserve instead of leaking landing page
  const missingObs = await w.request('snapshotScan', {
    tabId: 1, mode: 'page', autoObserve: true, expectedOrigin: 'https://app.example.org', secretTokens: ['missing-token'],
  })
  assert.equal(missingObs.skipped, true)

  // Alert dialog does not clear unverified closed-shadow doc mark and hides unverified receipt metadata
  const { markClosedSecretsUnverified: markUnv31, hasUnverifiedClosedSecrets: hasUnv31, clearClosedSecretsUnverified: clearUnv31 } =
    await import('../plugin/vendor/extension/sw/recent-secrets.js')
  markUnv31(1, 'https://app.example.org', 'unv-alert-doc')
  onMainClick = () => { S.dialogs.set(1, { type: 'alert', message: 'Alert LeakSecret' }) }
  const alertClick = await w.run('browser_click', { selector: '#pin-submit', observe: 'none' })
  onMainClick = undefined
  S.dialogs.delete(1)
  assert.doesNotMatch(alertClick.text, /LeakSecret/)
  assert.equal(hasUnv31(1, 'https://app.example.org', 'unv-alert-doc'), true, 'alert dialog must preserve unverified doc mark')
  clearUnv31(1)

  // Concurrent snapshot on same tab cannot consume another action's secretToken
  const raceScan = await w.request('snapshotScan', { tabId: 1, source: 'ax' })
  const pinRef4 = Number(raceScan.lines.join('\n').match(/\[(\d+)\] textbox "••••" \(closed-shadow\)/)?.[1])
  assert.ok(isAxRef(pinRef4))
  submitEffect = () => {
    const destination = 'https://app.example.org/race?pin=' + secret.value
    echo.setAttribute('aria-label', 'Race echo ' + secret.value)
    w.setTab(destination, 'Race PIN ' + secret.value)
    w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', {
      frame: { id: 'main-frame', loaderId: 'pin-race', url: destination },
    })
  }
  const raceAct = await w.request('act', { tabId: 1, kind: 'type', ref: pinRef4, text: '8253', clear: true, submit: true, receipt: true })
  assert.ok(raceAct.secretToken)
  // Unrelated snapshot without secretToken does not consume raceAct.secretToken
  await w.request('snapshotScan', { tabId: 1, mode: 'page' })
  assert.equal(S.actionSecrets.has(raceAct.secretToken), true)
  const ownObs = await w.request('snapshotScan', { tabId: 1, mode: 'page', autoObserve: true, expectedOrigin: 'https://app.example.org', secretTokens: [raceAct.secretToken] })
  assert.doesNotMatch(JSON.stringify(ownObs), /8253/)
  assert.equal(S.actionSecrets.has(raceAct.secretToken), false)

  // Batch with stopOnNav=false: step 1 submits closed PIN & navigates same-origin, step 2 receipt & trailing observe=page both redact PIN
  const pinRef5 = Number((await read('ax')).text.match(/\[(\d+)\] textbox "••••" \(closed-shadow\)/)?.[1])
  submitEffect = () => {
    const destination = 'https://app.example.org/batch-done?pin=' + secret.value
    echo.setAttribute('aria-label', 'Batch echo ' + secret.value)
    w.setTab(destination, 'Batch PIN ' + secret.value)
    w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', {
      frame: { id: 'main-frame', loaderId: 'pin-batch', url: destination },
    })
  }
  onMainClick = () => {
    w.setTitle('Step2 PIN 3518')
  }
  const batchPin = await w.run('browser_batch', {
    steps: [
      { action: 'type', ref: pinRef5, text: '3518', clear: true, submit: true },
      { action: 'click', selector: '#pin-submit' },
    ],
    stopOnNav: false,
    observe: 'page',
  })
  onMainClick = undefined
  assert.match(batchPin.text, /Batch PIN ••••/)
  assert.match(batchPin.text, /Step2 PIN ••••/)
  assert.match(batchPin.text, /\/batch-done\?pin=••••/)
  assert.match(batchPin.text, /Batch echo ••••/)
  assert.doesNotMatch(batchPin.text, /3518/)
  assert.equal(S.actionSecrets.size, 0)
  w.onCdp = origOnCdp31
})

test('32. v2.2 macOS companion detection and native-dialog hints are optional and localized', () => {
  let lookups = 0
  const companion = { tools: { get(name, scope) { lookups++; return name === 'desktop_observe' && scope === 'agent' ? {} : undefined } } }
  assert.equal(hasDesktopCompanion(companion, 'agent', 'linux'), false)
  assert.equal(lookups, 0)
  assert.equal(hasDesktopCompanion(companion, 'agent', 'darwin'), true)
  assert.equal(hasDesktopCompanion(companion, 'another-agent', 'darwin'), false)
  assert.equal(hasDesktopCompanion({ get tools() { throw new Error('Uninjected') } }, 'agent', 'darwin'), false)
  for (const locale of ['zh', 'en', 'ru']) {
    setPluginLocale(locale)
    const msg = new Error('FILE_ACCESS_OFF chrome://extensions')
    assert.match(uploadError(msg, false, true).message, /desktop_observe[\s\S]*desktop_click/)
    assert.doesNotMatch(uploadError(msg, false, false).message, /desktop_observe/)
    assert.match(chooserNote({ fileChooser: { folder: true } }, 1, true), /desktop_observe/)
    assert.doesNotMatch(chooserNote({ fileChooser: { folder: true } }, 1, false), /desktop_observe/)
    assert.match(downloadHint(true), /desktop_observe/)
    assert.equal(downloadHint(false), '')
  }
  setPluginLocale('en')
})

test('33. v2.2 cross-site action receipts scan only the target document and fail closed', async (t) => {
  const w = await createBridgeWorld(t)
  await setCursorPace('off', 'test')
  const { frameAction, scanPage } = await import('../plugin/vendor/extension/sw/frames.js')
  const childUrl = 'https://frames.example.net/form'
  const child = makePage(childUrl, 'Form')
  const sibling = makePage('https://sibling.example.net/', 'Sibling')
  child.doc.hasFocus = () => false
  const childWin = vm.runInContext('window', child.ctx)
  const siblingWin = vm.runInContext('window', sibling.ctx)
  const mainWin = { frames: [childWin, siblingWin] }
  mainWin.parent = mainWin.top = mainWin
  child.sandbox.parent = child.sandbox.top = sibling.sandbox.parent = sibling.sandbox.top = mainWin
  const checkbox = child.makeEl('input', { type: 'checkbox', 'aria-label': 'Accept' })
  const field = child.makeEl('input', { 'aria-label': 'First name' })
  const password = child.makeEl('input', { type: 'password', 'aria-label': 'Password' })
  const button = child.makeEl('button', { 'aria-label': 'Add result' })
  const echo = child.makeEl('button', { 'aria-label': 'Echo' })
  const heading = child.makeEl('h2', {}, 'Original heading')
  const status = child.makeEl('div', { role: 'status' }, 'Waiting')
  const alert = child.makeEl('div', { role: 'alert' }, 'Original alert')
  const message = child.makeEl('span', {}, 'Original message')
  const mixed = child.makeEl('div')
  const directText = { nodeType: 3, nodeValue: 'Original direct text' }
  const icon = child.makeEl('span', {}, 'Status icon')
  mixed.rect = { left: 160, top: 245, right: 280, bottom: 275, width: 120, height: 30 }
  icon.rect = { ...mixed.rect }
  mixed.append(icon)
  Object.defineProperties(mixed, {
    childNodes: { get: () => [directText, icon] },
    innerText: { get: () => directText.nodeValue + ' ' + icon.innerText },
  })
  const select = child.makeEl('select', { 'aria-label': 'Color' })
  select.options = [{ value: 'blue', textContent: 'Blue' }, { value: 'red', textContent: 'Red' }]
  for (const [i, element] of [heading, status, alert, select, message].entries()) {
    element.rect = { left: 160, top: 60 + i * 36, right: 280, bottom: 90 + i * 36, width: 120, height: 30 }
  }
  field.rect = { left: 20, top: 60, right: 140, bottom: 92, width: 120, height: 32 }
  password.rect = { left: 20, top: 100, right: 140, bottom: 112, width: 120, height: 12 }
  echo.rect = { left: 20, top: 170, right: 140, bottom: 202, width: 120, height: 32 }
  button.rect = { left: 20, top: 120, right: 140, bottom: 152, width: 120, height: 32 }
  child.doc.body.append(checkbox, field, password, button, echo, heading, status, alert, select, message, mixed)
  sibling.doc.body.append(sibling.makeEl('button', { 'aria-label': 'Sibling never scanned' }))
  const topMeta = { href: 'https://app.example.org/home', path: [], origin: 'https://app.example.org', width: 1280, height: 800 }
  const meta = (href, path) => ({ href, path, origin: new URL(href).origin, width: 300, height: 240 })
  const windows = () => [
    { frameId: 0, documentId: 'main', result: topMeta },
    ...(childDoc ? [{ frameId: 2, documentId: childDoc, result: meta(activeChildUrl, [0]) }] : []),
    { frameId: 3, documentId: 'sibling', result: meta(sibling.sandbox.location.href, [1]) },
  ]
  let childDoc = 'first-child', activeChildUrl = childUrl, onPress
  Object.defineProperty(child.sandbox, 'origin', { get: () => child.loc.origin })
  const navigation = event()
  child.sandbox.navigation = { currentEntry: { id: 'entry-1' }, addEventListener: (_, fn) => navigation.addListener(fn) }
  const scanned = []
  let onScan
  const oldExec = w.chrome.scripting.executeScript
  w.chrome.scripting.executeScript = async (spec) => {
    if (spec.target?.allFrames && spec.world === 'ISOLATED') return windows()
    if (spec.target?.allFrames && spec.func) return windows().map(frame => ({ ...frame, result: frame.result.href }))
    if (spec.target?.frameIds) {
      const result = windows().filter(frame => spec.target.frameIds.includes(frame.frameId))
      if (spec.args?.[3] && result[0]?.frameId === 2) {
        child.loc.href = activeChildUrl
        result[0].result = await child.evalExpr(`(${spec.func})(...${JSON.stringify(spec.args)})`)
      }
      return result
    }
    if (spec.target?.documentIds?.includes('main')) {
      const point = spec.args?.[2]
      const childRect = { x: 300, y: 100, sx: 1, sy: 1, left: 300, top: 100, right: 600, bottom: 340, aligned: true }
      const siblingRect = { ...childRect, x: 650, left: 650, right: 950 }
      const result = String(spec.func).includes('isMasked') ? []
        : point?.map ? { ok: true, x: point.x - childRect.x, y: point.y - childRect.y }
        : point ? true : { ...topMeta, children: { 0: childRect, 1: siblingRect } }
      return [{ frameId: 0, documentId: 'main', result }]
    }
    const doc = windows().find(frame => spec.target?.documentIds?.includes(frame.documentId))
    if (!doc) return spec.target?.documentIds ? [] : oldExec(spec)
    const page = doc.frameId === 2 ? child : sibling
    const func = spec.func.name === 'frameAction' ? frameAction : scanPage
    if (func === scanPage) {
      scanned.push(doc.frameId)
      await onScan?.()
    }
    return [{ ...doc, result: await page.evalExpr(`(${func})(...${JSON.stringify(spec.args)})`) }]
  }
  w.onCdp = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
      onPress?.()
      return {}
    }
    if (method === 'Input.insertText' && child.doc.activeElement) {
      child.doc.activeElement.value += params.text
      echo.setAttribute('aria-label', 'Echo ' + params.text)
      return {}
    }
  }
  const snap = await w.request('frameSnapshot', { tabId: 1, paths: [[0], [1]], scope: 'all' })
  const ref = name => snap.groups[0].rows.find(row => row.line.includes('"' + name + '"')).ref
  const toggleRef = ref('Accept'), addRef = ref('Add result'), fieldRef = ref('First name'), passwordRef = ref('Password'), selectRef = ref('Color')
  await w.run('browser_read', { what: 'snapshot' })
  const click = (ref, observe) => w.run('browser_click', { ref, observe })
  const scanOnlyChild = () => { assert.deepEqual(scanned, [2, 2]); scanned.length = 0 }

  scanned.length = 0
  const opsBeforeLocal = w.opLog.length
  const cdpBeforeLocal = w.calls.length
  onPress = () => { checkbox.checked = !checkbox.checked }
  assert.match((await click(toggleRef)).text, /Changes in the target cross-site frame[\s\S]*\[~\].*Accept/i)
  scanOnlyChild()
  onPress = () => child.doc.body.append(child.makeEl('button', { 'aria-label': 'Added inside target' }, '', { left: 170, top: 20, width: 120, height: 30 }))
  assert.match((await click(addRef)).text, /Changes in the target cross-site frame[\s\S]*\[\+\].*Added inside target/i)
  scanOnlyChild()
  const filled = await w.run('browser_fill', { fields: [{ ref: fieldRef, value: 'Alice' }] })
  assert.match(filled.text, /Changes in the target cross-site frame[\s\S]*\[~\].*Alice/i)
  scanOnlyChild()
  assert.equal(w.opLog.slice(opsBeforeLocal).some(c => c.op === 'snapshotScan'), false)
  assert.equal(w.calls.slice(cdpBeforeLocal).some(c => c.method === 'Runtime.evaluate' && c.params.expression.includes('collectSecrets')), false)
  const opsBeforePage = w.opLog.length
  await click(toggleRef, 'page')
  scanOnlyChild()
  assert.equal(w.opLog.slice(opsBeforePage).filter(c => c.op === 'snapshotScan').length, 1)
  password.addEventListener('change', () => {
    echo.setAttribute('aria-label', 'Echo ' + password.value)
  })
  const typedPassword = await w.run('browser_input', { action: 'fill', ref: passwordRef, value: 'RecentlyTypedPassword!' })
  assert.match(typedPassword.text, /••••/)
  assert.doesNotMatch(typedPassword.text, /RecentlyTypedPassword!/)
  scanOnlyChild()
  onPress = () => password.focus()
  const typeReply = await w.run('browser_input', { action: 'type', ref: passwordRef, text: 'NewlyTypedFrameSecret!' })
  assert.match(typeReply.text, /••••/)
  assert.doesNotMatch(typeReply.text, /NewlyTypedFrameSecret!/)
  scanOnlyChild()
  assert.equal(child.doc.hasFocus(), false)
  onPress = () => { child.doc.activeElement = null }
  const inputCount = w.calls.filter(c => c.method === 'Input.insertText').length
  await assert.rejects(w.run('browser_input', { action: 'type', ref: fieldRef, text: 'No focus' }), { code: 'FRAME_REF_FOCUS' })
  assert.equal(w.calls.filter(c => c.method === 'Input.insertText').length, inputCount)
  assert.deepEqual(scanned.splice(0), [2])
  onPress = () => field.focus()
  field.value = ''
  const otpType = await w.run('browser_input', { action: 'type', ref: fieldRef, text: '918274' })
  assert.match(otpType.text, /••••/)
  assert.doesNotMatch(otpType.text, /918274/)
  scanOnlyChild()
  field.addEventListener('change', () => { echo.setAttribute('aria-label', 'Code echo ' + field.value) })
  const otpFill = await w.run('browser_input', { action: 'fill', ref: fieldRef, value: '527316' })
  assert.match(otpFill.text, /••••/)
  assert.doesNotMatch(otpFill.text, /918274|527316/)
  scanOnlyChild()
  onPress = () => {
    child.doc.title = 'Updated document title'
    heading.innerText = 'Updated heading'
    status.innerText = 'Completed'
    alert.innerText = 'New warning'
    message.innerText = 'New body text'
  }
  const textDiff = (await click(addRef)).text
  for (const changed of ['Updated document title', 'Updated heading', 'Completed', 'New warning', 'New body text']) {
    assert.match(textDiff, new RegExp('\\[~\\].*' + changed))
  }
  scanOnlyChild()
  password.value = 'PasswordBeforeABC'
  let baselineToken
  let beforeMatcher
  onPress = () => {
    const [token, baseline] = [...S.frameObservations].at(-1) || []
    baselineToken = token
    beforeMatcher = baseline?.protectedValues?.rules.find(rule => rule.equals(password.value))
    password.value = 'PasswordAfterABCD'
    status.innerText = 'Previous: PasswordBeforeABC; current: PasswordAfterABCD'
  }
  const maskedDiff = (await click(addRef)).text
  assert.match(maskedDiff, /\[~\].*••••.*value updated/i)
  assert.match(maskedDiff, /\[~\] Previous: ••••; current: ••••/)
  assert.doesNotMatch(maskedDiff, /PasswordBeforeABC|PasswordAfterABCD/)
  assert.ok(beforeMatcher, 'the prior value had a protected matcher during the action')
  assert.equal(beforeMatcher.equals('PasswordBeforeABC'), false, 'the matcher was erased after the diff')
  assert.equal(S.frameObservations.has(baselineToken), false)
  scanOnlyChild()
  // Astra R4 #6: sensitive value with consecutive spaces keeps identical cross-frame ref across deferRedaction scans
  password.value = 'Space  Secret'
  echo.setAttribute('aria-label', 'Confirm Space  Secret')
  const spaceSnap = await w.request('frameSnapshot', { tabId: 1, paths: [[0]], scope: 'all' })
  const spaceRef = spaceSnap.groups[0].rows.find(row => row.line.includes('"Confirm ••••"')).ref
  scanned.length = 0
  onPress = undefined
  const spaceClick = await click(spaceRef)
  assert.doesNotMatch(spaceClick.text, /Space  Secret/)
  scanOnlyChild()

  // Astra R4 #7: user takeover / rejection before diff call still disposes frame baseline matcher in finally
  let takeoverToken, takeoverMatcher
  const { addPreHook: addTakeoverHook } = await import('../plugin/vendor/extension/sw/dispatch.js')
  const stopTakeoverHook = addTakeoverHook(async ({ op, args }) => {
    if (op === 'frameObserve' && args.token && !args.discard) {
      throw new Error('USER_ACTIVE pointer')
    }
  })
  onPress = () => {
    const [token, baseline] = [...S.frameObservations].at(-1) || []
    takeoverToken = token
    takeoverMatcher = baseline?.protectedValues?.rules.find(rule => rule.equals(password.value))
  }
  try {
    await click(addRef)
  } finally {
    stopTakeoverHook()
  }
  assert.ok(takeoverMatcher, 'baseline matcher existed before takeover')
  assert.equal(takeoverMatcher.equals('Space  Secret'), false, 'takeover-rejected diff must still dispose matcher via discard')
  assert.equal(S.frameObservations.has(takeoverToken), false)
  assert.deepEqual(scanned.splice(0), [2])

  // Astra R4 #7: multi-frame beginFrameObservation partial failure disposes already-acquired token
  const sibRef = snap.groups[1].rows[0].ref
  let multiCalls = 0
  const stopMultiHook = addTakeoverHook(async ({ op, args }) => {
    if (op === 'frameObserve' && !args.lockOnly && !args.discard && ++multiCalls === 2) await releaseTab(1)
  })
  try {
    await assert.rejects(w.run('browser_fill', { fields: [{ ref: fieldRef, value: 'x' }, { ref: sibRef, value: 'y' }] }), /控制已被用户放开/)
  } finally {
    stopMultiHook()
  }
  assert.equal(S.frameObservations.size, 0, 'multi-frame partial baseline failure must discard earlier tokens')
  await w.run('browser_read', { what: 'snapshot' })
  scanned.length = 0

  echo.setAttribute('aria-label', 'Confirm ' + password.value)
  const echoSnap = await w.request('frameSnapshot', { tabId: 1, paths: [[0]], scope: 'all' })
  const echoRef = echoSnap.groups[0].rows.find(row => row.line.includes('"Confirm ••••"')).ref
  scanned.length = 0
  let dialogToken, dialogMatcher
  onPress = () => {
    const [token, baseline] = [...S.frameObservations].at(-1) || []
    dialogToken = token
    dialogMatcher = baseline?.protectedValues?.rules.find(rule => rule.equals(password.value))
    S.dialogs.set(1, { type: 'alert', message: 'Dialog opened' })
  }
  const dialogClick = await click(echoRef)
  S.dialogs.delete(1)
  assert.doesNotMatch(dialogClick.text, /PasswordAfterABCD/)
  assert.ok(dialogMatcher, 'baseline matcher existed before dialog')
  assert.equal(dialogMatcher.equals('PasswordAfterABCD'), false, 'dialog-skipped diff must still dispose matcher in finally')
  assert.equal(S.frameObservations.has(dialogToken), false)
  assert.deepEqual(scanned.splice(0), [2])
  const mainPassword = w.page.makeEl('input', { type: 'password' })
  mainPassword.value = 'MainPageAutofillSecret'
  w.page.doc.body.append(mainPassword)
  const metadataStart = w.calls.length
  onPress = () => {
    w.setTitle('Autofill: ' + mainPassword.value)
    directText.nodeValue = 'Updated direct text'
  }
  const mixedDiff = (await click(addRef)).text
  assert.match(mixedDiff, /\[~\] Updated direct text/)
  assert.doesNotMatch(mixedDiff, /MainPageAutofillSecret|Autofill:|Status icon/)
  assert.equal(w.calls.slice(metadataStart).some(c => c.method === 'Runtime.evaluate' && c.params.expression.includes('collectSecrets')), false)
  w.setTitle('Home')
  scanOnlyChild()
  onPress = () => {
    // Same URL and documentId, with a replaceState-style entry change.
    child.sandbox.navigation.currentEntry = { id: 'entry-2' }
    navigation.emit()
  }
  assert.match((await click(addRef)).text, /target cross-site frame changed or could not be verified/i)
  assert.deepEqual(scanned.splice(0), [2])
  onPress = undefined
  assert.match((await click(toggleRef)).text, /controls and status text .* unchanged/i)
  scanOnlyChild()
  await click(toggleRef, 'none')
  assert.deepEqual(scanned, [])
  await w.run('browser_click', { x: 650, y: 50 })
  assert.deepEqual(scanned, [])

  await addProtectedSite('unrelated.example.org')
  checkbox.checked = false
  select.addEventListener('change', () => { status.innerText = 'Selected blue' })
  field.addEventListener('focus', () => { status.innerText = 'Focused field' })
  for (const [action, args, expected] of [
    ['fill', { ref: fieldRef, value: 'Safe change' }, /Safe change/],
    ['check', { ref: toggleRef, checked: true }, /Accept/],
    ['select', { ref: selectRef, value: 'blue' }, /Selected blue/],
    ['focus', { ref: fieldRef }, /Focused field/],
  ]) {
    if (action === 'focus') {
      field.focus = () => {
        child.doc.activeElement = field
        field.dispatchEvent(new child.sandbox.Event('focus'))
      }
    }
    const reply = await w.run('browser_input', { action, ...args })
    assert.match(reply.text, /Changes in the target cross-site frame/)
    assert.match(reply.text, expected)
    scanOnlyChild()
  }
  await removeProtectedSite('unrelated.example.org')

  // A new document with the same origin, path and frameId still invalidates the receipt.
  onPress = () => { childDoc = 'replacement' }
  assert.match((await click(toggleRef)).text, /target cross-site frame changed or could not be verified/i)
  assert.deepEqual(scanned.splice(0), [2])
  childDoc = 'first-child'

  // The automatic path stays silent for protected frames, even after permission changed mid-action.
  const origPressed = w.onCdp
  onPress = undefined
  w.onCdp = async (method, params) => {
    const result = origPressed(method, params)
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
      activeChildUrl = 'https://protected-frame.example.net/secret'
      await addProtectedSite('protected-frame.example.net')
    }
    return result
  }
  const protectedReceipt = await click(toggleRef)
  assert.match(protectedReceipt.text, /target cross-site frame changed or could not be verified/i)
  assert.doesNotMatch(protectedReceipt.text, /secret|target cross-site frame is unchanged/i)
  assert.deepEqual(scanned.splice(0), [2])
  assert.equal(w.confirmWindowsOpened, 0)
  await removeProtectedSite('protected-frame.example.net')
  activeChildUrl = childUrl
  w.onCdp = origPressed

  // Release between action and observation, when the browser receives the receipt call.
  const { addPreHook } = await import('../plugin/vendor/extension/sw/dispatch.js')
  const removeHook = addPreHook(async ({ op, args }) => {
    if (op === 'frameObserve' && args.token) await releaseTab(1)
  })
  let attaches = 0
  w.chrome.debugger.attach = async () => { attaches++ }
  const detached = await click(toggleRef)
  removeHook()
  assert.match(detached.text, /target cross-site frame changed or could not be verified/i)
  assert.equal(attaches, 0)
  assert.deepEqual(scanned.splice(0), [2])

  await w.run('browser_read', { what: 'snapshot' })
  attaches = 0
  const pressCount = () => w.calls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed').length
  const epoch = S.controlEpoch.get(1)
  onScan = async () => { throw new Error('Baseline temporarily unavailable') }
  const beforeFallback = pressCount()
  assert.match((await click(toggleRef)).text, /target cross-site frame changed or could not be verified/i)
  assert.equal(pressCount(), beforeFallback + 1)
  assert.equal(w.opLog.filter(c => c.op === 'act').at(-1).args.controlEpoch, epoch)
  const beforeRelease = pressCount()
  const beforeAct = w.opLog.filter(c => c.op === 'act').length
  onScan = async () => { await releaseTab(1) }
  await assert.rejects(click(toggleRef), /控制已被用户放开/)
  assert.equal(w.opLog.filter(c => c.op === 'act').length, beforeAct)
  assert.equal(pressCount(), beforeRelease)
  assert.equal(attaches, 0)
})

test('34. recent-secret matching expires actively, with v2.1.2 manifest permissions preserved', async (t) => {
  const w = await createBridgeWorld(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const origin = 'https://app.example.org'
  rememberSecrets(1, origin, ['First value!'])
  const entry = S.recentSecrets.get(1)
  const [firstRule] = entry.values
  t.mock.timers.tick(14_000)
  rememberSecrets(1, origin, ['Second value!'])
  t.mock.timers.tick(999)
  assert.equal(S.recentSecrets.get(1), entry)
  assert.equal(makeSecretRedactor(getRecentSecrets(1, origin))('First value! Second value!'), '•••• ••••')
  t.mock.timers.tick(1)
  assert.equal(entry.values.size, 1, 'the first rule is removed by its timer without a lookup')
  t.mock.timers.tick(1_000)
  assert.equal(makeSecretRedactor(getRecentSecrets(1, origin))('First value! Second value!'), 'First value! ••••')
  assert.equal(firstRule.equals('First value!'), false)
  t.mock.timers.tick(13_000)
  assert.equal(S.recentSecrets.has(1), false)
  assert.equal(entry.values.size, 0)
  rememberSecrets(1, origin, ['Seen again!'], 1)
  t.mock.timers.tick(14_000)
  rememberSecrets(1, origin, ['Seen again!'], 1)
  t.mock.timers.tick(2_000)
  assert.equal(makeSecretRedactor(getRecentSecrets(1, origin))('Seen again!'), '••••')
  t.mock.timers.tick(13_000)
  assert.equal(S.recentSecrets.has(1), false)
  const { clearRecentSecrets, markClosedSecretsUnverified, hasUnverifiedClosedSecrets, clearClosedSecretsUnverified } =
    await import('../plugin/vendor/extension/sw/recent-secrets.js')
  markClosedSecretsUnverified(1, origin, 'doc-A')
  rememberSecrets(1, origin, ['Value15s!'], 1)
  t.mock.timers.tick(16_000)
  assert.equal(getRecentSecrets(1, origin).length, 0, 'secret value still expires at 15s')
  assert.equal(hasUnverifiedClosedSecrets(1, origin, 'doc-A'), true, 'unverified mark stays bound to same document past 15s')
  // Astra R4 #4: URL hash change (navigatedWithinDocument + tabs.onUpdated without loading) must NOT clear unverified mark
  S.mainDocuments.set(1, { id: 'main-frame', loaderId: 'doc-A' })
  w.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.navigatedWithinDocument', { frameId: 'main-frame', url: origin + '/#hash2' })
  w.chrome.tabs.onUpdated.emit(1, { url: origin + '/#hash2' }, { id: 1, url: origin + '/#hash2' })
  assert.equal(hasUnverifiedClosedSecrets(1, origin, 'doc-A'), true, 'hash navigation must not clear unverified closed doc mark')
  // Real document replacement clears it
  assert.equal(hasUnverifiedClosedSecrets(1, origin, 'doc-B'), false, 'document change clears unverified mark')
  assert.equal(S.unverifiedClosedDocs.has(1), false)
  // Astra R4 #5: rememberSecrets returns false when 64,000-char cap prevents storing a value
  const chunk = 'S'.repeat(15999)
  assert.equal(rememberSecrets(1, origin, [chunk + '1', chunk + '2', chunk + '3', chunk + '4'], 1), true)
  assert.equal(rememberSecrets(1, origin, ['OverflowSecret!'], 1), false, 'overflow past 64,000 chars must return false')
  clearRecentSecrets(1)
  markClosedSecretsUnverified(1, origin, 'doc-B')
  clearClosedSecretsUnverified(1)
  assert.equal(hasUnverifiedClosedSecrets(1, origin, 'doc-B'), false, 'successful closed rescan clears unverified mark')
  assert.equal(S.unverifiedClosedDocs.has(1), false)
  t.mock.timers.reset()
  rememberSecrets(1, 'https://app.example.org', ['Forget after release'])
  await releaseTab(1)
  assert.equal(S.recentSecrets.has(1), false)
  rememberSecrets(1, 'https://app.example.org', ['Forget after close'])
  w.chrome.tabs.onRemoved.emit(1)
  assert.equal(S.recentSecrets.has(1), false)
  const manifest = JSON.parse(fs.readFileSync(new URL('../plugin/vendor/extension/manifest.json', import.meta.url)))
  // v2.1.2 baseline. Keep this runnable in shallow CI checkouts without tags.
  assert.deepEqual(manifest.permissions, ['debugger', 'tabs', 'scripting', 'tabGroups', 'alarms', 'nativeMessaging', 'storage'])
  assert.deepEqual(manifest.host_permissions, ['<all_urls>'])
})

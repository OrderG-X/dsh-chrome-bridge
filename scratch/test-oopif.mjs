// Offline Chrome scripting double: run the serialized production functions in
// separate JS realms and resolve every document-targeted injection at call time.
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { initFrames } from '../plugin/vendor/extension/sw/frames.js'
import { addProtectedSite, getPendingConfirm, removeProtectedSite, resolveConfirmation,
  restoreProtectedSites, revokeTabGrants } from '../plugin/vendor/extension/sw/confirm.js'
import { getOps } from '../plugin/vendor/extension/sw/ops.js'
import { forgetAttached, rememberAttached } from '../plugin/vendor/extension/sw/cdp.js'
import { frameTexts, locate, selectInPage, setField, snapshot } from '../plugin/refs.js'

const tabId = 12
const docs = []
function page(href, parent, x, y) {
  const location = new URL(href)
  const document = { title: 'Fixture' }
  class Control {
    get value() { return this._value || '' }
    set value(v) { this._value = v }
  }
  const world = { frames: [], parent: null, innerWidth: 800, innerHeight: 600, origin: location.origin,
    location, document, HTMLInputElement: Control, HTMLSelectElement: Control, Event, URL,
    getComputedStyle: el => ({ visibility: 'visible', opacity: '1', paddingLeft: '4px', paddingTop: '3px', ...el.style }) }
  // Window objects are explicit proxies so frame indices use the same identities across VM realms.
  world.window = world.self = world
  world.top = parent?.world.top || world
  world.parent = parent?.world || world
  document.defaultView = world
  const all = []
  function make(tagName, attrs = {}, left = 0, top = 0, width = 100, height = 20) {
    const el = Object.assign(new Control(), {
      attrs, tagName, children: [], type: attrs.type || 'text', ownerDocument: document, isConnected: true,
      clientLeft: 2, clientTop: 1, offsetWidth: width, offsetHeight: height, left, top,
      getBoundingClientRect() { return { left: this.left, top: this.top, width, height, right: this.left + width, bottom: this.top + height } },
      contains: child => el.children.includes(child),
      getRootNode: () => document, querySelector: () => null, querySelectorAll: () => [], matches: () => false,
      hasAttribute: key => key in attrs, getAttribute: key => attrs[key] ?? null, setAttribute: (k, v) => { attrs[k] = v },
      focus() { document.activeElement = this }, scrollIntoView() {}, click() { this.checked = !this.checked },
      events: [], dispatchEvent(e) { this.events.push(e.type); this.listener?.(e) },
    })
    all.push(el)
    if (document.body) { el.parentElement = document.body; document.body.children.push(el) }
    return el
  }
  document.body = make('BODY')
  document.querySelectorAll = selector => selector === '*' ? all : all.filter(el => el.tagName === 'IFRAME')
  document.querySelector = () => null
  document.elementFromPoint = (x, y) => document.overlay?.(x, y) || all.findLast(el => {
    const r = el.getBoundingClientRect()
    return el.tagName === 'IFRAME' && x >= r.left && x < r.right && y >= r.top && y < r.bottom
  }) || document.body
  const p = { world, context: vm.createContext({ ...world }), frameId: docs.length, documentId: 'doc-' + docs.length, make }
  if (parent) {
    parent.world.frames.push(world)
    parent.world.length = parent.world.frames.length
    p.owner = parent.make('IFRAME', { src: href }, x, y, 800, 600)
    p.owner.contentWindow = world
    p.owner.contentDocument = null
  }
  docs.push(p)
  return p
}

const top = page('https://main.test')
const outer = page('https://other.test/shared', top, 40, 50)
const inner = page('https://inner.test', outer, 10, 20)
const sibling = page('https://other.test/shared', top, 650, 35)
const same = page('https://main.test/sub', top, -750, -560)
same.owner.contentDocument = same.world.document
same.make('BUTTON', { 'aria-label': 'same-origin' })
const field = inner.make('INPUT', { 'aria-label': 'First name' }, 7, 12)
const check = inner.make('INPUT', { type: 'checkbox', 'aria-label': 'Agree' })
const select = inner.make('SELECT', { 'aria-label': 'City' })
select.options = [{ value: 'a', textContent: 'Alpha' }, { value: 'b', textContent: 'Beta' }]
const masked = [
  [{ type: 'password' }, 'secretPassword'], [{ type: 'tel' }, 'secretPhone'], [{ name: 'pin' }, 'secretPin'],
  [{ name: 'code' }, 'B8a93'], [{ inputmode: 'numeric' }, '90876'], [{}, '4111-1111-1111'],
  [{ name: 'code' }, 'long-verification-code'], [{ 'aria-label': 'Access token' }, 'maskedLabel'],
  [{ placeholder: 'card number' }, 'maskedPlaceholder'], [{ title: 'Password' }, 'maskedTitle'], [{}, 'maskedCSS'],
].map(([attrs, value]) => Object.assign(inner.make('INPUT', attrs), { value }))
masked.at(-1).style = { webkitTextSecurity: 'disc' }
inner.world.document.body.innerText = 'Nested text maskedCSS'
sibling.world.document.body.innerText = 'Sibling text'
outer.world.document.body.innerText = 'Outer text'
sibling.make('BUTTON', { 'aria-label': 'Twin' })
inner.make('BUTTON', { 'aria-label': 'Far down' }, 0, 570)

let beforeDocumentWrite, onRemoved
let pageUrl = top.world.location.href
const injections = []
const storage = {}
const store = { get: async () => storage, set: async values => Object.assign(storage, values) }
globalThis.chrome = {
  storage: { session: store, local: store },
  tabs: {
    get: async () => ({ url: pageUrl }),
    onRemoved: { addListener(fn) { onRemoved = fn } },
  },
  runtime: { getURL: file => 'chrome-extension://fixture/' + file },
  windows: { create: async () => ({ id: 1 }), remove: async () => {} },
  scripting: { async executeScript({ target, world, func, args }) {
    injections.push({ target, func: func.name })
    assert.equal(world, 'ISOLATED')
    assert.equal(target.tabId, tabId)
    if (target.documentIds && beforeDocumentWrite) {
      beforeDocumentWrite()
      beforeDocumentWrite = null
    }
    const selected = target.allFrames ? [...docs].reverse() : docs.filter(d => target.documentIds?.includes(d.documentId) || target.frameIds?.includes(d.frameId))
    return await Promise.all(selected.map(async d => {
      d.context.args = args
      const result = await vm.runInContext('(' + func + ')(...args)', d.context)
      return { frameId: d.frameId, documentId: d.documentId, result: structuredClone(result) }
    }))
  } } }
await restoreProtectedSites()
initFrames()
const ops = getOps()
const call = async (op, args) => op === 'eval' ? { value: await vm.runInContext(args.expression, top.context) } : ops[op](args)
const snap = opts => snapshot(call, tabId, opts)
const first = await snap({})
const ref = (text, label) => Number(text.match(new RegExp('^\\[(\\d+)\\] [^\\n]*"' + label + '"', 'm'))?.[1])
assert.ok(ref(first, 'First name') > 10000)
assert.equal(ref(first, 'same-origin'), 1)
assert.equal(first.match(/same-origin/g).length, 1)
assert.equal(first.match(/••••/g).length, masked.length)
for (const el of masked) assert.ok(!first.includes(el.value))
assert.equal(field.attrs['data-dsh-ref'], undefined)
const f = ref(first, 'First name'), cb = ref(first, 'Agree'), sel = ref(first, 'City')
const info = await locate(call, tabId, f)
assert.equal(info.crossFrame, true)
assert.equal(info.frameId, inner.frameId)
assert.deepEqual(info.box, { x: 69, y: 90, width: 100, height: 20 })
assert.deepEqual([info.x, info.y], [119, 100])
outer.owner.left += 5
assert.equal((await locate(call, tabId, f)).x, 124)
outer.owner.style = { rotate: '45deg' }
await assert.rejects(locate(call, tabId, f))
outer.owner.style = {}
const overlay = top.make('DIV')
top.world.document.overlay = () => overlay
await assert.rejects(locate(call, tabId, f))
top.world.document.overlay = x => x < 200 ? overlay : null
await assert.rejects(locate(call, tabId, f))
top.world.document.overlay = null
assert.equal((await locate(call, tabId, ref(first, 'Twin'))).frameId, sibling.frameId)
assert.equal((await locate(call, tabId, Math.floor(f / 10000) * 10000 + 4)).text, '••••')
assert.equal(ref(await snap({ query: 'first NAME' }), 'First name'), f)
assert.doesNotMatch(await snap({ scope: 'viewport' }), /Far down/)
assert.match(await snap({ limit: 1 }), /cursor=1/)
assert.match(await snap({ cursor: 1, limit: 1 }), /Agree/)
await snap({ diff: true })
await setField(call, tabId, { ref: f, action: 'fill', value: 'Alice' })
assert.deepEqual(field.events, ['input', 'change'])
assert.match(await snap({ diff: true }), /\[~\].*Alice/)
field.listener = () => { field.value = 'controlled' }
await assert.rejects(setField(call, tabId, { ref: f, action: 'fill', value: 'rejected' }))
assert.equal(field.value, 'controlled')
await setField(call, tabId, { ref: cb, action: 'check', checked: true })
assert.equal(check.checked, true)
assert.deepEqual(await selectInPage(call, tabId, sel, 'Beta'), { value: 'b', label: 'Beta' })
assert.deepEqual(select.events, ['input', 'change'])
assert.equal((await frameTexts(call, tabId)).map(row => row.text).filter(Boolean).join('/'), 'Outer text/Nested text ••••/Sibling text')
const legacy = (op, args) => op === 'eval' ? call(op, args) : Promise.reject(new Error('未知操作: ' + op))
assert.match(await snapshot(legacy, tabId), /跨站框架/)
assert.equal((await frameTexts(legacy, tabId)).filter(f => f.cross).length, 2)
await assert.rejects(snapshot((op, args) => op === 'eval' ? call(op, args) : Promise.reject(new Error('paused')), tabId), /paused/)

// An ordinary top page embeds a protected frame. Stop before reading or writing its document.
// document.domain can permit an accessible child document with a different origin.
outer.owner.contentDocument = outer.world.document
inner.owner.contentDocument = inner.world.document
await addProtectedSite('inner.test')
async function pending(op) {
  await new Promise(resolve => setImmediate(resolve))
  const items = getPendingConfirm()
  assert.deepEqual(items.map(({ op, host }) => [op, host]), [[op, 'inner.test']])
  return getPendingConfirm(items[0].id)
}
async function refuse(promise, op) {
  const rejected = assert.rejects(promise, /USER_DENIED_SENSITIVE/)
  const request = await pending(op)
  resolveConfirmation({ id: request.id, nonce: request.nonce, allow: false })
  await rejected
  revokeTabGrants(tabId)
}
const begin = injections.length
await refuse(snap({}), 'frameSnapshot')
await refuse(frameTexts(call, tabId), 'frameTexts')
await refuse(locate(call, tabId, f), 'frameLocate')
await refuse(setField(call, tabId, { ref: f, action: 'fill', value: 'blocked' }), 'frameSetField')
await refuse(selectInPage(call, tabId, sel, 'Alpha'), 'frameSelect')
assert.ok(!injections.slice(begin).some(({ target }) => target.documentIds?.includes(inner.documentId)))
assert.equal(field.value, 'controlled')
assert.equal(select.value, 'b')
const navigating = assert.rejects(snap({}), /USER_DENIED_SENSITIVE/)
const staleRequest = await pending('frameSnapshot')
pageUrl = 'https://different.test/'
resolveConfirmation({ id: staleRequest.id, nonce: staleRequest.nonce, allow: true })
await navigating
assert.ok(!injections.slice(begin).some(({ target }) => target.documentIds?.includes(inner.documentId)))
revokeTabGrants(tabId)
pageUrl = top.world.location.href

const granted = snap({})
const request = await pending('frameSnapshot')
resolveConfirmation({ id: request.id, nonce: request.nonce, allow: true })
assert.equal(ref(await granted, 'First name'), f)
await removeProtectedSite('inner.test')
outer.owner.contentDocument = null
inner.owner.contentDocument = null

// Navigate after frameIds resolved but before the actual write. The new DOM
// intentionally retains the test control, so frameId-only writes would succeed.
field.listener = null
const writes = field.events.length
beforeDocumentWrite = () => { inner.documentId = 'new-document' }
await assert.rejects(setField(call, tabId, { ref: f, action: 'fill', value: 'raced' }))
assert.equal(field.value, 'controlled')
assert.equal(field.events.length, writes)
for (const fn of [() => locate(call, tabId, f), () => setField(call, tabId, { ref: f, action: 'fill', value: 'after-nav' }),
  () => selectInPage(call, tabId, sel, 'Alpha')]) await assert.rejects(fn)
assert.equal(field.value, 'controlled')
assert.equal(select.value, 'b')
assert.notEqual(ref(await snap({}), 'First name'), f)
rememberAttached(tabId)
forgetAttached(tabId, 'idle')
const twin = ref(first, 'Twin')
assert.equal((await locate(call, tabId, twin)).frameId, sibling.frameId)
rememberAttached(tabId)
forgetAttached(tabId, 'target_closed')
await assert.rejects(locate(call, tabId, twin))
const currentTwin = ref(await snap({}), 'Twin')
onRemoved(tabId)
await assert.rejects(locate(call, tabId, currentTwin))
console.log('✓ Nested frame refs, live coordinates, masks, filtering, verified writes, duplicate URLs, stale documents, detach and legacy fallback')

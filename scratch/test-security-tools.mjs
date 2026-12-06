import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { Readable } from 'node:stream'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { download, isBlockedDownloadUrl } from '../plugin/download.js'
import { drag } from '../plugin/drag.js'
import { locate, snapshot, setField, selectInPage, scrollElement } from '../plugin/refs.js'
import { consoleLog, networkLog } from '../plugin/devtools.js'
import { imagesToOffload, offloadOldestImages } from '../plugin/image-guard.js'
import { createT, setLocale } from '../plugin/i18n/index.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-security-'))
const downloadDir = path.join(root, 'downloads')
const check = async (title, test) => { await test(); console.log(`✓ ${title}`) }
const publicPage = 'https://app.example.org/private?secret=1'
const immediate = async () => {}
const webResponse = (body = 'hello', options) => new Response(body, options)

function simulatedDownload({ page = publicPage, pageResult, cookieError = false } = {}) {
  const calls = []
  const ctx = vm.createContext({
    window: {},
    document: { baseURI: page },
    location: { href: page },
    navigator: { userAgent: 'Fixture', language: 'en' },
    URL, AbortController, btoa,
    fetch: pageResult || (async () => { throw new TypeError('Failed to fetch') }),
  })
  const call = async (op, args) => {
    calls.push({ op, args })
    if (op === 'cdp') {
      if (cookieError) throw new Error('cookie unavailable')
      return { result: { cookies: [
        { name: 'session', value: 'same-site' },
        { name: 'isolated', value: 'partition', partitionKey: { topLevelSite: 'https://example.org' } },
      ] } }
    }
    // The extension always awaits expression promises. A start that returns a
    // Promise would deadlock this simulated delayed fetch and fail the assertion.
    const value = vm.runInContext(args.expression, ctx)
    assert.equal(typeof value?.then, 'undefined')
    return { value }
  }
  return { call, calls, ctx }
}

function pageFixture() {
  const all = []
  const ctx = vm.createContext({
    URL, Event, WeakRef, location: { href: publicPage }, EventLog: [],
    requestAnimationFrame: (fn) => queueMicrotask(fn), setTimeout,
  })
  vm.runInContext(`
    class Input {
      get value() { return this._value ?? ''; }
      set value(value) { this._value = value; }
    }
    this.HTMLInputElement = Input;
    this.HTMLTextAreaElement = Input;
    this.window = this;
    this.innerWidth = 800;
    this.innerHeight = 600;
    this.getComputedStyle = () => ({ display: 'block', opacity: '1', visibility: 'visible', cursor: 'auto' });
    this.document = { title: 'Test page', defaultView: this, getElementById: () => null };
  `, ctx)
  const doc = ctx.document
  const make = (tag, attrs = {}, text = '', y = 0) => {
    const el = Object.assign(new ctx.HTMLInputElement(), {
      tagName: tag, attributes: new Map(Object.entries(attrs)), id: attrs.id || '', name: attrs.name,
      type: attrs.type || 'text', innerText: text, textContent: text,
      ownerDocument: doc, parentElement: null, children: [], baseURI: publicPage,
      isConnected: true, scrollTop: 0, scrollHeight: 900, clientHeight: 300, scrollWidth: 100, clientWidth: 100,
      getAttribute(key) { return this.attributes.get(key) ?? null },
      hasAttribute(key) { return this.attributes.has(key) },
      setAttribute(key, value) { this.attributes.set(key, value) },
      getBoundingClientRect() { return { left: 0, top: y, right: 100, bottom: y + 30, width: 100, height: 30 } },
      getRootNode() { return doc },
      getClientRects() { return [this.getBoundingClientRect()] },
      nodeType: 1,
      closest: () => null,
      querySelector: () => null,
      matches: () => false,
      focus() { doc.activeElement = this },
      select() { this.selected = true },
      click() { this.checked = !this.checked; this.clicked = (this.clicked || 0) + 1 },
      dispatchEvent(event) {
        ctx.EventLog.push(event.type)
        if (typeof this.onEvent === 'function') this.onEvent(event)
      },
      scrollBy({ top }) { this.scrollTop += top },
      scrollIntoView() {},
    })
    Object.defineProperty(el, 'childNodes', { get: () => [
      ...(el.innerText ? [{ nodeType: 3, nodeValue: el.innerText }] : []), ...el.children,
    ] })
    all.push(el)
    return el
  }
  const body = make('BODY')
  const select = (selector) => {
    if (selector === 'main, [role=main]') return all.find((el) => el.tagName === 'MAIN')
    const ref = /^\[data-dsh-ref="(\d+)"\]$/.exec(selector)?.[1]
    return all.find((el) => el.isConnected && (ref ? el.getAttribute('data-dsh-ref') === ref : selector === `#${el.id}`)) || null
  }
  const append = (parent, ...children) => {
    for (const child of children) child.parentElement = parent
    parent.children.push(...children)
  }
  body.querySelectorAll = (selector) => all.filter((el) => el.tagName.toLowerCase() === selector)
  Object.assign(doc, { body, querySelector: select, querySelectorAll: (selector) => selector.startsWith('[role="alert"]')
    ? all.filter((el) => el.isConnected && (el.getAttribute('role') === 'alert' || el.hasAttribute('aria-live'))) : [] })
  const ref = (el) => Number(el.getAttribute('data-dsh-ref'))
  const evaluate = async (expression) => await vm.runInContext(expression, ctx)
  return { ctx, make, body, append, ref, evaluate, call: async (_op, { expression }) => ({ value: await evaluate(expression) }) }
}

setLocale('en')
try {
  await check('SSRF blocks literal addresses and every direct redirect hop', async () => {
    for (const host of ['127.0.0.1', '169.254.169.254', '10.0.0.1', '[::1]', 'localhost']) {
      const url = `http://${host}/export`
      assert.equal(isBlockedDownloadUrl(url), true)
      const { call, calls } = simulatedDownload()
      await assert.rejects(download(call, 1, { url, dir: downloadDir }), /Download blocked/)
      assert.equal(calls.length, 1)
    }
    const { call } = simulatedDownload()
    let fetches = 0
    await assert.rejects(download(call, 1, { url: 'https://app.example.org/get', dir: downloadDir }, {
      sleep: immediate,
      fetch: async () => {
        fetches++
        return webResponse(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } })
      },
    }), /Download blocked/)
    assert.equal(fetches, 1)
    const local = simulatedDownload({ page: 'http://localhost:3000/app' })
    const sameHostNode = await download(local.call, 1, { url: 'http://localhost:8000/export.csv', dir: downloadDir }, {
      sleep: immediate,
      fetch: async (url) => {
        assert.equal(url, 'http://localhost:8000/export.csv')
        return webResponse('local-dev-ok', { headers: { 'content-type': 'text/csv' } })
      },
    })
    assert.equal(fs.readFileSync(sameHostNode.file, 'utf8'), 'local-dev-ok')
    await assert.rejects(download(local.call, 1, { url: 'http://127.0.0.1:8000/export', dir: downloadDir }, {
      sleep: immediate,
      fetch: () => assert.fail('Cross-host private address reached Node transport'),
    }), /Download blocked/)
  })

  await check('same-site cookies, redirects, cross-site referers and private suffixes', async () => {
    const { call, calls } = simulatedDownload()
    const requests = []
    await download(call, 1, { url: 'https://files.example.org/export?token=secret', dir: downloadDir }, {
      sleep: immediate,
      fetch: async (url, args) => {
        requests.push({ url, ...args })
        return requests.length === 1
          ? webResponse(null, { status: 302, headers: { location: 'https://other.example.net/archive' } })
          : webResponse()
      },
    })
    assert.deepEqual(calls.filter(({ op }) => op === 'cdp').map(({ args }) => args.params.urls[0]), [requests[0].url])
    assert.equal(requests[0].headers.cookie, 'session=same-site')
    assert.equal(requests[0].headers.referer, 'https://app.example.org/')
    assert.equal(requests[1].headers.cookie, undefined)
    assert.equal(requests[1].headers.referer, 'https://files.example.org/')
    for (const [page, url] of [
      ['https://foo.example.co.uk', 'https://bar.example.co.uk/get'],
      ['https://foo.github.io', 'https://bar.github.io/get'],
      ['https://foo.co.uk', 'https://bar.co.uk/get'],
    ]) {
      const { call: request, calls: log } = simulatedDownload({ page })
      await download(request, 1, { url, dir: downloadDir }, { sleep: immediate, fetch: async () => webResponse() })
      assert.equal(log.some(({ op }) => op === 'cdp'), page.endsWith('example.co.uk'))
    }
  })

  await check('slow page download polls past 15s, writes 2MB chunks and cleans state', async () => {
    const payload = Buffer.alloc(5 * 1024 * 1024 + 19, 137)
    let now = 0
    let finish
    const pending = new Promise((resolve) => { finish = resolve })
    const { call, calls, ctx } = simulatedDownload({ pageResult: () => pending })
    const result = await download(call, 1, { url: '/slow', dir: downloadDir }, {
      sleep: async (ms) => {
        assert.equal(ms, 500)
        now += ms
        if (now === 16_000) finish(webResponse(payload))
      },
      now: () => now,
      fetch: () => assert.fail('Slow Chrome download fell back to Node'),
    })
    assert.equal(result.size, payload.length)
    assert.deepEqual(fs.readFileSync(result.file), payload)
    assert.ok(calls.filter(({ args }) => args.expression.includes("state: 'loading'")).every(({ args }) => args.awaitPromise === false))
    assert.equal(calls.filter(({ args }) => args.expression.includes('b.subarray(')).length, 3)
    assert.deepEqual(Object.keys(ctx.window.__dshDl), [])
  })

  await check('page timeout, malformed byte count and stale or failed partial files', async () => {
    const stale = path.join(downloadDir, '.dsh-download-stale.part')
    const recent = path.join(downloadDir, '.dsh-download-recent.part')
    for (const file of [stale, recent]) fs.writeFileSync(file, 'part')
    const yesterday = new Date(Date.now() - 25 * 3600_000)
    fs.utimesSync(stale, yesterday, yesterday)
    let now = 0
    const hung = simulatedDownload({ pageResult: () => new Promise(() => {}) })
    await assert.rejects(download(hung.call, 1, { url: '/hang', dir: downloadDir }, {
      sleep: async (ms) => { now += ms }, now: () => now,
    }), /10 minutes/)
    assert.equal(now, 600_000)
    assert.deepEqual(Object.keys(hung.ctx.window.__dshDl), [])
    assert.equal(fs.existsSync(stale), false)
    assert.equal(fs.existsSync(recent), true)
    const broken = simulatedDownload()
    const corrupt = async (op, args) => {
      const result = await broken.call(op, args)
      if (args.expression.includes('const { state, status')) return { value: { state: 'done', size: '1' } }
      return result
    }
    await assert.rejects(download(corrupt, 1, { url: '/bad', dir: downloadDir }, { sleep: immediate }), /page/i)
    await assert.rejects(download(broken.call, 1, { url: '/broken', dir: downloadDir }, {
      sleep: immediate,
      fetch: async () => webResponse(new ReadableStream({
        pull(ctl) { ctl.error(new Error('interrupted')); },
      })),
    }), /interrupted/)
    assert.deepEqual(fs.readdirSync(downloadDir).filter((name) => name.endsWith('.part')), [path.basename(recent)])
  })

  await check('drag releases mouse and cursor after movement or native drag failure', async () => {
    const plan = { a: { x: 2, y: 3 }, b: { x: 40, y: 50 }, bIn: true }
    for (const native of [true, false]) {
      const events = []
      const call = async (op, { expression, params }) => {
        if (op === 'eval') {
          if (expression.includes('const native =')) return { value: { ...plan, native } }
          throw new Error('native failed')
        }
        events.push(params.type)
        if (params.type === 'mouseMoved' && params.buttons === 1) throw new Error('movement failed')
        return {}
      }
      const cursor = { move() {}, down: () => events.push('down'), up: () => events.push('up') }
      await assert.rejects(drag(call, 1, plan.a, plan.b, { cursor }), /failed/)
      assert.equal(events.at(-1), 'up')
      if (!native) assert.equal(events.at(-2), 'mouseReleased')
    }
  })

  const fixture = pageFixture()
  const { ctx, make, body, append, ref, call, evaluate } = fixture
  const button = make('BUTTON', { id: 'submit' }, 'Submit now')
  const offscreen = make('BUTTON', { id: 'far' }, 'Offscreen', 700)
  const field = make('INPUT', { id: 'normal', 'aria-label': 'Account' })
  field.value = 'OldValue'
  const checkbox = make('INPUT', { id: 'check', type: 'checkbox' })
  checkbox.checked = false
  const dropdown = make('SELECT', { id: 'select' })
  dropdown.options = [{ value: 'blue', textContent: 'Blue' }]
  dropdown.selectedOptions = []
  const secrets = [
    { type: 'password', value: 'secret-password' }, { type: 'tel', value: '123-44-33' },
    { type: 'text', name: 'password', value: 'shown-pwd-123' },
    { type: 'text', autocomplete: 'current-password', value: 'auto-pwd-456' },
    { autocomplete: 'section-billing one-time-code', value: '111111' },
    { autocomplete: 'cc-number', value: '4000 0000 0000 0001' }, { autocomplete: 'cc-csc', value: '111' },
    { name: 'api_key', value: 'xyz-secret' }, { value: '1234567890123456' },
    { value: '4111 1111 1111 1111' },
  ]
  const secretInputs = secrets.map(({ value, ...attrs }) => {
    const el = make('INPUT', attrs)
    el.value = value
    return el
  })
  append(body, button, offscreen, field, checkbox, dropdown, ...secretInputs)

  await check('snapshot root, viewport, query, pagination, diffs and redaction', async () => {
    assert.match(await snapshot(call, 91, { selector: '#submit' }), /\[\d+\] button "Submit now"/)
    const view = await snapshot(call, 91, { scope: 'viewport' })
    assert.doesNotMatch(view, /"Offscreen"/)
    assert.match(view, /1 elements outside the viewport/)
    for (const { value } of secrets) assert.equal(view.includes(value), false, value)
    assert.equal(view.match(/••••/g).length, secrets.length)
    assert.match(await snapshot(call, 91, { query: 'OLDVALUE' }), /Account/)
    assert.doesNotMatch(await snapshot(call, 91, { query: 'xyz-secret' }), /••••/)
    assert.match(await snapshot(call, 91, { limit: 1 }), /cursor=1/)
    assert.match(await snapshot(call, 91, { limit: 1, cursor: 1 }), /"Offscreen"/)
    assert.match(await snapshot(call, 92, { diff: true }), /full snapshot/)
    button.innerText = 'Submit later'
    offscreen.isConnected = false
    body.children = body.children.filter((el) => el !== offscreen)
    const added = make('BUTTON', {}, 'Another action')
    append(body, added)
    const changes = await snapshot(call, 92, { diff: true, limit: 1 })
    assert.match(changes, /\[~\] \[\d+\] button "Submit later"/)
    const tail = await snapshot(call, 92, { diff: true, cursor: 1 })
    assert.match(tail, /\[\+\] \[\d+\] button "Another action"/)
    assert.match(tail, /\[-\] \[\d+\] button "Offscreen"/)
    assert.match(await snapshot(call, 92, { diff: true }), /no changes/)
    ctx.location.href = 'https://app.example.org/new'
    assert.match(await snapshot(call, 92, { diff: true }), /full snapshot/)
  })

  await check('snapshot and ref labels redact PIN, verification code, numeric and CSS-masked input', async () => {
    const page = pageFixture()
    const style = page.ctx.getComputedStyle
    page.ctx.getComputedStyle = el => ({ ...style(el), webkitTextSecurity: el.webkitTextSecurity || 'none' })
    const inputs = [
      [{ name: 'pin' }, '4175'], [{ id: 'pin' }, '5813'],
      [{ name: 'code' }, '123456'], [{ id: 'login_code' }, 'B8vL9'],
      [{ inputmode: 'numeric' }, '89307'], [{}, 'CSS-masked input'],
    ].map(([attrs, value]) => Object.assign(page.make('INPUT', attrs), { value }))
    inputs.at(-1).webkitTextSecurity = 'disc'
    const rich = Object.assign(page.make('DIV', {}, 'CSS-masked editable content'), {
      isContentEditable: true, webkitTextSecurity: 'disc',
    })
    page.append(rich, page.make('H2', {}, rich.innerText))
    const ordinary = Object.assign(page.make('INPUT', { name: 'code' }), { value: 'ordinary text' })
    page.append(page.body, ...inputs, rich, ordinary)
    const output = await snapshot(page.call, 93, {})
    assert.match(output, /ordinary text/)
    assert.equal(output.match(/••••/g).length, inputs.length + 1)
    for (const el of [...inputs, rich]) {
      assert.equal(output.includes(el.value || el.innerText), false)
      assert.equal((await locate(page.call, 93, page.ref(el))).text, '••••')
    }
  })

  await check('refs reject a different document and never use cloned DOM markers', async () => {
    const page = pageFixture()
    const fake = page.make('BUTTON', { 'data-dsh-ref': '1' }, 'Injected clone')
    const original = page.make('INPUT', { id: 'real' }, '', 100)
    page.append(page.body, original)
    await snapshot(page.call, 333, {})
    const n = page.ref(original)
    assert.equal(n, 1)
    const el = await locate(page.call, 333, n)
    assert.equal(el.selector, null)
    assert.equal(el.shadow, true)
    assert.deepEqual([el.x, el.y], [50, 115])
    original.attributes.delete('data-dsh-ref')
    assert.equal((await locate(page.call, 333, n)).y, 115)
    await setField(page.call, 333, { ref: n, action: 'fill', value: 'original' })
    assert.equal(original.value, 'original')
    assert.equal(fake.value, '')
    assert.equal((await locate(page.call, 334, n)).shadow, true)
    page.ctx.window.__dshSnap.refs.delete(n)
    await assert.rejects(locate(page.call, 334, n), /snapshot/i)

    const next = pageFixture()
    const replacement = next.make('INPUT', { id: 'replacement' })
    next.append(next.body, replacement)
    await snapshot(next.call, 334, {})
    assert.equal(next.ref(replacement), n)
    for (const operation of [
      () => locate(next.call, 333, n),
      () => setField(next.call, 333, { ref: n, action: 'fill', value: 'wrong document' }),
      () => selectInPage(next.call, 333, n, 'blue'),
      () => scrollElement(next.call, 333, { ref: n, dy: 123 }),
    ]) await assert.rejects(operation, /snapshot/i)
    assert.equal(replacement.value, '')
    assert.equal(replacement.scrollTop, 0)
  })

  await check('browser_fill, input, read boundaries, screenshot format and transport hints', async () => {
    const socket = process.platform === 'win32' ? `\\\\.\\pipe\\dsh-security-${crypto.randomUUID()}` : path.join(root, 'socket')
    const token = path.join(root, 'fixture.token')
    fs.writeFileSync(token, 'fixture\n' + socket)
    process.env.DSH_BRIDGE_DIR = root
    process.env.DSH_BRIDGE_SOCK = socket
    process.env.DSH_BRIDGE_TOKEN = token
    const tools = new Map()
    const records = []
    const attachments = []
    let saveAttachments = true
    let remoteError
    let remoteErrorOp
    let extensionVersion = '1.16.0'
    let actionResult = {}
    let onAction = () => {}
    let pendingDialog
    let ignoreActionProbes = false
    let handoffDone = true
    let legacyOperation
    const server = net.createServer((connection) => {
      let buffer = ''
      connection.setEncoding('utf8')
      connection.on('data', async (str) => {
        buffer += str
        if (!buffer.includes('\n')) return
        const { id, op, args, timeoutMs } = JSON.parse(buffer)
        records.push({ op, args, timeoutMs })
        const reply = (obj) => connection.end(JSON.stringify({ id, ...obj }) + '\n')
        try {
          if (remoteError && (!remoteErrorOp || op === remoteErrorOp)) return reply({ ok: false, error: remoteError })
          if (op === legacyOperation) return reply({ ok: false, error: '未知操作: ' + op })
          let result
          if (op === 'eval') {
            if (args.expression.includes('const raw = el ?')) result = { value: { url: 'https://app.example.org/file', page: publicPage } }
            else if (args.expression.includes('const job = { state:')) result = { value: true }
            else if (args.expression.includes('const { state, status')) result = { value: { state: 'done', failed: 'CORS' } }
            else if (args.expression.includes('job.ctl.abort()')) result = { value: true }
            else if (ignoreActionProbes && args.expression.includes('const live = []')) throw new Error('probe unavailable')
            else result = { value: await evaluate(args.expression) }
          } else if (['clickEl', 'clickText', 'click', 'type', 'key', 'nav'].includes(op)) {
            const target = op === 'clickEl' ? ctx.document.querySelector(args.selector) : button
            if (op === 'clickEl') target.click()
            onAction(op)
            result = { x: 50, y: 15, typed: args.text?.length, target: { tag: target.tagName.toLowerCase(), text: target.innerText }, ...actionResult }
            if (op === 'nav') Object.assign(result, { url: ctx.location.href, title: ctx.document.title, loaded: true })
          } else if (op === 'clickAndDownload') {
            fs.writeFileSync(path.join(args.downloadDir, 'fixture-guid'), 'export content')
            result = { guid: 'fixture-guid', namedByGuid: true, url: publicPage, suggestedFilename: 'export.csv' }
          } else if (op === 'info') {
            if (ignoreActionProbes) throw new Error('info unavailable')
            result = { url: ctx.location.href, title: ctx.document.title, pendingDialog }
          } else if (op === 'handoff') result = handoffDone
            ? { done: true, by: 'user', waitedMs: 20, url: 'https://app.example.org/signed-in', title: 'Signed in' }
            : { done: false, timedOut: true, waitedMs: args.timeoutMs }
          else if (op === 'networkIdle') result = args.urlFilter ? { matched: true, method: 'GET', status: 200,
            url: 'https://app.example.org/report', waitedMs: 40 } : { idle: true, waitedMs: 501 }
          else if (op === 'waitNewTab') result = { tabId: 15, title: 'Invoice', url: 'https://app.example.org/invoice', waitedMs: 80 }
          else if (op === 'version') result = { version: extensionVersion, id: 'test-store' }
          else if (op === 'shot') result = { data: 'aW1hZ2U=', format: args.format }
          else if (op === 'text') result = { text: 'Page fixture' }
          else if (op === 'tabs') result = [{ id: 8, url: publicPage, title: 'Fixture' }]
          else if (op === 'panel') result = { protectedCount: 0 }
          else if (args.method === 'Page.captureScreenshot') result = { result: { data: 'aW1hZ2U=' } }
          else if (args.method === 'Network.getCookies') return reply({ ok: false, error: 'Cookie read failed' })
          else result = {}
          reply({ ok: true, result })
        } catch (error) {
          reply({ ok: false, error: error.stack })
        }
      })
    })
    await new Promise((resolve, reject) => server.listen(socket, resolve).once('error', reject))
    const originalExists = fs.existsSync
    const { apply } = await import('../plugin/index.js')
    const applyFixture = (locale) => {
      try {
        // Skip machine installation, including registry writes on Windows.
        fs.existsSync = (file) => !String(file).endsWith(path.join('vendor', 'extension', 'manifest.json')) && originalExists(file)
        apply({ tools: { register: (tool) => tools.set(tool.name, tool) }, on() {}, get: () => saveAttachments ? {
          saveImages: async (images) => { attachments.push(...images); return ['fixture-image'] },
        } : undefined }, { locale })
      } finally {
        fs.existsSync = originalExists
      }
    }
    applyFixture('en')
    try {
      const run = (name, params) => tools.get(name).execute({ tab: '8', ...params }, { sessionId: 'fixture' })
      assert.equal(tools.size, 16)
      await run('browser_read', { what: 'snapshot' })
      const partial = await run('browser_fill', {
        fields: [{ ref: ref(field), value: 'changed' }, { ref: 999999, value: 'gone' }, { ref: ref(checkbox), action: 'check', checked: true }],
        submitRef: ref(button),
      })
      assert.ok(partial.text.startsWith(`Filled [${ref(field)}]`))
      assert.match(partial.text, /Stopped at \[999999\]/)
      assert.equal(field.value, 'changed')
      assert.equal(checkbox.checked, false)
      assert.equal(button.clicked, undefined)

      const success = await run('browser_fill', {
        fields: [{ ref: ref(field), value: '' }, { ref: ref(dropdown), action: 'select', value: 'Blue' },
          { ref: ref(checkbox), action: 'check', checked: true }],
        submitRef: ref(button),
      })
      assert.match(success.text, /Clicked submit/)
      assert.deepEqual([field.value, checkbox.checked, dropdown.value, button.clicked], ['', true, 'blue', 1])
      assert.equal(field.selected, true)
      assert.ok(ctx.EventLog.includes('change'))

      // Guard: controlled input reverting on 'input' event stops browser_fill before submitRef
      const guarded = make('INPUT', { id: 'controlled', type: 'text' })
      guarded.onEvent = (ev) => { if (ev.type === 'input') guarded.value = '' }
      const rich = make('DIV', { id: 'rich', contenteditable: 'true' })
      rich.isContentEditable = true
      append(body, guarded, rich)
      await run('browser_read', { what: 'snapshot' })
      const reverted = await run('browser_fill', {
        fields: [{ ref: ref(guarded), value: 'should-revert' }],
        submitRef: ref(button),
      })
      assert.match(reverted.text, /Stopped at/)
      assert.equal(button.clicked, 1)
      const richRes = await run('browser_fill', {
        fields: [{ ref: ref(rich), value: 'rich-text' }],
        submitRef: ref(button),
      })
      assert.match(richRes.text, /Stopped at/)
      assert.equal(button.clicked, 1)

      // Guard: same-host local cross-port download allowed when page itself is localhost, cross-host blocked
      const localSameHost = simulatedDownload({
        page: 'http://localhost:3000/app',
        pageResult: async () => webResponse('dev-csv', { headers: { 'content-type': 'text/csv' } }),
      })
      const localDl = await download(localSameHost.call, 1, { url: 'http://localhost:8000/export.csv', dir: downloadDir }, { sleep: immediate })
      assert.equal(fs.readFileSync(localDl.file, 'utf8'), 'dev-csv')
      const localCrossHost = simulatedDownload({ page: 'http://127.0.0.1:3000/app' })
      await assert.rejects(download(localCrossHost.call, 1, { url: 'http://localhost:8000/export.csv', dir: downloadDir }), /Download blocked/)
      await run('browser_input', { action: 'check', ref: ref(checkbox), checked: true })
      assert.equal(checkbox.clicked, 1)
      await run('browser_input', { action: 'fill', selector: '#normal', text: 'replaced' })
      assert.equal(field.value, 'replaced')
      assert.match((await run('browser_input', { action: 'scroll', selector: '#normal', dy: 70 })).text, /scrollTop=70, scrollHeight=900/)

      const main = make('MAIN')
      const list = make('UL')
      const paragraph = make('P', {}, 'Read ')
      append(paragraph, make('A', { href: '/docs' }, 'docs'))
      append(list, make('LI', {}, 'One'))
      append(main, make('H1', {}, 'Fixture heading'), paragraph, list)
      const table = make('TABLE', { id: 'rows' })
      const row = make('TR')
      row.cells = [make('TD', {}, 'First'), make('TD', {}, 'Second')]
      table.rows = [row]
      append(body, main, table)
      const markdown = await run('browser_read', { what: 'markdown' })
      assert.match(markdown.text, /^\[untrusted page content\]\n# Fixture heading/)
      assert.match(markdown.text, /\[docs\]\(<https:\/\/app\.example\.org\/docs>\)/)
      assert.match(markdown.text, /- One/)
      const tsv = await run('browser_read', { what: 'table', selector: '#rows' })
      assert.equal(tsv.text, '[untrusted page content]\nFirst\tSecond')
      assert.match((await run('browser_read', { what: 'text' })).text, /^\[untrusted page content\]/)

      await run('browser_screenshot', { mode: 'viewport' })
      await run('browser_screenshot', { mode: 'viewport', format: 'jpg', quality: 20 })
      await run('browser_screenshot', { mode: 'viewport', format: 'png' })
      assert.deepEqual(records.filter(({ op }) => op === 'shot').map(({ args }) => [args.format, args.quality]), [
        ['jpeg', 75], ['jpeg', 20], ['png', undefined],
      ])
      assert.deepEqual(attachments.map(({ mediaType }) => mediaType), ['image/jpeg', 'image/jpeg', 'image/png'])
      await run('browser_screenshot', { mode: 'element', selector: '#submit', format: 'jpg', quality: 42 })
      const capture = records.find(({ args }) => args.method === 'Page.captureScreenshot')
      assert.equal(capture.args.params.format, 'jpeg')
      assert.equal(capture.args.params.quality, 42)
      saveAttachments = false
      const saved = await run('browser_screenshot', { mode: 'viewport' })
      const file = path.join(os.tmpdir(), /dsh-shot-[0-9a-f-]+\.jpg/.exec(saved.text)[0])
      try {
        if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
        assert.equal(fs.readFileSync(file, 'utf8'), 'image')
      } finally {
        fs.unlinkSync(file)
      }

      const originalGet = https.get
      try {
        https.get = (_url, { headers }, respond) => {
          assert.equal(headers.cookie, undefined)
          const body = Object.assign(Readable.from([Buffer.from('<form>Sign in</form>')]), {
            statusCode: 200, headers: { 'content-type': 'text/html' },
          })
          queueMicrotask(() => respond(body))
          return new EventEmitter()
        }
        const warning = await tools.get('browser_download').execute({ tab: '8', url: '/file', to: 'workdir' }, {
          agent: { session: { header: { cwd: downloadDir } } },
        })
        assert.match(warning.text, /Could not retrieve login cookies/)
      } finally {
        https.get = originalGet
      }

      // Capture the document the model saw before performing ref-based actions.
      await run('browser_read', { what: 'snapshot' })
      const click = tools.get('browser_click')
      const card = click.presentCall({ ref: ref(button) })
      assert.equal(card.title, createT('en')('card.click'))
      assert.equal(card.subtitle, `[${ref(button)}]`)
      assert.deepEqual(card.rawInput, { ref: ref(button) })
      const wait = tools.get('browser_wait')
      assert.match(wait.presentCall({ network: 'idle' }).subtitle, /network idle/i)
      assert.match(wait.presentCall({ responseUrl: '/report' }).subtitle, /response.*report/i)
      assert.match(wait.presentCall({ newTab: true, url: 'invoice' }).subtitle, /tab.*invoice/i)
      assert.equal(tools.get('browser_handoff').presentCall({ reason: 'Sign in' }).subtitle, 'Sign in')

      const forgedRef = make('BUTTON', { id: 'forged', 'data-dsh-ref': String(ref(field)) }, 'Wrong element')
      // Put the duplicate marker before the original in the selector's lookup.
      const querySelector = ctx.document.querySelector
      ctx.document.querySelector = (selector) => selector === `[data-dsh-ref="${ref(field)}"]` ? forgedRef : querySelector(selector)
      try {
        const exported = await tools.get('browser_download').execute({ tab: '8', ref: ref(field), click: true, filename: 'clicked-export.csv', to: 'workdir' }, {
          agent: { session: { header: { cwd: downloadDir } } },
        })
        assert.match(exported.text, /clicked-export\.csv/)
        const clicked = records.findLast(({ op }) => op === 'clickAndDownload').args
        assert.deepEqual([clicked.tabId, clicked.selector, clicked.x, clicked.y], [8, undefined, 50, 15])
        assert.equal(fs.readFileSync(path.join(downloadDir, 'clicked-export.csv'), 'utf8'), 'export content')
        assert.equal(fs.existsSync(clicked.downloadDir), false)
      } finally {
        ctx.document.querySelector = querySelector
      }

      const alert = make('DIV', { role: 'alert' }, 'Old text')
      append(body, alert)
      const unchanged = await run('browser_click', { text: 'Submit later', count: 2, button: 'middle', observe: 'none' })
      assert.doesNotMatch(unchanged.text, /\n/)
      assert.deepEqual(records.findLast(({ op }) => op === 'clickText').args, {
        tabId: 8, clickCount: 2, button: 'middle', chooser: true, text: 'Submit later', exact: false,
      })
      onAction = () => {
        ctx.location.href = 'https://app.example.org/changed'
        ctx.document.title = 'Changed title'
        alert.innerText = 'Export queued'
        pendingDialog = { type: 'confirm', message: 'Continue?' }
      }
      actionResult = { openedTabs: [{ id: 12, url: 'https://app.example.org/details' }],
        occluded: { tag: 'div', text: 'Modal overlay' } }
      const changed = await run('browser_click', { ref: ref(button), count: 2, button: 'right' })
      assert.deepEqual(records.findLast(({ op }) => op === 'clickEl').args, {
        tabId: 8, clickCount: 2, button: 'right', chooser: true, selector: `[data-dsh-ref="${ref(button)}"]`,
      })
      assert.match(changed.text, /→ Changed title https:\/\/app\.example\.org\/changed/)
      assert.match(changed.text, /\[12\].*details.*Use tab/)
      assert.match(changed.text, /obscured by div Modal overlay.*confirm.*Continue/)
      assert.equal(changed.text.split('\n').length, 4)

      pendingDialog = undefined
      onAction = () => { alert.innerText = 'Export finished' }
      const withLive = await run('browser_click', { ref: ref(button), observe: 'none' })
      assert.match(withLive.text, /obscured by div Modal overlay.*Untrusted page message “Export finished”/)

      onAction = () => {}
      ignoreActionProbes = true
      const pressed = await run('browser_input', { action: 'key', key: 'Enter', observe: 'none' })
      assert.match(pressed.text, /Enter.*\n.*details/)
      assert.match(pressed.text, /obscured by div Modal overlay/)
      ignoreActionProbes = false
      onAction = () => { ctx.location.href = 'https://app.example.org/target' }
      assert.match((await run('browser_nav', { url: 'https://app.example.org/target', observe: 'none' })).text, /→ .*target/)
      onAction = () => {}
      actionResult = {}

      assert.match((await run('browser_handoff', { reason: 'Sign in', timeoutSec: 20, focus: false })).text, /Signed in.*signed-in/)
      assert.deepEqual(records.at(-1), { op: 'handoff', args: { tabId: 8, reason: 'Sign in', timeoutMs: 20000, focus: false }, timeoutMs: 35000 })
      handoffDone = false
      assert.match((await run('browser_handoff', { reason: 'Sign in' })).text, /Timed out.*reply/)
      assert.equal(records.at(-1).args.timeoutMs, 300000)
      assert.equal(records.at(-1).args.focus, true)
      remoteError = '扩展 600000ms 没回'
      remoteErrorOp = 'handoff'
      assert.match((await run('browser_handoff', { reason: 'Sign in', timeoutSec: 600 })).text, /Timed out.*reply/)
      remoteError = undefined
      remoteErrorOp = undefined

      assert.match((await run('browser_wait', { network: 'idle' })).text, /Network idle after 501 ms/)
      assert.deepEqual(records.at(-1).args, { tabId: 8, idleMs: 500, timeoutMs: 15000 })
      const realNow = Date.now
      let now = realNow()
      Date.now = () => now
      try {
        for (const [name, args] of [
          ['browser_click', { x: 50, y: 15 }],
          ['browser_input', { action: 'key', key: 'Enter' }],
          ['browser_fill', { fields: [{ ref: ref(field), value: 'wait fixture' }] }],
          ['browser_nav', { url: 'https://app.example.org/target' }],
        ]) {
          const since = now
          await run(name, args)
          now += 5000 // The model can take several seconds to invoke wait.
          assert.match((await run('browser_wait', { responseUrl: '/report' })).text, /GET 200 .*report/)
          assert.deepEqual(records.at(-1).args, { tabId: 8, urlFilter: '/report', timeoutMs: 15000, since })
          assert.match((await run('browser_wait', { newTab: true, url: '/invoice' })).text, /\[15\].*invoice/)
          assert.deepEqual(records.at(-1).args, { openerTabId: 8, urlFilter: '/invoice', timeoutMs: 15000, since })
        }
        await run('browser_wait', { tab: '9', responseUrl: '/report' })
        assert.deepEqual(records.at(-1).args, { tabId: 9, urlFilter: '/report', timeoutMs: 15000 })
      } finally {
        Date.now = realNow
      }
      await assert.rejects(run('browser_wait', { newTab: true, network: 'idle' }), /exactly one/)
      legacyOperation = 'networkIdle'
      await assert.rejects(run('browser_wait', { network: 'idle' }), /v1\.16/)
      legacyOperation = 'handoff'
      await assert.rejects(run('browser_handoff', { reason: 'Sign in' }), /reply when ready.*v1\.16/)
      remoteError = 'USER_ACTIVE pointer'
      remoteErrorOp = 'key'
      await assert.rejects(run('browser_input', { action: 'key', key: 'Enter' }), /user is interacting.*browser_handoff/)
      remoteError = undefined
      remoteErrorOp = undefined
      legacyOperation = undefined

      extensionVersion = '1.15.9'
      applyFixture('ru')
      const localized = tools.get('browser_click').presentCall({ ref: ref(button) })
      assert.equal(localized.title, createT('ru')('card.click'))
      assert.equal(localized.subtitle, `[${ref(button)}]`)
      assert.equal(tools.get('browser_devtools').presentCall({ action: 'console', filter: 'warn' }).subtitle, 'console «warn»')
      await run('browser_click', { ref: ref(button), count: 2, button: 'right' })
      const legacyClick = records.findLast(({ op }) => op === 'click').args
      assert.deepEqual([legacyClick.clickCount, legacyClick.button, legacyClick.x, legacyClick.y], [2, 'right', 50, 15])
      assert.equal(typeof legacyClick.script, 'string')
      applyFixture('zh')
      assert.equal(tools.get('browser_click').presentCall({ ref: ref(button) }).title, createT('zh')('card.click'))
      assert.equal(tools.get('browser_fill').presentCall({ fields: [{}, {}, {}] }).subtitle, '3 项')
      applyFixture('en')
      assert.equal(tools.get('browser_fill').presentCall({ fields: [{}, {}, {}] }).subtitle, '3 fields')
      assert.equal(tools.get('browser_devtools').presentCall({ action: 'console', filter: 'warn' }).subtitle, 'console "warn"')

      remoteError = 'CDP Input.dispatchMouseEvent 15 秒没回应'
      await assert.rejects(run('browser_read', { what: 'info' }), /browser_read what=info.*Avoid duplicate submissions/)
      remoteError = 'Chrome 扩展未连接：Chrome 没开，或 DSH Bridge 扩展没装/被停用'
      await assert.rejects(run('browser_read', { what: 'info' }), (err) => err.message.length > remoteError.length)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  await check('cookie CDP failure is returned as download metadata', async () => {
    const { call } = simulatedDownload({ cookieError: true })
    const result = await download(call, 1, { url: '/cookie', dir: downloadDir }, {
      sleep: immediate, fetch: async (_url, { headers }) => {
        assert.equal(headers.cookie, undefined)
        return webResponse()
      },
    })
    assert.equal(result.cookieDegraded, true)
  })

  await check('console retries once and reload waits use an extended timeout', async () => {
    let calls = 0
    const output = await consoleLog(async (op) => {
      if (op === 'attach') return {}
      return { items: ++calls === 2 ? [{ at: 1, level: 'log', text: 'late log' }] : [] }
    }, 1)
    assert.equal(calls, 2)
    assert.match(output, /^\[untrusted page content\][\s\S]*late log/)
    await networkLog(async (_op, args, timeout) => {
      assert.equal(args.waitMs, 40_000)
      assert.ok(timeout > 40_000)
      return { items: [] }
    }, 1, { reload: true, waitMs: 40_000 })
  })

  await check('image limits match variants and evict oldest tool results first', async () => {
    for (const message of ['Too many images', 'At most 64 images allowed', 'Maximum of 50 images accepted']) {
      assert.ok(imagesToOffload({ message }) > 0)
    }
    const events = [
      { type: 'user/message', content: [{ type: 'image' }] },
      { type: 'tool_result', content: [{ type: 'image', offloaded: true }, { type: 'image' }] },
      { type: 'tool/result', content: [{ type: 'image' }] },
    ]
    const state = { surface: { nodes: [0, 1, 2] }, eventAt: (id) => events[id], deriveEventMessage: (event) => event,
      append: (_kind, { targets }) => assert.deepEqual(targets, [{ seq: 1, imageIndexes: [1] }, { seq: 2, imageIndexes: [0] }]) }
    assert.equal(offloadOldestImages(state, 2), 2)
  })
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}

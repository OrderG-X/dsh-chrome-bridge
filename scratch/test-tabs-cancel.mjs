import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { buildTabs } from '../plugin/tools/tabs.js'
import { defineTool, textOutput } from '../plugin/core/tooldef.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge14-'))
const address = process.platform === 'win32' ? '\\\\.\\pipe\\bridge14-' + randomUUID() : path.join(dir, 'unit.sock')
process.env.DSH_BRIDGE_DIR = dir
process.env.DSH_BRIDGE_SOCK = address
process.env.DSH_BRIDGE_NO_FIRST_AID = '1'
fs.writeFileSync(path.join(dir, 'dsh-bridge.token'), 'fixture\n' + address)
const clients = new Set()
const received = []
const accept = sock => {
  clients.add(sock)
  sock.on('error', () => {})
  sock.once('close', () => clients.delete(sock))
  sock.setEncoding('utf8')
  let input = ''
  sock.on('data', data => {
    input += data
    if (!input.includes('\n')) return
    const req = JSON.parse(input.trim())
    received.push({ op: req.op, client: req.client, sock })
    if (req.op === 'version') sock.end(JSON.stringify({ ok: true, result: { version: '2.3.0', caps: { navLifecycle: true } } }) + '\n')
    if (reply && req.op === 'tabs') sock.end(JSON.stringify({ ok: true, result: [{ id: 1, title: 'unit', url: 'about:blank' }] }) + '\n')
  })
}
let reply = false
const until = async test => {
  for (let i = 0; i < 100; i++) { if (test()) return; await delay(10) }
  throw Error('fixture condition was not met')
}
const tool = buildTabs({ userTab: () => undefined })
const invoke = (action, signal) => tool.execute({ action, url: 'about:blank' }, { sessionId: 'fixture', signal })
const outcome = p => {
  let timer
  return Promise.race([p.then(() => 'resolved', e => e.name), new Promise(resolve => { timer = setTimeout(() => resolve('still waiting'), 500) })]).finally(() => clearTimeout(timer))
}
const memory = process.argv.includes('--memory')
const server = memory ? null : net.createServer(accept)
const originalConnect = net.connect
if (memory) {
  // Restricted test runners may not bind a local socket. The normal CI path above uses real IPC.
  if (process.platform !== 'win32') fs.writeFileSync(address, '')
  net.connect = to => {
    assert.equal(to, address)
    const a = new EventEmitter(), b = new EventEmitter()
    let ended = false
    a.setEncoding = b.setEncoding = () => {}
    a.write = data => b.emit('data', data)
    b.end = data => { a.emit('data', data); a.destroy() }
    a.destroy = b.destroy = () => {
      if (ended) return
      ended = true
      b.destroyed = a.destroyed = true
      queueMicrotask(() => { a.emit('close'); b.emit('close') })
    }
    accept(b)
    queueMicrotask(() => { if (!ended) a.emit('connect') })
    return a
  }
} else await new Promise(resolve => server.listen(address, resolve))
try {
  for (const [action, op] of [['list', 'tabs'], ['open', 'open']]) {
    const controller = new AbortController()
    const count = received.length
    const pending = outcome(invoke(action, controller.signal))
    await until(() => received.slice(count).some(r => r.op === op))
    const item = received.slice(count).find(r => r.op === op)
    const closed = once(item.sock, 'close')
    controller.abort()
    assert.equal(await pending, 'AbortError', action + ': stop must not wait for transport timeout')
    await until(() => item.sock.destroyed)
    await closed
    assert.equal(received.slice(count).filter(r => r.op === op).length, 1)
    assert.ok(!('signal' in item.client))
    console.log('PASS interrupted ' + action + ', connection closed without retry')
  }
  reply = true
  const count = received.length
  const aborted = AbortSignal.abort()
  assert.equal(await outcome(invoke('open', aborted)), 'AbortError')
  await delay(20)
  assert.equal(received.length, count, 'pre-cancelled open must not dispatch')
  assert.match((await invoke('list', new AbortController().signal)).text, /about:blank/)
  assert.equal(typeof tool.timeoutMs, 'number')
  const pendingTool = defineTool({ name: 'fixture', parameters: {}, output: textOutput, timeoutMs: 30, execute: () => new Promise(() => {}) })
  assert.equal(await outcome(pendingTool.execute({}, {})), 'TimeoutError')
  console.log('PASS pre-cancel sends nothing; next list succeeds; total deadline also works without a host signal')
} finally {
  for (const sock of clients) sock.destroy()
  if (server) await new Promise(resolve => server.close(resolve))
  net.connect = originalConnect
  fs.rmSync(dir, { recursive: true, force: true })
}

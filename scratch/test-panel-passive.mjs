// #16: monitor passive settings and failed calls using only a synthetic HOME.
// The guard records forbidden accesses before returning an error; it never
// opens a browser profile or tries to reproduce a macOS permission deadlock.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'
import http from 'node:http'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-passive-'))
process.env.HOME = process.env.USERPROFILE = home
process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local')
process.env.DSH_BRIDGE_DIR = path.join(home, 'bridge-test')
delete process.env.DSH_BRIDGE_TOKEN
delete process.env.DSH_BRIDGE_SOCK

const { paths, STORE_EXT_IDS } = await import('../plugin/setup.js')
const { panelHandler, panelState, PANEL_ROUTE } = await import('../plugin/panel.js')
const { call } = await import('../plugin/core/transport.js')
const p = paths(home)
const root = path.normalize(p.chromeDir)
const hits = [], restores = []
let server
const originalNow = Date.now
try {
  // Fake name only. An implementation that lists even an empty directory
  // is still incorrect, and a swallowed access error still counts.
  fs.mkdirSync(path.join(root, 'Default', 'Extensions'), { recursive: true })
  for (const [obj, names] of [[fs, ['readdirSync', 'statSync', 'lstatSync', 'existsSync', 'readFileSync', 'openSync', 'opendirSync']],
                              [fs.promises, ['readdir', 'stat', 'lstat', 'readFile', 'open', 'opendir']]]) {
    for (const key of names) {
      const original = obj[key]
      obj[key] = function(file, ...args) {
        if (typeof file === 'string') {
          const rel = path.relative(root, path.resolve(file))
          if (rel === '' || !rel.startsWith('..') && !path.isAbsolute(rel)) {
            hits.push(key + ': ' + rel)
            throw Error('synthetic browser profile is off limits')
          }
        }
        return original.call(this, file, ...args)
      }
      restores.push(() => { obj[key] = original })
    }
  }
  const syncExec = cp.execFileSync
  cp.execFileSync = (cmd) => { hits.push('sync command: ' + cmd); throw Error('no synchronous command during polling or failed calls') }
  restores.push(() => { cp.execFileSync = syncExec })
  syncBuiltinESMExports()
  const serve = (id, wait) => async (op, args, timeout, quiet) => {
    assert.ok(quiet, 'handshake must not launch error helpers')
    if (wait) await wait
    return op === 'version' ? { version: '2.3.0', id } : { attachedCount: 0 }
  }
  const valid = async () => {
    const stopped = await panelState(() => assert.fail('no socket'), () => false)
    assert.equal(stopped.connected, false); assert.equal(stopped.store, null)
    const noReply = await panelState(async () => { throw Error('closed') }, () => true)
    assert.equal(noReply.connected, false); assert.equal(noReply.store, null)
    for (const [id, store] of [[STORE_EXT_IDS[0], true], ['mhlkjkblmdleplggfengldbdmkabloce', false]]) {
      const s = await panelState(serve(id), () => true)
      assert.ok(s.connected); assert.deepEqual(s.ext, { version:'2.3.0', id, store })
      assert.deepEqual(s.store, store ? {version:'2.3.0'} : null)
    }
    await assert.rejects(call('version', {}, 100))
  }
  await valid()
  await valid()
  Date.now = () => originalNow() + 30_001
  await valid()
  Date.now = originalNow
  let release, announce
  const gated = new Promise(r => { release = r })
  const entered = new Promise(r => { announce = r })
  const handler = panelHandler({ call: (...args) => { announce(); return serve(STORE_EXT_IDS[0], gated)(...args) }, sock: () => true, origin: () => '' })
  server = http.createServer((req,res) => req.url === PANEL_ROUTE ? handler(req,res) : res.end('ready'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port
  const poll = fetch(url + PANEL_ROUTE, {signal:AbortSignal.timeout(5000)})
  try {
    await Promise.race([entered, sleep(3000, undefined, {ref:false}).then(() => {throw Error('version request not reached')})])
    assert.equal(await (await fetch(url + '/health', {signal:AbortSignal.timeout(2000)})).text(), 'ready')
  } finally { release() }
  assert.equal((await (await poll).json()).connected, true)
  assert.deepEqual(hits, [])
  console.log('PASS: no profile reads/sync commands in cold, warm or expired-cache polls, handshake failures and error hints; store/local handshake correct; independent HTTP request completed while a settings request was pending')
} finally {
  Date.now = originalNow
  server?.closeAllConnections(); server?.close()
  for (const fn of restores.reverse()) fn()
  syncBuiltinESMExports()
  fs.rmSync(home, {recursive:true, force:true})
}

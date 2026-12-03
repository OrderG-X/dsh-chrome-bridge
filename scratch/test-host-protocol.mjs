// 真实宿主 + 假扩展。只使用临时目录，不需要 Chrome。
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'

test('宿主协议、日志轮转与升级排空', { timeout: 55_000 }, async () => {
  const win = process.platform === 'win32'
  const dir = fs.mkdtempSync(path.join(win ? os.tmpdir() : '/tmp', 'dsh-proto-'))
  const host = path.join(dir, 'host.mjs')
  const log = path.join(dir, 'dsh-bridge.log')
  const tokenFile = path.join(dir, 'dsh-bridge.token')
  fs.copyFileSync(new URL('../plugin/vendor/host/host.js', import.meta.url), host)
  const hash = crypto.createHash('sha256').update(fs.readFileSync(host)).digest('hex').slice(0, 16)
  fs.writeFileSync(log, 'previous crash\n')
  const env = { ...process.env, DSH_BRIDGE_DIR: dir, DSH_BRIDGE_HEAL_MS: '100' }
  for (const key of ['DSH_BRIDGE_LOG', 'DSH_BRIDGE_TOKEN', 'DSH_BRIDGE_SOCK']) delete env[key]
  const proc = spawn(process.execPath, [host], { env, stdio: ['pipe', 'pipe', 'inherit'] })
  const exited = once(proc, 'exit')
  const messages = []
  let input = Buffer.alloc(0)
  proc.stdout.on('data', (chunk) => {
    input = Buffer.concat([input, chunk])
    while (input.length >= 4) {
      const size = input.readUInt32LE()
      if (input.length < 4 + size) break
      messages.push(JSON.parse(input.subarray(4, size + 4)))
      input = input.subarray(size + 4)
    }
  })
  async function until(fn) {
    for (let i = 0; i < 150; i++) { if (fn()) return; await sleep(20) }
    assert.fail('等待宿主响应超时')
  }
  async function readFrame() {
    await until(() => messages.length)
    return messages.shift()
  }
  function send(obj) {
    const data = Buffer.from(JSON.stringify(obj))
    const header = Buffer.alloc(4)
    header.writeUInt32LE(data.length)
    proc.stdin.write(Buffer.concat([header, data]))
  }
  try {
    await until(() => fs.existsSync(tokenFile))
    const [token, pipe] = fs.readFileSync(tokenFile, 'utf8').split('\n')
    const address = win ? pipe.trim() : path.join(dir, 'dsh-bridge.sock')
    function request(req) {
      return new Promise((resolve, reject) => {
        const socket = net.connect(address)
        const chunks = []
        socket.on('error', reject)
        socket.on('connect', () => socket.write(JSON.stringify({ token, ...req }) + '\n'))
        socket.on('data', (data) => chunks.push(data))
        socket.on('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks))) } catch (err) { reject(err) }
        })
      })
    }
    assert.equal(fs.readFileSync(log + '.1', 'utf8'), 'previous crash\n')
    assert.match((await request({ token: 'wrong', op: 'status' })).error, /token/)
    const initSt = (await request({ op: 'status' })).result
    assert.equal(initSt.hostHash, hash)
    assert.equal(initSt.instanceId, `pid-${proc.pid}`)
    assert.ok(initSt.hostSocket)
    assert.ok(initSt.registryFile && fs.existsSync(initSt.registryFile))
    send({ hostMeta: true, instanceId: 'proto-chrome', label: 'Proto', browser: 'Chrome', extId: 'ext-proto', extVersion: '2.0.0', focusedAt: 12345 })
    await sleep(50)
    const metaSt = (await request({ op: 'status' })).result
    assert.equal(metaSt.instanceId, 'proto-chrome')
    assert.equal(metaSt.label, 'Proto')
    assert.equal(metaSt.browser, 'Chrome')
    assert.equal(metaSt.focusedAt, 12345)
    send({ hostPing: true })
    const pong = await readFrame()
    assert.equal(pong.hostHash, hash)
    assert.equal(pong.socketOk, true)

    const large = net.connect(address)
    await once(large, 'connect')
    large.setTimeout(2000, () => large.destroy(new Error('超限连接未断开')))
    const closed = once(large, 'close')
    large.write(Buffer.alloc(65537, 32))
    await closed
    assert.match((await request({ op: 'size', args: { text: 'a'.repeat(921600) } })).error, /KB.*请拆小参数或分段处理/)

    const answer = request({ op: 'chunk', id: 'client', timeoutMs: 2000 })
    const frame = await readFrame()
    assert.equal(frame.timeoutMs, 1800)
    const id = frame.id
    send({ id, chunk: { seq: 1, total: 2 }, data: '' })
    send({ id, chunk: { seq: 0, total: 2 }, data: JSON.stringify({ id, ok: true, result: '完整' }) })
    assert.deepEqual(await answer, { id: 'client', ok: true, result: '完整' })

    const partial = request({ op: 'partial', timeoutMs: 40000 })
    send({ id: (await readFrame()).id, chunk: { seq: 0, total: 2 }, data: '{' })
    assert.match((await partial).error, /分片重组超时/)
    assert.equal((await request({ op: 'status' })).result.pending, 0)

    const pending = request({ op: 'finish' })
    const last = await readFrame()
    fs.appendFileSync(host, '\n// updated\n')
    await sleep(350)
    assert.match((await request({ op: 'late' })).error, /重启/)
    send({ id: last.id, ok: true, result: '完成' })
    assert.equal((await pending).result, '完成')
    await until(() => proc.exitCode !== null)
    assert.equal(proc.exitCode, 0)
  } finally {
    if (proc.exitCode === null && !proc.signalCode) proc.stdin.end()
    await exited
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

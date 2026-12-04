#!/usr/bin/env node
/**
 * 设置页路由双代宿主鉴权单测（无浏览器依赖）：
 *   node scratch/test-panel-auth.mjs
 *
 * 覆盖：
 *   1. plugin/index.js 通过 webServer.register 注册 auth:'required' 且转发第 3 参数 peer，
 *      并在 Cordis 4.2 严格 inject 下走 ctx.get('connection') 不直接读 ctx.connection；
 *   2. DSH 0.2.3+ peer 准入（仅 owner 放行，远程 owner 允许，guest/空 peer 拒 403，跨站 Origin / Sec-Fetch-Site 拒 403）；
 *   3. DSH 0.2.2 connection.requestRejection 准入（401 / 403 / 放行）；
 *   4. connection 存在但缺 requestRejection 时 fail-closed（即使本机也拒 403）；
 *   5. 无 connection 老宿主退回本机围栏（允许本机 + 自身 Origin / dsh-app://app，拒非本机、DNS 重绑定、跨站、null Origin、非 JSON POST）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

// 隔离临时 HOME / DSH_BRIDGE_DIR，避免 apply(ctx) 测试触碰本机真实 ~/.dsh 与宿主目录
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dcb-panel-auth-'))
process.env.HOME = tmpHome
process.env.USERPROFILE = tmpHome
process.env.DSH_BRIDGE_DIR = path.join(tmpHome, 'bridge')
process.on('exit', () => { try { fs.rmSync(tmpHome, { recursive: true, force: true }) } catch {} })

const { panelHandler, PANEL_ROUTE } = await import('../plugin/panel.js')
const { apply } = await import('../plugin/index.js')

async function startServer(makeHandler) {
  let port = 0
  let currentPeer = undefined
  let fakeRemote = ''
  const handler = makeHandler(() => `http://127.0.0.1:${port}`)
  const server = http.createServer((req, res) => {
    if (fakeRemote) Object.defineProperty(req.socket, 'remoteAddress', { value: fakeRemote, configurable: true })
    Promise.resolve(handler(req, res, currentPeer)).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  port = server.address().port
  const send = (method, body, headers = {}) => new Promise((resolve, reject) => {
    const raw = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: PANEL_ROUTE,
      method,
      headers: {
        ...(raw !== undefined && !headers['content-type'] ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
    }, (res) => {
      let acc = ''
      res.on('data', (d) => { acc += d })
      res.on('end', () => resolve({ status: res.statusCode, body: acc ? JSON.parse(acc) : null }))
    })
    req.on('error', reject)
    if (raw !== undefined) req.write(raw)
    req.end()
  })
  return {
    get port() { return port },
    setPeer(p) { currentPeer = p },
    setRemote(ip) { fakeRemote = ip },
    send,
    close: () => new Promise((r) => { server.close(r); server.closeAllConnections?.() }),
  }
}

let passed = 0
async function run(name, fn) {
  await fn()
  passed++
  console.log(`✓ ${name}`)
}

const fakeCall = async (op) => (op === 'version' ? { version: '2.0.0', id: 'test' } : { paused: false, showCursor: true })
const fakeSock = () => false

// 1. DSH 0.2.3+ peer 准入与跨站围栏
{
  let conn = { requestRejection() { throw new Error('peer 存在时不应调旧版 requestRejection') } }
  const srv = await startServer((origin) => panelHandler({ call: fakeCall, sock: fakeSock, origin, connection: () => conn }))
  try {
    await run('DSH 0.2.3：非 owner 的 peer 一律 403（null / {} / guest）', async () => {
      for (const badPeer of [null, {}, { principal: { kind: 'guest' } }]) {
        srv.setPeer(badPeer)
        const r = await srv.send('GET')
        assert.equal(r.status, 403)
        assert.equal(r.body.error, 'forbidden')
      }
    })

    await run('DSH 0.2.3：owner peer 放行本机、桌面壳 dsh-app://app 与远程 owner', async () => {
      srv.setPeer({ principal: { kind: 'owner' } })
      assert.equal((await srv.send('GET')).status, 200)
      assert.equal((await srv.send('GET', undefined, { origin: 'dsh-app://app' })).status, 200)
      srv.setRemote('192.0.2.42')
      assert.equal((await srv.send('GET', undefined, { host: 'dsh.example.com', origin: 'https://dsh.example.com' })).status, 200)
      // 远程连接不得伪造桌面壳 dsh-app://app
      assert.equal((await srv.send('GET', undefined, { origin: 'dsh-app://app' })).status, 403)
      srv.setRemote('')
    })

    await run('DSH 0.2.3：owner peer 仍拦跨站 Origin / Sec-Fetch-Site / null Origin / 非 JSON POST', async () => {
      srv.setPeer({ principal: { kind: 'owner' } })
      assert.equal((await srv.send('GET', undefined, { origin: 'https://evil.example' })).status, 403)
      assert.equal((await srv.send('GET', undefined, { origin: 'null' })).status, 403)
      assert.equal((await srv.send('GET', undefined, { 'sec-fetch-site': 'cross-site' })).status, 403)
      assert.equal((await srv.send('GET', undefined, { 'sec-fetch-site': 'same-site' })).status, 403)
      assert.equal((await srv.send('POST', '{"action":"pause"}', { 'content-type': 'text/plain' })).status, 415)
      assert.equal((await srv.send('DELETE')).status, 405)
    })
  } finally {
    await srv.close()
  }
}

// 2. DSH 0.2.2 connection.requestRejection 与 fail-closed
{
  let conn = null
  const srv = await startServer((origin) => panelHandler({ call: fakeCall, sock: fakeSock, origin, connection: () => conn }))
  try {
    await run('DSH 0.2.2：connection.requestRejection 返回 401 / 403 时原样拒绝', async () => {
      conn = { requestRejection: () => 401 }
      let r = await srv.send('GET')
      assert.equal(r.status, 401)
      assert.equal(r.body.error, 'unauthorized')
      conn = { requestRejection: () => 403 }
      r = await srv.send('GET')
      assert.equal(r.status, 403)
      assert.equal(r.body.error, 'forbidden')
    })

    await run('DSH 0.2.2：connection.requestRejection 放行时 200，且仍拦跨站 Origin', async () => {
      conn = { requestRejection: () => undefined }
      assert.equal((await srv.send('GET')).status, 200)
      assert.equal((await srv.send('GET', undefined, { origin: 'https://evil.example' })).status, 403)
    })

    await run('缺失 requestRejection 的 connection 服务必须 fail-closed（即使本机也 403）', async () => {
      conn = {}
      assert.equal((await srv.send('GET')).status, 403)
    })

    await run('无 connection 老宿主：退回本机围栏（允许本机与自身 Origin，拒 DNS 重绑定与远程）', async () => {
      conn = null
      assert.equal((await srv.send('GET')).status, 200)
      assert.equal((await srv.send('GET', undefined, { origin: `http://127.0.0.1:${srv.port}` })).status, 200)
      assert.equal((await srv.send('GET', undefined, { origin: `http://localhost:${srv.port}` })).status, 200)
      assert.equal((await srv.send('GET', undefined, { origin: 'dsh-app://app' })).status, 200)
      assert.equal((await srv.send('GET', undefined, { host: 'evil.example' })).status, 403)
      srv.setRemote('192.0.2.42')
      assert.equal((await srv.send('GET')).status, 403)
      srv.setRemote('')
    })
  } finally {
    await srv.close()
  }
}

// 3. apply(ctx) 集成契约：webServer.register 声明 auth:'required'，Cordis 4.2 严格 inject 不抛错
await run('apply(ctx) 注册 auth:"required" 并在严格 inject 下走 ctx.get("connection")', async () => {
  let registered = null
  let rejectCode = 401
  const connSvc = { requestRejection: () => rejectCode }
  const ctx = {
    tools: { register() {} },
    on() {},
    get: (k) => (k === 'connection' ? connSvc : undefined),
    inject(deps, fn) {
      if (deps.includes('webServer')) {
        const sub = {
          webServer: {
            register(opts) { registered = opts; return () => {} },
            getOrigin: () => 'http://127.0.0.1:4321',
          },
          effect(f) { return f() },
          get: (k) => (k === 'connection' ? connSvc : undefined),
        }
        Object.defineProperty(sub, 'connection', {
          get() { throw new Error('cannot get property "connection" without inject') },
        })
        fn(sub)
      }
    },
  }
  Object.defineProperty(ctx, 'connection', {
    get() { throw new Error('cannot get property "connection" without inject') },
  })
  apply(ctx, { locale: 'zh' })
  assert.ok(registered, '应注册设置页路由')
  assert.equal(registered.kind, 'exact')
  assert.equal(registered.path, PANEL_ROUTE)
  assert.equal(registered.auth, 'required')

  // 走 registered.handler 验证 0.2.2 connection.requestRejection 与 0.2.3 peer 都真正接通
  const invoke = async (peer) => {
    let status = 0
    let body = ''
    await registered.handler(
      { method: 'GET', headers: { host: '127.0.0.1:4321' }, socket: { remoteAddress: '127.0.0.1' } },
      { writeHead(c) { status = c }, end(b) { body = b } },
      peer,
    )
    return { status, body: JSON.parse(body) }
  }
  assert.equal((await invoke(undefined)).status, 401)
  assert.equal((await invoke({ principal: { kind: 'guest' } })).status, 403)
  assert.equal((await invoke({ principal: { kind: 'owner' } })).status, 200)
})

console.log(`\n全部 ${passed} 项设置页鉴权单测通过`)

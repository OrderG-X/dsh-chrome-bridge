/**
 * 宿主自愈：系统清理临时目录（macOS 每天 0 点的 tmp_cleaner 删 /tmp 里 3 天没读过的文件）删掉 token 文件后，
 * 宿主要自己写回去；连 socket 文件都没了就等手上的调用回完再退出（扩展会重新拉起一个新宿主）。
 * 两个宿主同时在（两个 Chrome 资料 / Chrome + Edge）时，只有客户端正连着的那个补写 token。
 * 起真宿主进程（临时目录，不碰真实的 /tmp/dsh-bridge-*），检查间隔调成 200ms。
 *
 *   node scratch/test-host-heal.mjs
 */

import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WIN = process.platform === 'win32'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failures = 0
function check(name, cond, extra = '') {
  console.log(`${cond ? '✓' : '✗'} ${name}${cond ? '' : `  ${extra}`}`)
  if (!cond) failures++
}
async function until(fn, ms = 5000) {
  for (let t = 0; t < ms; t += 50) { if (fn()) return true; await sleep(50) }
  return false
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-heal-'))
const run = path.join(dir, 'run')
const token = path.join(run, 'dsh-bridge.token')
const sock = path.join(run, 'dsh-bridge.sock')
const logFile = path.join(run, 'dsh-bridge.log')
const hosts = []

/** 起一个宿主。stdin 用管道（不是终端）= 由浏览器拉起的正常模式，不是 --standalone */
function startHost(extraEnv = {}) {
  const env = { ...process.env, DSH_BRIDGE_DIR: run, DSH_BRIDGE_HEAL_MS: '200', ...extraEnv }
  // 外面设了这些就会盖过 DSH_BRIDGE_DIR：清掉，免得测试去动真宿主的 socket / token / 日志
  for (const k of ['DSH_BRIDGE_SOCK', 'DSH_BRIDGE_TOKEN', 'DSH_BRIDGE_LOG']) delete env[k]
  const p = spawn(process.execPath, [path.join(ROOT, 'plugin/vendor/host/host.js')], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  const h = { p, exited: false, code: null, toHost: [] }
  p.on('exit', (code) => { h.exited = true; h.code = code })
  p.stderr.resume()
  let buf = Buffer.alloc(0)
  p.stdout.on('data', (d) => {   // 宿主发给「扩展」的消息
    buf = Buffer.concat([buf, d])
    while (buf.length >= 4) {
      const n = buf.readUInt32LE(0)
      if (buf.length < 4 + n) break
      h.toHost.push(JSON.parse(buf.subarray(4, 4 + n).toString('utf8')))
      buf = buf.subarray(4 + n)
    }
  })
  /** 假装是扩展，往宿主的 stdin 发一条 native messaging 消息 */
  h.fromExt = (obj) => {
    const payload = Buffer.from(JSON.stringify(obj))
    const head = Buffer.alloc(4)
    head.writeUInt32LE(payload.length, 0)
    p.stdin.write(Buffer.concat([head, payload]))
  }
  hosts.push(h)
  return h
}
const readToken = () => fs.readFileSync(token, 'utf8')
const sockPath = () => (WIN ? readToken().split('\n')[1] : sock)

/**
 * 像插件 / cb 那样连上去发一条请求；回 { lines, closed } 随到随填。
 * req 为空就只连上不发（之后用 got.send 发）；slowMs：先不读，过这么久再读（模拟读得慢的客户端）
 */
function client(req, { slowMs = 0 } = {}) {
  const s = net.connect(sockPath())
  const tok = readToken().split('\n')[0]
  const got = { lines: [], closed: false, send: (r) => s.write(JSON.stringify({ token: tok, ...r }) + '\n'), destroy: () => s.destroy() }
  let acc = ''
  s.setEncoding('utf8')
  s.on('data', (d) => {
    acc += d
    let i
    while ((i = acc.indexOf('\n')) >= 0) { got.lines.push(JSON.parse(acc.slice(0, i))); acc = acc.slice(i + 1) }
  })
  s.on('error', () => {})
  s.on('close', () => { got.closed = true })
  if (slowMs) { s.pause(); setTimeout(() => s.resume(), slowMs) }
  if (req) got.send(req)
  return got
}

try {
  // ── 单个宿主：token 被删就写回 ──
  const a = startHost()
  check('宿主起来、写了 token', await until(() => fs.existsSync(token)), fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '')
  const before = readToken()
  if (!WIN) check('监听用的临时名字改成了正式的 socket，没留下', fs.existsSync(sock) && !fs.readdirSync(run).some((f) => f.startsWith('.s')), fs.readdirSync(run).join(','))

  // 清理程序按「多久没用」删：在用的宿主一直刷新 token 文件的时间，它就永远不算旧
  const old = new Date(Date.now() - 5 * 86400_000)
  fs.utimesSync(token, old, old)
  check('token 文件的时间一直被刷新（不会被当成几天没用的旧文件）', await until(() => Date.now() - fs.statSync(token).mtimeMs < 60_000, 3000))

  fs.unlinkSync(token)
  check('token 文件被删后自己写回来', await until(() => fs.existsSync(token), 3000))
  check('写回的内容和原来一样（客户端拿它照样连得上）', fs.existsSync(token) && readToken() === before)
  check('日志里说了一声', /token 文件被删了/.test(fs.readFileSync(logFile, 'utf8')))
  check('宿主还活着', !a.exited)
  const st = client({ id: 's1', op: 'status' })
  check('写回后客户端连得上', await until(() => st.lines.length) && st.lines[0].ok, JSON.stringify(st.lines))

  // ── 两个宿主并存：不互相抢占主入口，各自独立通道 + DIR/hosts/<pid>.json ──
  const hostsDir = path.join(run, 'hosts')
  const aRegFile = path.join(hostsDir, `${a.p.pid}.json`)
  check('第一个宿主写了独立注册文件', await until(() => fs.existsSync(aRegFile)))

  const b = startHost({ DSH_BRIDGE_HEARTBEAT_MS: '200' })
  const bRegFile = path.join(hostsDir, `${b.p.pid}.json`)
  check('第二个宿主起来、写了独立注册文件', await until(() => fs.existsSync(bRegFile)))
  await sleep(300)
  check('第二个宿主绝不抢占存活主宿主的 token', readToken() === before, readToken())

  const aReg = JSON.parse(fs.readFileSync(aRegFile, 'utf8'))
  const bReg = JSON.parse(fs.readFileSync(bRegFile, 'utf8'))
  check('DIR/hosts/ 同时有 2 份有效注册文件且 token 各自独立',
    aReg.pid === a.p.pid && bReg.pid === b.p.pid && aReg.token !== bReg.token && aReg.socket !== bReg.socket)

  const clientTo = (addr, tok, req) => {
    const s = net.connect(addr)
    const got = { lines: [], closed: false }
    let acc = ''
    s.setEncoding('utf8')
    s.on('data', (d) => {
      acc += d
      let i
      while ((i = acc.indexOf('\n')) >= 0) { got.lines.push(JSON.parse(acc.slice(0, i))); acc = acc.slice(i + 1) }
    })
    s.on('error', () => {})
    s.on('close', () => { got.closed = true })
    s.write(JSON.stringify({ token: tok, ...req }) + '\n')
    return got
  }

  // 各自独立 socket + token 均可通信，且 hostMeta 实时更新
  a.fromExt({ hostMeta: true, instanceId: 'chrome-work', label: 'Work', browser: 'Chrome', extId: 'ext-a', extVersion: '2.0.0', focusedAt: 1000 })
  b.fromExt({ hostMeta: true, instanceId: 'edge-personal', label: 'Personal', browser: 'Edge', extId: 'ext-b', extVersion: '2.0.0', focusedAt: 2000 })
  check('hostMeta 实时刷新各自注册文件', await until(() => {
    try {
      const ra = JSON.parse(fs.readFileSync(aRegFile, 'utf8'))
      const rb = JSON.parse(fs.readFileSync(bRegFile, 'utf8'))
      return ra.id === 'chrome-work' && ra.label === 'Work' && ra.browser === 'Chrome' && ra.extConnected === true
        && rb.id === 'edge-personal' && rb.label === 'Personal' && rb.browser === 'Edge' && rb.focusedAt === 2000
    } catch { return false }
  }))

  const sa = clientTo(aReg.socket, aReg.token, { id: 'ha', op: 'status' })
  const sb = clientTo(bReg.socket, bReg.token, { id: 'hb', op: 'status' })
  check('双宿主各自独立通道均可通信且 status 带新字段',
    await until(() => sa.lines.length && sb.lines.length)
    && sa.lines[0].result?.pid === a.p.pid && sa.lines[0].result?.instanceId === 'chrome-work' && sa.lines[0].result?.label === 'Work'
    && sb.lines[0].result?.pid === b.p.pid && sb.lines[0].result?.instanceId === 'edge-personal' && sb.lines[0].result?.browser === 'Edge',
    JSON.stringify([sa.lines, sb.lines]))

  // token 被删时只有主宿主 a 补写，b 不抢
  fs.unlinkSync(token)
  await until(() => fs.existsSync(token), 3000)
  await sleep(600)
  check('两个宿主都在时：补回的是主宿主的 token', fs.existsSync(token) && readToken() === before,
    fs.existsSync(token) ? readToken() : '(没有)')
  const st2 = client({ id: 's2', op: 'status' })
  check('补回后客户端照样连得上主宿主', await until(() => st2.lines.length) && st2.lines[0].ok && st2.lines[0].result.pid === a.p.pid, JSON.stringify(st2.lines))
  check('两个宿主都没被误杀', !a.exited && !b.exited)

  // token 被篡改：主宿主一轮内改回自己的，从宿主不跟它抢
  fs.writeFileSync(token, bReg.token + '\n')
  await sleep(800)
  check('token 被改写：主宿主一轮内改回自己的', readToken() === before, readToken())
  await sleep(600)
  check('之后就稳住了，不来回抢', readToken() === before && !a.exited && !b.exited)

  // 强杀 b（SIGKILL，跳过优雅退出），验证存活宿主 a 心跳自动清理 b 的死注册文件和死 socket（先起一个短心跳宿主或等 b 死后清理）
  // 这里用 SIGKILL 杀 a，让短心跳的 b 自动清理 a 的死文件；再让后续测试在干净环境继续
  const bSock = bReg.socket
  a.p.kill('SIGKILL')
  await until(() => a.exited)
  check('强杀主宿主后，存活宿主心跳自动清理死注册文件与死 socket',
    await until(() => !fs.existsSync(aRegFile) && (WIN || !fs.existsSync(aReg.socket)), 3000))
  const sb2 = clientTo(bSock, bReg.token, { id: 'hb2', op: 'status' })
  check('清理后存活宿主保持连通', await until(() => sb2.lines.length) && sb2.lines[0].ok && sb2.lines[0].result.pid === b.p.pid)
  // Windows 上 child.kill('SIGTERM') 直接 TerminateProcess 强杀（不触发退出钩子）；
  // 真实浏览器优雅关闭原生宿主靠关 stdin 管道（host.js stdin end → shutdown(0)）
  if (WIN) b.p.stdin.end()
  else b.p.kill('SIGTERM')
  const bExited = await until(() => b.exited)
  check('优雅退出后删掉自己的注册文件与独立 socket',
    bExited && b.code === 0 && !fs.existsSync(bRegFile) && (WIN || !fs.existsSync(bSock)),
    `exited=${bExited} code=${b.code}`)

  // 起一个新的主宿主承接后续协议与排空测试（旧主入口 sock 残留已被自动承接）
  const b2 = startHost()
  await until(() => fs.existsSync(token) && fs.existsSync(path.join(hostsDir, `${b2.p.pid}.json`)))
  await sleep(200)

  // 坏请求不能把宿主弄崩
  const raw = net.connect(sockPath())
  let rawOut = ''
  raw.setEncoding('utf8')
  raw.on('data', (d) => { rawOut += d })
  raw.on('error', () => {})
  raw.write('null\n')
  await until(() => rawOut.includes('\n'))
  await sleep(200)
  check('收到 null 这种请求：回错、宿主不崩', /JSON 对象/.test(rawOut) && !b2.exited, rawOut)

  if (!WIN) {
    // ── socket 文件没了：手上有没回话的调用就等它回完再退 ──
    b2.fromExt({ hello: true })   // 「扩展」连上了
    await sleep(100)

    // 两个客户端碰巧用同一个 id：各拿各的结果
    const x1 = client({ id: 'same', op: 'eval', args: { tabId: 1, expression: '"一"' } })
    const x2 = client({ id: 'same', op: 'eval', args: { tabId: 2, expression: '"二"' } })
    await until(() => b2.toHost.filter((m) => m.op === 'eval' && m.args && (m.args.tabId === 1 || m.args.tabId === 2)).length === 2)
    const fwd = b2.toHost.filter((m) => m.op === 'eval' && m.args && (m.args.tabId === 1 || m.args.tabId === 2))
    check('转给扩展时用宿主自己的 id（不撞）', fwd.length === 2 && fwd[0].id !== fwd[1].id && fwd.every((m) => m.id !== 'same'), JSON.stringify(fwd))
    for (const m of fwd.reverse()) b2.fromExt({ id: m.id, ok: true, result: { value: m.args.tabId === 1 ? '一' : '二' } })
    await until(() => x1.lines.length && x2.lines.length)
    check('同一个 id 的两个客户端各拿各的结果、id 还是它自己的', x1.lines[0]?.result?.value === '一' && x2.lines[0]?.result?.value === '二' && x1.lines[0].id === 'same' && x2.lines[0].id === 'same',
      JSON.stringify([x1.lines, x2.lines]))
    const pend = client({ id: 'p1', op: 'shot', args: { tabId: 1 }, timeoutMs: 20000 }, { slowMs: 1500 })
    const late = client(null)   // 早就连上、晚点才发请求的客户端
    const gone = client({ id: 'p4', op: 'eval', args: { tabId: 1, expression: '1' }, timeoutMs: 20000 })   // 发完就走的客户端
    // 宿主转给扩展时换成了自己的 id：按内容认
    const p1 = () => b2.toHost.find((m) => m.op === 'shot')
    const p4 = () => b2.toHost.find((m) => m.op === 'eval' && m.args.expression === '1')
    check('请求转给了扩展', await until(() => p1() && p4()), JSON.stringify(b2.toHost))
    gone.destroy()
    await until(() => gone.closed)
    fs.unlinkSync(sock)
    await sleep(1800)   // 发现没了以后隔一秒再确认一次，才开始收尾
    check('socket 被删、但还有调用没回：先不退', !b2.exited)
    late.send({ id: 'p3', op: 'click', args: { tabId: 1, x: 1, y: 1 } })
    check('退出前新来的操作：不转给扩展，明说没执行', await until(() => late.lines.length) && /没执行/.test(late.lines[0].error) && !b2.toHost.some((m) => m.op === 'click'),
      JSON.stringify(late.lines))
    b2.fromExt({ id: p4().id, ok: true, result: { value: 1 } })   // 回给已经走了的客户端：不该让宿主一直等它
    const big = 'x'.repeat(4 * 1024 * 1024)   // 一张大截图那么大
    b2.fromExt({ id: p1().id, ok: true, result: { data: big } })
    check('扩展回的大回话完整送到（客户端读得慢也不截断）、id 换回客户端自己的', await until(() => pend.lines.length, 8000) && pend.lines[0].ok && pend.lines[0].result.data.length === big.length && pend.lines[0].id === 'p1',
      `${pend.lines.length} 行，${pend.closed ? '连接已断' : '连接还在'}`)
    check('回完就退出，让扩展重新拉起', await until(() => b2.exited, 3000))

    // ── 一直不回：等到上限就告诉客户端「结果未知」再退 ──
    const c = startHost({ DSH_BRIDGE_DRAIN_MS: '600' })
    await until(() => fs.existsSync(sock) && !c.exited)
    await sleep(300)
    c.fromExt({ hello: true })
    await sleep(100)
    const stuck = client({ id: 'p2', op: 'eval', args: { tabId: 1, expression: '1' }, timeoutMs: 20000 })
    await until(() => c.toHost.some((m) => m.op === 'eval'))
    fs.unlinkSync(sock)
    check('等不到回话：明确告诉客户端结果未知', await until(() => stuck.lines.length, 4000) && /不确定/.test(stuck.lines[0].error) && stuck.lines[0].id === 'p2', JSON.stringify(stuck.lines))
    check('然后退出', await until(() => c.exited, 3000))

    // ── socket 只是被挪开一瞬间（别的宿主退出时会这样）：不当成被删了 ──
    const f = startHost()
    await until(() => fs.existsSync(sock) && fs.existsSync(token))
    await sleep(300)
    const tmpName = path.join(run, 'moved')
    // 只挪开一次（400ms = 2 倍心跳间隔，保证 healFiles 至少撞见一次消失；
    // 随后放回且不再反复挪动，避免旧写法「每 200ms 挪一次 × 10 轮」与 host.js 1000ms 复查产生 5 倍频共振）
    fs.renameSync(sock, tmpName)
    await sleep(400)
    fs.renameSync(tmpName, sock)
    await sleep(1500)
    const st4 = client({ id: 's4', op: 'status' })
    check('socket 被挪开一瞬间又放回：宿主照常干活，不退出', !f.exited && await until(() => st4.lines.length) && st4.lines[0].ok, JSON.stringify(st4.lines))
    f.p.kill('SIGTERM')
    await until(() => f.exited)
    // 若上一项异常退出导致旧 sock 残留，先清理再测「目录占位」，避免连带抛出 EEXIST 中断后续断言
    try { fs.rmSync(sock, { force: true }) } catch {}

    // ── socket 的位置被一个目录占着：起不来就退，别把那个目录挪走 ──
    fs.mkdirSync(sock)
    const g = startHost()
    check('socket 位置被占：宿主起不来就退出', await until(() => g.exited, 5000))
    check('占位的目录原样留着，没被挪走', fs.statSync(sock).isDirectory() && !fs.readdirSync(run).some((x) => x.startsWith('.s')), fs.readdirSync(run).join(','))
    fs.rmdirSync(sock)

    // ── 正常退出只删自己的 socket：从宿主退出不能删掉主宿主的，主宿主退出删掉主入口 ──
    const d = startHost()
    await until(() => fs.existsSync(sock) && fs.existsSync(token))
    const e = startHost()
    await until(() => fs.existsSync(path.join(hostsDir, `${e.p.pid}.json`)))
    await sleep(200)
    e.p.kill('SIGTERM')
    await until(() => e.exited)
    const st3 = client({ id: 's3', op: 'status' })
    check('从宿主退出后，主宿主的 socket 还在、连得上', fs.existsSync(sock) && await until(() => st3.lines.length) && st3.lines[0].result?.pid === d.p.pid, JSON.stringify(st3.lines))
    d.p.kill('SIGTERM')
    await until(() => d.exited)
    check('主宿主退出时删掉自己的 socket，不留临时文件', !fs.existsSync(sock) && !fs.readdirSync(run).some((f) => f.startsWith('.s') || f.startsWith('.h')), fs.readdirSync(run).join(','))
  }
} finally {
  for (const h of hosts) if (!h.exited) h.p.kill()
  await sleep(150)
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
}

if (failures) {
  console.log(`\n❌ ${failures} 项没过`)
  process.exit(1)
}
console.log('\n✅ 全部通过')

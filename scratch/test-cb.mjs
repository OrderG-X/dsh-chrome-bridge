import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const WIN = process.platform === 'win32'
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const CB = path.join(ROOT, 'plugin/vendor/cb')
const SAFE_TMP = !WIN && os.tmpdir().split(path.sep).some(s => s.startsWith('.')) ? '/tmp' : os.tmpdir()
const TMP = fs.mkdtempSync(path.join(SAFE_TMP, 'cb-test-'))
const HOME = path.join(TMP, 'home')
const RUN = path.join(TMP, 'run')
const WORK = path.join(TMP, 'work')
const CHILD_TMP = path.join(TMP, 'tmp')
const OUTSIDE = path.join(TMP, 'outside')
for (const dir of [HOME, RUN, WORK, CHILD_TMP, OUTSIDE]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
const SOCK = WIN ? `\\\\.\\pipe\\dsh-cb-test-${process.pid}-${Date.now()}` : path.join(RUN, 'dsh-bridge.sock')
const TOKEN = 'test-token'
fs.writeFileSync(path.join(RUN, 'dsh-bridge.token'), WIN ? `${TOKEN}\n${SOCK}\n` : `${TOKEN}\n`, { mode: 0o600 })
const ENV = {
  ...process.env,
  HOME,
  USERPROFILE: HOME,
  TMPDIR: CHILD_TMP,
  TMP: CHILD_TMP,
  TEMP: CHILD_TMP,
  DSH_BRIDGE_DIR: RUN,
  DSH_BRIDGE_TOKEN: path.join(RUN, 'dsh-bridge.token'),
  DSH_BRIDGE_SOCK: SOCK,
}
delete ENV.DSH_CB_ALLOW_ANY_UPLOAD
delete ENV.DSH_BRIDGE_LOG

const results = []
function check(name, fn) {
  try { fn(); results.push(`PASS ${name}`) } catch (e) { results.push(`FAIL ${name}: ${e.stack || e}`); process.exitCode = 1 }
}
async function run(args, opts = {}) {
  try {
    const r = await exec(process.execPath, [CB, ...args], { cwd: WORK, env: { ...ENV, ...opts.env }, timeout: 15000, maxBuffer: 4 * 1024 * 1024 })
    return { code: 0, ...r }
  } catch (e) { return { code: e.code, stdout: e.stdout || '', stderr: e.stderr || '', error: e } }
}
async function ok(args, opts) {
  const r = await run(args, opts)
  assert.equal(r.code, 0, r.stderr || r.stdout || String(r.error))
  return r
}

let server = null
const requests = []
const diagnostics = {
  text: 'Structured diagnostic report', version: '1.16.0', id: 'mock-extension', connected: true,
  paused: true, pauseReason: 'manual', disconnectReason: 'sleep', attachedCount: 3, recentErrors: [{ error: 'one' }, { error: 'two' }],
}
let legacy = false
const tabs = [
  { id: 20, active: true, focused: true, agentWindow: true, title: 'agent', url: 'https://agent.test' },
  { id: 10, active: true, focused: false, agentWindow: false, title: 'other', url: 'https://other.test' },
  { id: 30, active: true, focused: true, agentWindow: false, title: 'user', url: 'https://user.test' },
]
function mockResult(op, args) {
  if (op === 'status') return { pid: process.pid, extConnected: true, socket: SOCK }
  if (op === 'version') return { version: legacy ? '1.15.0' : diagnostics.version, id: 'mock-extension' }
  if (op === 'diagnostics') {
    if (legacy) throw new Error('未知操作: diagnostics')
    return diagnostics
  }
  if (op === 'cursor') return { action: args.action }
  if (op === 'click') return { x: args.x, y: args.y }
  if (op === 'type') return { typed: args.text.length }
  if (op === 'panel') return { version: '1.15.0', paused: false, ownWindow: true }
  if (op === 'tabs') return tabs
  if (op === 'upload') return { files: args.files, selector: args.selector }
  if (op === 'shot') return { data: Buffer.from('mock-image').toString('base64'), url: 'https://user.test', title: 'user', full: false }
  if (op === 'eval') return { value: Function(`return (${args.expression})`)() }
  throw new Error(`unexpected op ${op}`)
}
async function startMock() {
  server = net.createServer(sock => {
    let acc = ''
    sock.setEncoding('utf8')
    sock.on('data', chunk => {
      acc += chunk
      const i = acc.indexOf('\n')
      if (i < 0) return
      const req = JSON.parse(acc.slice(0, i))
      requests.push(req)
      if (req.token !== TOKEN) sock.end(JSON.stringify({ id: req.id, ok: false, error: 'bad token' }) + '\n')
      else {
        try { sock.end(JSON.stringify({ id: req.id, ok: true, result: mockResult(req.op, req.args) }) + '\n') }
        catch (e) { sock.end(JSON.stringify({ id: req.id, ok: false, error: e.message }) + '\n') }
      }
    })
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(SOCK, resolve) })
}

try {
  const help = await ok(['help'])
  check('cb help 包含全部关键子命令', () => {
    for (const name of ['doctor', 'status', 'tabs', 'find', 'open', 'close', 'attach', 'detach', 'window', 'logs', 'record', 'upload', 'shot', 'version', 'reload', '--file']) {
      assert.ok(help.stdout.includes(name), `help 缺少 ${name}`)
    }
  })

  const down = await ok(['doctor', '--json'])
  let downReport
  check('doctor --json 未连通输出结构化报告', () => {
    downReport = JSON.parse(down.stdout)
    assert.ok(Array.isArray(downReport.checks) && downReport.checks.length >= 15)
    assert.equal(downReport.ok, false)
    assert.equal(downReport.checks.find(c => c.id === 'host-status').status, 'error')
    assert.ok(downReport.checks.every(c => ['ok', 'warn', 'error'].includes(c.status)))
    assert.ok(downReport.summary && downReport.next)
  })

  fs.mkdirSync(path.join(HOME, 'dsh-bridge-extension'), { recursive: true })
  fs.writeFileSync(path.join(HOME, 'dsh-bridge-extension/manifest.json'), JSON.stringify({ version: '1.14.0' }))
  fs.writeFileSync(path.join(RUN, 'dsh-bridge.log'), Array.from({ length: 7 }, (_, i) => `line-${i + 1}`).join('\n'))
  await startMock()
  const up = await ok(['doctor', '--json'])
  let upReport
  check('doctor --json 连通、版本漂移与日志摘要', () => {
    upReport = JSON.parse(up.stdout)
    assert.equal(upReport.checks.find(c => c.id === 'host-status').status, 'ok')
    assert.equal(upReport.checks.find(c => c.id === 'host-version').status, 'ok')
    assert.equal(upReport.checks.find(c => c.id === 'host-panel').status, 'ok')
    const ext = upReport.checks.find(c => c.id === 'ext-diagnostics')
    assert.equal(ext.status, 'ok')
    assert.deepEqual(ext.details, diagnostics)
    assert.match(ext.message, /3.*2.*sleep.*manual/)
    assert.equal(upReport.checks.find(c => c.id === 'version-drift').status, 'warn')
    const log = upReport.checks.find(c => c.id === 'host-log')
    assert.equal(log.details.lines.length, 5)
    assert.equal(log.details.lines[0], 'line-3')
  })

  const human = await ok(['doctor'])
  check('doctor 人类可读逐项状态与总结', () => {
    assert.match(human.stdout, /✅|⚠️|❌/)
    assert.match(human.stdout, /下一步：cb (tabs|version|status)/)
    assert.match(human.stdout, /line-7/)
  })

  legacy = true
  const legacyDoctor = await ok(['doctor', '--json'])
  check('doctor 在旧版扩展上将未知诊断操作降级为警告', () => {
    const report = JSON.parse(legacyDoctor.stdout)
    assert.equal(report.ok, upReport.ok)
    const ext = report.checks.find(c => c.id === 'ext-diagnostics')
    assert.equal(ext.status, 'warn')
    assert.match(ext.fix, /v1\.16/)
  })
  legacy = false
  const cursor = await ok(['cursor', '30', 'move', '20', '40', '--json'], {
    env: { DSH_CURSOR_JS: path.join(TMP, 'missing-cursor.js') },
  })
  check('cursor 本地没有脚本时直接调用扩展', () => {
    assert.deepEqual(JSON.parse(cursor.stdout), { action: 'move' })
    assert.deepEqual(requests.at(-1).args, { tabId: 30, action: 'move', x: 20, y: 40 })
  })

  const scriptPath = path.join(TMP, 'cursor.js')
  const script = '/* test cursor */'
  fs.writeFileSync(scriptPath, script)
  const cursorEnv = { env: { DSH_CURSOR_JS: scriptPath } }
  for (const [cmd, op] of [[['click', '30', '20', '40'], 'click'], [['type', '30', 'sample'], 'type']]) {
    for (const useLegacy of [false, true]) {
      legacy = useLegacy
      await ok(cmd, cursorEnv)
      check(`${op} 在 ${useLegacy ? '1.15.0 发送光标脚本' : '1.16.0 使用内置光标'}`, () => {
        assert.equal(requests.at(-1).op, op)
        assert.equal(requests.at(-1).args.script, useLegacy ? script : undefined)
      })
    }
  }
  legacy = false

  const uploadable = path.join(WORK, 'upload.txt')
  const hidden = path.join(WORK, '.secret.txt')
  fs.writeFileSync(uploadable, 'ok')
  fs.writeFileSync(hidden, 'secret')
  for (const [name, file] of [
    ['相对路径', 'upload.txt'],
    ['隐藏文件', hidden],
    ['目录外路径', path.join(OUTSIDE, 'outside.txt')],
  ]) {
    if (name === '目录外路径') fs.writeFileSync(file, 'outside')
    const before = requests.length
    const r = await run(['upload', 'active', 'input[type=file]', file])
    check(`upload 拒绝${name}`, () => {
      assert.notEqual(r.code, 0)
      assert.equal(requests.length, before, '拒绝前不应调用宿主')
    })
  }
  fs.mkdirSync(path.join(WORK, '.hidden-dir'))
  fs.writeFileSync(path.join(WORK, '.hidden-dir/file.txt'), 'hidden')
  let r = await run(['upload', 'active', 'input', path.join(WORK, '.hidden-dir/file.txt')])
  check('upload 拒绝隐藏目录', () => assert.notEqual(r.code, 0))

  const escaped = path.join(OUTSIDE, 'outside.txt')
  const link = path.join(WORK, 'escape.txt')
  let canSymlink = true
  try { fs.symlinkSync(escaped, link) } catch { canSymlink = false }
  if (canSymlink) {
    r = await run(['upload', 'active', 'input', link])
    check('upload 拒绝软链接逃逸', () => {
      assert.notEqual(r.code, 0)
      assert.match(r.stderr, /不在当前目录|隐藏/)
    })
  }

  r = await ok(['upload', 'active', 'input', uploadable])
  check('upload 允许当前目录普通文件', () => {
    const req = requests.at(-1)
    assert.equal(req.op, 'upload')
    assert.deepEqual(req.args.files, [fs.realpathSync(uploadable)])
  })
  r = await run(['upload', 'active', 'input', path.join(WORK, '.')])
  check('upload 拒绝目录', () => assert.notEqual(r.code, 0))

  r = await ok(['upload', 'active', 'input', escaped], { env: { DSH_CB_ALLOW_ANY_UPLOAD: '1' } })
  check('DSH_CB_ALLOW_ANY_UPLOAD=1 显式放开目录限制', () => assert.equal(requests.at(-1).args.files[0], fs.realpathSync(escaped)))

  const victim = path.join(WORK, 'victim.txt')
  const shotLink = path.join(WORK, 'shot-link.png')
  fs.writeFileSync(victim, 'do-not-overwrite', { mode: 0o644 })
  if (canSymlink) {
    fs.symlinkSync(victim, shotLink)
    const beforeShot = requests.length
    r = await run(['shot', 'active', '--out', shotLink])
    check('shot 拒绝软链接目标且不覆盖', () => {
      assert.notEqual(r.code, 0)
      assert.match(r.stderr, /软链接/)
      assert.equal(fs.readFileSync(victim, 'utf8'), 'do-not-overwrite')
      assert.equal(requests.length, beforeShot)
    })
  }

  const explicitShot = path.join(WORK, 'explicit.png')
  fs.writeFileSync(explicitShot, 'old', { mode: 0o644 })
  await ok(['shot', 'active', '--out', explicitShot, '--json'])
  check('shot 显式输出收紧为 0600 权限', () => {
    if (!WIN) assert.equal(fs.statSync(explicitShot).mode & 0o777, 0o600)
    assert.equal(fs.readFileSync(explicitShot, 'utf8'), 'mock-image')
  })

  const defaultShot = JSON.parse((await ok(['shot', 'active', '--json'])).stdout)
  check('shot 默认输出到 DIR 且权限 0600', () => {
    assert.equal(path.dirname(defaultShot.file), RUN)
    if (process.platform !== 'win32') assert.equal(fs.statSync(defaultShot.file).mode & 0o777, 0o600)
  })

  // DIR 位于隐藏目录（如 ~/.dsh/chrome-bridge/run）且 TEMP 根目录只读、但 TEMP/dsh-bridge-<uid> 可写时，shot + upload 闭环成功
  if (!WIN) {
    const dotRun = path.join(HOME, '.dsh', 'chrome-bridge', 'run')
    const roTmp = path.join(TMP, 'ro-tmp')
    const writableBridgeSub = path.join(roTmp, `dsh-bridge-${process.getuid()}`)
    fs.mkdirSync(dotRun, { recursive: true, mode: 0o700 })
    fs.mkdirSync(writableBridgeSub, { recursive: true, mode: 0o700 })
    fs.chmodSync(roTmp, 0o555)
    try {
      const specialEnv = { ...ENV, DSH_BRIDGE_DIR: dotRun, TMPDIR: roTmp, TMP: roTmp, TEMP: roTmp }
      const shotRes = JSON.parse((await ok(['shot', 'active', '--json'], { env: specialEnv })).stdout)
      const upRes = await run(['upload', 'active', 'input[type=file]', shotRes.file], { env: specialEnv })
      check('DIR 含 .dsh 且 TEMP 根只读时，shot 自动落入可写子目录并可通过 upload 校验', () => {
        assert.equal(fs.realpathSync(path.dirname(shotRes.file)), fs.realpathSync(writableBridgeSub))
        assert.equal(upRes.code, 0, upRes.stderr)
      })
    } finally {
      try { fs.chmodSync(roTmp, 0o700) } catch {}
    }

    // 临时子目录若是软链接（指向白名单外 0755 目录），shot 必须拒绝该软链接、不篡改目标目录权限，并回退到合法可上传目录
    const symTmp = path.join(TMP, 'sym-tmp')
    const victim0755 = path.join(OUTSIDE, 'victim-0755')
    fs.mkdirSync(symTmp, { recursive: true, mode: 0o700 })
    fs.mkdirSync(victim0755, { recursive: true, mode: 0o755 })
    fs.chmodSync(victim0755, 0o755)
    if (canSymlink) {
      fs.symlinkSync(victim0755, path.join(symTmp, `dsh-bridge-${process.getuid()}`))
      const symEnv = { ...ENV, DSH_BRIDGE_DIR: dotRun, TMPDIR: symTmp, TMP: symTmp, TEMP: symTmp }
      const symShot = JSON.parse((await ok(['shot', 'active', '--json'], { env: symEnv })).stdout)
      const symUp = await run(['upload', 'active', 'input[type=file]', symShot.file], { env: symEnv })
      check('临时子目录为软链接时不改目标目录 0755 权限且截图仍可上传', () => {
        assert.equal(fs.statSync(victim0755).mode & 0o777, 0o755)
        assert.notEqual(fs.realpathSync(path.dirname(symShot.file)), fs.realpathSync(victim0755))
        assert.equal(symUp.code, 0, symUp.stderr)
      })

      // 上层祖先目录为软链接（如 TMPDIR 或 DSH_BRIDGE_DIR 的中间段是软链接）时同样拒绝跟随
      const realInsideVictim = path.join(victim0755, 'real-sub')
      fs.mkdirSync(realInsideVictim, { recursive: true, mode: 0o755 })
      const ancestorLink = path.join(TMP, 'ancestor-link')
      fs.symlinkSync(victim0755, ancestorLink)
      const ancEnv = {
        ...ENV,
        DSH_BRIDGE_DIR: path.join(ancestorLink, 'real-sub'),
        TMPDIR: path.join(ancestorLink, 'real-sub'),
        TMP: path.join(ancestorLink, 'real-sub'),
        TEMP: path.join(ancestorLink, 'real-sub'),
      }
      const ancShot = JSON.parse((await ok(['shot', 'active', '--json'], { env: ancEnv })).stdout)
      const ancUp = await run(['upload', 'active', 'input[type=file]', ancShot.file], { env: ancEnv })
      check('上层祖先目录含软链接时不跟随写入且截图落在可上传白名单目录', () => {
        assert.equal(fs.realpathSync(path.dirname(ancShot.file)), fs.realpathSync(WORK))
        assert.equal(ancUp.code, 0, ancUp.stderr)
      })
    }
  }

  const expression = path.join(WORK, 'expression.js')
  fs.writeFileSync(expression, '40 + 2')
  const evaluated = JSON.parse((await ok(['eval', 'active', '--file', expression, '--json'])).stdout)
  check('eval --file 读取执行并对齐 userTab 优先级', () => {
    assert.equal(evaluated.value, 42)
    const req = requests.at(-1)
    assert.equal(req.op, 'eval')
    assert.equal(req.args.tabId, 20, '第一优先级是 active+focused，即便它属于 agentWindow')
    assert.equal(req.args.expression, '40 + 2')
  })
} finally {
  if (server) await new Promise(resolve => server.close(resolve))
}

// 让一个独立 mock 进程被强制结束，留下真正 ECONNREFUSED 的死 socket（Unix 专有）。
try {
  if (!WIN) {
    fs.rmSync(SOCK, { force: true })
    const child = spawn(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(SOCK)},()=>process.stdout.write('ready'))`], { stdio: ['ignore', 'pipe', 'ignore'] })
    await new Promise((resolve, reject) => { child.once('error', reject); child.stdout.once('data', resolve) })
    child.kill('SIGKILL')
    await new Promise(resolve => child.once('close', resolve))
    const r = await run(['status'])
    check('死 socket ECONNREFUSED 报错分流', () => {
      assert.notEqual(r.code, 0)
      assert.match(r.stderr, /宿主进程已不在，socket 是残留/)
      assert.match(r.stderr, /cb doctor/)
    })
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true })
}

console.log(results.join('\n'))
if (!process.exitCode) console.log(`\n${results.length} 项 cb 测试全部通过`)

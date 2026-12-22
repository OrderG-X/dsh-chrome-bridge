/**
 * Windows / Linux 那几处分支的自测（在 Mac 上也能跑；真注册表、真 Chrome 由 CI 里的 e2e-chrome.mjs 测）：
 *   ① paths()：Windows 用 run.bat、注册文件放宿主旁边；Linux 的注册目录
 *   ② run.bat：CRLF、先关回显再切 UTF-8、Electron 才设 ELECTRON_RUN_AS_NODE、不往 stdout 打字
 *   ③ 读注册表的导出文件（UTF-16，中文路径不乱码）
 *   ④ 假装成 Windows（没有 process.getuid）加载插件：不崩、工具照样注册、宿主没起来时给的是人话
 *   ⑤ 桌面版给宿主复制一份独立 node（不占 DSH 安装目录，issue #3）
 *   ⑥ 换下旧宿主：等它闲下来、结束前再确认一遍，一直忙就留着下次；不占管道的等够请求上限
 *   ⑦ 复用已有的 node 副本时刷新修改时间
 *
 * 跑法：node scratch/test-win.mjs      （不碰真实 HOME）
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { paths, winLauncher, parseRegExport, hostNode, restartStaleHosts, hostProbe } from '../plugin/setup.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let failures = 0
function check(name, cond, extra = '') {
  console.log(`${cond ? '✓' : '✗'} ${name}${cond ? '' : `  ${extra}`}`)
  if (!cond) failures++
}

// ① 路径
const w = paths('C:\\Users\\张三', 'win32')
check('Windows 启动脚本是 run.bat', w.launcher.endsWith('run.bat'), w.launcher)
check('Windows 注册文件放在宿主旁边', w.nmDir === w.bridge, w.nmDir)
check('Windows 的 Chrome 目录', /Google.Chrome.User Data$/.test(w.chromeDir), w.chromeDir)
const l = paths('/home/u', 'linux')
check('Linux 注册目录', l.nmDir === path.join('/home/u', '.config/google-chrome/NativeMessagingHosts'), l.nmDir)   // 测试跑在 Windows 上时分隔符是 \
check('Mac 还是 run.sh', paths('/Users/u', 'darwin').launcher.endsWith('run.sh'))

// ② run.bat
const bat = winLauncher('C:\\Program Files\\DSH\\DSH.exe', true)
const lines = bat.split('\r\n')
check('run.bat 用 CRLF', lines.length > 5 && !lines.some((x) => x.includes('\n')), JSON.stringify(bat))
check('run.bat 先关回显、再切 UTF-8', bat.startsWith('@echo off\r\nchcp 65001 >nul\r\n'))
check('Electron 下设 ELECTRON_RUN_AS_NODE', bat.includes('set ELECTRON_RUN_AS_NODE=1'))
check('纯 node 不设 ELECTRON_RUN_AS_NODE', !winLauncher('C:\\node\\node.exe', false).includes('ELECTRON_RUN_AS_NODE'))
check('run.bat 带上 DSH 自己的 node 路径', bat.includes('set "N=C:\\Program Files\\DSH\\DSH.exe"'))
check('run.bat 跑同目录的 host.js、透传参数', bat.includes('"%N%" "%~dp0host.js" %*'))
check('宿主一退马上 exit /b（cmd 不回头读可能已被改写的 run.bat）', lines.includes('"%N%" "%~dp0host.js" %* & exit /b'), JSON.stringify(bat))
const loud = lines.filter((x) => x && !/^(@echo off|chcp 65001 >nul|setlocal|set |if |"%N%")/.test(x))
check('run.bat 没有会往 stdout 打字的行（stdout 是 native messaging 管道）', loud.length === 0, loud.join(' | '))

// ②b 有独立 node 时先用它，没了再退回 DSH 自己的程序
{
  const b = winLauncher('D:\\DSH\\DeepSeek Harness.exe', true, 'node-v24.21.0.exe')
  const ls = b.split('\r\n')
  const iN = ls.indexOf('set "N=%~dp0node-v24.21.0.exe"')
  check('有独立 node：先用它（按脚本所在目录找，脚本里不写中文路径）', iN > 0, b)
  check('独立 node 没了退回 DSH 的程序', ls[iN + 1] === 'if not exist "%N%" set "N=D:\\DSH\\DeepSeek Harness.exe"', ls[iN + 1])
  check('DSH_BRIDGE_NODE 还能盖过去', ls.indexOf('if defined DSH_BRIDGE_NODE set "N=%DSH_BRIDGE_NODE%"') > iN + 1, b)
  const pct = winLauncher('C:\\Users\\a%b%\\DSH.exe', true, 'node-v1.exe')
  check('路径里的 % 写成 %%（不被当变量展开）', pct.includes('set "N=C:\\Users\\a%%b%%\\DSH.exe"') && pct.includes('"%N%" "%~dp0host.js" %*'), pct)
  check('没有独立 node 时 % 也转义', winLauncher('C:\\50%\\DSH.exe', true).includes('set "N=C:\\50%%\\DSH.exe"'))
}

// ③ 读注册表：reg export 导出的是 UTF-16 文件，中文路径不会变问号
const nm = 'C:\\Users\\张三 的电脑\\.dsh\\chrome-bridge\\com.dsh.bridge.json'
const exported = Buffer.from(`\uFEFFWindows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.dsh.bridge]\r\n@="${nm.replace(/\\/g, '\\\\')}"\r\n\r\n`, 'utf16le')
check('读注册表导出：中文、空格、反斜杠都对', parseRegExport(exported.toString('utf16le')) === nm, parseRegExport(exported.toString('utf16le')))
check('读注册表导出：没有默认值 → null', parseRegExport('Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\x]\r\n"a"="b"\r\n') === null)
check('读注册表具名值（cmd AutoRun）', parseRegExport('Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software\\Microsoft\\Command Processor]\r\n"AutoRun"="\\"C:\\\\Program Files\\\\clink\\\\clink.bat\\" inject"\r\n', 'AutoRun') === '"C:\\Program Files\\clink\\clink.bat" inject')
check('读注册表 REG_EXPAND_SZ（hex(2) AutoRun）', parseRegExport('Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software\\Microsoft\\Command Processor]\r\n"AutoRun"=hex(2):25,00,55,00,53,00,45,00,52,00,25,00,5c,00,61,00,2e,00,63,00,\\\r\n  6d,00,64,00,00,00\r\n', 'AutoRun') === '%USER%\\a.cmd')

// ④ 假装成 Windows 加载插件
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bridge-win-'))
try {
  const script = `
    Object.defineProperty(process, 'platform', { value: 'win32' })
    delete process.getuid
    const m = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'plugin/index.js')).href)})
    const tools = new Map()
    m.apply({ inject() {}, tools: { register: (t) => tools.set(t.name, t) }, on() {}, get() {} }, {})
    let msg = ''
    try { msg = JSON.stringify(await tools.get('browser_tabs').execute({ action: 'list' }, {})) } catch (e) { msg = (e instanceof TypeError ? 'TypeError: ' : '') + e.message }
    console.log(JSON.stringify({ tools: tools.size, msg }))
  `
  const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'), DSH_BRIDGE_DIR: path.join(fakeHome, 'run') }
  delete env.DSH_BRIDGE_SOCK
  let r = null
  let err = ''
  try {
    r = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8', timeout: 30000 }).trim().split('\n').pop())
  } catch (e) { err = (e.stderr || e.message || '').slice(0, 500) }
  check('假 Windows 下插件加载不崩', r !== null, err)
  check('假 Windows 下工具照样注册', r && r.tools > 10, JSON.stringify(r))
  check('宿主没起来时报人话，不是 TypeError', r && r.msg && !r.msg.startsWith('TypeError') && /宿主|Chrome|扩展/.test(r.msg), r && r.msg)
} finally {
  fs.rmSync(fakeHome, { recursive: true, force: true })
}

// ⑤ 复制独立 node 到宿主目录
{
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bridge-node-'))
  try {
    const dshHome = path.join(t, '.dsh')
    const hostDir = path.join(dshHome, 'chrome-bridge', 'host')
    const rt = path.join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime')
    const put = (root, ver, body) => {
      fs.mkdirSync(path.join(root, 'dependencies', 'node', 'bin'), { recursive: true })
      fs.writeFileSync(path.join(root, 'dependencies', 'node', 'bin', 'node.exe'), body)
      fs.writeFileSync(path.join(root, 'runtime.json'), JSON.stringify({ desktopVersion: '0.2.2', platform: 'win32', node: ver }))
    }
    const exe = path.join(t, 'DSH', 'DeepSeek Harness.exe')
    check('没有独立 node → null（照旧用 DSH 的程序）', hostNode(hostDir, { execPath: exe, dshHome }) === null)

    // 安装目录里的源头
    put(path.join(t, 'DSH', 'resources', 'runtime', 'primary-runtime'), '24.20.0', 'from-install-dir')
    const a = hostNode(hostDir, { execPath: exe, dshHome })
    check('只有安装目录里的源头：复制过来用', a === path.join(hostDir, 'node-v24.20.0.exe') && fs.readFileSync(a, 'utf8') === 'from-install-dir', a)

    // ~/.dsh 里的那份优先；换了版本写新文件、删旧的
    put(rt, '24.21.0', 'node-24.21.0-bytes')
    const b = hostNode(hostDir, { execPath: exe, dshHome })
    check('~/.dsh 里的优先、文件名带版本', b === path.join(hostDir, 'node-v24.21.0.exe') && fs.readFileSync(b, 'utf8') === 'node-24.21.0-bytes', b)
    check('旧版本的副本刚建不到一小时：先留着（另一个 DSH 可能正要用）', fs.existsSync(a), fs.readdirSync(hostDir).join(','))
    hostNode(hostDir, { execPath: exe, dshHome, now: Date.now() + 2 * 3600_000 })
    check('旧版本的副本过了一小时：删掉', !fs.existsSync(a), fs.readdirSync(hostDir).join(','))
    const i1 = fs.statSync(b).ino   // 重新复制是先写临时文件再换名，文件号会变
    const b2 = hostNode(hostDir, { execPath: exe, dshHome })
    check('已经有了：不重复复制', b2 === b && fs.statSync(b).ino === i1)

    // 复制坏了（大小对不上）就重抄
    fs.writeFileSync(b, 'x')
    hostNode(hostDir, { execPath: exe, dshHome })
    check('大小不对：重新复制', fs.readFileSync(b, 'utf8') === 'node-24.21.0-bytes')

    // runtime.json 读不出版本：用文件大小当名字
    fs.writeFileSync(path.join(rt, 'runtime.json'), '{')
    const c = hostNode(hostDir, { execPath: exe, dshHome })
    check('没有版本号：按大小起名', c === path.join(hostDir, `node-${'node-24.21.0-bytes'.length}.exe`), c)
    check('不留临时文件', !fs.readdirSync(hostDir).some((f) => f.endsWith('.tmp')), fs.readdirSync(hostDir).join(','))
    // 别的 DSH 复制到一半的临时文件：新的不动，旧的清掉
    const tmpNew = path.join(hostDir, 'node-v9.9.9.exe.123.tmp')
    fs.writeFileSync(tmpNew, 'half')
    hostNode(hostDir, { execPath: exe, dshHome })
    check('刚建的临时文件不删', fs.existsSync(tmpNew))
    hostNode(hostDir, { execPath: exe, dshHome, now: Date.now() + 2 * 3600_000 })
    check('过了一小时的临时文件删掉', !fs.existsSync(tmpNew))
  } finally {
    fs.rmSync(t, { recursive: true, force: true })
  }
}

// ⑥ 换下旧宿主（列进程、问宿主、结束进程都换成假的）
{
  const hold = setInterval(() => {}, 1000)   // 它的计时器不拖住进程（unref），测试时得自己吊着
  const run = async ({ answers, lists, waitMs = 3000, idleMs = 0 }) => {
    const logs = []
    const killed = []
    const asked = []
    let n = 0
    let doneCalled = false
    await restartStaleHosts('H', 'K', {
      log: (m) => logs.push(m),
      probe: async (h) => { const a = typeof answers === 'function' ? answers(h, asked.length, n) : answers[Math.min(asked.length, answers.length - 1)]; asked.push(a); return a },
      list: async () => { const l = lists[Math.min(n++, lists.length - 1)]; if (l instanceof Error) throw l; return l },
      kill: async (h) => { killed.push(h.cmd ? `${h.pid}+cmd${h.cmd}` : h.pid); return true },
      done: () => { doneCalled = true },
      pollMs: 10, waitMs, idleMs,
    })
    return { logs, killed, asked: asked.join(','), done: doneCalled }
  }
  const old = { pid: 8900, cmd: 0, created: 1000, exe: 'C:\\DSH\\DeepSeek Harness.exe' }
  let r = await run({ answers: ['idle'], lists: [[old], [{ ...old, cmd: 4242 }]] })
  check('有拉起它的 cmd：按复查时新列出来的那条，连 cmd 一起结束', r.killed.join() === '8900+cmd4242', JSON.stringify(r))
  r = await run({ answers: ['idle'], lists: [[old], [old]] })
  check('它占着管道、闲着：再确认一次就结束，记号清掉', r.killed.join() === '8900' && r.asked === 'idle,idle' && r.done, JSON.stringify(r))
  r = await run({ answers: ['busy', 'busy', 'idle', 'idle'], lists: [[old]] })
  check('忙着：等到闲了再结束', r.killed.join() === '8900' && r.asked === 'busy,busy,idle,idle', JSON.stringify(r))
  r = await run({ answers: ['idle', 'busy', 'busy', 'idle', 'idle'], lists: [[old]] })
  check('第一次闲、复查时又忙了：不结束，接着等', r.killed.join() === '8900' && r.asked === 'idle,busy,busy,idle,idle', JSON.stringify(r))
  {
    const t0 = Date.now()
    r = await run({ answers: (h, i) => (i === 3 ? 'busy' : 'idle'), lists: [[old]], idleMs: 300 })
    const took = Date.now() - t0
    check('闲着也要连续闲够一阵才结束，中间忙过就重新计', r.killed.join() === '8900' && r.asked.includes('busy') && took >= 300 + 1000, JSON.stringify(r).slice(0, 160) + ` ${took}ms`)
  }
  {
    // 闲够了 → 末次复查碰上忙 → 又闲：得重新闲够一阵，不能马上结束
    const t0 = Date.now()
    // 第二次列进程就是末次复查，紧接着的那一问答忙。别按时间猜是哪一问：和被测代码的计时起点差几毫秒，慢机器上会错拍
    let hit = false
    const answers = (h, i, listed) => {
      if (listed === 2 && !hit) { hit = true; return 'busy' }
      return 'idle'
    }
    r = await run({ answers, lists: [[old]], idleMs: 1500, waitMs: 9000 })
    const took = Date.now() - t0
    // 重新计：1.5 闲 + 1 复查 + 1.5 重新闲 + 1 复查 ≈ 5 秒；不重新计的话约 3.5 秒
    check('末次复查碰上忙：闲的计时重来', r.killed.join() === '8900' && r.asked.includes('busy') && took >= 4500, JSON.stringify(r).slice(0, 120) + ` ${took}ms`)
  }
  r = await run({ answers: ['idle'], lists: [[{ ...old, hosts: 2 }]] })
  check('几个浏览器都连着宿主：整个不换（结束一个，DSH 的操作可能跑到另一个浏览器）、记号留着', r.killed.length === 0 && !r.done && r.asked === '' && r.logs.some((m) => m.includes('重启')), JSON.stringify(r))
  r = await run({ answers: ['idle'], lists: [[{ ...old, hosts: 1 }], [{ ...old, hosts: 2 }]] })
  check('等的时候又多连上一个浏览器：复查时发现，不结束', r.killed.length === 0 && !r.done, JSON.stringify(r))
  r = await run({ answers: ['busy'], lists: [[old]], waitMs: 200 })
  check('一直忙：不结束、记号留着（下次加载再试）', r.killed.length === 0 && !r.done && r.logs.some((m) => m.includes('下次')), JSON.stringify(r))
  r = await run({ answers: ['foreign'], lists: [[old]] })
  check('不占管道（后台那个浏览器的）：问几次都不是它就不动、记号留着', r.killed.length === 0 && !r.done && r.asked === 'foreign,foreign,foreign', JSON.stringify(r))
  r = await run({ answers: ['foreign', 'idle'], lists: [[old]] })
  check('偶尔问不到一次：不放弃，接着等', r.killed.join() === '8900', JSON.stringify(r))
  r = await run({ answers: ['idle'], lists: [[old], new Error('WMI 坏了')] })
  check('复查列不出进程：不结束（宁可留着）、记号留着', r.killed.length === 0 && !r.done && r.logs.some((m) => m.includes('WMI')), JSON.stringify(r))
  r = await run({ answers: ['idle'], lists: [[old], [{ ...old, created: 2000 }]] })
  check('pid 还在但进程换了（创建时刻不同）：当它已经走了，不乱杀', r.killed.length === 0 && r.done, JSON.stringify(r))
  r = await run({ answers: ['idle'], lists: [[old], []] })
  check('要结束前它自己走了：不乱杀，算换完', r.killed.length === 0 && r.done, JSON.stringify(r))
  r = await run({ answers: ['idle'], lists: [[]] })
  check('没有旧宿主：什么都不做，记号清掉', r.killed.length === 0 && r.asked === '' && r.done, JSON.stringify(r))
  const logs = []
  let d = false
  await restartStaleHosts('H', 'K', { log: (m) => logs.push(m), list: async () => { throw new Error('no powershell') }, done: () => { d = true } })
  check('列不出进程：记一句、不抛、记号留着', logs.some((m) => m.includes('no powershell')) && !d, logs.join())
  clearInterval(hold)
}

// ⑥b 问宿主：是它、没在途的、最近 5 秒没收到扩展的消息才算闲
{
  const h = { pid: 7 }
  const now = Date.now()
  const p = (st) => hostProbe(async () => { if (st instanceof Error) throw st; return st })(h)
  check('问宿主：是它、没活、扩展好一阵没消息 → 闲', await p({ pid: 7, pending: 0, lastExtMsg: now - 60_000 }) === 'idle')
  check('问宿主：有在途的 → 忙', await p({ pid: 7, pending: 1, lastExtMsg: now - 60_000 }) === 'busy')
  check('问宿主：刚收到扩展的回话（可能还在往客户端写）→ 忙', await p({ pid: 7, pending: 0, lastExtMsg: now - 1000 }) === 'busy')
  check('问宿主：占着管道的是别人 → 不是它', await p({ pid: 8, pending: 0, lastExtMsg: 0 }) === 'foreign')
  check('问宿主：问不到 → 不是它', await p(new Error('down')) === 'foreign')
}

// ⑦ 记号：换了 node 写下，换完删掉；没换完下次加载接着换（Windows 才走这条，这里只看 hostNode 复用时刷时间）
{
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bridge-touch-'))
  try {
    const dshHome = path.join(t, '.dsh')
    const hostDir = path.join(dshHome, 'chrome-bridge', 'host')
    const rt = path.join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime')
    fs.mkdirSync(path.join(rt, 'dependencies', 'node', 'bin'), { recursive: true })
    fs.writeFileSync(path.join(rt, 'dependencies', 'node', 'bin', 'node.exe'), 'n')
    fs.writeFileSync(path.join(rt, 'runtime.json'), JSON.stringify({ node: '1.0.0' }))
    const exe = path.join(t, 'DSH', 'DeepSeek Harness.exe')
    const a = hostNode(hostDir, { execPath: exe, dshHome })
    const old = new Date(Date.now() - 5 * 3600_000)
    fs.utimesSync(a, old, old)
    hostNode(hostDir, { execPath: exe, dshHome })
    check('接着用已有的副本：刷新修改时间（另一个 DSH 不会当旧副本清掉）', Date.now() - fs.statSync(a).mtimeMs < 60_000)
  } finally {
    fs.rmSync(t, { recursive: true, force: true })
  }
}

// ⑧ Issue #11：父目录 ACL 导致已存在目录 mkdirSync 抛 EPERM 不再撞崩宿主；Windows 默认迁入 ~/.dsh/chrome-bridge/run 并兼容旧 %TEMP%\dsh-bridge
{
  const shortTmpBase = process.platform !== 'win32' && fs.existsSync('/tmp') ? '/tmp' : os.tmpdir()
  const t = fs.mkdtempSync(path.join(shortTmpBase, 'dsh-b11-'))
  const stopChild = async (ch) => {
    if (!ch) return
    if (ch.exitCode === null && ch.signalCode === null) {
      try { ch.kill('SIGTERM') } catch {}
      await new Promise((r) => {
        if (ch.exitCode !== null || ch.signalCode !== null) return r()
        ch.once('exit', r)
      })
    }
  }
  try {
    const runDir = path.join(t, 'dsh-bridge')
    fs.mkdirSync(path.join(runDir, 'hosts'), { recursive: true, mode: 0o700 })
    const hook = path.join(t, 'eperm-hook.mjs')
    fs.writeFileSync(hook, [
      "import fs from 'node:fs'",
      "import { syncBuiltinESMExports } from 'node:module'",
      'const orig = fs.mkdirSync',
      'fs.mkdirSync = function (p, opts) {',
      "  if (fs.existsSync(p)) { const e = new Error(`EPERM: operation not permitted, mkdir '${p}'`); e.code = 'EPERM'; throw e }",
      '  return orig.call(this, p, opts)',
      '}',
      'syncBuiltinESMExports()',
    ].join('\n'))
    let ok = false
    let detail = ''
    const isolatedHostDir = path.join(t, 'isolated-host')
    fs.mkdirSync(isolatedHostDir, { recursive: true })
    fs.copyFileSync(path.join(ROOT, 'plugin/vendor/host/host.js'), path.join(isolatedHostDir, 'host.js'))
    fs.copyFileSync(path.join(ROOT, 'plugin/vendor/host/package.json'), path.join(isolatedHostDir, 'package.json'))
    const cleanEnv = { ...process.env, DSH_BRIDGE_DIR: runDir }
    for (const k of ['DSH_BRIDGE_SOCK', 'DSH_BRIDGE_TOKEN', 'DSH_BRIDGE_LOG']) delete cleanEnv[k]
    try {
      execFileSync(process.execPath, ['--import', pathToFileURL(hook).href, path.join(isolatedHostDir, 'host.js')], {
        env: cleanEnv,
        input: '',
        encoding: 'utf8',
        timeout: 15000,
      })
      const logText = fs.readFileSync(path.join(runDir, 'dsh-bridge.log'), 'utf8')
      ok = logText.includes('宿主启动') && logText.includes('监听')
      detail = logText
    } catch (e) {
      detail = String(e.stderr || e.message)
    }
    check('Issue #11：已存在目录在 Windows 上 mkdirSync 抛 EPERM 时宿主照常启动不崩', ok, detail)

    // 模拟 Windows 无 DSH_BRIDGE_DIR：默认落 ~/.dsh/chrome-bridge/run，且能读到旧 %TEMP%\dsh-bridge 存活宿主
    const fakeWinHome = path.join(t, 'winhome')
    const fakeWinTmp = path.join(t, 'wintmp')
    fs.mkdirSync(path.join(fakeWinTmp, 'dsh-bridge', 'hosts'), { recursive: true })
    fs.writeFileSync(path.join(fakeWinTmp, 'dsh-bridge', 'hosts', `${process.pid}.json`), JSON.stringify({
      id: 'legacy-edge',
      pid: process.pid,
      socket: '\\\\.\\pipe\\dsh-bridge-legacy-test',
      token: 'abcdef0123456789',
      browser: 'Edge',
      startedAt: Date.now(),
      lastSeenAt: Date.now(),
      extConnected: true,
    }))
    const winCheck = `
      Object.defineProperty(process, 'platform', { value: 'win32' })
      delete process.getuid
      for (const k of ['DSH_BRIDGE_DIR', 'DSH_BRIDGE_SOCK', 'DSH_BRIDGE_TOKEN', 'DSH_BRIDGE_LOG']) delete process.env[k]
      const hosts = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'plugin/core/hosts.js')).href)})
      const ep = hosts.resolveHost()
      process.env.DSH_BRIDGE_SOCK = '\\\\\\\\.\\\\pipe\\\\dsh-bridge-legacy-test'
      const epBySock = hosts.resolveHost()
      console.log(JSON.stringify({ bridgeDir: hosts.bridgeDir(), foundId: ep.id, foundSock: ep.socket, foundDir: ep.dir, sockToken: epBySock.token, sockDir: epBySock.dir }))
    `
    const winEnv = { ...process.env, HOME: fakeWinHome, USERPROFILE: fakeWinHome, TEMP: fakeWinTmp, TMP: fakeWinTmp, TMPDIR: fakeWinTmp }
    for (const k of ['DSH_BRIDGE_DIR', 'DSH_BRIDGE_SOCK', 'DSH_BRIDGE_TOKEN', 'DSH_BRIDGE_LOG']) delete winEnv[k]
    const res = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', winCheck], {
      env: winEnv,
      encoding: 'utf8',
      timeout: 15000,
    }).trim().split('\n').pop())
    check('Issue #11：Windows 默认运行目录切到 ~/.dsh/chrome-bridge/run（避开 %TEMP%）', res.bridgeDir === path.join(fakeWinHome, '.dsh', 'chrome-bridge', 'run'), JSON.stringify(res))
    check('Issue #11：升级未重启浏览器前仍平滑识别旧 %TEMP%\\dsh-bridge 存活宿主', res.foundId === 'legacy-edge' && res.foundDir === path.join(fakeWinTmp, 'dsh-bridge'), JSON.stringify(res))
    check('Issue #11：显式 DSH_BRIDGE_SOCK 指向旧宿主管道时准确匹配旧 token 与旧目录', res.sockToken === 'abcdef0123456789' && res.sockDir === path.join(fakeWinTmp, 'dsh-bridge'), JSON.stringify(res))

    // Astra R2-1：默认目录已有存活主宿主时，独立 DSH_BRIDGE_DIR 仍必须独立成主并写出自己的 token
    fs.mkdirSync(path.join(fakeWinHome, '.dsh', 'chrome-bridge', 'run', 'hosts'), { recursive: true })
    fs.writeFileSync(path.join(fakeWinHome, '.dsh', 'chrome-bridge', 'run', 'hosts', `${process.pid}.json`), JSON.stringify({
      id: 'default-primary',
      pid: process.pid,
      socket: '\\\\.\\pipe\\dsh-bridge-default-primary',
      token: '1111111111111111',
      isPrimary: true,
      startedAt: Date.now(),
      lastSeenAt: Date.now(),
    }))
    const customIsolatedDir = path.join(t, 'custom-isolated')
    fs.mkdirSync(customIsolatedDir, { recursive: true, mode: 0o700 })
    const isoChild = spawn(process.execPath, [path.join(isolatedHostDir, 'host.js'), '--standalone'], {
      env: { ...winEnv, DSH_BRIDGE_DIR: customIsolatedDir, DSH_BRIDGE_HEAL_MS: '100' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let isoTokenOk = false
    try {
      for (let i = 0; i < 120; i++) {
        await new Promise((r) => setTimeout(r, 50))
        if (fs.existsSync(path.join(customIsolatedDir, 'dsh-bridge.token'))) { isoTokenOk = true; break }
      }
    } finally {
      await stopChild(isoChild)
    }
    check('Issue #11：默认目录已有主宿主时，独立 DSH_BRIDGE_DIR 仍生成自己的 token', isoTokenOk)

    // Astra R2-2 + R3-2：残留 .owner + 未过期 hosts/<reused-pid>.json 同时遇到 PID 复用但 socket 已死时，新宿主实测管道不活立即补位；双宿主并发共享 DSH_BRIDGE_TOKEN 不互抢且胜方退出后幸存者自动接管（兼容 Windows 命名管道）
    const sharedDir = path.join(t, 'shared-tok')
    const dirA = path.join(t, 'host-a')
    const dirB = path.join(t, 'host-b')
    for (const d of [sharedDir, path.join(dirA, 'hosts'), path.join(dirB, 'hosts')]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })
    const sharedTokenFile = path.join(sharedDir, 'custom.token')
    const deadSock = process.platform === 'win32' ? '\\\\.\\pipe\\dsh-bridge-dead-reused-pid' : path.join(sharedDir, 'dead-reused-pid.sock')
    let realSharedTok = sharedTokenFile
    try { realSharedTok = path.join(fs.realpathSync.native(path.dirname(sharedTokenFile)), path.basename(sharedTokenFile)) } catch {}
    const sharedScope = crypto.createHash('sha256').update(path.resolve(realSharedTok).toLowerCase()).digest('hex').slice(0, 10)
    fs.writeFileSync(sharedTokenFile, `deadbeef0000000000000000000000000000000000000000\n${process.platform === 'win32' ? deadSock + '\n' : ''}`, { mode: 0o600 })
    fs.writeFileSync(`${sharedTokenFile}.owner`, JSON.stringify({
      pid: process.pid,
      socket: deadSock,
      token: 'deadbeef0000000000000000000000000000000000000000',
    }), { mode: 0o600 })
    fs.writeFileSync(path.join(dirA, 'hosts', `${process.pid}.json`), JSON.stringify({
      id: 'stale-reused-pid',
      pid: process.pid,
      socket: deadSock,
      token: 'deadbeef0000000000000000000000000000000000000000',
      tokenScope: sharedScope,
      isPrimary: true,
      startedAt: Date.now(),
      lastSeenAt: Date.now(),
    }), { mode: 0o600 })

    const baseSharedEnv = { ...cleanEnv, DSH_BRIDGE_TOKEN: sharedTokenFile, DSH_BRIDGE_HEAL_MS: '80', DSH_BRIDGE_HEARTBEAT_MS: '120' }
    const hA = spawn(process.execPath, [path.join(isolatedHostDir, 'host.js'), '--standalone'], {
      env: { ...baseSharedEnv, DSH_BRIDGE_DIR: dirA },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const hB = spawn(process.execPath, [path.join(isolatedHostDir, 'host.js'), '--standalone'], {
      env: { ...baseSharedEnv, DSH_BRIDGE_DIR: dirB },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const queryStatus = (sockPath, tok) => new Promise((resolve) => {
      const s = net.connect(sockPath)
      let buf = ''
      const done = (v) => { try { s.destroy() } catch {}; resolve(v) }
      s.setTimeout(1000, () => done(null))
      s.on('connect', () => s.write(JSON.stringify({ token: tok, id: '1', op: 'status' }) + '\n'))
      s.on('data', (d) => { buf += d; if (buf.includes('\n')) { try { done(JSON.parse(buf.split('\n')[0])) } catch { done(null) } } })
      s.on('error', () => done(null))
    })
    try {
      // 两个宿主同时起来、抢同一个 token：慢机器上分出胜负要一会儿。等到连续 8 次读到的都一样再往下查；一直互抢就等不到
      const dead = 'deadbeef0000000000000000000000000000000000000000'
      const readTok = () => { try { return fs.readFileSync(sharedTokenFile, 'utf8').split('\n').map((x) => x.trim()) } catch { return [''] } }
      let samples = []
      for (let i = 0; i < 90 && samples.length < 8; i++) {
        const cur = readTok()[0]
        if (cur.length !== 48 || cur === dead) samples = []
        else if (samples.length && samples.at(-1) !== cur) samples = [cur]
        else samples.push(cur)
        await new Promise((r) => setTimeout(r, 110))
      }
      const t1 = readTok()[0]
      check('Issue #11：PID 复用同时残留 .owner 与未过期注册记录但管道已死时被自动替换', t1 !== 'deadbeef0000000000000000000000000000000000000000' && t1.length === 48, t1)
      check('Issue #11：双宿主跨目录共享显式 DSH_BRIDGE_TOKEN 稳定收敛不互抢', samples.length === 8 && samples[0] === t1, [...samples, t1].join(' -> '))

      // 谁认这个 token 谁就是胜方。不看 .owner：两边同时写时，让位的一方可能刚好把它删了，胜方照样有效
      const whoOwns = async (dir) => (await queryStatus(process.platform === 'win32' ? readTok()[1] : path.join(dir, 'dsh-bridge.sock'), t1))?.result?.pid
      const aWins = await whoOwns(dirA) === hA.pid
      check('Issue #11：共享 token 的胜方认得这个 token', aWins || await whoOwns(dirB) === hB.pid)
      const [winner, survivor, survivorDir] = aWins ? [hA, hB, dirB] : [hB, hA, dirA]
      await stopChild(winner)

      let tookOver = false
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 80))
        const lines = fs.readFileSync(sharedTokenFile, 'utf8').split('\n').map((s) => s.trim())
        const curTok = lines[0]
        const targetSock = process.platform === 'win32' ? lines[1] : path.join(survivorDir, 'dsh-bridge.sock')
        const resp = targetSock ? await queryStatus(targetSock, curTok) : null
        if (resp && resp.ok && resp.result?.pid === survivor.pid) { tookOver = true; break }
      }
      check('Issue #11：共享 token 胜方退出后，幸存宿主自动补位接管且无 token 不匹配', tookOver)

      // Astra R4-1：新宿主成功接管后，即便目录内残留聚焦时间更新、PID 被复用的死注册记录（含残留死 socket / 管道），插件默认 call() 与 cb 默认命令均自动回退命中存活宿主
      const staleFocusedSock = process.platform === 'win32'
        ? '\\\\.\\pipe\\dsh-bridge-stale-focused-dead'
        : path.join(survivorDir, 'h-stale-focused.sock')
      if (process.platform !== 'win32') {
        const killer = spawn(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(staleFocusedSock)},()=>process.stdout.write('ok'))`], { stdio: ['ignore', 'pipe', 'ignore'] })
        await new Promise((r, rej) => { killer.once('error', rej); killer.stdout.once('data', r) })
        killer.kill('SIGKILL')
        await new Promise((r) => killer.once('close', r))
      }
      fs.writeFileSync(path.join(survivorDir, 'hosts', `${process.pid}.json`), JSON.stringify({
        id: 'stale-focused-dead',
        pid: process.pid,
        socket: staleFocusedSock,
        token: 'deadbeef0000000000000000000000000000000000000000',
        browser: 'Edge',
        focusedAt: Date.now() + 60_000,
        startedAt: Date.now(),
        lastSeenAt: Date.now(),
        extConnected: true,
      }), { mode: 0o600 })
      const routeEnv = { ...cleanEnv, DSH_BRIDGE_DIR: survivorDir }
      delete routeEnv.DSH_BRIDGE_SOCK
      delete routeEnv.DSH_BRIDGE_TOKEN
      const pluginDefaultStatus = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
        const tr = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'plugin/core/transport.js')).href)})
        const st = await tr.call('status', {}, 4000, true)
        console.log(JSON.stringify(st))
      `], { env: routeEnv, encoding: 'utf8', timeout: 15000 }).trim().split('\n').pop())
      const cbDefaultStatus = JSON.parse(execFileSync(process.execPath, [path.join(ROOT, 'plugin/vendor/cb'), 'status', '--json'], {
        env: routeEnv,
        encoding: 'utf8',
        timeout: 15000,
      }))
      check('Issue #11：残留更新 focusedAt 的死注册记录时，插件默认 call 与 cb 默认命令均自动回退连上存活宿主',
        pluginDefaultStatus.pid === survivor.pid && cbDefaultStatus.pid === survivor.pid,
        JSON.stringify({ expected: survivor.pid, plugin: pluginDefaultStatus.pid, cb: cbDefaultStatus.pid }))
    } finally {
      for (const ch of [hA, hB]) await stopChild(ch)
    }

    // Astra R3-1：旧宿主（无 tokenScope）在目录 A 跑默认 dsh-bridge.token 时，目录 B 使用 A/extra.token 不会被误降级
    const oldDirA = path.join(t, 'old-a')
    const newDirB = path.join(t, 'new-b')
    fs.mkdirSync(path.join(oldDirA, 'hosts'), { recursive: true, mode: 0o700 })
    fs.mkdirSync(newDirB, { recursive: true, mode: 0o700 })
    const dummySrvSock = process.platform === 'win32'
      ? `\\\\.\\pipe\\dsh-bridge-old-a-${process.pid}-${Date.now()}`
      : path.join(oldDirA, 'dsh-bridge.sock')
    const dummySrv = net.createServer((c) => c.destroy())
    await new Promise((r) => dummySrv.listen(dummySrvSock, r))
    fs.writeFileSync(path.join(oldDirA, 'dsh-bridge.token'), `111111111111111111111111111111111111111111111111\n${process.platform === 'win32' ? dummySrvSock + '\n' : ''}`, { mode: 0o600 })
    fs.writeFileSync(path.join(oldDirA, 'hosts', `${process.pid}.json`), JSON.stringify({
      id: 'legacy-in-a',
      pid: process.pid,
      socket: dummySrvSock,
      token: '111111111111111111111111111111111111111111111111',
      isPrimary: true,
      startedAt: Date.now(),
      lastSeenAt: Date.now(),
    }), { mode: 0o600 })
    const extraTokenInA = path.join(oldDirA, 'extra.token')
    const extraChild = spawn(process.execPath, [path.join(isolatedHostDir, 'host.js'), '--standalone'], {
      env: { ...cleanEnv, DSH_BRIDGE_DIR: newDirB, DSH_BRIDGE_TOKEN: extraTokenInA, DSH_BRIDGE_HEAL_MS: '80' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let extraTokenGenerated = false
    try {
      for (let i = 0; i < 120; i++) {
        await new Promise((r) => setTimeout(r, 50))
        if (fs.existsSync(extraTokenInA)) { extraTokenGenerated = true; break }
      }
    } finally {
      await stopChild(extraChild)
      await new Promise((r) => dummySrv.close(r))
    }
    check('Issue #11：旧宿主在 A 目录时，B 目录使用 A/extra.token 仍能独立生成 token', extraTokenGenerated)

    // Astra R2-3 + R3-3：无 hosts 注册项时，Windows 显式 DSH_BRIDGE_TOKEN 的 dir 跟 token 目录走，Unix 仅设 DSH_BRIDGE_TOKEN 仍保留原默认 socket 路径
    const legacyOnlyHome = path.join(t, 'leghome')
    const legacyOnlyTmp = path.join(t, 'legtmp')
    fs.mkdirSync(path.join(legacyOnlyHome, '.dsh', 'chrome-bridge', 'run'), { recursive: true })
    fs.mkdirSync(path.join(legacyOnlyTmp, 'dsh-bridge'), { recursive: true })
    fs.writeFileSync(path.join(legacyOnlyHome, '.dsh', 'chrome-bridge', 'run', 'dsh-bridge.token'), 'stale_tok\n\\\\.\\pipe\\stale-dead\n')
    fs.writeFileSync(path.join(legacyOnlyTmp, 'dsh-bridge', 'dsh-bridge.token'), 'alive_tok\n\\\\.\\pipe\\alive-old\n')
    const legScript = `
      Object.defineProperty(process, 'platform', { value: 'win32' })
      delete process.getuid
      for (const k of ['DSH_BRIDGE_DIR', 'DSH_BRIDGE_SOCK', 'DSH_BRIDGE_TOKEN', 'DSH_BRIDGE_LOG']) delete process.env[k]
      const hosts = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'plugin/core/hosts.js')).href)})
      const ep1 = hosts.resolveHost()
      process.env.DSH_BRIDGE_TOKEN = ${JSON.stringify(path.join(legacyOnlyTmp, 'dsh-bridge', 'dsh-bridge.token'))}
      const ep2 = hosts.resolveHost()
      console.log(JSON.stringify({ fbSock: ep1.fallback?.socket, fbToken: ep1.fallback?.token, expDir: ep2.dir, expSock: ep2.socket }))
    `
    const legEnv = { ...winEnv, HOME: legacyOnlyHome, USERPROFILE: legacyOnlyHome, TEMP: legacyOnlyTmp, TMP: legacyOnlyTmp, TMPDIR: legacyOnlyTmp }
    const legRes = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', legScript], { env: legEnv, encoding: 'utf8', timeout: 15000 }).trim().split('\n').pop())
    check('Issue #11：新目录残留死 token 时 fallback 携带旧目录存活入口，且显式 DSH_BRIDGE_TOKEN 的 dir 跟实际 token 目录走',
      legRes.fbSock === '\\\\.\\pipe\\alive-old' && legRes.fbToken === 'alive_tok' && legRes.expDir === path.join(legacyOnlyTmp, 'dsh-bridge'),
      JSON.stringify(legRes))

    // Astra R3-3b：Windows 新目录 token 缺第二行管道名时，hosts.js 与 cb 均自动过滤，直接命中旧目录完整 token
    fs.writeFileSync(path.join(legacyOnlyHome, '.dsh', 'chrome-bridge', 'run', 'dsh-bridge.token'), 'corrupt_one_line_only\n')
    const oneLineRes = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
      Object.defineProperty(process, 'platform', { value: 'win32' })
      delete process.getuid
      for (const k of ['DSH_BRIDGE_DIR', 'DSH_BRIDGE_SOCK', 'DSH_BRIDGE_TOKEN', 'DSH_BRIDGE_LOG']) delete process.env[k]
      const hosts = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'plugin/core/hosts.js')).href)})
      const ep = hosts.resolveHost()
      console.log(JSON.stringify({ sock: ep.socket, token: ep.token, dir: ep.dir }))
    `], { env: legEnv, encoding: 'utf8', timeout: 15000 }).trim().split('\n').pop())
    const winPreload = path.join(t, 'win-preload.cjs')
    fs.writeFileSync(winPreload, "Object.defineProperty(process, 'platform', { value: 'win32' }); delete process.getuid;\n")
    let cbDocOut = {}
    try {
      cbDocOut = JSON.parse(execFileSync(process.execPath, ['-r', winPreload, path.join(ROOT, 'plugin/vendor/cb'), 'doctor', '--json'], { env: legEnv, encoding: 'utf8', timeout: 15000 }))
    } catch (e) {
      try { cbDocOut = JSON.parse(String(e.stdout || '')) } catch {}
    }
    const cbTokCheck = Array.isArray(cbDocOut.checks) ? cbDocOut.checks.find((c) => c.id === 'token') : null
    check('Issue #11：Windows 新目录 token 缺第二行管道名时，插件与 cb 均跳过损坏文件命中旧目录',
      oneLineRes.sock === '\\\\.\\pipe\\alive-old'
        && oneLineRes.token === 'alive_tok'
        && Boolean(cbTokCheck && String(cbTokCheck.message || '').includes(path.join(legacyOnlyTmp, 'dsh-bridge', 'dsh-bridge.token'))),
      JSON.stringify({ oneLineRes, cbTokCheck }))

    // Astra R4-2：Windows 新目录 token 首行为空时，插件同样跳过损坏文件命中旧目录
    fs.writeFileSync(path.join(legacyOnlyHome, '.dsh', 'chrome-bridge', 'run', 'dsh-bridge.token'), '\n\\\\.\\pipe\\empty-first-line\n')
    const emptyFirstRes = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
      Object.defineProperty(process, 'platform', { value: 'win32' })
      delete process.getuid
      for (const k of ['DSH_BRIDGE_DIR', 'DSH_BRIDGE_SOCK', 'DSH_BRIDGE_TOKEN', 'DSH_BRIDGE_LOG']) delete process.env[k]
      const hosts = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'plugin/core/hosts.js')).href)})
      const ep = hosts.resolveHost()
      console.log(JSON.stringify({ sock: ep.socket, token: ep.token, dir: ep.dir }))
    `], { env: legEnv, encoding: 'utf8', timeout: 15000 }).trim().split('\n').pop())
    check('Issue #11：Windows 新目录 token 首行为空时，插件跳过损坏文件命中旧目录',
      emptyFirstRes.sock === '\\\\.\\pipe\\alive-old' && emptyFirstRes.token === 'alive_tok',
      JSON.stringify(emptyFirstRes))

    // Astra R5-2：固定 DSH_BRIDGE_SOCK 且两目录均指向同一管道、新目录 token 首行为空时，仍跳过空首行命中旧目录有效 token
    fs.writeFileSync(path.join(legacyOnlyHome, '.dsh', 'chrome-bridge', 'run', 'dsh-bridge.token'), '\n\\\\.\\pipe\\same-fixed-pipe\n')
    fs.writeFileSync(path.join(legacyOnlyTmp, 'dsh-bridge', 'dsh-bridge.token'), 'valid_fixed_tok\n\\\\.\\pipe\\same-fixed-pipe\n')
    const fixedSamePipeRes = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
      Object.defineProperty(process, 'platform', { value: 'win32' })
      delete process.getuid
      for (const k of ['DSH_BRIDGE_DIR', 'DSH_BRIDGE_TOKEN', 'DSH_BRIDGE_LOG']) delete process.env[k]
      process.env.DSH_BRIDGE_SOCK = '\\\\\\\\.\\\\pipe\\\\same-fixed-pipe'
      const hosts = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'plugin/core/hosts.js')).href)})
      const ep = hosts.resolveHost()
      console.log(JSON.stringify({ sock: ep.socket, token: ep.token, dir: ep.dir }))
    `], { env: legEnv, encoding: 'utf8', timeout: 15000 }).trim().split('\n').pop())
    check('Issue #11：固定管道且两目录指向同一管道时，跳过首行为空的新目录 token 命中旧目录有效 token',
      fixedSamePipeRes.sock === '\\\\.\\pipe\\same-fixed-pipe'
        && fixedSamePipeRes.token === 'valid_fixed_tok'
        && fixedSamePipeRes.dir === path.join(legacyOnlyTmp, 'dsh-bridge'),
      JSON.stringify(fixedSamePipeRes))

    if (process.platform !== 'win32') {
      const unixTokOnlyScript = `
        for (const k of ['DSH_BRIDGE_DIR', 'DSH_BRIDGE_SOCK', 'DSH_BRIDGE_LOG']) delete process.env[k]
        process.env.DSH_BRIDGE_TOKEN = ${JSON.stringify(path.join(legacyOnlyTmp, 'dsh-bridge', 'dsh-bridge.token'))}
        const hosts = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'plugin/core/hosts.js')).href)})
        const ep = hosts.legacyEndpoint()
        console.log(JSON.stringify({ dir: ep.dir, socket: ep.socket, token: ep.token }))
      `
      const uRes = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', unixTokOnlyScript], { env: cleanEnv, encoding: 'utf8', timeout: 15000 }).trim().split('\n').pop())
      const expectedUnixDir = `/tmp/dsh-bridge-${process.getuid()}`
      check('Issue #11：Unix 仅指定 DSH_BRIDGE_TOKEN 且无注册记录时保留默认 socket 路径',
        uRes.dir === expectedUnixDir && uRes.socket === path.join(expectedUnixDir, 'dsh-bridge.sock') && uRes.token === 'valid_fixed_tok',
        JSON.stringify(uRes))
    }
  } finally {
    fs.rmSync(t, { recursive: true, force: true })
  }
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)

/**
 * setup.js 的自测：用一个假 HOME 完整跑一遍「插件首次加载自动安装」，确认
 *   ① 扩展 / 宿主 / 注册文件都落在约定的位置
 *   ② 注册文件里的 path 与 allowed_origins 正确（扩展 ID 固定）
 *   ③ 幂等：第二次调用不会重写（changed=false）
 *   ④ 报错文案确实给出「还差 chrome://extensions 那一次点选」
 *   ⑤ 商店版：注册文件放行商店 ID；装了商店版就不再让人「加载已解压」
 *   ⑥ 插件启动时只重载本地解压版扩展，商店版版本号对不上也不碰它（假 socket，不碰真 Chrome）
 *   ⑦ macOS / Linux 的 run.sh 是装的时候现写的：写进 DSH 自己的 node（nvm 这类 Chrome 找不到的也能用）；
 *      DSH 换了 node 会重写；Chrome 拉不起宿主时把原因写下来，报错文案读得到
 *
 * 跑法：node scratch/test-setup.mjs      （不碰真实 HOME，也不碰真实 Chrome 目录）
 */

import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { ensureInstalled, extensionId, installHint, installState, listHostEntries, paths, STORE_EXT_IDS, STORE_URL, unixLauncher, uninstall, vendorDir, assistInstall, closedBrowser, REG_KEYS } from '../plugin/setup.js'

const FIXED_EXT_ID = 'mhlkjkblmdleplggfengldbdmkabloce'
let failures = 0
function check(name, cond, extra = '') {
  console.log(`${cond ? '✓' : '✗'} ${name}${cond ? '' : `  ${extra}`}`)
  if (!cond) failures++
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bridge-setup-'))
try {
  const p = paths(home)
  const first = ensureInstalled({ home })
  check('安装成功', first.ok === true, first.reason || '')
  check('首次落盘 changed=true', first.changed === true)
  check('扩展 ID 与线上一致', first.extId === FIXED_EXT_ID, String(first.extId))

  check('扩展已复制', fs.existsSync(path.join(p.extDir, 'manifest.json')))
  check('宿主已复制', fs.existsSync(path.join(p.hostDir, 'host.js')))
  check('宿主 package.json 声明 ESM（防上级目录 commonjs 报错）', JSON.parse(fs.readFileSync(path.join(p.hostDir, 'package.json'), 'utf8')).type === 'module')
  fs.writeFileSync(path.join(home, 'package.json'), '{"type":"commonjs"}\n')
  const cjsEnv = { ...process.env, DSH_BRIDGE_DIR: path.join(home, 'run-cjs-check') }
  for (const k of ['DSH_BRIDGE_SOCK', 'DSH_BRIDGE_TOKEN', 'DSH_BRIDGE_LOG']) delete cjsEnv[k]
  const cjsRun = (() => {
    try {
      execFileSync(process.execPath, [path.join(p.hostDir, 'host.js')], {
        env: cjsEnv,
        input: '',
        timeout: 10000,
      })
      return true
    } catch (e) { return String(e.stderr || e.message) } finally {
      fs.rmSync(path.join(home, 'package.json'), { force: true })
      fs.rmSync(path.join(home, 'run-cjs-check'), { recursive: true, force: true })
    }
  })()
  check('上级目录有 commonjs package.json 时 host.js 仍正常按 ESM 启动', cjsRun === true, String(cjsRun))
  // Windows 上 Chrome 拉起的是装的时候现写的 run.bat，没有可执行位这回事
  if (process.platform !== 'win32') check('run.sh 可执行', (fs.statSync(p.launcher).mode & 0o111) !== 0)
  check('扩展 ID 推导一致', extensionId(path.join(p.extDir, 'manifest.json')) === FIXED_EXT_ID)

  const reg = JSON.parse(fs.readFileSync(p.nmFile, 'utf8'))
  check('注册 path 指向宿主', reg.path === p.launcher, reg.path)
  check('allowed_origins 绑定扩展', reg.allowed_origins?.[0] === `chrome-extension://${FIXED_EXT_ID}/`, JSON.stringify(reg.allowed_origins))
  check('注册 name 正确', reg.name === 'com.dsh.bridge')

  const state = installState(home)
  check('installState 全绿', state.extensionCopied && state.hostCopied && state.registered)

  const second = ensureInstalled({ home })
  check('幂等：第二次 changed=false', second.ok === true && second.changed === false)

  const offHint = installHint(home, { running: new Set(['别的程序']) })
  check('没装商店版、浏览器没开：先说没打开，安装步骤照样给', offHint.startsWith('Chrome 没有打开') && offHint.includes(p.extDir) && offHint.includes(STORE_URL), offHint)
  const hint = installHint(home)
  check('报错文案含 chrome://extensions', hint.includes('chrome://extensions'))
  check('报错文案含扩展目录', hint.includes(p.extDir))
  check('报错文案提到应用商店', hint.includes('应用商店'))
  check('报错文案给出商店链接，而且排在解压装法前面', hint.includes(STORE_URL) && hint.indexOf(STORE_URL) < hint.indexOf('加载已解压的扩展程序'), hint)

  // ⑤ 商店版
  const STORE_ID = STORE_EXT_IDS[0]
  check('allowed_origins 放行商店 ID', reg.allowed_origins.includes(`chrome-extension://${STORE_ID}/`), JSON.stringify(reg.allowed_origins))
  check('没装商店版时 store=null', state.store === null)
  fs.mkdirSync(path.join(p.chromeDir, 'Profile 2/Extensions', STORE_ID, '1.10.0_0'), { recursive: true })
  check('短时间内复用商店检测结果', installState(home).store === null)
  const now = Date.now
  let storeState
  try {
    Date.now = () => now() + 30_001
    storeState = installState(home)
  } finally { Date.now = now }

  check('认出商店版', storeState.store?.id === STORE_ID && storeState.store.version === '1.10.0', JSON.stringify(storeState.store))
  const chromeOn = new Set(process.platform === 'win32' ? ['chrome.exe'] : ['Google Chrome', 'chrome'])
  const storeHint = installHint(home, { running: chromeOn })
  check('商店版报错不再让人加载已解压', !storeHint.includes('加载已解压的扩展程序') && !storeHint.includes(p.extDir), storeHint)
  check('商店版报错给出启用/重启引导', storeHint.includes('启用') && storeHint.includes('商店'), storeHint)
  const closedHint = installHint(home, { running: new Set(['别的程序']) })
  check('商店版、Chrome 没开：只说要打开 Chrome，不列排查步骤', closedHint.startsWith('Chrome 没有打开') && !closedHint.includes('\n'), closedHint)
} finally {
  fs.rmSync(home, { recursive: true, force: true })
}

// ⑦ run.sh（Windows 的 run.bat 在 test-win.mjs 里测）
if (process.platform !== 'win32') {
  const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bridge-launcher-'))
  try {
    const p = paths(home2)
    ensureInstalled({ home: home2 })
    const sh = fs.readFileSync(p.launcher, 'utf8')
    check('run.sh 写进了 DSH 自己的 node', sh.includes(`DSH_NODE='${process.execPath}'`), sh.split('\n').find((l) => l.startsWith('DSH_NODE')))
    check('run.sh 是合法的 sh', (() => { try { execFileSync('/bin/sh', ['-n', p.launcher]); return true } catch { return false } })())
    const quoted = unixLauncher("/Users/o'neil/my node/bin/node", false)
    check('路径里有单引号、空格也照样引对', (() => {
      const f = path.join(home2, 'q.sh')
      fs.writeFileSync(f, `${quoted.split('\n').filter((l) => l.startsWith('DSH_NODE=')).join('\n')}\nprintf %s "$DSH_NODE"\n`)
      return execFileSync('/bin/sh', [f], { encoding: 'utf8' }) === "/Users/o'neil/my node/bin/node"
    })())
    check('Electron 才设 ELECTRON_RUN_AS_NODE', unixLauncher('/x', true).includes('ELECTRON_RUN_AS_NODE=1') && !unixLauncher('/x', false).includes('ELECTRON_RUN_AS_NODE'))
    // DSH 换了 node（升级 / 换了 nvm 版本）：下次加载要重写
    fs.writeFileSync(p.launcher, unixLauncher('/old/node', false))
    const again = ensureInstalled({ home: home2 })
    check('node 换了就重写 run.sh', again.changed === true && fs.readFileSync(p.launcher, 'utf8') === sh)
    check('重写后还是可执行', (fs.statSync(p.launcher).mode & 0o111) !== 0)
    // Chrome 拉不起宿主：真跑一次，装时的 node 和别处都找不到（PATH 清空、HOME 换成空目录、固定路径换掉）
    const broken = unixLauncher('/no/such/node', false)
      .replace(/\/usr\/local\/bin\/node|\/opt\/homebrew\/bin\/node|\/usr\/bin\/node/g, '/nonexistent')
      .replace('N="$(command -v node 2>/dev/null)"', 'N=""')
    fs.writeFileSync(p.launcher, broken, { mode: 0o755 })
    let code = 0
    try { execFileSync(p.launcher, [], { env: { HOME: home2, PATH: '/usr/bin:/bin' }, stdio: 'ignore' }) } catch (e) { code = e.status }
    const errFile = path.join(p.hostDir, 'launch-error.txt')
    check('找不到 node：退出码 1、原因写进 launch-error.txt', code === 1 && fs.readFileSync(errFile, 'utf8').includes('找不到可用的 node'), code)
    const installFakeNode = (name) => {
      const file = path.join(home2, name)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, '#!/bin/sh\nprintf "%s" "$0"\n', { mode: 0o755 })
      return file
    }
    const launch = () => execFileSync(p.launcher, [], { env: { HOME: home2, PATH: '/usr/bin:/bin' }, encoding: 'utf8' })
    const older = installFakeNode('.nvm/versions/node/v8.17.0/bin/node')
    const newer = installFakeNode('.nvm/versions/node/v22.2.0/bin/node')
    check('nvm 按版本号选择 v22', launch() === newer)
    const alias = path.join(home2, '.nvm/alias')
    fs.mkdirSync(path.join(alias, 'lts'), { recursive: true })
    fs.writeFileSync(path.join(alias, 'default'), '8')
    check('nvm 优先使用 default 版本前缀', launch() === older)
    fs.writeFileSync(path.join(alias, 'default'), 'lts/*')
    fs.writeFileSync(path.join(alias, 'lts/*'), 'lts/test')
    fs.writeFileSync(path.join(alias, 'lts/test'), 'v8.17')
    check('nvm 解析 lts/* 别名', launch() === older)
    fs.rmSync(path.join(home2, '.nvm'), { recursive: true })
    for (const base of ['.local/share/fnm', 'Library/Application Support/fnm']) {
      const version = installFakeNode(base + '/node-versions/v22.2.0/installation/bin/node')
      check('fnm 在 versions 找到 node', launch() === version)
      const selected = installFakeNode(base + '/aliases/default/bin/node')
      check('fnm 优先使用 default', launch() === selected)
      fs.rmSync(path.join(home2, base), { recursive: true })
    }
    // 成功启动会清理错误，再次触发找不到 node。
    try { launch() } catch {}
    const hint = installHint(home2)
    check('报错文案读出拉不起来的原因', hint.includes('找不到可用的 node') && hint.includes('重启 DSH'), hint)
    // 能拉起来时把旧的原因删掉（不真起宿主：host.js 换成立刻退出的空脚本）
    fs.writeFileSync(p.launcher, unixLauncher(process.execPath, false), { mode: 0o755 })
    const hostJs = path.join(p.hostDir, 'host.js')
    const realHost = fs.readFileSync(hostJs)
    fs.writeFileSync(hostJs, '')
    try { execFileSync(p.launcher, [], { env: { HOME: home2, PATH: '/usr/bin:/bin' }, stdio: 'ignore' }) } finally { fs.writeFileSync(hostJs, realHost) }
    check('拉起来了就删掉旧的失败原因', !fs.existsSync(errFile))
    fs.writeFileSync(errFile, '旧的失败原因')
    fs.writeFileSync(p.launcher, unixLauncher('/old/node', false))
    ensureInstalled({ home: home2 })
    check('DSH 重写启动脚本时也删掉旧的失败原因', !fs.existsSync(errFile))
  } finally {
    fs.rmSync(home2, { recursive: true, force: true })
  }
}

// 在临时 HOME 下分别生成两种 Unix 注册布局和 Windows 启动脚本。
{
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  const originalExec = childProcess.execFileSync
  const prevLocal = process.env.LOCALAPPDATA
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-安装-'))
  try {
    for (const [osName, names] of Object.entries({
      darwin: ['Google/Chrome Beta', 'Google/Chrome Canary', 'Google/Chrome Dev', 'Microsoft Edge',
        'BraveSoftware/Brave-Browser', 'Arc/User Data', 'Chromium', 'Vivaldi'],
      linux: ['google-chrome-beta', 'google-chrome-canary', 'google-chrome-unstable', 'microsoft-edge',
        'BraveSoftware/Brave-Browser', 'arc', 'chromium', 'vivaldi'],
    })) {
      Object.defineProperty(process, 'platform', { value: osName })
      const home = path.join(fake, osName)
      const p = paths(home)
      const root = path.join(home, osName === 'darwin' ? 'Library/Application Support' : '.config')
      assert.ok(ensureInstalled({ home }).ok)
      for (const name of names) {
        assert.ok(!fs.existsSync(path.join(root, name)))
        fs.mkdirSync(path.join(root, name), { recursive: true })
      }
      assert.ok(!fs.existsSync(p.skillFile))
      fs.mkdirSync(path.dirname(p.skillFile), { recursive: true })
      fs.writeFileSync(p.skillFile, '旧版本技能')
      assert.ok(ensureInstalled({ home }).changed)
      assert.equal(fs.readFileSync(p.skillFile, 'utf8'), fs.readFileSync(path.join(vendorDir(), 'skill/SKILL.md'), 'utf8'))
      for (const name of names) assert.equal(fs.readFileSync(path.join(root, name, 'NativeMessagingHosts/com.dsh.bridge.json'), 'utf8'), fs.readFileSync(p.nmFile, 'utf8'))
      fs.mkdirSync(path.join(root, names[3], 'Default/Extensions', STORE_EXT_IDS[0], '2.0_0'), { recursive: true })
      assert.equal(installState(home).store.version, '2.0')
      uninstall(home)
      assert.ok(!installState(home).registered && !fs.existsSync(p.extDir))
      for (const name of names) assert.ok(!fs.existsSync(path.join(root, name, 'NativeMessagingHosts/com.dsh.bridge.json')))
      check(osName + ' 多浏览器安装、检测、技能同步与卸载', true)
    }

    Object.defineProperty(process, 'platform', { value: 'win32' })
    const home = path.join(fake, 'windows')
    process.env.LOCALAPPDATA = path.join(home, 'AppData/Local')
    const registry = new Map()
    let exports = 0
    let clipboard
    childProcess.execFileSync = (cmd, args, opts) => {
      if (cmd === 'clip') { clipboard = opts.input; return }
      if (cmd === 'tasklist') return ''
      assert.equal(cmd, 'reg')
      const [op, key] = args
      if (op === 'add') registry.set(key, args[args.indexOf('/d') + 1])
      if (op === 'delete') registry.delete(key)
      if (op === 'export') {
        exports++
        if (!registry.has(key)) throw Error('missing key')
        fs.writeFileSync(args[2], '@=' + JSON.stringify(registry.get(key)), 'utf16le')
      }
    }
    syncBuiltinESMExports()
    const p = paths(home)
    assert.ok(ensureInstalled({ home }).ok)
    const cmd = fs.readFileSync(p.cb + '.cmd', 'utf8')
    for (const value of ['node-*.exe', '%ProgramFiles%', '%LOCALAPPDATA%', '%VOLTA_HOME%', '%NVM_SYMLINK%', 'where node.exe', '"%~dp0cb"']) assert.ok(cmd.includes(value), value)
    assistInstall(home)
    assert.deepEqual(clipboard, Buffer.concat([Buffer.from([255, 254]), Buffer.from(p.extDir, 'utf16le')]))
    registry.set(REG_KEYS[0], 'C:\\wrong.json')
    assert.equal(installState(home).registered, false)
    const count = exports
    assert.equal(installState(home).registered, false)
    assert.equal(exports, count)
    ensureInstalled({ home })
    assert.equal(installState(home).registered, true)
    uninstall(home)
    assert.equal(registry.size, 0)
    check('Windows 中文剪贴板、cb.cmd、注册表值、缓存与卸载', true)
    const manifest = path.join(fake, 'manifest.json')
    fs.writeFileSync(manifest, '{}')
    assert.equal(extensionId(manifest), null)
  } finally {
    Object.defineProperty(process, 'platform', platform)
    childProcess.execFileSync = originalExec
    syncBuiltinESMExports()
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = prevLocal
    fs.rmSync(fake, { recursive: true, force: true })
  }
}

// ⑤b 浏览器开没开（issue #12）：扩展装在哪个浏览器里就看哪个；查不出来不下结论
{
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  const prevLocal = process.env.LOCALAPPDATA
  const originalExec = childProcess.execFileSync
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bridge-closed-'))
  const cases = {
    darwin: { root: 'Library/Application Support', chrome: 'Google/Chrome', edge: 'Microsoft Edge', chromeProc: 'Google Chrome', edgeProc: 'Microsoft Edge' },
    linux: { root: '.config', chrome: 'google-chrome', edge: 'microsoft-edge', chromeProc: 'chrome', edgeProc: 'msedge' },
    win32: { root: 'AppData/Local', chrome: 'Google/Chrome/User Data', edge: 'Microsoft/Edge/User Data', chromeProc: 'chrome.exe', edgeProc: 'msedge.exe' },
  }
  try {
    for (const [osName, c] of Object.entries(cases)) {
      Object.defineProperty(process, 'platform', { value: osName })
      const make = (name, dirs, ext) => {
        const home = path.join(fake, osName, name)
        process.env.LOCALAPPDATA = path.join(home, 'AppData/Local')
        for (const d of dirs) fs.mkdirSync(path.join(home, c.root, d, 'Default'), { recursive: true })
        for (const d of ext) fs.mkdirSync(path.join(home, c.root, d, 'Default/Extensions', STORE_EXT_IDS[0], '2.2.0_0'), { recursive: true })
        return (...procs) => closedBrowser(home, new Set(['node', ...procs]))
      }
      const inChrome = make('chrome', [c.chrome, c.edge], [c.chrome])
      check(`${osName}：扩展在 Chrome，Chrome 没开`, inChrome() === 'Chrome')
      check(`${osName}：扩展在 Chrome，只有 Edge 的后台进程也算 Chrome 没开`, inChrome(c.edgeProc) === 'Chrome')
      check(`${osName}：Chrome 开着就不说没打开`, inChrome(c.chromeProc) === null)
      const inEdge = make('edge', [c.edge], [c.edge])
      check(`${osName}：扩展在 Edge，Edge 开着不误报`, inEdge(c.edgeProc) === null)
      check(`${osName}：扩展在 Edge，Edge 没开就点名 Edge`, inEdge(c.chromeProc) === 'Edge')
      const none = make('none', [c.chrome, c.edge], [])
      check(`${osName}：不知道扩展在哪，有一个浏览器开着就不下结论`, none(c.edgeProc) === null && none() === 'Chrome')

      // 真走一遍「列进程 → 认名字」
      const listing = (...rows) => {
        childProcess.execFileSync = (cmd) => {
          assert.equal(cmd, osName === 'win32' ? 'tasklist' : '/bin/ps')
          if (!rows.length) throw new Error('查不出来')
          return rows.map((r) => (osName === 'win32' ? `"${r}","4321","Console","1","12,345 K"\r\n` : `${osName === 'darwin' ? '/Applications/X.app/Contents/MacOS/' : ''}${r}\n`)).join('')
        }
        syncBuiltinESMExports()
      }
      make('chrome', [], [])   // 把 LOCALAPPDATA 换回这个假 HOME
      const home = path.join(fake, osName, 'chrome')
      listing('node', osName === 'win32' ? 'Chrome.exe' : c.chromeProc)
      const on = closedBrowser(home)
      listing('node', osName === 'win32' ? 'chrome_proxy.exe' : `${c.chromeProc} Helper`)
      const off = closedBrowser(home)
      listing()
      const unknown = closedBrowser(home)
      check(`${osName}：读进程列表，开着 / 没开 / 查不出来都对`, on === null && off === 'Chrome' && unknown === null, JSON.stringify({ on, off, unknown }))
    }
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    const opens = (proc) => {
      let opened = 0
      childProcess.execFileSync = (cmd) => {
        if (cmd === '/bin/ps') return `/Applications/${proc}.app/Contents/MacOS/${proc}\n`
        if (cmd === '/usr/bin/open') opened++
      }
      syncBuiltinESMExports()
      assistInstall(path.join(fake, 'darwin', 'chrome'))
      return opened
    }
    check('macOS：正式版 Chrome 开着才顺手开设置页，只开着 Canary 不会把正式版拉起来', opens('Google Chrome') === 1 && opens('Google Chrome Canary') === 0)
  } finally {
    Object.defineProperty(process, 'platform', platform)
    childProcess.execFileSync = originalExec
    syncBuiltinESMExports()
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = prevLocal
    fs.rmSync(fake, { recursive: true, force: true })
  }
}

// ⑤c 模型调工具时报错带「先告诉用户」；设置页的报错直接给人看，后台静默请求什么都不带
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bridge-down-'))
  const saved = Object.fromEntries(['DSH_BRIDGE_DIR', 'DSH_BRIDGE_SOCK', 'DSH_BRIDGE_TOKEN'].map((k) => [k, process.env[k]]))
  try {
    process.env.DSH_BRIDGE_DIR = dir
    delete process.env.DSH_BRIDGE_SOCK
    delete process.env.DSH_BRIDGE_TOKEN
    const { call, callInfo } = await import('../plugin/core/transport.js')
    const fail = (fn) => fn().then(() => '', (e) => e.message)
    const tell = '明确告诉用户'
    const model = await fail(() => callInfo.run({ tool: 'browser_tabs' }, () => call('tabs')))
    const panel = await fail(() => call('panel', { action: 'pause' }))
    const quiet = await fail(() => callInfo.run({ tool: 'browser_tabs' }, () => call('status', {}, 1000, true)))
    check('模型调工具：桥没在跑的报错要求先告诉用户', model.includes('没在跑') && model.includes(tell), model)
    check('设置页的报错不带给模型的话', panel.includes('没在跑') && !panel.includes(tell), panel)
    check('后台静默请求不带提示', quiet.includes('没在跑') && !quiet.includes(tell), quiet)
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// ⑥ 重载只针对本地解压版：假 HOME + 假 socket 跑一遍 apply()，看插件发了哪些 op
{
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bridge-refresh-'))
  // Windows 没有 Unix socket，用命名管道
  const sock = process.platform === 'win32' ? `\\\\.\\pipe\\dsh-bridge-test-${process.pid}` : path.join(fakeHome, 'bridge.sock')
  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome   // Windows 上 os.homedir() 看的是它
  process.env.DSH_BRIDGE_SOCK = sock
  process.env.DSH_BRIDGE_TOKEN = path.join(fakeHome, 'token')
  process.env.DSH_BRIDGE_DIR = fakeHome   // 插件的 trace 日志也落进假 HOME
  let answer = null
  const ops = []
  const server = net.createServer((c) => {
    c.setEncoding('utf8')
    let acc = ''
    c.on('data', (d) => {
      acc += d
      const i = acc.indexOf('\n')
      if (i < 0) return
      const req = JSON.parse(acc.slice(0, i))
      ops.push(req.op)
      const result = req.op === 'version' ? answer : { reloading: true }
      c.end(JSON.stringify({ id: req.id, ok: true, result }) + '\n')
    })
  })
  await new Promise((r) => server.listen(sock, r))
  const { apply } = await import('../plugin/index.js')
  const ctx = { tools: { register: () => {} }, get: () => undefined, inject: () => {}, on: () => {} }
  const startOps = async (a) => {
    answer = a
    ops.length = 0
    apply(ctx, {})
    await new Promise((r) => setTimeout(r, 300))
    return [...ops]
  }
  try {
    let got = await startOps({ version: '0.0.1', id: STORE_EXT_IDS[0] })
    check('商店版版本不同：不重载', got.join() === 'version', got.join())
    const manifest = path.join(fakeHome, 'dsh-bridge-extension/manifest.json')
    check('apply 落盘到假 HOME', fs.existsSync(manifest))
    const want = JSON.parse(fs.readFileSync(manifest, 'utf8')).version
    got = await startOps({ version: want, id: STORE_EXT_IDS[0] })
    check('商店版版本相同：不重载', got.join() === 'version', got.join())
    got = await startOps({ version: '0.0.1', id: FIXED_EXT_ID })
    check('解压版版本不同：重载', got.join() === 'version,reload', got.join())
    got = await startOps({ version: want, id: FIXED_EXT_ID })
    check('解压版版本相同：不重载', got.join() === 'version', got.join())
  } finally {
    server.close()
    fs.rmSync(fakeHome, { recursive: true, force: true })
  }
}

// ⑧ listHostEntries：校验目录权限、过滤死 PID 和过期条目、按 focusedAt 排序
{
  const net = await import('node:net')
  const regRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bridge-hosts-'))
  let sockServer = null
  try {
    if (process.platform !== 'win32') fs.chmodSync(regRoot, 0o700)
    const hostsDir = path.join(regRoot, 'hosts')
    fs.mkdirSync(hostsDir, { mode: 0o700 })
    const sockPath = process.platform === 'win32' ? `\\\\.\\pipe\\dsh-setup-test-${process.pid}` : path.join(regRoot, `h-${process.pid}.sock`)
    if (process.platform !== 'win32') {
      sockServer = net.createServer()
      await new Promise((r) => sockServer.listen(sockPath, r))
    }
    const now = Date.now()
    fs.writeFileSync(path.join(hostsDir, `${process.pid}.json`), JSON.stringify({
      id: 'alive-1', pid: process.pid, socket: sockPath, token: 'tok1', focusedAt: now, lastSeenAt: now,
    }), { mode: 0o600 })
    fs.writeFileSync(path.join(hostsDir, 'stale.json'), JSON.stringify({
      id: 'stale-1', pid: process.pid, socket: sockPath, token: 'tok-stale', focusedAt: now + 1000, lastSeenAt: now - 300_000,
    }), { mode: 0o600 })
    fs.writeFileSync(path.join(hostsDir, '99999999.json'), JSON.stringify({
      id: 'dead-1', pid: 99999999, socket: path.join(regRoot, 'h-99999999.sock'), token: 'tok2', focusedAt: now + 999, lastSeenAt: now,
    }), { mode: 0o600 })
    const list = listHostEntries(regRoot)
    check('listHostEntries 只返回存活且未过期宿主', list.length === 1 && list[0].id === 'alive-1' && list[0].pid === process.pid, JSON.stringify(list))
    if (process.platform !== 'win32') {
      fs.chmodSync(hostsDir, 0o755)
      check('listHostEntries 拒绝权限过宽的 hosts 目录', listHostEntries(regRoot).length === 0)
    }
  } finally {
    if (sockServer) await new Promise((r) => sockServer.close(r))
    fs.rmSync(regRoot, { recursive: true, force: true })
  }
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)

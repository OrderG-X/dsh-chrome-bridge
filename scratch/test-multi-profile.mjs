import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  compareVersion,
  formatTabId,
  isMultiHost,
  listProfiles,
  parseTabRef,
  resolveHost,
  scanHosts,
} from '../plugin/core/hosts.js'
import { call, callInfo, resolveEndpoint } from '../plugin/core/transport.js'
import {
  currentHost,
  currentTab,
  getSessionHost,
  resolveTab,
} from '../plugin/core/session.js'
import { buildTabs } from '../plugin/tools/tabs.js'
import { STORE_EXT_IDS } from '../plugin/setup.js'

const exec = promisify(execFile)
const WIN = process.platform === 'win32'
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const CB = path.join(ROOT, 'plugin/vendor/cb')
const SAFE_TMP = !WIN && os.tmpdir().split(path.sep).some((s) => s.startsWith('.')) ? '/tmp' : os.tmpdir()

const results = []
async function check(name, fn) {
  try {
    await fn()
    results.push(`PASS ${name}`)
  } catch (e) {
    results.push(`FAIL ${name}: ${e.stack || e}`)
    process.exitCode = 1
  }
}

function makeDir() {
  const dir = fs.mkdtempSync(path.join(SAFE_TMP, 'dsh-mp-'))
  if (!WIN) fs.chmodSync(dir, 0o700)
  return dir
}

function writeHostEntry(dir, filename, entry) {
  const hostsDir = path.join(dir, 'hosts')
  fs.mkdirSync(hostsDir, { recursive: true, mode: 0o700 })
  if (!WIN) fs.chmodSync(hostsDir, 0o700)
  const file = path.join(hostsDir, filename)
  fs.writeFileSync(file, JSON.stringify(entry, null, 2) + '\n', { mode: 0o600 })
  return file
}

async function startMockHost({ socket, token, name, tabs, onRequest }) {
  const seen = []
  const server = net.createServer((sock) => {
    let acc = ''
    sock.setEncoding('utf8')
    sock.on('data', (chunk) => {
      acc += chunk
      const i = acc.indexOf('\n')
      if (i < 0) return
      const req = JSON.parse(acc.slice(0, i))
      seen.push(req)
      if (req.token !== token) {
        sock.end(JSON.stringify({ id: req.id, ok: false, error: `bad token on ${name}` }) + '\n')
        return
      }
      try {
        let result
        if (onRequest) result = onRequest(req)
        if (result === undefined) {
          if (req.op === 'status') result = { pid: process.pid, extConnected: true, socket, instanceId: name }
          else if (req.op === 'version') result = { version: '2.0.0', id: `ext-${name}` }
          else if (req.op === 'panel') result = { version: '2.0.0', paused: false, ownWindow: true }
          else if (req.op === 'diagnostics') result = { attachedCount: 1, recentErrors: [] }
          else if (req.op === 'tabs') result = tabs
          else if (req.op === 'open') {
            const nextId = (tabs.reduce((m, tb) => Math.max(m, tb.id), 100)) + 1
            tabs.push({ id: nextId, active: false, focused: false, agentWindow: true, title: `Opened on ${name}`, url: req.args.url })
            result = { tabId: nextId, url: req.args.url, window: 'agent' }
          } else if (req.op === 'close') {
            const idx = tabs.findIndex((tb) => tb.id === req.args.tabId)
            if (idx >= 0) tabs.splice(idx, 1)
            result = { closed: req.args.tabId }
          } else if (req.op === 'activate') {
            result = { activated: req.args.tabId }
          } else if (req.op === 'text') {
            result = { text: `host=${name} tab=${req.args.tabId}` }
          } else if (req.op === 'eval') {
            result = { value: `${name}:${req.args.tabId}:${req.args.expression}` }
          } else {
            throw new Error(`unexpected op ${req.op}`)
          }
        }
        sock.end(JSON.stringify({ id: req.id, ok: true, result }) + '\n')
      } catch (e) {
        sock.end(JSON.stringify({ id: req.id, ok: false, error: e.message }) + '\n')
      }
    })
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve) })
  return {
    seen,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

const savedEnv = {
  DSH_BRIDGE_DIR: process.env.DSH_BRIDGE_DIR,
  DSH_BRIDGE_SOCK: process.env.DSH_BRIDGE_SOCK,
  DSH_BRIDGE_TOKEN: process.env.DSH_BRIDGE_TOKEN,
}
function restoreEnv() {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
}

// ── 1. Extension sw/profile.js tests ────────────────────────────────────────
await check('sw/profile.js: 浏览器探测、instanceId 持久化、label 更新与窗口焦点上报', async () => {
  const storage = new Map()
  const posted = []
  let focusCb = null
  const savedChrome = globalThis.chrome
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

  globalThis.chrome = {
    runtime: {
      id: 'mhlkjkblmdleplggfengldbdmkabloce',
      getManifest: () => ({ version: '2.0.0' }),
    },
    storage: {
      local: {
        get: async (keys) => {
          const out = {}
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            if (storage.has(k)) out[k] = storage.get(k)
          }
          return out
        },
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) storage.set(k, v)
        },
      },
    },
    windows: {
      WINDOW_ID_NONE: -1,
      getLastFocused: async () => ({ id: 1, focused: true }),
      onFocusChanged: {
        addListener: (cb) => { focusCb = cb },
      },
    },
  }

  try {
    const { S, resetState } = await import('../plugin/vendor/extension/sw/state.js')
    const { detectBrowser, initProfile, setProfileLabel, getProfileInfo } = await import('../plugin/vendor/extension/sw/profile.js')

    assert.equal(detectBrowser({ userAgent: 'Mozilla/5.0 Chrome/135.0.0.0 Safari/537.36', userAgentData: { brands: [{ brand: 'Chromium' }, { brand: 'Google Chrome' }] } }), 'Chrome')
    assert.equal(detectBrowser({ userAgent: 'Mozilla/5.0 Chrome/135.0.0.0 Safari/537.36 Edg/135.0.0.0' }), 'Edge')
    assert.equal(detectBrowser({ userAgent: 'Mozilla/5.0 Chrome/135.0.0.0', brave: {} }), 'Brave')
    assert.equal(detectBrowser({ userAgent: 'Mozilla/5.0 Chrome/135.0.0.0 Arc/1.0' }), 'Arc')
    assert.equal(detectBrowser({ userAgent: 'Mozilla/5.0 Chrome/135.0.0.0 Vivaldi/6.8' }), 'Vivaldi')
    assert.equal(detectBrowser({ userAgent: 'Mozilla/5.0 Chromium/135.0.0.0', userAgentData: { brands: [{ brand: 'Chromium' }] } }), 'Chromium')

    resetState()
    S.port = { postMessage: (msg) => posted.push(msg) }

    const info1 = await initProfile()
    assert.match(info1.instanceId, /^[0-9a-f]{8}$/)
    assert.equal(info1.extId, 'mhlkjkblmdleplggfengldbdmkabloce')
    assert.equal(info1.extVersion, '2.0.0')
    assert.ok(info1.focusedAt > 0)
    assert.equal(S.helloMetadata.instanceId, info1.instanceId)
    assert.equal(posted.length, 1)
    assert.equal(posted[0].hostMeta, true)
    assert.equal(posted[0].instanceId, info1.instanceId)

    // 修改 label 并持久化 + 立即上报 hostMeta
    const info2 = await setProfileLabel('Work Profile')
    assert.equal(info2.label, 'Work Profile')
    assert.equal(S.helloMetadata.label, 'Work Profile')
    assert.equal(storage.get('profileLabel'), 'Work Profile')
    assert.equal(posted.at(-1).hostMeta, true)
    assert.equal(posted.at(-1).label, 'Work Profile')

    // 模拟窗口焦点变化：WINDOW_ID_NONE 忽略，有效窗口刷新 focusedAt 并上报
    const beforeFocus = getProfileInfo().focusedAt
    const beforeCount = posted.length
    focusCb(-1)
    assert.equal(posted.length, beforeCount)
    await new Promise((r) => setTimeout(r, 5))
    focusCb(42)
    assert.equal(posted.length, beforeCount + 1)
    assert.equal(posted.at(-1).hostMeta, true)
    assert.ok(posted.at(-1).focusedAt >= beforeFocus)

    // 重启后再次 initProfile 应复用同一 instanceId 和 label
    resetState()
    S.port = { postMessage: (msg) => posted.push(msg) }
    const info3 = await initProfile()
    assert.equal(info3.instanceId, info1.instanceId)
    assert.equal(info3.label, 'Work Profile')
  } finally {
    if (savedChrome === undefined) delete globalThis.chrome
    else globalThis.chrome = savedChrome
    if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator)
  }
})

// ── 2. Plugin multi-host discovery, routing, tabs tool, session & CLI tests ──
const dir = makeDir()
const legacyDir = makeDir()
let hostA = null
let hostB = null
let legacyHost = null

try {
  const sockA = WIN ? `\\\\.\\pipe\\dsh-mp-a-${process.pid}-${Date.now()}` : path.join(dir, 'h-1001.sock')
  const sockB = WIN ? `\\\\.\\pipe\\dsh-mp-b-${process.pid}-${Date.now()}` : path.join(dir, 'h-1002.sock')
  const tokenA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const tokenB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

  const tabsA = [
    { id: 11, active: true, focused: true, agentWindow: false, title: 'Chrome Work Home', url: 'https://work.example.com' },
    { id: 12, active: false, focused: false, agentWindow: false, title: 'Docs', url: 'https://docs.example.com' },
  ]
  const tabsB = [
    { id: 21, active: true, focused: true, agentWindow: false, title: 'Edge Personal Inbox', url: 'https://mail.example.com' },
    { id: 22, active: false, focused: false, agentWindow: false, title: 'Notes', url: 'https://notes.example.com' },
  ]

  hostA = await startMockHost({ socket: sockA, token: tokenA, name: 'a1b2c3d4', tabs: tabsA })
  hostB = await startMockHost({ socket: sockB, token: tokenB, name: 'e5f60708', tabs: tabsB })

  const now = Date.now()
  writeHostEntry(dir, '1001.json', {
    id: 'a1b2c3d4',
    pid: process.pid,
    socket: sockA,
    token: tokenA,
    extId: 'mhlkjkblmdleplggfengldbdmkabloce',
    extVersion: '2.0.0',
    browser: 'Chrome',
    label: 'Work',
    startedAt: now - 5000,
    lastSeenAt: now - 100,
    focusedAt: now - 2000,
    extConnected: true,
    isPrimary: true,
  })
  writeHostEntry(dir, '1002.json', {
    id: 'e5f60708',
    pid: process.pid,
    socket: sockB,
    token: tokenB,
    extId: STORE_EXT_IDS[0],
    extVersion: '2.0.1',
    browser: 'Edge',
    label: 'Personal',
    startedAt: now - 3000,
    lastSeenAt: now - 50,
    focusedAt: now - 500, // 最近聚焦！
    extConnected: true,
    isPrimary: false,
  })
  // 写入一个死 PID，应该被过滤掉
  writeHostEntry(dir, '999999.json', {
    id: 'dead9999',
    pid: 99999999,
    socket: path.join(dir, 'h-99999999.sock'),
    token: 'dead-token',
    browser: 'Brave',
    label: 'Dead',
    focusedAt: now + 10000,
    extConnected: true,
  })

  process.env.DSH_BRIDGE_DIR = dir
  delete process.env.DSH_BRIDGE_SOCK
  delete process.env.DSH_BRIDGE_TOKEN

  await check('listProfiles() 与按 focusedAt 默认路由', async () => {
    const profiles = listProfiles({ dir })
    assert.equal(profiles.length, 2)
    assert.equal(isMultiHost({ dir }), true)
    assert.equal(profiles[0].id, 'e5f60708', 'focusedAt 更大的 Edge/Personal 排第一')
    assert.equal(profiles[0].focused, true)
    assert.equal(profiles[0].default, true)
    assert.equal(profiles[1].id, 'a1b2c3d4')
    assert.equal(profiles[1].focused, false)
    assert.equal(profiles[1].default, false)

    // 不传 profile 和 sessionHost -> 默认路由到 focusedAt 最大的 e5f60708
    const def = resolveHost({ dir })
    assert.equal(def.id, 'e5f60708')
    assert.equal(def.socket, sockB)
    assert.equal(def.token, tokenB)
  })

  await check('resolveHost() 按 id / label / browser 精确与前缀匹配及 sessionHost 优先', async () => {
    assert.equal(resolveHost({ dir, profile: 'a1b2c3d4' }).id, 'a1b2c3d4')
    assert.equal(resolveHost({ dir, profile: 'a1b2' }).id, 'a1b2c3d4')
    assert.equal(resolveHost({ dir, profile: 'work' }).id, 'a1b2c3d4')
    assert.equal(resolveHost({ dir, profile: 'wor' }).id, 'a1b2c3d4')
    assert.equal(resolveHost({ dir, profile: 'Chrome' }).id, 'a1b2c3d4')
    assert.equal(resolveHost({ dir, profile: 'chr' }).id, 'a1b2c3d4')
    assert.equal(resolveHost({ dir, host: 'Pers' }).id, 'e5f60708')
    assert.equal(resolveHost({ dir, host: 'Edg' }).id, 'e5f60708')

    // sessionHost 优先于 focusedAt 默认路由
    assert.equal(resolveHost({ dir, sessionHost: 'a1b2c3d4' }).id, 'a1b2c3d4')
    // 显式 profile 优先于 sessionHost
    assert.equal(resolveHost({ dir, profile: 'Personal', sessionHost: 'a1b2c3d4' }).id, 'e5f60708')
    // 找不到抛出错误
    assert.throws(() => resolveHost({ dir, profile: 'nonexistent-profile' }))
  })

  await check('parseTabRef() 与 formatTabId() 单/多宿主格式', async () => {
    assert.deepEqual(parseTabRef('42'), { host: null, tab: '42' })
    assert.deepEqual(parseTabRef(42), { host: null, tab: '42' })
    assert.deepEqual(parseTabRef('active'), { host: null, tab: 'active' })
    assert.deepEqual(parseTabRef('a1b2c3d4:42'), { host: 'a1b2c3d4', tab: '42' })
    assert.deepEqual(parseTabRef('Work:active'), { host: 'Work', tab: 'active' })
    assert.equal(formatTabId(42, 'a1b2c3d4', false), '42')
    assert.equal(formatTabId(42, 'a1b2c3d4', true), 'a1b2c3d4:42')
    assert.ok(compareVersion('2.0.1', '1.16.0') > 0)
    assert.ok(compareVersion('1.16.0', '2.0.0') < 0)
  })

  await check('双宿主独立通信互不干扰（transport.call + opts.host + callInfo）', async () => {
    const beforeA = hostA.seen.length
    const beforeB = hostB.seen.length

    const rA = await call('text', { tabId: 11 }, 5000, true, { host: 'Work' })
    assert.equal(rA.text, 'host=a1b2c3d4 tab=11')
    assert.equal(hostA.seen.length, beforeA + 1)
    assert.equal(hostB.seen.length, beforeB)

    const rB = await call('text', { tabId: 21 }, 5000, true, { host: 'Edge' })
    assert.equal(rB.text, 'host=e5f60708 tab=21')
    assert.equal(hostB.seen.length, beforeB + 1)
    assert.equal(hostA.seen.length, beforeA + 1)

    // 通过 callInfo AsyncLocalStorage 自动路由
    const rAls = await callInfo.run({ kind: 'dsh', pid: process.pid, session: 'als-test', host: 'a1b2c3d4' }, async () => {
      assert.equal(resolveEndpoint().id, 'a1b2c3d4')
      return call('text', { tabId: 12 }, 5000, true)
    })
    assert.equal(rAls.text, 'host=a1b2c3d4 tab=12')
  })

  await check('browser_tabs (profiles / profile 参数 / profile:tabId / 会话隔离)', async () => {
    currentTab.clear()
    currentHost.clear()
    const userTab = (list) => list.find((tb) => tb.active && tb.focused) || list.find((tb) => tb.active)
    const tabsTool = buildTabs({ resolveTab: (tab) => resolveTab(tab, userTab), userTab })

    // 1. action=profiles
    const profRes = await tabsTool.execute({ action: 'profiles' }, { sessionId: 'sess-p' })
    assert.match(profRes.text, /e5f60708/)
    assert.match(profRes.text, /Edge \/ Personal v2\.0\.1/)
    assert.match(profRes.text, /a1b2c3d4/)
    assert.match(profRes.text, /Chrome \/ Work v2\.0\.0/)

    // 2. action=list 指定 profile=Work -> 输出 a1b2c3d4:11
    const listA = await tabsTool.execute({ action: 'list', profile: 'Work' }, { sessionId: 'sess-A' })
    assert.match(listA.text, /a1b2c3d4:11/)
    assert.match(listA.text, /Chrome Work Home/)
    assert.doesNotMatch(listA.text, /Edge Personal Inbox/)

    // 3. action=open 指定 profile=Edge -> sess-B 绑定 e5f60708
    const openB = await tabsTool.execute({ action: 'open', profile: 'Edge', url: 'https://edge-opened.test' }, { sessionId: 'sess-B' })
    assert.match(openB.text, /e5f60708:\d+/)

    // 4. action=open 指定 profile=Chrome -> sess-A 绑定 a1b2c3d4
    const openA = await tabsTool.execute({ action: 'open', profile: 'Chrome', url: 'https://chrome-opened.test' }, { sessionId: 'sess-A' })
    assert.match(openA.text, /a1b2c3d4:\d+/)

    // 5. 两个会话不传 tab 各自路由回自己的宿主与标签页，互不串台
    const readA = await callInfo.run({ kind: 'dsh', pid: process.pid, session: 'sess-A' }, async () => {
      const tabId = await resolveTab(undefined, userTab)
      assert.equal(getSessionHost(), 'a1b2c3d4')
      return call('text', { tabId }, 5000, true)
    })
    assert.match(readA.text, /^host=a1b2c3d4 tab=\d+$/)

    const readB = await callInfo.run({ kind: 'dsh', pid: process.pid, session: 'sess-B' }, async () => {
      const tabId = await resolveTab(undefined, userTab)
      assert.equal(getSessionHost(), 'e5f60708')
      return call('text', { tabId }, 5000, true)
    })
    assert.match(readB.text, /^host=e5f60708 tab=\d+$/)

    // 6. 直接传复合格式 profile:tabId 切换宿主操作
    const readSwitch = await callInfo.run({ kind: 'dsh', pid: process.pid, session: 'sess-C' }, async () => {
      const tabId = await resolveTab('a1b2c3d4:12', userTab)
      assert.equal(tabId, 12)
      assert.equal(getSessionHost(), 'a1b2c3d4')
      return call('text', { tabId }, 5000, true)
    })
    assert.equal(readSwitch.text, 'host=a1b2c3d4 tab=12')
  })

  await check('同浏览器不同 instanceId 的解压版 + 商店版全部保留、均可显式选中且默认优先高版本', async () => {
    const dupDir = makeDir()
    try {
      const tNow = Date.now()
      writeHostEntry(dupDir, '2001.json', {
        id: 'local001',
        pid: process.pid,
        socket: sockA,
        token: tokenA,
        extId: 'mhlkjkblmdleplggfengldbdmkabloce',
        extVersion: '2.1.0',
        browser: 'Chrome',
        label: '',
        focusedAt: tNow - 1000,
        lastSeenAt: tNow,
        extConnected: true,
      })
      writeHostEntry(dupDir, '2002.json', {
        id: 'store001',
        pid: process.pid,
        socket: sockB,
        token: tokenB,
        extId: STORE_EXT_IDS[0],
        extVersion: '1.16.0',
        browser: 'Chrome',
        label: '',
        focusedAt: tNow,
        lastSeenAt: tNow,
        extConnected: true,
      })
      const scanned = scanHosts({ dir: dupDir })
      assert.equal(scanned.hosts.length, 2, '不同 instanceId 的两条宿主必须全部保留')
      assert.equal(scanned.hosts[0].id, 'local001', '默认路由优先更高版本 2.1.0')
      assert.equal(scanned.hosts[0].possibleDuplicate, undefined)
      assert.equal(scanned.hosts[1].id, 'store001')
      assert.equal(scanned.hosts[1].possibleDuplicate, true)
      assert.equal(scanned.duplicates.length, 0)
      assert.equal(scanned.possibleDuplicates.length, 1)

      // 两条都能通过各自的 id 被 resolveHost 精准选中
      assert.equal(resolveHost({ dir: dupDir, profile: 'local001' }).id, 'local001')
      assert.equal(resolveHost({ dir: dupDir, profile: 'store001' }).id, 'store001')

      // cb doctor --json 给出温和提示且不泄露 token
      const docOut = await exec(process.execPath, [CB, 'doctor', '--json'], {
        env: { ...process.env, DSH_BRIDGE_DIR: dupDir, DSH_BRIDGE_SOCK: '', DSH_BRIDGE_TOKEN: '' },
        timeout: 15000,
      })
      const report = JSON.parse(docOut.stdout)
      const profCheck = report.checks.find((c) => c.id === 'profiles')
      assert.equal(profCheck.status, 'warn')
      assert.match(profCheck.fix, /不同 Profile 可忽略/)
      assert.equal(profCheck.details.possibleDuplicates.length, 1)
      assert.equal(docOut.stdout.includes(tokenA), false, 'doctor 输出绝不泄露 token')
      assert.equal(docOut.stdout.includes(tokenB), false, 'doctor 输出绝不泄露 token')
    } finally {
      fs.rmSync(dupDir, { recursive: true, force: true })
    }
  })

  await check('仅当两条记录 instanceId 相同时才真正合并去重', async () => {
    const sameDir = makeDir()
    try {
      const tNow = Date.now()
      writeHostEntry(sameDir, '3001.json', {
        id: 'same1234',
        pid: process.pid,
        socket: sockA,
        token: tokenA,
        extId: 'mhlkjkblmdleplggfengldbdmkabloce',
        extVersion: '2.1.0',
        browser: 'Chrome',
        label: 'Work',
        focusedAt: tNow - 1000,
        lastSeenAt: tNow,
        extConnected: true,
      })
      writeHostEntry(sameDir, '3002.json', {
        id: 'same1234',
        pid: process.pid,
        socket: sockB,
        token: tokenB,
        extId: STORE_EXT_IDS[0],
        extVersion: '1.16.0',
        browser: 'Chrome',
        label: 'Work',
        focusedAt: tNow,
        lastSeenAt: tNow,
        extConnected: true,
      })
      const scanned = scanHosts({ dir: sameDir })
      assert.equal(scanned.hosts.length, 1, '相同 instanceId 合并为 1 个')
      assert.equal(scanned.hosts[0].extVersion, '2.1.0')
      assert.equal(scanned.duplicates.length, 1)
      assert.equal(scanned.duplicates[0].reason, 'sameInstanceId')
    } finally {
      fs.rmSync(sameDir, { recursive: true, force: true })
    }
  })

  await check('过期残留注册文件（pid: 1, lastSeenAt 过期）被忽略且 host.js cleanupDeadHosts 能清掉', async () => {
    const staleDir = makeDir()
    let child = null
    try {
      const tNow = Date.now()
      const staleFile = writeHostEntry(staleDir, '1.json', {
        id: 'stale001',
        pid: 1,
        socket: sockA,
        token: tokenA,
        extId: 'mhlkjkblmdleplggfengldbdmkabloce',
        extVersion: '2.0.0',
        browser: 'Chrome',
        label: 'StalePrimary',
        startedAt: tNow - 300_000,
        lastSeenAt: tNow - 200_000,
        focusedAt: tNow + 50_000,
        extConnected: true,
        isPrimary: true,
      })
      writeHostEntry(staleDir, '4001.json', {
        id: 'fresh001',
        pid: process.pid,
        socket: sockB,
        token: tokenB,
        extId: 'mhlkjkblmdleplggfengldbdmkabloce',
        extVersion: '2.0.0',
        browser: 'Chrome',
        label: 'Fresh',
        startedAt: tNow - 5000,
        lastSeenAt: tNow - 100,
        focusedAt: tNow - 1000,
        extConnected: true,
        isPrimary: false,
      })
      const scanned = scanHosts({ dir: staleDir })
      assert.equal(scanned.hosts.length, 1, '过期记录被过滤')
      assert.equal(scanned.hosts[0].id, 'fresh001', '不抢默认路由')
      assert.equal(resolveHost({ dir: staleDir }).id, 'fresh001')

      // 启动真实 host.js --standalone，验证它不被 pid:1 过期主宿主挡路且 cleanupDeadHosts 清掉 1.json
      const hostScript = path.join(ROOT, 'plugin/vendor/host/host.js')
      child = spawn(process.execPath, [hostScript, '--standalone'], {
        env: { ...process.env, DSH_BRIDGE_DIR: staleDir, DSH_BRIDGE_HEARTBEAT_MS: '60000' },
        stdio: 'ignore',
      })
      const deadline = Date.now() + 5000
      while (Date.now() < deadline && fs.existsSync(staleFile)) {
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.equal(fs.existsSync(staleFile), false, 'host.js cleanupDeadHosts 应清掉过期残留 1.json')
    } finally {
      if (child && !child.killed) {
        child.kill('SIGTERM')
        await new Promise((r) => child.once('exit', r))
      }
      fs.rmSync(staleDir, { recursive: true, force: true })
    }
  })

  await check('CLI: cb --profile A 与 B:123 参数冲突报错', async () => {
    const cbEnv = { ...process.env, DSH_BRIDGE_DIR: dir }
    delete cbEnv.DSH_BRIDGE_SOCK
    delete cbEnv.DSH_BRIDGE_TOKEN
    await assert.rejects(
      exec(process.execPath, [CB, '--profile', 'Work', 'eval', 'Edge:21', '1+1'], { env: cbEnv, timeout: 15000 }),
      /参数冲突/,
    )
  })

  await check('browser_tabs close/activate 传 profile 但不传 tab 时防止误关另一 Profile 标签页', async () => {
    currentTab.clear()
    currentHost.clear()
    const userTab = (list) => list.find((tb) => tb.active && tb.focused) || list.find((tb) => tb.active)
    const tabsTool = buildTabs({ resolveTab: (tab) => resolveTab(tab, userTab), userTab })

    // sess-guard 在 Work (a1b2c3d4) 上打开一个标签页
    await tabsTool.execute({ action: 'open', profile: 'Work', url: 'https://guard.test' }, { sessionId: 'sess-guard' })
    // 传 profile=Edge 但不传 tab，必须报错拒绝误关 Work 的标签页
    await assert.rejects(
      tabsTool.execute({ action: 'close', profile: 'Edge' }, { sessionId: 'sess-guard' }),
      /请明确传入 tab 参数/,
    )
    await assert.rejects(
      tabsTool.execute({ action: 'activate', profile: 'Edge' }, { sessionId: 'sess-guard' }),
      /请明确传入 tab 参数/,
    )
  })

  await check('CLI: cb profiles --json、cb --host / --profile 与 profile:tabId 精准路由', async () => {
    const cbEnv = { ...process.env, DSH_BRIDGE_DIR: dir }
    delete cbEnv.DSH_BRIDGE_SOCK
    delete cbEnv.DSH_BRIDGE_TOKEN

    const helpRes = await exec(process.execPath, [CB, 'help'], { env: cbEnv, timeout: 15000 })
    assert.match(helpRes.stdout, /cb profiles/)
    assert.match(helpRes.stdout, /--host/)
    assert.match(helpRes.stdout, /--profile/)

    const profRes = await exec(process.execPath, [CB, 'profiles', '--json'], { env: cbEnv, timeout: 15000 })
    const list = JSON.parse(profRes.stdout)
    assert.equal(list.length, 2)
    assert.equal(list[0].id, 'e5f60708')
    assert.equal(list[0].focused, true)
    assert.equal(list[0].default, true)
    assert.equal(list[1].id, 'a1b2c3d4')
    assert.equal('token' in list[0], false, 'cb profiles --json 不得泄露 token')
    assert.equal('token' in list[1], false, 'cb profiles --json 不得泄露 token')

    // 不带 --host 默认打到最近聚焦的 e5f60708
    const defStatus = JSON.parse((await exec(process.execPath, [CB, 'status', '--json'], { env: cbEnv, timeout: 15000 })).stdout)
    assert.equal(defStatus.instanceId, 'e5f60708')

    // --host Work 打到 a1b2c3d4
    const workStatus = JSON.parse((await exec(process.execPath, [CB, '--host', 'Work', 'status', '--json'], { env: cbEnv, timeout: 15000 })).stdout)
    assert.equal(workStatus.instanceId, 'a1b2c3d4')

    // --profile=chr 打到 a1b2c3d4
    const chrTabs = JSON.parse((await exec(process.execPath, [CB, '--profile=chr', 'tabs', '--json'], { env: cbEnv, timeout: 15000 })).stdout)
    assert.ok(chrTabs.some((tb) => tb.title === 'Chrome Work Home'))

    // cb eval a1b2c3d4:11 "1+1"
    const evalRes = JSON.parse((await exec(process.execPath, [CB, 'eval', 'a1b2c3d4:11', '1+1', '--json'], { env: cbEnv, timeout: 15000 })).stdout)
    assert.equal(evalRes.value, 'a1b2c3d4:11:1+1')

    // 不存在的 --host 报错退出
    await assert.rejects(
      exec(process.execPath, [CB, '--host', 'nope-xyz', 'status'], { env: cbEnv, timeout: 15000 }),
      /找不到匹配的宿主/,
    )
  })

  await check('单宿主无 hosts/ 目录时回退旧 dsh-bridge.sock 且 tabId 为纯数字', async () => {
    const legacySock = WIN ? `\\\\.\\pipe\\dsh-mp-legacy-${process.pid}-${Date.now()}` : path.join(legacyDir, 'dsh-bridge.sock')
    const legacyToken = 'legacytoken1234567890'
    fs.writeFileSync(path.join(legacyDir, 'dsh-bridge.token'), WIN ? `${legacyToken}\n${legacySock}\n` : `${legacyToken}\n`, { mode: 0o600 })
    const legacyTabs = [{ id: 77, active: true, focused: true, agentWindow: false, title: 'Legacy Page', url: 'https://legacy.test' }]
    legacyHost = await startMockHost({ socket: legacySock, token: legacyToken, name: 'legacy', tabs: legacyTabs })

    process.env.DSH_BRIDGE_DIR = legacyDir
    delete process.env.DSH_BRIDGE_SOCK
    delete process.env.DSH_BRIDGE_TOKEN

    assert.deepEqual(listProfiles({ dir: legacyDir }), [])
    assert.equal(isMultiHost({ dir: legacyDir }), false)
    const ep = resolveHost({ dir: legacyDir })
    assert.equal(ep.legacy, true)
    assert.equal(ep.socket, legacySock)
    assert.equal(ep.token, legacyToken)

    currentTab.clear()
    currentHost.clear()
    const userTab = (list) => list.find((tb) => tb.active)
    const tabsTool = buildTabs({ resolveTab: (tab) => resolveTab(tab, userTab), userTab })
    const listed = await tabsTool.execute({ action: 'list' }, { sessionId: 'legacy-sess' })
    assert.match(listed.text, /\*\s+77 Legacy Page/)
    assert.doesNotMatch(listed.text, /:77/, '单宿主兼容模式不得输出 profile:tabId 复合格式')

    const opened = await tabsTool.execute({ action: 'open', url: 'https://legacy2.test' }, { sessionId: 'legacy-sess' })
    assert.match(opened.text, /101/)
    assert.doesNotMatch(opened.text, /:101/)

    // cb 也回退旧 dsh-bridge.sock
    const cbEnv = { ...process.env, DSH_BRIDGE_DIR: legacyDir }
    delete cbEnv.DSH_BRIDGE_SOCK
    delete cbEnv.DSH_BRIDGE_TOKEN
    const st = JSON.parse((await exec(process.execPath, [CB, 'status', '--json'], { env: cbEnv, timeout: 15000 })).stdout)
    assert.equal(st.instanceId, 'legacy')
  })
} finally {
  restoreEnv()
  if (hostA) await hostA.close()
  if (hostB) await hostB.close()
  if (legacyHost) await legacyHost.close()
  fs.rmSync(dir, { recursive: true, force: true })
  fs.rmSync(legacyDir, { recursive: true, force: true })
}

console.log(results.join('\n'))
if (!process.exitCode) console.log(`\n${results.length} 项 multi-profile 测试全部通过`)

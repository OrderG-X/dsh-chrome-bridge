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
  getSessionTab,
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

  await check('残留更新 focusedAt 且 PID 被复用的死注册记录时，browser_tabs (list/find/open/activate/close)、resolveTab(active) 与缓存均自动回退到存活宿主', async () => {
    const fbDir = makeDir()
    let liveHost = null
    try {
      const deadSock = WIN ? `\\\\.\\pipe\\dsh-mp-dead-focused-${process.pid}-${Date.now()}` : path.join(fbDir, 'h-dead-focused.sock')
      if (!WIN) {
        const killer = spawn(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(deadSock)},()=>process.stdout.write('ok'))`], { stdio: ['ignore', 'pipe', 'ignore'] })
        await new Promise((r, rej) => { killer.once('error', rej); killer.stdout.once('data', r) })
        killer.kill('SIGKILL')
        await new Promise((r) => killer.once('close', r))
      }
      const liveSock = WIN ? `\\\\.\\pipe\\dsh-mp-live-surv-${process.pid}-${Date.now()}` : path.join(fbDir, 'h-live-surv.sock')
      const liveTok = 'cccccccccccccccccccccccccccccccccccccccccccccccc'
      const liveTabs = [
        { id: 31, active: true, focused: true, agentWindow: false, title: 'Survivor Active Tab', url: 'https://survivor.example.com' },
      ]
      liveHost = await startMockHost({ socket: liveSock, token: liveTok, name: 'surv0001', tabs: liveTabs })

      const tNow = Date.now()
      writeHostEntry(fbDir, '9001.json', {
        id: 'dead0001',
        pid: process.pid,
        socket: deadSock,
        token: 'dddddddddddddddddddddddddddddddddddddddddddddddd',
        browser: 'Edge',
        label: 'StaleDead',
        startedAt: tNow - 1000,
        lastSeenAt: tNow,
        focusedAt: tNow + 60_000, // 死记录聚焦时间更新，排在第一位
        extConnected: true,
      })
      writeHostEntry(fbDir, '9002.json', {
        id: 'surv0001',
        pid: process.pid,
        socket: liveSock,
        token: liveTok,
        browser: 'Chrome',
        label: 'LiveSurvivor',
        startedAt: tNow - 500,
        lastSeenAt: tNow,
        focusedAt: tNow - 500,
        extConnected: true,
      })

      process.env.DSH_BRIDGE_DIR = fbDir
      delete process.env.DSH_BRIDGE_SOCK
      delete process.env.DSH_BRIDGE_TOKEN

      currentTab.clear()
      currentHost.clear()
      const userTab = (list) => list.find((tb) => tb.active && tb.focused) || list.find((tb) => tb.active)
      const tabsTool = buildTabs({ resolveTab: (tab) => resolveTab(tab, userTab), userTab })

      // 1. list 默认不传 profile -> 自动回退到 surv0001 并缓存存活端点
      const listed = await tabsTool.execute({ action: 'list' }, { sessionId: 'fb-s1' })
      assert.match(listed.text, /surv0001:31/)
      assert.match(listed.text, /Survivor Active Tab/)
      assert.equal(resolveEndpoint().id, 'surv0001', '回退成功后 cachedEndpoint 应已刷新为存活宿主')

      // 2. find 默认不传 profile
      const found = await tabsTool.execute({ action: 'find', query: 'survivor' }, { sessionId: 'fb-s2' })
      assert.match(found.text, /surv0001:31/)

      // 3. open 默认不传 profile（先跨过缓存确保 open 自身触发首次回退，且回退后记住新开的标签，省略 tab 可直接关闭）
      await new Promise((r) => setTimeout(r, 1050))
      const opened = await tabsTool.execute({ action: 'open', url: 'https://new-on-survivor.test', observe: 'none' }, { sessionId: 'fb-s3' })
      assert.match(opened.text, /surv0001:101/)
      assert.deepEqual(getSessionTab(), null) // getSessionTab 在无 callInfo 时读 default 会话
      const remembered = await callInfo.run({ kind: 'dsh', pid: process.pid, session: 'fb-s3' }, () => getSessionTab())
      assert.equal(remembered?.id, 101)
      assert.equal(remembered?.host, 'surv0001')

      // 4. resolveTab('active') 默认不带 profile 前缀
      const activeRead = await callInfo.run({ kind: 'dsh', pid: process.pid, session: 'fb-s4' }, async () => {
        const tid = await resolveTab('active', userTab)
        assert.equal(tid, 31)
        assert.equal(getSessionHost(), 'surv0001')
        return call('text', { tabId: tid }, 5000, true)
      })
      assert.equal(activeRead.text, 'host=surv0001 tab=31')

      // 5. activate / 省略 tab 的 close
      const actRes = await tabsTool.execute({ action: 'activate', tab: 'active' }, { sessionId: 'fb-s5' })
      assert.match(actRes.text, /surv0001:31/)
      const closeRes = await tabsTool.execute({ action: 'close' }, { sessionId: 'fb-s3' })
      assert.match(closeRes.text, /surv0001:101/)
    } finally {
      if (liveHost) await liveHost.close()
      fs.rmSync(fbDir, { recursive: true, force: true })
    }
  })

  await check('跨 Profile 安全：首次传裸数字 tab 自动锁定连通宿主（焦点切换后不串读另一浏览器同号标签），原宿主退出后省略 tab 的 close 严禁误关另一浏览器同号标签', async () => {
    const isoDir = makeDir()
    let mA = null
    let mB = null
    try {
      const sA = WIN ? `\\\\.\\pipe\\dsh-mp-iso-a-${process.pid}-${Date.now()}` : path.join(isoDir, 'h-iso-a.sock')
      const sB = WIN ? `\\\\.\\pipe\\dsh-mp-iso-b-${process.pid}-${Date.now()}` : path.join(isoDir, 'h-iso-b.sock')
      const tA = '121212121212121212121212121212121212121212121212'
      const tB = '343434343434343434343434343434343434343434343434'
      const sameIdTabsA = [{ id: 12, active: true, focused: true, agentWindow: false, title: 'Browser A Tab 12', url: 'https://a.example.com' }]
      const sameIdTabsB = [{ id: 12, active: true, focused: true, agentWindow: false, title: 'Browser B Tab 12', url: 'https://b.example.com' }]
      mA = await startMockHost({ socket: sA, token: tA, name: 'isoA0001', tabs: sameIdTabsA })
      mB = await startMockHost({ socket: sB, token: tB, name: 'isoB0002', tabs: sameIdTabsB })

      const tNow = Date.now()
      writeHostEntry(isoDir, '3001.json', {
        id: 'isoA0001',
        pid: process.pid,
        socket: sA,
        token: tA,
        browser: 'Chrome',
        focusedAt: tNow + 1000, // 初始 A 聚焦
        lastSeenAt: tNow,
        extConnected: true,
      })
      writeHostEntry(isoDir, '3002.json', {
        id: 'isoB0002',
        pid: process.pid,
        socket: sB,
        token: tB,
        browser: 'Edge',
        focusedAt: tNow,
        lastSeenAt: tNow,
        extConnected: true,
      })

      process.env.DSH_BRIDGE_DIR = isoDir
      delete process.env.DSH_BRIDGE_SOCK
      delete process.env.DSH_BRIDGE_TOKEN
      currentTab.clear()
      currentHost.clear()
      const userTab = (list) => list.find((tb) => tb.active && tb.focused) || list.find((tb) => tb.active)
      const tabsTool = buildTabs({ resolveTab: (tab) => resolveTab(tab, userTab), userTab })

      // 1. 首次传裸数字 tab="12" 读取 -> 命中 A 并自动把 tab 12 锁在 isoA0001
      const firstRead = await callInfo.run({ kind: 'dsh', pid: process.pid, session: 'iso-s1' }, async () => {
        const tid = await resolveTab('12', userTab)
        return call('text', { tabId: tid }, 5000, true)
      })
      assert.equal(firstRead.text, 'host=isoA0001 tab=12')

      // 2. 切换焦点到 B（focusedAt 更大），再省略 tab 读取 -> 仍必须读 A 的 tab 12，绝不串到 B！
      writeHostEntry(isoDir, '3002.json', {
        id: 'isoB0002',
        pid: process.pid,
        socket: sB,
        token: tB,
        browser: 'Edge',
        focusedAt: tNow + 90_000,
        lastSeenAt: tNow,
        extConnected: true,
      })
      await new Promise((r) => setTimeout(r, 1100)) // 跨过 1s ENDPOINT_TTL_MS 缓存
      const secondRead = await callInfo.run({ kind: 'dsh', pid: process.pid, session: 'iso-s1' }, async () => {
        const tid = await resolveTab(undefined, userTab)
        return call('text', { tabId: tid }, 5000, true)
      })
      assert.equal(secondRead.text, 'host=isoA0001 tab=12', '切换焦点后省略 tab 仍必须路由到已锁定的 isoA0001')

      // 3. 原宿主 A 退出（既测残留死 socket 也测删掉注册文件）：省略 tab 的 close 必须报错拒绝，绝不能关掉 B 的同号 tab 12！
      await mA.close()
      mA = null
      await assert.rejects(
        tabsTool.execute({ action: 'close' }, { sessionId: 'iso-s1' }),
        /找不到|拒绝|关闭|不存在|连不上|not found|refused|closed/i,
      )
      assert.equal(sameIdTabsB.length, 1, '残留注册文件场景下 B 的同号 tab 12 绝不能被误关')

      fs.rmSync(path.join(isoDir, 'hosts', '3001.json'), { force: true })
      await assert.rejects(
        tabsTool.execute({ action: 'close' }, { sessionId: 'iso-s1' }),
        /找不到|not found/i,
      )
      assert.equal(sameIdTabsB.length, 1, '注册文件移除后 B 的同号 tab 12 同样绝不能被误关')
    } finally {
      if (mA) await mA.close()
      if (mB) await mB.close()
      fs.rmSync(isoDir, { recursive: true, force: true })
    }
  })

  await check('跨 Profile 深度边界：并发慢读与 list 隔离、首次断连零残留、A 消失列 B 后 A 恢复关裸号命中 B、B 的 label 等于 A 的 id 时绝不误关 B', async () => {
    const edgeDir = makeDir()
    const servers = []
    const closeAll = async () => { while (servers.length) { const s = servers.pop(); try { await s() } catch {} } }
    try {
      process.env.DSH_BRIDGE_DIR = edgeDir
      delete process.env.DSH_BRIDGE_SOCK
      delete process.env.DSH_BRIDGE_TOKEN
      const userTab = (list) => list.find((tb) => tb.active && tb.focused) || list.find((tb) => tb.active)
      const tabsTool = buildTabs({ resolveTab: (tab) => resolveTab(tab, userTab), userTab })

      // (a) 首次读取断连：绝不遗留未绑定标签号导致后续省略 tab 误关 B
      const discSockA = WIN ? `\\\\.\\pipe\\dsh-mp-disc-a-${process.pid}-${Date.now()}` : path.join(edgeDir, 'h-disc-a.sock')
      const discSockB = WIN ? `\\\\.\\pipe\\dsh-mp-disc-b-${process.pid}-${Date.now()}` : path.join(edgeDir, 'h-disc-b.sock')
      const discSrvA = net.createServer((sock) => { sock.once('data', () => sock.destroy()) })
      await new Promise((r, rej) => { discSrvA.once('error', rej); discSrvA.listen(discSockA, r) })
      servers.push(() => new Promise((r) => discSrvA.close(r)))
      const tabsB1 = [{ id: 12, active: true, focused: true, agentWindow: false, title: 'B1 Tab 12', url: 'https://b1.test' }]
      const mockB1 = await startMockHost({ socket: discSockB, token: 'b1'.repeat(24), name: 'hostB001', tabs: tabsB1 })
      servers.push(mockB1.close)

      const now1 = Date.now()
      writeHostEntry(edgeDir, '4001.json', { id: 'hostA001', pid: process.pid, socket: discSockA, token: 'a1'.repeat(24), focusedAt: now1 + 5000, lastSeenAt: now1, extConnected: true })
      writeHostEntry(edgeDir, '4002.json', { id: 'hostB001', pid: process.pid, socket: discSockB, token: 'b1'.repeat(24), focusedAt: now1, lastSeenAt: now1, extConnected: true })
      currentTab.clear()
      currentHost.clear()

      await assert.rejects(
        callInfo.run({ kind: 'dsh', pid: process.pid, session: 's-disc' }, async () => {
          const tid = await resolveTab('12', userTab)
          return call('text', { tabId: tid }, 3000, true)
        }),
      )
      fs.rmSync(path.join(edgeDir, 'hosts', '4001.json'), { force: true })
      await new Promise((r) => setTimeout(r, 1050))
      await assert.rejects(
        tabsTool.execute({ action: 'close' }, { sessionId: 's-disc' }),
        /没指定|没有|no tab/i,
      )
      assert.equal(tabsB1.length, 1, '首次读取断连后省略 tab 的 close 绝不能误关 B')

      // (b) 首次慢读取 A 尚未返回，并发 list 抢先命中 B：待定标签按单次调用隔离，绝不被 list 绑到 B 上
      const slowSockA = WIN ? `\\\\.\\pipe\\dsh-mp-slow-a-${process.pid}-${Date.now()}` : path.join(edgeDir, 'h-slow-a.sock')
      let releaseSlowA = null
      const slowSrvA = net.createServer((sock) => {
        let buf = ''
        sock.setEncoding('utf8')
        sock.on('data', (d) => {
          buf += d
          if (!buf.includes('\n')) return
          const req = JSON.parse(buf.split('\n')[0])
          releaseSlowA = () => sock.destroy() // 随后断连或退出
          void req
        })
      })
      await new Promise((r, rej) => { slowSrvA.once('error', rej); slowSrvA.listen(slowSockA, r) })
      servers.push(() => new Promise((r) => slowSrvA.close(r)))
      const now2 = Date.now()
      writeHostEntry(edgeDir, '4001.json', { id: 'hostA002', pid: process.pid, socket: slowSockA, token: 'a2'.repeat(24), focusedAt: now2 + 5000, lastSeenAt: now2, extConnected: true })
      writeHostEntry(edgeDir, '4002.json', { id: 'hostB001', pid: process.pid, socket: discSockB, token: 'b1'.repeat(24), focusedAt: now2, lastSeenAt: now2, extConnected: true })
      currentTab.clear()
      currentHost.clear()
      await new Promise((r) => setTimeout(r, 1050))

      const slowReadPromise = callInfo.run({ kind: 'dsh', pid: process.pid, session: 's-race' }, async () => {
        const tid = await resolveTab('12', userTab)
        return call('text', { tabId: tid }, 5000, true)
      })
      for (let i = 0; i < 30 && !releaseSlowA; i++) await new Promise((r) => setTimeout(r, 20))
      // 并发期间焦点切到 B 并跑 list
      writeHostEntry(edgeDir, '4002.json', { id: 'hostB001', pid: process.pid, socket: discSockB, token: 'b1'.repeat(24), focusedAt: now2 + 99_000, lastSeenAt: now2, extConnected: true })
      await new Promise((r) => setTimeout(r, 1050))
      await tabsTool.execute({ action: 'list' }, { sessionId: 's-race' })
      // 此时慢读仍在途或断连，省略 tab 的 close 必须拒绝（无已提交 tab），绝不误关 B
      await assert.rejects(tabsTool.execute({ action: 'close' }, { sessionId: 's-race' }), /没指定|没有|no tab/i)
      releaseSlowA?.()
      await assert.rejects(slowReadPromise)
      assert.equal(tabsB1.length, 1, '并发慢读与 list 竞争下 B 的同号 tab 12 绝不能被误关')

      // (c) A 注册消失后 list 列出 B，随后 A 恢复上线（且 focusedAt 更新）：关闭刚才列表里的裸数字 "12" 必须关 B，不能误关 A；同时 B 的 label 与 A 的 id 同名时 A 退出后绝不误关 B
      const liveSockA3 = WIN ? `\\\\.\\pipe\\dsh-mp-a3-${process.pid}-${Date.now()}` : path.join(edgeDir, 'h-a3.sock')
      const tabsA3 = [{ id: 12, active: true, focused: true, agentWindow: false, title: 'A3 Tab 12', url: 'https://a3.test' }]
      const mockA3 = await startMockHost({ socket: liveSockA3, token: 'a3'.repeat(24), name: 'hostA003', tabs: tabsA3 })
      servers.push(mockA3.close)
      const now3 = Date.now()
      writeHostEntry(edgeDir, '4001.json', { id: 'hostA003', pid: process.pid, socket: liveSockA3, token: 'a3'.repeat(24), focusedAt: now3 + 5000, lastSeenAt: now3, extConnected: true })
      writeHostEntry(edgeDir, '4002.json', { id: 'hostB001', pid: process.pid, socket: discSockB, token: 'b1'.repeat(24), label: 'hostA003', focusedAt: now3, lastSeenAt: now3, extConnected: true })
      currentTab.clear()
      currentHost.clear()
      await new Promise((r) => setTimeout(r, 1050))

      // 先在 A 上读 tab 12 绑定会话到 hostA003
      await callInfo.run({ kind: 'dsh', pid: process.pid, session: 's-recover' }, async () => {
        const tid = await resolveTab('12', userTab)
        return call('text', { tabId: tid }, 3000, true)
      })
      // 测试同名 label 防护：A 注册消失时（B 的 label === 'hostA003'！），省略 tab 的 close 仍必须拒绝，绝不能因 label 撞名误关 B！
      fs.rmSync(path.join(edgeDir, 'hosts', '4001.json'), { force: true })
      await new Promise((r) => setTimeout(r, 1050))
      await assert.rejects(
        tabsTool.execute({ action: 'close' }, { sessionId: 's-recover' }),
        /找不到|not found/i,
      )
      assert.equal(tabsB1.length, 1, 'B 的 label 与 A 的 id 同名时，A 退出后绝不能误关 B')

      // 现在用户在 s-recover 上跑 list（此时只剩 B 在线 -> 列出 B 的 tab 12），随后 A 重新恢复注册且 focusedAt 更高；用户接着关列表里的裸号 "12" 必须关 B 而不是误关 A！
      await tabsTool.execute({ action: 'list' }, { sessionId: 's-recover' })
      writeHostEntry(edgeDir, '4001.json', { id: 'hostA003', pid: process.pid, socket: liveSockA3, token: 'a3'.repeat(24), focusedAt: now3 + 199_000, lastSeenAt: Date.now(), extConnected: true })
      await new Promise((r) => setTimeout(r, 1050))
      await tabsTool.execute({ action: 'close', tab: '12' }, { sessionId: 's-recover' })
      assert.equal(tabsA3.length, 1, 'A 恢复后关闭 B 列表里的裸号 12 绝不能误关 A')
      assert.equal(tabsB1.length, 0, '关闭操作应准确落在刚刚 list 出来的 B 上')
    } finally {
      await closeAll()
      fs.rmSync(edgeDir, { recursive: true, force: true })
    }
  })

  await check('跨 Profile 终审防线：慢读晚归不覆盖并发 list、已知宿主 ID 不匹配同名 label、无 ID legacy 遗留标签不跨入多宿主 B', async () => {
    const dSlow = makeDir()
    const dLabel = makeDir()
    const dLegacy = makeDir()
    const closers = []
    const addCloser = (fn) => {
      let done = false
      const close = async () => {
        if (done) return
        done = true
        await fn()
      }
      closers.push(close)
      return close
    }
    const closeAll = async () => {
      while (closers.length) {
        const close = closers.pop()
        try { await close() } catch {}
      }
    }
    try {
      const userTab = (list) => list.find((tb) => tb.active && tb.focused) || list.find((tb) => tb.active)
      const tabsTool = buildTabs({ resolveTab: (tab) => resolveTab(tab, userTab), userTab })

      // (1) A 慢读裸号 12 在途时焦点切到 B 并 list 绑定 B，随后 A 慢读成功晚归：不得覆盖 B 的会话绑定
      {
        const sockA = WIN ? `\\\\.\\pipe\\dsh-mp-t17-slow-a-${process.pid}-${Date.now()}` : path.join(dSlow, 'h-slow-a.sock')
        const sockB = WIN ? `\\\\.\\pipe\\dsh-mp-t17-slow-b-${process.pid}-${Date.now()}` : path.join(dSlow, 'h-slow-b.sock')
        const tokA = 'a7'.repeat(24)
        const tokB = 'b7'.repeat(24)
        const tabsA = [{ id: 12, active: true, focused: true, agentWindow: false, title: 'T17 Slow A Tab 12', url: 'https://t17-slow-a.test' }]
        const tabsB = [{ id: 12, active: true, focused: true, agentWindow: false, title: 'T17 Slow B Tab 12', url: 'https://t17-slow-b.test' }]
        const seenA = []
        const conns = new Set()
        let holdA = null
        const srvA = net.createServer((sock) => {
          conns.add(sock)
          sock.on('close', () => conns.delete(sock))
          let buf = ''
          sock.setEncoding('utf8')
          sock.on('data', (d) => {
            buf += d
            const idx = buf.indexOf('\n')
            if (idx < 0) return
            const req = JSON.parse(buf.slice(0, idx))
            seenA.push(req)
            const reply = (body) => { try { sock.end(JSON.stringify({ id: req.id, ...body }) + '\n') } catch {} }
            if (req.op === 'text') {
              holdA = () => reply({ ok: true, result: { text: `host=hostA701 tab=${req.args.tabId}` } })
              return
            }
            if (req.op === 'close') {
              const i = tabsA.findIndex((tb) => tb.id === req.args.tabId)
              if (i >= 0) tabsA.splice(i, 1)
              return reply({ ok: true, result: { closed: req.args.tabId } })
            }
            if (req.op === 'tabs') return reply({ ok: true, result: tabsA })
            reply({ ok: true, result: { pid: process.pid, extConnected: true, socket: sockA, instanceId: 'hostA701' } })
          })
        })
        await new Promise((r, rej) => { srvA.once('error', rej); srvA.listen(sockA, r) })
        addCloser(async () => {
          for (const sock of conns) { try { sock.destroy() } catch {} }
          await new Promise((r) => srvA.close(r))
        })
        const mockB = await startMockHost({ socket: sockB, token: tokB, name: 'hostB702', tabs: tabsB })
        addCloser(mockB.close)

        const tNow = Date.now()
        writeHostEntry(dSlow, '7001.json', {
          id: 'hostA701', pid: process.pid, socket: sockA, token: tokA, browser: 'Chrome', label: 'SlowA',
          focusedAt: tNow + 5000, lastSeenAt: tNow, extConnected: true,
        })
        writeHostEntry(dSlow, '7002.json', {
          id: 'hostB702', pid: process.pid, socket: sockB, token: tokB, browser: 'Edge', label: 'SlowB',
          focusedAt: tNow, lastSeenAt: tNow, extConnected: true,
        })

        process.env.DSH_BRIDGE_DIR = dSlow
        delete process.env.DSH_BRIDGE_SOCK
        delete process.env.DSH_BRIDGE_TOKEN
        currentTab.clear()
        currentHost.clear()

        const slowRead = callInfo.run({ kind: 'dsh', pid: process.pid, session: 't17-slow' }, async () => {
          const tid = await resolveTab('12', userTab)
          return call('text', { tabId: tid }, 8000, true)
        })
        for (let i = 0; i < 50 && !holdA; i++) await new Promise((r) => setTimeout(r, 20))
        assert.ok(holdA, 'A 的慢读请求应在途等待返回')

        // 焦点切到 B 并完成 list -> 会话绑定到 B
        writeHostEntry(dSlow, '7002.json', {
          id: 'hostB702', pid: process.pid, socket: sockB, token: tokB, browser: 'Edge', label: 'SlowB',
          focusedAt: tNow + 99_000, lastSeenAt: tNow, extConnected: true,
        })
        await new Promise((r) => setTimeout(r, 1050))
        const listB = await tabsTool.execute({ action: 'list' }, { sessionId: 't17-slow' })
        assert.match(listB.text, /hostB702:12/)

        // A 慢读成功晚归：代次已变，不得覆盖 B 的会话绑定
        holdA()
        const lateRead = await slowRead
        assert.equal(lateRead.text, 'host=hostA701 tab=12')

        await tabsTool.execute({ action: 'close', tab: '12' }, { sessionId: 't17-slow' })
        assert.equal(tabsB.length, 0, 'close({ tab: "12" }) 必须关闭 B 的 12')
        assert.equal(tabsA.length, 1, 'A 的 12 绝不能被误关')
        assert.equal(seenA.filter((r) => r.op === 'close').length, 0, 'A 绝不应收到 close 请求')
      }

      // (2) A（id hostA901）被扫描列出后退出删除注册文件，B 的 label 恰好为 hostA901：hostA901:12 必须报找不到宿主
      {
        const sockA = WIN ? `\\\\.\\pipe\\dsh-mp-t17-lab-a-${process.pid}-${Date.now()}` : path.join(dLabel, 'h-lab-a.sock')
        const sockB = WIN ? `\\\\.\\pipe\\dsh-mp-t17-lab-b-${process.pid}-${Date.now()}` : path.join(dLabel, 'h-lab-b.sock')
        const tokA = 'a8'.repeat(24)
        const tokB = 'b8'.repeat(24)
        const tabsA = [{ id: 12, active: true, focused: true, agentWindow: false, title: 'T17 Label A Tab 12', url: 'https://t17-label-a.test' }]
        const tabsB = [{ id: 12, active: true, focused: true, agentWindow: false, title: 'T17 Label B Tab 12', url: 'https://t17-label-b.test' }]
        const mockA = await startMockHost({ socket: sockA, token: tokA, name: 'hostA901', tabs: tabsA })
        const closeA = addCloser(mockA.close)
        const mockB = await startMockHost({ socket: sockB, token: tokB, name: 'hostB902', tabs: tabsB })
        addCloser(mockB.close)

        const tNow = Date.now()
        writeHostEntry(dLabel, '7101.json', {
          id: 'hostA901', pid: process.pid, socket: sockA, token: tokA, browser: 'Chrome', label: 'WorkA',
          focusedAt: tNow + 5000, lastSeenAt: tNow, extConnected: true,
        })
        writeHostEntry(dLabel, '7102.json', {
          id: 'hostB902', pid: process.pid, socket: sockB, token: tokB, browser: 'Edge', label: 'Other',
          focusedAt: tNow, lastSeenAt: tNow, extConnected: true,
        })

        process.env.DSH_BRIDGE_DIR = dLabel
        delete process.env.DSH_BRIDGE_SOCK
        delete process.env.DSH_BRIDGE_TOKEN
        currentTab.clear()
        currentHost.clear()

        // A 曾被扫描/列出
        const seed = await tabsTool.execute({ action: 'list' }, { sessionId: 't17-label-seed' })
        assert.match(seed.text, /hostA901:12/)

        // A 退出并删掉注册文件；B 的 label 恰好撞成 A 的 id
        await closeA()
        fs.rmSync(path.join(dLabel, 'hosts', '7101.json'), { force: true })
        writeHostEntry(dLabel, '7102.json', {
          id: 'hostB902', pid: process.pid, socket: sockB, token: tokB, browser: 'Edge', label: 'hostA901',
          focusedAt: tNow + 99_000, lastSeenAt: tNow, extConnected: true,
        })
        await new Promise((r) => setTimeout(r, 1050))

        const seenBefore = mockB.seen.length
        await assert.rejects(
          tabsTool.execute({ action: 'close', tab: 'hostA901:12' }, { sessionId: 't17-label' }),
          /找不到|not found/i,
        )
        assert.equal(tabsB.length, 1, 'B 的 12 绝不能被误关')
        assert.equal(mockB.seen.slice(seenBefore).filter((r) => r.op === 'close').length, 0, 'B 不应收到 close 请求')
      }

      // (3) 无 ID legacy 宿主记住标签 77，切到同目录多宿主 B（也有 77）后旧遗留标签不得跨入 B
      {
        const legSock = WIN ? `\\\\.\\pipe\\dsh-mp-t17-legacy-${process.pid}-${Date.now()}` : path.join(dLegacy, 'dsh-bridge.sock')
        const legTok = 'c7'.repeat(24)
        fs.writeFileSync(path.join(dLegacy, 'dsh-bridge.token'), WIN ? `${legTok}\n${legSock}\n` : `${legTok}\n`, { mode: 0o600 })
        const legTabs = [{ id: 77, active: true, focused: true, agentWindow: false, title: 'T17 Legacy Tab 77', url: 'https://t17-legacy.test' }]
        const legMock = await startMockHost({ socket: legSock, token: legTok, name: 'legacy77', tabs: legTabs })
        const closeLegacy = addCloser(legMock.close)

        process.env.DSH_BRIDGE_DIR = dLegacy
        delete process.env.DSH_BRIDGE_SOCK
        delete process.env.DSH_BRIDGE_TOKEN
        currentTab.clear()
        currentHost.clear()

        const legRead = await callInfo.run({ kind: 'dsh', pid: process.pid, session: 't17-legacy' }, async () => {
          const tid = await resolveTab('77', userTab)
          assert.equal(tid, 77)
          return call('text', { tabId: tid }, 5000, true)
        })
        assert.equal(legRead.text, 'host=legacy77 tab=77')
        const legBound = callInfo.run({ kind: 'dsh', pid: process.pid, session: 't17-legacy' }, () => getSessionTab())
        assert.deepEqual(legBound, { id: 77, host: null, legacyOnly: true, legacyToken: legTok })

        // 关闭 legacy 宿主，并在同目录 hosts/ 下启动带 ID 的宿主 B（也有标签 77）
        await closeLegacy()
        if (!WIN) fs.rmSync(legSock, { force: true })
        const sockB = WIN ? `\\\\.\\pipe\\dsh-mp-t17-leg-b-${process.pid}-${Date.now()}` : path.join(dLegacy, 'h-leg-b.sock')
        const tokB = 'd7'.repeat(24)
        const tabsB = [{ id: 77, active: true, focused: true, agentWindow: false, title: 'T17 B Tab 77', url: 'https://t17-b.test' }]
        const mockB = await startMockHost({ socket: sockB, token: tokB, name: 'hostB703', tabs: tabsB })
        addCloser(mockB.close)
        const tNow = Date.now()
        writeHostEntry(dLegacy, '7201.json', {
          id: 'hostB703', pid: process.pid, socket: sockB, token: tokB, browser: 'Chrome', label: 'Bee',
          focusedAt: tNow, lastSeenAt: tNow, extConnected: true,
        })

        // ① 直接省略 tab close：只按 legacy 旧入口尝试并连接失败拒绝，绝不跨入 B
        await assert.rejects(
          tabsTool.execute({ action: 'close' }, { sessionId: 't17-legacy' }),
          /没在跑|找不到|连不上|not found|refused/i,
        )
        assert.equal(tabsB.length, 1, '① B 的 77 必须还在')
        assert.equal(mockB.seen.filter((r) => r.op === 'close').length, 0, '① B 不应收到 close 请求')

        // ② list 切到 B 后旧 77 已被 syncDiscoveryHost 清除，再省略 tab close 报未指定标签
        const listB = await tabsTool.execute({ action: 'list' }, { sessionId: 't17-legacy' })
        assert.match(listB.text, /T17 B Tab 77/)
        assert.equal(callInfo.run({ kind: 'dsh', pid: process.pid, session: 't17-legacy' }, () => getSessionTab()), null)
        await assert.rejects(
          tabsTool.execute({ action: 'close' }, { sessionId: 't17-legacy' }),
          /没指定|没有|no tab/i,
        )
        assert.equal(tabsB.length, 1, '② B 的 77 必须还在')
        assert.equal(mockB.seen.filter((r) => r.op === 'close').length, 0, '② B 不应收到 close 请求')
      }
    } finally {
      await closeAll()
      fs.rmSync(dSlow, { recursive: true, force: true })
      fs.rmSync(dLabel, { recursive: true, force: true })
      fs.rmSync(dLegacy, { recursive: true, force: true })
    }
  })

  await check('第18项：active/list/find 慢归宿代次、legacy 接管校验、profile 越界拒绝与 cb 八位宿主 ID 严格匹配', async () => {
    const dirs18 = []
    const closers = []
    const track = (fn) => {
      let done = false
      const close = async () => {
        if (done) return
        done = true
        await fn()
      }
      closers.push(close)
      return close
    }
    const closeAll = async () => {
      while (closers.length) {
        const close = closers.pop()
        try { await close() } catch {}
      }
    }
    const make18Dir = () => {
      const d = makeDir()
      dirs18.push(d)
      return d
    }
    const setBridgeDir = (d) => {
      process.env.DSH_BRIDGE_DIR = d
      delete process.env.DSH_BRIDGE_SOCK
      delete process.env.DSH_BRIDGE_TOKEN
      currentTab.clear()
      currentHost.clear()
    }
    const userTab = (list) => list.find((tb) => tb.active && tb.focused) || list.find((tb) => tb.active)
    const tabsTool = buildTabs({ resolveTab: (tab) => resolveTab(tab, userTab), userTab })
    const writeLegacyToken = (d, tok, sock) => {
      const file = path.join(d, 'dsh-bridge.token')
      fs.writeFileSync(file, WIN ? `${tok}\n${sock}\n` : `${tok}\n`, { mode: 0o600 })
      if (!WIN) fs.chmodSync(file, 0o600)
    }
    const startLegacyOpen77 = async ({ socket, token, name }) => {
      const tabs = []
      const mock = await startMockHost({
        socket, token, name, tabs,
        onRequest: (req) => {
          if (req.op !== 'open') return undefined
          tabs.push({ id: 77, active: true, focused: true, agentWindow: true, title: `${name} Tab 77`, url: req.args.url })
          return { tabId: 77, url: req.args.url, window: 'agent' }
        },
      })
      return { mock, tabs, close: track(mock.close) }
    }

    try {
      // (1) A 的 resolveTab('active') 慢查 tabs 在途时，焦点切到 B 并 list 绑定 B；A 晚归不得覆盖 B 绑定
      {
        const dActive = make18Dir()
        const sockA = WIN ? `\\\\.\\pipe\\dsh-mp-t18-act-a-${process.pid}-${Date.now()}` : path.join(dActive, 'h-act-a.sock')
        const sockB = WIN ? `\\\\.\\pipe\\dsh-mp-t18-act-b-${process.pid}-${Date.now()}` : path.join(dActive, 'h-act-b.sock')
        const tokA = 'a9'.repeat(24)
        const tokB = 'b9'.repeat(24)
        const tabsA = [{ id: 12, active: true, focused: true, agentWindow: false, title: 'T18 Active A Tab 12', url: 'https://t18-active-a.test' }]
        const tabsB = [{ id: 12, active: true, focused: true, agentWindow: false, title: 'T18 Active B Tab 12', url: 'https://t18-active-b.test' }]
        const seenA = []
        const conns = new Set()
        let holdTabsA = null
        const srvA = net.createServer((sock) => {
          conns.add(sock)
          sock.on('close', () => conns.delete(sock))
          let buf = ''
          sock.setEncoding('utf8')
          sock.on('data', (d) => {
            buf += d
            const idx = buf.indexOf('\n')
            if (idx < 0) return
            const req = JSON.parse(buf.slice(0, idx))
            seenA.push(req)
            const reply = (body) => { try { sock.end(JSON.stringify({ id: req.id, ...body }) + '\n') } catch {} }
            if (req.op === 'tabs') {
              holdTabsA = () => reply({ ok: true, result: tabsA })
              return
            }
            if (req.op === 'close') {
              const i = tabsA.findIndex((tb) => tb.id === req.args.tabId)
              if (i >= 0) tabsA.splice(i, 1)
              return reply({ ok: true, result: { closed: req.args.tabId } })
            }
            if (req.op === 'text') return reply({ ok: true, result: { text: `host=hostA810 tab=${req.args.tabId}` } })
            reply({ ok: true, result: { pid: process.pid, extConnected: true, socket: sockA, instanceId: 'hostA810' } })
          })
        })
        await new Promise((r, rej) => { srvA.once('error', rej); srvA.listen(sockA, r) })
        track(async () => {
          for (const sock of conns) { try { sock.destroy() } catch {} }
          await new Promise((r) => srvA.close(r))
        })
        const mockB = await startMockHost({ socket: sockB, token: tokB, name: 'hostB820', tabs: tabsB })
        track(mockB.close)

        const tNow = Date.now()
        writeHostEntry(dActive, '8101.json', {
          id: 'hostA810', pid: process.pid, socket: sockA, token: tokA, browser: 'Chrome', label: 'ActA',
          focusedAt: tNow + 5000, lastSeenAt: tNow, extConnected: true,
        })
        writeHostEntry(dActive, '8102.json', {
          id: 'hostB820', pid: process.pid, socket: sockB, token: tokB, browser: 'Edge', label: 'ActB',
          focusedAt: tNow, lastSeenAt: tNow, extConnected: true,
        })
        setBridgeDir(dActive)

        const slowActive = callInfo.run({ kind: 'dsh', pid: process.pid, session: 't18-active' }, async () => resolveTab('active', userTab))
        for (let i = 0; i < 50 && !holdTabsA; i++) await new Promise((r) => setTimeout(r, 20))
        assert.ok(holdTabsA, 'A 的 active 慢查 tabs 应在途等待返回')

        writeHostEntry(dActive, '8102.json', {
          id: 'hostB820', pid: process.pid, socket: sockB, token: tokB, browser: 'Edge', label: 'ActB',
          focusedAt: tNow + 99_000, lastSeenAt: tNow, extConnected: true,
        })
        await new Promise((r) => setTimeout(r, 1050))
        const listB = await tabsTool.execute({ action: 'list' }, { sessionId: 't18-active' })
        assert.match(listB.text, /hostB820:12/)

        holdTabsA()
        const lateActiveId = await slowActive
        assert.equal(lateActiveId, 12)
        const hostAfterActive = callInfo.run({ kind: 'dsh', pid: process.pid, session: 't18-active' }, () => getSessionHost())
        assert.equal(hostAfterActive, 'hostB820', 'A 的 active 慢读晚归绝不能覆盖 B 的会话宿主绑定')
        const tabAfterActive = callInfo.run({ kind: 'dsh', pid: process.pid, session: 't18-active' }, () => getSessionTab())
        assert.equal(tabAfterActive, null, 'A 的 active 慢读晚归绝不能替会话记住 A 的标签')

        await tabsTool.execute({ action: 'close', tab: '12' }, { sessionId: 't18-active' })
        assert.equal(tabsB.length, 0, 'close({ tab: "12" }) 必须关闭 B 的 12')
        assert.equal(tabsA.length, 1, 'A 的 12 绝不能被误关')
        assert.equal(seenA.filter((r) => r.op === 'close').length, 0, 'A 不应收到 close 请求')
      }

      // (2) B 接管旧 dsh-bridge.sock / dsh-bridge.token 后，拒绝复用旧 legacy 标签 77
      {
        const dTake = make18Dir()
        const legSock = WIN ? `\\\\.\\pipe\\dsh-mp-t18-take-leg-${process.pid}-${Date.now()}` : path.join(dTake, 'dsh-bridge.sock')
        const sockB = WIN ? `\\\\.\\pipe\\dsh-mp-t18-take-b-${process.pid}-${Date.now()}` : path.join(dTake, 'h-take-b.sock')
        const tokOld = 'c9'.repeat(24)
        const tokB = 'd9'.repeat(24)
        writeLegacyToken(dTake, tokOld, legSock)
        const legacy = await startLegacyOpen77({ socket: legSock, token: tokOld, name: 'legacyTake' })
        setBridgeDir(dTake)

        const opened = await tabsTool.execute({ action: 'open', url: 'https://t18-take.test', observe: 'none' }, { sessionId: 't18-take' })
        assert.match(opened.text, /77/)
        const takeBound = callInfo.run({ kind: 'dsh', pid: process.pid, session: 't18-take' }, () => getSessionTab())
        assert.deepEqual(takeBound, { id: 77, host: null, legacyOnly: true, legacyToken: tokOld })

        await legacy.close()
        if (!WIN) fs.rmSync(legSock, { force: true })

        const tabsB = [{ id: 77, active: true, focused: true, agentWindow: false, title: 'T18 Take B Tab 77', url: 'https://t18-take-b.test' }]
        const mockB = await startMockHost({ socket: sockB, token: tokB, name: 'hostB830', tabs: tabsB })
        track(mockB.close)
        const mockBTake = await startMockHost({ socket: legSock, token: tokB, name: 'hostB830', tabs: tabsB })
        track(mockBTake.close)
        writeLegacyToken(dTake, tokB, legSock)
        const tNow = Date.now()
        writeHostEntry(dTake, 'b.json', {
          id: 'hostB830', pid: process.pid, socket: sockB, token: tokB, extId: STORE_EXT_IDS[0], extVersion: '2.0.0',
          browser: 'Chrome', label: 'Bee', startedAt: tNow - 1000, lastSeenAt: tNow, focusedAt: tNow, extConnected: true,
        })

        await assert.rejects(
          tabsTool.execute({ action: 'close' }, { sessionId: 't18-take' }),
          /找不到|not found|No matching/i,
        )
        assert.equal(tabsB.length, 1, 'B 接管旧 socket/token 后，旧 legacy 标签 77 绝不能误关 B 的 77')
        assert.equal(mockB.seen.filter((r) => r.op === 'close').length, 0, 'B 不应收到 close 请求')
        assert.equal(mockBTake.seen.filter((r) => r.op === 'close').length, 0, '接管 dsh-bridge.sock 的 B 不应收到 close 请求')
      }

      // (3) legacy 遗留标签遇 close({ profile: 'Edge' }) 或 list({ profile: 'Edge' }) 后 close({}) 均拒绝误关 B
      {
        const dProf = make18Dir()
        const legSock = WIN ? `\\\\.\\pipe\\dsh-mp-t18-prof-leg-${process.pid}-${Date.now()}` : path.join(dProf, 'dsh-bridge.sock')
        const sockB = WIN ? `\\\\.\\pipe\\dsh-mp-t18-prof-b-${process.pid}-${Date.now()}` : path.join(dProf, 'h-prof-b.sock')
        const tokOld = 'e9'.repeat(24)
        const tokB = 'f9'.repeat(24)
        writeLegacyToken(dProf, tokOld, legSock)
        const legacy = await startLegacyOpen77({ socket: legSock, token: tokOld, name: 'legacyProf' })
        setBridgeDir(dProf)

        const opened = await tabsTool.execute({ action: 'open', url: 'https://t18-prof.test', observe: 'none' }, { sessionId: 't18-prof' })
        assert.match(opened.text, /77/)
        const profBound = callInfo.run({ kind: 'dsh', pid: process.pid, session: 't18-prof' }, () => getSessionTab())
        assert.deepEqual(profBound, { id: 77, host: null, legacyOnly: true, legacyToken: tokOld })

        const tabsB = [{ id: 77, active: true, focused: true, agentWindow: false, title: 'T18 Prof B Tab 77', url: 'https://t18-prof-b.test' }]
        const mockB = await startMockHost({ socket: sockB, token: tokB, name: 'hostB840', tabs: tabsB })
        track(mockB.close)
        const tNow = Date.now()
        writeHostEntry(dProf, 'b.json', {
          id: 'hostB840', pid: process.pid, socket: sockB, token: tokB, extId: STORE_EXT_IDS[0], extVersion: '2.0.0',
          browser: 'Edge', label: 'Edge', startedAt: tNow - 1000, lastSeenAt: tNow, focusedAt: tNow, extConnected: true,
        })

        await assert.rejects(
          tabsTool.execute({ action: 'close', profile: 'Edge' }, { sessionId: 't18-prof' }),
          /请明确传入 tab 参数/,
        )
        assert.equal(tabsB.length, 1, '① close({ profile: "Edge" }) 拒绝后 B 的 77 必须仍在')
        assert.equal(mockB.seen.filter((r) => r.op === 'close').length, 0, '① B 不应收到 close 请求')

        const listB = await tabsTool.execute({ action: 'list', profile: 'Edge' }, { sessionId: 't18-prof' })
        assert.match(listB.text, /T18 Prof B Tab 77/)
        assert.equal(callInfo.run({ kind: 'dsh', pid: process.pid, session: 't18-prof' }, () => getSessionTab()), null, 'list({ profile: "Edge" }) 应清除旧 legacy 标签')
        await assert.rejects(
          tabsTool.execute({ action: 'close' }, { sessionId: 't18-prof' }),
          /没指定|没有|no tab/i,
        )
        assert.equal(tabsB.length, 1, '② list({ profile: "Edge" }) 后 close({}) 拒绝，B 的 77 必须仍在')
        assert.equal(mockB.seen.filter((r) => r.op === 'close').length, 0, '② B 不应收到 close 请求')
        await legacy.close()
      }

      // (4) cb CLI 八位已退出宿主 ID 不匹配同名 label
      {
        const dCb = make18Dir()
        const sockB = WIN ? `\\\\.\\pipe\\dsh-mp-t18-cb-b-${process.pid}-${Date.now()}` : path.join(dCb, 'h-cb-b.sock')
        const tokB = 'ab'.repeat(24)
        const tabsCb = [{ id: 12, active: true, focused: true, agentWindow: false, title: 'T18 CB B Tab 12', url: 'https://t18-cb-b.test' }]
        const mockB = await startMockHost({ socket: sockB, token: tokB, name: 'e5f60708', tabs: tabsCb })
        track(mockB.close)
        const tNow = Date.now()
        writeHostEntry(dCb, 'cb.json', {
          id: 'e5f60708', pid: process.pid, socket: sockB, token: tokB, extId: STORE_EXT_IDS[0], extVersion: '2.0.0',
          browser: 'Chrome', label: 'a1b2c3d4', startedAt: tNow - 1000, lastSeenAt: tNow, focusedAt: tNow, extConnected: true,
        })
        const cbEnv = { ...process.env, DSH_BRIDGE_DIR: dCb }
        delete cbEnv.DSH_BRIDGE_SOCK
        delete cbEnv.DSH_BRIDGE_TOKEN
        for (const args of [['close', 'a1b2c3d4:12'], ['--host', 'a1b2c3d4', 'close', '12']]) {
          let failed = null
          try {
            await exec(process.execPath, [CB, ...args], { env: cbEnv, timeout: 15000 })
          } catch (e) {
            failed = e
          }
          assert.ok(failed, `cb ${args.join(' ')} 必须非 0 退出`)
          assert.notEqual(failed.code, 0)
          assert.match(String(failed.stderr || failed.message), /找不到匹配的宿主/)
        }
        assert.equal(tabsCb.length, 1, 'cb 八位已退出宿主 ID 绝不能按 label 误匹配 B、误关 B 的 12')
        assert.equal(mockB.seen.filter((r) => r.op === 'close').length, 0, 'B 不应收到 close 请求')
      }
    } finally {
      await closeAll()
      for (const d of dirs18) fs.rmSync(d, { recursive: true, force: true })
    }
  })
  await check('第19项：Chrome 刚打开就用，宿主从临时编号 pid-N 换成正式编号，调用和会话标签页都不丢；换了宿主不认亲', async () => {
    const dirs = []
    const closers = []
    const savedDir = process.env.DSH_BRIDGE_DIR
    const tabsTool = buildTabs({ resolveTab, userTab: (tabs) => tabs.find((tb) => tb.active) })
    const tempId = `pid-${process.pid}`
    const setup = async (name, realId, token, { renameOn } = {}) => {
      const d = makeDir()
      dirs.push(d)
      const socket = WIN ? `\\\\.\\pipe\\dsh-mp-t19-${name}-${process.pid}-${Date.now()}` : path.join(d, 'h.sock')
      const entry = (id) => {
        const now = Date.now()
        writeHostEntry(d, 'h.json', {
          id, pid: process.pid, socket, token, extId: '', extVersion: '', browser: 'Chrome', label: '',
          startedAt: now - 1000, lastSeenAt: now, focusedAt: 0, extConnected: true,
        })
      }
      const tabs = [{ id: 100, active: true, focused: true, title: 'User', url: 'https://user.test' }]
      entry(tempId)
      const mock = await startMockHost({
        socket, token, name, tabs,
        onRequest: (req) => { if (req.op === renameOn) entry(realId); return undefined },
      })
      closers.push(mock.close)
      process.env.DSH_BRIDGE_DIR = d
      return { tabs, mock, rename: () => entry(realId) }
    }
    const run = (session, args) => tabsTool.execute({ observe: 'none', ...args }, { sessionId: session })
    try {
      // (1) 一次 open 里先问版本、再开页：中间换了编号（CI 上 Mac 实测撞到的就是这个）
      const a = await setup('t19a', 'aa19aa19', '1a'.repeat(24), { renameOn: 'version' })
      await run('t19-a', { action: 'open', url: 'https://t19-a.test' })
      assert.ok(a.mock.seen.some((r) => r.op === 'version') && a.tabs.some((tb) => tb.id === 101), '换编号后 open 要照样开出来')
      await run('t19-a', { action: 'close' })
      assert.ok(!a.tabs.some((tb) => tb.id === 101), '省略 tab 关的是自己刚开的页')

      // (2) 开页时还是临时编号，之后才换：会话记着的标签页还认得，列一次标签页也不丢
      const b = await setup('t19b', 'bb19bb19', '1b'.repeat(24))
      await run('t19-b', { action: 'open', url: 'https://t19-b.test' })
      b.rename()
      await new Promise((r) => setTimeout(r, 1100))   // 等端点缓存过期
      const bound = callInfo.run({ kind: 'dsh', pid: process.pid, session: 't19-b' }, () => { scanHosts(); return getSessionTab() })
      assert.equal(bound.host, 'bb19bb19', '会话绑定翻译成正式编号')
      await run('t19-b', { action: 'list' })
      await run('t19-b', { action: 'close', profile: 'bb19bb19' })
      assert.ok(!b.tabs.some((tb) => tb.id === 101) && b.tabs.some((tb) => tb.id === 100))
      assert.equal(resolveHost({ host: tempId }).id, 'bb19bb19', '模型带着旧的 pid-N:标签页 回来也认得')

      // (3) 原来那个宿主没了，换上来的是另一个（token 不同）：临时编号不能认到它头上
      const c = await setup('t19c', 'cc19cc19', '1c'.repeat(24))
      await run('t19-c', { action: 'open', url: 'https://t19-c.test' })
      const other = await setup('t19d', 'dd19dd19', '1d'.repeat(24))
      other.tabs.push({ id: 101, active: false, title: 'Other', url: 'https://other.test' })
      other.rename()   // 插件从没见过它的临时编号，一露面就是正式编号
      await new Promise((r) => setTimeout(r, 1100))
      await assert.rejects(run('t19-c', { action: 'close' }), /找不到/)
      assert.ok(other.tabs.some((tb) => tb.id === 101) && c.tabs.some((tb) => tb.id === 101), '另一个浏览器的同号标签页不能被误关')
    } finally {
      if (savedDir === undefined) delete process.env.DSH_BRIDGE_DIR
      else process.env.DSH_BRIDGE_DIR = savedDir
      for (const close of closers) await close()
      for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
    }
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

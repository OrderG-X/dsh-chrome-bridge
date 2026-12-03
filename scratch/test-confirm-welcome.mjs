/**
 * 受保护网站二次确认 + 首次安装欢迎页（sw/confirm.js、sw/welcome.js、sw/popup-api.js 里的接口）。
 * 用假的 chrome 和假的操作（只记下跑没跑，不碰调试器），走真的 dispatch 前置闸门：
 *   ① 默认空清单：什么都不拦、不弹窗
 *   ② 弹窗里加 bank.example.com / *.pay.example 后命中就弹确认窗（同一处并发只弹一个）；放行后 15 分钟内不再问
 *   ③ 离开那个 origin、暂停、解绑（detach / 用户放开）、标签页关掉：放行立刻作废
 *   ④ 拒绝、超时、关窗：操作被挡下，报 USER_DENIED_SENSITIVE；刚拒绝过的同一处不连着弹
 *   ⑤ 伪造：网页 / 弹窗页当标签页打开 / 别的确认窗 / 别的扩展 / 错的 nonce 都点不了放行；
 *      普通标签页和 socket（panel、cb）都删不了保护清单；有人直接改存储会被改回去
 *   ⑥ maybeOpenWelcome：商店新装开一次；更新、解压加载（没有 update_url）、webdriver 都不开
 *   ⑦ 加固：console / recordStop / open / info 也拦；读不到清单就拒（fail-closed）；并发增删不丢项；
 *      等确认期间换页自动取消、放行后复核；跨站子帧；Network.getResponseBody 读不了受保护网站的响应；
 *      不给 tabId 的 console / network 滤掉受保护网站；调试器被断开撤权（空闲断开不撤）；确认窗口 id 没记下前不认；
 *      确认等待不吃执行预算；插件那头轮询遇到拒绝 / 超时立刻抛
 *
 *   node scratch/test-confirm-welcome.mjs
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { S, resetState, PAUSED_MSG } from '../plugin/vendor/extension/sw/state.js'
import '../plugin/vendor/extension/sw/boot.js'
import { handle } from '../plugin/vendor/extension/sw/dispatch.js'
import { OPS, registerOps } from '../plugin/vendor/extension/sw/ops.js'
import { forgetAttached } from '../plugin/vendor/extension/sw/cdp.js'
import { waitUntil, historyNav } from '../plugin/nav.js'
import { handleRuntimeMessage } from '../plugin/vendor/extension/sw/popup-api.js'
import {
  CONFIRM_LIMITS, initConfirm, resetConfirm, getProtectedSites, matchesProtectedSite, normalizeSitePattern,
  getPendingConfirm, hasProtectedSites, isUrlAllowed, ensureUrlAllowed,
} from '../plugin/vendor/extension/sw/confirm.js'
import { maybeOpenWelcome } from '../plugin/vendor/extension/sw/welcome.js'

const EXT = 'chrome-extension://ext/'
const tick = () => new Promise((r) => setImmediate(r))
const noop = async () => {}
async function until(fn, what = '条件', n = 400) {
  for (let i = 0; i < n; i++) {
    const v = fn()
    if (v) return v
    await tick()
  }
  throw new Error(`等不到：${what}`)
}
function event() {
  const listeners = new Set()
  return {
    addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn),
    emit: (...args) => [...listeners].map((fn) => fn(...args)), listeners,
  }
}

const POPUP = { id: 'ext', url: `${EXT}popup.html` }
const confirmSender = (id, windowId) => ({ id: 'ext', url: `${EXT}confirm.html?id=${id}`, tab: { id: 900, windowId } })
const FAKE_OPS = ['click', 'type', 'text', 'eval', 'nav', 'shot', 'detach', 'cdp', 'frameSnapshot', 'recordStart',
  'recordStop', 'open', 'info', 'networkIdle']

async function world(t, { saved = {}, lang = 'zh' } = {}) {
  const created = [], removed = [], posted = [], ran = [], opened = [], cdpCalls = []
  let cdpReply = () => ({})
  const tabs = new Map([
    [1, { id: 1, url: 'https://bank.example.com/login', title: 'Bank Login', windowId: 1, active: true }],
    [2, { id: 2, url: 'https://news.test/', title: 'News', windowId: 1 }],
    [3, { id: 3, url: 'https://shop.pay.example/cart', title: 'Cart', windowId: 1 }],
    [4, { id: 4, url: 'https://secure.bank.example.com/', title: 'Secure', windowId: 1 }],
    [5, { id: 5, url: 'https://pay.example/', title: 'Pay', windowId: 1 }],
  ])
  let nextWin = 100
  const chrome = {
    runtime: { id: 'ext', getURL: (p) => EXT + p, getManifest: () => ({ version: '2.0.0' }), onMessage: event() },
    storage: {
      local: {
        get: async () => structuredClone(saved),
        set: async (v) => {
          Object.assign(saved, structuredClone(v))
          if ('protectedSites' in v) chrome.storage.onChanged.emit({ protectedSites: { newValue: structuredClone(v.protectedSites) } }, 'local')
        },
      },
      onChanged: event(),
    },
    i18n: { getUILanguage: () => lang },
    tabs: {
      get: async (id) => {
        const tab = tabs.get(Number(id))
        if (!tab) throw new Error(`No tab with id: ${id}`)
        return { ...tab }
      },
      query: async (q = {}) => [...tabs.values()].filter((x) => !q.active || x.active).map((x) => ({ ...x })),
      create: async (o) => { opened.push(o); return { id: 77, ...o } },
      update: noop, onUpdated: event(), onRemoved: event(),
    },
    scripting: {
      executeScript: async (o) => {
        const tab = tabs.get(Number(o?.target?.tabId))
        return tab && (tab.url || tab.pendingUrl) ? [{ frameId: 0, result: tab.url || tab.pendingUrl }] : []
      },
    },
    windows: {
      create: async (o) => { const w = { id: nextWin++, ...o }; created.push(w); return w },
      remove: async (id) => { removed.push(id); chrome.windows.onRemoved.emit(id) },
      getLastFocused: async () => ({ id: 1 }), onRemoved: event(), update: noop,
    },
    commands: { getAll: async () => [{ name: 'emergency-stop', shortcut: 'Alt+Shift+X' }] },
    action: { setBadgeText: noop, setBadgeBackgroundColor: noop, setBadgeTextColor: noop },
    debugger: { detach: noop, sendCommand: async (target, method, params) => { cdpCalls.push({ tabId: target.tabId, method, params }); return cdpReply(target, method, params) } },
  }
  const original = globalThis.chrome
  globalThis.chrome = chrome
  const limits = { ...CONFIRM_LIMITS }
  t.mock.method(console, 'log', () => {})
  t.after(() => {
    resetConfirm()
    Object.assign(CONFIRM_LIMITS, limits)
    globalThis.chrome = original
  })
  resetState()
  resetConfirm()
  S.prefsReady = Promise.resolve()
  S.port = { postMessage: (m) => posted.push(m) }
  initConfirm()
  // 假操作：只记下跑了没有，不碰调试器
  registerOps(Object.fromEntries(FAKE_OPS.map((op) => [op, async (args) => { ran.push({ op, tabId: Number(args.tabId) }); return { ok: true } }])))

  const w = { chrome, tabs, saved, created, removed, posted, ran, opened, cdpCalls }
  w.onCdp = (fn) => { cdpReply = fn }
  w.request = async (op, args = {}, client, timeoutMs) => {
    const id = randomUUID()
    await handle({ id, op, args, client, ...(timeoutMs !== undefined && { timeoutMs }) })
    const reply = posted.find((m) => m.id === id)
    if (!reply.ok) throw new Error(reply.error)
    return reply.result
  }
  /** 往后台发一条 runtime 消息；后台不理（不回话）就得到 undefined */
  w.msg = (msg, sender) => new Promise((resolve) => {
    const async = handleRuntimeMessage(msg, sender, resolve)
    if (async !== true) setImmediate(() => resolve(undefined))
  })
  /** 第 n 个确认窗（默认最新的）里点按钮：先像页面一样 get，再 decide */
  w.windowInfo = async (index = -1) => {
    await until(() => created.length, '确认窗')
    const win = created.at(index)
    const id = new URLSearchParams(win.url.split('?')[1]).get('id')
    return { win, id, info: await w.msg({ confirm: 'get', id }, confirmSender(id, win.id)) }
  }
  w.answer = async (allow, index = -1) => {
    const { win, id, info } = await w.windowInfo(index)
    return w.msg({ confirm: 'decide', id, nonce: info.nonce, allow }, confirmSender(id, win.id))
  }
  w.protect = async (site) => {
    const r = await w.msg({ popup: 'addProtectedSite', site }, POPUP)
    assert.ok(r && !r.error, `加 ${site} 失败：${r && r.error}`)
    return r
  }
  w.navigateTab = (id, url) => {
    w.tabs.get(id).url = url
    chrome.tabs.onUpdated.emit(id, { url }, { ...w.tabs.get(id) })
  }
  await tick()
  return w
}

const ranOps = (w) => w.ran.map((r) => `${r.op}@${r.tabId}`)

test('① 默认空清单：受保护网站功能不打扰，什么都不拦、不弹窗', async (t) => {
  const w = await world(t)
  assert.deepEqual(await getProtectedSites(), [])
  for (const op of ['click', 'text', 'eval', 'shot', 'type', 'frameSnapshot']) await w.request(op, { tabId: 1 })
  await w.request('nav', { tabId: 2, url: 'https://bank.example.com/' })
  assert.equal(w.created.length, 0)
  assert.deepEqual(ranOps(w), ['click@1', 'text@1', 'eval@1', 'shot@1', 'type@1', 'frameSnapshot@1', 'nav@2'])
})

test('② 弹窗里加网站 → 命中就弹确认窗；同一处并发只弹一个；放行后 15 分钟内不再问', async (t) => {
  const w = await world(t)
  const r = await w.protect('https://www.Bank.Example.com:8443/login?next=1')
  assert.deepEqual(r.protectedSites, ['bank.example.com'])
  assert.deepEqual(r.siteResult, { added: true, pattern: 'bank.example.com' })
  assert.deepEqual(w.saved.protectedSites, ['bank.example.com'])
  assert.equal(r.activeTabHost, 'bank.example.com')
  assert.equal(r.activeTabProtected, true)

  // 不碰页面内容的操作照常
  await w.request('tabs')
  assert.equal(w.created.length, 0)

  const p1 = w.request('click', { tabId: 1 })
  const p2 = w.request('text', { tabId: 1 })
  const p3 = w.request('eval', { tabId: 1, expression: '1' })
  await until(() => w.created.length, '确认窗')
  for (let i = 0; i < 20; i++) await tick()
  assert.equal(w.created.length, 1, '同一个标签页 + origin 只弹一个确认窗')
  const win = w.created[0]
  assert.equal(win.type, 'popup')
  assert.equal(win.width, 420)
  assert.equal(win.height, 340)
  assert.equal(win.focused, true)
  assert.match(win.url, /^chrome-extension:\/\/ext\/confirm\.html\?id=[0-9a-f-]{36}$/)
  assert.deepEqual(w.ran, [], '用户点之前一个操作都不能跑')

  const { info } = await w.windowInfo()
  assert.equal(info.host, 'bank.example.com')
  assert.equal(info.origin, 'https://bank.example.com')
  assert.equal(info.title, 'Bank Login')
  assert.equal(info.grantMinutes, 15)
  assert.match(info.nonce, /^[0-9a-f]{32}$/)
  assert.equal(info.expires - info.at, CONFIRM_LIMITS.timeoutMs)
  assert.ok(['click', 'text', 'eval'].includes(info.op))
  // 不给 id 时列出在等的，但不带 nonce
  assert.equal(getPendingConfirm().length, 1)
  assert.equal(getPendingConfirm()[0].nonce, undefined)

  assert.deepEqual(await w.answer(true), { ok: true, allowed: true })
  await Promise.all([p1, p2, p3])
  assert.deepEqual(ranOps(w).sort(), ['click@1', 'eval@1', 'text@1'])
  await until(() => w.removed.includes(win.id), '确认窗关掉')

  // 15 分钟内同一标签页同一 origin：直接过
  await w.request('type', { tabId: 1 })
  await w.request('shot', { tabId: 1 })
  assert.equal(w.created.length, 1)
  // 子域名也算受保护；放行是按标签页 + origin 记的，换一处要再问
  const p4 = w.request('click', { tabId: 4 })
  await until(() => w.created.length === 2, '子域名的确认窗')
  assert.equal((await w.windowInfo()).info.host, 'secure.bank.example.com')
  await w.answer(true)
  await p4

  // 过期了要再问
  CONFIRM_LIMITS.grantMs = 30
  const p5 = w.request('click', { tabId: 2, url: 'https://bank.example.com/' })   // 参数里指着受保护网站也算
  await until(() => w.created.length === 3, '参数里的网址')
  await w.answer(true)
  await p5
  await new Promise((r) => setTimeout(r, 60))
  const p6 = w.request('click', { tabId: 2, url: 'https://bank.example.com/' })
  await until(() => w.created.length === 4, '过期后再问')
  await w.answer(true)
  await p6
})

test('② 通配写法 *.pay.example：子域和它本身都管；nav / cdp / iframe 指着受保护网站也要问', async (t) => {
  const w = await world(t)
  const r = await w.protect('*.Pay.Example')
  assert.deepEqual(r.protectedSites, ['*.pay.example'])
  assert.equal((await w.protect('pay.example')).siteResult.added, false, '同一个网站换个写法不重复加')

  const p1 = w.request('click', { tabId: 3 }, { kind: 'dsh', session: 's1', tool: 'browser_click', hint: '「去结账」' })
  await until(() => w.created.length === 1, 'shop.pay.example')
  const { info } = await w.windowInfo()
  assert.equal(info.pattern, '*.pay.example')
  assert.equal(info.tool, 'browser_click')
  assert.equal(info.hint, '「去结账」')
  await w.answer(true)
  await p1
  const p2 = w.request('text', { tabId: 5 })
  await until(() => w.created.length === 2, 'pay.example 本身')
  await w.answer(true)
  await p2

  // 从不受保护的页跳过去、CDP 参数里的网址、iframe 的网址
  const p3 = w.request('nav', { tabId: 2, url: 'https://checkout.pay.example/' })
  await until(() => w.created.length === 3, 'nav 目标')
  assert.equal((await w.windowInfo()).info.host, 'checkout.pay.example')
  assert.equal((await w.windowInfo()).info.op, 'nav')
  await w.answer(true)
  await p3
  const p4 = w.request('frameSnapshot', { tabId: 2, frameUrl: 'https://widget.pay.example/embed' })
  await until(() => w.created.length === 4, 'iframe 网址')
  await w.answer(true)
  await p4
  w.tabs.set(6, { id: 6, url: 'https://blog.test/', title: 'Blog', windowId: 1 })
  const p5 = w.request('cdp', { tabId: 6, method: 'Page.navigate', params: { url: 'https://pay.example/x' } })
  await until(() => w.created.length === 5, 'CDP 参数')
  await w.answer(true)
  await p5
  assert.deepEqual(ranOps(w), ['click@3', 'text@5', 'nav@2', 'frameSnapshot@2', 'cdp@6'])
})

test('③ 放行作废：离开 origin、暂停、detach、用户放开、标签页关掉', async (t) => {
  const w = await world(t)
  CONFIRM_LIMITS.cooldownMs = 0
  await w.protect('bank.example.com')
  const allowOnce = async (op = 'click', tabId = 1) => {
    const n = w.created.length
    const p = w.request(op, { tabId })
    await until(() => w.created.length === n + 1, `${op}@${tabId} 的确认窗`)
    await w.answer(true)
    await p
  }
  const asksAgain = async (why, tabId = 1) => {
    const n = w.created.length
    const p = w.request('click', { tabId })
    await until(() => w.created.length === n + 1, why)
    await w.answer(false)
    await assert.rejects(p, /USER_DENIED_SENSITIVE/)
  }

  await allowOnce()
  // 同一 origin 里换页面（同源）：放行还在
  w.navigateTab(1, 'https://bank.example.com/account')
  await w.request('click', { tabId: 1 })
  // 离开再回来：作废
  w.navigateTab(1, 'https://news.test/')
  w.navigateTab(1, 'https://bank.example.com/login')
  await asksAgain('离开 origin 后再回来')

  // 暂停（再恢复）：作废
  await allowOnce()
  assert.equal((await w.msg({ popup: 'pause', on: true }, POPUP)).paused, true)
  const before = w.created.length
  await assert.rejects(w.request('click', { tabId: 1 }), (e) => e.message === PAUSED_MSG)
  assert.equal(w.created.length, before, '暂停时直接拒，不弹确认窗')
  assert.equal((await w.msg({ popup: 'pause', on: false }, POPUP)).paused, false)
  await asksAgain('暂停后')

  // detach（插件那头解绑）：作废
  await allowOnce()
  await w.request('detach', { tabId: 1 })
  await asksAgain('detach 后')

  // 用户在弹窗里放开这个标签页：作废
  await allowOnce()
  await w.msg({ popup: 'release', tabId: 1 }, POPUP)
  await asksAgain('用户放开后')

  // 全部放开：作废
  await allowOnce()
  await w.msg({ popup: 'releaseAll' }, POPUP)
  await asksAgain('全部放开后')

  // 标签页关掉：作废；正在等的确认按拒绝收掉
  await allowOnce('click', 4)
  w.chrome.tabs.onRemoved.emit(4)
  const p = w.request('click', { tabId: 4 })
  await until(() => getPendingConfirm().length, '关之前的确认')
  w.chrome.tabs.onRemoved.emit(4)
  await assert.rejects(p, /USER_DENIED_SENSITIVE 标签页关掉了/)
  const win = w.created.at(-1)
  await until(() => w.removed.includes(win.id), '确认窗跟着关')

  // 暂停时正在等的确认：按拒绝收掉
  const q = w.request('click', { tabId: 1 })
  await until(() => getPendingConfirm().length, '暂停前的确认')
  await w.msg({ popup: 'emergencyStop' }, POPUP)
  await assert.rejects(q, /USER_DENIED_SENSITIVE 用户暂停了浏览器控制/)
})

test('④ 拒绝、超时、关窗都挡下操作；刚拒绝过的同一处半分钟内不连着弹', async (t) => {
  const w = await world(t)
  await w.protect('bank.example.com')
  await w.protect('*.pay.example')

  const p1 = w.request('click', { tabId: 1 })
  await until(() => w.created.length === 1, '确认窗')
  assert.deepEqual(await w.answer(false), { ok: true, allowed: false })
  await assert.rejects(p1, /^Error: USER_DENIED_SENSITIVE 用户拒绝在受保护网站 bank\.example\.com 上执行操作$/)
  await assert.rejects(w.request('eval', { tabId: 1 }), /USER_DENIED_SENSITIVE 用户刚拒绝过/)
  assert.equal(w.created.length, 1, '刚拒绝过：不再弹窗')
  assert.deepEqual(w.ran, [])

  // allow 必须是 true 本身，别的真值都算拒绝
  const p2 = w.request('click', { tabId: 4 })
  await until(() => w.created.length === 2, '第二个确认窗')
  const { win, id, info } = await w.windowInfo()
  assert.deepEqual(await w.msg({ confirm: 'decide', id, nonce: info.nonce, allow: 'yes' }, confirmSender(id, win.id)), { ok: true, allowed: false })
  await assert.rejects(p2, /USER_DENIED_SENSITIVE/)

  // 超时
  CONFIRM_LIMITS.timeoutMs = 40
  const p3 = w.request('click', { tabId: 3 })
  await assert.rejects(p3, /USER_DENIED_SENSITIVE 受保护网站 shop\.pay\.example 的确认窗一分钟没人点/)
  await until(() => w.removed.includes(w.created.at(-1).id), '超时后关窗')
  // 超时不算用户拒绝：马上再来会再问
  CONFIRM_LIMITS.timeoutMs = 60_000
  const p4 = w.request('click', { tabId: 3 })
  await until(() => w.created.length === 4, '超时后再问')
  // 用户自己关掉确认窗
  w.chrome.windows.onRemoved.emit(w.created.at(-1).id)
  await assert.rejects(p4, /USER_DENIED_SENSITIVE 用户关掉了受保护网站 shop\.pay\.example 的确认窗/)
  assert.deepEqual(w.ran, [])

  // 过期的 id：确认窗拿到 expired
  assert.deepEqual(await w.msg({ confirm: 'get', id: 'gone' }, confirmSender('gone', 1)), { expired: true })
})

test('④ 用户点得比请求时限还晚：这次不补做（DSH 早报超时了），放行记下，重试直接过', async (t) => {
  const w = await world(t)
  await w.protect('bank.example.com')
  const p = w.request('click', { tabId: 1, timeoutMs: 1000 })
  await until(() => w.created.length === 1, '确认窗')
  await new Promise((r) => setTimeout(r, 800))
  await w.answer(true)
  await assert.rejects(p, /CONFIRM_LATE/)
  assert.deepEqual(w.ran, [])
  await w.request('click', { tabId: 1, timeoutMs: 1000 })
  assert.deepEqual(ranOps(w), ['click@1'])
  assert.equal(w.created.length, 1)
})

test('⑤ 伪造不了确认，也删不了保护清单', async (t) => {
  const w = await world(t)
  await w.protect('bank.example.com')
  const p = w.request('click', { tabId: 1 })
  const { win, id, info } = await w.windowInfo()
  const real = confirmSender(id, win.id)

  const forged = [
    ['网页里的内容脚本', { id: 'ext', url: 'https://evil.test/', tab: { id: 2, windowId: 1 } }],
    ['弹窗页被当成标签页打开', { id: 'ext', url: `${EXT}popup.html`, tab: { id: 8, windowId: 1 } }],
    ['工具栏弹窗', POPUP],
    ['欢迎页', { id: 'ext', url: `${EXT}welcome.html`, tab: { id: 9, windowId: 1 } }],
    ['另一个确认窗', confirmSender('another-id', win.id)],
    ['长得像的页面', { id: 'ext', url: `${EXT}confirm.html.evil?id=${id}`, tab: { id: 900, windowId: win.id } }],
    ['别的扩展', { ...real, id: 'evil-ext' }],
  ]
  for (const [who, sender] of forged) {
    assert.equal(await w.msg({ confirm: 'get', id }, sender), undefined, `${who} 不该拿到详情`)
    assert.equal(await w.msg({ confirm: 'decide', id, nonce: info.nonce, allow: true }, sender), undefined, `${who} 不该能放行`)
  }
  // 对的页面、错的 nonce / 没 nonce / 别的窗口：都不算
  for (const nonce of ['0'.repeat(32), undefined, '', info.nonce.toUpperCase()]) {
    assert.deepEqual(await w.msg({ confirm: 'decide', id, nonce, allow: true }, real), { ok: false, expired: true })
  }
  assert.deepEqual(await w.msg({ confirm: 'decide', id, nonce: info.nonce, allow: true }, { ...real, tab: { id: 901, windowId: win.id + 50 } }), { ok: false, expired: true })
  assert.equal(getPendingConfirm().length, 1, '还在等用户')
  assert.deepEqual(w.ran, [])

  // 普通标签页、弹窗页当标签页打开：增删都不行，名字也改不了
  for (const sender of [forged[0][1], forged[1][1], forged[3][1], real, { id: 'ext' }]) {
    for (const msg of [{ popup: 'removeProtectedSite', site: 'bank.example.com' }, { popup: 'addProtectedSite', site: 'x.test' }, { popup: 'setProfileLabel', label: 'x' }]) {
      const r = await w.msg(msg, sender)
      assert.match(r.error, /只能在 Chrome 工具栏的 DSH Bridge 弹窗里改/, JSON.stringify(sender))
    }
  }
  // socket / cb / DSH 设置页：没有能删清单、能放行的操作
  for (const op of ['removeProtectedSite', 'addProtectedSite', 'resolveConfirmation', 'confirm', 'setProfileLabel']) {
    await assert.rejects(w.request(op, { site: 'bank.example.com' }), /未知操作/)
  }
  for (const action of ['removeProtectedSite', 'unprotect', 'confirm', 'allow']) {
    await assert.rejects(w.request('panel', { action, site: 'bank.example.com' }), /panel 不认识的 action/)
  }
  // 确认窗本身是扩展页面：模型摸不到（点、读、CDP 都被拦）
  w.tabs.set(7, { id: 7, url: `${EXT}confirm.html?id=${id}`, title: 'DSH Bridge', windowId: win.id })
  for (const op of ['click', 'eval', 'cdp', 'text']) await assert.rejects(w.request(op, { tabId: 7, method: 'Runtime.evaluate' }), /扩展页面/)
  // 有人直接改存储（绕过我们）：改回去
  w.saved.protectedSites = []
  w.chrome.storage.onChanged.emit({ protectedSites: { newValue: [] } }, 'local')
  await until(() => w.saved.protectedSites?.length === 1, '存储被改回')
  assert.deepEqual(w.saved.protectedSites, ['bank.example.com'])
  assert.deepEqual(await getProtectedSites(), ['bank.example.com'])

  // 真的确认窗点了才算
  assert.deepEqual(await w.msg({ confirm: 'decide', id, nonce: info.nonce, allow: true }, real), { ok: true, allowed: true })
  await p
  // nonce 是一次性的：再点一次不算
  assert.deepEqual(await w.msg({ confirm: 'decide', id, nonce: info.nonce, allow: true }, real), { ok: false, expired: true })

  // 工具栏弹窗里删：生效
  const r = await w.msg({ popup: 'removeProtectedSite', site: 'bank.example.com' }, POPUP)
  assert.deepEqual(r.protectedSites, [])
  assert.deepEqual(r.siteResult, { removed: true })
  assert.deepEqual(w.saved.protectedSites, [])
})

test('网址规则：规范成小写主机名，看不懂的拒收；匹配只认这个主机和它的子域', async (t) => {
  const w = await world(t)
  const ok = {
    'https://www.Bank.Example.com:8443/login?x=1#a': 'bank.example.com',
    'bank.example.com/path': 'bank.example.com',
    '  BANK.example.com.  ': 'bank.example.com',
    '*.Pay.Example': '*.pay.example',
    'https://*.pay.example/': '*.pay.example',
    'localhost:3000': 'localhost',
    '192.168.1.10': '192.168.1.10',
    '[::1]': '[::1]',
    'www.com': 'www.com',
    'wss://ws.bank.test/socket': 'ws.bank.test',
    '银行.中国': 'xn--jn2a72x.xn--fiqs8s',
  }
  for (const [input, want] of Object.entries(ok)) assert.equal(normalizeSitePattern(input), want, input)
  for (const bad of ['', '   ', 'bank', '*.com', '*.', 'javascript:alert(1)', 'file:///etc/passwd', 'chrome://settings',
    `${EXT}popup.html`, 'mailto:a@b.com', 'user@bank.com', 'a b.com', '-x.com', '*.1.2.3.4', 'x'.repeat(301), 123, null, undefined, {}]) {
    assert.throws(() => normalizeSitePattern(bad), /^Error: INVALID_SITE /, String(bad))
  }
  const r = await w.msg({ popup: 'addProtectedSite', site: 'not a site' }, POPUP)
  assert.match(r.error, /^INVALID_SITE /)

  await w.protect('bank.example.com')
  await w.protect('*.pay.example')
  for (const url of ['https://bank.example.com/', 'http://a.b.bank.example.com:81/x', 'wss://bank.example.com/ws', 'https://BANK.example.com./',
    'https://pay.example/', 'https://shop.pay.example/']) assert.ok(matchesProtectedSite(url), url)
  for (const url of ['https://notbank.example.com/', 'https://bank.example.com.evil.test/', 'https://example.com/', 'https://evilpay.example/',
    `${EXT}confirm.html`, 'about:blank', 'data:text/html,bank.example.com', 'not a url', '', null]) assert.equal(matchesProtectedSite(url), null, String(url))

  // 删除认等价写法；清单原样留在存储里
  await w.msg({ popup: 'removeProtectedSite', site: 'https://PAY.example/' }, POPUP)
  assert.deepEqual(await getProtectedSites(), ['bank.example.com'])
  // 存储里混进了坏条目、重复条目：读出来时清掉
  resetConfirm()
  w.saved.protectedSites = ['bank.example.com', 'BANK.example.com', 'bad entry', 42, '*.pay.example']
  initConfirm()
  assert.deepEqual(await getProtectedSites(), ['bank.example.com', '*.pay.example'])
})

test('弹窗状态带受保护网站、当前站域名和这个 Chrome 的名字；改名存盘并告诉宿主', async (t) => {
  const w = await world(t)
  S.helloMetadata = { instanceId: 'inst-1', browser: 'Chrome', label: '' }
  let st = await w.msg({ popup: 'state' }, POPUP)
  assert.deepEqual(st.protectedSites, [])
  assert.equal(st.activeTabHost, 'bank.example.com')
  assert.equal(st.activeTabProtected, false)
  assert.deepEqual(st.profile, { instanceId: 'inst-1', label: '', browser: 'Chrome' })

  st = await w.msg({ popup: 'setProfileLabel', label: '  工作\u0000\u202e  电脑  这个名字特别特别特别特别特别特别特别长  ' }, POPUP)
  assert.equal(st.profile.label, '工作 电脑 这个名字特别特别特别特别特别特别特别')
  assert.equal([...st.profile.label].length, 24)
  assert.equal(w.saved.profileLabel, st.profile.label)
  const meta = w.posted.findLast((m) => m.hostMeta)
  assert.deepEqual(meta, { instanceId: 'inst-1', browser: 'Chrome', label: st.profile.label, hostMeta: true })
  st = await w.msg({ popup: 'setProfileLabel', label: '   ' }, POPUP)
  assert.equal(st.profile.label, '')
  assert.equal(w.posted.findLast((m) => m.hostMeta).label, '')

  // 当前标签页是扩展页 / chrome:// 时没有「保护当前网站」
  w.tabs.get(1).active = false
  w.tabs.set(10, { id: 10, url: 'chrome://settings/', title: 'Settings', windowId: 1, active: true })
  assert.equal((await w.msg({ popup: 'state' }, POPUP)).activeTabHost, '')

  // 欢迎页要的那几样
  await w.protect('bank.example.com')
  assert.deepEqual(await w.msg({ welcome: 'state' }, { id: 'ext', url: `${EXT}welcome.html`, tab: { id: 9 } }), {
    connected: true, paused: false, version: '2.0.0', shortcut: 'Alt+Shift+X', disconnectReason: null, protectedCount: 1,
  })
  // 问题报告只写个数、不写是哪些网站
  const diag = await w.msg({ popup: 'diagnostics' }, POPUP)
  assert.match(diag.text, /受保护网站：1 个/)
  assert.doesNotMatch(diag.text, /bank\.example\.com/)
})

test('⑥ maybeOpenWelcome：商店新装开一次；更新、解压加载、webdriver 都不开', async (t) => {
  const w = await world(t)
  const store = { version: '2.0.0', update_url: 'https://clients2.google.com/service/update2/crx' }
  const unpacked = { version: '2.0.0' }
  let manifest = store
  w.chrome.runtime.getManifest = () => manifest
  const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const setWebdriver = (v) => Object.defineProperty(globalThis, 'navigator', { value: { ...globalThis.navigator, webdriver: v }, configurable: true, writable: true })
  t.after(() => { if (nav) Object.defineProperty(globalThis, 'navigator', nav); else delete globalThis.navigator })
  setWebdriver(false)

  assert.equal(await maybeOpenWelcome({ reason: 'install' }), true)
  assert.deepEqual(w.opened, [{ url: `${EXT}welcome.html`, active: true }])

  for (const reason of ['update', 'chrome_update', 'shared_module_update', undefined]) {
    assert.equal(await maybeOpenWelcome({ reason, previousVersion: '1.16.0' }), false, String(reason))
  }
  assert.equal(await maybeOpenWelcome(undefined), false)
  assert.equal(await maybeOpenWelcome(null), false)

  manifest = unpacked
  assert.equal(await maybeOpenWelcome({ reason: 'install' }), false, '解压加载（E2E 的 loadUnpacked）没有 update_url')

  manifest = store
  setWebdriver(true)
  assert.equal(await maybeOpenWelcome({ reason: 'install' }), false, '被自动化驱动的浏览器不开')
  setWebdriver(false)

  w.chrome.runtime.getManifest = () => { throw new Error('boom') }
  assert.equal(await maybeOpenWelcome({ reason: 'install' }), false)
  w.chrome.runtime.getManifest = () => store
  w.chrome.tabs.create = async () => { throw new Error('no tabs') }
  assert.equal(await maybeOpenWelcome({ reason: 'install' }), false, '开不了标签页也不抛')

  assert.equal(w.opened.length, 1, '整个过程只开过一次')
})

// ── ⑦ 加固 ──────────────────────────────────────────────────────────────────

/** 拒掉最新一个确认窗，等这个请求被挡下 */
async function denyNext(w, p, n) {
  await until(() => w.created.length === n, `第 ${n} 个确认窗`)
  await w.answer(false)
  await assert.rejects(p, /USER_DENIED_SENSITIVE/)
}

test('⑦ console / recordStop / info / networkIdle 也拦；open 只在要开的网址是受保护网站时才问', async (t) => {
  const w = await world(t)
  CONFIRM_LIMITS.cooldownMs = 0
  // 清单空着：open 受保护网站也不问
  await w.request('open', { url: 'https://bank.example.com/' })
  assert.equal(w.created.length, 0)
  await w.protect('bank.example.com')
  let n = 0
  for (const op of ['console', 'recordStop', 'info', 'networkIdle']) {
    await denyNext(w, w.request(op, { tabId: 1 }), ++n)
    assert.equal((await w.windowInfo()).win.id, w.created.at(-1).id)
  }
  assert.deepEqual(ranOps(w), ['open@NaN'], '拒绝了一个都不能跑')
  // open：不受保护的网址照开、不问
  await w.request('open', { url: 'https://news.test/' })
  assert.equal(w.created.length, n)
  // 受保护的要问；放行后（没有标签页，记在 0 号下）15 分钟内再开同一处不再问
  const p = w.request('open', { url: 'https://bank.example.com/login' })
  await until(() => w.created.length === n + 1, 'open 的确认窗')
  const { info } = await w.windowInfo()
  assert.equal(info.op, 'open')
  assert.equal(info.host, 'bank.example.com')
  await w.answer(true)
  await p
  await w.request('open', { url: 'https://bank.example.com/other' })
  assert.equal(w.created.length, n + 1)
  // 放行不落到真正的标签页上：新开的页面上再动手还要问
  assert.equal(isUrlAllowed(0, 'https://bank.example.com/'), true)
  assert.equal(isUrlAllowed(1, 'https://bank.example.com/'), false)
  assert.deepEqual(ranOps(w), ['open@NaN', 'open@NaN', 'open@NaN', 'open@NaN'])
})

test('⑦ 读不到清单（存储出错）：受控操作一律拒绝、增删清单也不行，不当成空清单；下次再读', async (t) => {
  const w = await world(t, { saved: { protectedSites: ['bank.example.com'] } })
  const realGet = w.chrome.storage.local.get
  const sets = []
  const realSet = w.chrome.storage.local.set
  w.chrome.storage.local.set = async (v) => { sets.push(structuredClone(v)); return realSet(v) }
  w.chrome.storage.local.get = async () => { throw new Error('IO error') }
  resetConfirm()
  initConfirm()
  await tick()
  assert.equal(hasProtectedSites(), true, '读失败时按「有受保护网站」算')
  assert.equal(isUrlAllowed(2, 'https://news.test/'), false, '读失败时同步判断一律不放')
  // 受控操作：哪怕是不受保护的页面也拒（不知道清单里有什么）
  await assert.rejects(w.request('text', { tabId: 2 }), /USER_DENIED_SENSITIVE 读不到受保护网站清单/)
  await assert.rejects(w.request('open', { url: 'https://news.test/' }), /USER_DENIED_SENSITIVE/)
  await assert.rejects(ensureUrlAllowed(2, 'https://news.test/'), /USER_DENIED_SENSITIVE/)
  // 不碰页面的照常
  assert.ok(Array.isArray(await w.request('tabs')))
  // 增删清单：不能拿空清单去盖掉存储里的
  const add = await w.msg({ popup: 'addProtectedSite', site: 'x.test' }, POPUP)
  assert.match(add.error, /STORAGE_UNAVAILABLE/)
  const rm = await w.msg({ popup: 'removeProtectedSite', site: 'bank.example.com' }, POPUP)
  assert.match(rm.error, /STORAGE_UNAVAILABLE/)
  // 清单没读到时，别处写存储：既不当真，也不拿空清单去「改回去」
  w.chrome.storage.onChanged.emit({ protectedSites: { newValue: [] } }, 'local')
  await tick()
  assert.deepEqual(sets.filter((v) => 'protectedSites' in v), [])
  assert.deepEqual(w.saved.protectedSites, ['bank.example.com'])
  assert.equal(w.created.length, 0)
  assert.deepEqual(w.ran, [])
  // 存储好了：下一次请求重新读，照常工作
  w.chrome.storage.local.get = realGet
  await w.request('text', { tabId: 2 })
  assert.deepEqual(await getProtectedSites(), ['bank.example.com'])
  assert.equal(hasProtectedSites(), true)
  assert.equal(isUrlAllowed(2, 'https://news.test/'), true)
  assert.deepEqual(ranOps(w), ['text@2'])
})

test('⑦ 并发加删受保护网站：一个都不丢', async (t) => {
  const w = await world(t)
  // 存盘慢一点，让几次点击真的叠在一起
  const realSet = w.chrome.storage.local.set
  w.chrome.storage.local.set = async (v) => { await new Promise((r) => setTimeout(r, 5)); return realSet(v) }
  const sites = ['a.test', 'b.test', 'c.test', 'd.test', 'e.test']
  const rs = await Promise.all(sites.map((site) => w.msg({ popup: 'addProtectedSite', site }, POPUP)))
  for (const r of rs) assert.ok(r && !r.error, r && r.error)
  assert.deepEqual((await getProtectedSites()).sort(), sites)
  assert.deepEqual([...w.saved.protectedSites].sort(), sites)
  // 同一个网站并发加两次：只加一次
  const twice = await Promise.all([w.msg({ popup: 'addProtectedSite', site: 'f.test' }, POPUP), w.msg({ popup: 'addProtectedSite', site: 'https://www.f.test/' }, POPUP)])
  assert.deepEqual(twice.map((r) => r.siteResult.added).sort(), [false, true])
  // 加删同时来：删的删掉、加的留下
  await Promise.all([
    w.msg({ popup: 'removeProtectedSite', site: 'a.test' }, POPUP),
    w.msg({ popup: 'addProtectedSite', site: 'g.test' }, POPUP),
    w.msg({ popup: 'removeProtectedSite', site: 'c.test' }, POPUP),
  ])
  const want = ['b.test', 'd.test', 'e.test', 'f.test', 'g.test']
  assert.deepEqual((await getProtectedSites()).sort(), want)
  assert.deepEqual([...w.saved.protectedSites].sort(), want)
})

test('⑦ 等确认期间标签页跳走：确认自动取消、关窗；放行后动手前再看一眼，换了页就不做', async (t) => {
  const w = await world(t)
  await w.protect('bank.example.com')
  // 同 origin 里换页：确认还在
  const p1 = w.request('click', { tabId: 1 })
  await until(() => w.created.length === 1, '确认窗')
  w.navigateTab(1, 'https://bank.example.com/account')
  await tick()
  assert.equal(getPendingConfirm().length, 1)
  await w.answer(true)
  await p1
  // 跳到别的 origin：确认按拒绝收掉、窗关掉，操作不做
  const p2 = w.request('click', { tabId: 4 })
  await until(() => w.created.length === 2, '第二个确认窗')
  w.navigateTab(4, 'https://news.test/')
  await assert.rejects(p2, /USER_DENIED_SENSITIVE 等确认期间标签页换了页面/)
  assert.equal(getPendingConfirm().length, 0)
  await until(() => w.removed.includes(w.created[1].id), '确认窗关掉')
  // 没收到换页事件（比如事件丢了）：放行之后再查一次标签页，换了 origin 照样不做
  w.navigateTab(4, 'https://secure.bank.example.com/')
  const p3 = w.request('click', { tabId: 4 })
  await until(() => w.created.length === 3, '第三个确认窗')
  w.tabs.get(4).url = 'https://evil.test/'   // 偷偷换了，不发 onUpdated
  await w.answer(true)
  await assert.rejects(p3, /USER_DENIED_SENSITIVE 等确认期间标签页换了页面/)
  // 放行期间标签页关了：也不做
  w.tabs.get(4).url = 'https://secure.bank.example.com/'
  w.tabs.set(8, { id: 8, url: 'https://bank.example.com/x', title: 'X', windowId: 1 })
  const p4 = w.request('click', { tabId: 8 })
  await until(() => w.created.length === 4, '第四个确认窗')
  w.tabs.delete(8)
  await w.answer(true)
  await assert.rejects(p4, /USER_DENIED_SENSITIVE 标签页关掉了/)
  assert.deepEqual(ranOps(w), ['click@1'])
})

test('⑦ 跨站子帧：chrome.scripting 列出受保护网站的 iframe 也要问；清单空着不去列；列子帧卡住不拖死', async (t) => {
  const w = await world(t)
  const frameCalls = []
  let frames = (tabId) => (tabId === 2 ? ['https://news.test/', 'https://widget.pay.example/embed?acct=1', 'about:blank'] : [])
  w.chrome.scripting = {
    executeScript: async (o) => {
      frameCalls.push(o)
      return frames(o.target.tabId).map((result, frameId) => ({ frameId, result }))
    },
  }
  await w.request('text', { tabId: 2 })
  assert.equal(frameCalls.length, 0, '清单空着：不去列子帧')
  await w.protect('*.pay.example')
  const p = w.request('text', { tabId: 2 })
  await until(() => w.created.length === 1, '子帧的确认窗')
  const call = frameCalls.at(-1)
  assert.equal(call.target.tabId, 2)
  assert.equal(call.target.allFrames, true)
  assert.equal(typeof call.func, 'function')
  assert.match(String(call.func), /location\.href/)
  const { info } = await w.windowInfo()
  assert.equal(info.host, 'widget.pay.example')
  assert.equal(info.title, 'News')
  await w.answer(false)
  await assert.rejects(p, /USER_DENIED_SENSITIVE/)
  // 列子帧出错 / 一直不回：当没有子帧，不卡住
  CONFIRM_LIMITS.framesMs = 30
  w.chrome.scripting.executeScript = () => new Promise(() => {})
  w.chrome.scripting.executeScript = async () => { throw new Error('Cannot access contents of the page') }
  const t0 = Date.now()
  w.tabs.set(9, { id: 9, url: 'https://blog.test/', title: 'Blog', windowId: 1 })
  await w.request('text', { tabId: 9 })
  w.chrome.scripting.executeScript = () => new Promise(() => {})
  await w.request('text', { tabId: 9 })
  assert.ok(Date.now() - t0 < 1000)
  assert.ok(ranOps(w).filter((x) => x === 'text@9').length === 2)
  // 跨帧视觉操作（shot 等）在无法核实子帧来源时必须 fail-closed 拒绝
  await assert.rejects(w.request('shot', { tabId: 9 }), /USER_DENIED_SENSITIVE/)
})

test('⑦ Network.getResponseBody：读不了受保护网站的响应（哪怕请求是别的网站发的）；找不到记录的不给读', async (t) => {
  const w = await world(t)
  CONFIRM_LIMITS.cooldownMs = 0
  w.onCdp((target, method) => (method === 'Network.getResponseBody' ? { body: 'secret', base64Encoded: false } : {}))
  S.attached.add(2)
  S.NET.push(
    { id: 'r-news', tabId: 2, method: 'GET', url: 'https://news.test/api', status: 200 },
    { id: 'r-bank', tabId: 2, method: 'GET', url: 'https://bank.example.com/api/balance', status: 200 },
  )
  const body = (requestId, tabId = 2) => OPS.cdp({ tabId, method: 'Network.getResponseBody', params: { requestId } })
  // 清单空着：照常读
  assert.equal((await body('r-bank')).result.body, 'secret')
  await w.protect('bank.example.com')
  // 不受保护网站的响应：照常读，不问
  assert.equal((await body('r-news')).result.body, 'secret')
  // 受保护网站的：先问；拒了就不读
  const n = w.cdpCalls.length
  const p = body('r-bank')
  await until(() => w.created.length === 1, '读响应的确认窗')
  assert.equal((await w.windowInfo()).info.op, 'cdp')
  await w.answer(false)
  await assert.rejects(p, /USER_DENIED_SENSITIVE/)
  assert.equal(w.cdpCalls.length, n, '拒了：命令都没发出去')
  // 找不到记录（瞎编的 requestId、别的标签页的）：直接拒，不弹窗
  await assert.rejects(body('made-up'), /USER_DENIED_SENSITIVE 找不到这条网络请求的记录/)
  await assert.rejects(body('r-bank', 3), /USER_DENIED_SENSITIVE 找不到/)
  await assert.rejects(OPS.cdp({ tabId: 2, method: 'Network.getResponseBody', params: {} }), /USER_DENIED_SENSITIVE 找不到/)
  assert.equal(w.created.length, 1)
  // 还在飞的请求（netPending 里）也认
  S.netPending.set('2/r-live', { id: 'r-live', tabId: 2, url: 'https://news.test/live' })
  assert.equal((await body('r-live')).result.body, 'secret')
  // 放行之后能读
  const q = body('r-bank')
  await until(() => w.created.length === 2, '再问一次')
  await w.answer(true)
  assert.equal((await q).result.body, 'secret')
  // 重定向链：从受保护站 302 跳到非受保护 CDN 也要核对重定向来源
  S.NET.push({
    id: 'r-redir', tabId: 3, method: 'GET', url: 'https://cdn.example/file.pdf',
    urls: ['https://bank.example.com/export', 'https://cdn.example/file.pdf'],
    pageUrl: 'https://news.test/', status: 200,
  })
  const redirReq = body('r-redir', 3)
  await until(() => w.created.length === 3, '重定向链来自受保护站也要弹确认')
  await w.answer(false)
  await assert.rejects(redirReq, /USER_DENIED_SENSITIVE/)
})

test('⑦ 不给 tabId 的 console / network：受保护网站的记录不给看、也不替它清；放行后才看得到', async (t) => {
  const w = await world(t)
  S.CONSOLE.push(
    { tabId: 1, level: 'log', text: 'bank secret', where: '' },
    { tabId: 2, level: 'log', text: 'news log', where: 'https://news.test/app.js:1' },
    { tabId: 2, level: 'log', text: 'bank widget', where: 'https://bank.example.com/w.js:3' },
    { tabId: 99, level: 'log', text: 'gone tab', where: '' },
  )
  S.NET.push(
    { id: 'a', tabId: 1, url: 'https://bank.example.com/api' },
    { id: 'b', tabId: 2, url: 'https://news.test/feed' },
    { id: 'c', tabId: 2, url: 'https://bank.example.com/cors' },
    { id: 'd', tabId: 1, url: 'https://cdn.test/lib.js' },
  )
  // 清单空着：全给
  assert.equal((await w.request('console', {})).items.length, 4)
  assert.equal((await w.request('network', {})).items.length, 4)
  await w.protect('bank.example.com')
  assert.deepEqual((await w.request('console', {})).items.map((c) => c.text), ['news log'])
  assert.deepEqual((await w.request('network', {})).items.map((n) => n.id), ['b'])
  assert.equal(w.created.length, 0, '不给 tabId 不弹窗，只过滤')
  // 清空：只清能看的
  await w.request('console', { clear: true })
  assert.deepEqual(S.CONSOLE.map((c) => c.text), ['bank secret', 'bank widget', 'gone tab'])
  await w.request('network', { clear: true })
  assert.deepEqual(S.NET.map((n) => n.id), ['a', 'c', 'd'])
  // 标签页 1 放行后：它上面的记录看得到了
  const p = w.request('click', { tabId: 1 })
  await until(() => w.created.length === 1, '确认窗')
  await w.answer(true)
  await p
  assert.deepEqual((await w.request('console', {})).items.map((c) => c.text), ['bank secret'])
  assert.deepEqual((await w.request('network', {})).items.map((n) => n.id), ['a', 'd'])
})

test('⑦ nav：同文档（#hash）跳转不白等加载事件；被重定向到没放行的受保护网站时不给标题和路径', async (t) => {
  const w = await world(t)
  S.attached.add(2)
  w.onCdp((target, method, params) => {
    if (method !== 'Page.navigate') return {}
    if (params.url.includes('#')) return { frameId: 'F' }   // 同文档：没有 loaderId
    w.tabs.get(2).url = 'https://bank.example.com/login?session=abc'   // 服务器 302 到受保护网站
    w.tabs.get(2).title = 'Bank - Alice'
    return { frameId: 'F', loaderId: 'L' }
  })
  const t0 = Date.now()
  const r1 = await OPS.nav({ tabId: 2, url: 'https://news.test/#top', wait: true, timeoutMs: 20_000 })
  assert.equal(r1.loaded, true)
  assert.ok(Date.now() - t0 < 1000, '同文档跳转不该等加载事件')
  assert.equal(S.loadWaiters.size, 0)
  await w.protect('bank.example.com')
  const r2 = await OPS.nav({ tabId: 2, url: 'https://news.test/go', wait: false })
  assert.equal(r2.protectedSite, true)
  assert.equal(r2.title, '')
  assert.equal(r2.url, 'https://bank.example.com')
  assert.doesNotMatch(JSON.stringify(r2), /Alice|session/)
})

test('⑦ 调试器被断开 / 用户放开：放行作废、正在等的确认取消；空闲自动断开（idle）不撤', async (t) => {
  const w = await world(t)
  CONFIRM_LIMITS.cooldownMs = 0
  await w.protect('bank.example.com')
  const allowOnce = async () => {
    const n = w.created.length
    const p = w.request('click', { tabId: 1 })
    await until(() => w.created.length === n + 1, '确认窗')
    await w.answer(true)
    await p
  }
  await allowOnce()
  // 空闲断开：放行留着
  S.attached.add(1)
  forgetAttached(1, 'idle')
  await w.request('click', { tabId: 1 })
  assert.equal(w.created.length, 1)
  // 用户点掉调试提示条 / 主动解绑：作废
  for (const reason of ['canceled_by_user', 'detached', 'target_closed']) {
    S.attached.add(1)
    forgetAttached(1, reason)
    const n = w.created.length
    const p = w.request('click', { tabId: 1 })
    await until(() => w.created.length === n + 1, `${reason} 之后再问`)
    await w.answer(true)
    await p
  }
  // 正在等确认时调试器被断开：确认按拒绝收掉
  S.attached.add(1)
  forgetAttached(1, 'detached')
  const q = w.request('click', { tabId: 1 })
  await until(() => getPendingConfirm().length, '等着的确认')
  S.attached.add(1)
  forgetAttached(1, 'detached')
  await assert.rejects(q, /USER_DENIED_SENSITIVE 标签页被放开/)
  // 正在等确认时用户在弹窗里放开这个标签页：确认取消，旧确认窗再点放行也不算
  const r = w.request('click', { tabId: 1 })
  await until(() => getPendingConfirm().length, '等着的确认')
  const { win, id, info } = await w.windowInfo()
  await w.msg({ popup: 'release', tabId: 1 }, POPUP)
  await assert.rejects(r, /USER_DENIED_SENSITIVE/)
  assert.deepEqual(await w.msg({ confirm: 'decide', id, nonce: info.nonce, allow: true }, confirmSender(id, win.id)), { ok: false, expired: true })
})

test('⑦ 确认窗的窗口 id 还没记下时，任何标签页发来的决定都不认', async (t) => {
  const w = await world(t)
  await w.protect('bank.example.com')
  let finishCreate
  const realCreate = w.chrome.windows.create
  w.chrome.windows.create = (o) => new Promise((resolve) => { finishCreate = () => resolve(realCreate(o)) })
  const p = w.request('click', { tabId: 1 })
  await until(() => getPendingConfirm().length && finishCreate, '确认在等、窗口还没建好')
  const [{ id }] = getPendingConfirm()
  const { nonce } = getPendingConfirm(id)
  assert.deepEqual(await w.msg({ confirm: 'decide', id, nonce, allow: true }, confirmSender(id, 100)), { ok: false, expired: true })
  assert.equal(getPendingConfirm().length, 1)
  finishCreate()
  await until(() => w.created.length, '窗口建好')
  for (let i = 0; i < 5; i++) await tick()
  assert.deepEqual(await w.msg({ confirm: 'decide', id, nonce, allow: true }, confirmSender(id, w.created[0].id)), { ok: true, allowed: true })
  await p
})

test('⑦ 确认等待不吃执行预算；整次请求都超时了才报 CONFIRM_LATE', async (t) => {
  const w = await world(t)
  const seen = []
  registerOps({ waitFor: async (args) => { seen.push(args.timeoutMs); return { ok: true } } })
  await w.protect('bank.example.com')
  // 整次 6 秒，waitFor 自己要 1 秒：用户想了 1.2 秒才放行，waitFor 照样有将近 1 秒可用
  const p = w.request('waitFor', { tabId: 1, timeoutMs: 1000 }, undefined, 6000)
  await until(() => w.created.length === 1, '确认窗')
  await new Promise((r) => setTimeout(r, 1200))
  await w.answer(true)
  await p
  assert.equal(seen.length, 1)
  assert.ok(seen[0] > 900 && seen[0] <= 1000, `执行预算 ${seen[0]}`)
  // 整次请求比用户点得还早结束：不补做
  await w.request('detach', { tabId: 1 })   // 放行作废，下面要再问
  const q = w.request('waitFor', { tabId: 1, timeoutMs: 1000 }, undefined, 2500)
  await until(() => w.created.length === 2, '第二个确认窗')
  await new Promise((r) => setTimeout(r, 800))
  await w.answer(true)
  await assert.rejects(q, /CONFIRM_LATE/)
  assert.equal(seen.length, 1)
})

test('⑦ 插件轮询（等文字 / 等网址 / 前进后退）遇到拒绝、确认来晚、扩展超时、用户在操作：立刻抛，不反复重试', async () => {
  for (const code of ['USER_DENIED_SENSITIVE', 'CONFIRM_LATE', 'EXTENSION_TIMEOUT', 'USER_ACTIVE']) {
    let calls = 0
    const call = async () => { calls++; const e = new Error(`${code} x`); e.code = code; throw e }
    await assert.rejects(waitUntil(call, 1, { text: 'hi', timeoutMs: 2000 }), (e) => e.code === code)
    assert.equal(calls, 1, code)
    calls = 0
    await assert.rejects(waitUntil(call, 1, { url: '/x', gone: true, timeoutMs: 2000 }), (e) => e.code === code)
    assert.equal(calls, 1, code)
  }
  // 跳转途中执行上下文没了这类：照常重试
  let n = 0
  const flaky = async () => { if (++n < 3) throw new Error('Execution context was destroyed'); return { value: true } }
  await waitUntil(flaky, 1, { text: 'hi', timeoutMs: 5000 })
  assert.equal(n, 3)
  // historyNav：跳之后轮询时被拒，立刻抛
  let step = 0
  const nav = async (op, args) => {
    step++
    if (op === 'cdp' && args.method === 'Page.getNavigationHistory') return { result: { currentIndex: 1, entries: [{ id: 1 }, { id: 2 }] } }
    if (op === 'cdp') return { result: {} }
    if (step === 1) return { value: 'https://a.test/' }
    const e = new Error('USER_DENIED_SENSITIVE x'); e.code = 'USER_DENIED_SENSITIVE'; throw e
  }
  await assert.rejects(historyNav(nav, 1, 'back', 3000), (e) => e.code === 'USER_DENIED_SENSITIVE')
  assert.equal(step, 4)
})

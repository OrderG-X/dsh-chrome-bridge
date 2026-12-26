/**
 * 扩展里「受控标签页进蓝色组」的离线测试：导入扩展的 ensureGroup，
 * 配一个假的 chrome.tabs / chrome.tabGroups 跑，确认用户固定的、在用户自己组里的标签页不挪，
 * 别的窗口里的同名组不复用。不碰真 Chrome。
 *
 *   node scratch/test-groups.mjs
 */

import assert from 'node:assert'
import '../plugin/vendor/extension/sw/boot.js'
import { handle } from '../plugin/vendor/extension/sw/dispatch.js'
import { releaseAllTabs } from '../plugin/vendor/extension/sw/popup-api.js'
import { sessionTitle, setProjections } from '../plugin/core/session.js'
import { S, resetState } from '../plugin/vendor/extension/sw/state.js'
import { ensureGroup, forgetGroup, reconcileGroups, restoreGroups, setSessionTitle, traceTab, unmarkTab, OUR_GROUP_TITLES, GROUP_TITLES } from '../plugin/vendor/extension/sw/tabui.js'

assert.equal(typeof ensureGroup, 'function')
assert.deepEqual([...OUR_GROUP_TITLES], [...Object.values(GROUP_TITLES), 'DSH agent 正在操作'])

function world({ tabs, groups, lang = 'zh-CN', session = {}, local = {}, agent = [] }) {
  let nextGroup = 900
  const calls = []
  const chrome = {
    storage: Object.fromEntries(Object.entries({ session, local }).map(([k, v]) => [k, { get: async () => structuredClone(v), set: async x => Object.assign(v, structuredClone(x)) }])),
    i18n: { getUILanguage: () => lang },
    tabs: {
      get: async (id) => { const t = tabs[id]; if (!t) throw new Error('no tab'); return { id, ...t } },
      // 和真 Chrome 一样：新建的组不写 createProperties.windowId 就建在「当前窗口」（这里是 1），标签页跟着挪过去
      group: async ({ tabIds: [id], groupId, createProperties }) => {
        calls.push(['group', id, groupId])
        const gid = groupId ?? nextGroup++
        if (!groups[gid]) groups[gid] = { id: gid, windowId: (createProperties && createProperties.windowId) ?? 1, title: '' }
        tabs[id].windowId = groups[gid].windowId
        tabs[id].groupId = gid
        tabs[id].pinned = false
        return gid
      },
      query: async ({ groupId }) => Object.entries(tabs).filter(([, t]) => t.groupId === groupId).map(([id, t]) => ({ id: Number(id), ...t })),
    },
    tabGroups: {
      get: async (gid) => { const g = groups[gid]; if (!g) throw new Error('no group'); return g },
      query: async ({ title, windowId } = {}) => Object.values(groups).filter((g) => (title == null || g.title === title) && (windowId == null || g.windowId === windowId)),
      update: async (gid, props) => { Object.assign(groups[gid], props); return groups[gid] },
    },
  }
  globalThis.chrome = chrome
  resetState()
  restoreGroups()
  for (const id of agent) { S.agentTabs.add(id); S.freshTabs.set(id, { wid: tabs[id].windowId, at: Date.now() }) }   // DSH 自己刚开的标签页
  return { ensureGroup, calls, ctx: S, tabs, groups }
}

const results = []
const check = async (title, fn) => {
  try { await fn(); results.push(`✅ ${title}`) } catch (e) { results.push(`❌ ${title}: ${e.message}`) }
}
const title = 'DSH 正在操作'

await check('用户固定的标签页不进组、不取消固定', async () => {
  const w = world({ tabs: { 1: { windowId: 1, groupId: -1, pinned: true } }, groups: {} })
  await w.ensureGroup(1)
  assert.equal(w.calls.length, 0)
  assert.equal(w.tabs[1].pinned, true)
})

await check('在用户自己组里的标签页不挪', async () => {
  const w = world({ tabs: { 1: { windowId: 1, groupId: 5 } }, groups: { 5: { id: 5, windowId: 1, title: '我的工作' } } })
  await w.ensureGroup(1)
  assert.equal(w.calls.length, 0)
  assert.equal(w.tabs[1].groupId, 5)
})

await check('本来就在我们组里的（worker 重启过）：认领，不重新分组', async () => {
  const w = world({ tabs: { 1: { windowId: 1, groupId: 7 } }, groups: { 7: { id: 7, windowId: 1, title } } })
  await w.ensureGroup(1)
  assert.equal(w.calls.length, 0)
  assert.equal(w.ctx.groupedTabs.get(1), 7)
})

await check('普通标签页进新建的蓝组', async () => {
  const w = world({ tabs: { 1: { windowId: 1, groupId: -1 } }, groups: {} })
  await w.ensureGroup(1)
  const gid = w.tabs[1].groupId
  assert.equal(w.groups[gid].title, title)
  assert.equal(w.groups[gid].color, 'blue')
})

await check('同一窗口里 DSH 自己开的第二个标签页复用同一个组', async () => {
  const w = world({ tabs: { 1: { windowId: 1, groupId: -1 }, 2: { windowId: 1, groupId: -1 } }, groups: {}, agent: [1, 2] })
  await w.ensureGroup(1)
  await w.ensureGroup(2)
  assert.equal(w.tabs[1].groupId, w.tabs[2].groupId)
})

await check('别的窗口里的同名组不复用（不把标签页拽过去）', async () => {
  const w = world({ tabs: { 1: { windowId: 2, groupId: -1 } }, groups: { 3: { id: 3, windowId: 1, title } }, agent: [1] })
  await w.ensureGroup(1)
  assert.notEqual(w.tabs[1].groupId, 3)
  assert.equal(w.groups[w.tabs[1].groupId].windowId, 2)
})

await check('不在当前窗口的标签页（比如干活窗口里的）：组建在它自己的窗口，不被拽到当前窗口', async () => {
  const w = world({ tabs: { 1: { windowId: 4, groupId: -1 } }, groups: {} })
  await w.ensureGroup(1)
  assert.equal(w.tabs[1].windowId, 4)
  assert.equal(w.groups[w.tabs[1].groupId].windowId, 4)
})

await check('记着的组被拖去别的窗口：不往那边塞', async () => {
  const w = world({ tabs: { 1: { windowId: 1, groupId: -1 }, 2: { windowId: 1, groupId: -1 } }, groups: {}, agent: [1, 2] })
  await w.ensureGroup(1)
  const gid = w.tabs[1].groupId
  w.groups[gid].windowId = 9
  await w.ensureGroup(2)
  assert.notEqual(w.tabs[2].groupId, gid)
})

await check('Chrome 是英文：新组叫 DSH at work', async () => {
  const w = world({ tabs: { 1: { windowId: 1, groupId: -1 } }, groups: {}, lang: 'en-US' })
  await w.ensureGroup(1)
  assert.equal(w.groups[w.tabs[1].groupId].title, 'DSH at work')
})

await check('Chrome 是俄文：新组叫 DSH работает', async () => {
  const w = world({ tabs: { 1: { windowId: 1, groupId: -1 } }, groups: {}, lang: 'ru' })
  await w.ensureGroup(1)
  assert.equal(w.groups[w.tabs[1].groupId].title, 'DSH работает')
})

await check('老版本留下的「DSH agent 正在操作」组：认作我们的，认领不重新分组', async () => {
  const w = world({ tabs: { 1: { windowId: 1, groupId: 7 } }, groups: { 7: { id: 7, windowId: 1, title: 'DSH agent 正在操作' } } })
  await w.ensureGroup(1)
  assert.equal(w.calls.length, 0)
  assert.equal(w.ctx.groupedTabs.get(1), 7)
})

await check('没有记录、只是组名一样的组：不往里加', async () => {
  const w = world({ tabs: { 1: { windowId: 1, groupId: -1 } }, groups: { 3: { id: 3, windowId: 1, title: 'DSH 正在操作' } }, lang: 'en', agent: [1] })
  await w.ensureGroup(1)
  assert.notEqual(w.tabs[1].groupId, 3)
})

await check('并发同会话共用组，不同会话轮换配色，组 id 写入 session', async () => {
  const session = {}
  const tabs = Object.fromEntries([1, 2, 3].map(id => [id, { windowId: 1, groupId: -1 }]))
  const w = world({ tabs, groups: {}, session, agent: [1, 2, 3] })
  await Promise.all([w.ensureGroup(1, 'A'), w.ensureGroup(2, 'A'), w.ensureGroup(3, 'B')])
  assert.equal(tabs[1].groupId, tabs[2].groupId)
  assert.equal(w.groups[tabs[1].groupId].color, 'blue')
  assert.equal(w.groups[tabs[3].groupId].color, 'cyan')
  assert.deepEqual(session.groupRecords.map(([gid, r]) => [gid, r.key]), [[tabs[1].groupId, 'A'], [tabs[3].groupId, 'B']])
})

// 用户报过的 bug：把标签页加进现成的组，Chrome 会把它挪到组旁边
await check('用户自己的标签页：同会话已有组也不加进去，原地单独成组', async () => {
  const tabs = Object.fromEntries([1, 2, 3].map(id => [id, { windowId: 1, groupId: -1 }]))
  const w = world({ tabs, groups: {}, agent: [1] })
  for (const id of [1, 2, 3]) await w.ensureGroup(id, 'A')
  assert.equal(new Set([1, 2, 3].map(id => tabs[id].groupId)).size, 3)
  assert(w.calls.every(([, , groupId]) => groupId === undefined), '不能往现成的组里加')
})

await check('DSH 开的标签页不会挤进给用户标签页建的组', async () => {
  const tabs = { 1: { windowId: 1, groupId: -1 }, 2: { windowId: 1, groupId: -1 } }
  const w = world({ tabs, groups: {}, agent: [2] })
  await w.ensureGroup(1, 'A')
  await w.ensureGroup(2, 'A')
  assert.notEqual(tabs[1].groupId, tabs[2].groupId)
})

await check('DSH 开过、放开后用户在用的标签页：再接手也原地成组；在干活窗口里的照旧归组', async () => {
  for (const own of [false, true]) {
    const tabs = { 1: { windowId: 1, groupId: -1 }, 2: { windowId: 1, groupId: -1 } }
    const w = world({ tabs, groups: {}, agent: [1, 2] })
    if (own) w.ctx.agentWindows.normal = 1
    await w.ensureGroup(1, 'A')
    await w.ensureGroup(2, 'A')
    tabs[2].groupId = -1; w.ctx.groupedTabs.delete(2)
    await w.ensureGroup(2, 'A')
    assert.equal(tabs[1].groupId === tabs[2].groupId, own)
  }
})

await check('组名带会话标题；标题变了一起改；太长截断；用户改过的组名不动', async () => {
  const tabs = { 1: { windowId: 1, groupId: -1 }, 2: { windowId: 1, groupId: -1 } }
  const w = world({ tabs, groups: {} })
  for (const id of [1, 2]) w.ctx.tabSessions.set(id, 'A')
  await setSessionTitle('A', '  比价\n机票 ')
  await w.ensureGroup(1, 'A')
  await w.ensureGroup(2, 'A')
  assert.equal(w.groups[tabs[1].groupId].title, 'DSH · 比价 机票')
  w.groups[tabs[2].groupId].title = '我起的名'
  await setSessionTitle('A', '长'.repeat(40))
  assert.equal(w.groups[tabs[1].groupId].title, 'DSH · ' + '长'.repeat(23) + '…')
  assert.equal(w.groups[tabs[2].groupId].title, '我起的名')
  await setSessionTitle('A', '')
  assert.equal(w.ctx.sessionTitles.get('A').length, 24)
})

await check('用户手改过的组名：DSH 再开一页加进去也不覆盖', async () => {
  const tabs = { 1: { windowId: 1, groupId: -1 }, 2: { windowId: 1, groupId: -1 } }
  const w = world({ tabs, groups: {}, agent: [1, 2] })
  await setSessionTitle('A', '比价')
  await w.ensureGroup(1, 'A')
  w.groups[tabs[1].groupId].title = '我起的名'
  await w.ensureGroup(2, 'A')
  assert.equal(tabs[1].groupId, tabs[2].groupId)
  assert.equal(w.groups[tabs[1].groupId].title, '我起的名')
})

await check('正在存盘时用户改了组名：不覆盖，存盘失败也一样', async () => {
  for (const fail of [false, true]) {
    const tabs = { 1: { windowId: 1, groupId: -1 } }
    const w = world({ tabs, groups: {} })
    await w.ensureGroup(1, 'A')
    const gid = tabs[1].groupId
    globalThis.chrome.storage.local.set = async () => { w.groups[gid].title = '我起的名'; if (fail) throw new Error('disk') }
    await setSessionTitle('A', '比价')
    assert.equal(w.groups[gid].title, '我起的名')
  }
})

await check('全部放开：刚开、还没接管过的页也不再往组里挪', async () => {
  const tabs = { 1: { windowId: 1, groupId: -1 }, 2: { windowId: 1, groupId: -1 } }
  const w = world({ tabs, groups: {}, agent: [1, 2] })
  await w.ensureGroup(1, 'A')
  await releaseAllTabs()
  await w.ensureGroup(2, 'A')
  assert.notEqual(tabs[1].groupId, tabs[2].groupId)
})

await check('连着改名：最后停在最新的名字，不会把自己写的当成用户改的', async () => {
  const tabs = { 1: { windowId: 1, groupId: -1 } }
  const w = world({ tabs, groups: {} })
  const update = globalThis.chrome.tabGroups.update
  globalThis.chrome.tabGroups.update = async (...a) => { await new Promise(r => setTimeout(r, 5)); return update(...a) }
  await w.ensureGroup(1, 'A')
  await Promise.all(['一', '二', '三'].map(t => setSessionTitle('A', t)))
  assert.equal(w.groups[tabs[1].groupId].title, 'DSH · 三')
})

await check('后台重启：同会话接着用原来的组，重名的别的会话不混进来', async () => {
  const session = {}
  const tabs = Object.fromEntries([1, 2, 3, 4].map(id => [id, { windowId: 1, groupId: -1 }]))
  const w = world({ tabs, groups: {}, session, agent: [1, 2] })
  await setSessionTitle('A', '新对话'); await setSessionTitle('B', '新对话')
  await w.ensureGroup(1, 'A'); await w.ensureGroup(2, 'B')
  const w2 = world({ tabs, groups: w.groups, session, agent: [3, 4] })
  await setSessionTitle('B', '新对话'); await setSessionTitle('A', '新对话')
  await w2.ensureGroup(3, 'B'); await w2.ensureGroup(4, 'A')
  assert.equal(tabs[3].groupId, tabs[2].groupId)
  assert.equal(tabs[4].groupId, tabs[1].groupId)
  assert.notEqual(tabs[1].groupId, tabs[2].groupId)
})

await check('刚开的标签页：放开过、换了窗口、过了一分钟，都不再往组里挪', async () => {
  for (const spoil of ['release', 'window', 'late']) {
    const tabs = { 1: { windowId: 1, groupId: -1 }, 2: { windowId: 1, groupId: -1 }, 3: { windowId: 2, groupId: -1 } }
    const w = world({ tabs, groups: {}, agent: [1, 2, 3] })
    await w.ensureGroup(1, 'A'); await w.ensureGroup(3, 'A')
    if (spoil === 'release') await unmarkTab(2)
    if (spoil === 'window') tabs[2].windowId = 2
    if (spoil === 'late') w.ctx.freshTabs.get(2).at -= 61_000
    await w.ensureGroup(2, 'A')
    assert(![tabs[1].groupId, tabs[3].groupId].includes(tabs[2].groupId), spoil)
  }
})

await check('走真实入口开页：两个会话各开一页，导航前就认得是谁开的，各进各的组', async () => {
  const tabs = {}
  const w = world({ tabs, groups: {} })
  let next = 10
  Object.assign(globalThis.chrome.tabs, { create: async ({ windowId, url }) => { tabs[++next] = { windowId: windowId ?? 4, groupId: -1, url }; return { id: next, ...tabs[next] } } })
  globalThis.chrome.windows = { getLastFocused: async () => null, get: async id => ({ id, type: 'normal', incognito: false }), create: async () => ({ id: 4, tabs: [await globalThis.chrome.tabs.create({ windowId: 4 })] }) }
  w.ctx.port = { postMessage: m => { if (!m.ok) throw new Error(m.error) } }
  const ask = (session, title) => handle({ id: session, op: 'open', args: { url: 'https://example.test/' }, client: { kind: 'dsh', session, title } })
  await ask('A', '比价'); await ask('B', '订酒店')
  for (const id of [11, 12]) await w.ensureGroup(id, w.ctx.tabSessions.get(id))
  assert.deepEqual([11, 12].map(id => w.groups[tabs[id].groupId].title), ['DSH · 比价', 'DSH · 订酒店'])
})

await check('两个会话重名：各用各的组', async () => {
  const tabs = { 1: { windowId: 1, groupId: -1 }, 2: { windowId: 1, groupId: -1 } }
  const w = world({ tabs, groups: {}, agent: [1, 2] })
  await setSessionTitle('A', '新对话'); await setSessionTitle('B', '新对话')
  await w.ensureGroup(1, 'A')
  await w.ensureGroup(2, 'B')
  assert.notEqual(tabs[1].groupId, tabs[2].groupId)
})

await check('插件端：会话标题从 DSH 的 title 投影读；没有、报错都回空串', async () => {
  const exec = { agent: { session: { id: 's' } } }
  setProjections({ stateOf: (session, key) => (session.id === 's' && key === 'title' ? ' 比价机票 ' : null) })
  assert.equal(sessionTitle(exec), '比价机票')
  setProjections({ stateOf: () => null })
  assert.equal(sessionTitle(exec), '')
  setProjections({ stateOf: () => { throw new Error('没这个投影') } })
  assert.equal(sessionTitle(exec), '')
  setProjections(null)
  assert.equal(sessionTitle(exec), '')
  assert.equal(sessionTitle(undefined), '')
})

// 启动对账（reconcileGroups → unmarkTab）：升级 / 换语言后，留在我们组里、已经没在控制的标签页要拆出来
assert([unmarkTab, reconcileGroups].every(fn => typeof fn === 'function'))
function reconcileWorld({ tabs, groups, local, session = {}, debugged = [], sendCommand, lang = 'zh-CN' }) {
  const ungrouped = []
  const chrome = {
    ...(local && { storage: { session: { get: async () => structuredClone(session), set: async x => { Object.assign(session, structuredClone(x)) } }, local: { get: async () => structuredClone(local), set: async x => { Object.assign(local, structuredClone(x)) } } } }),
    i18n: { getUILanguage: () => lang },
    scripting: { executeScript: async () => {} },
    debugger: { sendCommand, getTargets: async () => debugged.map((tabId) => ({ tabId, attached: true })) },
    tabs: {
      get: async (id) => ({ id, ...tabs[id] }),
      query: async ({ groupId }) => Object.entries(tabs).filter(([, t]) => t.groupId === groupId).map(([id, t]) => ({ id: Number(id), ...t })),
      ungroup: async (ids) => { for (const id of ids) { tabs[id].groupId = -1; ungrouped.push(id) } },
    },
    tabGroups: { query: async () => Object.values(groups) },
  }
  globalThis.chrome = chrome
  resetState()
  restoreGroups()
  return { run: reconcileGroups, ctx: S, tabs, ungrouped }
}

await check('启动对账：老版本「DSH agent 正在操作」组里没在控制的标签页被拆出来', async () => {
  const w = reconcileWorld({ tabs: { 1: { windowId: 1, groupId: 7 } }, groups: { 7: { id: 7, windowId: 1, title: 'DSH agent 正在操作' } } })
  await w.run()
  assert.deepEqual(w.ungrouped, [1])
})

await check('启动对账：换了语言，另一种语言的我们的组照样拆；还在控制的认领回来不拆', async () => {
  const w = reconcileWorld({
    tabs: { 1: { windowId: 1, groupId: 7 }, 2: { windowId: 1, groupId: 7 } },
    groups: { 7: { id: 7, windowId: 1, title: 'DSH работает' } }, debugged: [2], lang: 'en-US',
  })
  await w.run()
  assert.deepEqual(w.ungrouped, [1])
  assert(w.ctx.attached.has(2))
  assert(w.ctx.lastUsed.get(2) > 0)
  assert.equal(w.ctx.groupedTabs.get(2), 7)
})

await check('启动对账：扩展重载、浏览器重启后认得自己的组；跟会话同名的用户组不碰；不存明文', async () => {
  const local = {}
  const url = 'https://example.test/flights'
  const before = world({ tabs: { 1: { windowId: 1, groupId: -1, url } }, groups: {}, local })
  await setSessionTitle('A', '比价机票')
  await before.ensureGroup(1, 'A')
  await new Promise(r => setTimeout(r, 5))
  const gid = before.tabs[1].groupId
  assert(!/比价|flights/.test(JSON.stringify(local)), '标题和网址不能明文落盘')
  const title = 'DSH · 比价机票'
  const left = async (gid, title, url) => {
    const w = reconcileWorld({ local, tabs: { 5: { windowId: 1, groupId: gid, url } }, groups: { [gid]: { id: gid, windowId: 1, title } } })
    await w.run()
    return w.ungrouped.length === 0
  }
  assert.equal(await left(gid, title, 'https://example.test/other'), false, '扩展重载：编号和名字都对得上')
  assert.equal(await left(7, title, url), false, '浏览器重启：编号变了，名字和网址对得上')
  assert.equal(await left(8, title, 'https://my.test/'), true, '用户自己的同名组')
  assert.equal(await left(gid, '我起的名', url), true, '重载前用户改过名')
})

await check('组正常拆掉后痕迹也忘掉：用户拿同一页建同名组，后台重启不拆；退浏览器时留着痕迹', async () => {
  for (const quitting of [false, true]) {
    const local = {}, session = {}
    const url = 'https://example.test/flights'
    const w = world({ tabs: { 1: { windowId: 1, groupId: -1, url } }, groups: {}, local, session })
    globalThis.chrome.windows = { get: async () => { if (quitting) throw new Error('gone'); return {} } }
    await setSessionTitle('A', '比价机票')
    await w.ensureGroup(1, 'A')
    await forgetGroup({ id: w.tabs[1].groupId, windowId: 1 })
    assert.deepEqual(session.groupRecords, [])
    const again = reconcileWorld({ local, tabs: { 5: { windowId: 1, groupId: 7, url } }, groups: { 7: { id: 7, windowId: 1, title: 'DSH · 比价机票' } } })
    await again.run()
    assert.equal(again.ungrouped.length, quitting ? 1 : 0)
    if (!quitting) continue
    // 恢复出来的组拆掉以后，用户再拿同一页建同名组：不能又认成我们的
    globalThis.chrome.windows = { get: async () => ({}) }
    await forgetGroup({ id: 7, windowId: 1 })
    const user = reconcileWorld({ local, tabs: { 6: { windowId: 1, groupId: 8, url } }, groups: { 8: { id: 8, windowId: 1, title: 'DSH · 比价机票' } } })
    await user.run()
    assert.deepEqual(user.ungrouped, [])
  }
})

await check('浏览器重启恢复了两个同名组：各认各的；过了一分钟，剩下的旧痕迹作废，用户再建同名组不会被拆', async () => {
  const title = 'DSH · 比价机票'
  const list = 'https://example.test/list', detail = 'https://example.test/detail'
  const prepare = async () => {
    const local = {}
    const w = world({ tabs: { 1: { windowId: 1, groupId: -1, url: list }, 2: { windowId: 1, groupId: -1, url: list } }, groups: {}, local })
    await setSessionTitle('A', '比价机票')
    await w.ensureGroup(1, 'A'); await w.ensureGroup(2, 'A')
    traceTab(1, detail)   // 1 从列表进了详情，2 停在列表
    await new Promise(r => setTimeout(r, 5))
    return local
  }
  // 两个都恢复：先列表后详情，都认得
  const both = reconcileWorld({ local: await prepare(), tabs: { 5: { windowId: 1, groupId: 7, url: list }, 6: { windowId: 1, groupId: 8, url: detail } }, groups: { 7: { id: 7, windowId: 1, title }, 8: { id: 8, windowId: 1, title } } })
  await both.run()
  assert.deepEqual(both.ungrouped, [5, 6])
  // 只恢复一个，另一条痕迹剩着；过了恢复期，用户拿列表、详情页建同名组都不碰
  const local = await prepare(), session = {}
  const one = reconcileWorld({ local, session, tabs: { 5: { windowId: 1, groupId: 7, url: list } }, groups: { 7: { id: 7, windowId: 1, title } } })
  await one.run()
  assert.deepEqual(one.ungrouped, [5])
  session.restoreUntil = Date.now() - 1
  const later = reconcileWorld({ local, session, tabs: { 6: { windowId: 1, groupId: 9, url: list }, 7: { windowId: 1, groupId: 10, url: detail } }, groups: { 9: { id: 9, windowId: 1, title }, 10: { id: 10, windowId: 1, title } } })
  await later.run()
  assert.deepEqual(later.ungrouped, [])
  assert.deepEqual(local.groupTraces, [])
})

await check('启动对账：用户自己的组不碰', async () => {
  const w = reconcileWorld({ tabs: { 1: { windowId: 1, groupId: 5 } }, groups: { 5: { id: 5, windowId: 1, title: '我的工作' } } })
  await w.run()
  assert.deepEqual(w.ungrouped, [])
})

await check('启动对账只认领本扩展的调试器，排除 DevTools', async () => {
  const w = reconcileWorld({ tabs: { 1: { groupId: 7 }, 2: { groupId: 7 } },
    groups: { 7: { id: 7, title } }, debugged: [1, 2], sendCommand: async ({ tabId }, method) => {
      assert.equal(method, 'Page.getLayoutMetrics')
      if (tabId === 1) throw new Error('Debugger is not attached')
    } })
  await w.run()
  assert.deepEqual([...w.ctx.attached], [2])
  assert.deepEqual(w.ungrouped, [1])
  assert(!w.ctx.lastUsed.has(1))
})

console.log(results.join('\n'))
if (results.some((r) => r.startsWith('❌'))) process.exit(1)

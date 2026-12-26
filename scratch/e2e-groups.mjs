/**
 * 真浏览器：标签页位置和标签组。用户的标签页一格都不能动；两个会话各用各的组；组名跟着会话标题走；松手后不留痕。
 * 位置只有真 Chrome 说了算（假的 tabs.group 不会挪标签页），所以放在端到端里：由 e2e-chrome.mjs 调用。
 */
import http from 'node:http'
import { setProjections } from '../plugin/core/session.js'
import { sleep } from './e2e-lib.mjs'

export async function groupChecks({ check, tools, cdp, extId }) {
  const server = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(`<title>${q.url}</title><button>ok</button>`) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const titles = { 'grp-a': '比价机票', 'grp-b': '订酒店' }
  setProjections({ stateOf: (s, key) => (key === 'title' ? titles[s.id] : undefined) })
  const run = async (id, name, args) => String((await tools.get(name).execute(args, { sessionId: id, agent: { session: { id } }, callId: `${id}-${Math.random()}` })).text)
  const worker = (await cdp('Target.getTargets')).targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(extId))
  const { sessionId } = await cdp('Target.attachToTarget', { targetId: worker.targetId, flatten: true })
  const look = async () => JSON.parse((await cdp('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
    const g = Object.fromEntries((await chrome.tabGroups.query({})).map(x => [x.id, x.title]))
    return JSON.stringify((await chrome.tabs.query({})).filter(t => (t.url || t.pendingUrl).startsWith('${base}')).map(t => ({ id: t.id, win: t.windowId, path: new URL(t.url || t.pendingUrl).pathname, gid: t.groupId, group: g[t.groupId] || '' })))
  })()` }, sessionId)).result.value)
  const mine = (tabs) => tabs.filter((t) => t.path.startsWith('/u')).map((t) => t.path).join(' ')
  const made = []
  try {
    for (let i = 0; i < 5; i++) made.push((await cdp('Target.createTarget', { url: `${base}/u${i}`, background: true })).targetId)
    await sleep(800)
    let tabs = await look()
    const order = mine(tabs)
    const id = (p) => tabs.find((t) => t.path === p).id
    for (const p of ['/u1', '/u4', '/u0']) await run('grp-a', 'browser_read', { tab: String(id(p)), what: 'info' })
    await sleep(300)
    tabs = await look()
    check('用户的标签页被操作时位置不动', mine(tabs) === order, `${order} → ${mine(tabs)}`)
    check('组名是会话标题', tabs.find((t) => t.path === '/u4').group === 'DSH · 比价机票', JSON.stringify(tabs))

    for (const [s, p] of [['grp-a', '/d1'], ['grp-b', '/d2'], ['grp-a', '/d3']]) await run(s, 'browser_tabs', { action: 'open', url: base + p })
    await sleep(300)
    tabs = await look()
    const by = Object.fromEntries(tabs.map((t) => [t.path, t]))
    check('DSH 开的页：同会话一个组，不同会话分开', by['/d1'].gid >= 0 && by['/d1'].gid === by['/d3'].gid && by['/d2'].gid !== by['/d1'].gid && by['/d2'].group === 'DSH · 订酒店', JSON.stringify(tabs))

    titles['grp-a'] = '比价东京机票'
    await run('grp-a', 'browser_read', { tab: String(id('/u1')), what: 'info' })
    await sleep(300)
    tabs = await look()
    check('会话改名：这个会话的组都跟着改', ['/u0', '/u1', '/u4', '/d1'].every((p) => tabs.find((t) => t.path === p).group === 'DSH · 比价东京机票'), JSON.stringify(tabs))

    const { call } = await import('../plugin/core/transport.js')
    for (const t of tabs.filter((t) => t.path.startsWith('/u'))) await call('detach', { tabId: t.id })
    await sleep(300)
    tabs = await look()
    check('放开以后：位置还是原样，组拆干净', mine(tabs) === order && tabs.filter((t) => t.path.startsWith('/u')).every((t) => t.gid < 0), JSON.stringify(tabs))
    for (const t of tabs.filter((t) => t.path.startsWith('/d'))) await call('close', { tabId: t.id })
  } finally {
    setProjections(null)
    for (const targetId of made) await cdp('Target.closeTarget', { targetId }).catch(() => {})
    await cdp('Target.detachFromTarget', { sessionId }).catch(() => {})
    server.close()
  }
}

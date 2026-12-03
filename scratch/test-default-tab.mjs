/**
 * 不传 tab 时用哪个标签页：只接着用本会话自己打开 / 点名操作过的，绝不默认去动用户正在看的那一页。
 * 可复用：await defaultTabChecks({ runFor, check, tools })
 * 单独执行：node scratch/test-default-tab.mjs（要求 Chrome 开着、扩展已加载）
 */

import assert from 'node:assert'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PAGE = (n) => `<!doctype html><meta charset="utf-8"><title>默认标签页测试${n}</title><h1>第${n}页</h1>`

export async function defaultTabChecks({ runFor, check, tools } = {}) {
  if (!runFor) {
    const { apply } = await import('../plugin/index.js')
    tools ??= new Map()
    apply({
      tools: { register: (t) => tools.set(t.name, t) },
      get: () => undefined,
      inject: () => {},
      on: () => {},
    }, {})
    let n = 0
    runFor = (session = 'A') => async (name, args) => String((await tools.get(name).execute(args,
      { sessionId: session, callId: `default-tab-${session}-${++n}` })).text)
  }
  const results = []
  const verify = async (title, fn) => {
    try {
      await fn()
      if (check) check(title, true)
      else results.push(`✓ ${title}`)
    } catch (e) {
      const message = e && e.message || String(e)
      if (check) check(title, false, message)
      else results.push(`✗ ${title}: ${message}`)
    }
  }
  const run = runFor('A')
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname
    if (p === '/favicon.ico') { res.writeHead(204); return res.end() }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(PAGE(p.slice(1) || '0'))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const { call } = await import('../plugin/core/transport.js')
  const initTabs = await call('tabs')
  const initUser = initTabs.find((tb) => tb.active && tb.focused && !tb.agentWindow)
    || initTabs.find((tb) => tb.active && !tb.agentWindow)
    || initTabs.find((tb) => tb.active && tb.focused)
    || initTabs.find((tb) => tb.active)
  const userWindowId = initUser ? initUser.windowId : null
  const activeUrl = async () => {
    const tabs = await call('tabs')
    const winTabs = userWindowId != null ? tabs.filter((tb) => tb.windowId === userWindowId) : tabs
    const act = winTabs.find((tb) => tb.active)
    return JSON.stringify({
      windowId: userWindowId,
      activeId: act ? act.id : null,
      activeUrl: act ? act.url : '',
      tabIds: winTabs.map((tb) => tb.id),
    })
  }
  const opened = []

  try {
    const before = await activeUrl()

    await verify('还没打开过标签页：不传 tab 直接报错，不动用户正在看的页面', async () => {
      await assert.rejects(run('browser_nav', { url: `${base}/x` }), /没指定标签页/)
      await assert.rejects(run('browser_read', { what: 'text' }), /没指定标签页/)
      assert.equal(await activeUrl(), before)
    })

    const t1 = String(/标签页 (\d+)/.exec(await run('browser_tabs', { action: 'open', url: `${base}/1` }))[1])
    opened.push(t1)
    await run('browser_wait', { tab: t1, text: '第1页' })

    await verify('打开后不传 tab：读的、跳的都是自己开的那页', async () => {
      assert.match(await run('browser_read', { what: 'text' }), /第1页/)
      assert.match(await run('browser_nav', { url: `${base}/2` }), /\/2 — 默认标签页测试2/)
      assert.match(await run('browser_read', { what: 'text' }), /第2页/)
      assert.equal(await activeUrl(), before)
    })

    await verify('别的会话不会捡到 A 的标签页', async () => {
      await assert.rejects(runFor('B')('browser_read', { what: 'text' }), /没指定标签页/)
    })

    const t2 = String(/标签页 (\d+)/.exec(await runFor('B')('browser_tabs', { action: 'open', url: `${base}/3` }))[1])
    opened.push(t2)
    await runFor('B')('browser_wait', { tab: t2, text: '第3页' })

    await verify('点名操作过别的标签页：之后不传 tab 就用它', async () => {
      assert.match(await runFor('B')('browser_read', { what: 'text', tab: t2 }), /第3页/)
      assert.match(await runFor('B')('browser_read', { what: 'text' }), /第3页/)
      assert.match(await run('browser_read', { what: 'text', tab: t1 }), /第2页/)
      assert.match(await run('browser_read', { what: 'text' }), /第2页/)
    })

    await verify('tab 乱写给人话报错', async () => {
      await assert.rejects(run('browser_read', { what: 'text', tab: 'abc' }), /标签页 id/)
    })

    await verify('关掉正在用的标签页：之后不传 tab 又报错', async () => {
      assert.match(await run('browser_tabs', { action: 'close' }), new RegExp(`已关闭标签页 ${t1}`))
      opened.splice(opened.indexOf(t1), 1)
      await assert.rejects(run('browser_read', { what: 'text' }), /没指定标签页/)
      assert.equal(await activeUrl(), before)
    })
  } catch (e) {
    if (check) check('默认标签页检查没有异常', false, e && e.stack || e)
    else results.push(`✗ 默认标签页检查没有异常: ${e && e.message || e}`)
  } finally {
    for (const t of opened) await runFor('cleanup')('browser_tabs', { action: 'close', tab: t }).catch(() => {})
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
  if (!check) console.log(results.join('\n'))
  return check ? undefined : { failed: results.filter((r) => r.startsWith('✗')) }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { failed } = await defaultTabChecks()
  if (failed.length) process.exitCode = 1
}

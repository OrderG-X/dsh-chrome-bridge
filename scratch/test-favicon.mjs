/**
 * 标签页小鼠标：控制时 favicon 换成光标图标，松手后换回网站自己的。
 * 两种页面各测一遍：自己写了 <link rel=icon> 的，和靠默认 /favicon.ico 的。
 * 扩展页面不让自动化碰，所以改看页面里的图标 <link>。
 *
 * 可复用：await faviconChecks({ run, raw, check, tools, cbFile })
 * raw 接收 (op, args)，由调用方决定走哪个宿主（Unix socket / Windows 命名管道）。
 * 单独执行：node scratch/test-favicon.mjs（要求 Chrome 开着、扩展已加载）
 */

import assert from 'node:assert'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cb, sleep } from './e2e-lib.mjs'

const PNG = fs.readFileSync(new URL('../plugin/vendor/extension/icons/icon16.png', import.meta.url))

export async function faviconChecks({ run, raw, check, tools, cbFile } = {}) {
  if (!run) {
    const { apply } = await import('../plugin/index.js')
    tools ??= new Map()
    apply({ tools: { register: (t) => tools.set(t.name, t) }, get: () => undefined, inject: () => {}, on: () => {} }, {})
    let n = 0
    run = async (name, args) => String((await tools.get(name).execute(args,
      { agent: { sessionId: 'session-favicon-test-0001' }, callId: `fav-${++n}` })).text)
  }
  // 复用调用方的 cb / raw；单独跑时用仓库里的 cb，不写死 socket 或管道名。
  raw ??= (op, { tabId }) => cb(cbFile || fileURLToPath(new URL('../plugin/vendor/cb', import.meta.url)), op, String(tabId))
  const results = []
  const tabs = []
  const server = http.createServer((q, r) => {
    if (q.url === '/own.png') { r.writeHead(200, { 'content-type': 'image/png' }); return r.end(PNG) }
    if (q.url === '/favicon.ico') { r.writeHead(404); return r.end() }
    r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    r.end(q.url.startsWith('/own')
      ? '<title>有图标</title><link rel=icon href="/own.png"><button id=b>点</button>'
      : '<title>没图标</title><button id=b>点</button>')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const links = async (tab) => JSON.parse(await run('browser_eval', { tab, expression: `JSON.stringify({
    cursor: !!document.getElementById('dsh-bridge-cursor-favicon'),
    own: !!document.querySelector('link[rel~="icon"][href$="/own.png"]'),
    restore: !!document.querySelector('link[data-dsh-bridge="restore"]') })` }))
  const fav = async (tab) => {
    const f = await links(tab)
    return f.cursor ? 'cursor' : f.own ? 'own' : f.restore ? 'restored-default' : 'default'
  }
  const kind = (k) => (k === 'restored-default' ? 'default' : k)

  try {
    for (const [pagePath, title, orig] of [['/own', '有自己图标的页面', 'own'], ['/plain', '没写图标的页面', 'default']]) {
      try {
        const tab = /标签页 (\d+)/.exec(await run('browser_tabs', { action: 'open', url: base + pagePath }))[1]
        tabs.push(Number(tab))
        await run('browser_wait', { tab, selector: '#b' })
        await sleep(600)
        assert.equal(kind(await fav(tab)), orig, '控制前')
        await run('browser_click', { tab, selector: '#b' })
        await sleep(800)
        assert.equal(kind(await fav(tab)), 'cursor', '控制中应该是小鼠标')
        await raw('detach', { tabId: Number(tab) })
        await sleep(1200)
        const after = await fav(tab)
        assert.equal(kind(after), orig, '松手后应该换回原样')
        if (orig === 'default') assert.equal(after, 'restored-default', '没写图标的页面要补一个指向 /favicon.ico 的链接')
        if (check) check(`${title}：控制中是小鼠标，松手后换回原样`, true)
        else results.push(`✓ ${title}：控制中是小鼠标，松手后换回原样`)
      } catch (e) {
        const message = e && e.message || String(e)
        if (check) check(`${title}：控制中是小鼠标，松手后换回原样`, false, message)
        else results.push(`✗ ${title}: ${message}`)
      }
    }
  } finally {
    for (const id of tabs) await raw('close', { tabId: id }).catch(() => {})
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
  if (!check) console.log(results.join('\n'))
  return check ? undefined : { failed: results.filter((r) => r.startsWith('✗')) }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { failed } = await faviconChecks()
  if (failed.length) process.exitCode = 1
}

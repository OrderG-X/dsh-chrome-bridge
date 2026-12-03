/**
 * v2.0.0 旗舰能力真机验收（由 scratch/e2e-chrome.mjs 调用）：
 *   1. browser_screenshot(marks=true, maxWidth=960)：Set-of-Mark 标注图 + 宽度缩放 + 零 DOM 污染
 *   2. browser_record(clip + start/stop)：零依赖真动画 GIF89a 落盘 + 0600 权限 + 重名不覆盖
 *   3. Fetch 中枢：Mock + clickAndDownload 同页共存 + 脱敏 HAR 1.2 导出（验证 Authorization/query/JSON body 全脱敏）
 *   4. 多 Profile 身份：browser_tabs(profiles) + cb profiles --json（v2.0.0 / instanceId / 零 token 泄露）
 *   5. 面板状态与受保护网站默认值：panel.protectedCount === 0、version === '2.0.0'
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { WIN, sleep, cb } from './e2e-lib.mjs'

const EXT_VERSION = JSON.parse(fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../plugin/vendor/extension/manifest.json'),
  'utf8',
)).version

function jpegSize(buf) {
  let i = 2
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue }
    const marker = buf[i + 1]
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) }
    }
    const len = buf.readUInt16BE(i + 2)
    if (len < 2) break
    i += 2 + len
  }
  return null
}

function gifFrameCount(buf) {
  // Count Graphic Control Extension blocks (0x21 0xF9 0x04) or Image Descriptors after header
  if (buf.length < 14 || buf.subarray(0, 6).toString('ascii') !== 'GIF89a') return 0
  let count = 0
  for (let i = 13; i + 3 < buf.length; i++) {
    if (buf[i] === 0x21 && buf[i + 1] === 0xf9 && buf[i + 2] === 0x04) count++
  }
  return count
}

export async function v2Checks({ check, tools, cbFile, browserKind = 'chrome' }) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-v2-'))
  const exec = { agent: { sessionId: 'e2e-v2', session: { header: { cwd: work } } } }
  const run = async (name, args) => {
    try { return { ok: true, text: String((await tools.get(name).execute(args, exec)).text) } }
    catch (e) { return { ok: false, text: String(e && e.message) } }
  }

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (u.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(`<!doctype html><meta charset=utf-8><title>v2 Flagship E2E</title>
<style>
  body { font: 16px sans-serif; padding: 24px; }
  #stage { width: 320px; height: 120px; display: flex; align-items: center; justify-content: center; font-size: 32px; font-weight: 700; color: #fff; border-radius: 12px; margin-bottom: 16px; }
  button { padding: 10px 16px; margin-right: 12px; }
</style>
<div id="stage">Frame 0</div>
<button id="btn-a">Primary Action</button>
<button id="btn-export">Export Report</button>
<input id="inp-name" placeholder="Project name" aria-label="Project name">
<pre id="out"></pre>
<script>
  const colors = ['#4d6bfe', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6'];
  let tick = 0;
  setInterval(() => {
    tick++;
    const el = document.getElementById('stage');
    el.textContent = 'Frame ' + tick;
    el.style.background = colors[tick % colors.length];
  }, 120);
  document.getElementById('btn-export').addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['export,ok\\n1,2\\n'], { type: 'text/csv' }));
    a.download = 'v2-export.csv';
    a.click();
  });
</script>`)
    }
    if (u.pathname === '/api/v2-mock') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ mocked: false, real: true }))
    }
    if (u.pathname === '/api/secret-check') {
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=SECRET_COOKIE_111; Path=/' })
      return res.end(JSON.stringify({ ok: true, apiKey: 'SECRET_BODY_777', safeField: 'hello-v2' }))
    }
    res.writeHead(404); res.end('not found')
  })

  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  let tab = null

  try {
    const opened = await run('browser_tabs', { action: 'open', url: `http://127.0.0.1:${port}/` })
    tab = (/标签页 (\d+)/.exec(opened.text) || [])[1]
    if (!check('v2: 打开旗舰测试页', !!tab, opened.text)) return
    await sleep(350)

    // 1. Set-of-Mark screenshot + maxWidth scaling + zero DOM mutation
    const som = await run('browser_screenshot', { tab, marks: true, maxWidth: 960 })
    const somFile = (/已存到 (.+?)，可以用/.exec(som.text) || [])[1]
    const somBuf = somFile && fs.existsSync(somFile) ? fs.readFileSync(somFile) : null
    const somDim = somBuf ? jpegSize(somBuf) : null
    const domCheck = await run('browser_eval', { tab, expression: "String(document.querySelectorAll('[data-dsh-mark]').length)" })
    check('v2: Set-of-Mark 标注截图（含编号图例、宽 <= 960、零 DOM 污染）',
      som.ok && som.text.includes('编号图例') && som.text.includes('Primary Action') &&
      !!somDim && somDim.width > 0 && somDim.width <= 960 && domCheck.text === '0',
      `${som.text.slice(0, 260)} | dim=${JSON.stringify(somDim)} | dom=${domCheck.text}`)

    // 2. Native zero-dep GIF recording (clip + start/stop + 0600 + no overwrite + real contactSheet!)
    const { call } = await import('../plugin/core/transport.js')
    const rawClip = await call('recordClip', { tabId: Number(tab), durationMs: 1200, fps: 3, maxWidth: 480, quality: 68, needPixels: true }, 30_000)
    const sheetBuf = rawClip?.contactSheet?.data ? Buffer.from(rawClip.contactSheet.data, 'base64') : null
    const sheetDim = sheetBuf ? jpegSize(sheetBuf) : null
    check('v2: 录屏 3×3 关键帧拼图（contactSheet）在真实 Chrome 158 非空且为有效 JPEG',
      !!sheetBuf && sheetBuf.length > 500 && !!sheetDim && sheetDim.width > 0 && sheetDim.height > 0,
      `sheetBytes=${sheetBuf?.length || 0} dim=${JSON.stringify(sheetDim)}`)

    const clip = await run('browser_record', { tab, action: 'clip', durationSec: 2, fps: 3, maxWidth: 480, to: 'workdir', filename: 'demo-clip' })
    const gifPath = (/已保存 (.+?)（/.exec(clip.text) || [])[1]
    const gifBuf = gifPath && fs.existsSync(gifPath) ? fs.readFileSync(gifPath) : null
    const gifFrames = gifBuf ? gifFrameCount(gifBuf) : 0
    const gifMode = gifPath && fs.existsSync(gifPath) ? (fs.statSync(gifPath).mode & 0o777) : null
    check('v2: browser_record clip 生成真 GIF89a 动图（多帧 + 0600 权限）',
      clip.ok && !!gifBuf && gifBuf.length > 1000 && gifBuf[gifBuf.length - 1] === 0x3b &&
      gifFrames >= 2 && (WIN || gifMode === 0o600),
      `${clip.text} | bytes=${gifBuf?.length} | frames=${gifFrames} | mode=${gifMode?.toString(8)}`)

    const stStart = await run('browser_record', { tab, action: 'start', durationSec: 10, fps: 3, maxWidth: 480 })
    await sleep(900)
    const stStop = await run('browser_record', { tab, action: 'stop', to: 'workdir', filename: 'demo-clip' })
    const gifPath2 = (/已保存 (.+?)（/.exec(stStop.text) || [])[1]
    check('v2: browser_record start/stop 正常收尾且重名不覆盖',
      stStart.ok && stStop.ok && !!gifPath2 && gifPath2 !== gifPath && fs.existsSync(gifPath2) &&
      fs.readFileSync(gifPath2).subarray(0, 6).toString('ascii') === 'GIF89a',
      `${stStart.text} | ${stStop.text}`)

    // 3. Unified Fetch Hub: Mock + clickAndDownload coexistence + Redacted HAR 1.2
    const mockRes = await run('browser_devtools', {
      tab, action: 'mock', urlPattern: '*/api/v2-mock*', status: 201,
      body: JSON.stringify({ mocked: true, v: 2 }), contentType: 'application/json',
    })
    const fetch1 = await run('browser_eval', { tab, expression: "fetch('/api/v2-mock').then(async r => JSON.stringify({ status: r.status, body: await r.json() }))" })
    check('v2: browser_devtools mock 生效并拦截真实 fetch',
      mockRes.ok && fetch1.ok && fetch1.text.includes('"status":201') && fetch1.text.includes('"mocked":true'),
      `${mockRes.text} | ${fetch1.text}`)

    const dlRes = await run('browser_download', { tab, selector: '#btn-export', click: true, to: 'workdir' })
    const fetch2 = await run('browser_eval', { tab, expression: "fetch('/api/v2-mock').then(async r => JSON.stringify({ status: r.status, body: await r.json() }))" })
    check('v2: clickAndDownload 结束后 Mock 规则依然生效（统一 Fetch 中枢）',
      dlRes.ok && dlRes.text.includes('v2-export.csv') && fetch2.text.includes('"mocked":true'),
      `${dlRes.text} | ${fetch2.text}`)

    const harStart = await run('browser_devtools', { tab, action: 'har_start' })
    await run('browser_eval', {
      tab,
      expression: "fetch('/api/secret-check?token=SECRET_Q_999&ok=1', { headers: { Authorization: 'Bearer SECRET_H_888', 'X-Custom': 'visible-ok' } }).then(r => r.text())",
    })
    const harExp = await run('browser_devtools', { tab, action: 'har_export', to: 'workdir', filename: 'capture', includeBodies: true, clear: true })
    const harFile = (/文件 (.+)$/.exec(harExp.text) || [])[1]?.trim()
    const harRaw = harFile && fs.existsSync(harFile) ? fs.readFileSync(harFile, 'utf8') : ''
    let harJson = null
    try { harJson = JSON.parse(harRaw) } catch {}
    const harMode = harFile && fs.existsSync(harFile) ? (fs.statSync(harFile).mode & 0o777) : null
    check('v2: HAR 1.2 导出合法、权限 0600 且全链路敏感信息已脱敏',
      harStart.ok && harExp.ok && harJson?.log?.version === '1.2' && harJson.log.entries.length >= 1 &&
      harRaw.includes('hello-v2') && harRaw.includes('[REDACTED]') &&
      !harRaw.includes('SECRET_Q_999') && !harRaw.includes('SECRET_H_888') && !harRaw.includes('SECRET_BODY_777') && !harRaw.includes('SECRET_COOKIE_111') &&
      (WIN || harMode === 0o600),
      `${harExp.text} | entries=${harJson?.log?.entries?.length} | mode=${harMode?.toString(8)}`)

    const unmockRes = await run('browser_devtools', { tab, action: 'unmock' })
    const fetch3 = await run('browser_eval', { tab, expression: "fetch('/api/v2-mock').then(r => r.text())" })
    check('v2: unmock 后请求恢复直连真实服务器',
      unmockRes.ok && fetch3.text.includes('"real":true'),
      `${unmockRes.text} | ${fetch3.text}`)

    // 4. Multi-Profile discovery: browser_tabs(profiles) + cb profiles --json
    const profTool = await run('browser_tabs', { action: 'profiles' })
    let profCli = null
    try {
      const out = execFileSync(process.execPath, [cbFile, 'profiles', '--json'], { encoding: 'utf8', timeout: 15_000 })
      profCli = JSON.parse(out)
    } catch (e) { profCli = { error: e.message } }
    const firstProf = Array.isArray(profCli?.profiles) ? profCli.profiles[0] : (Array.isArray(profCli) ? profCli[0] : null)
    const expectedBrowser = browserKind === 'edge' ? 'Edge' : 'Chrome'
    check(`v2: browser_tabs(profiles) 与 cb profiles --json 返回 v${EXT_VERSION} 身份且零 token 泄露`,
      profTool.ok && profTool.text.includes(expectedBrowser) && !!firstProf &&
      firstProf.browser === expectedBrowser && firstProf.extVersion === EXT_VERSION &&
      !!firstProf.id && profTool.text.includes(firstProf.id) && !JSON.stringify(profCli).includes('"token"'),
      `${profTool.text} | cli=${JSON.stringify(profCli).slice(0, 300)}`)

    // 5. Panel state & default-empty protected sites
    const panel = await call('panel', {})
    check(`v2: 扩展 panel 返回 v${EXT_VERSION} 且受保护网站默认空列表（protectedCount === 0）`,
      panel && panel.version === EXT_VERSION && panel.protectedCount === 0,
      JSON.stringify(panel).slice(0, 260))
  } finally {
    if (tab) await run('browser_tabs', { action: 'close', tab }).catch(() => {})
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    try { fs.rmSync(work, { recursive: true, force: true }) } catch {}
  }
}

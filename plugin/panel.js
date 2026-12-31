/**
 * DSH 插件页里那张设置卡的后端：一条 HTTP 路由，挂在 DSH 自己的 webServer 上。
 *
 *   GET  /dsh-chrome-bridge/panel            → 状态（连没连上、扩展版本、正在控制几个标签页、三个开关）
 *   POST /dsh-chrome-bridge/panel {action}   → pause（只能暂停）/ cursor / window / releaseAll / install，回新状态
 *
 * 页面（client.js）跑在 DSH 的网页端，只能走 HTTP；这里再转成 socket 上的 `panel` 操作。
 * 路由同时接 DSH 宿主双代鉴权：DSH 0.2.3+ 走 webServer auth='required' 与第三参数 peer（仅放行 owner），
 * DSH 0.2.2 走 connection.requestRejection(req) 验登录态，无 connection 的老宿主退回本机围栏；
 * 同时对所有 POST / 跨站请求强制校 Sec-Fetch-Site、Origin 和 application/json。
 * 「恢复控制」故意不开放 —— 这条路模型也摸得到，那一下只能用户在 Chrome 的扩展面板里点。
 */

import fs from 'node:fs'
import { assistInstall, paths, hostDiagnostics, STORE_EXT_IDS } from './setup.js'
import { tt } from './i18n/index.js'

export const PANEL_ROUTE = '/dsh-chrome-bridge/panel'

const PKG_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version } catch { return '' }
})()

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i

/**
 * 当前状态。连不上时也要答得出「差哪一步」，所以安装情况单独给。
 * @param call - socket 调用（index.js 的 call）
 * @param sock - 宿主在不在的判断函数（或 socket 路径）；不在就是宿主没起（= 扩展没在 Chrome 里跑）
 */
export async function panelState(call, sock) {
  const base = {
    plugin: PKG_VERSION,
    platform: process.platform,
    store: null, // disconnected means unknown, not "uninstalled"
    extDir: paths().extDir,
    connected: false,
  }
  if (!(typeof sock === 'function' ? sock() : fs.existsSync(sock))) {
    const diag = await hostDiagnostics()
    return {
      ...base,
      ...(diag.launchError ? { launchError: diag.launchError } : {}),
      ...(diag.autoRun ? { autoRun: true } : {}),
    }
  }
  let ver
  try {
    ver = await call('version', {}, 3000, true)
  } catch (e) {
    const diag = await hostDiagnostics()
    return {
      ...base,
      error: String((e && e.message) || e),
      ...(diag.launchError ? { launchError: diag.launchError } : {}),
      ...(diag.autoRun ? { autoRun: true } : {}),
    }
  }
  const ext = { version: ver.version, id: ver.id, store: STORE_EXT_IDS.includes(ver.id) }
  if (ext.store) base.store = { version: ext.version }
  try {
    const st = (await call('panel', {}, 3000, true)) || {}
    // 协作等待（handoff）和暂停原因（pauseReason）原样透传给设置卡；老扩展没有就给 null，设置卡静默不显示
    return { ...base, connected: true, ext, ...st, handoff: handoffOf(st.handoff), pauseReason: typeof st.pauseReason === 'string' ? st.pauseReason : null }
  } catch (e) {
    // 老扩展（商店里还没更新的那版）没有 panel：能看状态，开关点不了
    return { ...base, connected: true, ext, outdated: true }
  }
}

/** 只留设置卡用得上的几样，别把扩展那边多出来的字段一股脑塞给网页 */
function handoffOf(ho) {
  if (!ho || typeof ho !== 'object') return null
  const str = (v) => (v == null ? '' : String(v).slice(0, 500))
  return { id: ho.id ?? null, tabId: ho.tabId ?? null, reason: str(ho.reason), title: str(ho.title), url: str(ho.url), at: Number(ho.at) || 0 }
}

/** 校验来源头：允许省略 Origin（同源 GET、原生客户端），带了就必须是 DSH 自己、同 Host 或桌面壳 dsh-app://app（限本机）。 */
function originAllowed(req, origin) {
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase()
  if (site === 'cross-site' || site === 'same-site') return false
  const from = req.headers.origin
  if (!from) return true
  if (from === 'null') return false
  if (from === 'dsh-app://app') return LOOPBACK.has(req.socket.remoteAddress)
  const host = String(req.headers.host || '')
  if (host && (from === `http://${host}` || from === `https://${host}`)) return true
  let own
  try { own = origin() } catch { own = '' }
  if (own && from === own) return true
  try {
    const a = new URL(from), b = new URL(own)
    return LOOPBACK_HOST.test(a.host) && a.port === b.port && a.protocol === b.protocol
  } catch {
    return false
  }
}

/** 无 DSH connection 服务时的兜底本机围栏：仅本机连接、本机 Host、同源 Origin。 */
function allowed(req, origin) {
  if (!LOOPBACK.has(req.socket.remoteAddress)) return false
  if (!LOOPBACK_HOST.test(req.headers.host || '')) return false
  return originAllowed(req, origin)
}

/**
 * 双代 DSH 宿主准入检查：
 * - DSH 0.2.3+：webServer 传第 3 参数 peer，仅放行 owner 主体；
 * - DSH 0.2.2：调用 connection.requestRejection(req) 校验登录态与跨站围栏；
 * - 若 connection 服务存在但缺失 requestRejection（版本形态不符）：默认拒绝（fail-closed）；
 * - 无 connection 的老宿主 / 本地单测：退回本机围栏 allowed()。
 * 返回 0 表示放行，否则返回 HTTP 错误码（401 / 403）。
 */
function admissionStatus(req, peer, connection, origin) {
  if (peer !== undefined) {
    if (peer?.principal?.kind !== 'owner') return 403
    return originAllowed(req, origin) ? 0 : 403
  }
  let conn = null
  try { conn = typeof connection === 'function' ? connection() : connection } catch { conn = null }
  if (conn && typeof conn.requestRejection === 'function') {
    const rej = conn.requestRejection(req)
    if (rej) return rej
    return originAllowed(req, origin) ? 0 : 403
  }
  if (conn) return 403
  return allowed(req, origin) ? 0 : 403
}

function readJson(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error(tt('err.panelTooLarge'))); req.destroy() } else chunks.push(c)
    })
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch { reject(new Error(tt('err.panelNotJson'))) }
    })
    req.on('error', reject)
  })
}

/**
 * @param deps.call - socket 调用
 * @param deps.sock - 宿主在不在的判断函数（或 socket 路径）
 * @param deps.origin - DSH 网页端自己的 origin（webServer.getOrigin）
 * @param deps.connection - 可选：返回 DSH connection 服务（ctx.get('connection')）
 * @param deps.trace - 日志
 */
export function panelHandler({ call, sock, origin, connection = null, trace = () => {} }) {
  return async (req, res, peer) => {
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    const denied = admissionStatus(req, peer, connection, origin)
    if (denied) {
      trace(`设置页路由拒绝了一个请求（${denied}）：${req.socket.remoteAddress} host=${req.headers.host} origin=${req.headers.origin}`)
      return send(denied, { error: denied === 401 ? 'unauthorized' : 'forbidden' })
    }
    if (req.method === 'GET') return send(200, await panelState(call, sock))
    if (req.method !== 'POST') return send(405, { error: 'method not allowed' })
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(415, { error: 'expect application/json' })

    let body
    try { body = await readJson(req) } catch (e) { return send(400, { error: e.message }) }
    try {
      switch (body.action) {
        case 'pause':
          await call('panel', { action: 'pause', on: true }, 8000)
          break
        case 'cursor':
          await call('panel', { action: 'cursor', on: !!body.on }, 8000)
          break
        case 'window':
          await call('panel', { action: 'window', on: !!body.on }, 8000)
          break
        case 'releaseAll':
          await call('panel', { action: 'releaseAll' }, 15000)
          break
        case 'install': {
          const r = assistInstall(undefined, { viaStore: body.via === 'store' })
          const state = await panelState(call, sock)
          return send(200, { ...state, assist: { opened: !!r.opened, clipboard: !!r.clipboard, store: state.ext?.store ?? null } })
        }
        default:
          return send(400, { error: tt('err.unknownAction', { action: body.action }) })
      }
    } catch (e) {
      return send(200, { ...(await panelState(call, sock)), actionError: String((e && e.message) || e) })
    }
    return send(200, await panelState(call, sock))
  }
}

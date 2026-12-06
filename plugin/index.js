/**
 * Browser Bridge —— DSH 宿主插件
 *
 * 把 `cb` 那套能力变成 DSH 的原生工具：模型直接调 browser_*，不经过 bash。
 *
 * 传输层刻意做得很薄：插件只是个 Unix socket 客户端，说的协议和 `cb` CLI 完全一样，
 * 所以两边共用同一个宿主/扩展，不存在第二份实现。
 *
 *   DSH 工具 → socket → 宿主 → 原生消息 → Chrome 扩展 → chrome.debugger → CDP
 */

import { installImageGuard } from './image-guard.js'
import { ensureInstalled, hostProbe } from './setup.js'
import { PANEL_ROUTE, panelHandler } from './panel.js'
import { normalizeLocale } from './i18n/index.js'
import { setPluginLocale } from './core/locale.js'
import { call, hostUp, trace } from './core/transport.js'
import { resolveTab, setProjections } from './core/session.js'
import { refreshExtension } from './core/ext.js'
import { cleanOldShots } from './core/shots.js'
import { hasDesktopCompanion } from './core/companion.js'
import { buildTools } from './tools/index.js'

export const name = 'browser-bridge'
export const inject = ['tools']

/**
 * 用户正在看的那一页。窗口不止一个时每个窗口都有一个 active：先挑用户最后在用的窗口里的，
 * 再挑不在 DSH 干活窗口里的。老扩展不给 focused / agentWindow，就退回第一个 active（以前的做法）。
 */
function userTab(tabs) {
  return tabs.find((tb) => tb.active && tb.focused) ||
    tabs.find((tb) => tb.active && !tb.agentWindow) ||
    tabs.find((tb) => tb.active)
}

export function apply(ctx, config) {
  // 工具描述是写进模型上下文的那一层，注册那一刻就得是最终语言：
  // config.locale 给 en / ru，缺省或认不出就是 zh（见 i18n/index.js）。
  setPluginLocale(config && config.locale)
  trace(`apply 被调用（locale: ${normalizeLocale(config && config.locale)}）`)

  // 一次性安装：宿主 + native 注册自动落地，用户只剩把扩展装进 Chrome（加载已解压，或商店装）
  try {
    // Windows 换旧宿主前问一下占着管道的宿主（DSH 和 cb 只连它）：是不是那个旧宿主、手上有没有活（见 hostProbe）。
    // 悄悄问：问不到不能去打开扩展页、改剪贴板
    const probe = hostProbe(() => call('status', {}, 5000, true))
    const s = ensureInstalled({ log: trace, probe })
    trace(s.ok ? `setup:${s.changed ? '已落盘' : '已是最新'} ext=${s.extId}` : `setup 跳过: ${s.reason}`)
  } catch (e) {
    trace(`setup 异常（忽略）: ${e && e.message}`)
  }
  refreshExtension()
  cleanOldShots()

  // DSH 插件页里的设置卡（client.js）靠这条路由拿状态、按开关。webServer 是可选的：
  // 没有网页端的 profile（headless）里就不挂，工具照常注册。
  // 挂不上也只是设置页没数据，绝不能连累工具注册
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (sub) => {
        if (!sub || typeof sub.effect !== 'function' || !sub.webServer) return
        const getConnection = () => (typeof ctx.get === 'function' ? ctx.get('connection') : typeof sub.get === 'function' ? sub.get('connection') : null)
        sub.effect(() => sub.webServer.register({
          kind: 'exact',
          path: PANEL_ROUTE,
          auth: 'required',
          handler: panelHandler({ call, sock: hostUp, origin: () => sub.webServer.getOrigin(), connection: getConnection, trace }),
        }), 'chrome-bridge: settings panel route')
        trace(`设置页路由已挂上 ${PANEL_ROUTE}`)
      })
    }
  } catch (e) {
    trace(`设置页路由没挂上（忽略）: ${e && e.message}`)
  }

  // 会话投影：upload 只放行会话工作目录（和系统临时目录）下的文件，要靠它读工作目录。
  // 可选的：拿不到就退回会话头里的目录。别直接读 ctx.sessionProjections：没写进 inject 的服务，
  // DSH（cordis）会直接抛「cannot get property without inject」，整个 apply 就断了
  setProjections(null)
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['sessionProjections'], (sub) => { if (sub && sub.sessionProjections) setProjections(sub.sessionProjections) })
    }
  } catch (e) {
    trace(`会话投影没拿到（upload 按会话头里的目录算）: ${e && e.message}`)
  }

  const tools = buildTools({
    userTab,
    resolveTab: (tab) => resolveTab(tab, userTab),
    getAttachments: () => ctx.get('attachments'),
    companion: exec => hasDesktopCompanion(ctx, exec?.agent),
  })

  for (const tool of tools) {
    try {
      ctx.tools.register(tool)
    } catch (e) {
      trace(`注册 ${tool.name} 失败: ${e && e.message}`)
      throw e
    }
  }
  trace(`已注册 ${tools.length} 个工具: ${tools.map((x) => x.name).join(', ')}`)

  // 上游报「图片太多」时卸掉最老的几张再重试（见 image-guard.js）
  installImageGuard(ctx, trace)
}

trace('模块已加载')

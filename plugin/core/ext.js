import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { paths, extensionId } from '../setup.js'
import { call, hostUp, nudgeLegacyHost, operationSignal, resolveEndpoint, trace } from './transport.js'

/**
 * 后台标签页（或者 Chrome 窗口被别的窗口挡住）时页面是 hidden，CDP 发的鼠标/键盘事件
 * 会被直接丢掉——工具照样回「已点击」，其实什么都没发生（实测：3 次点击 0 次生效）。
 * 打开焦点模拟后事件就能送达（Playwright 对每个页面都这么做）。
 * 空闲断开调试会话会清掉它，所以每次动手前补一下，本地一个来回，很便宜。
 */
/** 这几种错不能吞：吞了接着点 / 打字，只会再弹一次确认窗、再等一次超时 */
const FATAL_CODES = new Set(['USER_ACTIVE', 'USER_DENIED_SENSITIVE', 'CONFIRM_LATE', 'EXTENSION_TIMEOUT'])
/** 超时、连接断了、桥没在跑（中 / 英 / 俄三种报错文字都认） */
const FATAL_TEXT = /超时|timed out|closed|关掉|ECONNREFUSED|ECONNRESET|EPIPE|not connected|未连接|没在跑|not running|连不上|cannot reach|已退出|refused|истекло время|закрыто|не запущен|не удаётся подключиться|отклонил/i

export async function emulateFocus(tabId) {
  await cursorReady()
  if (hasBuiltinCursor()) return
  try {
    await call('cdp', { tabId, method: 'Emulation.setFocusEmulationEnabled', params: { enabled: true } })
  } catch (e) {
    const message = String((e && e.message) || e || '')
    if (FATAL_CODES.has(e && e.code) || /^(USER_ACTIVE|USER_DENIED_SENSITIVE|CONFIRM_LATE)\b/.test(message) || FATAL_TEXT.test(message)) throw e
    // 剩下的是 CDP 不支持这条命令（旧扩展 / 旧 Chrome）、页面还没就绪这类：焦点模拟只是锦上添花，忽略
    trace(`焦点模拟失败（忽略）: ${message}`)
  }
}

/**
 * 扩展是「已解压」加载的：setup 把新文件拷进扩展目录后，Chrome 不会自己重载，跑的还是旧代码。
 * 所以插件启动时对一下版本号，对不上就让扩展自己 chrome.runtime.reload()（一秒内带着新代码回来）。
 *
 * 只管解压版（ID 和 ~/dsh-bridge-extension 推导出来的一致）。商店版的代码由商店自己更新，
 * reload 只会白白掐断宿主一下；而商店版本号常常落后本地，不跳过就会每次启动都重载。
 */
const hostVersions = new Map()
function currentHostKey() {
  try {
    const ep = resolveEndpoint()
    return ep?.socket || ep?.tokenFile || ep?.dir || 'default'
  } catch {
    return 'default'
  }
}
function hostEntry(key = currentHostKey()) {
  let entry = hostVersions.get(key)
  if (!entry) {
    entry = { version: undefined, caps: undefined, probe: undefined, lastProbe: 0 }
    hostVersions.set(key, entry)
    if (hostVersions.size > 32) hostVersions.delete(hostVersions.keys().next().value)
  }
  return entry
}
function checkExtensionVersion() {
  const key = currentHostKey()
  const entry = hostEntry(key)
  if (entry.probe) return entry.probe
  entry.lastProbe = Date.now()
  // Shared read-only probe has its own 1.2 s limit. Stopping one tab request
  // must not cancel another session's probe; subsequent actions still use their own signal.
  entry.probe = operationSignal.exit(() => call('version', {}, 1200, true)).then((r) => {
    entry.version = r?.version
    entry.caps = r?.caps
    const actualKey = currentHostKey()
    if (actualKey !== key) {
      const actual = hostEntry(actualKey)
      actual.version = r?.version
      actual.caps = r?.caps
      actual.lastProbe = entry.lastProbe
    }
    return r || {}
  }).catch(() => ({})).finally(() => { entry.probe = undefined })
  return entry.probe
}

export async function hasCap(name) {
  await cursorReady()
  return hostVersions.get(currentHostKey())?.caps?.[name] === true
}

export function getExtVersion() {
  return hostVersions.get(currentHostKey())?.version
}

export function isExtAtLeast(requiredMajor, requiredMinor, requiredPatch = 0, requiredBuild = 0) {
  const version = getExtVersion()
  if (!/^\d+(?:\.\d+){2,3}$/.test(version || '')) return false
  const [major, minor, patch, build = 0] = version.split('.').map(Number)
  if (major !== requiredMajor) return major > requiredMajor
  if (minor !== requiredMinor) return minor > requiredMinor
  if (patch !== requiredPatch) return patch > requiredPatch
  return build >= requiredBuild
}

export const hasBuiltinCursor = () => isExtAtLeast(1, 16)

export async function cursorReady() {
  const entry = hostEntry()
  if (entry.probe) await entry.probe
  else if (!entry.version && Date.now() - entry.lastProbe > 2000) await checkExtensionVersion()
}

export async function refreshExtension() {
  if (!hostUp()) {
    if (!process.env.DSH_BRIDGE_SOCK) nudgeLegacyHost()
    return
  }
  const key = currentHostKey()
  const entry = hostEntry(key)
  const { version, id } = await checkExtensionVersion()
  if (!version) return
  let want, localId
  try {
    const manifestFile = path.join(paths().extDir, 'manifest.json')
    want = JSON.parse(fs.readFileSync(manifestFile, 'utf8')).version
    localId = extensionId(manifestFile)
  } catch {
    return
  }
  try {
    if (id && id !== localId) {
      trace(`扩展 ${version}（${id}）不是本地解压版，不重载`)
      return
    }
    if (version === want) return
    await call('reload', {}, 5000)
    entry.version = undefined
    entry.caps = undefined
    entry.lastProbe = 0
    trace(`扩展 ${version} → ${want}：已让它重载`)
  } catch (e) {
    trace(`检查扩展版本失败（忽略）: ${e && e.message}`)
  }
}

/** 页内光标脚本：点东西时让用户看得见。读不到就静默降级。 */
let cursorCache
export function cursorScript() {
  if (cursorCache !== undefined) return cursorCache
  // 先用插件自带的那份：版本跟插件走，别的安装脚本往 ~/.dsh/chrome-cursor 里写了旧版也不受影响
  const candidates = [
    fileURLToPath(new URL('../vendor/in-page-cursor.js', import.meta.url)),
    path.join(os.homedir(), '.dsh/chrome-cursor/in-page-cursor.js'), // setup.js 落盘的位置（cb 命令行也读它）
  ]
  cursorCache = ''
  for (const file of candidates) {
    try { cursorCache = fs.readFileSync(file, 'utf8'); break } catch {}
  }
  return cursorCache
}
export const withCursor = (extra = {}) => {
  const script = hasBuiltinCursor() ? null : cursorScript()
  return script ? { ...extra, script } : extra
}

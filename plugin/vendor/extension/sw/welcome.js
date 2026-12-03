import { log } from './util.js'

/**
 * 首次安装欢迎页（welcome.html）：只在从 Chrome 应用商店新装的那一下打开一次。
 * 三个条件同时满足才开：
 *   ① onInstalled 的 reason 是 install（更新、Chrome 自己升级都不算）；
 *   ② manifest 里有 update_url —— 商店装的才有；「加载已解压的扩展程序」和 E2E 的 loadUnpacked 都没有，绝不误弹；
 *   ③ 不是被自动化驱动的浏览器（navigator.webdriver）。
 * 开了回 true，没开回 false。
 */
async function maybeOpenWelcome(details) {
  if (!details || details.reason !== 'install') return false
  let manifest
  try { manifest = chrome.runtime.getManifest() } catch { return false }
  if (!manifest || !manifest.update_url) return false
  if (globalThis.navigator?.webdriver) return false
  try {
    await chrome.tabs.create({ url: chrome.runtime.getURL('welcome.html'), active: true })
    return true
  } catch (e) {
    log('欢迎页打不开:', String((e && e.message) || e))
    return false
  }
}

export { maybeOpenWelcome }

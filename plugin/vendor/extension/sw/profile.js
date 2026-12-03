import { post } from './native.js'
import { S } from './state.js'
import { log } from './util.js'

const STORAGE_KEYS = ['instanceId', 'profileLabel']
const INSTANCE_ID_RE = /^[A-Za-z0-9_-]{1,48}$/

let focusListenerBound = false

function randomInstanceId() {
  const bytes = new Uint8Array(4)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** 自动探测当前运行的 Chromium 系浏览器名称 */
function detectBrowser(nav = globalThis.navigator) {
  if (!nav) return 'Chrome'
  const brands = Array.isArray(nav.userAgentData?.brands)
    ? nav.userAgentData.brands.map((b) => String(b?.brand || ''))
    : []
  const ua = String(nav.userAgent || '')
  if (brands.some((b) => /Microsoft Edge|Edge/i.test(b)) || /\bEdg(?:A|iOS)?\//i.test(ua)) return 'Edge'
  if (nav.brave || brands.some((b) => /Brave/i.test(b)) || /\bBrave\b/i.test(ua)) return 'Brave'
  if (brands.some((b) => /\bArc\b/i.test(b)) || /\bArc\//i.test(ua)) return 'Arc'
  if (brands.some((b) => /Vivaldi/i.test(b)) || /\bVivaldi\//i.test(ua)) return 'Vivaldi'
  if (brands.some((b) => /Google Chrome/i.test(b))) return 'Chrome'
  if (brands.some((b) => /Chromium/i.test(b)) || /\bChromium\//i.test(ua)) return 'Chromium'
  if (/\bChrome\//i.test(ua)) return 'Chrome'
  return 'Chrome'
}

function readExtMeta() {
  let extId = ''
  let extVersion = ''
  try { extId = String(chrome.runtime?.id || '') } catch {}
  try { extVersion = String(chrome.runtime?.getManifest?.()?.version || '') } catch {}
  return { extId, extVersion }
}

function normalizeLabel(label) {
  return typeof label === 'string' ? label.trim().slice(0, 128) : ''
}

function getProfileInfo() {
  const meta = S.helloMetadata || {}
  const { extId, extVersion } = readExtMeta()
  return {
    instanceId: typeof meta.instanceId === 'string' ? meta.instanceId : '',
    label: typeof meta.label === 'string' ? meta.label : '',
    browser: typeof meta.browser === 'string' && meta.browser ? meta.browser : detectBrowser(),
    extId: typeof meta.extId === 'string' && meta.extId ? meta.extId : extId,
    extVersion: typeof meta.extVersion === 'string' && meta.extVersion ? meta.extVersion : extVersion,
    focusedAt: typeof meta.focusedAt === 'number' && Number.isFinite(meta.focusedAt) ? meta.focusedAt : 0,
  }
}

function sendHostMeta() {
  if (!S.port) return false
  const info = getProfileInfo()
  return post({ hostMeta: true, ...info })
}

function onWindowFocusChanged(windowId) {
  const noneId = chrome.windows?.WINDOW_ID_NONE ?? -1
  if (windowId === noneId || typeof windowId !== 'number' || windowId < 0) return
  const now = Date.now()
  if (!S.helloMetadata || typeof S.helloMetadata !== 'object') S.helloMetadata = {}
  S.helloMetadata.focusedAt = now
  sendHostMeta()
}

function bindFocusListener() {
  if (focusListenerBound) return
  try {
    if (chrome.windows?.onFocusChanged?.addListener) {
      chrome.windows.onFocusChanged.addListener(onWindowFocusChanged)
      focusListenerBound = true
    }
  } catch (e) {
    log('绑定窗口焦点监听失败:', String(e))
  }
}

async function probeInitialFocus() {
  try {
    const win = await chrome.windows?.getLastFocused?.()
    if (win && win.focused) return Date.now()
  } catch {}
  return 0
}

/**
 * 初始化本 Profile 的稳定身份（instanceId / label / browser / extId / extVersion / focusedAt），
 * 写入 S.helloMetadata 并在已连上宿主或窗口切换焦点时实时上报 hostMeta。
 */
function initProfile() {
  const { extId, extVersion } = readExtMeta()
  const browser = detectBrowser()
  const prev = S.helloMetadata && typeof S.helloMetadata === 'object' ? S.helloMetadata : {}
  S.helloMetadata = {
    instanceId: typeof prev.instanceId === 'string' ? prev.instanceId : '',
    label: typeof prev.label === 'string' ? prev.label : '',
    browser: prev.browser || browser,
    extId: prev.extId || extId,
    extVersion: prev.extVersion || extVersion,
    focusedAt: typeof prev.focusedAt === 'number' && Number.isFinite(prev.focusedAt) ? prev.focusedAt : 0,
  }
  bindFocusListener()

  const ready = (async () => {
    let stored = {}
    try {
      stored = (await chrome.storage?.local?.get(STORAGE_KEYS)) || {}
    } catch (e) {
      log('读取 Profile 信息失败:', String(e))
    }

    let instanceId = typeof stored.instanceId === 'string' && INSTANCE_ID_RE.test(stored.instanceId)
      ? stored.instanceId
      : ''
    if (!instanceId) {
      instanceId = randomInstanceId()
      try {
        await chrome.storage?.local?.set({ instanceId })
      } catch (e) {
        log('保存 instanceId 失败:', String(e))
      }
    }

    const label = normalizeLabel(stored.profileLabel)
    const initialFocus = await probeInitialFocus()
    const focusedAt = Math.max(Number(S.helloMetadata?.focusedAt) || 0, initialFocus)

    S.helloMetadata = {
      instanceId,
      label,
      browser,
      extId,
      extVersion,
      focusedAt,
    }
    sendHostMeta()
    return getProfileInfo()
  })()

  S.profileReady = ready
  return ready
}

async function setProfileLabel(label) {
  const clean = normalizeLabel(label)
  if (!S.helloMetadata || typeof S.helloMetadata !== 'object') S.helloMetadata = getProfileInfo()
  S.helloMetadata.label = clean
  try {
    await chrome.storage?.local?.set({ profileLabel: clean })
  } catch (e) {
    log('保存 profileLabel 失败:', String(e))
  }
  sendHostMeta()
  return getProfileInfo()
}

export {
  detectBrowser, getProfileInfo, initProfile, sendHostMeta, setProfileLabel,
}

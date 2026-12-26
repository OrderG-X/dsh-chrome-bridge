import { ensure, evaluate, onCdpEvent, onTabDetached, send, shouldKeepAlive } from './cdp.js'
import { areAllFramesAllowed, hasProtectedSites, isUrlAllowed } from './confirm.js'
import { buildContactSheet, decodeFramesToRgb, downscaleBitmap, drawMarks, imageDimensions, base64ToBytes } from './imaging.js'
import { registerOps } from './ops.js'
import { guardedShot, shotGuard } from './shot-guard.js'
import { sleep, timeLeft } from './util.js'

const MAX_FRAMES = 120
const MAX_BYTES = 30 * 1024 * 1024
const MAX_OUTPUT_CHARS = 24 * 1024 * 1024
const sessions = new Map()
let wired = false

const active = (s) => s && !s.stopPromise
const jpegBytes = (base64) => Math.floor(String(base64 || '').length * 3 / 4)

function clampWidth(value, fallback = 640) {
  const raw = Number(value)
  const n = Math.round(Number.isFinite(raw) ? raw : fallback)
  return Math.max(320, Math.min(1280, n))
}

function protectedError() {
  return new Error('USER_DENIED_SENSITIVE 录屏进入未放行的受保护网站，本次录屏已中止并丢弃')
}

function urlAllowed(tabId, url) {
  if (typeof url !== 'string' || !url) return false
  try { return isUrlAllowed(tabId, url) === true } catch { return false }
}

const tabUrl = (tab) => (tab && (tab.url || tab.pendingUrl)) || ''

function markProtected(s) {
  s.protectedSite = true
  s.frames = []
  s.bytes = 0
  if (s.stopPromise) {
    s.stopReason = 'protected_site'
    return s.stopPromise
  }
  return stopCapture(s, 'protected_site')
}

async function verifySessionUrl(s) {
  const tab = await Promise.resolve().then(() => chrome.tabs.get(s.tabId)).catch(() => null)
  const url = tabUrl(tab)
  if (!urlAllowed(s.tabId, url) || (hasProtectedSites() && !(await areAllFramesAllowed(s.tabId)))) {
    void markProtected(s)
    return false
  }
  s.currentUrl = url
  return true
}

function normalizeFormat(format) {
  const f = String(format || 'jpeg').toLowerCase()
  if (f === 'jpg' || f === 'jpeg') return 'jpeg'
  if (f === 'png') return 'png'
  throw new Error('SHOT_FORMAT')
}

async function shotMarked({ tabId, format = 'jpeg', quality = 75, full = false, selector, maxWidth = 1280, marks = null, viewportWidth = null, timeoutMs, guard = shotGuard(tabId) }) {
  guard.alive()
  const deadline = timeoutMs && Date.now() + timeoutMs
  const type = normalizeFormat(format)
  const params = { format: type, captureBeyondViewport: !!full }
  if (type === 'jpeg') params.quality = Math.max(1, Math.min(100, Math.round(Number(quality) || 75)))
  let clip = null
  if (selector || (Array.isArray(marks) && marks.length)) await guard.lockPage(deadline && timeLeft(deadline))
  if (selector) {
    const rect = await evaluate(tabId, `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      return new Promise((res, rej) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          try {
            const r = el.getBoundingClientRect();
            const sx = typeof window !== 'undefined' ? (Number(window.scrollX || window.pageXOffset) || 0) : 0;
            const sy = typeof window !== 'undefined' ? (Number(window.scrollY || window.pageYOffset) || 0) : 0;
            res({ x: r.left + sx, y: r.top + sy, width: r.width, height: r.height });
          } catch (err) { rej(err); }
        };
        requestAnimationFrame(() => requestAnimationFrame(finish));
        setTimeout(finish, 120);
      });
    })()`, false, deadline && timeLeft(deadline), guard.alive)
    if (!rect) throw new Error('SHOT_SELECTOR_NOT_FOUND')
    clip = { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 }
    params.clip = clip
    params.captureBeyondViewport = false
  }
  let vw = Number(viewportWidth)
  let shiftedMarks = Array.isArray(marks) && marks.length ? marks : null
  if (shiftedMarks) {
    const view = await evaluate(tabId, `(() => ({
      innerWidth: window.innerWidth,
      scrollX: window.scrollX || window.pageXOffset || 0,
      scrollY: window.scrollY || window.pageYOffset || 0,
      pageWidth: Math.max(window.innerWidth, document.documentElement ? document.documentElement.scrollWidth : 0),
    }))()`, false, deadline && timeLeft(deadline), guard.alive).catch(() => null)
    if (view && full) {
      shiftedMarks = shiftedMarks.map(mark => ({ ...mark, x: Number(mark.x) + (Number(view.scrollX) || 0), y: Number(mark.y) + (Number(view.scrollY) || 0) }))
      if (!(vw > 0)) vw = Number(view.pageWidth) || Number(view.innerWidth) || null
    } else if (view && !(vw > 0)) {
      vw = Number(view.innerWidth) || null
    }
  }
  const r = await guardedShot(guard, () => send(tabId, 'Page.captureScreenshot', params, deadline && timeLeft(deadline), guard.alive), !!(clip || shiftedMarks))
  const mime = type === 'png' ? 'image/png' : 'image/jpeg'
  const original = { data: r.data, width: 0, height: 0, mime, format: type }
  let rawBytes = null
  try {
    rawBytes = base64ToBytes(r.data)
    const size = imageDimensions(rawBytes, mime)
    if (size) {
      original.width = size.width
      original.height = size.height
    }
  } catch {}
  let image = original
  let marked = false
  try {
    if (shiftedMarks) {
      image = await drawMarks(image.data, mime, shiftedMarks, vw, type, params.quality || 82)
      marked = image.marked === true
    }
    const limit = Math.floor(Number(maxWidth))
    const needScale = Number.isFinite(limit) && limit > 0 && !(image.width > 0 && image.width <= limit && (image.mime || mime) === mime)
    if (needScale) {
      image = await downscaleBitmap(
        image.data,
        image.mime || mime,
        limit,
        type,
        params.quality || 82,
        image === original ? { width: original.width, height: original.height, bytes: rawBytes }
          : (image.width > 0 && image.height > 0 ? { width: image.width, height: image.height } : null),
      )
    }
  } catch {
    image = original
    marked = false
  }
  const t = await chrome.tabs.get(Number(tabId)).catch(() => null)
  return { data: image.data, format: image.format || type, width: image.width || 0, height: image.height || 0,
    url: t && t.url, title: t && t.title, full: !!full, clip, marked }
}

function probeJpeg(s, data) {
  if (s.width && s.height) return
  try {
    const size = imageDimensions(base64ToBytes(data), 'image/jpeg')
    if (size) {
      s.width = size.width
      s.height = size.height
    }
  } catch {}
}

function addFrame(s, data, source) {
  if (!active(s) || typeof data !== 'string' || !data) return false
  if (!urlAllowed(s.tabId, s.currentUrl)) {
    void markProtected(s)
    return false
  }
  const now = Date.now()
  const minGap = 1000 / Math.max(1, s.fps)
  if (source === 'screencast' && s.frames.length && now - s.lastFrameAt < minGap * 0.85) return false
  const bytes = jpegBytes(data)
  if (s.frames.length >= MAX_FRAMES || s.bytes + bytes > MAX_BYTES) {
    void stopCapture(s, 'limit')
    return false
  }
  if (hasProtectedSites() && s.frameCheckInflight) return false
  probeJpeg(s, data)
  s.frames.push({ atMs: Math.max(0, now - s.startedAt), jpeg: data })
  s.bytes += bytes
  s.lastFrameAt = now
  clearTimeout(s.watchdog)
  if (hasProtectedSites()) {
    s.frameCheckInflight = areAllFramesAllowed(s.tabId)
      .then((ok) => { if (!ok) void markProtected(s) })
      .catch(() => { void markProtected(s) })
      .finally(() => { s.frameCheckInflight = null })
  }
  if (s.frames.length >= MAX_FRAMES || s.bytes >= MAX_BYTES) void stopCapture(s, 'limit')
  return true
}

function armFallbackWatchdog(s, delay = 1000) {
  clearTimeout(s.watchdog)
  s.watchdog = setTimeout(() => {
    if (!active(s) || s.frames.length || s.fallbackActive) return
    if (s.screencastStarting && !s.screencastActive) return armFallbackWatchdog(s, 500)
    startFallback(s)
  }, delay)
}

async function captureOnce(s) {
  if (!active(s) || !s.fallbackActive || s.captureBusy) return
  s.captureBusy = true
  try {
    if (!(await verifySessionUrl(s))) return
    const r = await send(s.tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: s.quality }, 15000)
    if (!(await verifySessionUrl(s))) return
    if (addFrame(s, r.data, 'fallback')) s.captureErrors = 0
  } catch {
    s.captureErrors++
    if (s.captureErrors >= 4) void stopCapture(s, 'capture_failed')
  } finally {
    s.captureBusy = false
    if (active(s) && s.fallbackActive) {
      s.captureTimer = setTimeout(() => void captureOnce(s), Math.max(80, Math.round(1000 / s.fps)))
    }
  }
}

function startFallback(s) {
  if (!active(s) || s.fallbackActive) return
  if (!urlAllowed(s.tabId, s.currentUrl)) {
    void markProtected(s)
    return
  }
  s.fallbackActive = true
  s.mode = 'fallback'
  clearTimeout(s.watchdog)
  if (s.screencastActive) {
    s.screencastActive = false
    send(s.tabId, 'Page.stopScreencast', {}, 3000).catch(() => {})
  }
  void captureOnce(s)
}

async function startScreencast(s) {
  if (!active(s) || s.fallbackActive || s.screencastActive) return
  s.screencastStarting = true
  try {
    if (!(await verifySessionUrl(s))) return
    await send(s.tabId, 'Page.startScreencast', {
      format: 'jpeg',
      quality: s.quality,
      maxWidth: s.maxWidth,
      maxHeight: Math.max(2, Math.round(s.maxWidth * 1.6)),
      everyNthFrame: 1,
    }, 10000)
    let ok = !s.fallbackActive && active(s)
    if (ok) ok = await verifySessionUrl(s)
    if (!ok) {
      send(s.tabId, 'Page.stopScreencast', {}, 3000).catch(() => {})
      s.screencastActive = false
    } else {
      s.screencastActive = true
      s.mode = 'screencast'
    }
  } catch {
    s.screencastActive = false
    startFallback(s)
  } finally {
    s.screencastStarting = false
  }
}

async function restartScreencast(s) {
  if (!active(s) || s.fallbackActive || s.restarting) return
  if (!urlAllowed(s.tabId, s.currentUrl)) {
    void markProtected(s)
    return
  }
  s.restarting = true
  try {
    if (s.screencastActive) {
      s.screencastActive = false
      await send(s.tabId, 'Page.stopScreencast', {}, 3000).catch(() => {})
    }
    await startScreencast(s)
  } finally {
    s.restarting = false
  }
}

function handleFrameEvent(s, src, method, params) {
  if (src.tabId !== s.tabId) return
  if (method === 'Page.screencastFrame') {
    try {
      chrome.debugger.sendCommand({ tabId: s.tabId }, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
    } catch {}
    if (active(s) && !s.fallbackActive) addFrame(s, params.data, 'screencast')
    return
  }
  if (method === 'Page.frameNavigated' && params.frame) {
    const url = typeof params.frame.url === 'string' ? params.frame.url : ''
    if (!urlAllowed(s.tabId, url)) {
      void markProtected(s)
      return
    }
    if (params.frame.parentId) return
    s.currentUrl = url
    if (!active(s) || s.fallbackActive) return
    clearTimeout(s.restartTimer)
    s.restartTimer = setTimeout(() => {
      void restartScreencast(s)
      armFallbackWatchdog(s, 1000)
    }, 150)
  }
}

function stopCapture(s, reason = 'stop') {
  if (s.stopPromise) return s.stopPromise
  s.stoppedAt = Date.now()
  s.stopReason = reason
  s.stopPromise = (async () => {
    clearTimeout(s.watchdog)
    clearTimeout(s.captureTimer)
    clearTimeout(s.maxTimer)
    clearTimeout(s.restartTimer)
    s.fallbackActive = false
    s.unsubscribe?.()
    if (s.screencastActive) {
      s.screencastActive = false
      if (reason !== 'detached' && reason !== 'target_closed') await send(s.tabId, 'Page.stopScreencast', {}, 3000).catch(() => {})
    }
    return true
  })()
  s.stopPromise.then(() => s.resolveStopDone?.(), () => s.resolveStopDone?.())
  return s.stopPromise
}

async function recordStart({ tabId, fps = 3, maxWidth = 640, quality = 68, maxDurationMs = 60000 }) {
  const id = Number(tabId)
  if (sessions.has(id)) throw new Error('RECORD_ACTIVE')
  const s = {
    tabId: id,
    fps: Math.max(1, Math.min(8, Math.round(Number(fps) || 3))),
    maxWidth: clampWidth(maxWidth),
    quality: Math.max(1, Math.min(100, Math.round(Number(quality) || 68))),
    maxDurationMs: Math.max(500, Math.min(600000, Math.round(Number(maxDurationMs) || 60000))),
    startedAt: Date.now(),
    stoppedAt: 0,
    frames: [],
    bytes: 0,
    width: 0,
    height: 0,
    lastFrameAt: 0,
    mode: 'screencast',
    fallbackActive: false,
    captureBusy: false,
    captureErrors: 0,
    screencastActive: false,
    screencastStarting: false,
    restarting: false,
    stopPromise: null,
    stopDone: null,
    resolveStopDone: null,
    currentUrl: '',
    initialUrl: '',
    protectedSite: false,
  }
  s.stopDone = new Promise(resolve => { s.resolveStopDone = resolve })
  sessions.set(id, s)
  try {
    const firstTab = await Promise.resolve().then(() => chrome.tabs.get(id)).catch(() => null)
    const firstUrl = tabUrl(firstTab)
    if (!urlAllowed(id, firstUrl)) throw protectedError()
    s.currentUrl = firstUrl
    s.initialUrl = firstUrl
    await ensure(id)
    if (!(await verifySessionUrl(s))) throw protectedError()
    s.unsubscribe = onCdpEvent((src, method, params) => handleFrameEvent(s, src, method, params))
    s.maxTimer = setTimeout(() => void stopCapture(s, 'max_duration'), s.maxDurationMs)
    armFallbackWatchdog(s, 1000)
    await startScreencast(s)
    if (s.protectedSite) throw protectedError()
    if (!active(s) || sessions.get(id) !== s) throw new Error('RECORD_NOT_STARTED')
    return { tabId: id, recording: true, fps: s.fps, maxWidth: s.maxWidth, quality: s.quality, maxDurationMs: s.maxDurationMs, mode: s.mode }
  } catch (error) {
    clearTimeout(s.watchdog)
    clearTimeout(s.captureTimer)
    clearTimeout(s.maxTimer)
    clearTimeout(s.restartTimer)
    s.unsubscribe?.()
    s.resolveStopDone?.()
    if (sessions.get(id) === s) sessions.delete(id)
    throw error
  }
}

function sampleEvenly(frames, count) {
  if (frames.length <= count) return frames.slice()
  if (count <= 1) return frames.slice(0, 1)
  const out = []
  for (let i = 0; i < count; i++) out.push(frames[Math.round(i * (frames.length - 1) / (count - 1))])
  return out.filter(Boolean)
}

function sampleForOutput(s, needPixels, pixelWidth) {
  const jpegChars = s.frames.reduce((sum, f) => sum + f.jpeg.length, 0)
  let count = Math.min(MAX_FRAMES, s.frames.length)
  if (!needPixels) {
    if (jpegChars <= MAX_OUTPUT_CHARS) return s.frames.slice()
    count = Math.max(1, Math.floor(s.frames.length * MAX_OUTPUT_CHARS / jpegChars))
    return sampleEvenly(s.frames, count)
  }
  const sourceWidth = s.width || pixelWidth || 640
  const width = Math.max(2, Math.floor(Math.min(pixelWidth || sourceWidth, sourceWidth) / 2) * 2)
  const height = Math.max(2, Math.floor(((s.height || width * 0.625) * width / sourceWidth) / 2) * 2)
  const rgbChars = width * height * 4
  const averageJpeg = s.frames.length ? jpegChars / s.frames.length : 0
  const perFrame = rgbChars + averageJpeg
  count = Math.max(1, Math.min(count, Math.floor(MAX_OUTPUT_CHARS / Math.max(1, perFrame))))
  return sampleEvenly(s.frames, count)
}

async function finishRecording(s, { needPixels = true, maxWidth = 640 } = {}) {
  if (s.frameCheckInflight) await s.frameCheckInflight
  if (s.protectedSite || s.stopReason === 'protected_site') throw protectedError()
  if (!(await verifySessionUrl(s))) throw protectedError()
  if (!s.frames.length) throw new Error('RECORD_EMPTY')
  const outputWidth = clampWidth(maxWidth)
  const picked = sampleForOutput(s, needPixels !== false, outputWidth)
  const durationMs = Math.max(0, Math.round((s.stoppedAt || Date.now()) - s.startedAt))
  let pixels = { width: 0, height: 0, frames: [] }
  if (needPixels !== false && picked.length) pixels = await decodeFramesToRgb(picked, outputWidth)
  const pixelByIndex = new Map(pixels.frames.map(f => [f.index, f]))
  const sheet = picked.length ? await buildContactSheet(picked, { cols: 3, rows: 3, cellWidth: 360 }).catch(() => null) : null
  if (!(await verifySessionUrl(s))) throw protectedError()
  return {
    count: picked.length,
    captured: s.frames.length,
    durationMs,
    width: pixels.width || s.width || 0,
    height: pixels.height || s.height || 0,
    mode: s.mode,
    stopReason: s.stopReason,
    frames: picked.map((frame, index) => {
      const pixel = pixelByIndex.get(index)
      return {
        atMs: Math.round(frame.atMs),
        jpeg: frame.jpeg,
        ...(pixel && pixel.rgb ? { rgb: pixel.rgb } : {}),
      }
    }),
    contactSheet: sheet && { data: sheet.data, width: sheet.width, height: sheet.height, format: 'jpeg' },
  }
}

async function recordStop({ tabId, needPixels = true, maxWidth = 640 }) {
  const id = Number(tabId)
  const s = sessions.get(id)
  if (!s) throw new Error('RECORD_NOT_STARTED')
  await stopCapture(s, 'stop')
  sessions.delete(id)
  return finishRecording(s, { needPixels, maxWidth: clampWidth(maxWidth) })
}

async function recordClip({ tabId, durationMs = 5000, fps = 3, maxWidth = 640, quality = 68, needPixels = true }) {
  const duration = Math.max(200, Math.min(60000, Math.round(Number(durationMs) || 5000)))
  await recordStart({ tabId, fps, maxWidth, quality, maxDurationMs: duration + 1500 })
  const s = sessions.get(Number(tabId))
  if (!s) throw new Error('RECORD_NOT_STARTED')
  await Promise.race([sleep(duration), s.stopDone])
  return recordStop({ tabId, needPixels, maxWidth })
}

function discardSession(tabId, reason = 'target_closed') {
  const id = Number(tabId)
  const s = sessions.get(id)
  if (!s) return
  s.frames = []
  s.bytes = 0
  if (!s.stopPromise) void stopCapture(s, reason)
  sessions.delete(id)
}

function handleRecordTabUpdated(tabId, change) {
  const s = sessions.get(Number(tabId))
  if (!s || !change || typeof change.url !== 'string') return
  s.currentUrl = change.url
  if (!urlAllowed(s.tabId, change.url)) void markProtected(s)
}

function initRecord() {
  if (!wired) {
    wired = true
    shouldKeepAlive((tabId) => active(sessions.get(Number(tabId))))
    onTabDetached((tabId, reason) => {
      const id = Number(tabId)
      const s = sessions.get(id)
      if (!s) return
      if (reason === 'target_closed') discardSession(id, 'target_closed')
      else void stopCapture(s, 'detached')
    })
    chrome.tabs?.onUpdated?.addListener(handleRecordTabUpdated)
    chrome.tabs?.onRemoved?.addListener((tabId) => discardSession(tabId, 'target_closed'))
  }
  registerOps({ shotMarked, recordStart, recordStop, recordClip })
  return true
}

export {
  initRecord,
  shotMarked,
  recordStart,
  recordStop,
  recordClip,
  sessions as recordSessions,
  stopCapture as stopRecordCapture,
  MAX_FRAMES,
  MAX_BYTES,
}

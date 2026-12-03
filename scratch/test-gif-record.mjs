/**
 * Set-of-Mark / GIF / browser_record 无浏览器单测。
 *   node scratch/test-gif-record.mjs
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gif-record-'))
fs.chmodSync(root, 0o700)
const socket = process.platform === 'win32' ? `\\\\.\\pipe\\dsh-gif-record-${crypto.randomUUID()}` : path.join(root, 'bridge.sock')
const tokenFile = path.join(root, 'bridge.token')
fs.writeFileSync(tokenFile, `fixture\n${socket}\n`, { mode: 0o600 })
process.env.DSH_BRIDGE_DIR = root
process.env.DSH_BRIDGE_SOCK = socket
process.env.DSH_BRIDGE_TOKEN = tokenFile

const zh = (await import('../plugin/i18n/zh.js')).default
Object.assign(zh, {
  'err.gifSize': 'bad gif size',
  'err.gifFrames': 'gif needs frames',
  'err.gifFrameSize': 'bad gif frame pixels',
  'err.recordName': 'cannot choose recording filename',
  'err.recordEmpty': 'recording has no frames',
  'err.recordPixels': 'recording has no pixels',
  'err.recordDir': 'recording directory unavailable',
  'err.recordFps': 'fps must be %min..%max',
  'err.recordWidth': 'maxWidth must be %min..%max',
  'err.recordDuration': 'duration must be %min..%max seconds',
  'err.recordNeedsExt': 'upgrade extension for recording',
  'err.recordActive': 'recording already active',
  'err.recordNotStarted': 'recording not started',
  'tool.record.desc': 'record page video or gif',
  'tool.record.action': 'start, stop or clip',
  'tool.record.durationSec': 'duration seconds',
  'tool.record.fps': 'frames per second',
  'tool.record.maxWidth': 'maximum frame width',
  'tool.record.format': 'gif, mp4 or webm',
  'tool.record.to': 'downloads or workdir',
  'tool.record.filename': 'output filename',
  'res.record.started': 'recording started %seconds s %fps fps width %width',
  'res.record.done': 'saved %file (%size, %format, %count frames, %seconds s)%warning',
  'res.record.ffmpegMissing': ' ffmpeg missing, gif fallback',
  'res.record.ffmpegFailed': ' ffmpeg failed, gif fallback',
  'card.record': 'Record',
  'tool.screenshot.marks': 'draw numbered element marks',
  'tool.screenshot.maxWidth': 'maximum image width',
  'err.shotWidth': 'maxWidth must be 0..4096',
  'res.shot.marksLegend': '\nMARKS %legend %more',
  'res.shot.marksLegacy': '\nUPGRADE %legend %more',
  'res.shot.marksElement': '\nELEMENT-MARKS %legend %more',
  'res.shot.marksUnavailable': '\nUNAVAILABLE %legend %more',
  'res.shot.marksMore': '+%count',
  'res.shot.marksEmpty': 'no marks',
})

const { encodeGif, lzwEncode, quantize, PALETTE } = await import('../plugin/features/gif.js')
const imaging = await import('../plugin/vendor/extension/sw/imaging.js')
const { saveRecording, mediaName, frameDelays } = await import('../plugin/features/record.js')
const { S, resetState } = await import('../plugin/vendor/extension/sw/state.js')
const { initConfirm, loadProtectedSites, addProtectedSite } = await import('../plugin/vendor/extension/sw/confirm.js')
const { initRecord, recordSessions, MAX_BYTES } = await import('../plugin/vendor/extension/sw/record.js')
const { getOps } = await import('../plugin/vendor/extension/sw/ops.js')
const { buildScreenshot } = await import('../plugin/tools/screenshot.js')
const { buildRecord } = await import('../plugin/tools/record.js')

const JPEG = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAAGAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDmqKKK8w/Qz//Z'
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
let passed = 0
async function check(name, fn) {
  await fn()
  passed++
  console.log(`✓ ${name}`)
}

function decodeLzw(bytes, minCodeSize = 8) {
  const clear = 1 << minCodeSize
  const eoi = clear + 1
  let width, next, prev, acc = 0, bits = 0, pos = 0
  let prefix, suffix
  const out = []
  const reset = () => {
    width = minCodeSize + 1
    next = eoi + 1
    prev = -1
    prefix = new Int16Array(4096)
    suffix = new Uint8Array(4096)
  }
  reset()
  const firstChar = (code) => {
    while (code >= clear) code = prefix[code]
    return code
  }
  const emit = (code) => {
    const stack = []
    let c = code
    while (c >= clear) {
      stack.push(suffix[c])
      c = prefix[c]
    }
    const first = c
    stack.push(c)
    for (let i = stack.length - 1; i >= 0; i--) out.push(stack[i])
    return first
  }
  while (pos < bytes.length || bits >= width) {
    while (bits < width && pos < bytes.length) {
      acc |= bytes[pos++] << bits
      bits += 8
    }
    if (bits < width) break
    const code = acc & ((1 << width) - 1)
    acc >>= width
    bits -= width
    if (code === clear) { reset(); continue }
    if (code === eoi) break
    if (prev < 0) {
      if (code >= clear) throw new Error(`bad first code ${code}`)
      out.push(code)
      prev = code
      continue
    }
    const incode = code
    let first
    if (code === next) {
      first = emit(prev)
      out.push(first)
    } else if (code < next) {
      first = emit(code)
    } else {
      throw new Error(`bad code ${code}, next ${next}`)
    }
    if (next < 4096) {
      prefix[next] = prev
      suffix[next] = first
      next++
      if (next >= (1 << width) && width < 12) width++
    }
    prev = incode
  }
  return Uint8Array.from(out)
}

function parseGif(buf) {
  assert.equal(buf.subarray(0, 6).toString('ascii'), 'GIF89a')
  const width = buf.readUInt16LE(6)
  const height = buf.readUInt16LE(8)
  let pos = 13 + 768
  const frames = []
  const delays = []
  let loop = null
  const skipSubblocks = () => {
    for (;;) {
      const size = buf[pos++]
      if (!size) return
      pos += size
    }
  }
  while (pos < buf.length) {
    const introducer = buf[pos++]
    if (introducer === 0x3b) break
    if (introducer === 0x21) {
      const label = buf[pos++]
      if (label === 0xf9) {
        const size = buf[pos++]
        assert.equal(size, 4)
        delays.push(buf.readUInt16LE(pos + 1))
        pos += 4
        assert.equal(buf[pos++], 0)
      } else {
        const fixed = buf[pos++]
        const head = buf.subarray(pos, pos + fixed).toString('ascii')
        pos += fixed
        if (label === 0xff && head === 'NETSCAPE2.0') {
          const size = buf[pos++]
          assert.equal(size, 3)
          assert.equal(buf[pos++], 1)
          loop = buf.readUInt16LE(pos)
          pos += 2
          assert.equal(buf[pos++], 0)
        } else skipSubblocks()
      }
      continue
    }
    assert.equal(introducer, 0x2c)
    const image = {
      left: buf.readUInt16LE(pos), top: buf.readUInt16LE(pos + 2),
      width: buf.readUInt16LE(pos + 4), height: buf.readUInt16LE(pos + 6), packed: buf[pos + 8],
    }
    pos += 9
    if (image.packed & 0x80) pos += 3 * (2 ** ((image.packed & 7) + 1))
    image.minCodeSize = buf[pos++]
    const parts = []
    for (;;) {
      const size = buf[pos++]
      if (!size) break
      parts.push(buf.subarray(pos, pos + size))
      pos += size
    }
    image.data = Buffer.concat(parts)
    frames.push(image)
  }
  return { width, height, frames, delays, loop }
}

function solidRgb(width, height, [r, g, b]) {
  const rgb = new Uint8Array(width * height * 3)
  for (let i = 0; i < width * height; i++) {
    rgb[i * 3] = r
    rgb[i * 3 + 1] = g
    rgb[i * 3 + 2] = b
  }
  return rgb
}

await check('GIF89a 头部、循环扩展、帧延迟、尾字节与独立 LZW 像素还原', () => {
  const width = 24, height = 16
  const color = [102, 85, 102]
  const rgb = solidRgb(width, height, color)
  const gif = encodeGif({
    width, height, loop: 0,
    frames: [{ rgb, delayCs: 5 }, { rgb, delayCs: 1 }, { rgb, delayCs: 12 }],
  })
  assert.equal(gif.subarray(0, 6).toString(), 'GIF89a')
  assert.equal(gif.at(-1), 0x3b)
  assert.ok(gif.includes(Buffer.from('NETSCAPE2.0', 'ascii')))
  const parsed = parseGif(gif)
  assert.equal(parsed.width, width)
  assert.equal(parsed.height, height)
  assert.equal(parsed.loop, 0)
  assert.equal(parsed.frames.length, 3)
  assert.deepEqual(parsed.delays, [5, 2, 12])
  const decoded = decodeLzw(parsed.frames[0].data, parsed.frames[0].minCodeSize)
  assert.equal(decoded.length, width * height)
  const index = quantize(...color)
  assert.ok(decoded.every(v => v === index))
  assert.deepEqual([...PALETTE.subarray(index * 3, index * 3 + 3)], color)
})

await check('LZW 变长编码、12-bit 满表重置可被独立解码器逐字节还原', () => {
  let seed = 0x12345678
  const random = () => {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    return (seed >>> 0) / 0xffffffff
  }
  const input = new Uint8Array(120000)
  for (let i = 0; i < input.length; i++) input[i] = Math.floor(random() * 252)
  const encoded = lzwEncode(input)
  const decoded = decodeLzw(encoded)
  assert.equal(decoded.length, input.length)
  assert.ok(Buffer.compare(Buffer.from(input), Buffer.from(decoded)) === 0)
})

await check('640×400 单帧 GIF 编码低于 30ms', () => {
  const width = 640, height = 400
  const rgb = new Uint8Array(width * height * 3)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 3
      const c = x < 420 ? 238 : 180 + ((x + y) % 30)
      rgb[p] = c
      rgb[p + 1] = c
      rgb[p + 2] = c
    }
  }
  const start = performance.now()
  encodeGif({ width, height, frames: [{ rgb, delayCs: 33 }] })
  assert.ok(performance.now() - start < 30)
})

await check('GIF 落盘 0600、重名不覆盖、无 ffmpeg 显式 mp4 自动回退 gif', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'save-'))
  const width = 8, height = 6
  const rgb = Buffer.from(solidRgb(width, height, [102, 85, 102])).toString('base64')
  const result = {
    width, height, count: 2, durationMs: 600,
    frames: [0, 300].map(atMs => ({ atMs, jpeg: JPEG, rgb })),
  }
  const missing = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) }
  const one = await saveRecording(result, { format: 'mp4', fps: 3, dir, filename: 'demo', run: missing })
  assert.equal(one.format, 'gif')
  assert.equal(one.fallback, 'missing')
  assert.equal(path.basename(one.file), 'demo.gif')
  assert.equal(fs.readFileSync(one.file).subarray(0, 6).toString(), 'GIF89a')
  if (process.platform !== 'win32') assert.equal(fs.statSync(one.file).mode & 0o777, 0o600)
  const before = fs.readFileSync(one.file)
  const two = await saveRecording(result, { format: 'gif', fps: 3, dir, filename: 'demo', run: missing })
  assert.equal(path.basename(two.file), 'demo (1).gif')
  assert.ok(fs.readFileSync(one.file).equals(before))
  assert.deepEqual(frameDelays([{ atMs: 0 }, { atMs: 280 }, { atMs: 700 }], 3, 1000), [28, 42, 33])
  assert.equal(mediaName('x.mp4', 'gif'), 'x.gif')
})

await check('ffmpeg 用 execFile 参数数组喂 JPEG 帧，成功时产出显式 mp4', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'video-'))
  const width = 8, height = 6
  const rgb = Buffer.from(solidRgb(width, height, [102, 85, 102])).toString('base64')
  const result = {
    width, height, count: 2, durationMs: 600,
    frames: [{ atMs: 0, jpeg: JPEG, rgb }, { atMs: 300, jpeg: JPEG, rgb }],
  }
  const seen = []
  const fakeFfmpeg = (cmd, args, options) => {
    seen.push({ cmd, args, options })
    if (args[0] === '-version') return Buffer.from('ffmpeg')
    fs.writeFileSync(args.at(-1), 'mp4-video')
    return Buffer.from('')
  }
  const saved = await saveRecording(result, { format: 'mp4', fps: 3, dir, filename: 'movie', run: fakeFfmpeg })
  assert.equal(saved.format, 'mp4')
  assert.equal(saved.fallback, '')
  assert.equal(path.basename(saved.file), 'movie.mp4')
  assert.equal(fs.readFileSync(saved.file, 'utf8'), 'mp4-video')
  const encode = seen.find(x => x.args[0] !== '-version')
  assert.equal(encode.cmd, 'ffmpeg')
  assert.ok(encode.args.includes('image2pipe'))
  assert.ok(encode.args.includes('mjpeg'))
  assert.ok(Buffer.concat(result.frames.map(f => Buffer.from(f.jpeg, 'base64'))).equals(encode.options.input))
})

function installCanvasMock() {
  const oldCreate = globalThis.createImageBitmap
  const oldCanvas = globalThis.OffscreenCanvas
  const canvases = []
  globalThis.createImageBitmap = async (blob) => {
    await blob.arrayBuffer()
    return {
      width: 800,
      height: 500,
      close() {
        this.width = 0
        this.height = 0
      },
    }
  }
  class MockOffscreenCanvas {
    constructor(width, height) {
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) throw new TypeError('bad canvas size')
      this.width = width
      this.height = height
      this.draws = []
      this.texts = []
      this.fillRects = []
      this.strokeRects = []
      this.contextOptions = null
      canvases.push(this)
    }
    getContext(_type, opts) {
      const canvas = this
      canvas.contextOptions = opts || null
      return {
        canvas,
        imageSmoothingEnabled: true,
        imageSmoothingQuality: 'high',
        save() {}, restore() {}, beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {}, rect() {}, clip() {},
        fill() {}, stroke() {},
        fillRect(...args) { canvas.fillRects.push(args) },
        strokeRect(...args) { canvas.strokeRects.push(args) },
        measureText: (text) => { canvas.texts.push(`measure:${text}`); return { width: String(text).length * 7 } },
        fillText(text) { canvas.texts.push(String(text)) },
        drawImage(...args) { canvas.draws.push(args) },
        getImageData(x, y, width, height) {
          const data = new Uint8Array(width * height * 4)
          for (let yy = 0; yy < height; yy++) {
            for (let xx = 0; xx < width; xx++) {
              const p = (yy * width + xx) * 4
              data[p] = (xx + 17) % 256
              data[p + 1] = (yy + 29) % 256
              data[p + 2] = (xx + yy + 43) % 256
              data[p + 3] = 255
            }
          }
          return { data }
        },
      }
    }
    async convertToBlob({ type }) {
      const bytes = Buffer.concat([Buffer.from(JPEG, 'base64'), Buffer.from([this.width & 255, this.height & 255])])
      return new Blob([bytes], { type })
    }
  }
  globalThis.OffscreenCanvas = MockOffscreenCanvas
  return {
    canvases,
    restore() {
      if (oldCreate === undefined) delete globalThis.createImageBitmap
      else globalThis.createImageBitmap = oldCreate
      if (oldCanvas === undefined) delete globalThis.OffscreenCanvas
      else globalThis.OffscreenCanvas = oldCanvas
    },
  }
}

await check('imaging：缩放、Set-of-Mark 标签、RGB 解码与 3×3 关键帧拼图', async () => {
  const mock = installCanvasMock()
  try {
    const down = await imaging.downscaleBitmap(JPEG, 'image/jpeg', 400, 'jpeg', 80)
    assert.equal(down.width, 400)
    assert.equal(down.height, 250)
    assert.notEqual(down.data, JPEG)
    const marked = await imaging.drawMarks(JPEG, 'image/jpeg', [
      { ref: 1, x: 10, y: 20, width: 100, height: 40, role: 'link' },
      { ref: 2, x: 200, y: 20, width: 80, height: 30, role: 'button' },
      { ref: '1'.repeat(50000), x: 300, y: 20, width: 80, height: 30, role: 'button' },
    ], 800, 'jpeg', 82)
    assert.equal(marked.marked, true)
    const markCanvas = mock.canvases.find(c => c.strokeRects.length === 2)
    assert.ok(markCanvas, 'drawMarks 应只绘制 2 个合法整数 ref 的框并忽略恶意超长 ref')
    // [1] = 11+10+11 = 32 像素，[2] = 11+15+11 = 37 像素，分别落在左右两个区域
    const leftPixels = markCanvas.fillRects.filter(([x]) => x < 150)
    const rightPixels = markCanvas.fillRects.filter(([x]) => x >= 150)
    assert.equal(leftPixels.length, 32)
    assert.equal(rightPixels.length, 37)
    const decoded = await imaging.decodeFramesToRgb([{ atMs: 0, jpeg: JPEG }, { atMs: 333, jpeg: JPEG }], 640)
    assert.equal(decoded.width, 640)
    assert.equal(decoded.height, 400)
    assert.equal(decoded.frames.length, 2)
    const rgb = Buffer.from(decoded.frames[0].rgb, 'base64')
    assert.equal(rgb.length, 640 * 400 * 3)
    assert.deepEqual([...rgb.subarray(0, 3)], [17, 29, 43])
    const sheet = await imaging.buildContactSheet([
      { atMs: 0, jpeg: JPEG }, { atMs: 1000, jpeg: JPEG }, { atMs: 2000, jpeg: JPEG },
    ], { cols: 3, rows: 3, cellWidth: 360 })
    assert.equal(sheet.width, 1080)
    assert.equal(sheet.height, 672)
    assert.ok(sheet.data)
    assert.equal(Buffer.from(sheet.data, 'base64').subarray(0, 2).toString('hex'), 'ffd8')
    const sheetCanvas = mock.canvases[mock.canvases.length - 1]
    assert.equal(sheetCanvas.draws.length, 3)
    assert.ok(sheetCanvas.fillRects.length > 20, 'contactSheet 应自绘像素时间戳而非系统字体')
    assert.ok(mock.canvases.every(c => c.texts.length === 0 && c.contextOptions?.willReadFrequently === true),
      '所有画布均不得调用 fillText/measureText 且必须启用 willReadFrequently')
  } finally {
    mock.restore()
  }
})

function emitCdp(tabId, method, params) {
  for (const fn of [...S.cdpEvents]) fn({ tabId }, method, params)
}

function emitDetach(tabId, reason = 'target_closed') {
  for (const fn of [...S.tabDetached]) fn(tabId, reason)
}

function chromeEvent() {
  const listeners = new Set()
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    emit: (...args) => [...listeners].map((fn) => fn(...args)),
  }
}

function installChrome({ screencast = true } = {}) {
  const calls = []
  const timers = []
  const muteTabs = new Set()
  const tabUrls = new Map()
  const tabsOnUpdated = chromeEvent()
  const tabsOnRemoved = chromeEvent()
  const storageOnChanged = chromeEvent()
  const storageData = { protectedSites: [] }
  globalThis.chrome = {
    tabs: {
      get: async (id) => ({ id, pinned: true, windowId: 1, url: tabUrls.get(Number(id)) || `https://example.test/${id}`, title: `Tab ${id}` }),
      onUpdated: tabsOnUpdated,
      onRemoved: tabsOnRemoved,
    },
    storage: {
      local: {
        get: async (key) => key === 'protectedSites' ? { protectedSites: [...storageData.protectedSites] } : {},
        set: async (value) => {
          if (Array.isArray(value.protectedSites)) {
            storageData.protectedSites = [...value.protectedSites]
            storageOnChanged.emit({ protectedSites: { newValue: [...storageData.protectedSites] } }, 'local')
          }
        },
      },
      onChanged: storageOnChanged,
    },
    windows: { onRemoved: chromeEvent() },
    scripting: {
      executeScript: async (o) => [{ frameId: 0, result: tabUrls.get(Number(o?.target?.tabId)) || `https://example.test/${o?.target?.tabId}` }],
    },
    action: {
      setBadgeText() {}, setBadgeBackgroundColor() {}, setBadgeTextColor() {}, setTitle() {}, setIcon() {},
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async ({ tabId }, method, params) => {
        calls.push({ tabId, method, params })
        if (method === 'Page.captureScreenshot') return { data: JPEG }
        if (method === 'Page.startScreencast' && screencast && !muteTabs.has(tabId)) {
          for (const ms of [20, 140, 260]) {
            timers.push(setTimeout(() => emitCdp(tabId, 'Page.screencastFrame', { sessionId: 1, data: JPEG }), ms))
          }
        }
        if (method === 'Runtime.evaluate') return { result: { value: 1 } }
        return {}
      },
    },
  }
  return {
    calls,
    timers,
    muteTabs,
    setUrl(id, url) {
      tabUrls.set(Number(id), url)
      tabsOnUpdated.emit(Number(id), { url }, { id: Number(id), url })
    },
  }
}

resetState()
const world = installChrome({ screencast: true })
initConfirm()
await loadProtectedSites()
initRecord()
const ops = getOps()

await check('shotMarked 抓图并返回 JPEG 尺寸；录屏 start/stop 收 screencast 帧且同 tab 拒绝并发', async () => {
  const shot = await ops.shotMarked({ tabId: 9, format: 'jpeg', quality: 75, maxWidth: 0 })
  assert.equal(shot.data, JPEG)
  assert.deepEqual([shot.width, shot.height], [8, 6])
  const pair = await Promise.allSettled([
    ops.recordStart({ tabId: 1, fps: 8, maxWidth: 640, maxDurationMs: 5000 }),
    ops.recordStart({ tabId: 1, fps: 8, maxWidth: 640, maxDurationMs: 5000 }),
  ])
  assert.equal(pair.filter(x => x.status === 'fulfilled').length, 1)
  assert.equal(pair.filter(x => x.status === 'rejected' && /RECORD_ACTIVE/.test(x.reason.message)).length, 1)
  await sleep(330)
  const result = await ops.recordStop({ tabId: 1, needPixels: false, maxWidth: 640 })
  assert.ok(result.count >= 2, `count ${result.count}`)
  assert.equal(result.mode, 'screencast')
  assert.ok(result.frames.every(f => f.jpeg === JPEG && !f.rgb))
  assert.ok(world.calls.some(c => c.method === 'Page.stopScreencast'))
})

await check('shotMarked 画布异常时降级返回原截图且不标 marks', async () => {
  const mock = installCanvasMock()
  globalThis.OffscreenCanvas = class BrokenCanvas {
    constructor() { throw new TypeError('canvas broken') }
  }
  try {
    const shot = await ops.shotMarked({
      tabId: 9, format: 'jpeg', quality: 75, maxWidth: 640,
      marks: [{ ref: 1, x: 1, y: 1, width: 4, height: 4, role: 'link' }], viewportWidth: 800,
    })
    assert.equal(shot.data, JPEG)
    assert.equal(shot.marked, false)
    assert.deepEqual([shot.width, shot.height], [8, 6])
  } finally {
    mock.restore()
  }
})

await check('后台标签页 1000ms 无 screencast 帧时自动切 captureScreenshot，绝不空录', async () => {
  world.calls.length = 0
  world.muteTabs.add(2) // 模拟 startScreencast 成功但后台完全不出帧
  await ops.recordStart({ tabId: 2, fps: 8, maxWidth: 640, maxDurationMs: 5000 })
  await sleep(1450)
  const result = await ops.recordStop({ tabId: 2, needPixels: false })
  assert.equal(result.mode, 'fallback')
  assert.ok(result.count >= 3, `fallback count ${result.count}`)
  assert.ok(world.calls.filter(c => c.method === 'Page.captureScreenshot').length >= 3)
})

await check('recordClip 自动录满停止；target_closed 立刻清会话释放帧内存', async () => {
  const clip = await ops.recordClip({ tabId: 3, durationMs: 300, fps: 8, maxWidth: 640, needPixels: false })
  assert.ok(clip.count >= 1)
  assert.ok(clip.durationMs >= 250)
  await ops.recordStart({ tabId: 4, fps: 8, maxDurationMs: 5000 })
  emitDetach(4)
  assert.equal(recordSessions.has(4), false)
  await assert.rejects(ops.recordStop({ tabId: 4, needPixels: false }), /RECORD_NOT_STARTED/)
  await ops.recordStart({ tabId: 11, fps: 8, maxDurationMs: 5000 })
  globalThis.chrome.tabs.onRemoved.emit(11)
  assert.equal(recordSessions.has(11), false)
})

await check('recordClip 撞到字节上限立即收尾，不傻等完整时长', async () => {
  const started = Date.now()
  const clipPromise = ops.recordClip({ tabId: 12, durationMs: 2000, fps: 8, maxWidth: 640, needPixels: false })
  await sleep(30)
  const s = recordSessions.get(12)
  assert.ok(s && s.frames.length >= 1)
  s.bytes = MAX_BYTES
  const clip = await clipPromise
  assert.ok(Date.now() - started < 1000, `clip took ${Date.now() - started}ms`)
  assert.equal(clip.stopReason, 'limit')
  assert.ok(clip.count >= 1)
})

await check('输出帧字节超限自动均匀抽帧，保留首尾时间轴', async () => {
  world.muteTabs.add(5)
  await ops.recordStart({ tabId: 5, fps: 8, maxDurationMs: 5000 })
  const s = recordSessions.get(5)
  const big = 'A'.repeat(1000000)
  s.frames = Array.from({ length: 30 }, (_, i) => ({ atMs: i * 1000, jpeg: big }))
  s.bytes = 30000000
  const result = await ops.recordStop({ tabId: 5, needPixels: false })
  assert.ok(result.count < 30, `sampled ${result.count}`)
  assert.equal(result.frames[0].atMs, 0)
  assert.equal(result.frames.at(-1).atMs, 29000)
})

await check('录屏途中跳入未放行受保护网站：立即停录、清空帧、不重启且拒绝交付', async () => {
  await addProtectedSite('protected.test')
  await ops.recordStart({ tabId: 6, fps: 8, maxWidth: 640, maxDurationMs: 5000 })
  await sleep(330)
  const s = recordSessions.get(6)
  assert.ok(s && s.frames.length >= 2)
  const startsBefore = world.calls.filter(c => c.tabId === 6 && c.method === 'Page.startScreencast').length
  world.setUrl(6, 'https://protected.test/account')
  emitCdp(6, 'Page.frameNavigated', { frame: { url: 'https://protected.test/account' } })
  assert.ok(s.stopPromise)
  await s.stopPromise
  assert.equal(s.stopReason, 'protected_site')
  assert.equal(s.frames.length, 0)
  await assert.rejects(ops.recordStop({ tabId: 6, needPixels: false }), /USER_DENIED_SENSITIVE/)
  const startsAfter = world.calls.filter(c => c.tabId === 6 && c.method === 'Page.startScreencast').length
  assert.equal(startsAfter, startsBefore)
})

await check('自动停录后 shouldKeepAlive 立即放开空闲 detach', async () => {
  await ops.recordStart({ tabId: 7, fps: 8, maxWidth: 640, maxDurationMs: 500 })
  assert.equal([...S.keepAlive].some(fn => fn(7)), true)
  await sleep(700)
  const s = recordSessions.get(7)
  assert.ok(s && s.stopPromise)
  assert.equal([...S.keepAlive].some(fn => fn(7)), false)
  await ops.recordStop({ tabId: 7, needPixels: false }).catch(() => {})
  assert.equal(recordSessions.has(7), false)
})

await check('ffmpeg 发布硬链 EXDEV 时降级独占复制，不误报 ffmpeg 失败', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'exdev-'))
  const fakeFfmpeg = (cmd, args) => {
    if (args[0] === '-version') return Buffer.from('ffmpeg')
    fs.writeFileSync(args.at(-1), 'copied-mp4')
    return Buffer.from('')
  }
  const oldLinkSync = fs.linkSync
  fs.linkSync = () => { throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' }) }
  try {
    const saved = await saveRecording(makeRecording(), { format: 'mp4', fps: 3, dir, filename: 'copy', run: fakeFfmpeg })
    assert.equal(saved.format, 'mp4')
    assert.equal(saved.fallback, '')
    assert.equal(fs.readFileSync(path.join(dir, 'copy.mp4'), 'utf8'), 'copied-mp4')
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'copy.mp4')).mode & 0o777, 0o600)
  } finally {
    fs.linkSync = oldLinkSync
  }
})

function makeRecording() {
  const width = 8, height = 6
  const rgb = Buffer.from(solidRgb(width, height, [102, 85, 102])).toString('base64')
  return {
    count: 3,
    durationMs: 700,
    width,
    height,
    contactSheet: { data: JPEG, width: 24, height: 18, format: 'jpeg' },
    frames: [0, 300, 600].map(atMs => ({ atMs, jpeg: JPEG, rgb })),
  }
}

const bridgeState = { noShotMarked: false, record: makeRecording() }
const records = []
const server = net.createServer((connection) => {
  let buffer = ''
  connection.setEncoding('utf8')
  connection.on('data', (chunk) => {
    buffer += chunk
    const at = buffer.indexOf('\n')
    if (at < 0) return
    const msg = JSON.parse(buffer.slice(0, at))
    const { id, op, args } = msg
    const reply = (obj) => connection.end(JSON.stringify({ id, ...obj }) + '\n')
    try {
      records.push({ op, args })
      let result
      if (op === 'tabs') result = [{ id: 8, url: 'https://example.test/page', title: 'Fixture' }]
      else if (op === 'shotMarked') {
        if (bridgeState.noShotMarked) throw new Error('未知操作: shotMarked')
        result = { data: JPEG, format: args.format, width: 640, height: 400, url: 'https://example.test/page', title: 'Fixture', marked: !!args.marks }
      } else if (op === 'shot') result = { data: JPEG, format: args.format, url: 'https://example.test/page', title: 'Fixture' }
      else if (op === 'recordClip') result = bridgeState.record
      else if (op === 'recordStart') result = { recording: true, fps: args.fps, maxWidth: args.maxWidth }
      else if (op === 'recordStop') result = bridgeState.record
      else if (op === 'eval') {
        const js = args.expression
        if (js.includes('state.refs && state.refs.get(n)')) result = { value: { marks: [{ ref: 1, x: 10, y: 20, width: 100, height: 30 }], viewportWidth: 800 } }
        else if (js.includes('window.devicePixelRatio')) result = { value: 2 }
        else if (js.includes('const el = document.querySelector')) result = { value: { x: 0, y: 0, width: 400, height: 200 } }
        else result = { value: { rows: [{ ref: 1, line: '[1] link "Docs"' }], count: 1, outside: 0, title: 'Fixture', url: 'https://example.test/page', documentId: 'doc' } }
      } else if (op === 'cdp') {
        if (args.method === 'Page.getLayoutMetrics') result = { result: { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 } } }
        else if (args.method === 'Page.captureScreenshot') result = { result: { data: JPEG } }
        else result = { result: {} }
      } else result = {}
      reply({ ok: true, result })
    } catch (error) {
      reply({ ok: false, error: error.message })
    }
  })
})
await new Promise((resolve, reject) => server.listen(socket, resolve).once('error', reject))

const savedImages = []
const attachmentsApi = {
  saveImages: async (images) => {
    savedImages.push(...images)
    return images.map((_, i) => `image-${savedImages.length - images.length + i}`)
  },
}
const resolveTab = async () => 8

await check('browser_screenshot marks 走 shotMarked，传 maxWidth、视口比例与紧凑图例', async () => {
  const tool = buildScreenshot({ resolveTab, getAttachments: () => attachmentsApi, TAB: 'tab', REF: 'ref' })
  const out = await tool.execute({ tab: '8', mode: 'viewport', marks: true }, { sessionId: 'fixture' })
  const marked = records.findLast(r => r.op === 'shotMarked')
  assert.equal(marked.args.maxWidth, 1280)
  assert.equal(marked.args.viewportWidth, 800)
  assert.equal(marked.args.marks.length, 1)
  assert.equal(marked.args.marks[0].role, 'link')
  assert.match(out.text, /\[1\] link "Docs"/)
  assert.ok(savedImages.length >= 1)
  const rendered = tool.output.render({}, out)
  assert.equal(rendered.some(block => block.type === 'image'), true)
})

await check('老扩展 viewport 降级用 CDP clip.scale 缩图，marks 返图例和升级提示', async () => {
  bridgeState.noShotMarked = true
  records.length = 0
  const tool = buildScreenshot({ resolveTab, getAttachments: () => attachmentsApi, TAB: 'tab', REF: 'ref' })
  const out = await tool.execute({ tab: '8', mode: 'viewport', marks: true, maxWidth: 800 }, { sessionId: 'fixture' })
  const capture = records.findLast(r => r.op === 'cdp' && r.args.method === 'Page.captureScreenshot')
  assert.equal(capture.args.params.clip.scale, 0.5)
  assert.match(out.text, /UPGRADE/)
  assert.match(out.text, /\[1\] link "Docs"/)
})

await check('老扩展 element 截图也用 clip.scale 按 maxWidth 省 token', async () => {
  bridgeState.noShotMarked = true
  records.length = 0
  const tool = buildScreenshot({ resolveTab, getAttachments: () => attachmentsApi, TAB: 'tab', REF: 'ref' })
  await tool.execute({ tab: '8', mode: 'element', selector: '#target', maxWidth: 400 }, { sessionId: 'fixture' })
  const capture = records.findLast(r => r.op === 'cdp' && r.args.method === 'Page.captureScreenshot')
  assert.equal(capture.args.params.clip.width, 400)
  assert.equal(capture.args.params.clip.scale, 0.5)
})

await check('browser_record 默认 gif 落盘、关键帧附件、重名不覆盖', async () => {
  const outdir = fs.mkdtempSync(path.join(root, 'tool-record-'))
  const missing = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) }
  const tool = buildRecord({ resolveTab, getAttachments: () => attachmentsApi, TAB: 'tab', run: missing })
  const exec = { sessionId: 'fixture', agent: { session: { header: { cwd: outdir } } } }
  const one = await tool.execute({ tab: '8', action: 'clip', durationSec: 1, to: 'workdir', filename: 'rec' }, exec)
  const two = await tool.execute({ tab: '8', action: 'clip', durationSec: 1, to: 'workdir', filename: 'rec' }, exec)
  assert.ok(one.text.includes('rec.gif'), one.text)
  assert.ok(two.text.includes('rec (1).gif'), two.text)
  assert.equal(fs.readFileSync(path.join(outdir, 'rec.gif')).subarray(0, 6).toString(), 'GIF89a')
  assert.ok(fs.existsSync(path.join(outdir, 'rec (1).gif')))
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(outdir, 'rec.gif')).mode & 0o777, 0o600)
  const rendered = tool.output.render({}, one)
  assert.equal(rendered.some(block => block.type === 'image'), true)
})

await check('browser_record 显式 mp4 且无 ffmpeg 时保底 gif并说明；有 ffmpeg 时输出真 mp4', async () => {
  const outdir = fs.mkdtempSync(path.join(root, 'tool-video-'))
  const missing = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) }
  const fallbackTool = buildRecord({ resolveTab, getAttachments: () => attachmentsApi, TAB: 'tab', run: missing })
  const exec = { sessionId: 'fixture', agent: { session: { header: { cwd: outdir } } } }
  const fallback = await fallbackTool.execute({ tab: '8', action: 'clip', durationSec: 1, format: 'mp4', to: 'workdir', filename: 'fallback' }, exec)
  assert.match(fallback.text, /ffmpeg missing/)
  assert.ok(fs.existsSync(path.join(outdir, 'fallback.gif')))

  const fake = (cmd, args) => {
    if (args[0] === '-version') return Buffer.from('ffmpeg')
    fs.writeFileSync(args.at(-1), 'real-mp4')
    return Buffer.from('')
  }
  const videoTool = buildRecord({ resolveTab, getAttachments: () => attachmentsApi, TAB: 'tab', run: fake })
  const video = await videoTool.execute({ tab: '8', action: 'clip', durationSec: 1, format: 'mp4', to: 'workdir', filename: 'movie' }, exec)
  assert.ok(fs.existsSync(path.join(outdir, 'movie.mp4')))
  assert.equal(fs.readFileSync(path.join(outdir, 'movie.mp4'), 'utf8'), 'real-mp4')
  assert.doesNotMatch(video.text, /fallback/)
})

await new Promise(resolve => server.close(resolve))
for (const timer of world.timers) clearTimeout(timer)
fs.rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} 项通过`)

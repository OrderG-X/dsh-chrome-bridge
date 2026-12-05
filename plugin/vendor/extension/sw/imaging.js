const B64_CHUNK = 24576 // 3 的倍数：分段 base64 可以直接拼接

function bytesToBase64(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i += B64_CHUNK) {
    const part = bytes.subarray(i, Math.min(i + B64_CHUNK, bytes.length))
    let binary = ''
    for (let j = 0; j < part.length; j++) binary += String.fromCharCode(part[j])
    out += btoa(binary)
  }
  return out
}

function base64ToBytes(base64) {
  const binary = atob(String(base64 || ''))
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

function mimeOf(format, fallback = 'image/jpeg') {
  const f = String(format || '').toLowerCase().replace('jpg', 'jpeg')
  if (f === 'jpeg' || f === 'png' || f === 'webp') return `image/${f}`
  if (String(fallback || '').startsWith('image/')) return fallback
  return 'image/jpeg'
}

function formatOf(mime) {
  return String(mime || '').split('/')[1] || 'jpeg'
}

function qualityOf(quality) {
  const q = Number(quality)
  if (!Number.isFinite(q)) return undefined
  return Math.max(0, Math.min(1, q > 1 ? q / 100 : q))
}

function jpegDimensions(bytes) {
  if (!bytes || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let at = 2
  while (at + 9 < bytes.length) {
    while (at < bytes.length && bytes[at] !== 0xff) at++
    while (at < bytes.length && bytes[at] === 0xff) at++
    if (at >= bytes.length) break
    const marker = bytes[at++]
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue
    if (at + 1 >= bytes.length) break
    const size = (bytes[at] << 8) | bytes[at + 1]
    if (size < 2 || at + size > bytes.length) break
    const sof = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)
    if (sof && size >= 7) return { width: (bytes[at + 5] << 8) | bytes[at + 6], height: (bytes[at + 3] << 8) | bytes[at + 4] }
    at += size
  }
  return null
}

function pngDimensions(bytes) {
  if (!bytes || bytes.length < 24) return null
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (!sig.every((v, i) => bytes[i] === v)) return null
  return {
    width: ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0,
    height: ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0,
  }
}

function imageDimensions(bytes, mime) {
  if (mime === 'image/png') return pngDimensions(bytes)
  return jpegDimensions(bytes)
}

function even(n) {
  return Math.max(2, Math.floor(Number(n) / 2) * 2)
}

function canvasSupported() {
  return typeof createImageBitmap === 'function' && typeof OffscreenCanvas === 'function' && typeof Blob === 'function'
}

async function decodeImage(base64, mime, bytes = null) {
  if (!canvasSupported()) return null
  try {
    return await createImageBitmap(new Blob([bytes || base64ToBytes(base64)], { type: mime }))
  } catch {
    return null
  }
}

function canvas2d(width, height) {
  const canvas = new OffscreenCanvas(width, height)
  // MV3 Service Worker 在 Windows 上默认 GPU OffscreenCanvas + DirectWrite 文本绘制会触发底层崩溃；
  // 强制走 CPU 2D 软件画布（willReadFrequently），并且全部标签改用自绘像素字形，彻底绕开系统字体子系统。
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  return ctx ? { canvas, ctx } : null
}

async function encodeCanvas(canvas, mime, quality) {
  const blob = await canvas.convertToBlob({ type: mime, quality: qualityOf(quality) })
  return {
    data: bytesToBase64(new Uint8Array(await blob.arrayBuffer())),
    width: canvas.width,
    height: canvas.height,
    mime,
    format: formatOf(mime),
  }
}

function passthrough(base64, mime, format, knownSize = null) {
  let width = Number(knownSize?.width) || 0
  let height = Number(knownSize?.height) || 0
  if (!(width > 0 && height > 0)) {
    try {
      const bytes = base64ToBytes(base64)
      const size = imageDimensions(bytes, mime)
      if (size) ({ width, height } = size)
    } catch {}
  }
  return { data: base64, width, height, mime, format: formatOf(format || mime) }
}

async function downscaleBitmap(base64, mime = 'image/jpeg', maxWidth = 1280, format, quality = 75, knownSize = null) {
  const sourceMime = mimeOf(formatOf(mime), mime)
  const targetMime = mimeOf(format || formatOf(sourceMime), sourceMime)
  const limit = Math.floor(Number(maxWidth))
  const knownW = Number(knownSize?.width) || 0
  const knownH = Number(knownSize?.height) || 0
  if (knownW > 0 && knownW <= limit && sourceMime === targetMime) {
    return { data: base64, width: knownW, height: knownH, mime: sourceMime, format: formatOf(targetMime) }
  }
  let bytes = knownSize?.bytes || null
  let width = knownW
  let height = knownH
  if (!(width > 0 && height > 0)) {
    try {
      bytes = bytes || base64ToBytes(base64)
      const size = imageDimensions(bytes, sourceMime)
      if (size) ({ width, height } = size)
    } catch {}
  }
  const original = { data: base64, width, height, mime: sourceMime, format: formatOf(targetMime) }
  if (!Number.isFinite(limit) || limit <= 0 || !canvasSupported()) return original
  const bitmap = await decodeImage(base64, sourceMime, bytes)
  if (!bitmap) return original
  try {
    if (bitmap.width <= limit && sourceMime === targetMime) return { ...original, width: bitmap.width, height: bitmap.height }
    const targetWidth = bitmap.width <= limit ? bitmap.width : Math.max(1, Math.round(limit))
    const targetHeight = bitmap.width <= limit ? bitmap.height : Math.max(1, Math.round(bitmap.height * targetWidth / bitmap.width))
    const target = canvas2d(targetWidth, targetHeight)
    if (!target) return { ...original, width: bitmap.width, height: bitmap.height }
    target.ctx.imageSmoothingEnabled = true
    target.ctx.imageSmoothingQuality = 'high'
    target.ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight)
    return await encodeCanvas(target.canvas, targetMime, quality)
  } finally {
    bitmap.close?.()
  }
}

function colorForRole(role) {
  const r = String(role || '').toLowerCase()
  if (r === 'link') return '#2563eb'
  if (r === 'button' || r === 'tab' || r.startsWith('menuitem')) return '#ea580c'
  if (['textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'file', 'date', 'time', 'color'].includes(r)) return '#16a34a'
  return '#dc2626'
}

function rounded(ctx, x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2)
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + width - r, y)
  ctx.quadraticCurveTo(x + width, y, x + width, y + r)
  ctx.lineTo(x + width, y + height - r)
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height)
  ctx.lineTo(x + r, y + height)
  ctx.quadraticCurveTo(x, y + height, x, y + height - r)
  ctx.lineTo(x, y + r)
  ctx.quadraticCurveTo(x, y, x + r, y)
  ctx.closePath()
}

const overlap = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y

const GLYPH_W = 5
const GLYPH_H = 7
const GLYPHS = {
  0: [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  1: [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  2: [0x0e, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1f],
  3: [0x1e, 0x01, 0x01, 0x0e, 0x01, 0x01, 0x1e],
  4: [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  5: [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  6: [0x0e, 0x10, 0x1e, 0x11, 0x11, 0x11, 0x0e],
  7: [0x1f, 0x01, 0x02, 0x04, 0x04, 0x04, 0x04],
  8: [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  9: [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  '[': [0x0e, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0e],
  ']': [0x0e, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0e],
  '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c],
  s: [0x00, 0x00, 0x0f, 0x10, 0x0e, 0x01, 0x1e],
  '-': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  ' ': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
}

function measurePixelText(text, px) {
  const s = String(text || '').slice(0, 32)
  if (!s.length) return { width: 0, height: GLYPH_H * px }
  return {
    width: (s.length * (GLYPH_W + 1) - 1) * px,
    height: GLYPH_H * px,
  }
}

function drawPixelText(ctx, text, x, y, px) {
  const s = String(text || '').slice(0, 32)
  const limitX = ctx.canvas ? ctx.canvas.width : Infinity
  let cursor = x
  for (let i = 0; i < s.length && cursor < limitX; i++) {
    const rows = GLYPHS[s[i]] || GLYPHS[' ']
    for (let r = 0; r < GLYPH_H; r++) {
      const bits = rows[r]
      if (!bits) continue
      for (let c = 0; c < GLYPH_W; c++) {
        if (bits & (1 << (GLYPH_W - 1 - c))) {
          ctx.fillRect(cursor + c * px, y + r * px, px, px)
        }
      }
    }
    cursor += (GLYPH_W + 1) * px
  }
}

async function drawMarks(base64, mime = 'image/jpeg', marks = [], viewportWidth = null, format, quality = 82) {
  const sourceMime = mimeOf(formatOf(mime), mime)
  const targetMime = mimeOf(format || formatOf(sourceMime), sourceMime)
  const original = passthrough(base64, sourceMime, formatOf(targetMime))
  if (!Array.isArray(marks) || !marks.length || !canvasSupported()) return original
  const bitmap = await decodeImage(base64, sourceMime)
  if (!bitmap) return original
  try {
    const target = canvas2d(bitmap.width, bitmap.height)
    if (!target) return { ...original, width: bitmap.width, height: bitmap.height }
    const { canvas, ctx } = target
    ctx.drawImage(bitmap, 0, 0)
    const vw = Number(viewportWidth)
    const ratio = vw > 0 ? Math.max(0.25, Math.min(8, bitmap.width / vw)) : 1
    const list = marks
      .filter(m => m && Number.isInteger(Number(m.ref)) && Number(m.ref) >= 0 && Number(m.ref) <= 99999999 &&
        Number.isFinite(Number(m.x)) && Number.isFinite(Number(m.y)) && Number(m.width) > 1 && Number(m.height) > 1)
      .slice(0, 80)
    if (!list.length) return { data: base64, width: bitmap.width, height: bitmap.height, mime: sourceMime, format: formatOf(sourceMime) }

    const line = Math.max(1.5, 1.5 * ratio)
    for (const mark of list) {
      const color = colorForRole(mark.role)
      const x = Number(mark.x) * ratio
      const y = Number(mark.y) * ratio
      const width = Math.max(2, Number(mark.width) * ratio)
      const height = Math.max(2, Number(mark.height) * ratio)
      ctx.save()
      ctx.globalAlpha = 0.9
      ctx.lineWidth = line
      ctx.strokeStyle = color
      ctx.strokeRect(Math.max(0, x), Math.max(0, y), Math.min(width, canvas.width), Math.min(height, canvas.height))
      ctx.restore()
    }

    const basePx = Math.max(1, Math.round(1.5 * ratio))
    const basePadX = Math.max(3, Math.round(4 * ratio))
    const basePadY = Math.max(2, Math.round(3 * ratio))
    const gap = Math.max(2, Math.round(2 * ratio))
    const shadowOff = Math.max(1, Math.round(ratio))
    const maxW = Math.max(2, canvas.width - 2)
    const maxH = Math.max(2, canvas.height - 2)
    const placed = []
    for (const mark of list) {
      const text = `[${Number(mark.ref)}]`
      let px = basePx
      let padX = basePadX
      let padY = basePadY
      let metrics = measurePixelText(text, px)
      while (px > 1 && (metrics.width + padX * 2 > maxW || metrics.height + padY * 2 > maxH)) {
        px--
        padX = Math.max(1, Math.round(padX * 0.7))
        padY = Math.max(1, Math.round(padY * 0.7))
        metrics = measurePixelText(text, px)
      }
      if (metrics.width + padX * 2 > maxW) padX = Math.max(1, Math.floor((maxW - metrics.width) / 2))
      if (metrics.height + padY * 2 > maxH) padY = Math.max(1, Math.floor((maxH - metrics.height) / 2))
      const labelWidth = Math.min(maxW, Math.ceil(metrics.width + padX * 2))
      const labelHeight = Math.min(maxH, Math.ceil(metrics.height + padY * 2))
      const radius = Math.min(Math.max(2, Math.round(4 * ratio)), labelWidth / 2, labelHeight / 2)
      const ex = Number(mark.x) * ratio
      const ey = Number(mark.y) * ratio
      const box = {
        x: Math.max(1, Math.min(canvas.width - labelWidth - 1, ex)),
        y: 0,
        width: labelWidth,
        height: labelHeight,
      }
      const above = ey - labelHeight - gap
      box.y = above >= 1 ? above : Math.max(1, ey + gap)
      box.y = Math.max(1, Math.min(canvas.height - labelHeight - 1, box.y))
      for (let tries = 0; tries < 10 && placed.some(p => overlap(box, p)); tries++) {
        box.y = Math.max(1, Math.min(canvas.height - labelHeight - 1, box.y + labelHeight + gap))
      }
      placed.push(box)
      const color = colorForRole(mark.role)
      const shadowY = Math.max(box.y, Math.min(canvas.height - box.height, box.y + shadowOff))
      ctx.save()
      rounded(ctx, box.x, shadowY, box.width, box.height, radius)
      ctx.fillStyle = 'rgba(0, 0, 0, 0.45)'
      ctx.fill()
      rounded(ctx, box.x, box.y, box.width, box.height, radius)
      ctx.fillStyle = color
      ctx.fill()
      ctx.lineWidth = Math.max(1, 1.1 * ratio)
      ctx.strokeStyle = '#ffffff'
      ctx.stroke()
      ctx.beginPath()
      ctx.rect(box.x, box.y, box.width, box.height)
      ctx.clip()
      ctx.fillStyle = '#ffffff'
      drawPixelText(ctx, text, Math.round(box.x + Math.max(1, (box.width - metrics.width) / 2)), Math.round(box.y + Math.max(0, (box.height - metrics.height) / 2)), px)
      ctx.restore()
    }
    return { ...await encodeCanvas(canvas, targetMime, quality), marked: true }
  } finally {
    bitmap.close?.()
  }
}

function frameData(frame) {
  if (typeof frame === 'string') return frame
  return frame && (frame.jpeg || frame.data) || ''
}

function rgbaToRgbBase64(rgba, pixels) {
  const out = new Uint8Array(pixels * 3)
  for (let i = 0, j = 0; i < pixels * 4; i += 4, j += 3) {
    out[j] = rgba[i]
    out[j + 1] = rgba[i + 1]
    out[j + 2] = rgba[i + 2]
  }
  return bytesToBase64(out)
}

async function decodeFramesToRgb(frames, targetWidth = 640) {
  const list = Array.isArray(frames) ? frames : []
  const result = { width: 0, height: 0, frames: [] }
  if (!list.length || !canvasSupported()) return result
  let width = 0, height = 0
  for (let index = 0; index < list.length; index++) {
    const bitmap = await decodeImage(frameData(list[index]), 'image/jpeg')
    if (!bitmap) continue
    try {
      if (!width) {
        width = even(Math.min(Math.max(2, Number(targetWidth) || 640), bitmap.width))
        height = even(bitmap.height * width / bitmap.width)
        result.width = width
        result.height = height
      }
      const target = canvas2d(width, height)
      if (!target) continue
      target.ctx.imageSmoothingEnabled = true
      target.ctx.imageSmoothingQuality = 'high'
      target.ctx.drawImage(bitmap, 0, 0, width, height)
      const data = target.ctx.getImageData(0, 0, width, height).data
      result.frames.push({
        index,
        atMs: Number(list[index] && list[index].atMs) || 0,
        width,
        height,
        rgb: rgbaToRgbBase64(data, width * height),
      })
    } finally {
      bitmap.close?.()
    }
  }
  if (!result.frames.length) result.width = result.height = 0
  return result
}

async function buildContactSheet(frames, { cols = 3, rows = 3, cellWidth = 360 } = {}) {
  const list = (Array.isArray(frames) ? frames : []).filter(frameData)
  if (!list.length || !canvasSupported()) return null
  const count = Math.min(Math.max(1, cols * rows), list.length)
  const picked = []
  if (count === list.length) picked.push(...list.map((frame, index) => ({ frame, index })))
  else {
    for (let i = 0; i < count; i++) {
      const index = Math.round(i * (list.length - 1) / Math.max(1, count - 1))
      picked.push({ frame: list[index], index })
    }
  }
  const first = await decodeImage(frameData(picked[0].frame), 'image/jpeg')
  if (!first) return null
  let cw, ch
  try {
    cw = even(cellWidth)
    ch = even(first.height * cw / first.width)
  } finally {
    first.close?.()
  }
  const target = canvas2d(cw * cols, ch * rows)
  if (!target) return null
  const { canvas, ctx } = target
  ctx.fillStyle = '#111827'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  const base = Number(list[0] && list[0].atMs) || 0
  for (let i = 0; i < picked.length; i++) {
    const bitmap = await decodeImage(frameData(picked[i].frame), 'image/jpeg')
    if (!bitmap) continue
    try {
      const x = (i % cols) * cw
      const y = Math.floor(i / cols) * ch
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(bitmap, x, y, cw, ch)
      const at = Number(picked[i].frame && picked[i].frame.atMs) || 0
      const label = `${((at - base) / 1000).toFixed(1)}s`
      const compact = ch < 32
      const px = compact ? 1 : 2
      const pad = compact ? 1 : 5
      const padX = compact ? 3 : 6
      const padY = compact ? 2 : 4
      const metrics = measurePixelText(label, px)
      const w = Math.min(Math.max(2, cw - pad * 2), Math.ceil(metrics.width + padX * 2))
      const h = Math.min(Math.max(2, ch - pad * 2), Math.ceil(metrics.height + padY * 2))
      ctx.save()
      ctx.beginPath()
      ctx.rect(x, y, cw, ch)
      ctx.clip()
      ctx.fillStyle = 'rgba(0, 0, 0, 0.68)'
      rounded(ctx, x + pad, y + pad, w, h, Math.min(compact ? 3 : 5, w / 2, h / 2))
      ctx.fill()
      ctx.fillStyle = '#ffffff'
      drawPixelText(ctx, label, x + pad + Math.max(1, Math.round((w - metrics.width) / 2)), y + pad + Math.max(0, Math.round((h - metrics.height) / 2)), px)
      ctx.restore()
    } finally {
      bitmap.close?.()
    }
  }
  return encodeCanvas(canvas, 'image/jpeg', 76)
}

export {
  base64ToBytes,
  bytesToBase64,
  buildContactSheet,
  decodeFramesToRgb,
  downscaleBitmap,
  drawMarks,
  imageDimensions,
  jpegDimensions,
  mimeOf,
}

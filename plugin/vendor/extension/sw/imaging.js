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

async function decodeImage(base64, mime) {
  if (!canvasSupported()) return null
  try {
    return await createImageBitmap(new Blob([base64ToBytes(base64)], { type: mime }))
  } catch {
    return null
  }
}

function canvas2d(width, height, read = false) {
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d', read ? { willReadFrequently: true } : undefined)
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

function passthrough(base64, mime, format) {
  let width = 0, height = 0
  try {
    const bytes = base64ToBytes(base64)
    const size = imageDimensions(bytes, mime)
    if (size) ({ width, height } = size)
  } catch {}
  return { data: base64, width, height, mime, format: formatOf(format || mime) }
}

async function downscaleBitmap(base64, mime = 'image/jpeg', maxWidth = 1280, format, quality = 75) {
  const sourceMime = mimeOf(formatOf(mime), mime)
  const targetMime = mimeOf(format || formatOf(sourceMime), sourceMime)
  const limit = Math.floor(Number(maxWidth))
  const original = passthrough(base64, sourceMime, formatOf(targetMime))
  if (!Number.isFinite(limit) || limit <= 0 || !canvasSupported()) return original
  const bitmap = await decodeImage(base64, sourceMime)
  if (!bitmap) return original
  try {
    if (bitmap.width <= limit) return { ...original, width: bitmap.width, height: bitmap.height }
    const width = Math.max(1, Math.round(limit))
    const height = Math.max(1, Math.round(bitmap.height * width / bitmap.width))
    const target = canvas2d(width, height)
    if (!target) return { ...original, width: bitmap.width, height: bitmap.height }
    target.ctx.imageSmoothingEnabled = true
    target.ctx.imageSmoothingQuality = 'high'
    target.ctx.drawImage(bitmap, 0, 0, width, height)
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
      .filter(m => m && Number.isFinite(Number(m.x)) && Number.isFinite(Number(m.y)) && Number(m.width) > 1 && Number(m.height) > 1)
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

    const fontSize = Math.max(10, Math.round(12 * ratio))
    const padX = Math.max(3, 4 * ratio)
    const padY = Math.max(2, 2.5 * ratio)
    const gap = Math.max(2, 2 * ratio)
    ctx.font = `700 ${fontSize}px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`
    ctx.textBaseline = 'middle'
    const placed = []
    for (const mark of list) {
      const text = `[${mark.ref}]`
      const metrics = ctx.measureText(text)
      const labelWidth = Math.ceil(metrics.width + padX * 2)
      const labelHeight = Math.ceil(fontSize + padY * 2)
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
      ctx.save()
      ctx.shadowColor = 'rgba(0, 0, 0, 0.55)'
      ctx.shadowBlur = Math.max(1, 1.5 * ratio)
      ctx.shadowOffsetY = Math.max(0.5, ratio)
      rounded(ctx, box.x, box.y, box.width, box.height, Math.max(3, 4 * ratio))
      ctx.fillStyle = color
      ctx.fill()
      ctx.shadowColor = 'transparent'
      ctx.lineWidth = Math.max(1, 1.1 * ratio)
      ctx.strokeStyle = '#ffffff'
      ctx.stroke()
      ctx.fillStyle = '#ffffff'
      ctx.fillText(text, box.x + padX, box.y + box.height / 2 + 0.5)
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
      const target = canvas2d(width, height, true)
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
      ctx.font = '700 13px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
      ctx.textBaseline = 'middle'
      const w = Math.ceil(ctx.measureText(label).width + 12)
      ctx.fillStyle = 'rgba(0, 0, 0, 0.68)'
      rounded(ctx, x + 5, y + 5, w, 22, 5)
      ctx.fill()
      ctx.fillStyle = '#ffffff'
      ctx.fillText(label, x + 11, y + 16)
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

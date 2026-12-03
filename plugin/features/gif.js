import { tt } from '../i18n/index.js'

const MIN_CODE_SIZE = 8
const CLEAR_CODE = 1 << MIN_CODE_SIZE
const EOI_CODE = CLEAR_CODE + 1
const TRANSPARENT_INDEX = 252
const HASH_SIZE = 8192
const HASH_MASK = HASH_SIZE - 1

function buildUniformPalette() {
  const palette = new Uint8Array(256 * 3)
  for (let r = 0; r < 6; r++) {
    for (let g = 0; g < 7; g++) {
      for (let b = 0; b < 6; b++) {
        const index = (r * 42 + g * 6 + b) * 3
        palette[index] = Math.round(r * 255 / 5)
        palette[index + 1] = Math.round(g * 255 / 6)
        palette[index + 2] = Math.round(b * 255 / 5)
      }
    }
  }
  for (const [index, gray] of [[252, 0], [253, 85], [254, 170], [255, 255]]) {
    palette[index * 3] = palette[index * 3 + 1] = palette[index * 3 + 2] = gray
  }
  return palette
}

const PALETTE = buildUniformPalette()

function quantize(r, g, b) {
  const ri = Math.min(5, ((r * 5 + 127) / 255) | 0)
  const gi = Math.min(6, ((g * 6 + 127) / 255) | 0)
  const bi = Math.min(5, ((b * 5 + 127) / 255) | 0)
  return ri * 42 + gi * 6 + bi
}

function bytesOf(value) {
  if (value instanceof Uint8Array) return value
  if (typeof value === 'string') return new Uint8Array(Buffer.from(value, 'base64'))
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (value && value.buffer instanceof ArrayBuffer) return new Uint8Array(value.buffer, value.byteOffset || 0, value.byteLength)
  return null
}

function indexedFrame(frame, pixels) {
  const rgba = bytesOf(frame.rgba)
  const rgb = rgba ? null : bytesOf(frame.rgb)
  const out = new Uint8Array(pixels)
  let transparent = false
  if (rgba) {
    if (rgba.length !== pixels * 4) throw new Error(tt('err.gifFrameSize'))
    for (let i = 0, j = 0; j < pixels; i += 4, j++) {
      if (rgba[i + 3] < 128) {
        out[j] = TRANSPARENT_INDEX
        transparent = true
      } else {
        out[j] = quantize(rgba[i], rgba[i + 1], rgba[i + 2])
      }
    }
  } else if (rgb) {
    if (rgb.length !== pixels * 3) throw new Error(tt('err.gifFrameSize'))
    for (let i = 0, j = 0; j < pixels; i += 3, j++) out[j] = quantize(rgb[i], rgb[i + 1], rgb[i + 2])
  } else {
    throw new Error(tt('err.gifFrameSize'))
  }
  return { indices: out, transparent }
}

function hashProbe(keys, values, key) {
  let h = Math.imul(key, 0x9e3779b1) & HASH_MASK
  for (;;) {
    const stored = keys[h]
    if (stored === 0) return { h, found: -1 }
    if (stored === key + 1) return { h, found: values[h] - 1 }
    h = (h + 1) & HASH_MASK
  }
}

function lzwEncode(indices, minCodeSize = MIN_CODE_SIZE) {
  const clear = 1 << minCodeSize
  const eoi = clear + 1
  const keys = new Int32Array(HASH_SIZE)
  const values = new Int32Array(HASH_SIZE)
  const out = []
  let next = eoi + 1
  let codeSize = minCodeSize + 1
  let acc = 0
  let bits = 0

  const write = (code) => {
    acc |= code << bits
    bits += codeSize
    while (bits >= 8) {
      out.push(acc & 0xff)
      acc >>= 8
      bits -= 8
    }
  }
  const reset = () => {
    keys.fill(0)
    values.fill(0)
    next = eoi + 1
    codeSize = minCodeSize + 1
  }

  write(clear)
  if (indices.length) {
    let prefix = indices[0]
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i]
      const key = (prefix << 8) | k
      const hit = hashProbe(keys, values, key)
      if (hit.found >= 0) {
        prefix = hit.found
        continue
      }
      write(prefix)
      if (next < 4096) {
        keys[hit.h] = key + 1
        values[hit.h] = next + 1
        next++
        if (next > (1 << codeSize) && codeSize < 12) codeSize++
      } else {
        write(clear)
        reset()
      }
      prefix = k
    }
    write(prefix)
  }
  write(eoi)
  if (bits > 0) out.push(acc & 0xff)
  return Uint8Array.from(out)
}

function pushAscii(parts, text) {
  parts.push(Buffer.from(text, 'ascii'))
}

function pushU16(parts, value) {
  const b = Buffer.allocUnsafe(2)
  b.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(value))), 0)
  parts.push(b)
}

function encodeGif({ width, height, frames, loop = 0 }) {
  width = Math.round(Number(width))
  height = Math.round(Number(height))
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 65535 || height > 65535) {
    throw new Error(tt('err.gifSize'))
  }
  if (!Array.isArray(frames) || !frames.length) throw new Error(tt('err.gifFrames'))
  const pixels = width * height
  const prepared = frames.map((frame) => indexedFrame(frame || {}, pixels))
  const hasTransparency = prepared.some(f => f.transparent)

  const parts = []
  pushAscii(parts, 'GIF89a')
  pushU16(parts, width)
  pushU16(parts, height)
  parts.push(Buffer.from([0xf7, 0, 0]))
  parts.push(Buffer.from(PALETTE.buffer, PALETTE.byteOffset, PALETTE.byteLength))

  parts.push(Buffer.from([0x21, 0xff, 0x0b]))
  pushAscii(parts, 'NETSCAPE2.0')
  parts.push(Buffer.from([0x03, 0x01]))
  pushU16(parts, Math.max(0, Math.min(65535, Math.round(Number(loop) || 0))))
  parts.push(Buffer.from([0]))

  for (let i = 0; i < frames.length; i++) {
    const delayCs = Math.max(2, Math.min(65535, Math.round(Number(frames[i] && frames[i].delayCs) || 10)))
    parts.push(Buffer.from([0x21, 0xf9, 0x04, hasTransparency ? 0x05 : 0x00]))
    pushU16(parts, delayCs)
    parts.push(Buffer.from([hasTransparency ? TRANSPARENT_INDEX : 0, 0x00]))

    parts.push(Buffer.from([0x2c]))
    pushU16(parts, 0)
    pushU16(parts, 0)
    pushU16(parts, width)
    pushU16(parts, height)
    parts.push(Buffer.from([0x00, MIN_CODE_SIZE]))
    const compressed = lzwEncode(prepared[i].indices)
    for (let at = 0; at < compressed.length; at += 255) {
      const end = Math.min(at + 255, compressed.length)
      parts.push(Buffer.from([end - at]))
      parts.push(Buffer.from(compressed.buffer, compressed.byteOffset + at, end - at))
    }
    parts.push(Buffer.from([0]))
  }
  parts.push(Buffer.from([0x3b]))
  return Buffer.concat(parts)
}

export {
  encodeGif,
  lzwEncode,
  quantize,
  PALETTE,
  TRANSPARENT_INDEX,
  MIN_CODE_SIZE,
  CLEAR_CODE,
  EOI_CODE,
}

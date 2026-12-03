import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { shotRefs } from '../core/shots.js'
import { safeName, uniquePath } from '../download.js'
import { tt } from '../i18n/index.js'
import { encodeGif } from './gif.js'

const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants
const NOFOLLOW = O_NOFOLLOW || 0

function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
}

export function mediaName(filename, format) {
  const ext = `.${format}`
  let name = safeName(filename) || `browser-recording-${stamp()}`
  if (name.toLowerCase().endsWith(ext)) return name
  if (/\.(?:gif|mp4|webm)$/i.test(name)) name = name.replace(/\.(?:gif|mp4|webm)$/i, '')
  else if (!/\.[a-z0-9]{1,12}$/i.test(name)) return `${name}${ext}`
  return `${name}${ext}`
}

function writeExclusive(dir, name, data) {
  for (let i = 0; i < 1000; i++) {
    const candidate = uniquePath(dir, name)
    let fd
    try {
      fd = fs.openSync(candidate, O_WRONLY | O_CREAT | O_EXCL | NOFOLLOW, 0o600)
    } catch (error) {
      if (error && error.code === 'EEXIST') continue
      throw error
    }
    try {
      fs.writeFileSync(fd, data)
      return candidate
    } catch (error) {
      try { fs.unlinkSync(candidate) } catch {}
      throw error
    } finally {
      try { fs.closeSync(fd) } catch {}
    }
  }
  throw new Error(tt('err.recordName'))
}

export function frameDelays(frames, fps = 3, durationMs = 0) {
  const list = Array.isArray(frames) ? frames : []
  const nominal = 1000 / Math.max(1, Number(fps) || 3)
  return list.map((frame, index) => {
    const at = Number(frame.atMs) || 0
    let ms
    if (index + 1 < list.length) ms = (Number(list[index + 1].atMs) || 0) - at
    else ms = Math.max(Number(durationMs) - at, nominal)
    if (!Number.isFinite(ms) || ms <= 0) ms = nominal
    return Math.max(2, Math.min(65535, Math.round(ms / 10)))
  })
}

export function encodeRecordingGif(result, fps = 3) {
  const width = Math.round(Number(result && result.width))
  const height = Math.round(Number(result && result.height))
  const frames = Array.isArray(result && result.frames) ? result.frames : []
  if (!frames.length) throw new Error(tt('err.recordEmpty'))
  if (!width || !height) throw new Error(tt('err.recordPixels'))
  const delays = frameDelays(frames, fps, result.durationMs)
  const gifFrames = frames.map((frame, index) => {
    if (!frame.rgb && !frame.rgba) throw new Error(tt('err.recordPixels'))
    return { ...(frame.rgb ? { rgb: frame.rgb } : { rgba: frame.rgba }), delayCs: delays[index] }
  })
  return encodeGif({ width, height, frames: gifFrames, loop: 0 })
}

export function ffmpegAvailable(run = execFileSync) {
  try {
    run('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 5000, windowsHide: true })
    return true
  } catch {
    return false
  }
}

function inputRate(result, fps) {
  const frames = Array.isArray(result.frames) ? result.frames.length : 0
  const seconds = Number(result.durationMs) / 1000
  if (!frames || !Number.isFinite(seconds) || seconds <= 0) return Math.max(1, Number(fps) || 3)
  return Math.max(1, Math.min(30, frames / seconds))
}

function copyExclusive(source, dest) {
  const out = fs.openSync(dest, O_WRONLY | O_CREAT | O_EXCL | NOFOLLOW, 0o600)
  let input
  try {
    input = fs.openSync(source, fs.constants.O_RDONLY)
    const buf = Buffer.allocUnsafe(1024 * 1024)
    for (;;) {
      const n = fs.readSync(input, buf, 0, buf.length, null)
      if (!n) break
      let off = 0
      while (off < n) off += fs.writeSync(out, buf, off, n - off)
    }
    return dest
  } catch (error) {
    try { fs.unlinkSync(dest) } catch {}
    throw error
  } finally {
    try { if (input !== undefined) fs.closeSync(input) } catch {}
    try { fs.closeSync(out) } catch {}
  }
}

function publishExclusive(temp, dir, name) {
  const ext = path.extname(name)
  const base = name.slice(0, name.length - ext.length)
  for (let i = 0; i < 1000; i++) {
    const file = path.join(dir, i ? `${base} (${i})${ext}` : name)
    try {
      fs.linkSync(temp, file)
      return file
    } catch (error) {
      if (!error || error.code === 'EEXIST') continue
      if (!['EXDEV', 'ENOTSUP', 'EPERM'].includes(error.code)) throw error
      try {
        copyExclusive(temp, file)
        return file
      } catch (copyError) {
        if (!copyError || copyError.code !== 'EEXIST') throw copyError
      }
    }
  }
  throw new Error(tt('err.recordName'))
}

function encodeVideo(result, { dir, filename, format, fps, run }) {
  const frames = Array.isArray(result.frames) ? result.frames : []
  if (!frames.length) throw new Error(tt('err.recordEmpty'))
  const input = Buffer.concat(frames.map(frame => Buffer.from(frame.jpeg || '', 'base64')))
  if (!input.length) throw new Error(tt('err.recordEmpty'))
  const name = mediaName(filename, format)
  const temp = path.join(dir, `.dsh-record-${crypto.randomUUID()}.${format}`)
  const rate = inputRate(result, fps).toFixed(3).replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1')
  const video = format === 'mp4'
    ? ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-movflags', '+faststart']
    : ['-c:v', 'libvpx-vp9', '-pix_fmt', 'yuv420p', '-deadline', 'realtime', '-cpu-used', '5', '-b:v', '0', '-crf', '34']
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', rate, '-i', 'pipe:0',
    '-frames:v', String(frames.length), '-an', ...video, temp,
  ]
  try {
    run('ffmpeg', args, { input, stdio: ['pipe', 'ignore', 'pipe'], timeout: 120000, windowsHide: true, maxBuffer: 1024 * 1024 })
    fs.chmodSync(temp, 0o600)
    return publishExclusive(temp, dir, name)
  } finally {
    try { fs.unlinkSync(temp) } catch {}
  }
}

function saveGif(result, { dir, filename, fps }) {
  const gif = encodeRecordingGif(result, fps)
  return writeExclusive(dir, mediaName(filename, 'gif'), gif)
}

export async function saveRecording(result, {
  format = 'gif',
  fps = 3,
  dir,
  filename,
  run = execFileSync,
} = {}) {
  if (!dir || !path.isAbsolute(dir)) throw new Error(tt('err.recordDir'))
  const requested = format === 'mp4' || format === 'webm' ? format : 'gif'
  let file
  let actual = requested
  let fallback = ''
  if (requested === 'gif') {
    file = saveGif(result, { dir, filename, fps })
  } else if (!ffmpegAvailable(run)) {
    fallback = 'missing'
    actual = 'gif'
    file = saveGif(result, { dir, filename, fps })
  } else {
    try {
      file = encodeVideo(result, { dir, filename, format: requested, fps, run })
    } catch {
      fallback = 'failed'
      actual = 'gif'
      file = saveGif(result, { dir, filename, fps })
    }
  }
  const size = fs.statSync(file).size
  return {
    file,
    size,
    format: actual,
    requestedFormat: requested,
    fallback,
    count: Math.round(Number(result.count) || (result.frames || []).length || 0),
    durationMs: Math.round(Number(result.durationMs) || 0),
    width: Math.round(Number(result.width) || 0),
    height: Math.round(Number(result.height) || 0),
  }
}

export async function saveContactPreview(contactSheet, getAttachments) {
  if (!contactSheet || !contactSheet.data || typeof getAttachments !== 'function') return ''
  const attachments = getAttachments()
  if (!attachments || typeof attachments.saveImages !== 'function') return ''
  try {
    const [ref] = await attachments.saveImages([{
      data: Buffer.from(contactSheet.data, 'base64'),
      mediaType: 'image/jpeg',
      name: `recording-contact-${Date.now()}.jpg`,
    }])
    const token = crypto.randomUUID()
    shotRefs.set(token, ref)
    if (shotRefs.size > 20) shotRefs.delete(shotRefs.keys().next().value)
    return token
  } catch {
    return ''
  }
}

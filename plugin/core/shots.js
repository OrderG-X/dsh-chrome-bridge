import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { SESSION_TTL } from './session.js'
import { t } from './locale.js'

const UID = typeof process.getuid === 'function' ? process.getuid() : null
const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants

// ── 截图：把图直接给模型看 ──────────────────────────────────────────────────

/** render 是同步的，所以 execute 把附件引用存在这里，render 取出来用。 */
export const shotRefs = new Map()

export function cleanOldShots() {
  const dir = os.tmpdir()
  const cutoff = Date.now() - SESSION_TTL
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/^dsh-shot-.*\.(?:png|jpg)$/.test(name)) continue
      const file = path.join(dir, name)
      try {
        const stat = fs.lstatSync(file)
        if (stat.isFile() && (UID === null || stat.uid === UID) && stat.mtimeMs < cutoff) fs.unlinkSync(file)
      } catch {}
    }
  } catch {}
}

export async function saveShotResult(r, { mode, isJpeg, getAttachments }) {
  const buf = Buffer.from(r.data, 'base64')
  const where = `${r.title || ''} ${r.url || ''}`.trim()
  const note = t('res.shot.note', { mode, size: `${Math.round(buf.length / 1024)}KB`, where })

  const attachments = getAttachments()
  if (attachments) {
    try {
      const [ref] = await attachments.saveImages([{
        data: buf,
        mediaType: isJpeg ? 'image/jpeg' : 'image/png',
        name: `page-${Date.now()}.${isJpeg ? 'jpg' : 'png'}`,
      }])
      const token = crypto.randomUUID()
      shotRefs.set(token, ref)
      if (shotRefs.size > 20) shotRefs.delete(shotRefs.keys().next().value)
      return { text: note, token }
    } catch {
      // 存不进附件库就退回文件，别让截图功能整个挂掉
    }
  }
  cleanOldShots()
  const file = path.join(os.tmpdir(), `dsh-shot-${crypto.randomUUID()}.${isJpeg ? 'jpg' : 'png'}`)
  fs.writeFileSync(file, buf, { flag: O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode: 0o600 })
  return { text: note + t('res.shot.saved', { file }), token: '' }
}

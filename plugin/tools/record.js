import { t } from '../core/locale.js'
import { sessionCwd } from '../core/session.js'
import { shotRefs } from '../core/shots.js'
import { call } from '../core/transport.js'
import { defineTool, present } from '../core/tooldef.js'
import { downloadsDir, humanSize } from '../download.js'
import { saveContactPreview, saveRecording } from '../features/record.js'

function integer(value, fallback, min, max, errFn) {
  const n = value === undefined || value === null || value === '' ? fallback : Number(value)
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(errFn({ min, max }))
  return n
}

function unknownOp(error, op) {
  return new RegExp('(?:未知操作|unknown (?:operation|op))\\s*[:：]\\s*' + op + '\\b', 'i').test(String(error && error.message || error))
}

function mapRecordError(error, op) {
  const message = String(error && error.message || error)
  if (unknownOp(error, op)) return new Error(t('err.recordNeedsExt'))
  if (message.startsWith('RECORD_ACTIVE')) return new Error(t('err.recordActive'))
  if (message.startsWith('RECORD_NOT_STARTED')) return new Error(t('err.recordNotStarted'))
  if (message.startsWith('RECORD_EMPTY')) return new Error(t('err.recordEmpty'))
  return error
}

async function recordCall(op, args, timeoutMs) {
  try {
    return await call(op, args, timeoutMs)
  } catch (error) {
    throw mapRecordError(error, op)
  }
}

export function buildRecord({ resolveTab, getAttachments, TAB, run }) {
  return defineTool({
    name: 'browser_record',
    description: t('tool.record.desc'),
    parameters: {
      action: { type: 'string', required: true, enum: ['start', 'stop', 'clip'], description: t('tool.record.action') },
      tab: { type: 'string', description: TAB },
      durationSec: { type: 'integer', minimum: 1, maximum: 60, description: t('tool.record.durationSec') },
      fps: { type: 'integer', minimum: 1, maximum: 8, description: t('tool.record.fps') },
      maxWidth: { type: 'integer', minimum: 320, maximum: 1280, description: t('tool.record.maxWidth') },
      format: { type: 'string', enum: ['gif', 'mp4', 'webm'], description: t('tool.record.format') },
      to: { type: 'string', enum: ['downloads', 'workdir'], description: t('tool.record.to') },
      filename: { type: 'string', description: t('tool.record.filename') },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string' },
          token: { type: 'string' },
        },
        required: ['text', 'token'],
      },
      render: (_args, value) => {
        const blocks = [{ type: 'text', text: value.text }]
        const ref = shotRefs.get(value.token)
        if (ref) {
          shotRefs.delete(value.token)
          blocks.push({ type: 'image', attachment: ref })
        }
        return blocks
      },
    },
    presentCall: present('record', 'browser_record'),
    async execute(args, exec) {
      const action = String(args.action || '')
      if (!['start', 'stop', 'clip'].includes(action)) throw new Error(t('err.unknownAction', { action }))
      const tabId = await resolveTab(args.tab)
      const fps = integer(args.fps, 3, 1, 8, (v) => t('err.recordFps', v))
      const maxWidth = integer(args.maxWidth, 640, 320, 1280, (v) => t('err.recordWidth', v))
      const format = ['mp4', 'webm'].includes(args.format) ? args.format : 'gif'

      if (action === 'start') {
        const durationSec = integer(args.durationSec, 30, 1, 60, (v) => t('err.recordDuration', v))
        const result = await recordCall('recordStart', {
          tabId, fps, maxWidth, quality: 68, maxDurationMs: durationSec * 1000,
        }, 75000)
        return {
          text: t('res.record.started', { seconds: durationSec, fps: result.fps || fps, width: result.maxWidth || maxWidth }),
          token: '',
        }
      }

      const durationSec = integer(args.durationSec, 5, 1, 60, (v) => t('err.recordDuration', v))
      const result = action === 'clip'
        ? await recordCall('recordClip', {
          tabId, durationMs: durationSec * 1000, fps, maxWidth, quality: 68, needPixels: true,
        }, durationSec * 1000 + 90000)
        : await recordCall('recordStop', { tabId, needPixels: true, maxWidth }, 90000)
      if (!result || !Array.isArray(result.frames) || !result.frames.length) throw new Error(t('err.recordEmpty'))

      let dir = downloadsDir()
      if (args.to === 'workdir') {
        dir = sessionCwd(exec)
        if (!dir) throw new Error(t('err.noWorkdir'))
      }
      const saved = await saveRecording(result, { format, fps, dir, filename: args.filename, run })
      const token = await saveContactPreview(result.contactSheet, getAttachments)
      const warning = saved.fallback === 'missing' ? t('res.record.ffmpegMissing')
        : saved.fallback === 'failed' ? t('res.record.ffmpegFailed') : ''
      return {
        text: t('res.record.done', {
          file: saved.file,
          size: humanSize(saved.size),
          format: saved.format,
          count: saved.count,
          seconds: (saved.durationMs / 1000).toFixed(1),
          warning,
        }),
        token,
      }
    },
  })
}

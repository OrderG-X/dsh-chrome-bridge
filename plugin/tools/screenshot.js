import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { defineTool, present } from '../core/tooldef.js'
import { shotRefs, saveShotResult } from '../core/shots.js'
import { closedActionError, elementBox, locate, snapshot } from '../refs.js'
import { isAxRef } from '../vendor/extension/sw/ref-space.js'

const unknownOp = (error, op) => new RegExp('(?:未知操作|unknown (?:operation|op))\\s*[:：]\\s*' + op + '\\b', 'i')
  .test(String(error && error.message || error))

function markRows(text) {
  const rows = []
  const byRef = new Map()
  for (const line of String(text || '').split('\n')) {
    const hit = /^\[(\d+)\]\s+(\S+)(.*)$/.exec(line)
    if (!hit) continue
    const ref = Number(hit[1])
    const row = { ref, role: hit[2], line }
    rows.push(row)
    byRef.set(ref, row)
  }
  return { rows, byRef }
}

const MARK_BOXES_JS = (refs) => `(() => {
  const refs = ${JSON.stringify(refs)};
  const state = window.__dshSnap || {};
  const out = [];
  for (const n of refs) {
    const el = state.refs && state.refs.get(n) && state.refs.get(n).deref();
    if (!el || !el.isConnected || !el.ownerDocument.defaultView || state.ids && state.ids.get(el) !== n) continue;
    const r = el.getBoundingClientRect();
    let left = r.left, top = r.top;
    for (let w = el.ownerDocument.defaultView; w && w !== window && w.frameElement; w = w.parent) {
      const f = w.frameElement;
      const fr = f.getBoundingClientRect();
      const fs = f.ownerDocument.defaultView.getComputedStyle(f);
      left += fr.left + f.clientLeft + (parseFloat(fs.paddingLeft) || 0);
      top += fr.top + f.clientTop + (parseFloat(fs.paddingTop) || 0);
    }
    const x1 = Math.max(0, left), y1 = Math.max(0, top);
    const x2 = Math.min(window.innerWidth, left + r.width), y2 = Math.min(window.innerHeight, top + r.height);
    if (x2 - x1 >= 2 && y2 - y1 >= 2) out.push({ ref: n, x: x1, y: y1, width: x2 - x1, height: y2 - y1 });
  }
  return { marks: out, viewportWidth: window.innerWidth };
})()`

async function collectMarks(call, tabId) {
  const text = await snapshot(call, tabId, { scope: 'viewport', limit: 160, maxItems: 160 })
  const { rows, byRef } = markRows(text)
  const refs = [...new Set(rows.map(row => row.ref))].filter(n => n < 10000).slice(0, 80)
  if (!refs.length) return { marks: [], viewportWidth: 0, legend: '', more: 0, count: 0 }
  const r = await call('eval', { tabId, expression: MARK_BOXES_JS(refs), userGesture: false }, 15000)
  const marks = (r.value && Array.isArray(r.value.marks) ? r.value.marks : [])
    .filter(mark => mark && Number.isInteger(Number(mark.ref)) && byRef.has(Number(mark.ref)) &&
      Number.isFinite(Number(mark.x)) && Number.isFinite(Number(mark.y)) && Number(mark.width) > 1 && Number(mark.height) > 1)
    .slice(0, 80)
    .map(mark => ({
      ref: Number(mark.ref),
      x: Number(mark.x),
      y: Number(mark.y),
      width: Number(mark.width),
      height: Number(mark.height),
      role: byRef.get(Number(mark.ref))?.role || 'clickable',
    }))
  const lines = rows.slice(0, 40).map(row => row.line)
  return {
    marks,
    viewportWidth: Number(r.value && r.value.viewportWidth) || 0,
    legend: lines.join(' · '),
    more: Math.max(0, rows.length - lines.length),
    count: rows.length,
  }
}

async function devicePixelRatio(call, tabId) {
  try {
    const r = await call('eval', { tabId, expression: 'window.devicePixelRatio || 1', userGesture: false }, 5000)
    return Math.max(0.25, Math.min(4, Number(r.value) || 1))
  } catch {
    return 1
  }
}

async function captureViewportLegacy(call, tabId, encoding, maxWidth) {
  if (!(maxWidth > 0)) return call('shot', { tabId, ...encoding, full: false }, 90000)
  try {
    const metrics = (await call('cdp', { tabId, method: 'Page.getLayoutMetrics', params: {} }, 15000)).result
    const view = metrics.cssVisualViewport || metrics.visualViewport
    const width = Number(view && view.clientWidth)
    const height = Number(view && view.clientHeight)
    if (!width || !height) throw new Error('viewport')
    const dpr = await devicePixelRatio(call, tabId)
    const scale = Math.min(1, maxWidth / (width * dpr))
    const shot = (await call('cdp', {
      tabId,
      method: 'Page.captureScreenshot',
      params: { ...encoding, clip: { x: Number(view.pageX) || 0, y: Number(view.pageY) || 0, width, height, scale } },
    }, 90000)).result
    const tabInfo = (await call('tabs')).find(x => x.id === tabId)
    return { data: shot.data, format: encoding.format, url: tabInfo && tabInfo.url, title: tabInfo && tabInfo.title }
  } catch {
    return call('shot', { tabId, ...encoding, full: false }, 90000)
  }
}

async function captureElementLegacy(call, tabId, box, encoding, maxWidth) {
  const dpr = maxWidth > 0 ? await devicePixelRatio(call, tabId) : 1
  const scale = maxWidth > 0 ? Math.min(1, maxWidth / (Math.max(1, box.width) * dpr)) : 1
  let ox = 0
  let oy = 0
  try {
    const metrics = (await call('cdp', { tabId, method: 'Page.getLayoutMetrics', params: {} }, 5000)).result
    const view = metrics?.cssVisualViewport || metrics?.visualViewport
    ox = Number(view?.pageX) || 0
    oy = Number(view?.pageY) || 0
  } catch {}
  const clip = { ...box, x: box.x + ox, y: box.y + oy, scale }
  const capture = () => call('cdp', {
    tabId, method: 'Page.captureScreenshot', params: { ...encoding, clip },
  }, 90000)
  const first = capture()
  first.catch(() => {})
  let timer
  const late = new Promise((resolve) => { timer = setTimeout(resolve, 15000, null) })
  const shot = (await Promise.race([first, late]).finally(() => clearTimeout(timer))) || (await capture())
  const tabInfo = (await call('tabs')).find((x) => x.id === tabId)
  return { data: shot.result.data, format: encoding.format, url: tabInfo && tabInfo.url, title: tabInfo && tabInfo.title }
}

async function tryShotMarked(call, args) {
  try {
    const r = await call('shotMarked', args, 90000)
    // 畸形回包（老扩展/未知 op 被宿主吞成空对象）按不支持处理，走回退
    if (!r || typeof r.data !== 'string' || !r.data) return null
    return r
  } catch (error) {
    if (unknownOp(error, 'shotMarked')) return null
    throw error
  }
}

export function buildScreenshot({ resolveTab, getAttachments, TAB, REF }) {
  return defineTool({
    name: 'browser_screenshot',
    description: t('tool.screenshot.desc'),
    parameters: {
      mode: { type: 'string', required: true, enum: ['viewport', 'full', 'element'], description: t('tool.screenshot.mode') },
      tab: { type: 'string', description: TAB },
      ref: { type: 'integer', description: t('tool.screenshot.ref', { ref: REF }) },
      selector: { type: 'string', description: t('tool.screenshot.selector') },
      format: { type: 'string', enum: ['jpeg', 'jpg', 'png'], description: t('tool.screenshot.format') },
      quality: { type: 'integer', minimum: 1, maximum: 100, description: t('tool.screenshot.quality') },
      marks: { type: 'boolean', description: t('tool.screenshot.marks') },
      maxWidth: { type: 'integer', minimum: 0, maximum: 4096, description: t('tool.screenshot.maxWidth') },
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
    presentCall: present('screenshot', 'browser_screenshot'),
    async execute(args) {
      if (args.mode === 'element' && isAxRef(args.ref)) throw closedActionError()
      const tabId = await resolveTab(args.tab)
      const format = String(args.format || '').toLowerCase() === 'png' ? 'png' : 'jpeg'
      const isJpeg = format === 'jpeg'
      const quality = args.quality === undefined ? 75 : Number(args.quality)
      if (isJpeg && (!Number.isInteger(quality) || quality < 1 || quality > 100)) throw new Error(t('err.shotQuality'))
      const maxWidth = args.maxWidth === undefined ? 1280 : Number(args.maxWidth)
      if (!Number.isInteger(maxWidth) || maxWidth < 0 || maxWidth > 4096) throw new Error(t('err.shotWidth'))
      const encoding = isJpeg ? { format, quality } : { format }
      const wantMarks = args.marks === true
      const markData = wantMarks ? await collectMarks(call, tabId) : null
      let r
      let usedMarked = false
      let legacy = false

      if (args.mode === 'element') {
        const hasRef = args.ref !== undefined && args.ref !== null
        if (!hasRef && !args.selector) throw new Error(t('err.shotNeedsTarget'))
        let selector = args.selector
        if (!selector && hasRef) {
          const target = await locate(call, tabId, args.ref, { wantPoint: false })
          selector = target.selector || null
        }
        if (selector) {
          r = await tryShotMarked(call, {
            tabId, ...encoding, selector, maxWidth,
          })
          legacy = !r
        }
        if (!r) {
          const box = await elementBox(call, tabId, { ref: hasRef ? args.ref : undefined, selector: args.selector })
          if (!box || box.width < 1 || box.height < 1) throw new Error(t('err.shotZeroSize'))
          r = await captureElementLegacy(call, tabId, box, encoding, maxWidth)
        }
      } else {
        r = await tryShotMarked(call, {
          tabId,
          ...encoding,
          full: args.mode === 'full',
          maxWidth,
          marks: wantMarks && markData && markData.marks.length ? markData.marks : null,
          viewportWidth: markData && markData.viewportWidth || null,
        })
        legacy = !r
        if (!r) {
          if (args.mode === 'full') r = await call('shot', { tabId, ...encoding, full: true }, 90000)
          else r = await captureViewportLegacy(call, tabId, encoding, maxWidth)
        }
        usedMarked = !!(r && r.marked)
      }

      const saved = await saveShotResult(r, { mode: args.mode, isJpeg, getAttachments })
      if (wantMarks) {
        const legend = markData.legend || t('res.shot.marksEmpty')
        const more = markData.more > 0 ? t('res.shot.marksMore', { count: markData.more }) : ''
        if (usedMarked) saved.text += t('res.shot.marksLegend', { legend, more })
        else if (legacy) saved.text += t('res.shot.marksLegacy', { legend, more })
        else if (args.mode === 'element') saved.text += t('res.shot.marksElement', { legend, more })
        else saved.text += t('res.shot.marksUnavailable', { legend, more })
      }
      return saved
    },
  })
}

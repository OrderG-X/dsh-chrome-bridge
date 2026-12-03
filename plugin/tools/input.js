import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { defineTool, present, textOutput } from '../core/tooldef.js'
import { recordAction, chooserKey, pruneEntries, chooserIds, CHOOSER_TTL, sessionCwd } from '../core/session.js'
import { cursorReady, emulateFocus, withCursor } from '../core/ext.js'
import { probeState, actionReceipt } from '../core/receipt.js'
import { chooserNote, uploadable, uploadError } from '../core/upload.js'
import { locate, focusShadow, selectInPage, setField, scrollElement } from '../refs.js'

export function buildInput({ resolveTab, TAB, REF }) {
  return defineTool({
    name: 'browser_input',
    description: t('tool.input.desc'),
    parameters: {
      action: {
        type: 'string', required: true, enum: ['type', 'fill', 'check', 'key', 'select', 'upload', 'focus', 'hover', 'scroll'],
        description: t('tool.input.action'),
      },
      tab: { type: 'string', description: TAB },
      text: { type: 'string', description: t('tool.input.text') },
      ref: { type: 'integer', description: t('tool.input.ref', { ref: REF }) },
      selector: { type: 'string', description: t('tool.input.selector') },
      key: { type: 'string', description: t('tool.input.key') },
      value: { type: 'string', description: t('tool.input.value') },
      checked: { type: 'boolean', description: t('tool.input.checked') },
      files: { type: 'array', items: { type: 'string' }, description: t('tool.input.files') },
      dy: { type: 'integer', description: t('tool.input.dy') },
      dx: { type: 'integer', description: t('tool.input.dx') },
      x: { type: 'integer', description: t('tool.input.x') },
      y: { type: 'integer', description: t('tool.input.y') },
    },
    output: textOutput,
    presentCall: present('input', 'browser_input'),
    async execute(args, exec) {
      const tabId = await resolveTab(args.tab)
      recordAction(tabId)
      if (args.action === 'type' || args.action === 'hover') await cursorReady()
      if (args.action !== 'scroll') await emulateFocus(tabId)
      const before = ['type', 'fill', 'check', 'key', 'select'].includes(args.action) ? await probeState(tabId) : undefined
      const done = async (text, result) => ({ text: text + await actionReceipt(tabId, before, result) })
      // 有编号就先把它换成选择器；shadow DOM / iframe 里的元素换不成，下面各自按坐标/页内处理
      const hasRef = args.ref !== undefined && args.ref !== null &&
        ['type', 'select', 'upload', 'focus', 'hover'].includes(args.action)
      const el = hasRef ? await locate(call, tabId, args.ref) : null
      const selector = el ? el.selector : args.selector
      const target = hasRef ? `[${args.ref}]` : args.selector
      const noShadow = (what) => {
        if (el && el.shadow) throw new Error(t('err.shadowUnsupported', { ref: args.ref, action: what }))
      }
      switch (args.action) {
        case 'type': {
          if (args.text === undefined) throw new Error(t('err.typeNeedsText'))
          if (el && el.shadow) {
            const clicked = await call('click', { tabId, x: el.x, y: el.y, ...withCursor() })
            const r = await call('type', { tabId, text: args.text })
            return done(t('res.input.typedAfterClick', { n: r.typed, target }), { ...clicked, ...r })
          }
          const r = await call('type', { tabId, text: args.text, selector: selector || undefined, ...withCursor() })
          const text = t('res.input.typed', { n: r.typed }) + (selector ? t('res.input.typedAfterFocus', { target }) : '')
          return done(text, r)
        }
        case 'fill':
        case 'check': {
          const { ref, action, checked } = args
          const value = args.value ?? args.text
          if (action === 'fill' && value === undefined) throw new Error(t('err.typeNeedsText'))
          if (action === 'check' && typeof checked !== 'boolean') throw new Error(t('err.checkedNeeded'))
          await setField(call, tabId, { action, ref, selector: args.selector, value, checked })
          return done(t('res.input.fieldDone', { target: ref != null ? `[${ref}]` : args.selector || t('res.input.active') }))
        }
        case 'key': {
          if (!args.key) throw new Error(t('err.keyNeedsKey'))
          const r = await call('key', { tabId, key: args.key, chooser: true })
          return done(t('res.input.pressedKey', { key: args.key }) + chooserNote(r, tabId), r)
        }
        case 'select': {
          if (!selector && !el) throw new Error(t('err.selectNeedsTarget'))
          if (args.value === undefined) throw new Error(t('err.selectNeedsValue'))
          const r = el?.shadow
            ? await selectInPage(call, tabId, args.ref, args.value)
            : await call('select', { tabId, selector, value: args.value })
          return done(t('res.input.selected', { label: r.label, value: r.value }), r)
        }
        case 'upload': {
          if (!args.files?.length) throw new Error(t('err.uploadNeedsFiles'))
          noShadow('upload')
          const files = uploadable(args.files, sessionCwd(exec))
          if (!selector && !el) {
            // 没给目标：塞给本会话刚才点击时拦下的那个选文件框（带着点击回话里的 id 去，扩展核对）
            const key = chooserKey(tabId)
            pruneEntries(chooserIds, CHOOSER_TTL)
            const used = chooserIds.get(key)
            let r
            try { r = await call('upload', { tabId, files, chooserId: used?.value }) } catch (e) { throw uploadError(e, true) }
            if (!r || !r.chooser) throw new Error(t('err.uploadNeedsTarget'))
            // 等回包时这个会话可能又点开了新框（存了新 id）：只删这次用掉的
            if (chooserIds.get(key) === used) chooserIds.delete(key)
            return { text: t('res.input.uploadedChooser', { n: r.files.length }) }
          }
          let r
          try { r = await call('upload', { tabId, selector, files }) } catch (e) { throw uploadError(e) }
          return { text: t('res.input.uploaded', { n: r.files.length, target }) }
        }
        case 'focus': {
          if (!selector && !el) throw new Error(t('err.focusNeedsTarget'))
          if (el && el.shadow) await focusShadow(call, tabId, args.ref)
          else await call('focus', { tabId, selector })
          return { text: t('res.input.focused', { target }) }
        }
        case 'hover': {
          const byPoint = el && el.shadow
          if (!selector && !byPoint && (args.x === undefined || args.y === undefined)) {
            throw new Error(t('err.hoverNeedsTarget'))
          }
          const r = await call('hover', {
            tabId,
            x: byPoint ? el.x : selector ? undefined : Number(args.x),
            y: byPoint ? el.y : selector ? undefined : Number(args.y),
            selector: byPoint ? undefined : selector || undefined,
            ...withCursor(),
          })
          return {
            text:
              t('res.input.hovered', { x: r.x, y: r.y }) +
              (r.target ? t('res.input.hoveredEl', { tag: r.target.tag, text: r.target.text }) : ''),
          }
        }
        case 'scroll': {
          if (args.ref != null || args.selector) {
            const r = await scrollElement(call, tabId, args)
            return { text: t('res.input.scrolledEl', r) }
          }
          const r = await call('scroll', { tabId, deltaY: Number(args.dy ?? 600), deltaX: Number(args.dx || 0) })
          return {
            text: t('res.input.scrolled', {
              dy: `${r.deltaY}px`,
              scrollY: r.scrollY,
              pageHeight: r.pageHeight,
            }),
          }
        }
        default:
          throw new Error(t('err.unknownAction', { action: args.action }))
      }
    },
  })
}

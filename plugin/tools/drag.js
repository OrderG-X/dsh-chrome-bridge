import { t } from '../core/locale.js'
import { call } from '../core/transport.js'
import { defineTool, present, textOutput } from '../core/tooldef.js'
import { cursorReady, emulateFocus, withCursor, hasBuiltinCursor } from '../core/ext.js'
import { locate } from '../refs.js'
import { drag } from '../drag.js'

export function buildDrag({ resolveTab, TAB, REF }) {
  return defineTool({
    name: 'browser_drag',
    description: t('tool.drag.desc'),
    parameters: {
      tab: { type: 'string', description: TAB },
      fromRef: { type: 'integer', description: t('tool.drag.fromRef', { ref: REF }) },
      fromSelector: { type: 'string', description: t('tool.drag.fromSelector') },
      fromText: { type: 'string', description: t('tool.drag.fromText') },
      fromX: { type: 'integer', description: t('tool.drag.fromX') },
      fromY: { type: 'integer', description: t('tool.drag.fromY') },
      toRef: { type: 'integer', description: t('tool.drag.toRef') },
      toSelector: { type: 'string', description: t('tool.drag.toSelector') },
      toText: { type: 'string', description: t('tool.drag.toText') },
      toX: { type: 'integer', description: t('tool.drag.toX') },
      toY: { type: 'integer', description: t('tool.drag.toY') },
      steps: { type: 'integer', description: t('tool.drag.steps') },
    },
    output: textOutput,
    presentCall: present('drag', 'browser_drag'),
    async execute(args) {
      const tabId = await resolveTab(args.tab)
      const end = (p) => {
        const ref = args[`${p}Ref`]
        if (ref !== undefined && ref !== null) return { ref: Number(ref) }
        if (args[`${p}Selector`]) return { selector: args[`${p}Selector`] }
        if (args[`${p}Text`]) return { text: args[`${p}Text`] }
        const x = args[`${p}X`]
        const y = args[`${p}Y`]
        if (x !== undefined && x !== null && y !== undefined && y !== null) return { x: Number(x), y: Number(y) }
        throw new Error(t('err.dragNeedsEnd', {
          which: p === 'from' ? t('which.start') : t('which.end'),
          ref: `${p}Ref`, sel: `${p}Selector`, txt: `${p}Text`, xy: `${p}X+${p}Y`,
        }))
      }
      const from = end('from')
      const to = end('to')
      await emulateFocus(tabId)
      for (const target of [from, to]) if (target.ref != null) await locate(call, tabId, target.ref)
      await cursorReady()
      const cursorArgs = withCursor()
      const cursor = hasBuiltinCursor() || cursorArgs.script
        ? {
          move: async (x, y, o = {}) => (await call('cursor', {
            tabId, action: 'move', x: Math.round(x), y: Math.round(y), duration: o.duration, straight: o.straight, text: o.label, ...cursorArgs,
          })).duration,
          down: () => call('cursor', { tabId, action: 'down', ...cursorArgs }),
          up: () => call('cursor', { tabId, action: 'up', ...cursorArgs }),
        }
        : undefined
      return { text: await drag(call, tabId, from, to, { steps: args.steps, cursor }) }
    },
  })
}

import { t } from '../core/locale.js'
import { hasCap } from '../core/ext.js'
import { actionReceipt, blocksObservation, observeParam, observeResult, originOf, probeState, releaseSecretTokens, validateExpect, validateNavWait } from '../core/receipt.js'
import { callInfo } from '../core/transport.js'
import { defineTool, executeInScope, present, short, textOutput, WAIT_MAX_MS } from '../core/tooldef.js'
import { isFrameRef } from '../features/frames.js'

const INPUT_PREFIX = 'browser_input'
const STEP_FIELDS = {
  click: [['browser_click', 'ref selector text x y count button expect']],
  type: [[INPUT_PREFIX, 'ref selector text clear submit']],
  key: [[INPUT_PREFIX, 'key']],
  select: [[INPUT_PREFIX, 'ref selector value']],
  check: [[INPUT_PREFIX, 'ref selector checked']],
  fill: [['browser_fill', 'fields submitRef expect'], [INPUT_PREFIX, 'ref selector value text']],
  hover: [[INPUT_PREFIX, 'ref selector x y']],
  scroll: [[INPUT_PREFIX, 'ref selector dx dy x y']],
  wait: [['browser_wait', 'selector text url gone network responseUrl newTab timeoutMs']],
  nav: [['browser_nav', 'url wait expect']],
}

const validType = (spec, value) => {
  switch (spec.type) {
    case 'integer':
      return Number.isSafeInteger(value) && value >= (spec.minimum ?? -Infinity) && value <= (spec.maximum ?? Infinity)
    case 'string':
      return typeof value === 'string' && (!spec.enum || spec.enum.includes(value))
    case 'boolean':
      return typeof value === 'boolean'
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    case 'array':
      return Array.isArray(value)
    default:
      return false
  }
}

function isInlineNavigation(step) {
  if (step?.action !== 'nav' || typeof step.url !== 'string') return false
  try { return ['javascript:', 'data:'].includes(new URL(step.url).protocol) }
  catch { return false }
}

const validPosRef = (ref) => Number.isSafeInteger(ref) && ref >= 1
const hasVal = (v) => v !== undefined && v !== null && v !== ''
const KEY_MODS = new Set(['alt', 'ctrl', 'meta', 'shift'])
const KEY_NAMES = new Set([
  'enter', 'tab', 'escape', 'esc', 'backspace', 'delete',
  'arrowup', 'arrowdown', 'arrowleft', 'arrowright',
  'home', 'end', 'pageup', 'pagedown', 'space',
])

function isValidKeySpec(spec) {
  if (typeof spec !== 'string') return false
  const parts = spec.split('+').map((s) => s.trim()).filter(Boolean)
  if (!parts.length) return false
  const keyName = parts.pop()
  for (const mod of parts) if (!KEY_MODS.has(mod.toLowerCase())) return false
  return KEY_NAMES.has(keyName.toLowerCase()) || keyName.length === 1
}

function validateStepSemantics(step, toolName) {
  if (step.ref !== undefined && !validPosRef(step.ref)) return t('err.refNotInt', { ref: step.ref })
  if (step.expect !== undefined) {
    try { validateExpect(step.expect) } catch (e) { return e.message }
  }
  const hasRef = step.ref != null
  const hasSel = hasVal(step.selector)
  const hasText = hasVal(step.text)
  const hasXY = step.x !== undefined || step.y !== undefined
  const bothXY = step.x !== undefined && step.y !== undefined
  switch (step.action) {
    case 'click': {
      const targets = Number(hasRef) + Number(hasSel) + Number(hasText) + Number(hasXY)
      if (targets !== 1 || (hasXY && !bothXY)) return targets === 0 ? t('err.clickNeeds') : t('err.batchStep')
      if (step.count !== undefined && (!Number.isSafeInteger(step.count) || step.count < 1)) return t('err.batchStep')
      return null
    }
    case 'type':
      if (hasRef && hasSel) return t('err.batchStep')
      return typeof step.text === 'string' ? null : t('err.typeNeedsText')
    case 'key':
      if (!hasVal(step.key)) return t('err.keyNeedsKey')
      return isValidKeySpec(step.key) ? null : t('err.batchStep')
    case 'select':
      if (Number(hasRef) + Number(hasSel) !== 1) return !hasRef && !hasSel ? t('err.selectNeedsTarget') : t('err.batchStep')
      return step.value !== undefined ? null : t('err.selectNeedsValue')
    case 'check':
      if (hasRef && hasSel) return t('err.batchStep')
      return typeof step.checked === 'boolean' ? null : t('err.checkedNeeded')
    case 'fill': {
      if (toolName === 'browser_fill') {
        const { fields, submitRef } = step
        if (!Array.isArray(fields) || fields.length < 1 || fields.length > 30) return t('err.fillCount')
        const allowedKeys = new Set(['ref', 'value', 'action', 'checked'])
        for (const f of fields) {
          if (!f || typeof f !== 'object' || Array.isArray(f) || !Object.keys(f).every((k) => allowedKeys.has(k))) {
            return t('err.fillField', { ref: f?.ref ?? '?' })
          }
          if (f.value !== undefined && typeof f.value !== 'string') return t('err.fillField', { ref: f.ref ?? '?' })
          if (f.checked !== undefined && typeof f.checked !== 'boolean') return t('err.fillField', { ref: f.ref ?? '?' })
          if (f.action !== undefined && (typeof f.action !== 'string' || !['fill', 'select', 'check'].includes(f.action))) {
            return t('err.fillField', { ref: f.ref ?? '?' })
          }
          const act = f.action !== undefined ? f.action : (typeof f.checked === 'boolean' && f.value === undefined ? 'check' : 'fill')
          if (!validPosRef(f.ref) || !['fill', 'select', 'check'].includes(act) ||
              (act === 'check' ? (typeof f.checked !== 'boolean' || f.value !== undefined)
                : (typeof f.value !== 'string' || f.checked !== undefined))) {
            return t('err.fillField', { ref: f.ref ?? '?' })
          }
        }
        if (submitRef !== undefined && !validPosRef(submitRef)) return t('err.refNotInt', { ref: submitRef })
        return null
      }
      if (hasRef && hasSel) return t('err.batchStep')
      if (step.value !== undefined && step.text !== undefined) return t('err.batchStep')
      return step.value !== undefined || step.text !== undefined ? null : t('err.typeNeedsText')
    }
    case 'hover': {
      const targets = Number(hasRef) + Number(hasSel) + Number(hasXY)
      if (targets !== 1 || (hasXY && !bothXY)) return targets === 0 ? t('err.hoverNeedsTarget') : t('err.batchStep')
      return null
    }
    case 'scroll': {
      const targets = Number(hasRef) + Number(hasSel) + Number(hasXY)
      if (targets > 1 || (hasXY && !bothXY)) return t('err.batchStep')
      return null
    }
    case 'wait': {
      const extWait = step.network === 'idle' || hasVal(step.responseUrl) || step.newTab === true
      const given = [step.selector, step.text, !step.newTab ? step.url : undefined, step.network, step.responseUrl].filter(hasVal).length +
        Number(step.newTab === true)
      if (given !== 1 || (extWait && step.gone)) return t('err.waitNeedsOne')
      if (step.timeoutMs !== undefined && (!Number.isSafeInteger(step.timeoutMs) || step.timeoutMs < 1 || step.timeoutMs > WAIT_MAX_MS)) {
        return t('err.batchStep')
      }
      return null
    }
    case 'nav': {
      if (typeof step.url !== 'string' || !step.url.trim()) return t('err.navNeedsUrl')
      let parsed
      try { parsed = new URL(step.url) } catch { return t('err.batchStep') }
      if (['javascript:', 'data:', 'chrome-extension:'].includes(parsed.protocol)) return t('err.batchStep')
      if (step.wait !== undefined) {
        try { validateNavWait(step.wait) } catch (e) { return e.message }
      }
      return null
    }
    default:
      return t('err.batchStep')
  }
}

function usesFrameRef(step) {
  return isFrameRef(step.ref) || isFrameRef(step.submitRef) ||
    (Array.isArray(step.fields) && step.fields.some((f) => isFrameRef(f?.ref)))
}

export function buildBatch({ resolveTab, TAB }, tools) {
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  const stripDesc = (schema) => {
    if (!schema || typeof schema !== 'object') return schema
    const { description: _d, ...rest } = schema
    if (rest.items) rest.items = stripDesc(rest.items)
    if (rest.properties) {
      rest.properties = Object.fromEntries(Object.entries(rest.properties).map(([k, v]) => [k, stripDesc(v)]))
    }
    return rest
  }
  const flatProps = { action: { type: 'string', enum: Object.keys(STEP_FIELDS) } }
  const variants = Object.entries(STEP_FIELDS).flatMap(([action, choices]) => choices.map(([name, fields]) => {
    const tool = byName.get(name)
    const properties = { action: { type: 'string', enum: [action] } }
    for (const field of fields.split(' ')) {
      const clean = stripDesc(tool.parameters.properties[field])
      properties[field] = clean
      if (!(field in flatProps)) flatProps[field] = clean
    }
    const required = name === 'browser_fill' ? ['action', 'fields'] : ['action']
    return { tool, shape: { type: 'object', properties, required, additionalProperties: false } }
  }))

  return defineTool({
    name: 'browser_batch',
    description: t('tool.batch.desc'),
    parameters: {
      tab: { type: 'string', description: TAB },
      steps: { type: 'array', required: true, minItems: 1, maxItems: 12,
        items: { type: 'object', required: ['action'], properties: flatProps, additionalProperties: false },
        description: t('tool.batch.steps') },
      stopOnNav: { type: 'boolean', default: true, description: t('tool.batch.stopOnNav') },
      observe: observeParam(),
    },
    output: textOutput,
    presentCall: present('batch', 'browser_batch'),
    async execute({ tab, steps, stopOnNav = true, observe = 'diff' }, exec) {
      if (!Array.isArray(steps) || steps.length < 1 || steps.length > 12) throw new Error(t('err.batchCount'))
      if (typeof stopOnNav !== 'boolean' || !observeParam().enum.includes(observe)) throw new Error(t('err.batchOptions'))
      const planned = steps.map((step, index) => {
        const variant = step && !Array.isArray(step) && typeof step === 'object' &&
          variants.find(({ shape }) => shape.required.every((key) => Object.hasOwn(step, key)) &&
            Object.entries(step).every(([key, value]) =>
              Object.hasOwn(shape.properties, key) && validType(shape.properties[key], value)))
        const tool = isInlineNavigation(step) ? undefined : variant?.tool
        const reason = tool ? validateStepSemantics(step, tool.name) : t('err.batchStep')
        return { step, index: index + 1, tool: reason ? undefined : tool, reason }
      })
      const invalid = planned.find(({ tool }) => !tool)
      if (invalid) {
        return { text: t('res.batch.stopped', { step: invalid.index, reason: invalid.reason || t('err.batchStep') }) }
      }

      const tabId = await resolveTab(tab)
      const [modernAct, modernWait] = await Promise.all([hasCap('actV1'), hasCap('inPageWait')])
      const batch = { tabId, stopOnNav, observe, secretTokens: [] }
      const store = callInfo.getStore()
      const lines = []
      let count = 0
      let stopped
      let latest
      let suppressObservation = false
      await callInfo.run({ ...store, batch }, async () => {
        try {
          batch.current = await probeState(tabId, { strict: true })
          if (!Number.isInteger(batch.current?.controlEpoch)) throw new Error(t('err.batchControl'))
          batch.controlEpoch = batch.current.controlEpoch
          if (stopOnNav && batch.current?.documentToken == null) {
            stopped = { step: 1, reason: t('res.batch.unverified') }
            suppressObservation = true
            return
          }
          batch.expectedUrlHash = batch.current?.urlHash
          batch.expectedDocToken = batch.current?.documentToken
          batch.expectedNavGen = batch.current?.navGeneration
        } catch (error) {
          stopped = { step: 1, reason: error.message }
          return
        }
        for (const { step, index, tool } of planned) {
          const { action, ...params } = step
          batch.receipt = null
          batch.error = null
          batch.skipObservation = false
          try {
            const swDocGuarded = action === 'wait'
              ? (modernWait && step.newTab !== true)
              : (modernAct && (action === 'click' || !usesFrameRef(step)))
            if (stopOnNav && index > 1 && action !== 'nav' && !swDocGuarded) {
              const now = await probeState(tabId, { strict: true })
              if (!now || now.documentToken == null) {
                stopped = { step: index, reason: t('res.batch.unverified') }
                suppressObservation = true
                break
              }
              if ((batch.expectedUrlHash && now.urlHash && now.urlHash !== batch.expectedUrlHash) ||
                  (batch.expectedDocToken != null && now.documentToken !== batch.expectedDocToken) ||
                  (Number.isInteger(batch.expectedNavGen) && Number.isInteger(now.navGeneration) && now.navGeneration !== batch.expectedNavGen)) {
                stopped = { step: index, reason: t('res.batch.navigated') }
                suppressObservation = true
                break
              }
            }
            const args = tool.name === INPUT_PREFIX ? { ...params, action } : params
            if (action === 'nav') args.action = 'go'
            const result = await executeInScope(tool, args, exec)
            latest = batch.receipt || await actionReceipt(tabId, batch.current)
            if (stopOnNav && latest && !latest.pendingDialog && !latest.protectedSite &&
                !latest.navigated && !latest.originChanged) {
              if (latest.documentToken == null) {
                latest = { ...latest, unverified: true }
              } else if ((batch.expectedUrlHash && latest.urlHash && latest.urlHash !== batch.expectedUrlHash) ||
                  (batch.expectedDocToken != null && latest.documentToken !== batch.expectedDocToken) ||
                  (Number.isInteger(batch.expectedNavGen) && Number.isInteger(latest.navGeneration) && latest.navGeneration !== batch.expectedNavGen)) {
                latest = { ...latest, navigated: true }
              }
            }
            suppressObservation ||= blocksObservation(latest)
            lines.push(`${index}. ${result.text}`)
            if (batch.error || latest.error) throw batch.error || latest.error
            count++
            if (latest.pendingDialog || latest.unverified || latest.protectedSite ||
                stopOnNav && (latest.navigated || latest.originChanged)) {
              const reason = latest.pendingDialog ? t('res.batch.dialog')
                : latest.protectedSite ? t('res.batch.protected')
                  : latest.unverified ? t('res.batch.unverified') : t('res.batch.navigated')
              stopped = { step: index, reason }
              break
            }
            if (latest.url) {
              batch.current = { url: latest.url, urlHash: latest.urlHash, title: latest.title, documentToken: latest.documentToken, navGeneration: latest.navGeneration }
              batch.expectedUrlHash = latest.urlHash
              batch.expectedDocToken = latest.documentToken
              batch.expectedNavGen = latest.navGeneration
            }
          } catch (error) {
            const isNav = error.code === 'BATCH_NAVIGATED' || String(error.message || '').startsWith('BATCH_NAVIGATED')
            stopped = { step: index, reason: isNav ? t('res.batch.navigated') : error.message }
            suppressObservation = true
            break
          }
        }
      })
      try {
        if (count) lines.unshift(t('res.batch.completed', { count }))
        if (stopped) lines.push(t('res.batch.stopped', { step: stopped.step, reason: short(stopped.reason, 300) }))
        const observation = !suppressObservation && !batch.skipObservation && latest && originOf(latest.url)
          ? await observeResult(tabId, latest, observe, batch.controlEpoch, batch.secretTokens) : ''
        return { text: lines.join('\n') + observation }
      } finally {
        await releaseSecretTokens(tabId, batch.secretTokens)
      }
    },
  })
}

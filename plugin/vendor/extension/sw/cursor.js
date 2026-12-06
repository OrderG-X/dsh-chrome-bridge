import { ensure, evaluate, send } from './cdp.js'
import { withChooser } from './chooser.js'
import { PAUSED_MSG, S } from './state.js'
import { CURSOR_ICON, CURSOR_TAB_TITLE, IDLE_ICON, labels, setTabFavicon } from './tabui.js'
import { log, sleep, timeLeft, within } from './util.js'

const isTimeoutError = (e) => /操作超时|等待光标超时|等待调试器超时/.test(String((e && e.message) || e))
const RELEASED_MSG = '控制已被用户放开，操作已中止'

function bumpControlEpoch(tabId) {
  const id = Number(tabId)
  const next = (S.controlEpoch.get(id) || 0) + 1
  S.controlEpoch.set(id, next)
  return next
}

async function injectCursor(tabId, deadline) {
  if (S.paused || !S.showCursor) return false
  const id = Number(tabId)
  if (!S.cursorReady.has(id)) {
    const epoch = S.controlEpoch.get(id) || 0
    const seq = (S.cursorInjectSeq.get(id) || 0) + 1
    S.cursorInjectSeq.set(id, seq)
    const budget = () => (deadline !== undefined ? timeLeft(deadline) : undefined)
    const exec = chrome.scripting.executeScript({ target: { tabId: id }, world: 'MAIN', files: ['in-page-cursor.js'] })
    try {
      await (deadline !== undefined ? within(exec, budget(), '等待光标超时') : exec)
    } catch (e) {
      // 超时后如果注入稍晚落进页面，仅在没有更新一轮注入接手时主动收掉，避免误伤新光标
      void Promise.resolve(exec).then(() => {
        if (S.cursorInjectSeq.get(id) === seq &&
            (!S.cursorReady.has(id) || S.paused || !S.showCursor || (S.controlEpoch.get(id) || 0) !== epoch)) {
          return hidePageCursor(id)
        }
      }, () => {})
      throw e
    }
    if (S.paused) {
      if (S.cursorInjectSeq.get(id) === seq) void hidePageCursor(id)
      throw new Error(PAUSED_MSG)
    }
    if (!S.showCursor || (S.controlEpoch.get(id) || 0) !== epoch || S.cursorInjectSeq.get(id) !== seq) {
      if (S.cursorInjectSeq.get(id) === seq) void hidePageCursor(id)
      return false
    }
    const p = S.cursorPos.get(id)
    if (p) await evaluate(tabId, `window.__dshCursor.pos() || window.__dshCursor.place(${p.x}, ${p.y})`, false, budget()).catch(() => {})
    if (S.paused) {
      if (S.cursorInjectSeq.get(id) === seq) void hidePageCursor(id)
      throw new Error(PAUSED_MSG)
    }
    if (!S.showCursor || (S.controlEpoch.get(id) || 0) !== epoch || S.cursorInjectSeq.get(id) !== seq) {
      if (S.cursorInjectSeq.get(id) === seq) void hidePageCursor(id)
      return false
    }
    S.cursorReady.add(id)
    // 语义：标签页上出现小鼠标 = 这个页面里真的有一只鼠标（页内光标已就位）
    // 移出点击关键路径，防止 favicon 注入卡住队列；内部写入前复核接管代次
    void markCursor(tabId, true, epoch)
  }
  return true
}

/**
 * 调页内光标。cursorReady 可能已经过期（页面刚跳走、loadEventFired 还没到；或者页面里还是旧版光标），
 * 所以表达式里先探一下 v4 以上光标在不在，不在就重注一次再来。光标装不上返回 undefined。
 */
async function cursorDo(tabId, expr, deadline) {
  const id = Number(tabId)
  const NONE = '__dsh_no_cursor__'
  const probe = `((window.__dshCursor && window.__dshCursor.version >= 4) ? (${expr}) : ${JSON.stringify(NONE)})`
  if (!S.cursorReady.has(id) && !(await injectCursor(tabId, deadline))) return undefined
  let r = await evaluate(tabId, probe, false, deadline && timeLeft(deadline))
  if (r === NONE) {
    S.cursorReady.delete(id)
    if (!(await injectCursor(tabId, deadline))) return undefined
    r = await evaluate(tabId, probe, false, deadline && timeLeft(deadline))
  }
  return r === NONE ? undefined : r
}

/** 光标滑到 (x, y)，可顺带亮出名牌文字。返回滑行时长 ms；光标装不上返回 null（不影响真实操作）。 */
async function cursorMove(tabId, x, y, opts = {}) {
  const id = Number(tabId)
  const px = Math.round(Number(x))
  const py = Math.round(Number(y))
  const mo = { straight: !!opts.straight }
  if (opts.duration != null) mo.duration = Math.max(0, Math.round(Number(opts.duration)))
  const say = opts.label ? `c.label(${JSON.stringify(String(opts.label).slice(0, 80))});` : ''
  const agent = opts.agentMs ? `c.beginAgent && c.beginAgent(${Math.round(opts.agentMs)});` : ''
  const epoch = S.controlEpoch.get(id) || 0
  try {
    const d = await cursorDo(tabId, `(() => { const c = window.__dshCursor; ${agent} const dur = c.move(${px}, ${py}, ${JSON.stringify(mo)}); ${say} return dur })()`, opts.deadline)
    if (d === undefined) return null
    if (!S.cursorReady.has(id) || S.paused || !S.showCursor || (S.controlEpoch.get(id) || 0) !== epoch) {
      void hidePageCursor(id)
      return null
    }
    S.cursorPos.set(id, { x: px, y: py })
    if (opts.agentMs) S.pageAgentUntil.set(id, Date.now() + Math.round(opts.agentMs))
    return Number(d) || 0
  } catch (e) {
    if (opts.deadline !== undefined && (Date.now() >= opts.deadline || isTimeoutError(e))) throw e
    return null
  }
}

// Chrome's focus emulation makes document.hasFocus() unsuitable here.
async function moveForAction(tabId, x, y, opts) {
  let foreground
  try {
    const tab = await chrome.tabs.get(Number(tabId))
    if (tab.active === false) foreground = false
    else if (tab.active === true) foreground = (await chrome.windows.get(tab.windowId)).focused
  } catch {}
  opts.check?.()
  const d = await cursorMove(tabId, x, y, { ...opts, ...(foreground === false && { duration: 0 }) })
  // Older hosts that cannot report foreground status keep the original demonstration timing.
  if (d !== null && foreground !== false && (S.cursorPace === 'smooth' || foreground === undefined)) {
    await (opts.deadline ? within(settle(d), timeLeft(opts.deadline), '等待光标超时') : settle(d))
  }
  return d
}

/** 光标的其它表情（click / down / up / label / scroll）：只在光标已经在页面里时做，出错不管 */
async function cursorFx(tabId, expr, deadline) {
  if (!S.cursorReady.has(Number(tabId))) return undefined
  try { return await cursorDo(tabId, expr, deadline) } catch (e) {
    if (deadline !== undefined && (Date.now() >= deadline || isTimeoutError(e))) throw e
    return undefined
  }
}

/** 等光标飞到位：人眼先看到"要点这儿"，再发真实事件 */
const settle = (d) => sleep(Math.min(280, Math.max(60, d || 0)) + 20)

/** 用 scripting 在 MAIN world 收掉页内光标（不依赖 CDP，调试器已断开时也能收）。 */
async function hidePageCursor(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId: Number(tabId) },
      world: 'MAIN',
      func: () => { try { window.__dshCursor && window.__dshCursor.hide() } catch {} },
    })
  } catch {}
}

/** 标签上的小鼠标只跟"页内光标在不在"：在 → 亮；hide / 导航 / 松手 → 灭。 */
async function markCursor(tabId, on, expectedEpoch) {
  const id = Number(tabId)
  const stillValid = () => !on || expectedEpoch === undefined ||
    (S.cursorReady.has(id) && S.showCursor && !S.paused && (S.controlEpoch.get(id) || 0) === expectedEpoch)
  if (!stillValid()) return
  try {
    await chrome.action.setIcon({ tabId: id, path: on ? CURSOR_ICON : IDLE_ICON })
    if (!stillValid()) return
    await chrome.action.setTitle({ tabId: id, title: on ? CURSOR_TAB_TITLE[S.UI_LANG] : '' })
  } catch {}
  if (!stillValid()) return
  await setTabFavicon(id, on)
  if (on && expectedEpoch !== undefined && !stillValid()) {
    try {
      await chrome.action.setIcon({ tabId: id, path: IDLE_ICON })
      await chrome.action.setTitle({ tabId: id, title: '' })
    } catch {}
    await setTabFavicon(id, false)
  }
}

async function installInputListener(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: 'ISOLATED', injectImmediately: true, func: () => {
      if (globalThis.__dshInputInstalled) return
      globalThis.__dshInputInstalled = true
      let lastRepeat = -Infinity
      const onInput = ev => {
        if (ev.isTrusted !== true) return
        if (ev.repeat) {
          const now = performance.now()
          if (now - lastRepeat < 200) return
          lastRepeat = now
        }
        let isTop = true
        let coordsTop = true
        let px = Number.isFinite(ev.clientX) ? ev.clientX : NaN
        let py = Number.isFinite(ev.clientY) ? ev.clientY : NaN
        try {
          isTop = window === window.top
          if (!isTop) {
            const badTransform = (st) => {
              if (!st) return false
              const tf = st.transform
              if (tf && tf !== 'none') {
                const m = /^matrix\(\s*([+-]?[\d.eE]+)\s*,\s*0\s*,\s*0\s*,\s*([+-]?[\d.eE]+)\s*,/.exec(tf)
                if (!m || !(Number(m[1]) > 0) || !(Number(m[2]) > 0)) return true
              }
              const rt = st.rotate
              if (rt && rt !== 'none' && rt !== '0deg') return true
              const sc = st.scale
              if (sc && sc !== 'none') {
                const nums = String(sc).trim().split(/\s+/).map(Number)
                if (!nums.length || nums.some(n => !(n > 0))) return true
              }
              return false
            }
            let w = window
            while (w && w !== window.top) {
              const f = w.frameElement
              if (!f) { coordsTop = false; break }
              const fr = f.getBoundingClientRect()
              const getCs = w.parent && typeof w.parent.getComputedStyle === 'function' ? (n) => w.parent.getComputedStyle(n) : null
              const fs = getCs ? getCs(f) : null
              let mirroredOrRotated = badTransform(fs)
              if (!mirroredOrRotated && getCs) {
                const nextAnc = (n) => {
                  if (!n) return null
                  if (n.assignedSlot) return n.assignedSlot
                  if (n.parentElement) return n.parentElement
                  const root = typeof n.getRootNode === 'function' ? n.getRootNode() : null
                  return root && root !== n ? (root.host || null) : null
                }
                let anc = nextAnc(f)
                let steps = 0
                for (; anc && steps < 64; steps++) {
                  if (badTransform(getCs(anc))) { mirroredOrRotated = true; break }
                  anc = nextAnc(anc)
                }
                if (anc) mirroredOrRotated = true
              }
              if (mirroredOrRotated) { coordsTop = false; break }
              const sx = f.offsetWidth > 0 && Number.isFinite(fr.width) ? fr.width / f.offsetWidth : 1
              const sy = f.offsetHeight > 0 && Number.isFinite(fr.height) ? fr.height / f.offsetHeight : 1
              if (Number.isFinite(px) && Number.isFinite(py)) {
                px = fr.left + sx * (px + (f.clientLeft || 0) + (parseFloat(fs && fs.paddingLeft) || 0))
                py = fr.top + sy * (py + (f.clientTop || 0) + (parseFloat(fs && fs.paddingTop) || 0))
              }
              w = w.parent
            }
          }
        } catch {
          isTop = false
          coordsTop = false
        }
        const msg = { bridgeEvent: 'userInput', type: ev.type, top: isTop, coordsTop }
        if (ev.type === 'keydown') {
          if (typeof ev.key === 'string') msg.key = ev.key
          if (typeof ev.code === 'string') msg.code = ev.code
        } else {
          if (typeof ev.button === 'number') msg.button = ev.button
          if (Number.isFinite(ev.clientX) && Number.isFinite(ev.clientY)) {
            msg.x = Math.round(coordsTop ? px : ev.clientX)
            msg.y = Math.round(coordsTop ? py : ev.clientY)
          }
        }
        chrome.runtime.sendMessage(msg).catch(() => {})
      }
      for (const type of ['pointerdown', 'keydown']) window.addEventListener(type, onInput, { capture: true, passive: true })
    } })
  } catch (e) { log('无法监听页内输入:', String(e)) }
}

async function mountHandoff({ tabId, id, reason }) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', injectImmediately: true,
      args: [{ id, reason, title: labels[S.UI_LANG].handoff, doneLabel: labels[S.UI_LANG].done }],
      func: ({ id, reason, title, doneLabel }) => {
        const prev = globalThis.__dshHandoff
        if (prev?.id === id && prev.host.isConnected) return
        prev?.host.remove()
        const host = document.createElement('div')
        host.id = 'dsh-handoff'
        host.setAttribute('popover', 'manual')
        host.style.cssText = 'position:fixed;inset:12px 0 auto;margin:0 auto;width:max-content;max-width:94vw;padding:0;border:0;background:transparent;pointer-events:none;z-index:2147483647;color-scheme:light dark'
        const root = host.attachShadow({ mode: 'closed' })
        const bar = document.createElement('div')
        bar.style.cssText = 'pointer-events:auto;display:flex;align-items:center;gap:12px;padding:12px 16px;border:1px solid GrayText;border-radius:12px;background:Canvas;color:CanvasText;font:14px/1.4 system-ui'
        const label = document.createElement('span')
        label.textContent = reason ? title + ' · ' + reason : title
        const button = document.createElement('button')
        button.textContent = doneLabel
        button.addEventListener('click', ev => {
          if (!ev.isTrusted) return
          ev.stopPropagation()
          host.remove()
          chrome.runtime.sendMessage({ bridgeEvent: 'handoffDone', id }).catch(() => {})
        })
        bar.append(label, button)
        root.append(bar)
        document.documentElement.append(host)
        globalThis.__dshHandoff = { id, host }
        host.showPopover?.()
      },
    })
  } catch (e) { log('页内交接提示不可用:', String(e)) }
}

function refreshControls(tabId) {
  if (S.attached.has(tabId)) void installInputListener(tabId)
  if (S.activeHandoff?.tabId === tabId && !S.activeHandoff.settled) void mountHandoff(S.activeHandoff)
}

const BUTTON_INDEX = { left: 0, middle: 1, right: 2, back: 3, forward: 4 }

function agentInputSpec(method, params) {
  if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') {
    const spec = { kind: 'pointerdown' }
    if (params.button && Object.hasOwn(BUTTON_INDEX, params.button)) spec.button = BUTTON_INDEX[params.button]
    if (Number.isFinite(Number(params.x)) && Number.isFinite(Number(params.y))) {
      spec.x = Math.round(Number(params.x))
      spec.y = Math.round(Number(params.y))
    }
    return [spec]
  }
  if (method === 'Input.dispatchTouchEvent' && params?.type === 'touchStart') return [{ kind: 'pointerdown' }]
  if (method === 'Input.dispatchKeyEvent' && params?.type !== 'keyUp') {
    const spec = { kind: 'keydown' }
    if (typeof params?.key === 'string' && params.key) spec.key = params.key
    if (typeof params?.code === 'string' && params.code) spec.code = params.code
    return [spec]
  }
  if (method === 'Input.insertText') return []
  if (typeof method === 'string' && method.startsWith('Input.')) {
    if (method === 'Input.dispatchMouseEvent' || method === 'Input.dispatchTouchEvent' || method === 'Input.dispatchKeyEvent') return []
    return [{ kind: 'pointerdown' }, { kind: 'keydown' }]
  }
  return []
}

function agentInputKinds(method, params) {
  return agentInputSpec(method, params).map(s => s.kind)
}

function beginAgentInput(tabId, ms = 1500, kindsOrSpecs = ['pointerdown', 'keydown']) {
  if (!kindsOrSpecs || !kindsOrSpecs.length) return []
  const id = Number(tabId)
  const now = Date.now()
  const until = now + ms
  const specs = kindsOrSpecs.map(item => (typeof item === 'string' ? { kind: item } : { ...item }))
  S.agentInputUntil.set(id, Math.max(S.agentInputUntil.get(id) || 0, until))
  const list = (S.agentInputEvents.get(id) || []).filter(e => e.expiresAt > now)
  const tokens = []
  for (const s of specs) {
    S.agentInputKindUntil.set(`${id}:${s.kind}`, Math.max(S.agentInputKindUntil.get(`${id}:${s.kind}`) || 0, until))
    const entry = { ...s, expiresAt: until }
    list.push(entry)
    tokens.push(entry)
  }
  S.agentInputEvents.set(id, list)
  return tokens
}
function endAgentInput(tabId, graceMs = 150, kindsOrTokens = ['pointerdown', 'keydown']) {
  if (!kindsOrTokens || !kindsOrTokens.length) return
  const id = Number(tabId)
  const now = Date.now()
  if (S.attached.has(id)) {
    const until = now + graceMs
    const list = (S.agentInputEvents.get(id) || []).filter(e => e.expiresAt > now)
    for (const item of kindsOrTokens) {
      if (typeof item === 'string') {
        S.agentInputKindUntil.set(`${id}:${item}`, until)
        for (const e of list) if (e.kind === item) e.expiresAt = Math.min(e.expiresAt, until)
      } else if (item && typeof item === 'object') {
        item.expiresAt = Math.min(item.expiresAt, until)
        S.agentInputKindUntil.set(`${id}:${item.kind}`, Math.max(until, ...list.filter(e => e.kind === item.kind).map(e => e.expiresAt)))
      }
    }
    if (list.length) S.agentInputEvents.set(id, list)
    else S.agentInputEvents.delete(id)
    const maxUntil = Math.max(
      S.agentInputKindUntil.get(`${id}:pointerdown`) || 0,
      S.agentInputKindUntil.get(`${id}:keydown`) || 0,
    )
    if (maxUntil > 0) S.agentInputUntil.set(id, maxUntil)
  } else {
    S.agentInputUntil.delete(id)
    S.agentInputKindUntil.delete(`${id}:pointerdown`)
    S.agentInputKindUntil.delete(`${id}:keydown`)
    S.agentInputEvents.delete(id)
  }
}
function cancelAgentInput(tabId, tokens) {
  if (!tokens || !tokens.length) return
  const id = Number(tabId)
  const drop = new Set(tokens)
  const list = (S.agentInputEvents.get(id) || []).filter(e => !drop.has(e) && e.expiresAt > Date.now())
  if (list.length) {
    S.agentInputEvents.set(id, list)
    for (const k of ['pointerdown', 'keydown']) {
      const untils = list.filter(e => e.kind === k).map(e => e.expiresAt)
      if (untils.length) S.agentInputKindUntil.set(`${id}:${k}`, Math.max(...untils))
      else S.agentInputKindUntil.delete(`${id}:${k}`)
    }
    S.agentInputUntil.set(id, Math.max(...list.map(e => e.expiresAt)))
  } else {
    S.agentInputEvents.delete(id)
    S.agentInputKindUntil.delete(`${id}:pointerdown`)
    S.agentInputKindUntil.delete(`${id}:keydown`)
    S.agentInputUntil.delete(id)
  }
}
function isAgentInputActive(tabId, msgOrKind, sender) {
  const id = Number(tabId)
  const now = Date.now()
  if (now >= (S.agentInputUntil.get(id) || 0)) return false
  const msg = typeof msgOrKind === 'string' ? { type: msgOrKind } : (msgOrKind || {})
  const kind = msg.type
  if (now >= (S.agentInputKindUntil.get(`${id}:${kind}`) || 0)) return false
  const list = S.agentInputEvents.get(id)
  if (!list || !list.length) return false
  const hasTopCoords = msg.coordsTop === true || (msg.coordsTop !== false && msg.top !== false && (sender?.frameId == null || sender.frameId === 0))
  const alive = list.filter(e => e.expiresAt > now)
  const idx = alive.findIndex(e => {
    if (e.kind !== kind) return false
    if (kind === 'keydown') {
      if (e.key != null || e.code != null) {
        const keyHit = e.key != null && msg.key != null && msg.key.toLowerCase() === e.key.toLowerCase()
        const codeHit = e.code != null && msg.code != null && msg.code === e.code
        if (!keyHit && !codeHit) return false
      }
    } else if (kind === 'pointerdown') {
      if (e.button != null && msg.button !== e.button) return false
      // 顶层文档及已换算为顶层坐标的同源 iframe 均严格比对坐标；仅跨站子框局部坐标豁免
      if (hasTopCoords && e.x != null && e.y != null) {
        if (msg.x == null || msg.y == null || Math.hypot(msg.x - e.x, msg.y - e.y) > 16) return false
      }
    }
    return true
  })
  if (idx < 0) {
    if (alive.length) S.agentInputEvents.set(id, alive)
    else S.agentInputEvents.delete(id)
    return false
  }
  // 一次注入事件只消费一个配额，避免窗口内把紧接着的真人按键/点击也吞掉
  alive.splice(idx, 1)
  if (alive.length) S.agentInputEvents.set(id, alive)
  else S.agentInputEvents.delete(id)
  return true
}
async function agentInput(tabId, action, kinds = ['pointerdown', 'keydown']) {
  if (!kinds || !kinds.length) return action()
  const tokens = beginAgentInput(tabId, 1500, kinds)
  try { return await action() }
  finally { endAgentInput(tabId, 150, tokens) }
}

/** 动作发出前重查暂停、放开代次、人工接管与截止时间，防止光标滑行途中过期或与人撞车 */
function makeClickGuard(tabId, deadline, extraCheck) {
  const id = Number(tabId)
  const epoch = S.controlEpoch.get(id) || 0
  return () => {
    if (S.paused) throw new Error(PAUSED_MSG)
    const user = S.userTakeover.get(id)
    if (user && Date.now() - user.at <= 12000) throw new Error(`USER_ACTIVE ${user.type}`)
    if ((S.controlEpoch.get(id) || 0) !== epoch) throw new Error(RELEASED_MSG)
    if (deadline !== undefined) timeLeft(deadline)
    if (typeof extraCheck === 'function') extraCheck()
  }
}

const DOC_HASH_JS = `function(u){const s=String(u||'');let h1=0x811c9dc5,h2=0x9e3779b9;for(let i=0;i<s.length;i++){const c=s.charCodeAt(i);h1=Math.imul(h1^c,0x01000193);h2=Math.imul(h2^c,0x85ebca6b)}return (h1>>>0).toString(16).padStart(8,'0')+(h2>>>0).toString(16).padStart(8,'0')}`
const validDocToken = (tok) => (typeof tok === 'number' && Number.isFinite(tok)) || (typeof tok === 'string' && tok.length > 0)

async function readDocBinding(id, timeoutMs = 400) {
  let timer
  try {
    const res = await Promise.race([
      chrome.debugger.sendCommand({ tabId: id }, 'Runtime.evaluate', {
        expression: `(() => {
          const tok = globalThis.performance?.timeOrigin ?? (typeof window !== 'undefined' ? (window.__dshDocToken ||= Math.random().toString(36).slice(2)) : null);
          const href = typeof location !== 'undefined' && location?.href ? location.href : '';
          return ((typeof tok === 'number' && Number.isFinite(tok)) || (typeof tok === 'string' && tok.length > 0))
            ? { expectedDocToken: tok, ...(href ? { expectedUrlHash: (${DOC_HASH_JS})(href) } : {}) }
            : null;
        })()`,
        returnByValue: true,
      }),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs) }),
    ])
    if (!res || res.exceptionDetails || !('result' in res)) return { failed: true }
    const val = res.result?.value
    if (!val || typeof val !== 'object' || !validDocToken(val.expectedDocToken)) return { failed: true }
    return { binding: val }
  } catch {
    return { failed: true }
  } finally {
    clearTimeout(timer)
  }
}

async function docBindingOk(id, docBinding, timeoutMs = 300) {
  let timer
  try {
    const res = await Promise.race([
      chrome.debugger.sendCommand({ tabId: id }, 'Runtime.evaluate', {
        expression: `(() => {
          const tok = globalThis.performance?.timeOrigin ?? (typeof window !== 'undefined' ? window.__dshDocToken : null);
          const href = typeof location !== 'undefined' && location?.href ? location.href : '';
          const hash = (${DOC_HASH_JS})(href);
          return ((typeof tok === 'number' && Number.isFinite(tok)) || (typeof tok === 'string' && tok.length > 0)) &&
            (${docBinding.expectedDocToken != null ? `tok === ${JSON.stringify(docBinding.expectedDocToken)}` : 'true'}) &&
            (${docBinding.expectedUrl ? `href === ${JSON.stringify(docBinding.expectedUrl)}` : 'true'}) &&
            (${docBinding.expectedUrlHash ? `hash === ${JSON.stringify(docBinding.expectedUrlHash)}` : 'true'});
        })()`,
        returnByValue: true,
      }),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs) }),
    ])
    return !res?.exceptionDetails && res?.result?.value === true
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

async function clickPoint(tabId, x, y, opts = {}) {
  const id = Number(tabId)
  const n = Number(opts.clickCount || 1)
  const button = opts.button || 'left'
  const budget = () => opts.deadline && timeLeft(opts.deadline)
  const base = { x: Math.round(x), y: Math.round(y), button, clickCount: n }

  if (typeof opts.check === 'function') opts.check()

  // 先让光标飞过去，人眼看得见，再发真实点击
  if (opts.cursor && S.showCursor) {
    const d = await moveForAction(tabId, base.x, base.y, { label: opts.cursor.label, deadline: opts.deadline, check: opts.check })
    if (d !== null) {
      if (typeof opts.check === 'function') opts.check()
      await cursorFx(tabId, `(window.__dshCursor.beginAgent && window.__dshCursor.beginAgent(1500), window.__dshCursor.click(${base.x}, ${base.y}, ${n}), 1)`, opts.deadline)
      if (S.cursorReady.has(id)) S.pageAgentUntil.set(id, Date.now() + 1500)
    }
  }

  if (typeof opts.check === 'function') opts.check()
  const pressCheck = typeof opts.pressCheck === 'function' ? opts.pressCheck : opts.check
  if (typeof opts.verifyFrames === 'function') await opts.verifyFrames()
  if (typeof pressCheck === 'function') pressCheck()
  await send(tabId, 'Input.dispatchMouseEvent', { ...base, type: 'mouseMoved', buttons: 0 }, budget(), pressCheck, opts.docBinding ? { docBinding: opts.docBinding } : undefined)
  await new Promise(r => setTimeout(r, 12))
  return withChooser(tabId, opts.chooser, async () => {
    if (typeof opts.check === 'function') opts.check()
    if (typeof opts.beforePress === 'function') await opts.beforePress()
    if (typeof opts.verifyFrames === 'function') await opts.verifyFrames()
    if (typeof pressCheck === 'function') pressCheck()
    let relBinding = opts.releaseBinding || opts.docBinding
    let probedNavGen
    if (!relBinding || !validDocToken(relBinding.expectedDocToken)) {
      probedNavGen = S.mainNavGeneration.get(id) || 0
      const probed = await readDocBinding(id, Math.min(400, budget() ?? 400))
      if (probed.failed) throw new Error('无法核实当前文档状态，已中止输入')
      relBinding = { ...probed.binding, ...relBinding, expectedDocToken: probed.binding.expectedDocToken }
      if (typeof pressCheck === 'function') pressCheck()
    }
    const relNavGen = opts.releaseNavGen ?? opts.expectedNavGen ?? probedNavGen
    const bindErr = opts.docBinding ? 'BATCH_NAVIGATED 页面在步骤之间已变化或刷新，已停止后续步骤' : '无法核实当前文档状态，已中止输入'
    const pressGuard = () => {
      if (typeof pressCheck === 'function') pressCheck()
      if (relNavGen !== undefined && (S.mainNavGeneration.get(id) || 0) !== relNavGen) throw new Error(bindErr)
    }
    pressGuard()
    const startReleaseAll = S.releaseAllEpoch
    const prePressFrames = typeof opts.pressVerifyFramesOnly === 'function' ? opts.pressVerifyFramesOnly : opts.verifyFramesOnly
    const pressMeta = {
      docBinding: opts.docBinding ? { ...relBinding, ...opts.docBinding, expectedDocToken: opts.docBinding.expectedDocToken ?? relBinding.expectedDocToken } : relBinding,
      ...(opts.docBinding ? {} : { docBindingError: bindErr }),
      ...(typeof prePressFrames === 'function' ? { verifyFramesOnly: prePressFrames } : {}),
      verifyPressTarget: opts.verifyPressTarget,
      pressTargetJs: opts.pressTargetJs,
    }
    await send(tabId, 'Input.dispatchMouseEvent', { ...base, type: 'mousePressed', buttons: ({ left: 1, right: 2, middle: 4, back: 8, forward: 16 })[button] || 1 }, budget(), pressGuard, pressMeta)
    const pressSeq = pressMeta.attachSeq
    await new Promise(r => setTimeout(r, 24))
    const sessionOk = () => S.attached.has(id) && pressSeq && S.attachSeq.get(id) === pressSeq &&
      !S.releasing.has(id) && !S.paused && S.releaseAllEpoch === startReleaseAll
    if (!sessionOk()) {
      if (typeof opts.check === 'function') opts.check()
      throw new Error(RELEASED_MSG)
    }
    if (typeof opts.verifyFramesOnly === 'function') await opts.verifyFramesOnly()
    // 仅在按下所属的同一个调试会话仍附着且未被放开/暂停时补发 mouseReleased；已放开或换了新会话绝不重连也不跨会话释放
    if (!sessionOk()) {
      if (typeof opts.check === 'function') opts.check()
      throw new Error(RELEASED_MSG)
    }
    if (relNavGen !== undefined && (S.mainNavGeneration.get(id) || 0) !== relNavGen) {
      return { x: base.x, y: base.y, button }
    }
    if (relBinding) {
      if (!(await docBindingOk(id, relBinding, 300))) return { x: base.x, y: base.y, button }
      if (!sessionOk()) {
        if (typeof opts.check === 'function') opts.check()
        throw new Error(RELEASED_MSG)
      }
      if (relNavGen !== undefined && (S.mainNavGeneration.get(id) || 0) !== relNavGen) {
        return { x: base.x, y: base.y, button }
      }
    }
    const relTimeout = opts.deadline ? Math.max(1, opts.deadline - Date.now()) : 15000
    let relTimer
    try {
      await Promise.race([
        chrome.debugger.sendCommand({ tabId: id }, 'Input.dispatchMouseEvent', { ...base, type: 'mouseReleased', buttons: 0 }),
        new Promise((_, rej) => { relTimer = setTimeout(() => rej(new Error(`CDP Input.dispatchMouseEvent ${Math.round(relTimeout / 1000)} 秒没回应`)), relTimeout) }),
      ])
    } finally { clearTimeout(relTimer) }
    S.postReleaseAt.set(id, Date.now())
    return { x: base.x, y: base.y, button }
  })
}

const MODS = { alt: 1, ctrl: 2, meta: 4, shift: 8 }
const NAMED_KEYS = {
  enter: ['Enter', 'Enter', 13, '\r'], tab: ['Tab', 'Tab', 9], escape: ['Escape', 'Escape', 27],
  esc: ['Escape', 'Escape', 27], backspace: ['Backspace', 'Backspace', 8],
  delete: ['Delete', 'Delete', 46], arrowup: ['ArrowUp', 'ArrowUp', 38], arrowdown: ['ArrowDown', 'ArrowDown', 40],
  arrowleft: ['ArrowLeft', 'ArrowLeft', 37], arrowright: ['ArrowRight', 'ArrowRight', 39],
  home: ['Home', 'Home', 36], end: ['End', 'End', 35], pageup: ['PageUp', 'PageUp', 33],
  pagedown: ['PageDown', 'PageDown', 34], space: [' ', 'Space', 32, ' '],
}

async function pressKey(tabId, spec, opts = {}) {
  const parts = String(spec).split('+').map(s => s.trim()).filter(Boolean)
  const keyName = parts.pop()
  let modifiers = 0
  for (const p of parts) {
    const m = MODS[p.toLowerCase()]
    if (!m) throw new Error(`不认识修饰键: ${p}（可用 alt/ctrl/meta/shift）`)
    modifiers |= m
  }
  const lower = keyName.toLowerCase()
  let key, code, keyCode, text
  if (NAMED_KEYS[lower]) {
    ;[key, code, keyCode, text] = NAMED_KEYS[lower]
  } else if (keyName.length === 1) {
    key = keyName
    keyCode = keyName.toUpperCase().charCodeAt(0)
    code = /[a-z]/i.test(keyName) ? 'Key' + keyName.toUpperCase()
         : /[0-9]/.test(keyName) ? 'Digit' + keyName
         : ''
    text = keyName
  } else {
    throw new Error(`不认识按键: ${keyName}`)
  }
  const suppressText = modifiers !== 0 || !text
  const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers }
  const id = Number(tabId)
  const budget = () => (opts.deadline !== undefined ? timeLeft(opts.deadline) : undefined)
  if (typeof opts.check === 'function') opts.check()
  let relBinding = opts.releaseBinding || opts.docBinding
  let probedNavGen
  if (!relBinding || !validDocToken(relBinding.expectedDocToken)) {
    if (!S.attached.has(id)) {
      await (budget() !== undefined ? within(ensure(id), budget(), '等待调试器超时') : ensure(id))
      if (typeof opts.check === 'function') opts.check()
    }
    probedNavGen = S.mainNavGeneration.get(id) || 0
    const probed = await readDocBinding(id, Math.min(400, budget() ?? 400))
    if (probed.failed) throw new Error('无法核实当前文档状态，已中止输入')
    relBinding = { ...probed.binding, ...relBinding, expectedDocToken: probed.binding.expectedDocToken }
    if (typeof opts.check === 'function') opts.check()
  }
  const relNavGen = opts.releaseNavGen ?? opts.expectedNavGen ?? probedNavGen
  const bindErr = opts.docBinding ? 'BATCH_NAVIGATED 页面在步骤之间已变化或刷新，已停止后续步骤' : '无法核实当前文档状态，已中止输入'
  const keyGuard = () => {
    if (typeof opts.check === 'function') opts.check()
    if (relNavGen !== undefined && (S.mainNavGeneration.get(id) || 0) !== relNavGen) throw new Error(bindErr)
  }
  keyGuard()
  const startReleaseAll = S.releaseAllEpoch
  const pressMeta = {
    docBinding: opts.docBinding ? { ...relBinding, ...opts.docBinding, expectedDocToken: opts.docBinding.expectedDocToken ?? relBinding.expectedDocToken } : relBinding,
    ...(opts.docBinding ? {} : { docBindingError: bindErr }),
    ...(typeof opts.verifyFramesOnly === 'function' ? { verifyFramesOnly: opts.verifyFramesOnly } : {}),
    verifyPressTarget: opts.verifyPressTarget,
  }
  await send(tabId, 'Input.dispatchKeyEvent', {
    ...base, type: suppressText ? 'rawKeyDown' : 'keyDown',
    ...(suppressText ? {} : { text, unmodifiedText: text }),
  }, budget(), keyGuard, pressMeta)
  const pressSeq = pressMeta.attachSeq
  await new Promise(r => setTimeout(r, 12))
  const sessionOk = () => S.attached.has(id) && pressSeq && S.attachSeq.get(id) === pressSeq &&
    !S.releasing.has(id) && !S.paused && S.releaseAllEpoch === startReleaseAll
  if (!sessionOk()) {
    if (typeof opts.check === 'function') opts.check()
    throw new Error(RELEASED_MSG)
  }
  if (typeof opts.verifyFramesOnly === 'function') await opts.verifyFramesOnly()
  if (!sessionOk()) {
    if (typeof opts.check === 'function') opts.check()
    throw new Error(RELEASED_MSG)
  }
  if (relNavGen !== undefined && (S.mainNavGeneration.get(id) || 0) !== relNavGen) {
    return { key: spec, modifiers, navigated: true }
  }
  if (relBinding) {
    if (!(await docBindingOk(id, relBinding, 300))) return { key: spec, modifiers, navigated: true }
    if (!sessionOk()) {
      if (typeof opts.check === 'function') opts.check()
      throw new Error(RELEASED_MSG)
    }
    if (relNavGen !== undefined && (S.mainNavGeneration.get(id) || 0) !== relNavGen) {
      return { key: spec, modifiers, navigated: true }
    }
  }
  await chrome.debugger.sendCommand({ tabId: id }, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' })
  S.postReleaseAt.set(id, Date.now())
  return { key: spec, modifiers }
}

async function unmountHandoff(tabId, id) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', injectImmediately: true, args: [id], func: id => {
      if (globalThis.__dshHandoff?.id === id) {
        globalThis.__dshHandoff.host.remove()
        delete globalThis.__dshHandoff
      }
    } })
  } catch {}
}

export {
  moveForAction,
  RELEASED_MSG, bumpControlEpoch, injectCursor, cursorDo, cursorMove, cursorFx, settle, hidePageCursor, markCursor,
  installInputListener, mountHandoff, refreshControls, agentInputSpec, agentInputKinds, beginAgentInput, endAgentInput,
  cancelAgentInput, isAgentInputActive, agentInput, makeClickGuard, clickPoint, MODS, NAMED_KEYS, pressKey, unmountHandoff,
}

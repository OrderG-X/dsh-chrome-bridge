import { evaluate, send } from './cdp.js'
import { withChooser } from './chooser.js'
import { S } from './state.js'
import { CURSOR_ICON, CURSOR_TAB_TITLE, IDLE_ICON, labels, setTabFavicon } from './tabui.js'
import { log, sleep, timeLeft, within } from './util.js'

async function injectCursor(tabId) {
  if (S.paused || !S.showCursor) return false
  const id = Number(tabId)
  if (!S.cursorReady.has(id)) {
    await chrome.scripting.executeScript({ target: { tabId: id }, world: 'MAIN', files: ['in-page-cursor.js'] })
    const p = S.cursorPos.get(id)
    if (p) await evaluate(tabId, `window.__dshCursor.pos() || window.__dshCursor.place(${p.x}, ${p.y})`).catch(() => {})
    S.cursorReady.add(id)
    // 语义：标签页上出现小鼠标 = 这个页面里真的有一只鼠标（页内光标已就位）
    await markCursor(tabId, true)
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
  if (!S.cursorReady.has(id) && !(await injectCursor(tabId))) return undefined
  let r = await evaluate(tabId, probe, false, deadline && timeLeft(deadline))
  if (r === NONE) {
    S.cursorReady.delete(id)
    if (!(await injectCursor(tabId))) return undefined
    r = await evaluate(tabId, probe, false, deadline && timeLeft(deadline))
  }
  return r === NONE ? undefined : r
}

/** 光标滑到 (x, y)，可顺带亮出名牌文字。返回滑行时长 ms；光标装不上返回 null（不影响真实操作）。 */
async function cursorMove(tabId, x, y, opts = {}) {
  const px = Math.round(Number(x))
  const py = Math.round(Number(y))
  const mo = { straight: !!opts.straight }
  if (opts.duration != null) mo.duration = Math.max(0, Math.round(Number(opts.duration)))
  const say = opts.label ? `c.label(${JSON.stringify(String(opts.label).slice(0, 80))});` : ''
  try {
    const d = await cursorDo(tabId, `(() => { const c = window.__dshCursor; ${say} return c.move(${px}, ${py}, ${JSON.stringify(mo)}) })()`, opts.deadline)
    if (d === undefined) return null
    S.cursorPos.set(Number(tabId), { x: px, y: py })
    return Number(d) || 0
  } catch { return null }
}

/** 光标的其它表情（click / down / up / label / scroll）：只在光标已经在页面里时做，出错不管 */
async function cursorFx(tabId, expr, deadline) {
  if (!S.cursorReady.has(Number(tabId))) return undefined
  try { return await cursorDo(tabId, expr, deadline) } catch { return undefined }
}

/** 等光标飞到位：人眼先看到"要点这儿"，再发真实事件 */
const settle = (d) => sleep(Math.min(700, Math.max(120, d || 0)) + 40)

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
async function markCursor(tabId, on) {
  const id = Number(tabId)
  try {
    await chrome.action.setIcon({ tabId: id, path: on ? CURSOR_ICON : IDLE_ICON })
    await chrome.action.setTitle({ tabId: id, title: on ? CURSOR_TAB_TITLE[S.UI_LANG] : '' })
  } catch {}
  await setTabFavicon(id, on)
}

async function installInputListener(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: 'ISOLATED', injectImmediately: true, func: () => {
      if (globalThis.__dshInputInstalled) return
      globalThis.__dshInputInstalled = true
      let last = -Infinity
      const onInput = ev => {
        if (ev.isTrusted !== true || performance.now() - last < 200) return
        last = performance.now()
        chrome.runtime.sendMessage({ bridgeEvent: 'userInput', type: ev.type }).catch(() => {})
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

function beginAgentInput(tabId, ms = 1500) { S.agentInputUntil.set(Number(tabId), Date.now() + ms) }
function endAgentInput(tabId, graceMs = 150) {
  if (S.attached.has(Number(tabId))) S.agentInputUntil.set(Number(tabId), Date.now() + graceMs)
  else S.agentInputUntil.delete(Number(tabId))
}
async function agentInput(tabId, action) {
  beginAgentInput(tabId)
  try { return await action() }
  finally { endAgentInput(tabId) }
}

async function clickPoint(tabId, x, y, opts = {}) {
  const n = Number(opts.clickCount || 1)
  const button = opts.button || 'left'
  const budget = () => opts.deadline && timeLeft(opts.deadline)
  const base = { x: Math.round(x), y: Math.round(y), button, clickCount: n }

  // 先让光标飞过去，人眼看得见，再发真实点击
  if (opts.cursor && S.showCursor) {
    const d = await cursorMove(tabId, base.x, base.y, { label: opts.cursor.label, deadline: opts.deadline })
    if (d !== null) {
      await (opts.deadline ? within(settle(d), budget(), '等待光标超时') : settle(d))
      await cursorFx(tabId, `(window.__dshCursor.click(${base.x}, ${base.y}, ${n}), 1)`, opts.deadline)
    }
  }

  return agentInput(tabId, async () => {
    if (typeof opts.check === 'function') opts.check()
    await send(tabId, 'Input.dispatchMouseEvent', { ...base, type: 'mouseMoved', buttons: 0 }, budget())
    await new Promise(r => setTimeout(r, 12))
    return withChooser(tabId, opts.chooser, async () => {
      if (typeof opts.check === 'function') opts.check()
      await send(tabId, 'Input.dispatchMouseEvent', { ...base, type: 'mousePressed', buttons: ({ left: 1, right: 2, middle: 4, back: 8, forward: 16 })[button] || 1 }, budget())
      await new Promise(r => setTimeout(r, 24))
      await send(tabId, 'Input.dispatchMouseEvent', { ...base, type: 'mouseReleased', buttons: 0 }, opts.deadline ? Math.max(1, opts.deadline - Date.now()) : undefined)
      return { x: base.x, y: base.y, button }
    })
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

async function pressKey(tabId, spec) {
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
  return agentInput(tabId, async () => {
    await send(tabId, 'Input.dispatchKeyEvent', {
      ...base, type: suppressText ? 'rawKeyDown' : 'keyDown',
      ...(suppressText ? {} : { text, unmodifiedText: text }),
    })
    await new Promise(r => setTimeout(r, 12))
    await send(tabId, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' })
    return { key: spec, modifiers }
  })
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
  injectCursor, cursorDo, cursorMove, cursorFx, settle, hidePageCursor, markCursor,
  installInputListener, mountHandoff, refreshControls, beginAgentInput, endAgentInput,
  agentInput, clickPoint, MODS, NAMED_KEYS, pressKey, unmountHandoff,
}

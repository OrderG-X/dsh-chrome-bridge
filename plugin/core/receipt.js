import { call } from './transport.js'
import { short } from './tooldef.js'
import { t } from './locale.js'

const ACTION_STATE_JS = `(() => {
  const live = [];
  for (const el of document.querySelectorAll('[role="alert"], [aria-live="assertive"], [aria-live="polite"]')) {
    const style = getComputedStyle(el);
    if (!el.getClientRects().length || style.visibility !== 'visible' || style.opacity === '0' ||
        el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) continue;
    const text = (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
    if (text && !live.includes(text)) live.push(text);
    if (live.length >= 30) break;
  }
  return { url: location.href, title: document.title, live };
})()`

export async function probeState(tabId) {
  try {
    return (await call('eval', { tabId, expression: ACTION_STATE_JS, userGesture: false }, 850, true)).value
  } catch {}
}

export async function actionReceipt(tabId, before, result) {
  try {
    const [after, info] = await Promise.all([
      probeState(tabId),
      call('info', { tabId }, 850, true).catch(() => null),
    ])
    const lines = []
    const page = after?.url !== undefined ? after : result?.url !== undefined ? result : info
    if (before && page?.url !== undefined && (page.url !== before.url || page.title !== before.title)) {
      lines.push(`→ ${[short(page.title, 100), short(page.url, 250)].filter(Boolean).join(' ')}`)
    }
    if (result?.openedTabs?.length) {
      const tabs = result.openedTabs.slice(0, 4).map((tb) => `[${tb.tabId ?? tb.id}] ${short(tb.url, 120)}`)
      if (result.openedTabs.length > tabs.length) tabs.push(`+${result.openedTabs.length - tabs.length}`)
      lines.push(t('res.action.tabs', { tabs: tabs.join(' · ') }))
    }
    const notes = []
    if (result?.occluded) {
      const { tag, text } = result.occluded
      notes.push(t('res.action.occluded', { target: [short(tag, 30), short(text, 80)].filter(Boolean).join(' ') || '—' }))
    }
    const dialog = result?.pendingDialog ?? info?.pendingDialog
    if (dialog) notes.push(t('res.action.dialog', { type: short(dialog.type), message: short(dialog.message, 120) }))
    if (Array.isArray(before?.live) && Array.isArray(after?.live)) {
      const update = after.live.find((text) => !before.live.includes(text))
      if (update) notes.push(t('res.action.live', { text: short(update, 120) }))
    }
    if (notes.length) lines.push(notes.join(' · '))
    return lines.length ? '\n' + lines.join('\n') : ''
  } catch {
    return ''
  }
}

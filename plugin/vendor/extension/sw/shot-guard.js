import { ensure } from './cdp.js'
import { areAllFramesAllowed, hasProtectedSites } from './confirm.js'
import { RELEASED_MSG } from './cursor.js'
import { PAUSED_MSG, S } from './state.js'
import { sleep, within } from './util.js'

/** 跟页内光标说一声就走：不自动接管标签页、不等卡住的页面。只用在「有就更好」的画面收拾上 */
async function tellCursor(id, call) {
  if (!S.attached.has(id) || !S.cursorReady.has(id)) return
  try {
    await within(chrome.debugger.sendCommand({ tabId: id }, 'Runtime.evaluate',
      { expression: `void window.__dshCursor?.${call}`, returnByValue: true }), 250, '等待光标超时')
  } catch {}
}

const shooting = new Map()   // tabId -> 正在拍的张数：最后一张拍完才把流光放回来
const pageState = (id) => `${S.mainNavGeneration.get(id) || 0}/${S.frameGeneration.get(id) || 0}/${S.protectedListEpoch}`

/**
 * 一次截图请求的守卫：收到请求那一刻就锁定「谁在控制、页面是哪一页」，准备、藏流光、拍、拍完都拿它核对。
 * alive 同步，放在每条 CDP 命令之前：用户一放开就停，绝不顺手重新接管。verify 再加上受保护网站。
 */
function shotGuard(tabId) {
  const id = Number(tabId)
  const epoch = S.controlEpoch.get(id) || 0
  const releaseAll = S.releaseAllEpoch
  let checked = pageState(id)
  const alive = () => {
    if (S.paused) throw new Error(PAUSED_MSG)
    if (S.releasing.has(id) || (S.controlEpoch.get(id) || 0) !== epoch || S.releaseAllEpoch !== releaseAll) throw new Error(RELEASED_MSG)
  }
  const verify = async () => {
    alive()
    for (let tries = 0; hasProtectedSites() && pageState(id) !== checked; tries++) {
      const now = pageState(id)
      const ok = await areAllFramesAllowed(id, false, true)
      alive()
      if (ok && pageState(id) === now) { checked = now; return }
      // 没查清（框架正在换）和真没放行都回 false：隔一下再查，三次都不行才算
      if (tries >= 2) throw new Error('USER_DENIED_SENSITIVE 截图期间页面变了，核对不到放行，这张图已丢弃')
      await sleep(60)
      alive()
    }
  }
  // 按元素、按编号截的图，位置是在原来那页上量的：换了页就对不上了。整屏截图不管这个，跳转途中照样能截
  let loader = S.mainDocuments.get(id)?.loaderId
  /** 量位置之前先接管好、记下是哪一页：等量完再记，中途跳走的新页会被当成原来那页 */
  const lockPage = async (timeoutMs = 15000) => {
    alive()
    await within(ensure(id), timeoutMs, '等待调试器超时')
    alive()
    loader ??= S.mainDocuments.get(id)?.loaderId
  }
  const samePage = () => {
    const now = S.mainDocuments.get(id)?.loaderId
    if (now !== loader) throw new Error('截图期间页面换了，元素位置已经对不上，请重新读页面后再截')
  }
  return { id, alive, verify, lockPage, samePage }
}

/** 给模型看的截图：拍之前藏起流光和描边，拍完放回。located：位置是事先量好的（元素、编号） */
async function guardedShot({ id, verify, samePage }, shoot, located = false) {
  shooting.set(id, (shooting.get(id) || 0) + 1)
  try {
    await tellCursor(id, 'veil?.(true, 10000)')
    await verify()
    if (located) samePage()
    const result = await shoot()
    await verify()
    if (located) samePage()
    return result
  } finally {
    const left = shooting.get(id) - 1
    if (left > 0) shooting.set(id, left)
    else { shooting.delete(id); void tellCursor(id, 'veil?.(false)') }
  }
}

export { guardedShot, shotGuard, tellCursor }

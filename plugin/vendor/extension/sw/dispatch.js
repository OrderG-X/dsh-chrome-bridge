import { hasProtectedSites, isUrlAllowed } from './confirm.js'
import { RELEASED_MSG } from './cursor.js'
import { post } from './native.js'
import { getOps } from './ops.js'
import {
  HANDOFF_LOCKED, OPEN_TRACKED, OWN_PAGE_OK, PAUSED_MSG, PAUSE_ALLOWED, QUEUED, S, TAKEOVER_OPS,
} from './state.js'
import { shotGuard } from './shot-guard.js'
import { setSessionTitle } from './tabui.js'
import { clientKey, friendly, isExtUrl, sleep, subscribe, timeLeft, track } from './util.js'

function addPreHook(fn) { return subscribe(S.preHooks, fn) }

function enqueue(id, run) {
  const previous = S.tabQueues.get(id) || Promise.resolve()
  const next = previous.then(run, run)
  S.tabQueues.set(id, next)
  return next.finally(() => { if (S.tabQueues.get(id) === next) S.tabQueues.delete(id) })
}

async function trackOpened(id, run, hasChooser = false) {
  const created = []
  const listener = t => { if (t.openerTabId === id) created.push(t) }
  S.tabCreated.add(listener)
  S.postReleaseAt.delete(id)
  try {
    const result = await run()
    const releasedAt = S.postReleaseAt.get(id)
    const waitWindow = hasChooser ? 180 : 80
    const remaining = releasedAt ? Math.max(0, waitWindow - (Date.now() - releasedAt)) : 80
    if (remaining > 0) await sleep(remaining)
    if (created.length) result.openedTabs = await Promise.all(created.map(async t => {
      const tab = await chrome.tabs.get(t.id).catch(() => t)
      const url = tab.url || tab.pendingUrl || ''
      if (url && hasProtectedSites() && !isUrlAllowed(t.id, url)) {
        let origin = ''
        try { origin = new URL(url).origin } catch {}
        return { id: t.id, url: origin, title: '' }
      }
      return { id: t.id, url, title: tab.title || '' }
    }))
    if (result.receipt && result.openedTabs) result.receipt.openedTabs = result.openedTabs
    return result
  } finally {
    S.tabCreated.delete(listener)
    S.postReleaseAt.delete(id)
  }
}

async function handle(msg) {
  if (!msg) return
  if (msg.hostPong) { S.hostInfo = { ...msg, at: Date.now() }; return }
  if (!msg.op) return
  const { id, op, client } = msg
  const args = { ...msg.args }
  if (['act', 'snapshotScan', 'frameObserve'].includes(op)) args.refOwner = clientKey(client)
  if (op === 'open') args.owner = clientKey(client)
  // 截图从收到请求这一刻就锁定控制权和页面：排队、等确认、量元素期间放开或跳走，都不能接着拍
  delete args.guard
  if (op === 'shot' || op === 'shotMarked' || (op === 'cdp' && args.method === 'Page.captureScreenshot')) args.guard = shotGuard(args.tabId)
  // 按收到的先后记标题：放到排队之后再记，旧请求会把新标题改回去
  if (client && client.title) void setSessionTitle(clientKey(client), client.title)
  const t0 = Date.now()
  // 两笔时间分开算：整次请求（DSH 那头等多久）从收到起算；操作自己的执行预算（nav 30 秒、waitFor 15 秒……）
  // 从前置闸门（受保护网站确认）放行之后才开始算 —— 用户想一想再点放行，不该把操作本身的时间吃光
  const hostBudget = Number.isFinite(msg.timeoutMs) ? Math.max(1000, msg.timeoutMs - 1500) : undefined
  const hostDeadline = hostBudget !== undefined ? t0 + hostBudget : undefined
  const requested = Number.isFinite(args.timeoutMs) ? args.timeoutMs : undefined
  delete args.timeoutMs
  /** 整次请求还剩多久（没带就 undefined） */
  const hostLeft = () => (hostDeadline !== undefined ? Math.max(0, hostDeadline - Date.now()) : undefined)
  /** 执行预算：操作自己要的（至少 1 秒、至多 10 分钟）和整次请求还剩的取小；整次请求已经过时限了就是 0 */
  const execBudget = (left) => {
    if (op === 'nav') return Math.min(requested ?? 30000, left ?? 30000)
    const own = requested !== undefined ? Math.max(1000, Math.min(600000, requested)) : undefined
    if (left === undefined) return own
    return Math.min(own ?? 600000, left)
  }
  // 前置闸门看到的是「整次请求」的时限：用户点放行时整次请求都已经超时了，就报 CONFIRM_LATE、不再补做
  const overall = hostBudget ?? execBudget(undefined)
  if (overall !== undefined) args.timeoutMs = overall
  // 在首次 await（包括 startupReady）之前先锁定当前接管代次，避免启动期收到请求在放开后继续执行
  const tabId = Number(args.tabId)
  const rawInput = op === 'cdp' && typeof args.method === 'string' && args.method.startsWith('Input.')
  const isDragReleaseCleanup = op === 'cdp' && args.method === 'Input.dispatchMouseEvent' &&
    args.params?.type === 'mouseReleased' && Number.isInteger(args.releaseOnlyForAttachSeq)
  const isFrameObserveDiscard = op === 'frameObserve' && args.discard === true
  const controlledEval = op === 'eval' && args.requireControl === true
  const guardedOp = !isDragReleaseCleanup && !isFrameObserveDiscard && (TAKEOVER_OPS.has(op) || rawInput || op === 'cursor' || op === 'waitCondition' || op === 'networkIdle' || op === 'nav' || op === 'historyNav' || op === 'dialog' || op === 'frameObserve' || controlledEval)
  const reqEpoch = Number.isInteger(tabId) ? (S.controlEpoch.get(tabId) || 0) : null
  const reqReleaseAll = S.releaseAllEpoch
  if (isDragReleaseCleanup && !Number.isInteger(args.controlEpoch) && reqEpoch !== null) {
    args.controlEpoch = reqEpoch
  }
  const expectedEpoch = Number.isInteger(args.controlEpoch) ? args.controlEpoch : reqEpoch
  try {
    const ops = getOps()
    if (!Object.hasOwn(ops, op)) throw new Error(`未知操作: ${op}`)
    const fn = ops[op]
    await S.startupReady
    if (isFrameObserveDiscard) {
      const result = await fn(args)
      post({ id, ok: true, result })
      return
    }
    const checkEpoch = () => {
      if (isDragReleaseCleanup) return
      if (guardedOp && S.releaseAllEpoch !== reqReleaseAll) throw new Error(RELEASED_MSG)
      if (Number.isInteger(args.releaseAllEpoch) && S.releaseAllEpoch !== args.releaseAllEpoch) throw new Error(RELEASED_MSG)
      if (!Number.isInteger(tabId)) return
      if (Number.isInteger(args.controlEpoch) && (S.controlEpoch.get(tabId) || 0) !== args.controlEpoch) {
        throw new Error(RELEASED_MSG)
      }
      if (guardedOp && expectedEpoch !== null && (S.controlEpoch.get(tabId) || 0) !== expectedEpoch) {
        throw new Error(RELEASED_MSG)
      }
    }
    const checkHandoff = () => {
      if (args.tabId != null && S.activeHandoff?.tabId === tabId &&
          (HANDOFF_LOCKED.has(op) || (op === 'network' && args.reload)))
        throw new Error('正在等待用户完成交接，请等用户点「我已完成」后再继续操作')
    }
    checkHandoff()
    checkEpoch()
    const run = async () => {
      // 排队等过的时间也算在整次里；排到时整次请求已经过了时限（DSH 那头早走了）：别再弹确认窗、也别再做
      if (hostDeadline !== undefined) args.timeoutMs = timeLeft(hostDeadline)
      checkEpoch()
      for (const hook of S.preHooks) await hook({ op, args, client })
      // 闸门放行了：执行预算从这里起算（同时不超过整次请求还剩的）
      const budget = execBudget(hostLeft())
      if (budget === undefined) delete args.timeoutMs
      else args.timeoutMs = budget
      const tExec = Date.now()
      if (!OWN_PAGE_OK.has(op) && await touchesOwnPage(op, args)) throw new Error('扩展页面（chrome-extension://）不能被自动化操作')
      if (S.paused && !PAUSE_ALLOWED.has(op)) throw new Error(PAUSED_MSG)
      checkHandoff()
      checkEpoch()
      if (args.force === true) S.userTakeover.delete(tabId)
      if (!isDragReleaseCleanup && (TAKEOVER_OPS.has(op) || rawInput || controlledEval)) {
        const user = S.userTakeover.get(tabId)
        if (user && Date.now() - user.at <= 12000) throw new Error(`USER_ACTIVE ${user.type}`)
      }
      if (args.timeoutMs !== undefined) args.timeoutMs = timeLeft(tExec + args.timeoutMs)
      if (Number.isInteger(tabId)) S.tabSessions.set(tabId, clientKey(client))
      if (op === 'act') return fn(args) // tracks only its triggering action, before expect and receipt
      return OPEN_TRACKED.has(op) ? trackOpened(tabId, () => fn(args), Boolean(args.chooser)) : fn(args)
    }
    const result = await (QUEUED.has(op) || rawInput || controlledEval ? enqueue(tabId, run) : run())
    args.guard?.alive()   // 拍完还要缩放、画编号：这会儿放开了也不把图交出去
    post({ id, ok: true, result })
    track(client, op, args, result, null, Date.now() - t0)
  } catch (e) {
    const err = friendly(e).message
    post({ id, ok: false, error: err })
    track(client, op, args, null, err, Date.now() - t0)
  }
}

/**
 * 扩展页面任何时候（不只是暂停时）都不让碰：弹窗页 popup.html 要是被当成标签页打开、再往里跑脚本，
 * 就能 chrome.runtime.sendMessage 自己把「暂停」解除。打开、跳转过去、CDP 参数里带它、对它所在的
 * 标签页做任何事（注入 / 截图 / 输入）都算。
 */
async function touchesOwnPage(op, args) {
  if ((op === 'open' || op === 'nav') && isExtUrl(args.url)) return true
  // CDP 只看网址类参数（Page.navigate、Target.createTarget 的 url 之类），不扫表达式等别的文本
  const p = op === 'cdp' && args.params
  if (p && typeof p === 'object' && Object.keys(p).some((k) => /url$/i.test(k) && isExtUrl(p[k]))) return true
  if (args.tabId == null) return false
  try {
    const t = await chrome.tabs.get(Number(args.tabId))
    return isExtUrl(t.url) || isExtUrl(t.pendingUrl)
  } catch {
    return false
  }
}

export {
  addPreHook, enqueue, trackOpened, handle, touchesOwnPage,
}

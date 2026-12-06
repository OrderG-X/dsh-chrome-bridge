import { clearActionSecrets, clearClosedSecretsUnverified, clearRecentSecrets } from './recent-secrets.js'
import { dropChooser, inspectChooser, releaseHold } from './chooser.js'
import { agentInputSpec, beginAgentInput, bumpControlEpoch, cancelAgentInput, endAgentInput, installInputListener, markCursor, refreshControls, RELEASED_MSG } from './cursor.js'
import { getOps } from './ops.js'
import { setPaused } from './popup-api.js'
import { CDP_VERSION, CHOOSER_TTL_MS, DETACH_IDLE_MS, NET_MAX, PAUSED_MSG, S } from './state.js'
import { markTab, unmarkTab } from './tabui.js'
import { log, notify, subscribe, timeLeft, within } from './util.js'

// Each subscription returns an unsubscribe function. Keep-alive predicates are synchronous.
function onCdpEvent(fn) { return subscribe(S.cdpEvents, fn) }
function onTabAttached(fn) { return subscribe(S.tabAttached, fn) }
function onTabDetached(fn) { return subscribe(S.tabDetached, fn) }
function shouldKeepAlive(fn) { return subscribe(S.keepAlive, fn) }

function rememberAttached(id) {
  if (S.attached.has(id)) return
  S.attached.add(id)
  S.attachSeq.set(id, (S.attachSeq.get(id) || 0) + 1)
  notify(S.tabAttached, id)
}

function clearDocumentRefs(id) {
  for (const [ref, entry] of S.axRefs) if (entry.tabId === id) S.axRefs.delete(ref)
  for (const [key, snap] of S.frameSnapshots) if (snap.tabId === id) S.frameSnapshots.delete(key)
  for (const snap of S.frameObservations.values()) if (snap.tabId === id) snap.dispose()
}

function forgetAttached(id, reason) {
  S.mainDocuments.delete(id)
  clearRecentSecrets(id)
  clearClosedSecretsUnverified(id)
  clearActionSecrets(id)
  clearDocumentRefs(id)
  if (S.attached.delete(id)) notify(S.tabDetached, id, reason)
}

async function detachIdle() {
  const now = Date.now()
  for (const tabId of [...S.attached]) {
    if (now - (S.lastUsed.get(tabId) || 0) < DETACH_IDLE_MS) continue
    if (S.activeHandoff?.tabId === tabId || now - S.choosers.get(tabId)?.at < CHOOSER_TTL_MS || S.tabQueues.has(tabId)) continue
    if ([...S.keepAlive].some(fn => fn(tabId))) continue
    if (S.inflight.has(tabId)) continue          // 有 CDP 调用在飞（长 evaluate、截图…）
    if (S.loadWaiters.has(tabId)) continue       // 正在等页面加载完成

    // reason 'idle'：空闲断开不算解绑（照样通知 onTabDetached 的订阅者，受保护网站的放行据此留着）
    await getOps().detach({ tabId }, { reason: 'idle' })
  }
}

async function ensure(tabId) {
  const id = Number(tabId)
  if (S.paused) throw new Error(PAUSED_MSG)
  S.lastUsed.set(id, Date.now())
  if (S.ensureInflight.has(id)) return S.ensureInflight.get(id)
  if (S.attached.has(id)) return id
  const check = () => {
    if (S.paused || S.ensureInflight.get(id) !== job) throw new Error(S.paused ? PAUSED_MSG : '调试器已断开')
  }
  const job = Promise.resolve().then(async () => {
    check()
    try { await chrome.debugger.attach({ tabId: id }, CDP_VERSION) }
    catch (e) { if (!String(e.message || e).includes('Already attached')) throw e }
    try {
      const enable = async (method, params = {}, optional = false) => {
        check()
        try { await chrome.debugger.sendCommand({ tabId: id }, method, params) }
        catch (error) { if (!optional) throw error }
        check()
      }
      await Promise.all([
        ...['Page', 'DOM', 'Runtime', 'Network', 'Log'].map(domain => enable(domain + '.enable')),
        enable('Emulation.setFocusEmulationEnabled', { enabled: true }),
        enable('Page.setLifecycleEventsEnabled', { enabled: true }, true),
        chrome.debugger.sendCommand({ tabId: id }, 'Page.getFrameTree', {}).then((res) => {
          const f = res?.frameTree?.frame
          if (f?.id) {
            S.mainDocuments.set(id, { id: f.id, loaderId: f.loaderId })
            if (typeof f.url === 'string' && f.url) S.tabUrl.set(id, f.url)
          }
        }).catch(() => {}),
      ])
      check()
      rememberAttached(id)
      await installInputListener(id)
      check()
      await markTab(id)
      check()
      return id
    } catch (e) {
      if (S.ensureInflight.get(id) === job || (!S.ensureInflight.has(id) && !S.attached.has(id))) {
        forgetAttached(id, 'attach_failed')
        await chrome.debugger.detach({ tabId: id }).catch(() => {})
        if (!S.attached.has(id)) await unmarkTab(id)
      }
      throw e
    }
  }).finally(() => { if (S.ensureInflight.get(id) === job) S.ensureInflight.delete(id) })
  S.ensureInflight.set(id, job)
  return job
}

/** 慢的 CDP 命令单独放宽：整页 / 大页面截图 15 秒常常不够 */
const CDP_TIMEOUT_MS = { 'Page.captureScreenshot': 60_000 }

async function send(tabId, method, params, timeoutMs = CDP_TIMEOUT_MS[method] || 15000, check, meta) {
  const id = Number(tabId)
  const epoch = S.controlEpoch.get(id) || 0
  // 每条命令前都重查暂停与放开守卫：用户中途暂停或放开，进行中的点击 / 输入不再往下发
  if (S.paused) throw new Error(PAUSED_MSG)
  if (typeof check === 'function') check()
  // 必修：以前只有 evaluate 之前才 ensure，key/hover/scroll/dialog 这些直接 send 的 op
  // 在空闲松手后永远失败。统一在这里 ensure：既能自动重连，也顺带刷新 lastUsed。
  const deadline = Date.now() + timeoutMs
  await within(ensure(id), timeoutMs, '等待调试器超时')
  timeoutMs = timeLeft(deadline)
  if (S.paused) throw new Error(PAUSED_MSG)
  if (typeof check === 'function') check()
  if (method.startsWith('Input.') && (S.controlEpoch.get(id) || 0) !== epoch) throw new Error(RELEASED_MSG)
  S.inflight.set(id, (S.inflight.get(id) || 0) + 1)
  let timer
  let armedTokens = null
  let dispatchedOk = false
  try {
    if (method.startsWith('Input.')) {
      const needCursorSync = S.cursorReady.has(id) && (S.pageAgentUntil.get(id) || 0) < Date.now() + 400
      const docBinding = meta?.docBinding
      if (docBinding) {
        const bindErr = meta?.docBindingError || 'BATCH_NAVIGATED 页面在步骤之间已变化或刷新，已停止后续步骤'
        const hashFn = `function(u){const s=String(u||'');let h1=0x811c9dc5,h2=0x9e3779b9;for(let i=0;i<s.length;i++){const c=s.charCodeAt(i);h1=Math.imul(h1^c,0x01000193);h2=Math.imul(h2^c,0x85ebca6b)}return (h1>>>0).toString(16).padStart(8,'0')+(h2>>>0).toString(16).padStart(8,'0')}`
        const pressTargetJs = meta?.pressTargetJs
        const checkDocOnce = async (syncCursor) => {
          const bindMs = Math.min(800, Math.max(50, timeLeft(deadline)))
          let res
          try {
            res = await within(
              chrome.debugger.sendCommand({ tabId: id }, 'Runtime.evaluate', {
                expression: `(() => {
                  const tok = globalThis.performance?.timeOrigin ?? (typeof window !== 'undefined' ? window.__dshDocToken : null);
                  const href = typeof location !== 'undefined' && location?.href ? location.href : '';
                  const hash = (${hashFn})(href);
                  const ok = ((typeof tok === 'number' && Number.isFinite(tok)) || (typeof tok === 'string' && tok.length > 0)) &&
                    (${docBinding.expectedDocToken != null ? `tok === ${JSON.stringify(docBinding.expectedDocToken)}` : 'true'}) &&
                    (${docBinding.expectedUrl ? `href === ${JSON.stringify(docBinding.expectedUrl)}` : 'true'}) &&
                    (${docBinding.expectedUrlHash ? `hash === ${JSON.stringify(docBinding.expectedUrlHash)}` : 'true'});
                  if (!ok) return { ok: false };
                  const synced = ${syncCursor ? 'Boolean(window.__dshCursor && window.__dshCursor.beginAgent && (window.__dshCursor.beginAgent(1500), true))' : 'false'};
                  ${pressTargetJs ? `try { ${pressTargetJs} } catch (err) { return { ok, synced, targetError: String(err.message) }; }` : ''}
                  return { ok: true, synced };
                })()`,
                returnByValue: true,
              }),
              bindMs,
              'BATCH_NAVIGATED 文档校验超时',
            )
          } catch {
            throw new Error(bindErr)
          }
          if (res?.exceptionDetails || res?.result?.value?.ok !== true) {
            throw new Error(bindErr)
          }
          if (res.result.value.synced) S.pageAgentUntil.set(id, Date.now() + 1500)
          if (res.result.value.targetError) throw new Error(res.result.value.targetError)
        }
        // Converge cross-frame guard and document-token check so no async gap remains before Input.*.
        for (let tries = 0; tries < 3; tries++) {
          if (typeof meta?.verifyFramesOnly === 'function') await meta.verifyFramesOnly()
          if (S.paused) throw new Error(PAUSED_MSG)
          if ((S.controlEpoch.get(id) || 0) !== epoch) throw new Error(RELEASED_MSG)
          const genBeforeDoc = S.frameGeneration.get(id)
          const listBeforeDoc = S.protectedListEpoch
          await checkDocOnce(needCursorSync && tries === 0)
          // Isolated frame refs need a separate document-targeted probe immediately before pressing.
          if (typeof meta?.verifyPressTarget === 'function') await meta.verifyPressTarget()
          if (S.paused) throw new Error(PAUSED_MSG)
          if ((S.controlEpoch.get(id) || 0) !== epoch) throw new Error(RELEASED_MSG)
          if (typeof meta?.verifyFramesOnly === 'function' &&
              (S.frameGeneration.get(id) !== genBeforeDoc || S.protectedListEpoch !== listBeforeDoc)) {
            if (tries < 2) continue
            throw new Error('USER_DENIED_SENSITIVE')
          }
          if (typeof check === 'function') check()
          break
        }
        timeoutMs = timeLeft(deadline)
      } else if (needCursorSync) {
        const syncMs = Math.min(500, Math.max(50, timeLeft(deadline)))
        let synced = false
        try {
          const res = await within(
            chrome.debugger.sendCommand({ tabId: id }, 'Runtime.evaluate', {
              expression: '(window.__dshCursor && window.__dshCursor.beginAgent ? (window.__dshCursor.beginAgent(1500), true) : false)',
              returnByValue: true,
            }),
            syncMs,
            '同步光标窗口超时',
          )
          synced = res?.result?.value === true && !res?.exceptionDetails
        } catch {}
        if (synced) S.pageAgentUntil.set(id, Date.now() + 1500)
        if (S.paused) throw new Error(PAUSED_MSG)
        if (typeof check === 'function') check()
        if ((S.controlEpoch.get(id) || 0) !== epoch) throw new Error(RELEASED_MSG)
        timeoutMs = timeLeft(deadline)
      }
      // 仅在真正派发对应事件前才发放单次事件配额，避免同步光标或窗口期吞掉真人输入
      const specs = agentInputSpec(method, params)
      if (specs.length) armedTokens = beginAgentInput(id, 1500, specs)
    }
    if (meta && typeof meta === 'object') meta.attachSeq = S.attachSeq.get(id) || 0
    const p = chrome.debugger.sendCommand({ tabId: id }, method, params || {})
    // 兜底：任何 CDP 命令都不该把 op 挂死（历史上 mouseWheel 就不回包）
    const res = await Promise.race([
      p,
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`CDP ${method} ${Math.round(timeoutMs / 1000)} 秒没回应`)), timeoutMs) }),
    ])
    dispatchedOk = true
    return res
  } finally {
    clearTimeout(timer)
    if (armedTokens && armedTokens.length) {
      if (dispatchedOk) endAgentInput(id, 150, armedTokens)
      else cancelAgentInput(id, armedTokens)
    }
    const n = (S.inflight.get(id) || 1) - 1
    if (n <= 0) S.inflight.delete(id); else S.inflight.set(id, n)
  }
}

/**
 * 发出去、不要求回包的 CDP 命令。
 * 实测：Input.dispatchMouseEvent 的 mouseWheel 在 Chrome 155 上**事件生效但不回包**，
 * 用 send() 等回复会把 scroll 挂死（客户端 45 秒超时）。这里等一小会儿就走。
 */
async function sendNoReply(tabId, method, params, graceMs = 1500, check) {
  const id = Number(tabId)
  const epoch = S.controlEpoch.get(id) || 0
  if (S.paused) throw new Error(PAUSED_MSG)
  if (typeof check === 'function') check()
  await ensure(id)
  if (S.paused) throw new Error(PAUSED_MSG)
  if (typeof check === 'function') check()
  if ((S.controlEpoch.get(id) || 0) !== epoch) throw new Error(RELEASED_MSG)
  S.inflight.set(id, (S.inflight.get(id) || 0) + 1)
  let timer
  try {
    await Promise.race([
      chrome.debugger.sendCommand({ tabId: id }, method, params || {}).catch(() => {}),
      new Promise((res) => { timer = setTimeout(res, graceMs) }),
    ])
  } finally {
    clearTimeout(timer)
    const n = (S.inflight.get(id) || 1) - 1
    if (n <= 0) S.inflight.delete(id); else S.inflight.set(id, n)
  }
}

/** 等页面加载的标签页关掉了 / 调试器断开了：立刻让 nav 失败，别白等到超时、还报「已到」 */
function failLoadWaiter(tabId, why) {
  for (const entry of S.loadWaiters.get(tabId) || []) entry.finish(new Error(why))
}

function handleDetach(src, reason) {
  if (src && src.tabId != null) {
    if (reason !== 'idle') bumpControlEpoch(src.tabId)
    failLoadWaiter(src.tabId, reason === 'target_closed' ? '标签页在加载中被关掉了' : '等页面加载时调试器被断开了（多半是点掉了 Chrome 的调试提示条）')
    S.ensureInflight.delete(src.tabId)
    if (S.activeDownload?.tabId === src.tabId) S.activeDownload.interrupt()
    clearPending(src.tabId)
    S.dialogs.delete(src.tabId)
    if (reason === 'canceled_by_user') S.prefsReady.then(() => setPaused(true, 'canceled_by_user')).catch(e => log(String(e)))
    forgetAttached(src.tabId, reason)
    S.lastUsed.delete(src.tabId)
    S.chooserArmed.delete(src.tabId)   // 拦截跟着调试会话没了；拦下的那个框（choosers）不用删，节点 id 换会话照样认
    unmarkTab(src.tabId).catch((e) => log('unmark 失败:', String(e && e.message || e)))   // 用户点掉调试提示也算松手
  }
}

function handleCdpEvent(src, method, params) {
  if (['Page.frameNavigated', 'Page.frameAttached', 'Page.frameDetached', 'Page.navigatedWithinDocument'].includes(method))
    S.frameGeneration.set(src.tabId, (S.frameGeneration.get(src.tabId) || 0) + 1)
  if (!src.sessionId) {
    const phase = method === 'Page.lifecycleEvent' ? params.name : method === 'Page.domContentEventFired' ? 'DOMContentLoaded' : method === 'Page.loadEventFired' ? 'load' : null
    if (phase) for (const entry of S.loadWaiters.get(src.tabId) || []) {
      const frame = S.mainDocuments.get(src.tabId)
      entry.observe(phase, params.frameId || frame?.id, params.loaderId || frame?.loaderId)
    }
  }
  if (method === 'Page.loadEventFired' && !src.sessionId) {
    refreshControls(src.tabId)
    S.cursorReady.delete(src.tabId)
    S.pageAgentUntil.delete(src.tabId)
    markCursor(src.tabId, false).catch(() => {})   // 导航后页内光标没了，标签上的小鼠标跟着灭
  }
  if (method === 'Page.javascriptDialogOpening') {
    S.dialogs.set(src.tabId, { type: params.type, message: params.message, at: Date.now() })
  }
  if (method === 'Page.javascriptDialogClosed') {
    S.dialogs.delete(src.tabId)
  }
  if (method === 'Page.fileChooserOpened') {
    // 没有 backendNodeId：不是 <input type=file>（showOpenFilePicker 这类），拦下来等于给网页取消了，也塞不进去。
    // 记下来回话里说清楚，这个标签页之后一阵不再拦，模型再点一次就会照常弹出系统窗口
    if (!params.backendNodeId) S.chooserSkip.set(src.tabId, Date.now())
    const c = {
      id: crypto.randomUUID(), key: `__dshPick_${Date.now()}_${Math.random().toString(36).slice(2)}`, owner: S.chooserOwner.get(src.tabId), mode: params.mode,
      backendNodeId: params.backendNodeId || null, frameId: params.frameId || null, at: Date.now(),
    }
    releaseHold(src.tabId, S.choosers.get(src.tabId))   // 同一标签页新框顶掉旧框
    c.ready = inspectChooser(src.tabId, c)
    S.choosers.set(src.tabId, c)
    const w = S.chooserWaiters.get(src.tabId)
    if (w) w()
  }
  if (method === 'Page.frameNavigated' && params.frame?.parentId && S.attached.has(src.tabId))
    void installInputListener(src.tabId)
  if (!src.sessionId && method === 'Page.frameNavigated' && params.frame && !params.frame.parentId) {
    clearRecentSecrets(src.tabId)
    clearClosedSecretsUnverified(src.tabId)
    clearActionSecrets(src.tabId)
    S.mainNavGeneration.set(src.tabId, (S.mainNavGeneration.get(src.tabId) || 0) + 1)
    clearDocumentRefs(src.tabId)
    S.mainDocuments.set(src.tabId, { id: params.frame.id, loaderId: params.frame.loaderId })
    for (const entry of S.loadWaiters.get(src.tabId) || []) entry.rebind?.(params.frame.id, params.frame.loaderId)
    if (typeof params.frame.url === 'string' && params.frame.url) S.tabUrl.set(src.tabId, params.frame.url)
    dropChooser(src.tabId)   // 换页了，原来那个文件框也没了
    S.chooserSkip.delete(src.tabId)
  }
  if (!src.sessionId && method === 'DOM.documentUpdated') {
    clearClosedSecretsUnverified(src.tabId)
    clearDocumentRefs(src.tabId)
  }
  if (!src.sessionId && method === 'Page.navigatedWithinDocument') {
    const main = S.mainDocuments.get(src.tabId)
    if (main?.id && params.frameId && params.frameId === main.id) {
      clearRecentSecrets(src.tabId)
      S.mainNavGeneration.set(src.tabId, (S.mainNavGeneration.get(src.tabId) || 0) + 1)
      clearDocumentRefs(src.tabId)
      if (typeof params.url === 'string' && params.url) S.tabUrl.set(src.tabId, params.url)
    }
  }
  if (method === 'Network.requestWillBeSent') {
    // WebSocket/SSE 这类连接永不 finished，netPending 得有个上限（NET 有 400，它原来没有）
    if (S.netPending.size > NET_MAX) {
      const oldest = S.netPending.keys().next().value
      S.netPending.delete(oldest)
    }
    if (!['WebSocket', 'EventSource'].includes(params.type)) S.netChanged.set(src.tabId, Date.now())
    const key = src.tabId + '/' + params.requestId
    const prev = S.netPending.get(key)
    const chain = new Set(prev?.urls || [])
    if (prev?.url) chain.add(prev.url)
    if (params.redirectResponse?.url) chain.add(params.redirectResponse.url)
    if (params.request?.url) chain.add(params.request.url)
    if (params.documentURL) chain.add(params.documentURL)
    const topUrl = S.tabUrl.get(src.tabId) || ''
    if (topUrl) chain.add(topUrl)
    const pageUrl = params.documentURL || prev?.pageUrl || topUrl
    S.netPending.set(key, {
      id: params.requestId, tabId: src.tabId, method: params.request.method, url: params.request.url,
      urls: [...chain], pageUrl,
      type: params.type, at: Date.now(), remoteIP: params.redirectResponse?.remoteIPAddress || prev?.remoteIP || '',
    })
  }
  if (method === 'Network.responseReceived') {
    const p = S.netPending.get(src.tabId + '/' + params.requestId)
    if (p) {
      p.status = params.response.status
      p.mime = params.response.mimeType
      p.type = params.type || p.type
      if (params.response?.url && p.urls && !p.urls.includes(params.response.url)) p.urls.push(params.response.url)
      if (params.response?.remoteIPAddress) p.remoteIP = params.response.remoteIPAddress
    }
  }
  if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
    const p = S.netPending.get(src.tabId + '/' + params.requestId)
    if (p) {
      p.ms = Date.now() - p.at
      if (method === 'Network.loadingFailed') p.failed = params.errorText
      S.NET.push(p)
      if (S.NET.length > NET_MAX) S.NET.shift()
      S.netPending.delete(src.tabId + '/' + params.requestId)
      if (!['WebSocket', 'EventSource'].includes(p.type)) S.netChanged.set(src.tabId, Date.now())
    }
  }
  if (method === 'Runtime.consoleAPICalled') {
    const args = params.args || []
    const f = params.stackTrace && params.stackTrace.callFrames && params.stackTrace.callFrames[0]
    const item = { tabId: src.tabId, level: params.type, kind: 'console', text: args.map(fmtArg).join(' '),
      at: params.timestamp, where: f && f.url ? `${f.url}:${f.lineNumber + 1}` : '', pageUrl: S.tabUrl.get(src.tabId) || '' }
    // 调试器接上前打的旧消息是 V8 补发的，补发不带对象预览（只剩 "Object"）——回页面里展开一下
    if (pushConsole(item) && args.some(needsExpand)) {
      expandArgs(src.tabId, args).then((t) => { item.text = t.slice(0, 2000) }).catch(() => {})
    }
  }
  if (method === 'Runtime.exceptionThrown') {
    // 没被 catch 的 JS 报错 —— 调试网页时最要紧的一类，console API 那条路收不到
    const d = params.exceptionDetails || {}
    pushConsole({ tabId: src.tabId, level: 'error', kind: 'exception',
      text: (d.exception && (d.exception.description || d.exception.value)) || d.text || 'Uncaught',
      at: params.timestamp, where: d.url ? `${d.url}:${(d.lineNumber || 0) + 1}` : '', pageUrl: S.tabUrl.get(src.tabId) || '' })
  }
  if (method === 'Log.entryAdded') {
    // 浏览器自己报的：请求失败、CSP 拦截、废弃 API 警告……
    const e = params.entry || {}
    if (e.level !== 'verbose') {
      pushConsole({ tabId: src.tabId, level: e.level, kind: e.source || 'browser', text: e.text || '',
        at: e.timestamp, where: e.url || '', pageUrl: S.tabUrl.get(src.tabId) || '' })
    }
  }
}

/** console 参数 → 一段字。对象/数组用 V8 带的预览拼成 {a: 1, b: "x"}，不然只看得到 "Object"。 */
function clearPending(tabId) {
  const id = Number(tabId)
  S.userTakeover.delete(id)
  S.agentInputUntil.delete(id)
  S.agentInputKindUntil.delete(`${id}:pointerdown`)
  S.agentInputKindUntil.delete(`${id}:keydown`)
  S.agentInputEvents.delete(id)
  S.pageAgentUntil.delete(id)
  S.postReleaseAt.delete(id)
  for (const [key, req] of S.netPending) if (req.tabId === id) S.netPending.delete(key)
  S.netChanged.delete(id)
}

function fmtArg(a) {
  if (a.value !== undefined) return typeof a.value === 'string' ? a.value : JSON.stringify(a.value)
  if (a.unserializableValue) return a.unserializableValue
  const p = a.preview
  if (p && p.properties && (p.subtype === 'array' || (p.type === 'object' && !p.subtype))) {
    const val = (x) => (x.type === 'string' ? JSON.stringify(x.value) : x.value ?? x.type)
    const more = p.overflow ? ', …' : ''
    return p.subtype === 'array'
      ? `[${p.properties.map(val).join(', ')}${more}]`
      : `{${p.properties.map((x) => `${x.name}: ${val(x)}`).join(', ')}${more}}`
  }
  return a.description || a.type
}

const needsExpand = (a) => a.objectId && !a.preview && a.type === 'object' && (!a.subtype || a.subtype === 'array')

/** 页内把对象拼成和预览一样的样子：{a: 1, b: "x"} / [1, 2] */
const EXPAND_FN = `function () {
  const v = (x) => typeof x === 'string' ? JSON.stringify(x) : x === null ? 'null'
    : Array.isArray(x) ? 'Array(' + x.length + ')'
    : typeof x === 'object' ? ((x.constructor && x.constructor.name) || 'Object')
    : typeof x === 'function' ? 'ƒ' : String(x);
  if (Array.isArray(this)) return '[' + this.slice(0, 20).map(v).join(', ') + (this.length > 20 ? ', …' : '') + ']';
  const ks = Object.keys(this);
  return '{' + ks.slice(0, 20).map((k) => k + ': ' + v(this[k])).join(', ') + (ks.length > 20 ? ', …' : '') + '}';
}`

async function expandArgs(tabId, args) {
  const parts = []
  for (const a of args) {
    if (!needsExpand(a)) { parts.push(fmtArg(a)); continue }
    try {
      const r = await chrome.debugger.sendCommand({ tabId }, 'Runtime.callFunctionOn',
        { objectId: a.objectId, functionDeclaration: EXPAND_FN, returnByValue: true, silent: true })
      parts.push(r && r.result && typeof r.result.value === 'string' ? r.result.value : fmtArg(a))
    } catch {
      parts.push(fmtArg(a))
    }
  }
  return parts.join(' ')
}

/** 重新 attach 时 V8 会把旧消息补发一遍 —— 按「标签页 + 时间 + 内容」去重。 */
function pushConsole(item) {
  item.text = String(item.text || '').slice(0, 2000)
  item.at = Math.round(Number(item.at) || Date.now())
  item.key = item.text   // 去重按原始文字比：text 之后可能被 expandArgs 改写
  const dup = S.CONSOLE.some(c => c.tabId === item.tabId && c.at === item.at && c.key === item.key)
  if (dup) return false
  S.CONSOLE.push(item)
  if (S.CONSOLE.length > 300) S.CONSOLE.shift()
  return true
}

/**
 * 注入表达式并取值（有异常就抛，别把 undefined 当成功）。
 * userGesture 仅在调用方显式要求时启用：读页面、找元素、画光标都不带，不白送页面一次「用户激活」。
 */
async function evaluate(tabId, expression, userGesture = false, timeoutMs, check) {
  const r = await send(tabId, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: !!userGesture,
  }, timeoutMs, check)
  if (r.exceptionDetails) {
    const d = r.exceptionDetails
    throw new Error((d.exception && (d.exception.description || d.exception.value)) || d.text || '页面 JS 抛异常')
  }
  return r.result ? r.result.value : undefined
}

/** 页内找一个元素的中点（顺带滚动到可视区），返回视口坐标 */
const POINT_HELPER = `
const __dsh_norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
const __dsh_visible = (el) => {
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return false;
  const st = getComputedStyle(el);
  if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) return false;
  return true;
};
const __dsh_in_view = (x, y) => {
  const vw = Number(window.innerWidth) || 0, vh = Number(window.innerHeight) || 0;
  return (!vw || (x >= 0 && x < vw)) && (!vh || (y >= 0 && y < vh));
};
const __dsh_cover = (el, x, y) => {
  if (!__dsh_in_view(x, y)) return { offscreen: true, vw: Number(window.innerWidth) || 0, vh: Number(window.innerHeight) || 0 };
  const hit = document.elementFromPoint(x, y);
  const inside = (node, ancestor) => {
    while (node) {
      if (ancestor.contains(node)) return true;
      node = node.getRootNode().host;
    }
    return false;
  };
  if (!hit || inside(hit, el)) return {};
  const visibleInClip = (node, px, py) => {
    let anc = node.parentElement || node.getRootNode?.()?.host || null;
    const clipRe = /hidden|clip|auto|scroll/;
    while (anc && anc !== document.body && anc !== document.documentElement) {
      const as = typeof getComputedStyle === 'function' ? getComputedStyle(anc) : null;
      const cx = clipRe.test(as?.overflowX || as?.overflow || '');
      const cy = clipRe.test(as?.overflowY || as?.overflow || '');
      if ((cx || cy) && typeof anc.getBoundingClientRect === 'function') {
        const ar = anc.getBoundingClientRect();
        if (cx && (ar.width <= 0 || px < ar.left || px > ar.right)) return false;
        if (cy && (ar.height <= 0 || py < ar.top || py > ar.bottom)) return false;
      }
      anc = anc.parentElement || anc.getRootNode?.()?.host || null;
    }
    return true;
  };
  const clickableAnc = (node) => {
    if (!node || node === document.body || node === document.documentElement) return false;
    const tag = node.tagName;
    if (tag === 'A' || tag === 'BUTTON' || tag === 'LABEL' || tag === 'SUMMARY') return true;
    const role = typeof node.getAttribute === 'function' ? (node.getAttribute('role') || '') : '';
    if (/^(button|link|tab|menuitem|option|checkbox|radio|switch)$/i.test(role)) return true;
    if (typeof node.onclick === 'function' || (typeof node.getAttribute === 'function' && (node.getAttribute('onclick') || node.getAttribute('tabindex') != null))) return true;
    const hs = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null;
    return hs?.cursor === 'pointer';
  };
  if (inside(el, hit) && clickableAnc(hit) && visibleInClip(el, x, y)) {
    const st = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
    if (st?.pointerEvents === 'none') return {};
  }
  return { occluded: { tag: hit.tagName.toLowerCase(), text: __dsh_norm(hit.innerText).slice(0, 512),
    id: hit.id, className: hit.getAttribute('class') || '' } };
};
const __dsh_scroll_wait = (el) => {
  const r = el.getBoundingClientRect(), view = el.ownerDocument?.defaultView || window;
  if (r.top >= 0 && r.left >= 0 && r.bottom <= view.innerHeight && r.right <= view.innerWidth && r.width > 0 && r.height > 0) {
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const root = el.getRootNode?.();
    const probe = typeof root?.elementFromPoint === 'function' ? root
      : (typeof document?.elementFromPoint === 'function' ? document : null);
    if (!probe) return;
    const hit = probe.elementFromPoint(cx, cy);
    if (hit === el || (hit && el.contains?.(hit))) return;
  }
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  return new Promise((res) => {
    let done = false;
    const finish = () => { if (!done) { done = true; res(); } };
    // 后台标签页里 Chrome 会暂停 requestAnimationFrame —— 只等 rAF 的话这个 Promise
    // 永远不 resolve，整个 click-el / click-text 就卡死（45 秒超时、还不回话）。
    // 所以 rAF 之外再挂一个定时器兜底。
    requestAnimationFrame(() => requestAnimationFrame(finish));
    setTimeout(finish, 120);
  });
};
const __dsh_point = async (el) => {
  await __dsh_scroll_wait(el);
  if (el.isConnected === false) return null;
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return null;
  return { ...__dsh_cover(el, r.left + r.width / 2, r.top + r.height / 2), x: r.left + r.width / 2, y: r.top + r.height / 2,
    tag: el.tagName.toLowerCase(),
    // 输入框没 innerText，退到 aria-label / placeholder；密码框的 value 绝不拿出来（会上名牌、进工具结果）
    text: __dsh_norm(el.innerText || (['button', 'submit', 'reset'].includes(el.type) ? el.value : '') || el.getAttribute('aria-label') ||
      el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || '').slice(0, 512) };
};
`

async function pointOf(tabId, finderJs, deadline, check) {
  const pt = await evaluate(tabId, `(async () => { ${POINT_HELPER} ${finderJs} })()`, false, deadline && timeLeft(deadline), check)
  if (!pt) throw new Error('没找到目标元素（可能不可见或文字不匹配）')
  if (pt.offscreen) throw new Error(`目标元素在视口外（(${Math.round(pt.x)}, ${Math.round(pt.y)}) 超出 ${pt.vw}×${pt.vh}），请先滚动页面或容器`)
  return pt
}

const CDP_ALLOWLIST = new Set([
  'Page.captureScreenshot', 'Page.getLayoutMetrics', 'Page.getNavigationHistory', 'Page.navigateToHistoryEntry',
  'Page.reload', 'Page.navigate', 'Page.getFrameTree', 'Page.handleJavaScriptDialog', 'Page.setInterceptFileChooserDialog',
  'Page.startScreencast', 'Page.stopScreencast', 'Page.screencastFrameAck', 'Page.bringToFront', 'Page.printToPDF',
  'Runtime.evaluate', 'Runtime.callFunctionOn', 'Runtime.releaseObjectGroup', 'Runtime.getProperties',
  'Network.getResponseBody', 'Network.getCookies',
])
function checkCdp(method, params) {
  const domain = /^(Input|Emulation|DOM|Accessibility|CSS|Overlay|Log)\.[A-Za-z]+$/
  if (typeof method !== 'string' || method === 'DOM.setFileInputFiles' || (!domain.test(method) && !CDP_ALLOWLIST.has(method)))
    throw new Error(`CDP 方法不在允许列表内: ${method}`)
  if (method === 'Network.getCookies' && (!Array.isArray(params?.urls) || !params.urls.length ||
    !params.urls.every(url => { try { return ['http:', 'https:'].includes(new URL(url).protocol) && typeof url === 'string' } catch { return false } })))
    throw new Error('Network.getCookies 需要明确指定 http/https urls')
}

export {
  onCdpEvent, onTabAttached, onTabDetached, shouldKeepAlive, rememberAttached, forgetAttached,
  detachIdle, ensure, CDP_TIMEOUT_MS, send, sendNoReply, failLoadWaiter, handleDetach,
  handleCdpEvent, clearPending, fmtArg, needsExpand, EXPAND_FN, expandArgs, pushConsole,
  evaluate, POINT_HELPER, pointOf, CDP_ALLOWLIST, checkCdp,
}

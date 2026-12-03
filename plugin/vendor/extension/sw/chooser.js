import { CHOOSER_SKIP_MS, CHOOSER_WAIT_MS, S } from './state.js'

/**
 * 「允许访问文件网址」开没开：Chrome 默认关；关着时 DOM.setFileInputFiles 只回一句 Not allowed（issue #7）。
 * 用户在扩展详情里切换这个开关，Chrome 会把扩展整个重载，所以这里不用缓存也不会过期。
 */
async function fileAccess() {
  try { return await chrome.extension.isAllowedFileSchemeAccess() } catch { return null }
}

function fileAccessError() {
  const url = `chrome://extensions/?id=${chrome.runtime.id}`
  return new Error(`FILE_ACCESS_OFF ${url} 扩展没开「允许访问文件网址」，Chrome 不让它把电脑上的文件塞进网页：在 ${url} 打开「允许访问文件网址」，扩展会自动重载，几秒后再上传`)
}

/**
 * 插件明确要求时（点击 / 按键带 chooser: true），在发鼠标 / 键盘事件之前调：这一下要是让页面打开系统的选文件窗口，
 * 就拦下来记进 choosers。没开文件访问时不拦（拦了也塞不进去，不如让窗口照常弹出来给用户自己选）。
 * 老插件、cb 命令行不带这个标记，一律不拦。返回这次开没开成。
 */
async function armChooser(tabId) {
  const id = Number(tabId)
  if ((await fileAccess()) !== true) return false
  const skip = S.chooserSkip.get(id)
  if (skip && Date.now() - skip < CHOOSER_SKIP_MS) return false
  try {
    // 每次都发：主动松手 / 空闲断开 / 宿主重连以后调试会话是新的，旧会话里开的拦截已经没了
    await chrome.debugger.sendCommand({ tabId: id }, 'Page.setInterceptFileChooserDialog', { enabled: true })
  } catch { return false }
  S.chooserArmed.add(id)
  return true
}

/** 这一下点击 / 按键做完就关拦截：之后页面（或用户自己）再打开选文件窗口，照常弹出来 */
async function disarmChooser(tabId) {
  const id = Number(tabId)
  if (!S.chooserArmed.delete(id)) return
  try { await chrome.debugger.sendCommand({ tabId: id }, 'Page.setInterceptFileChooserDialog', { enabled: false }) } catch {}
}

/** 这个请求（token）拦下的框，回给插件的那一份；等它查完是不是选文件夹、属于哪个文档 */
async function chooserFor(tabId, token) {
  const id = Number(tabId)
  const c = S.choosers.get(id)
  if (!c || c.owner !== token) return undefined
  await c.ready
  if (S.choosers.get(id) !== c) return undefined
  if (!c.backendNodeId) return { unsupported: true }
  if (c.folder) { dropChooser(id, c); return { folder: true } }
  return { id: c.id, mode: c.mode }
}

/**
 * Page.fileChooserOpened 在松开鼠标的回包之后才到（本机无头 Chrome 实测紧跟着、0 毫秒）：拦截开着时等一小会儿，
 * 来了马上走；页面没要选文件就等满 ms。
 */
async function waitChooser(tabId, token, ms = CHOOSER_WAIT_MS) {
  const id = Number(tabId)
  const has = () => { const c = S.choosers.get(id); return !!c && c.owner === token }
  if (has() || !S.chooserArmed.has(id)) return
  await new Promise((resolve) => {
    const tm = setTimeout(done, ms)
    function done() { clearTimeout(tm); if (S.chooserWaiters.get(id) === done) S.chooserWaiters.delete(id); resolve() }
    S.chooserWaiters.set(id, done)
  })
}

/** 某个框所在文档的 loaderId（找不到这个框就用主框架的）：换过页就对不上 */
async function docOf(tabId, frameId, sendFn) {
  try {
    const { frameTree } = await sendFn(tabId, 'Page.getFrameTree', {})
    let main = null
    const walk = (t) => {
      if (!t || !t.frame) return null
      if (!t.frame.parentId) main = main || t.frame
      if (t.frame.id === frameId) return t.frame
      for (const ch of t.childFrames || []) { const f = walk(ch); if (f) return f }
      return null
    }
    const f = walk(frameTree) || main
    return f ? `${f.id}:${f.loaderId}` : null
  } catch { return null }
}

/** DOM.describeNode 回来的节点有没有某个属性 */
function hasAttr(node, name) {
  const a = (node && node.attributes) || []
  for (let i = 0; i < a.length; i += 2) if (String(a[i]).toLowerCase() === name) return true
  return false
}

/** DOM.describeNode 回来的节点某个属性的值（没有回 null） */
function attrValue(node, name) {
  const a = (node && node.attributes) || []
  for (let i = 0; i < a.length; i += 2) if (String(a[i]).toLowerCase() === name) return String(a[i + 1])
  return null
}

/** 节点是不是「选文件夹」的框（webkitdirectory：塞普通文件进去，Chrome 会当目录去枚举，什么也传不上） */
function isFolderNode(node) { return hasAttr(node, 'webkitdirectory') }

/** 放开对拦下那个框的引用（见 inspectChooser 的 hold） */
function releaseHold(tabId, c) {
  if (!c || !c.hold) return
  try { chrome.debugger.sendCommand({ tabId: Number(tabId) }, 'Runtime.releaseObjectGroup', { objectGroup: c.hold }).catch(() => {}) } catch {}
}

/** 删掉这个标签页拦下的框（给了 c 就只在还是这一条时删），顺手放开引用 */
function dropChooser(tabId, c) {
  const id = Number(tabId)
  const cur = S.choosers.get(id)
  if (!cur || (c && cur !== c)) return
  S.choosers.delete(id)
  releaseHold(id, cur)
}

/**
 * 文件框现在的样子：还在不在页面上、里面已有哪些文件、拦下以后有没有人自己点开 / 选过（watch 时装上记数）。
 * 记数挂在节点上的 key 下：拦下那一下的点击早过去了，之后再有 click / change 就是别人（用户、页面）动过它。查不到回 null
 */
async function inputState(tabId, backendNodeId, sendFn, key, watch = false) {
  const objectGroup = `dsh-chooser-${crypto.randomUUID()}`
  try {
    const { object } = await sendFn(tabId, 'DOM.resolveNode', { backendNodeId, objectGroup })
    const { result } = await sendFn(tabId, 'Runtime.callFunctionOn', {
      objectId: object.objectId, returnByValue: true, arguments: [{ value: key }, { value: watch }],
      functionDeclaration: `function (k, watch) {
        const el = this
        if (watch) { el[k] = 0; for (const t of ['click', 'change']) el.addEventListener(t, () => { el[k]++ }, true) }
        return { on: el.isConnected, touched: typeof el[k] === 'number' ? el[k] : -1,
          files: [...(el.files || [])].map((f) => f.name + '/' + f.size + '/' + f.lastModified).join('|') }
      }`,
    })
    return (result && result.value) || null
  } catch { return null } finally {
    Promise.resolve().then(() => sendFn(tabId, 'Runtime.releaseObjectGroup', { objectGroup })).catch(() => {})
  }
}

/** 拦下框以后马上查：是不是「选文件夹」，属于哪个文档，框里原来有哪些文件 */
async function inspectChooser(tabId, c) {
  const raw = (_t, method, params) => chrome.debugger.sendCommand({ tabId }, method, params)
  if (c.backendNodeId) {
    // 先抓住这个框：很多网站在点击函数里现造一个 input、不插进页面也不留引用，拦下以后没人拿着它，
    // 模型想文件的工夫浏览器一回收就没了（实测强制回收后上传报「没在等」）。用完 / 换掉 / 换页 / 断开时放开
    c.hold = `dsh-hold-${c.id}`
    try { await raw(tabId, 'DOM.resolveNode', { backendNodeId: c.backendNodeId, objectGroup: c.hold }) } catch {}
    try {
      const { node } = await raw(tabId, 'DOM.describeNode', { backendNodeId: c.backendNodeId })
      c.folder = isFolderNode(node)
    } catch {}
    c.state = await inputState(tabId, c.backendNodeId, raw, c.key, true)
  }
  c.doc = await docOf(tabId, c.frameId, raw)
  if (S.choosers.get(tabId) !== c) releaseHold(tabId, c)   // 查的工夫已经被新框顶掉 / 换页了
}

/**
 * 插件要求时，把一下点击 / 按键包在拦截里：排队 → 开 → 做 → 等一小会儿看页面要不要选文件 → 关。
 * 回 { ...做的结果, fileChooser }（没要选文件就没有这个字段）。
 */
async function withChooser(tabId, want, fn) {
  if (!want) return fn()
  const id = Number(tabId)
  const prev = S.chooserLocks.get(id) || Promise.resolve()
  let release
  const mine = new Promise((r) => { release = r })
  const chain = prev.then(() => mine)
  S.chooserLocks.set(id, chain)
  await prev
  const token = crypto.randomUUID()
  let r
  try {
    S.chooserOwner.set(id, token)
    await armChooser(id)
    r = await fn()
    await waitChooser(id, token)
  } finally {
    await disarmChooser(id)   // 关拦截的回包到了，之前拦下的 Page.fileChooserOpened 也都到了
    if (S.chooserOwner.get(id) === token) S.chooserOwner.delete(id)
    release()
    if (S.chooserLocks.get(id) === chain) S.chooserLocks.delete(id)
  }
  const fileChooser = await chooserFor(id, token)
  return fileChooser ? { ...r, fileChooser } : r
}

export {
  fileAccess, fileAccessError, armChooser, disarmChooser, chooserFor, waitChooser, docOf,
  hasAttr, attrValue, isFolderNode, releaseHold, dropChooser, inputState, inspectChooser,
  withChooser,
}

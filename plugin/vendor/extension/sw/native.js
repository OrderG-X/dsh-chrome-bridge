import { handle } from './dispatch.js'
import { releaseAllTabs } from './popup-api.js'
import { CHUNK_CHARS, HOST_NAME, MAX_INBOX_BYTES, RECONNECT_MAX_MS, RECONNECT_MS, S } from './state.js'
import { log, updateBadge } from './util.js'

function sweepInbox() {
  clearTimeout(S.inboxSweep)
  const now = Date.now()
  for (const [id, entry] of S.inbox) if (now - entry.at >= 30000) S.inbox.delete(id)
  if (S.inbox.size) {
    const oldest = Math.min(...[...S.inbox.values()].map(e => e.at))
    S.inboxSweep = setTimeout(sweepInbox, oldest + 30000 - now)
  }
}

function receiveChunk({ id, chunk: { seq, total }, data }) {
  sweepInbox()
  if (!Number.isInteger(total) || total < 1 || total > 65536 ||
      !Number.isInteger(seq) || seq < 0 || seq >= total || typeof data !== 'string') return
  let entry = S.inbox.get(id)
  if (!entry && S.inbox.size >= 64) return
  if (!entry) entry = { parts: new Array(total), received: 0, bytes: 0, at: Date.now() }
  if (entry.parts.length !== total || entry.parts[seq] !== undefined) return
  const bytes = new TextEncoder().encode(data).byteLength
  if ([...S.inbox.values()].reduce((sum, e) => sum + e.bytes, bytes) > MAX_INBOX_BYTES) {
    S.inbox.delete(id)
    return
  }
  entry.parts[seq] = data
  entry.received++
  entry.bytes += bytes
  if (entry.received === total) {
    S.inbox.delete(id)
    try { handle(JSON.parse(entry.parts.join(''))) } catch (e) { log('重组失败:', String(e)) }
  } else S.inbox.set(id, entry)
  sweepInbox()
}

function connect() {
  if (S.port || S.connecting) return
  S.connecting = true
  try {
    S.port = chrome.runtime.connectNative(HOST_NAME)
  } catch (e) {
    S.connecting = false
    log('connectNative 失败:', String(e))
    return
  }
  S.connecting = false

  const source = S.port
  S.port.onMessage.addListener((msg) => {
    if (S.port !== source) return
    S.disconnectReason = S.disconnectError = null
    S.retryMs = RECONNECT_MS   // 宿主回过话才算真连上（connectNative 本身总是「成功」），退避清零
    if (msg && msg.id && msg.chunk) {
      receiveChunk(msg)
      return
    }
    handle(msg)
  })

  S.port.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError
    if (S.port !== source) return
    S.disconnectError = err?.message || ''
    S.disconnectReason = /not found|not registered/i.test(S.disconnectError) ? 'hostNotFound'
      : /forbidden|not allowed/i.test(S.disconnectError) ? 'forbidden'
      : /exited|closed|terminated/i.test(S.disconnectError) ? 'hostExited' : 'other'
    S.inbox.clear()
    sweepInbox()
    if (err) log('原生宿主断开:', err.message)
    S.port = null
    S.hostInfo = null
    S.activeHandoff?.resolve({ done: false, aborted: true })
    releaseAllTabs().catch(e => log(String(e)))
    updateBadge()
    setTimeout(connect, S.retryMs)
    S.retryMs = Math.min(S.retryMs * 2, RECONNECT_MAX_MS)
  })

  log('已连上原生宿主')
  // 主动报到：宿主靠它判断扩展是否在线（否则宿主刚起来时会误判"扩展未连接"）
  post({ ...S.helloMetadata, hello: true, version: chrome.runtime.getManifest().version })
  post({ hostPing: true })
  // connectNative 本身总是「成功」，宿主起不来要等 onDisconnect —— 稳住一会儿再把角标的 ! 收掉
  setTimeout(() => { if (S.port) updateBadge() }, 1500)
}

function post(msg) {
  if (!S.port) { log('postMessage 失败: 宿主已断开'); return false }
  try {
    const s = JSON.stringify(msg)
    if (s.length <= CHUNK_CHARS) {
      S.port.postMessage(msg)
      return true
    }
    const total = Math.ceil(s.length / CHUNK_CHARS)
    for (let i = 0; i < total; i++) {
      S.port.postMessage({ id: msg.id, chunk: { seq: i, total }, data: s.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS) })
    }
    return true
  } catch (e) {
    log('postMessage 失败:', String(e))
    return false
  }
}

export {
  sweepInbox, receiveChunk, connect, post,
}

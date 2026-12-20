#!/usr/bin/env node
/**
 * DSH Bridge 原生宿主
 *
 * 两条腿：
 *   1. stdin/stdout ← native messaging 协议（4 字节 LE 长度前缀 + JSON）→ Chrome 扩展
 *   2. /tmp/dsh-bridge-<uid>/dsh-bridge.sock ← 换行分隔 JSON → DSH 插件和 `cb` CLI
 *      （Windows 没有 Unix socket：每次起一个随机名字的命名管道，名字写在 token 文件第二行）
 *
 * 由 Chrome 拉起（扩展 connectNative 时）。stdin 关闭 = Chrome 没了 = 退出。
 * 调试时可以手动跑：node host.js --standalone
 */

import { fileURLToPath } from 'node:url'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

// socket / token / 日志都放进只有当前用户进得去的目录（0700）：/tmp 人人可写，
// 固定文件名会被别的用户抢先占位、或者用软链接把我们的写入引到别处。插件和 cb 用同一个约定。
// Windows 没有 Unix socket 路径长度限制，默认放 ~/.dsh/chrome-bridge/run（避开 %TEMP% 权限异常与系统存储感知自动清理）
const WIN = process.platform === 'win32'
const WIN_PRIMARY_DIR = path.join(os.homedir(), '.dsh', 'chrome-bridge', 'run')
const WIN_LEGACY_DIR = path.join(os.tmpdir(), 'dsh-bridge')
const TIMEOUT_MS = Number(process.env.DSH_BRIDGE_TIMEOUT_MS || 45000)
const MAX_TIMEOUT_MS = 10 * 60_000
const HEARTBEAT_MS = Number(process.env.DSH_BRIDGE_HEARTBEAT_MS || 30_000)
const STALE_MS = 120_000
const STANDALONE = process.argv.includes('--standalone') || process.stdin.isTTY
const { O_WRONLY, O_CREAT, O_EXCL, O_TRUNC, O_NOFOLLOW } = fs.constants

const hostFile = fileURLToPath(import.meta.url)
const LAUNCH_ERR_FILE = path.join(path.dirname(hostFile), 'launch-error.txt')
const recordLaunchError = (msg) => {
  try { if (!STANDALONE) fs.writeFileSync(LAUNCH_ERR_FILE, `${msg}\n`, { mode: 0o600 }) } catch {}
}
const hostHash = () => crypto.createHash('sha256').update(fs.readFileSync(hostFile)).digest('hex').slice(0, 16)
const HOST_HASH = hostHash()
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const TOKEN = crypto.randomBytes(24).toString('hex')

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

function isUnixSocket(sockPath) {
  if (WIN) return true
  if (typeof sockPath !== 'string' || !sockPath) return false
  try { return fs.lstatSync(sockPath).isSocket() } catch { return false }
}

function isEntryAlive(data, now = Date.now()) {
  if (!data || typeof data !== 'object') return false
  if (!isPidAlive(data.pid)) return false
  const ts = Number(data.lastSeenAt || data.startedAt || 0)
  if (!Number.isFinite(ts) || ts <= 0 || now - ts > STALE_MS || ts - now > STALE_MS) return false
  if (typeof data.socket !== 'string' || !data.socket) return false
  if (!isUnixSocket(data.socket)) return false
  return true
}

/** 没有就建（0700）；先 lstatSync 避免 Windows 父目录 ACL 异常时对已存在目录调 CreateDirectoryW 误抛 EPERM（issue #11） */
function privateDir(dir) {
  let st = fs.lstatSync(dir, { throwIfNoEntry: false })
  if (!st) {
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }) } catch (e) { if (e.code !== 'EEXIST') throw e }
    st = fs.lstatSync(dir)
  }
  if (!st || !st.isDirectory() || (!WIN && st.uid !== process.getuid())) throw new Error(`${dir} 不是当前用户自己的目录，拒绝使用`)
  if (!WIN && (st.mode & 0o077)) fs.chmodSync(dir, 0o700)
}

function probeWritableDir(dir) {
  const probe = path.join(dir, `.probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}`)
  const fd = fs.openSync(probe, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
  try { fs.closeSync(fd) } finally { fs.rmSync(probe, { force: true }) }
}

function resolveRuntimeDir() {
  if (process.env.DSH_BRIDGE_DIR) return process.env.DSH_BRIDGE_DIR
  if (!WIN) return `/tmp/dsh-bridge-${process.getuid()}`
  try {
    const hosts = path.join(WIN_PRIMARY_DIR, 'hosts')
    privateDir(WIN_PRIMARY_DIR)
    privateDir(hosts)
    probeWritableDir(WIN_PRIMARY_DIR)
    probeWritableDir(hosts)
    return WIN_PRIMARY_DIR
  } catch {
    return WIN_LEGACY_DIR
  }
}

const DIR = resolveRuntimeDir()
const HOSTS_DIR = path.join(DIR, 'hosts')
const TOKEN_FILE = process.env.DSH_BRIDGE_TOKEN || path.join(DIR, 'dsh-bridge.token')
const UNIX_SOCK = process.env.DSH_BRIDGE_SOCK || path.join(DIR, 'dsh-bridge.sock')
const LOG_FILE = process.env.DSH_BRIDGE_LOG || path.join(DIR, 'dsh-bridge.log')
const REGISTRY_FILE = path.join(HOSTS_DIR, `${process.pid}.json`)

try {
  for (const d of new Set([DIR, HOSTS_DIR, ...(WIN ? [] : [UNIX_SOCK]), TOKEN_FILE, LOG_FILE].map((f) => (f === DIR || f === HOSTS_DIR ? f : path.dirname(f))))) privateDir(d)
} catch (e) {
  recordLaunchError(e.message)
  process.stderr.write(`dsh-bridge: ${e.message}\n`)   // Chrome 会把宿主的 stderr 记进它自己的日志
  process.exit(1)
}

// Windows 管道名：dsh-bridge-<哪个 token 文件>-<启动时刻，微秒>-<随机>。管道在全机共用的命名空间里，
// 带上 token 文件真实路径的指纹（目录建好后取 realpath：短文件名 / 链接这些别名都归到一处），同一个 token 文件的宿主才互相比先后（见 isCurrentHost）
let realToken = TOKEN_FILE
try { realToken = path.join(fs.realpathSync.native(path.dirname(TOKEN_FILE)), path.basename(TOKEN_FILE)) } catch {}
const PIPE_SCOPE = crypto.createHash('sha256').update(path.resolve(realToken).toLowerCase()).digest('hex').slice(0, 10)
const PIPE_RE = new RegExp(`^dsh-bridge-${PIPE_SCOPE}-\\d{17}-[0-9a-f]+$`)
const SOCK = WIN
  ? process.env.DSH_BRIDGE_SOCK || `\\\\.\\pipe\\dsh-bridge-${PIPE_SCOPE}-${String(Math.round((performance.timeOrigin + performance.now()) * 1000)).padStart(17, '0')}-${crypto.randomBytes(12).toString('hex')}`
  : UNIX_SOCK
const HOST_SOCK = WIN ? SOCK : path.join(DIR, `h-${process.pid}.sock`)
// Unix：先在同目录一个只属于自己的临时名字上监听、记下 inode，再原子改名成公开路径。
// 直接在公开路径上监听的话，监听完、记 inode 之前要是另一个宿主刚好接管，就会把人家的 inode 记成自己的
const BIND_PATH = WIN ? SOCK : path.join(path.dirname(SOCK), `.s${process.pid}`)
const HOST_BIND_PATH = WIN ? HOST_SOCK : path.join(DIR, `.h${process.pid}`)

// 日志：开一次、不跟软链接（O_NOFOLLOW），之后一直往这个 fd 写
let logFd = null
try {
  const old = fs.lstatSync(LOG_FILE, { throwIfNoEntry: false })
  if (old && !old.isFile()) throw new Error('日志路径不是普通文件')
  if (old?.size) fs.renameSync(LOG_FILE, LOG_FILE + '.1')
  logFd = fs.openSync(LOG_FILE, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0o600)
  fs.fchmodSync(logFd, 0o600)
} catch {}

function log(...args) {
  const line = new Date().toISOString() + ' ' + args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
  try { if (logFd !== null) fs.writeSync(logFd, line + '\n') } catch {}
}

const EXPLICIT_TOKEN = Boolean(process.env.DSH_BRIDGE_TOKEN)
const TOKEN_OWNER_FILE = `${TOKEN_FILE}.owner`

/** token 先写进新建的临时文件（O_EXCL：已存在、或是软链接都直接失败），再原子改名过去 */
function writeToken() {
  const tmp = `${TOKEN_FILE}.${process.pid}.tmp`
  try { fs.unlinkSync(tmp) } catch {}
  const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
  try { fs.writeSync(fd, TOKEN + '\n' + (WIN ? SOCK + '\n' : '')) } finally { fs.closeSync(fd) }
  try {
    for (let retries = 0; ; retries++) {
      try { fs.renameSync(tmp, TOKEN_FILE); break } catch (e) {
        if (!WIN || retries >= 3 || !['EPERM', 'EBUSY'].includes(e.code)) throw e
        pause(50)
      }
    }
  } finally { fs.rmSync(tmp, { force: true }) }
  if (EXPLICIT_TOKEN) {
    const otmp = `${TOKEN_OWNER_FILE}.${process.pid}.tmp`
    try {
      try { fs.unlinkSync(otmp) } catch {}
      const ofd = fs.openSync(otmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
      try { fs.writeSync(ofd, JSON.stringify({ pid: process.pid, socket: HOST_SOCK, token: TOKEN }) + '\n') } finally { fs.closeSync(ofd) }
      fs.renameSync(otmp, TOKEN_OWNER_FILE)
    } catch {} finally {
      try { fs.rmSync(otmp, { force: true }) } catch {}
    }
  }
}

function hasAliveExplicitTokenOwner() {
  if (!EXPLICIT_TOKEN) return false
  try {
    const st = fs.lstatSync(TOKEN_OWNER_FILE, { throwIfNoEntry: false })
    if (!st || !st.isFile() || (!WIN && st.uid !== process.getuid())) return false
    const owner = JSON.parse(fs.readFileSync(TOKEN_OWNER_FILE, 'utf8'))
    if (!owner || owner.pid === process.pid || !isPidAlive(owner.pid)) return false
    if (!owner.socket || typeof owner.socket !== 'string') return false
    if (!WIN && !isUnixSocket(owner.socket)) return false
    const cur = fs.readFileSync(TOKEN_FILE, 'utf8').split('\n')[0]?.trim()
    return Boolean(cur && cur === owner.token) ? owner : false
  } catch {
    return false
  }
}

async function hasVerifiedExplicitTokenOwner() {
  const owner = hasAliveExplicitTokenOwner()
  if (!owner) return false
  return await probeUnixSocket(owner.socket)
}

// ── 宿主注册表与元数据 ──────────────────────────────────────────────────────

let extReady = false
let lastExtMsg = 0
const STARTED_AT = Date.now()
let served = 0          // 处理过多少次 socket 请求（给扩展弹窗看）
let lastClientAt = 0
let listening = false
let isPrimary = false
let instanceId = `pid-${process.pid}`
const meta = { extId: '', extVersion: '', browser: '', label: '', focusedAt: 0 }

function updateMeta(msg) {
  let changed = false
  if (typeof msg.instanceId === 'string' && /^[A-Za-z0-9_-]{1,48}$/.test(msg.instanceId) && msg.instanceId !== instanceId) {
    instanceId = msg.instanceId
    changed = true
  }
  for (const k of ['extId', 'extVersion', 'browser', 'label']) {
    if (typeof msg[k] === 'string' && msg[k] !== meta[k]) {
      meta[k] = msg[k].slice(0, 128)
      changed = true
    }
  }
  if (typeof msg.focusedAt === 'number' && Number.isFinite(msg.focusedAt) && msg.focusedAt !== meta.focusedAt) {
    meta.focusedAt = msg.focusedAt
    changed = true
  }
  return changed
}

/** 原子写入本宿主在 DIR/hosts/<pid>.json 的注册记录（0600，防软链接） */
function writeRegistry() {
  if (!listening) return
  try {
    privateDir(HOSTS_DIR)
    const now = Date.now()
    const payload = {
      id: instanceId,
      pid: process.pid,
      socket: HOST_SOCK,
      token: TOKEN,
      extId: meta.extId,
      extVersion: meta.extVersion,
      browser: meta.browser,
      label: meta.label,
      hostHash: HOST_HASH,
      tokenScope: PIPE_SCOPE,
      startedAt: STARTED_AT,
      lastSeenAt: now,
      focusedAt: meta.focusedAt,
      extConnected: extReady,
      isPrimary,
    }
    const tmp = `${REGISTRY_FILE}.${process.pid}.tmp`
    try { fs.unlinkSync(tmp) } catch {}
    const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
    try { fs.writeSync(fd, JSON.stringify(payload, null, 2) + '\n') } finally { fs.closeSync(fd) }
    try {
      for (let retries = 0; ; retries++) {
        try { fs.renameSync(tmp, REGISTRY_FILE); break } catch (e) {
          if (!WIN || retries >= 3 || !['EPERM', 'EBUSY'].includes(e.code)) throw e
          pause(50)
        }
      }
    } finally { fs.rmSync(tmp, { force: true }) }
  } catch (e) {
    log('写注册文件失败:', String(e))
  }
}

/** 清理 DIR/hosts/ 里已死 PID、过期心跳或缺 socket 的死注册文件，以及残留的 h-<deadPid>.sock */
function cleanupDeadHosts() {
  const now = Date.now()
  try {
    const entries = fs.readdirSync(HOSTS_DIR)
    for (const name of entries) {
      if (!name.endsWith('.json')) continue
      const full = path.join(HOSTS_DIR, name)
      let pid = Number(name.slice(0, -5))
      let data = null
      try {
        const st = fs.lstatSync(full)
        if (!st.isFile()) continue
        data = JSON.parse(fs.readFileSync(full, 'utf8'))
        if (Number.isInteger(data?.pid) && data.pid > 0) pid = data.pid
      } catch {}
      if (pid === process.pid) continue
      if (!isEntryAlive(data, now)) {
        try { fs.rmSync(full, { force: true }) } catch {}
        if (!WIN && Number.isInteger(pid) && pid > 0) {
          try { fs.rmSync(path.join(DIR, `h-${pid}.sock`), { force: true }) } catch {}
        }
      }
    }
  } catch {}
  if (!WIN) {
    try {
      for (const name of fs.readdirSync(DIR)) {
        const m = /^h-(\d+)\.sock$/.exec(name)
        if (!m) continue
        const pid = Number(m[1])
        if (pid !== process.pid && !isPidAlive(pid)) {
          try { fs.rmSync(path.join(DIR, name), { force: true }) } catch {}
        }
      }
    } catch {}
  }
}

// 仅在同一目录内，或显式设置了共享 DSH_BRIDGE_TOKEN 时才跨目录协调主宿主；
// 独立设置了 DSH_BRIDGE_DIR（如隔离测试或多实例）且未共享 token 文件时，绝不受默认目录宿主干扰
const SIBLING_HOSTS_DIRS = EXPLICIT_TOKEN
  ? [...new Set([
      HOSTS_DIR,
      path.join(path.dirname(TOKEN_FILE), 'hosts'),
      ...(WIN ? [path.join(WIN_PRIMARY_DIR, 'hosts'), path.join(WIN_LEGACY_DIR, 'hosts')] : [`/tmp/dsh-bridge-${process.getuid()}/hosts`]),
    ])]
  : [HOSTS_DIR]

/** 扫描同 token 作用域内的 hosts/ 检查是否有真实可连通的兄弟宿主占着主入口 */
async function hasAliveSiblingPrimary(matchSocket = null) {
  const now = Date.now()
  let curSharedToken = null
  if (EXPLICIT_TOKEN) {
    try { curSharedToken = fs.readFileSync(TOKEN_FILE, 'utf8').split('\n')[0]?.trim() || null } catch {}
  }
  const normTok = (p) => (WIN ? path.resolve(p).toLowerCase() : path.resolve(p))
  const targetRealTok = normTok(realToken)
  const isDefaultTokenInDir = (dir) => {
    const defTok = path.join(dir, 'dsh-bridge.token')
    let realDef = defTok
    try { realDef = path.join(fs.realpathSync.native(path.dirname(defTok)), path.basename(defTok)) } catch {}
    return normTok(realDef) === targetRealTok
  }
  for (const hDir of SIBLING_HOSTS_DIRS) {
    const hostRoot = path.dirname(path.resolve(hDir))
    const defaultTokenMatches = isDefaultTokenInDir(hostRoot)
    try {
      for (const name of fs.readdirSync(hDir)) {
        if (!name.endsWith('.json')) continue
        const full = path.join(hDir, name)
        try {
          const st = fs.lstatSync(full)
          if (!st.isFile()) continue
          const data = JSON.parse(fs.readFileSync(full, 'utf8'))
          if (!data || data.pid === process.pid || !isEntryAlive(data, now)) continue
          const sameScope = data.tokenScope
            ? data.tokenScope === PIPE_SCOPE
            : (defaultTokenMatches || Boolean(curSharedToken && data.token === curSharedToken))
          if (!sameScope) continue
          if (!(matchSocket && data.socket === matchSocket) && !data.isPrimary) continue
          if (await probeUnixSocket(data.socket)) return true
        } catch {}
      }
    } catch {}
  }
  return false
}

function toExtension(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8')
  if (payload.length > 900 * 1024) throw new Error(`发给扩展的消息为 ${payload.length} 字节（${(payload.length / 1024).toFixed(1)} KB），超过 900 KB，请拆小参数或分段处理`)
  const head = Buffer.alloc(4)
  head.writeUInt32LE(payload.length, 0)
  const frame = Buffer.concat([head, payload])
  const deadline = Date.now() + 1000
  for (let offset = 0; offset < frame.length;) {
    try {
      const written = fs.writeSync(1, frame, offset, frame.length - offset)
      if (!written) throw new Error('扩展管道关闭')
      offset += written
    } catch (e) {
      if (['EAGAIN', 'EINTR', 'EWOULDBLOCK'].includes(e.code) && Date.now() < deadline) { pause(2); continue }
      if (offset) { log('扩展管道写入中断', String(e)); shutdown(1) }
      throw e
    }
  }
}

const inbox = new Map()
function failChunk(id, error) {
  inbox.delete(id)
  const pending = waiting.get(id)
  if (!pending) return
  clearTimeout(pending.timer)
  waiting.delete(id)
  reply(pending.sock, { id: pending.cid, ok: false, error })
}

setInterval(() => {
  for (const [id, entry] of inbox) {
    if (Date.now() - entry.at >= 30_000) failChunk(id, '扩展分片重组超时')
  }
}, 1000).unref()

function onExtensionMessage(raw) {
  let msg
  try { msg = JSON.parse(raw) } catch (e) { log('扩展消息不是 JSON:', String(e)); return }
  if (!msg || typeof msg !== 'object') return
  const wasReady = extReady
  extReady = true
  lastExtMsg = Date.now()
  let metaChanged = false
  if (msg.hostMeta || msg.hello || msg.hostHello) {
    metaChanged = updateMeta(msg)
  }
  if (!wasReady || metaChanged) writeRegistry()

  if (msg.chunk) {
    const { id, data, chunk: { seq, total } } = msg
    if (!waiting.has(id)) return
    let entry = inbox.get(id)
    if (!Number.isInteger(seq) || !Number.isInteger(total) || seq < 0 || seq >= total ||
        total > 65536 || typeof data !== 'string' || (entry && entry.total !== total)) {
      return failChunk(id, '扩展分片格式错误')
    }
    if (!entry) {
      if (inbox.size >= 64) return failChunk(id, '并发分片请求超过 64 个')
      entry = { parts: new Map(), bytes: 0, at: Date.now(), total }
      inbox.set(id, entry)
    }
    if (entry.parts.has(seq)) return
    entry.bytes += Buffer.byteLength(data)
    if (entry.bytes > 64 * 1024 * 1024) return failChunk(id, '扩展分片超过 64 MB')
    entry.parts.set(seq, data)
    if (entry.parts.size >= total) {
      inbox.delete(id)
      try {
        msg = JSON.parse(Array.from({ length: total }, (_, i) => entry.parts.get(i)).join(''))
        if (msg.id !== id || msg.chunk) throw new Error()
      } catch { return failChunk(id, '扩展分片重组失败') }
    } else return
  }
  if (msg.keepalive || msg.hostMeta || msg.hostHello) return
  if (msg.hostPing) {
    // 扩展弹窗要看的：宿主活着没、socket 在不在听、最近一次被调用是什么时候
    try {
      toExtension({ hostPong: true, pid: process.pid, startedAt: STARTED_AT, node: process.version,
        socket: isPrimary ? SOCK : HOST_SOCK, hostSocket: HOST_SOCK, instanceId, hostHash: HOST_HASH,
        socketOk: listening && (WIN || fs.existsSync(HOST_SOCK)), served, lastClientAt, pending: waiting.size })
    } catch (e) { log('回 hostPong 失败:', String(e)) }
    return
  }

  const pending = waiting.get(msg.id)
  if (!pending) return
  waiting.delete(msg.id)
  inbox.delete(msg.id)
  clearTimeout(pending.timer)
  reply(pending.sock, { id: pending.cid, ok: msg.ok !== false, result: msg.result, error: msg.error })
}

if (!STANDALONE) {
  let buf = Buffer.alloc(0)
  process.stdin.on('data', (d) => {
    buf = Buffer.concat([buf, d])
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0)
      if (buf.length < 4 + len) break
      const raw = buf.subarray(4, 4 + len).toString('utf8')
      buf = buf.subarray(4 + len)
      onExtensionMessage(raw)
    }
  })
  process.stdin.on('end', () => { log('stdin 关闭，Chrome 走了'); shutdown(0) })
  process.stdin.on('close', () => shutdown(0))
  process.stdin.resume()
}

// ── CLI 侧：Unix socket ─────────────────────────────────────────────────────

/** 请求 id → {sock, timer} */
const waiting = new Map()

/** 还没送到客户端手里的回话（连接还没关）：宿主要退出时等它们，免得大截图只送出去一截 */
let writing = 0

function reply(sock, obj) {
  if (sock.destroyed) return   // 客户端早走了（close 已经发生过，不会再来）
  writing++
  let done = false
  const fin = () => { if (!done) { done = true; writing-- } }
  sock.once('close', fin)
  try {
    sock.write(JSON.stringify(obj) + '\n', (err) => { if (err) fin(); try { sock.end() } catch {} })
  } catch (e) { fin(); log('回写 CLI 失败:', String(e)) }
}

function forwardToExtension(sock, req) {
  // 和扩展之间用宿主自己生成的 id：两个客户端碰巧用了同一个 id 也不会拿错对方的结果；回给客户端时换回它自己的
  const id = crypto.randomUUID()
  const cid = req.id ?? id
  if (!extReady) {
    reply(sock, { id: cid, ok: false, error: 'Chrome 扩展未连接：Chrome 没开，或 DSH Bridge 扩展没装/被停用' })
    return
  }
  // 客户端带了自己的超时（等元素、截图这类慢操作）就按它来，比它早一点点回话，免得客户端先放弃、只看到「超时」
  const asked = Number(req.timeoutMs)
  let ms = TIMEOUT_MS
  if (asked > 0) {
    ms = asked <= 2500 ? Math.max(asked - 200, 200) : Math.min(asked - 1500, MAX_TIMEOUT_MS)
  }
  const timer = setTimeout(() => {
    waiting.delete(id)
    inbox.delete(id)
    reply(sock, { id: cid, ok: false, error: `扩展 ${ms}ms 没回（操作太慢，或者标签页已关闭；做没做成不确定）` })
  }, ms)
  waiting.set(id, { sock, timer, cid })
  try {
    toExtension({ id, timeoutMs: ms, op: req.op, args: req.args || {}, ...(req.client ? { client: req.client } : {}) })
  } catch (e) {
    clearTimeout(timer)
    waiting.delete(id)
    inbox.delete(id)
    reply(sock, { id: cid, ok: false, error: String(e && e.message || e) })
  }
}

function handleLine(sock, line) {
  let req
  try { req = JSON.parse(line) } catch { return reply(sock, { ok: false, error: '不是合法 JSON' }) }
  if (!req || typeof req !== 'object' || Array.isArray(req)) return reply(sock, { ok: false, error: '请求要是一个 JSON 对象' })
  if (req.token !== TOKEN) {
    log('token 不匹配，拒绝')
    return reply(sock, { id: req.id, ok: false, error: 'token 不匹配' })
  }
  sock.authenticated = true
  served++
  lastClientAt = Date.now()
  if (draining && req.op !== 'status') {
    return reply(sock, { id: req.id, ok: false, error: '宿主正要重启，这次操作没执行：过几秒再试' })
  }
  if (req.op === 'status') {
    return reply(sock, {
      id: req.id, ok: true,
      result: {
        pid: process.pid, hostHash: HOST_HASH, extConnected: extReady, lastExtMsg,
        socket: isPrimary ? SOCK : HOST_SOCK, hostSocket: HOST_SOCK, registryFile: REGISTRY_FILE,
        instanceId, label: meta.label, browser: meta.browser, focusedAt: meta.focusedAt,
        standalone: STANDALONE, pending: waiting.size,
      },
    })
  }
  forwardToExtension(sock, req)
}

function onClientConnection(sock) {
  const authLimit = 64 * 1024
  const lineLimit = 32 * 1024 * 1024
  let buffer = Buffer.alloc(0)
  let bytes = 0
  sock.on('data', (data) => {
    let start = 0
    while (start < data.length) {
      const end = data.indexOf(10, start)
      const part = data.subarray(start, end < 0 ? data.length : end)
      const size = bytes + part.length
      if (size > lineLimit) return sock.destroy()
      if (!sock.authenticated && size > authLimit) {
        // cb 和插件把 token 放在第一个字段。先验证有界前缀，大请求也能沿用单行协议。
        const prefix = Buffer.concat([buffer.subarray(0, bytes), part], authLimit).toString('utf8')
        if (/^\s*\{\s*"token"\s*:\s*"([a-f0-9]+)"\s*[,}]/.exec(prefix)?.[1] !== TOKEN) return sock.destroy()
        sock.authenticated = true
      }
      if (size > buffer.length) {
        const next = Buffer.allocUnsafe(Math.min(lineLimit, Math.max(size, buffer.length * 2)))
        buffer.copy(next, 0, 0, bytes)
        buffer = next
      }
      part.copy(buffer, bytes)
      bytes = size
      if (end < 0) return
      const line = buffer.toString('utf8', 0, size).trim()
      if (line) handleLine(sock, line)
      bytes = 0
      buffer = Buffer.alloc(0)
      start = end + 1
    }
  })
  sock.on('error', () => {})
}

function probeUnixSocket(sockPath) {
  return new Promise((resolve) => {
    const s = net.connect(sockPath)
    let settled = false
    const done = (alive) => {
      if (settled) return
      settled = true
      try { s.destroy() } catch {}
      resolve(alive)
    }
    s.setTimeout(500, () => done(false))
    s.on('connect', () => done(true))
    s.on('error', () => done(false))
  })
}

let primaryServer = null
let ownHostSock = null
let hostPublished = false
let claimingPrimary = false
let yieldedExplicitToken = null

function isOwnUnixPrimarySock() {
  if (WIN || !ownSock) return false
  try {
    const st = fs.lstatSync(SOCK)
    return st.dev === ownSock.dev && st.ino === ownSock.ino
  } catch { return false }
}

async function maybeReconcilePrimary() {
  if (draining || claimingPrimary) return
  if (isPrimary) {
    if (await hasVerifiedExplicitTokenOwner()) {
      isPrimary = false
      ownsToken = false
      writeRegistry()
      log('显式共享 token 已由其他存活宿主持有，降级为非主宿主')
      return
    }
    if (!WIN && !isCurrentHost()) {
      isPrimary = false
      ownsToken = false
      published = false
      ownSock = null
      try { primaryServer?.close() } catch {}
      primaryServer = null
      log('主入口已被其他宿主接管，降级为非主宿主')
    } else if (WIN) {
      let cur = null
      try { cur = fs.readFileSync(TOKEN_FILE, 'utf8') } catch {}
      const lines = cur ? cur.split('\n').map((s) => s.trim()) : []
      if (lines[0] && lines[0] !== TOKEN && lines[1] && lines[1] !== SOCK && await probeUnixSocket(lines[1])) {
        isPrimary = false
        ownsToken = false
        writeRegistry()
        log('共享 token 已被其他存活宿主占用，降级为非主宿主')
      }
    }
    return
  }
  if (await hasAliveSiblingPrimary() || await hasVerifiedExplicitTokenOwner()) return
  if (EXPLICIT_TOKEN && yieldedExplicitToken) {
    let curLine = null
    let fresh = false
    try {
      curLine = fs.readFileSync(TOKEN_FILE, 'utf8').split('\n')[0]?.trim() || null
      const tst = fs.statSync(TOKEN_FILE)
      fresh = Date.now() - tst.mtimeMs < Math.max(HEAL_MS * 2.5, 1500)
    } catch {}
    if (curLine && curLine === yieldedExplicitToken && fresh) return
    yieldedExplicitToken = null
  }
  if (!WIN) {
    if (primaryServer && isOwnUnixPrimarySock()) {
      try {
        isPrimary = true
        ownsToken = true
        published = true
        writeToken()
        writeRegistry()
        log(`显式共享 token 原主已退出，恢复主宿主 ${SOCK}`)
      } catch (e) {
        isPrimary = false
        ownsToken = false
        log('恢复主宿主写 token 失败:', String(e))
      }
      return
    }
    const existing = fs.lstatSync(SOCK, { throwIfNoEntry: false })
    if (existing && existing.isSocket() && await probeUnixSocket(SOCK)) return
    claimingPrimary = true
    claimPrimaryUnix(false)
    return
  }
  let curPipe = null
  try { curPipe = fs.readFileSync(TOKEN_FILE, 'utf8').split('\n')[1]?.trim() || null } catch {}
  if (await hasAliveSiblingPrimary(curPipe) || (curPipe && curPipe !== SOCK && await probeUnixSocket(curPipe))) return
  try {
    isPrimary = true
    ownsToken = true
    writeToken()
    writeRegistry()
    log('主宿主已退出，自动补位接管主入口')
  } catch (e) {
    isPrimary = false
    ownsToken = false
    log('补位写 token 失败:', String(e))
  }
}

function finishStartup() {
  writeRegistry()
  cleanupDeadHosts()
  log(`监听 ${HOST_SOCK}${isPrimary && !WIN ? ` + 主入口 ${SOCK}` : ''}（pid ${process.pid}, primary=${isPrimary}, standalone=${STANDALONE}）`)
  setInterval(healFiles, HEAL_MS).unref()
  setInterval(() => {
    if (draining) return
    cleanupDeadHosts()
    maybeReconcilePrimary().finally(() => {
      if (!draining) writeRegistry()
    })
  }, HEARTBEAT_MS).unref()
}

function claimPrimaryUnix(initial = true) {
  try { fs.unlinkSync(BIND_PATH) } catch {}
  const srv = net.createServer(onClientConnection)
  srv.on('error', (e) => {
    claimingPrimary = false
    log('主入口 socket 服务出错:', String(e))
    if (initial) shutdown(1)
  })
  srv.listen(BIND_PATH, () => {
    try {
      fs.chmodSync(BIND_PATH, 0o600)
      const st = fs.lstatSync(BIND_PATH)
      ownSock = { dev: st.dev, ino: st.ino }
      fs.renameSync(BIND_PATH, SOCK)
      published = true
      isPrimary = true
      ownsToken = true
      writeToken()
    } catch (e) {
      claimingPrimary = false
      log('放主入口 socket 失败:', String(e))
      try { srv.close() } catch {}
      if (initial) return shutdown(1)
      return
    }
    claimingPrimary = false
    primaryServer = srv
    if (initial) finishStartup()
    else {
      writeRegistry()
      log(`主宿主已退出，自动补位接管主入口 ${SOCK}`)
    }
  })
}

function startServer() {
  if (!WIN) { try { fs.unlinkSync(HOST_BIND_PATH) } catch {} }

  const srv = net.createServer(onClientConnection)
  srv.on('error', (e) => { log('socket 服务出错:', String(e)); shutdown(1) })
  srv.listen(HOST_BIND_PATH, async () => {
    if (!WIN) {
      try {
        fs.chmodSync(HOST_BIND_PATH, 0o600)
        const st = fs.lstatSync(HOST_BIND_PATH)
        ownHostSock = { dev: st.dev, ino: st.ino }
        fs.renameSync(HOST_BIND_PATH, HOST_SOCK)
        hostPublished = true
      } catch (e) { log('放独立 socket 失败:', String(e)); return shutdown(1) }
      listening = true
      if (await hasAliveSiblingPrimary() || await hasVerifiedExplicitTokenOwner()) {
        isPrimary = false
        ownsToken = false
        return finishStartup()
      }
      const existing = fs.lstatSync(SOCK, { throwIfNoEntry: false })
      if (!existing || !existing.isSocket()) return claimPrimaryUnix()
      const alive = await probeUnixSocket(SOCK)
      if (alive) {
        isPrimary = false
        ownsToken = false
        return finishStartup()
      }
      return claimPrimaryUnix()
    }
    listening = true
    let curPipe = null
    try { curPipe = fs.readFileSync(TOKEN_FILE, 'utf8').split('\n')[1]?.trim() || null } catch {}
    const pipeAlive = Boolean(curPipe && curPipe !== SOCK && await probeUnixSocket(curPipe))
    if (await hasAliveSiblingPrimary(curPipe) || pipeAlive || await hasVerifiedExplicitTokenOwner()) {
      isPrimary = false
      ownsToken = false
    } else {
      isPrimary = true
      ownsToken = true
      try { writeToken() } catch (e) { recordLaunchError(`写 token 失败: ${e.message}`); log('写 token 失败:', String(e)); return shutdown(1) }
    }
    finishStartup()
  })

  return srv
}

/**
 * 系统会清临时目录：macOS 每天 0 点的 tmp_cleaner 删掉 /tmp 里 3 天没读过的文件，Windows 的存储感知也会清 %TEMP%。
 * token 文件没了宿主还活着，插件和 cb 只会报「token 不匹配」，一直到 Chrome 重启才好（实测：Chrome 开了 5 天，第 4 天 0 点起就连不上）。
 * 所以定时看一眼：客户端正连着的宿主（见 isCurrentHost）发现 token 文件没了、或者不是自己的，就写成自己的；
 * 别的宿主一概不动它，所以几个宿主同时在（两个 Chrome 资料、Chrome + Edge）也不会互相抢，最多一轮就对上。
 * 连 socket 文件都没了（整个目录被清掉）就等手上的调用回完再退出 —— 扩展会马上重新拉起一个宿主，socket 和 token 都是新的。
 */
const HEAL_MS = Number(process.env.DSH_BRIDGE_HEAL_MS || 60_000)
const DRAIN_MS = Number(process.env.DSH_BRIDGE_DRAIN_MS || 120_000)
let ownsToken = true   // 上次看到的 token 文件是不是自己写的
let draining = false

/**
 * 客户端现在连的是不是自己（同一时刻只有一个宿主是）。Unix：socket 文件还是自己建的那个（后来的宿主会删掉它换成自己的）。
 * Windows：每个宿主有自己的管道，客户端按 token 文件里写的管道去连；约定同一个 token 文件的宿主里最晚起来的那个算数，
 * 管道名里带着启动时刻，列一下 \\.\pipe\ 就知道。
 */
function isCurrentHost() {
  if (!isPrimary) return false
  if (!WIN) {
    try {
      const st = fs.lstatSync(SOCK)
      return !!ownSock && st.dev === ownSock.dev && st.ino === ownSock.ino
    } catch { return false }
  }
  return true
}

let sockGone = false
function healFiles() {
  if (draining || sockGone) return
  if (!STANDALONE) {
    try {
      if (hostHash() !== HOST_HASH) { log('宿主文件已升级，排空后退出'); return drainThenExit() }
    } catch (e) { log('读取宿主文件失败:', String(e)) }
  }
  if (!WIN) {
    const missingHost = hostPublished && !fs.existsSync(HOST_SOCK)
    const missingPrimary = isPrimary && published && !fs.existsSync(SOCK)
    if (missingHost || missingPrimary) {
      // 隔一秒再看一眼：别的宿主退出时会把 socket 挪开一瞬间（见 shutdown），别被这一下骗了
      sockGone = true
      setTimeout(() => {
        sockGone = false
        if ((!missingHost || fs.existsSync(HOST_SOCK)) && (!missingPrimary || fs.existsSync(SOCK))) return
        log('socket 文件被删了（系统清理临时目录？）')
        if (!STANDALONE) drainThenExit()   // 扩展那边断开就会重连、拉起新宿主
      }, 1000).unref()
      return
    }
  }
  if (!fs.existsSync(REGISTRY_FILE)) writeRegistry()
  if (!isPrimary) {
    maybeReconcilePrimary().catch(() => {})
    return
  }
  let cur = null
  try {
    cur = fs.readFileSync(TOKEN_FILE, 'utf8')
  } catch (e) {
    if (e.code !== 'ENOENT') return
  }
  if (cur !== null) ownsToken = cur.split('\n')[0] === TOKEN
  if (cur !== null && ownsToken) {
    // 顺手刷一下时间：清理程序按「多久没用」删，一直是新的就不会被删
    try { const now = new Date(); fs.utimesSync(TOKEN_FILE, now, now) } catch {}
    return
  }
  if (!isCurrentHost()) return
  const curToken = cur ? cur.split('\n')[0]?.trim() || null : null
  const otherPipe = WIN && cur ? cur.split('\n')[1]?.trim() || null : null
  if (EXPLICIT_TOKEN && curToken && curToken !== TOKEN) {
    hasVerifiedExplicitTokenOwner().then(async (verifiedOwner) => {
      if (draining || !isPrimary) return
      if (verifiedOwner || (WIN && otherPipe && otherPipe !== SOCK && await probeUnixSocket(otherPipe)) || await hasAliveSiblingPrimary(otherPipe)) {
        isPrimary = false
        ownsToken = false
        writeRegistry()
        log('显式共享 token 仍由其他存活宿主持有，降级为非主宿主')
        return
      }
      // Unix 上旧版（无 .owner）跨目录共享同一 DSH_BRIDGE_TOKEN 覆写了 token：若 .owner 仍写着自己，说明对方是不写 .owner 的旧宿主，让出主位避免 1↔2 互抢
      if (!WIN) {
        let selfOwner = false
        try {
          const own = JSON.parse(fs.readFileSync(TOKEN_OWNER_FILE, 'utf8'))
          selfOwner = Boolean(own && own.pid === process.pid && own.token === TOKEN)
        } catch {}
        if (selfOwner && /^[0-9a-f]{48}$/.test(curToken)) {
          yieldedExplicitToken = curToken
          isPrimary = false
          ownsToken = false
          try { fs.rmSync(TOKEN_OWNER_FILE, { force: true }) } catch {}
          writeRegistry()
          log('检测到旧版宿主跨目录共享同一 token，主动让出主位避免互抢')
          return
        }
      }
      try {
        privateDir(path.dirname(TOKEN_FILE))
        writeToken()
        ownsToken = true
        log('旧共享 token 持有者已退出，已改回当前主宿主')
      } catch (err) {
        log('写回 token 失败:', String(err))
      }
    })
    return
  }
  if (WIN && otherPipe && otherPipe !== SOCK) {
    probeUnixSocket(otherPipe).then(async (alive) => {
      if (draining || !isPrimary) return
      if (alive || await hasAliveSiblingPrimary(otherPipe)) {
        isPrimary = false
        ownsToken = false
        writeRegistry()
        log('共享 token 仍由其他存活宿主持有，降级为非主宿主')
        return
      }
      try {
        privateDir(path.dirname(TOKEN_FILE))
        writeToken()
        ownsToken = true
        log('旧 token 管道已失效，已改回当前主宿主')
      } catch (err) {
        log('写回 token 失败:', String(err))
      }
    })
    return
  }
  try {
    privateDir(path.dirname(TOKEN_FILE))
    writeToken()
    ownsToken = true
    log(cur === null ? 'token 文件被删了（系统清理临时目录？），已写回' : 'token 文件不是自己的（几个宿主同时起来？），已改回')
  } catch (err) {
    log('写回 token 失败:', String(err))
  }
}

/**
 * 等已经转给扩展、还没回话的调用回完、回话也送到客户端了再退（最多 DRAIN_MS）：直接退的话客户端只看到连接断了，
 * 操作其实可能已经做了，模型一重试就做两遍。等不到的明确告诉它「结果未知」。这期间新来的操作不转，回「没执行」。
 */
function drainThenExit() {
  draining = true
  const until = Date.now() + DRAIN_MS
  const tick = () => {
    if ((waiting.size || writing) && Date.now() < until) return setTimeout(tick, 200)
    for (const w of waiting.values()) {
      clearTimeout(w.timer)
      reply(w.sock, { id: w.cid, ok: false, error: '宿主要重启，这次操作做没做成不确定：先看看页面现在的样子，再决定要不要重做' })
    }
    waiting.clear()
    const flushBy = Date.now() + 5000
    const flush = () => (writing && Date.now() < flushBy ? setTimeout(flush, 100) : shutdown(0))
    flush()
  }
  tick()
}

let server = null
/** 自己建的那个 socket 文件（dev+inode）：退出时只删它，别把后来接管的新宿主的 socket 删了 */
let ownSock = null
let published = false   // 已经改名成公开路径了（没成功的话公开路径上的东西跟自己无关，退出时别碰）
let cleanedUp = false

function cleanupOwnFiles() {
  if (cleanedUp) return
  cleanedUp = true
  // 不调 server.close()：Node 关 Unix socket 服务时会按路径无条件 unlink（实测），
  // 正好会删掉后来接管的新宿主的 socket。反正马上退出，fd 由系统回收。
  try { fs.rmSync(REGISTRY_FILE, { force: true }) } catch {}
  if (EXPLICIT_TOKEN && isPrimary) {
    try {
      const owner = JSON.parse(fs.readFileSync(TOKEN_OWNER_FILE, 'utf8'))
      if (owner && owner.pid === process.pid) fs.rmSync(TOKEN_OWNER_FILE, { force: true })
    } catch {}
  }
  try {
    if (WIN) {
      // 命名管道随进程消失；token 文件还指着自己的管道就删掉，免得客户端连一个不存在的管道
      if (isPrimary && fs.readFileSync(TOKEN_FILE, 'utf8').split('\n')[1]?.trim() === SOCK) fs.unlinkSync(TOKEN_FILE)
    } else {
      try { fs.unlinkSync(HOST_BIND_PATH) } catch {}
      if (hostPublished) {
        try {
          const hst = fs.lstatSync(HOST_SOCK)
          if (ownHostSock && hst.dev === ownHostSock.dev && hst.ino === ownHostSock.ino) fs.unlinkSync(HOST_SOCK)
        } catch {}
      }
      try { fs.unlinkSync(BIND_PATH) } catch {}   // 还没来得及改名就退了
      // 只删自己的 socket 文件：先原子挪到自己的临时名再看是谁的（先看再删的话，中间新宿主刚好换上来就会删错）。
      // 挪下来的是新宿主的就放回去（link 不覆盖：放回之前又来了更新的，就不用放了）
      if (published) {
        fs.renameSync(SOCK, BIND_PATH)
        const st = fs.lstatSync(BIND_PATH)
        if (st.dev !== ownSock.dev || st.ino !== ownSock.ino) {
          try {
            fs.linkSync(BIND_PATH, SOCK)
          } catch (e) {
            // 放不回去（不是因为已经有更新的了）：改名挪回去，挪不回也别删，那是别人的
            if (e.code !== 'EEXIST') { try { fs.renameSync(BIND_PATH, SOCK) } catch {} ; return }
          }
        }
        fs.unlinkSync(BIND_PATH)
      }
    }
  } catch {}
}

function shutdown(code) {
  cleanupOwnFiles()
  process.exit(code)
}

const socketLimit = process.platform === 'darwin' ? 103 : 107
if (!WIN && [BIND_PATH, SOCK, HOST_BIND_PATH, HOST_SOCK].some((p) => Buffer.byteLength(p) > socketLimit)) {
  process.stderr.write(`Unix socket 路径超过 ${socketLimit} 字节，请缩短 DSH_BRIDGE_DIR 或 DSH_BRIDGE_SOCK\n`)
  process.exit(1)
}
server = startServer()
process.on('SIGTERM', () => shutdown(0))
process.on('SIGINT', () => shutdown(0))
process.on('SIGHUP', () => shutdown(0))
process.on('exit', cleanupOwnFiles)
log('宿主启动', { STANDALONE, node: process.version })

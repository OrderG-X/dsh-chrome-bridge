const HOST_NAME = 'com.dsh.bridge'
const CDP_VERSION = '1.3'
const RECONNECT_MS = 800
const RECONNECT_MAX_MS = 30_000   // 宿主一直起不来（Node 没了、注册文件坏了）时，重连间隔指数退避到这里封顶
const CHUNK_CHARS = 200 * 1024 // 单条 native 消息正文上限（保守取值）

const CHOOSER_TTL_MS = 10 * 60_000
const CHOOSER_SKIP_MS = 5 * 60_000
const CHOOSER_WAIT_MS = 100

const NET_MAX = 400

const MAX_INBOX_BYTES = 64 * 1024 * 1024

const TAKEOVER_OPS = new Set(['click', 'clickEl', 'clickText', 'type', 'key', 'select', 'hover', 'scroll', 'clickAndDownload', 'act', 'dragGesture'])
const HANDOFF_LOCKED = new Set([...TAKEOVER_OPS, 'upload', 'focus', 'nav', 'historyNav', 'eval', 'cdp', 'dialog'])

const QUEUED = new Set([...TAKEOVER_OPS, 'focus', 'upload', 'nav', 'historyNav', 'cursor'])
const OPEN_TRACKED = new Set(['click', 'clickEl', 'clickText', 'key', 'nav', 'act'])

const PAUSE_ALLOWED = new Set(['version', 'reload', 'ping', 'logs', 'diagnostics', 'detach', 'panel'])
const PAUSED_MSG = '用户在 DSH Bridge 弹窗里暂停了浏览器控制——请用户点开扩展图标、打开「允许 DSH 控制」后再试'

/** 碰到扩展页面也允许的：只是松手 / 关掉，不往里注入、不发输入 */
const OWN_PAGE_OK = new Set(['detach', 'close'])

/** 不算「动作」的内部操作（版本检查、焦点模拟、光标跟随……） */
const QUIET_OPS = new Set(['version', 'reload', 'ping', 'logs', 'diagnostics', 'panel'])
const QUIET_CDP = new Set(['Emulation.setFocusEmulationEnabled', 'Page.getNavigationHistory'])

const ACTIVITY_MAX = 80

const DETACH_IDLE_MS = 300_000

function freshState() {
  return {
    port: null,
    connecting: false,
    retryMs: RECONNECT_MS,

    /** 已 attach CDP 的 tabId */
    attached: new Set(),
    /** 正在等待 loadEventFired 的 tabId → Set<entry> */
    loadWaiters: new Map(),
    /** 分片接收缓冲：id → { parts, received, bytes, at } */
    inbox: new Map(),
    /** SW 日志环（CLI 可读，免得去 chrome://extensions 开控制台） */
    LOG: [],
    CONSOLE: [],
    /** 被 alert/confirm 挡住的标签页：tabId → {type, message} */
    dialogs: new Map(),
    /**
     * 模型点了「上传」之类的按钮、页面要选文件：tabId → {id, owner, mode, backendNodeId, frameId, at, ready, doc, folder}。
     * 那一下的系统选文件窗口已经拦下（不弹出来，DSH 也点不动它）；点击回话把 id 交给插件，
     * 插件 upload 不给选择器时带着这个 id 来，文件就塞给这个框（只认点它的那个请求拿到的 id）。
     * id 是随机串：扩展重载后从头来也不会和插件手里的旧 id 撞上。
     */
    choosers: new Map(),
    /** 正在拦截的标签页：只在插件明确要求的那一下点击 / 按键里开，结束就关（用户自己点上传照常弹窗口） */
    chooserArmed: new Set(),
    /** 正开着拦截的那个请求：tabId → 随机串。拦下的框记在它名下，同一标签页的别的请求拿不到 */
    chooserOwner: new Map(),
    /** 同一标签页带拦截的点击 / 按键排队一个个来：两个会话同时点，不会把一个框算到两个请求头上 */
    chooserLocks: new Map(),
    /** 网页用的是拦不下来的那种选文件窗口（showOpenFilePicker 之类，拦了只会把它取消）：tabId → 时刻，这之后一阵不再拦 */
    chooserSkip: new Map(),
    /** 网络请求环形缓冲（Network 域在 attach 时就 enable 了） */
    NET: [],
    netPending: new Map(),
    netChanged: new Map(),
    disconnectReason: null,
    disconnectError: null,
    inboxSweep: undefined,

    agentInputUntil: new Map(),
    agentInputKindUntil: new Map(),
    agentInputEvents: new Map(),
    pageAgentUntil: new Map(),
    postReleaseAt: new Map(),
    controlEpoch: new Map(),
    releaseAllEpoch: 0,
    releasing: new Set(),
    attachSeq: new Map(),
    userTakeover: new Map(),

    tabQueues: new Map(),
    tabSessions: new Map(),
    /** 最近观测到的标签页主帧网址（供事件采集、Mock 与录屏同步核验来源） */
    tabUrl: new Map(),
    frameGeneration: new Map(),
    mainNavGeneration: new Map(),
    /** ops.open(wait!=none) 兜底记录的合成 about:blank 历史条目 id（若 resetNavigationHistory 跳过或失败，historyNav 仍禁止退回它） */
    syntheticBlankEntry: new Map(),
    mainDocuments: new Map(),
    frameSnapshots: new Map(),
    axRefs: new Map(),
    frameObservations: new Map(),
    /** tabId → { origin, expiresAt, values: Set<string> }：短期保留最近敏感输入以覆盖提交后的自动快照 */
    recentSecrets: new Map(),
    /** tabId → { origin, docId }：闭合扫描未核验标记（独立绑定文档，不随 15 秒或 URL 哈希清除） */
    unverifiedClosedDocs: new Map(),
    /** token → { owner, tabId, origin, rules, timer, dispose }：动作令牌专属的同源回看脱敏匹配器 */
    actionSecrets: new Map(),

    /** 宿主自报的状态（pid、socket 是否在听、最近一次被调用） */
    hostInfo: null,
    /** 用户在弹窗里按了暂停：除了这几个，其它操作一律拒绝 */
    paused: false,
    pauseReason: null,
    activeHandoff: null,

    /** 用户在弹窗里关了「页面里显示光标」：真实点击照做，只是不画那只蓝色光标 */
    showCursor: true,
    cursorPace: 'fast',
    lastCursorPace: 'fast',
    cursorPrefsWrite: Promise.resolve(),
    /** 用户关了「在单独窗口里干活」：新开的页回到用户当前窗口（后台标签页，不抢焦点） */
    ownWindow: true,

    /** 会话 key → { key, kind, session, pid, first, last, ops, errors, tabs:Set } */
    SESSIONS: new Map(),
    /** 最近动作：DSH 的一次工具调用算一条（同一个 callId 的多个 op 合并），cb 命令行一个 op 一条 */
    ACTIVITY: [],

    // 标签页最后被用到的时间 —— 空闲了就断开，别让 Chrome 一直挂着"正在调试"提示条
    lastUsed: new Map(),

    groupedTabs: new Map(), // tabId -> groupId（只记我们自己建的组）
    tabEpoch: new Map(), // tabId -> 递增序号，用来发现"mark 与 unmark 撞车"

    sessionColors: new Map(),
    sessionTitles: new Map(), // 会话 key -> 会话标题（标签组名、弹窗里显示）
    groupQueues: new Map(),
    groupRecords: new Map(), // groupId -> { key 会话, title 上次写的组名, color, join 能不能往里加 }：只记我们自己建 / 认领的组
    restoreUntil: 0, // 在这之前，可能还有上次的标签组被浏览器恢复出来
    groupTraces: new Map(), // groupId -> { mark 组名指纹, urls 成员网址指纹 }：存在硬盘上，扩展重载 / 浏览器重启后认组用
    titleQueues: new Map(),

    agentWindows: { normal: null, incognito: null },
    /** DSH 在干活窗口里开的标签页：用户自己拖进来的页不算，不能把它切走 */
    agentTabs: new Set(),
    freshTabs: new Map(), // tabId -> { wid, at }：DSH 刚开、还没进过组的标签页，头一次可以归到会话的组里

    /** 开页排队：两个会话同时开页时，后来的等前一个开完（窗口建好了）再往里加，不另开第二个窗口 */
    agentWindowQueue: Promise.resolve(),

    ensureInflight: new Map(),

    /** 等 Page.fileChooserOpened 的：tabId → Set<entry> */
    chooserWaiters: new Map(),

    // 正在执行的 CDP 调用计数：空闲断开不能把"正干着活"的标签页掐了
    inflight: new Map(),

    /** 页内光标：注入过一次就记住，导航后失效要重注；位置按标签页记着，换了页面从原处接着出现 */
    cursorReady: new Set(),
    cursorPos: new Map(),
    cursorInjectSeq: new Map(),

    activeDownload: null,
    protectedListEpoch: 0,

    recentTabs: new Map(),
    prefsReady: null,
    groupsReady: null,
    agentWindowReady: null,
    startupReady: null,
    ops: null,
    UI_LANG: 'en',
    helloMetadata: {},
    cdpEvents: new Set(),
    tabAttached: new Set(),
    tabDetached: new Set(),
    keepAlive: new Set(),
    tabCreated: new Set(),
    tabUpdated: new Set(),
    preHooks: new Set(),
  }
}

const S = freshState()
function resetState() {
  clearTimeout(S.inboxSweep)
  Object.assign(S, freshState())
}

export {
  HOST_NAME, CDP_VERSION, RECONNECT_MS, RECONNECT_MAX_MS, CHUNK_CHARS, CHOOSER_TTL_MS,
  CHOOSER_SKIP_MS, CHOOSER_WAIT_MS, NET_MAX, MAX_INBOX_BYTES, TAKEOVER_OPS, HANDOFF_LOCKED,
  QUEUED, OPEN_TRACKED, PAUSE_ALLOWED, PAUSED_MSG, OWN_PAGE_OK, QUIET_OPS, QUIET_CDP,
  ACTIVITY_MAX, DETACH_IDLE_MS, S, resetState,
}

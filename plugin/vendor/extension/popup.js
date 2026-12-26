/**
 * DSH Bridge 弹窗：连没连上、哪些会话在用、动了哪些标签页、最近做了什么。
 * 数据全在 background.js 里（buildState），这里每秒拉一次。
 * 状态卡和开关是固定骨架、只改文字和 class（整块重画会让呼吸灯、流动线、开关动画每秒从头播）；
 * 会话和动作列表分「结构」和「跳动的小字」两层：每秒都在变的倒计时、几秒前、次数、耗时只改那几个小节点，
 * 结构真变了才重画 —— 不然「放开」「切过去」按钮会在按下和松开之间被换掉，点了没反应。
 */

const $ = (id) => document.getElementById(id)

const svg = (body, view = '0 0 16 16', attrs = 'fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"') =>
  `<svg viewBox="${view}" ${attrs}>${body}</svg>`

const ICON = {
  check: svg('<path d="M3.6 8.4l2.9 2.9 5.9-6.4"/>', '0 0 16 16', 'fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"'),
  pause: svg('<rect x="4.2" y="3.5" width="2.6" height="9" rx="1"/><rect x="9.2" y="3.5" width="2.6" height="9" rx="1"/>', '0 0 16 16', 'fill="currentColor"'),
  bang: svg('<path d="M8 3.6v5.6"/><path d="M8 12.2v.1"/>', '0 0 16 16', 'fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"'),
  dots: svg('<circle cx="4" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="12" cy="8" r="1.3"/>', '0 0 16 16', 'fill="currentColor"'),
  open: svg('<path d="M6 3.5h6.5V10"/><path d="M12.5 3.5 4 12"/>'),
  release: svg('<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>'),
  x: svg('<path d="M5 5l6 6M11 5l-6 6"/>', '0 0 16 16', 'fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"'),
  person: svg('<circle cx="8" cy="5.4" r="2.4"/><path d="M3.6 13.2c.6-2.4 2.3-3.7 4.4-3.7s3.8 1.3 4.4 3.7"/>', '0 0 16 16', 'fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"'),
  bubble: svg('<path d="M3 11.5V6.2a3.2 3.2 0 0 1 3.2-3.2h3.6A3.2 3.2 0 0 1 13 6.2v1.6a3.2 3.2 0 0 1-3.2 3.2H6l-3 2.5z"/><path d="M6.2 7.2h.01M9.8 7.2h.01"/>', '0 0 16 16', 'fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"'),
  term: svg('<path d="M3.5 5l3 3-3 3"/><path d="M8.5 11.5h4"/>', '0 0 16 16', 'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"'),
  question: svg('<path d="M5.8 6a2.3 2.3 0 1 1 3.3 2c-.7.4-1.1.9-1.1 1.7"/><path d="M8 12.3v.1"/>', '0 0 16 16', 'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"'),
  globe: svg('<circle cx="8" cy="8" r="6"/><path d="M2 8h12M8 2c1.8 2 1.8 10 0 12M8 2c-1.8 2-1.8 10 0 12"/>', '0 0 16 16', 'fill="none" stroke="currentColor" stroke-width="1.3"'),
  cursor: svg('<path fill="currentColor" d="M5 3.4v15.4c0 .75.9 1.12 1.42.58l3.6-3.76 2.9 5.94c.24.48.82.68 1.3.45l1.9-.92c.48-.23.68-.8.45-1.28l-2.88-5.9 5.2-.18c.77-.03 1.13-.97.56-1.5L6.64 2.7C6.08 2.18 5 2.6 5 3.4z"/>', '0 0 24 24', ''),
  stop: svg('<rect x="4" y="4" width="8" height="8" rx="1.8"/>', '0 0 16 16', 'fill="currentColor"'),
  copy: svg('<rect x="5.5" y="5.5" width="8" height="8.5" rx="2"/><path d="M10.5 5.5V4a2 2 0 0 0-2-2H4.5a2 2 0 0 0-2 2v5a2 2 0 0 0 2 2h1"/>', '0 0 16 16', 'fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"'),
  shield: svg('<path d="M8 1.8 2.9 3.7v3.9c0 3.1 2.1 5.6 5.1 6.6 3-1 5.1-3.5 5.1-6.6V3.7z"/><path d="M8 5.6v4.2M5.9 7.7h4.2"/>'),
}

// ── 文字：按 Chrome 的界面语言选 中 / 英 / 俄（zh* → 中文，ru* → 俄文，其它 → 英文）──────────
// 值是字符串（%n、%a 之类单个字母的占位符会被替换）或函数。三份的键要一致（scratch/test-ui-i18n.mjs 会查）。

const plural = {
  zh: (n, w) => w,
  en: (n, [one, many]) => (n === 1 ? one : many),
  ru: (n, [one, few, many]) => {
    const a = n % 10, b = n % 100
    return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many
  },
}

const I18N = {
  zh: {
    tagline: '让 DSH 用你的 Chrome 干活',
    checking: '正在检查…',
    reconnect: '重新连接',
    nodeHost: '本机程序',
    pause: '允许 DSH 控制浏览器',
    pauseHint: '关掉后，DSH 碰不了浏览器',
    cursor: '页面里显示 DSH 光标',
    paceFast: '极速', paceSmooth: '流畅', paceOff: '关闭',
    cursorHint: '流畅模式会等光标到位再点击',
    window: '新页开在单独窗口',
    windowHint: '关掉就开在你当前窗口的后台',
    files: '上传文件',
    filesHint: '先打开「允许访问文件网址」',
    filesGo: '去打开',
    sessions: '正在用浏览器的对话',
    activity: '最近操作',
    releaseAll: '全部放开',
    copyReport: '复制问题报告',
    extReady: '已就绪',
    hostOk: '正常',
    hostUp: '已运行 %t',
    hostOff: '没连上',
    hostNotReady: '没准备好',
    hostLinked: '已连接',
    dshUsed: '%a用过',
    dshLinked: '已连上',
    dshWait: '等它来用',
    hostCrashed: '异常退出',
    hostDenied: '没放行',
    offTitle: '还没连上 DSH',
    offSub: 'DSH 现在用不了浏览器',
    offStep1: '在 DSH 的「插件」页搜这个包名，装上',
    offStep2: '重启 DSH',
    offStep3: '点右上角的 ↻ 重新连接',
    offMore: '还不行？在 DSH 里让它用一下浏览器，它会告诉你差哪一步。',
    copyPkg: '复制包名',
    pkgCopied: '包名已复制，去 DSH 的「插件」页粘贴搜索',
    exitedSub: '本机程序异常退出了',
    exitedExplain: '重启 DSH，再点右上角的 ↻。还不行就复制问题报告发给开发者。',
    deniedSub: '本机程序没放行这个扩展',
    deniedExplain: '多半是 DSH 里的插件旧了：在「插件」页把它更新到最新版，重启 DSH，再点右上角的 ↻。',
    pausedTitle: '已暂停',
    pausedSub: 'DSH 现在碰不了你的浏览器',
    pausedCanceledSub: '你点了 Chrome 调试条上的「取消」，已自动暂停',
    pausedShortcutSub: '你按了 %k，DSH 停下了',
    pausedStopSub: '你点了「停止 DSH」',
    pausedPanelSub: '在 DSH 设置页里关掉的',
    pausedResume: '标签页都已放开。需要恢复时，打开下方「允许 DSH 控制浏览器」开关。',
    stopDsh: '停止 DSH',
    stopTip: '马上停下，放开所有标签页',
    stoppedToast: '已停止：DSH 放开了所有标签页',
    failedToast: '没成功：%e',
    handoffTitle: '轮到你了',
    handoffSub: 'DSH 停下来等你在页面里处理',
    handoffAsk: 'DSH 需要你在页面里操作一下',
    handoffDone: '我已完成，交回给 DSH',
    handedBack: '已交回，DSH 接着干',
    handoffExpired: '这次接手已经结束或换了一个，看看最新状态',
    onTitle: '已连接',
    onSub: '正在控制 %n 个标签页',
    idleSub: '待命中，没在控制标签页',
    noReply: '扩展没响应',
    noReplySub: '到 chrome://extensions 里把 DSH Bridge 关掉再打开',
    tabDialog: '被弹窗挡住了',
    tabReleased: '已放开',
    tabBusy: '操作中',
    tabIdle: '空闲 · %t后自动放开',
    tabIdleNow: '空闲 · 马上自动放开',
    showTab: '切过去看看',
    releaseTab: '放开：不再控制，标签页留着',
    untitled: '（无标题）',
    cli: '命令行工具',
    unknown: '来源不明',
    unknownMeta: '正被控制，但不知道是哪个对话',
    conv: '对话 %i',
    dshApp: 'DSH 桌面端',
    ops: '%n 次操作',
    fails: '%n 次失败',
    tabsN: '%n 个标签页',
    noTabs: '没在控制标签页',
    emptyTitle: '还没有对话在用浏览器',
    emptySub: '在 DSH 里让它操作浏览器，这里会实时显示它在动哪些标签页。',
    showAll: '全部 %n',
    collapse: '收起',
    noActivity: '还没有操作',
    failed: '失败',
    reconnected: '已重新连接',
    stillOff: '还是没连上',
    released: '已放开，标签页还在',
    releasedAll: '全部放开了',
    copied: '问题报告已复制，可以直接发给开发者',
    noReport: '拿不到问题报告',
    copyFail: '复制失败，浏览器没给剪贴板权限',
    pausedToast: '已暂停：DSH 碰不了浏览器了',
    resumedToast: '已恢复：DSH 可以用浏览器了',
    cursorOn: '页面里会显示 DSH 的光标',
    cursorOff: '光标藏起来了，DSH 照常干活',
    windowOn: 'DSH 新开的页会放进一个单独窗口',
    windowOff: 'DSH 新开的页会开在你当前窗口的后台',
    settingFailed: '没改成，开关已退回原样：%e',
    agoNow: '刚刚',
    agoS: '%n 秒前', agoM: '%n 分钟前', agoH: '%n 小时前', agoD: '%n 天前',
    spanS: '%n 秒', spanM: '%n 分钟', spanH: '%n 小时',
    profileName: '这个 Chrome 的名字',
    profilePlaceholder: '比如：工作',
    profileSaved: '这个 Chrome 现在叫「%l」',
    profileCleared: '名字已清空',
    protectTitle: '受保护网站',
    protectEmpty: '加进来的网站，DSH 动手前都会先问你',
    protectCurrent: '保护当前网站（%h）',
    protectPlaceholder: '输入网址，回车添加',
    protectAdd: '添加',
    protectRemove: '不再保护 %h',
    protectAdded: '已保护 %h：DSH 动它前会先问你',
    protectExists: '%h 已经在清单里了',
    protectRemoved: '已不再保护 %h',
    protectInvalid: '看不懂这个网址，试试 bank.example.com 这样写',
    protectTooMany: '清单满了，先删掉几个',
    tool: {
      browser_tabs: '标签页', browser_read: '读页面', browser_click: '点击', browser_input: '输入',
      browser_nav: '跳转', browser_screenshot: '截图', browser_eval: '运行脚本', browser_wait: '等待',
      browser_dialog: '弹窗', browser_drag: '拖拽', browser_devtools: '开发者工具', browser_download: '下载',
      browser_fill: '填表', browser_handoff: '请你接手', browser_record: '录屏',
    },
    op: {
      tabs: '列标签页', open: '开标签页', close: '关标签页', activate: '切标签页', text: '读文字', html: '读网页源码',
      attr: '读属性', info: '页面信息', eval: '运行脚本', click: '点击', clickEl: '点击', clickText: '点击',
      type: '打字', key: '按键', select: '选下拉', upload: '传文件', focus: '聚焦', hover: '悬停', scroll: '滚动',
      nav: '跳转', historyNav: '后退/前进', shot: '截图', waitFor: '等元素', dialog: '处理弹窗', console: '看控制台', network: '看网络请求',
      cursor: '光标', attach: '开始控制', detach: '放开', screencast: '录屏', userRelease: '你放开了',
      'cdp:Input.dispatchMouseEvent': '鼠标', 'cdp:Page.captureScreenshot': '截图', 'cdp:Page.reload': '刷新',
      'cdp:Page.navigateToHistoryEntry': '后退/前进', 'cdp:Network.getResponseBody': '看返回内容',
      clickAndDownload: '点击下载', handoff: '请你接手', networkIdle: '等网络空闲', waitNewTab: '等新标签页', diagnostics: '问题报告',
      recordStart: '开始录屏', recordStop: '停止录屏', recordClip: '录一段', shotMarked: '标注截图',
      mockSet: '改接口返回', mockClear: '清除接口改写', harStart: '开始记录网络', harExport: '导出网络记录',
      frameSnapshot: '读内嵌页面', frameSetField: '在内嵌页面里填写', frameSelect: '在内嵌页面里选择',
    },
  },
  en: {
    tagline: 'Lets DSH work in your Chrome',
    checking: 'Checking…',
    reconnect: 'Reconnect',
    nodeHost: 'Local helper',
    pause: 'Let DSH control the browser',
    pauseHint: 'Off: DSH can\'t touch the browser',
    cursor: 'Show the DSH cursor',
    paceFast: 'Fast', paceSmooth: 'Smooth', paceOff: 'Off',
    cursorHint: 'Smooth waits for the cursor before clicking',
    window: 'New pages in a separate window',
    windowHint: 'Off: background tabs in your current window',
    files: 'File uploads',
    filesHint: 'Turn on "Allow access to file URLs" first',
    filesGo: 'Open',
    sessions: 'Conversations using the browser',
    activity: 'Recent actions',
    releaseAll: 'Release all',
    copyReport: 'Copy report',
    extReady: 'Ready',
    hostOk: 'Running',
    hostUp: 'Up for %t',
    hostOff: 'Not connected',
    hostNotReady: 'Not ready',
    hostLinked: 'Connected',
    dshUsed: 'Used %a',
    dshLinked: 'Linked',
    dshWait: 'Waiting',
    hostCrashed: 'Crashed',
    hostDenied: 'Blocked',
    offTitle: 'Not connected to DSH',
    offSub: 'DSH can\'t use the browser right now',
    offStep1: 'In DSH, search Plugins for this package and install it',
    offStep2: 'Restart DSH',
    offStep3: 'Click ↻ (Reconnect) at the top right',
    offMore: 'Still stuck? Ask DSH to use the browser and it will tell you which step is missing.',
    copyPkg: 'Copy name',
    pkgCopied: 'Package name copied; paste it into the DSH Plugins search',
    exitedSub: 'The local helper quit unexpectedly',
    exitedExplain: 'Restart DSH, then click ↻ at the top right. Still failing? Copy the report and send it to the developer.',
    deniedSub: 'The local helper doesn\'t allow this extension',
    deniedExplain: 'The DSH plugin is probably out of date: update it on the Plugins page, restart DSH, then click ↻ at the top right.',
    pausedTitle: 'Paused',
    pausedSub: 'DSH can\'t touch your browser right now',
    pausedCanceledSub: 'You clicked Cancel on Chrome\'s debugging bar, so control paused',
    pausedShortcutSub: 'You pressed %k; DSH stopped',
    pausedStopSub: 'You clicked "Stop DSH"',
    pausedPanelSub: 'Turned off from the DSH settings page',
    pausedResume: 'All tabs were released. To resume, turn on "Let DSH control the browser" below.',
    stopDsh: 'Stop DSH',
    stopTip: 'Stop now and release every tab',
    stoppedToast: 'Stopped: DSH released every tab',
    failedToast: 'That didn\'t work: %e',
    handoffTitle: 'Your turn',
    handoffSub: 'DSH is waiting for you to finish on the page',
    handoffAsk: 'DSH needs you to do something on the page',
    handoffDone: 'Done, hand back to DSH',
    handedBack: 'Handed back; DSH carries on',
    handoffExpired: 'That handover already ended or was replaced; check the latest status',
    onTitle: 'Connected',
    onSub: (v) => `Controlling ${v.n} ${plural.en(v.n, ['tab', 'tabs'])}`,
    idleSub: 'Standing by, no tabs under control',
    noReply: 'The extension isn\'t responding',
    noReplySub: 'Turn DSH Bridge off and on again in chrome://extensions',
    tabDialog: 'Blocked by a dialog',
    tabReleased: 'Released',
    tabBusy: 'Working',
    tabIdle: 'Idle · auto-release in %t',
    tabIdleNow: 'Idle · releasing now',
    showTab: 'Show this tab',
    releaseTab: 'Release: stop controlling it, keep the tab',
    untitled: '(untitled)',
    cli: 'Command-line tool',
    unknown: 'Unknown source',
    unknownMeta: 'Under control, but by which conversation is unknown',
    conv: 'Conversation %i',
    dshApp: 'DSH desktop',
    ops: (v) => `${v.n} ${plural.en(v.n, ['action', 'actions'])}`,
    fails: '%n failed',
    tabsN: (v) => `${v.n} ${plural.en(v.n, ['tab', 'tabs'])}`,
    noTabs: 'no tabs under control',
    emptyTitle: 'No conversation is using the browser',
    emptySub: 'Ask DSH to use the browser and you\'ll see here which tabs it is working in.',
    showAll: 'All %n',
    collapse: 'Less',
    noActivity: 'Nothing yet',
    failed: 'Failed',
    reconnected: 'Reconnected',
    stillOff: 'Still not connected',
    released: 'Released; the tab stays open',
    releasedAll: 'Released all tabs',
    copied: 'Report copied; paste it into your bug report',
    noReport: 'Couldn\'t build the report',
    copyFail: 'Copy failed: no clipboard permission',
    pausedToast: 'Paused: DSH can\'t touch the browser',
    resumedToast: 'Resumed: DSH can use the browser',
    cursorOn: 'The DSH cursor will show on pages',
    cursorOff: 'Cursor hidden; DSH keeps working',
    windowOn: 'New pages from DSH go into a separate window',
    windowOff: 'New pages from DSH open as background tabs here',
    settingFailed: 'Not changed; the switch went back: %e',
    agoNow: 'just now',
    agoS: '%ns ago', agoM: '%n min ago', agoH: '%n h ago', agoD: '%n d ago',
    spanS: '%ns', spanM: '%n min', spanH: '%n h',
    profileName: 'Name for this Chrome',
    profilePlaceholder: 'e.g. Work',
    profileSaved: 'This Chrome is now called "%l"',
    profileCleared: 'Name cleared',
    protectTitle: 'Protected sites',
    protectEmpty: 'DSH asks you before acting on sites you add here',
    protectCurrent: 'Protect this site (%h)',
    protectPlaceholder: 'Type a site, press Enter',
    protectAdd: 'Add',
    protectRemove: 'Stop protecting %h',
    protectAdded: 'Protected %h: DSH will ask you first',
    protectExists: '%h is already on the list',
    protectRemoved: 'No longer protecting %h',
    protectInvalid: 'Couldn\'t read that; try something like bank.example.com',
    protectTooMany: 'The list is full; remove a few first',
    tool: {
      browser_tabs: 'Tabs', browser_read: 'Read page', browser_click: 'Click', browser_input: 'Type',
      browser_nav: 'Navigate', browser_screenshot: 'Screenshot', browser_eval: 'Run script', browser_wait: 'Wait',
      browser_dialog: 'Dialog', browser_drag: 'Drag', browser_devtools: 'DevTools', browser_download: 'Download',
      browser_fill: 'Fill form', browser_handoff: 'Hand over to you', browser_record: 'Record',
    },
    op: {
      tabs: 'List tabs', open: 'Open tab', close: 'Close tab', activate: 'Switch tab', text: 'Read text', html: 'Read HTML',
      attr: 'Read attribute', info: 'Page info', eval: 'Run script', click: 'Click', clickEl: 'Click', clickText: 'Click',
      type: 'Type', key: 'Key press', select: 'Select', upload: 'Upload', focus: 'Focus', hover: 'Hover', scroll: 'Scroll',
      nav: 'Navigate', historyNav: 'Back/forward', shot: 'Screenshot', waitFor: 'Wait for element', dialog: 'Handle dialog', console: 'Console', network: 'Network',
      cursor: 'Cursor', attach: 'Take control', detach: 'Release', screencast: 'Record', userRelease: 'You released it',
      'cdp:Input.dispatchMouseEvent': 'Mouse', 'cdp:Page.captureScreenshot': 'Screenshot', 'cdp:Page.reload': 'Reload',
      'cdp:Page.navigateToHistoryEntry': 'Back/forward', 'cdp:Network.getResponseBody': 'Response body',
      clickAndDownload: 'Click & download', handoff: 'Hand over to you', networkIdle: 'Wait for network idle', waitNewTab: 'Wait for new tab', diagnostics: 'Diagnostics',
      recordStart: 'Start recording', recordStop: 'Stop recording', recordClip: 'Record a clip', shotMarked: 'Annotated screenshot',
      mockSet: 'Mock a response', mockClear: 'Clear mocks', harStart: 'Start network log', harExport: 'Export network log',
      frameSnapshot: 'Read embedded page', frameSetField: 'Fill in embedded page', frameSelect: 'Select in embedded page',
    },
  },
  ru: {
    tagline: 'DSH работает в вашем Chrome',
    checking: 'Проверка…',
    reconnect: 'Переподключить',
    nodeHost: 'Помощник',
    pause: 'Разрешить управлять браузером',
    pauseHint: 'Выкл.: DSH не может трогать браузер',
    cursor: 'Показывать курсор DSH',
    paceFast: 'Быстро', paceSmooth: 'Плавно', paceOff: 'Выкл.',
    cursorHint: 'В плавном режиме щелчок следует за курсором',
    window: 'Новые страницы в отдельном окне',
    windowHint: 'Выкл.: фоновые вкладки в текущем окне',
    files: 'Загрузка файлов',
    filesHint: 'Сначала включите «Разрешить открывать локальные файлы по ссылкам»',
    filesGo: 'Открыть',
    sessions: 'Диалоги, которые работают с браузером',
    activity: 'Последние действия',
    releaseAll: 'Отпустить все',
    copyReport: 'Копировать отчёт',
    extReady: 'Готово',
    hostOk: 'Работает',
    hostUp: 'Работает %t',
    hostOff: 'Нет связи',
    hostNotReady: 'Не готов',
    hostLinked: 'Подключён',
    dshUsed: '%a',
    dshLinked: 'На связи',
    dshWait: 'Ожидание',
    hostCrashed: 'Сбой',
    hostDenied: 'Запрещено',
    offTitle: 'Нет связи с DSH',
    offSub: 'Сейчас DSH не может работать с браузером',
    offStep1: 'В DSH найдите этот пакет на странице «Плагины» и установите',
    offStep2: 'Перезапустите DSH',
    offStep3: 'Нажмите ↻ («Переподключить») справа вверху',
    offMore: 'Не помогло? Попросите DSH открыть браузер — он скажет, чего не хватает.',
    copyPkg: 'Скопировать',
    pkgCopied: 'Имя пакета скопировано — вставьте его в поиск на странице «Плагины» в DSH',
    exitedSub: 'Помощник неожиданно завершился',
    exitedExplain: 'Перезапустите DSH и нажмите ↻ справа вверху. Не помогло — скопируйте отчёт и отправьте разработчику.',
    deniedSub: 'Помощник не допускает это расширение',
    deniedExplain: 'Скорее всего, плагин в DSH устарел: обновите его на странице «Плагины», перезапустите DSH и нажмите ↻ справа вверху.',
    pausedTitle: 'Пауза',
    pausedSub: 'Сейчас DSH не может трогать ваш браузер',
    pausedCanceledSub: 'Вы нажали «Отмена» на панели отладки Chrome — включена пауза',
    pausedShortcutSub: 'Вы нажали %k — DSH остановлен',
    pausedStopSub: 'Вы нажали «Остановить DSH»',
    pausedPanelSub: 'Выключено на странице настроек DSH',
    pausedResume: 'Все вкладки отпущены. Чтобы продолжить, включите «Разрешить управлять браузером» ниже.',
    stopDsh: 'Остановить DSH',
    stopTip: 'Сразу остановить и отпустить все вкладки',
    stoppedToast: 'Остановлено: DSH отпустил все вкладки',
    failedToast: 'Не получилось: %e',
    handoffTitle: 'Ваш ход',
    handoffSub: 'DSH ждёт, пока вы закончите на странице',
    handoffAsk: 'DSH нужно, чтобы вы что-то сделали на странице',
    handoffDone: 'Готово, вернуть DSH',
    handedBack: 'Передано обратно, DSH продолжает',
    handoffExpired: 'Эта передача уже завершена или заменена — проверьте текущее состояние',
    onTitle: 'Подключено',
    onSub: 'Вкладок под управлением: %n',
    idleSub: 'Ожидание, вкладок под управлением нет',
    noReply: 'Расширение не отвечает',
    noReplySub: 'Выключите и снова включите DSH Bridge в chrome://extensions',
    tabDialog: 'Мешает диалоговое окно',
    tabReleased: 'Отпущена',
    tabBusy: 'В работе',
    tabIdle: 'Простой · отпустит через %t',
    tabIdleNow: 'Простой · сейчас отпустит',
    showTab: 'Показать вкладку',
    releaseTab: 'Отпустить: перестать управлять, вкладка останется',
    untitled: '(без названия)',
    cli: 'Командная строка',
    unknown: 'Источник неизвестен',
    unknownMeta: 'Под управлением, но неизвестно, какого диалога',
    conv: 'Диалог %i',
    dshApp: 'DSH (приложение)',
    ops: 'действий: %n',
    fails: 'ошибок: %n',
    tabsN: 'вкладок: %n',
    noTabs: 'вкладок нет',
    emptyTitle: 'Пока ни один диалог не работает с браузером',
    emptySub: 'Попросите DSH поработать в браузере — здесь будет видно, какие вкладки он трогает.',
    showAll: 'Все %n',
    collapse: 'Свернуть',
    noActivity: 'Пока ничего',
    failed: 'Ошибка',
    reconnected: 'Переподключено',
    stillOff: 'Связи по-прежнему нет',
    released: 'Отпущено, вкладка осталась',
    releasedAll: 'Все вкладки отпущены',
    copied: 'Отчёт скопирован — вставьте его в сообщение об ошибке',
    noReport: 'Не удалось собрать отчёт',
    copyFail: 'Не удалось скопировать: нет доступа к буферу обмена',
    pausedToast: 'Пауза: DSH не может трогать браузер',
    resumedToast: 'Возобновлено: DSH может работать с браузером',
    cursorOn: 'Курсор DSH будет виден на страницах',
    cursorOff: 'Курсор скрыт, DSH продолжает работу',
    windowOn: 'Новые страницы DSH откроются в отдельном окне',
    windowOff: 'Новые страницы DSH откроются фоном в текущем окне',
    settingFailed: 'Не изменено, переключатель вернулся: %e',
    agoNow: 'только что',
    agoS: '%n сек. назад', agoM: '%n мин. назад', agoH: '%n ч. назад', agoD: '%n дн. назад',
    spanS: '%n сек.', spanM: '%n мин.', spanH: '%n ч.',
    profileName: 'Имя этого Chrome',
    profilePlaceholder: 'напр. Работа',
    profileSaved: 'Теперь этот Chrome называется «%l»',
    profileCleared: 'Имя очищено',
    protectTitle: 'Защищённые сайты',
    protectEmpty: 'Прежде чем действовать на этих сайтах, DSH спросит вас',
    protectCurrent: 'Защитить этот сайт (%h)',
    protectPlaceholder: 'Введите сайт и нажмите Enter',
    protectAdd: 'Добавить',
    protectRemove: 'Больше не защищать %h',
    protectAdded: '%h защищён: DSH сначала спросит вас',
    protectExists: '%h уже в списке',
    protectRemoved: '%h больше не защищён',
    protectInvalid: 'Не удалось разобрать адрес — попробуйте вида bank.example.com',
    protectTooMany: 'Список заполнен — сначала удалите несколько',
    tool: {
      browser_tabs: 'Вкладки', browser_read: 'Чтение', browser_click: 'Клик', browser_input: 'Ввод',
      browser_nav: 'Переход', browser_screenshot: 'Скриншот', browser_eval: 'Скрипт', browser_wait: 'Ожидание',
      browser_dialog: 'Диалог', browser_drag: 'Перетаскивание', browser_devtools: 'DevTools', browser_download: 'Загрузка',
      browser_fill: 'Заполнение формы', browser_handoff: 'Передача вам', browser_record: 'Запись экрана',
    },
    op: {
      tabs: 'Список вкладок', open: 'Открыть вкладку', close: 'Закрыть вкладку', activate: 'Переключить вкладку', text: 'Текст', html: 'HTML',
      attr: 'Атрибут', info: 'Сведения', eval: 'Скрипт', click: 'Клик', clickEl: 'Клик', clickText: 'Клик',
      type: 'Ввод', key: 'Клавиша', select: 'Выбор', upload: 'Файл', focus: 'Фокус', hover: 'Наведение', scroll: 'Прокрутка',
      nav: 'Переход', historyNav: 'Назад/вперёд', shot: 'Скриншот', waitFor: 'Ожидание элемента', dialog: 'Диалог', console: 'Консоль', network: 'Сеть',
      cursor: 'Курсор', attach: 'Начало управления', detach: 'Отпустить', screencast: 'Запись', userRelease: 'Вы отпустили',
      'cdp:Input.dispatchMouseEvent': 'Мышь', 'cdp:Page.captureScreenshot': 'Скриншот', 'cdp:Page.reload': 'Обновить',
      'cdp:Page.navigateToHistoryEntry': 'Назад/вперёд', 'cdp:Network.getResponseBody': 'Ответ сервера',
      clickAndDownload: 'Клик и загрузка', handoff: 'Передача вам', networkIdle: 'Ожидание сети', waitNewTab: 'Ожидание вкладки', diagnostics: 'Диагностика',
      recordStart: 'Начать запись', recordStop: 'Остановить запись', recordClip: 'Записать фрагмент', shotMarked: 'Скриншот с пометками',
      mockSet: 'Подмена ответа', mockClear: 'Снять подмены', harStart: 'Начать журнал сети', harExport: 'Экспорт журнала сети',
      frameSnapshot: 'Чтение встроенной страницы', frameSetField: 'Ввод во встроенной странице', frameSelect: 'Выбор во встроенной странице',
    },
  },
}

const LANG = (() => {
  let l = ''
  try { l = String(chrome.i18n.getUILanguage() || '') } catch {}
  if (!l) l = navigator.language || ''
  l = l.toLowerCase()
  return l.startsWith('zh') ? 'zh' : l.startsWith('ru') ? 'ru' : 'en'
})()
const D = I18N[LANG]

/** 取文字：缺键回落中文；%x（单个字母）换成 vars.x —— 「%ns ago」里的 s 不算占位符 */
function T(key, vars = {}) {
  const v = key in D ? D[key] : I18N.zh[key]
  if (typeof v === 'function') return v(vars)
  return String(v ?? key).replace(/%([a-z])/g, (m, k) => (k in vars ? String(vars[k]) : m))
}

/** 静态文字：popup.html 里带 data-i18n / data-i18n-title 的 */
function applyStatic() {
  document.documentElement.lang = LANG === 'zh' ? 'zh-CN' : LANG
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = T(el.dataset.i18n)
  for (const el of document.querySelectorAll('[data-i18n-title]')) {
    el.title = T(el.dataset.i18nTitle)
    el.setAttribute('aria-label', el.title)
  }
  for (const el of document.querySelectorAll('[data-i18n-placeholder]')) el.placeholder = T(el.dataset.i18nPlaceholder)
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

function ago(ms, now) {
  const s = Math.max(0, Math.round((now - ms) / 1000))
  if (s < 5) return T('agoNow')
  if (s < 60) return T('agoS', { n: s })
  if (s < 3600) return T('agoM', { n: Math.floor(s / 60) })
  if (s < 86400) return T('agoH', { n: Math.floor(s / 3600) })
  return T('agoD', { n: Math.floor(s / 86400) })
}

function span(ms) {
  const s = Math.round(ms / 1000)
  if (s < 60) return T('spanS', { n: s })
  if (s < 3600) return T('spanM', { n: Math.floor(s / 60) })
  return T('spanH', { n: Math.floor(s / 3600) })
}

const clock = (ms) => new Date(ms).toTimeString().slice(0, 8)

function host(url) {
  try {
    const u = new URL(url)
    return u.protocol.startsWith('http') ? u.host : u.protocol.replace(':', '')
  } catch {
    return ''
  }
}

/** 会话编号只留前 4 位（够分辨同时在跑的几个），全称放悬停提示里 */
const shortId = (raw) => String(raw).replace(/^session-/, '').slice(0, 4)

/** 内容真变了才动 DOM：不打断悬停、按下、动画 */
function setHTML(el, html) {
  if (el.__html === html) return
  el.__html = html
  el.innerHTML = html
}
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text
}
function setClass(el, cls) {
  if (el.className !== cls) el.className = cls
}

/*
 * 列表 = 结构 + 跳动的小字。结构（标题、图标、按钮）拼成 html；倒计时、几秒前、次数、耗时这类每秒在变的，
 * html 里只留带 data-tick-tab / data-tick-sess / data-tick-act 的空壳，值放进 ticks。
 * 结构没变就只改这些壳的文字和 class：按钮节点一直是同一个，按下到松开之间不会被换掉，点击不丢。
 */
const TICK_SEL = '[data-tick-tab],[data-tick-sess],[data-tick-act]'
const tickKey = (n) => (n.dataset.tickTab != null ? `tab:${n.dataset.tickTab}`
  : n.dataset.tickSess != null ? `sess:${n.dataset.tickSess}` : `act:${n.dataset.tickAct}`)
const setTick = (ticks, key, text, cls = '') => ticks.set(key, { text, cls })

function renderList(el, html, ticks) {
  if (el.__html !== html) {
    el.__html = html
    el.innerHTML = html
    el.__ticks = [...el.querySelectorAll(TICK_SEL)]
  }
  for (const n of el.__ticks || []) {
    const v = ticks.get(tickKey(n))
    if (!v) continue
    setText(n, v.text)
    setClass(n, v.cls)
  }
}

// ── 状态卡 ──────────────────────────────────────────────────────────────────

const PKG = 'dsh-chrome-bridge'

/** 包名 + 一键复制：去 DSH「插件」页一粘就搜到 */
const pkgChip = () => `<span class="pkg"><code>${PKG}</code><button class="chip" type="button" data-act="copyPkg">${ICON.copy}<span>${esc(T('copyPkg'))}</span></button></span>`

/** 没连上：按原因说人话、给下一步（老扩展没有 disconnectReason，当「没装好」处理） */
function offView(st) {
  const why = st.disconnectError ? ` title="${esc(st.disconnectError)}"` : ''
  if (st.disconnectReason === 'hostExited') {
    return {
      sub: T('exitedSub'), node: T('hostCrashed'),
      extra: `<div class="explain"${why}><p>${esc(T('exitedExplain'))}</p>
        <button class="chip" type="button" data-act="diagnostics">${ICON.copy}<span>${esc(T('copyReport'))}</span></button></div>`,
    }
  }
  if (st.disconnectReason === 'forbidden') {
    return {
      sub: T('deniedSub'), node: T('hostDenied'),
      extra: `<div class="explain"${why}><p>${esc(T('deniedExplain'))}</p>${pkgChip()}</div>`,
    }
  }
  return {
    sub: T('offSub'), node: T('hostOff'),
    extra: `<div class="explain"${why}><ol class="steps">
      <li><span>${esc(T('offStep1'))}</span>${pkgChip()}</li>
      <li>${esc(T('offStep2'))}</li>
      <li>${esc(T('offStep3'))}</li>
    </ol><p>${esc(T('offMore'))}</p></div>`,
  }
}

/** 暂停了：说清是怎么停的；不是在弹窗里自己拨的开关，就再提一句怎么恢复 */
function pausedView(st) {
  let sub
  switch (st.pauseReason) {
    case 'canceled_by_user': sub = T('pausedCanceledSub'); break
    case 'shortcut': sub = st.shortcut ? T('pausedShortcutSub', { k: st.shortcut }) : T('pausedStopSub'); break
    case 'popup-stop': sub = T('pausedStopSub'); break
    case 'panel': sub = T('pausedPanelSub'); break
    default: sub = T('pausedSub')
  }
  const hint = ['canceled_by_user', 'shortcut', 'popup-stop', 'panel'].includes(st.pauseReason)
  return { sub, extra: hint ? `<p class="explain">${esc(T('pausedResume'))}</p>` : '' }
}

// 协作：DSH 停下来等人在页面里做一步（登录、验证码……），做完点按钮交回。
// 按钮上带这次交接的 id：#stExtra 按整段 html 比对（setHTML），id 一换就重画，同一标签页连着两次交接也不会复用旧按钮
function handoffCard(ho) {
  const where = ho.title || host(ho.url || '')
  const hid = esc(ho.id ?? '')
  return `<div class="handoff">
    <p class="ho-why">${esc(ho.reason || T('handoffAsk'))}</p>
    ${where ? `<p class="ho-where" title="${esc(ho.url || '')}">${esc(where)}</p>` : ''}
    <div class="ho-acts">
      ${ho.tabId != null ? `<button class="chip" type="button" data-act="focus" data-tab="${esc(ho.tabId)}">${ICON.open}<span>${esc(T('showTab'))}</span></button>` : ''}
      <button class="cta go" type="button" data-act="handoffDone" data-handoff-id="${hid}">${ICON.check}<span>${esc(T('handoffDone'))}</span></button>
    </div>
  </div>`
}

/** 正在控制标签页时的大红按钮：一点就停、全放开；快捷键标在右边 */
const stopCta = (st) => `<button class="cta stop" type="button" data-act="emergencyStop" title="${esc(T('stopTip'))}">
  ${ICON.stop}<span>${esc(T('stopDsh'))}</span>${st.shortcut ? `<kbd>${esc(st.shortcut)}</kbd>` : ''}</button>`

function renderStatus(st) {
  const h = st.host
  const off = st.connected ? null : offView(st)
  const dshRecent = h && h.lastClientAt && st.now - h.lastClientAt < 10 * 60e3
  const lastDsh = st.sessions.find((s) => s.kind === 'dsh')

  const hostSub = off ? off.node : h ? (h.socketOk ? T('hostOk') : T('hostNotReady')) : T('hostLinked')
  const hostTip = h && h.socketOk && h.startedAt ? T('hostUp', { t: span(st.now - h.startedAt) }) : hostSub
  const hostCls = off || (h && !h.socketOk) ? 'off' : 'on'
  const dshSub = off ? '—' : lastDsh ? T('dshUsed', { a: ago(lastDsh.last, st.now) }) : dshRecent ? T('dshLinked') : T('dshWait')
  const dshCls = off ? 'idle' : lastDsh || dshRecent ? 'on' : 'idle'

  const node = (id, cls, sub, tip = sub) => {
    const el = $(id)
    setClass(el, `node ${cls}`)
    const small = el.querySelector('small')
    setText(small, sub)
    small.title = tip
  }
  node('nExt', 'on', T('extReady'), `DSH Bridge v${st.version}`)
  node('nHost', hostCls, hostSub, off && st.disconnectError ? st.disconnectError : hostTip)
  node('nDsh', dshCls, dshSub)
  setClass($('w1'), `wire ${st.connected ? 'on' : 'off'}`)
  setClass($('w2'), `wire ${hostCls === 'on' && dshCls === 'on' ? 'on' : ''}`)

  let mood, icon, title, sub, extra = ''
  if (off) {
    mood = 'bad'; icon = 'bang'; title = T('offTitle'); sub = off.sub; extra = off.extra
  } else if (st.paused) {
    const p = pausedView(st)
    mood = 'warn'; icon = 'pause'; title = T('pausedTitle'); sub = p.sub; extra = p.extra
  } else if (st.handoff) {
    mood = 'ask'; icon = 'person'; title = T('handoffTitle'); sub = T('handoffSub'); extra = handoffCard(st.handoff)
  } else {
    const n = st.attachedCount
    mood = 'ok'; icon = 'check'; title = T('onTitle'); sub = n ? T('onSub', { n }) : T('idleSub')
    extra = n ? stopCta(st) : ''
  }
  setClass($('status'), `card hero ${mood}`)
  setHTML($('orb'), ICON[icon])
  setText($('stTitle'), title)
  setText($('stSub'), sub)
  $('stSub').title = off && st.disconnectError ? String(st.disconnectError) : ''
  setHTML($('stExtra'), extra)
}

function renderSettings(st) {
  const pause = document.querySelector('input[data-act="pause"]')
  const cursor = document.querySelector('select[data-act="cursor"]')
  if (pause.checked !== !st.paused) pause.checked = !st.paused
  if (!cursor.disabled) cursor.value = st.cursorPace || (st.showCursor === false ? 'off' : 'fast')
  const win = document.querySelector('input[data-act="window"]')
  const ownWindow = st.ownWindow !== false
  if (win.checked !== ownWindow) win.checked = ownWindow
  // 名字框：正在打字（有焦点）或正在存时不跟着刷新改，不然字打到一半被盖掉
  const name = $('profileName')
  const label = (st.profile && st.profile.label) || ''
  if (document.activeElement !== name && !name.__saving && name.value !== label) name.value = label
}

// ── 受保护网站 ──────────────────────────────────────────────────────────────

/**
 * 清单和「保护当前网站」按钮拼成一段 html，内容真变了才重画（setHTML）：移除按钮在按下和松开之间不会被换掉。
 * 空着时只给一行温和的说明；当前标签页还没受保护，就给一个一键保护它的按钮。
 */
function renderProtect(st) {
  const sites = Array.isArray(st.protectedSites) ? st.protectedSites : []
  setText($('protectCount'), String(sites.length))
  const cur = st.activeTabHost && !st.activeTabProtected ? st.activeTabHost : ''
  const quick = cur
    ? `<button class="chip" type="button" data-act="protectCurrent" data-site="${esc(cur)}">${ICON.shield}<span>${esc(T('protectCurrent', { h: cur }))}</span></button>`
    : ''
  const list = sites.length
    ? `<div class="sites">${sites.map((p) => `<span class="site"><span class="site-name" title="${esc(p)}">${esc(p)}</span><button class="site-x" type="button" data-act="unprotect" data-site="${esc(p)}" title="${esc(T('protectRemove', { h: p }))}" aria-label="${esc(T('protectRemove', { h: p }))}">${ICON.x}</button></span>`).join('')}</div>`
    : `<p class="protect-hint">${esc(T('protectEmpty'))}</p>`
  setHTML($('protectList'), `<div class="protect-body">${list}${quick}</div>`)
}

/** 后台回的错：网址看不懂、清单满了说人话，别的原样给 */
function siteError(r) {
  const e = String((r && r.error) || '?')
  if (/^INVALID_SITE\b/.test(e)) return T('protectInvalid')
  if (/^TOO_MANY_SITES\b/.test(e)) return T('protectTooMany')
  return T('failedToast', { e })
}

async function protect(site) {
  const r = await ask('addProtectedSite', { site })
  if (!r || r.error) { toast(siteError(r)); return false }
  render(r)
  const p = (r.siteResult && r.siteResult.pattern) || site
  toast(r.siteResult && r.siteResult.added === false ? T('protectExists', { h: p }) : T('protectAdded', { h: p }))
  return true
}

// ── 会话 ────────────────────────────────────────────────────────────────────

/** 标签页那行的状态小字（含「N 秒后自动放开」倒计时）：只进 ticks，不进结构 */
function tabState(t, st) {
  if (t.dialog) return { text: T('tabDialog'), cls: 'state warn' }
  if (!t.attached) return { text: T('tabReleased'), cls: 'state gone' }
  if (t.busy || st.now - t.lastUsed < 2500) return { text: T('tabBusy'), cls: 'state busy' }
  const left = Math.max(0, st.idleMs - (st.now - t.lastUsed))
  return { text: left >= 1000 ? T('tabIdle', { t: span(Math.ceil(left / 1000) * 1000) }) : T('tabIdleNow'), cls: 'state idle' }
}

/** 加载失败过的 favicon：重画时别再试一次（不然会一闪一闪） */
const badFav = new Set()

function favicon(t) {
  const u = t.favIconUrl
  const inner = u && /^(https?:|data:)/.test(u) && !badFav.has(u) ? `<img class="fav" src="${esc(u)}" alt="">` : ICON.globe
  return `<span class="fav-tile">${inner}</span>`
}

function tabRow(t) {
  const where = host(t.url)
  return `<div class="row tab ${t.attached ? '' : 'released'}">
    ${favicon(t)}
    <span class="row-main">
      <span class="row-title" title="${esc(t.title)}">${esc(t.title || t.url || T('untitled'))}</span>
      <span class="row-sub">${esc(where)}${where ? ' · ' : ''}<span data-tick-tab="${t.id}"></span></span>
    </span>
    <span class="acts">
      <button class="icon-btn" type="button" data-act="focus" data-tab="${t.id}" title="${esc(T('showTab'))}" aria-label="${esc(T('showTab'))}">${ICON.open}</button>
      ${t.attached ? `<button class="icon-btn danger" type="button" data-act="release" data-tab="${t.id}" title="${esc(T('releaseTab'))}" aria-label="${esc(T('releaseTab'))}">${ICON.release}</button>` : ''}
    </span>
  </div>`
}

function who(s) {
  if (s.kind === 'cli') return { tile: '<span class="tile gray">' + ICON.term + '</span>', name: esc(T('cli')) }
  if (s.kind === 'other') return { tile: '<span class="tile orange">' + ICON.question + '</span>', name: esc(T('unknown')) }
  return {
    tile: '<span class="tile blue">' + ICON.bubble + '</span>',
    name: s.session ? `<span title="${esc(s.session)}">${esc(s.title || T('conv', { i: shortId(s.session) }))}</span>` : esc(T('dshApp')),
  }
}

/** 会话的「几秒前 · N 次操作」「· N 次失败」：只进 ticks */
function sessTicks(ticks, s, st) {
  const k = s.key
  setTick(ticks, `sess:${k}`, `${ago(s.last, st.now)} · ${T('ops', { n: s.ops })}`)
  setTick(ticks, `sess:${k}!ops`, T('ops', { n: s.ops }))
  setTick(ticks, `sess:${k}!err`, s.errors ? ` · ${T('fails', { n: s.errors })}` : '', 'err')
  setTick(ticks, `sess:${k}!ago`, ago(s.last, st.now), 'ago')
}

/** 半小时没动静、手上也没标签页的会话不占地方 */
const STALE_MS = 30 * 60e3

function renderSessions(st) {
  const list = st.sessions.filter((s) => s.tabs.length || st.now - s.last < STALE_MS)
  if (st.orphans.length) {
    list.unshift({ key: 'orphans', kind: 'other', session: null, pid: null, last: 0, ops: 0, errors: 0, tabs: st.orphans })
  }
  setText($('sessCount'), String(list.length))
  const ticks = new Map()
  if (!list.length) {
    renderList($('sessions'), `<div class="card empty">
      <span class="tile blue">${ICON.cursor}</span>
      <b>${esc(T('emptyTitle'))}</b>
      <span>${esc(T('emptySub'))}</span>
    </div>`, ticks)
    return
  }
  for (const s of list) {
    sessTicks(ticks, s, st)
    for (const t of s.tabs) ticks.set(`tab:${t.id}`, tabState(t, st))
  }
  // 手上有标签页的会话各占一张卡；只是最近来过、手上空着的，挤进同一张卡里一行一个
  const busy = list.filter((s) => s.tabs.length)
  const idle = list.filter((s) => !s.tabs.length)
  const cards = busy.map((s) => {
    const live = s.tabs.filter((t) => t.attached).length
    const w = who(s)
    const k = esc(s.key)
    const meta = s.kind === 'other' ? esc(T('unknownMeta')) : `<span data-tick-sess="${k}"></span><span data-tick-sess="${k}!err"></span>`
    return `<div class="card list sess">
      <div class="row sess-head">
        ${w.tile}
        <span class="row-main"><span class="row-title">${w.name}</span><span class="row-sub">${meta}</span></span>
        <span class="cap ${live ? 'on' : ''}">${esc(T('tabsN', { n: live }))}</span>
      </div>
      ${s.tabs.map(tabRow).join('')}
    </div>`
  })
  if (idle.length) {
    cards.push(`<div class="card list sess">${idle.map((s) => {
      const w = who(s)
      const k = esc(s.key)
      return `<div class="row">
        ${w.tile}
        <span class="row-main"><span class="row-title">${w.name}</span><span class="row-sub"><span data-tick-sess="${k}!ops"></span><span data-tick-sess="${k}!err"></span> · ${esc(T('noTabs'))}</span></span>
        <span data-tick-sess="${k}!ago"></span>
      </div>`
    }).join('')}</div>`)
  }
  renderList($('sessions'), cards.join(''), ticks)
}

// ── 最近动作 ────────────────────────────────────────────────────────────────

let showAllActivity = false

function renderActivity(st) {
  const all = st.activity
  const items = showAllActivity ? all : all.slice(0, 6)
  $('moreAct').hidden = all.length <= 6
  setText($('moreAct'), showAllActivity ? T('collapse') : T('showAll', { n: all.length }))
  const ticks = new Map()
  if (!all.length) {
    renderList($('activity'), `<li class="row act-empty">${esc(T('noActivity'))}</li>`, ticks)
    return
  }
  // 同一次调用会合并成一行、耗时一直在涨：耗时只进 ticks
  items.forEach((a, i) => setTick(ticks, `act:${i}`, a.key === 'user' ? '' : a.ms >= 1000 ? `${(a.ms / 1000).toFixed(1)}s` : `${a.ms}ms`, 'ms'))
  renderList($('activity'), items.map((a, i) => {
    const label = a.tool ? D.tool[a.tool] || a.tool : D.op[a.op] || a.op
    const user = a.key === 'user'
    const sub = [a.title, clock(a.at)].filter(Boolean).map(esc).join(' · ')
    return `<li class="row act ${a.ok ? '' : 'fail'} ${user ? 'user' : ''}" title="${esc([a.hint, a.title, a.error].filter(Boolean).join('\n'))}">
      <span class="mk">${user ? ICON.person : a.ok ? ICON.check : ICON.x}</span>
      <span class="main"><b>${esc(label)}</b> <span class="hint">${esc(a.hint || '')}</span></span>
      <span data-tick-act="${i}"></span>
      <span class="sub">${sub}</span>
      ${a.ok ? '' : `<span class="why">${esc(a.error || T('failed'))}</span>`}
    </li>`
  }).join(''), ticks)
}

// ── 主循环 ──────────────────────────────────────────────────────────────────

let last = null

function render(st) {
  if (!st || st.error) {
    setClass($('status'), 'card hero bad')
    setHTML($('orb'), ICON.bang)
    setText($('stTitle'), T('noReply'))
    setText($('stSub'), T('noReplySub'))
    $('stSub').title = st && st.error ? String(st.error) : ''   // 原始报错放悬停里，排查时有线索
    return
  }
  last = st
  setText($('ver'), `v${st.version}`)
  renderStatus(st)
  renderSettings(st)
  renderProtect(st)
  renderSessions(st)
  renderActivity(st)
  $('releaseAll').disabled = !st.attachedCount
}

async function ask(popup, extra = {}) {
  try {
    return await chrome.runtime.sendMessage({ popup, ...extra })
  } catch (e) {
    return { error: String((e && e.message) || e) }
  }
}

let timer = null
async function tick() {
  render(await ask('state'))
}

function toast(text) {
  const t = $('toast')
  t.textContent = text
  t.classList.add('show')
  clearTimeout(toast.h)
  toast.h = setTimeout(() => t.classList.remove('show'), 1800)
}

async function copy(text, done) {
  try {
    await navigator.clipboard.writeText(text)
    toast(done)
  } catch {
    toast(T('copyFail'))
  }
}

document.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-act]')
  if (!btn || btn.tagName === 'INPUT' || btn.tagName === 'LABEL') return
  const act = btn.dataset.act
  const tabId = btn.dataset.tab ? Number(btn.dataset.tab) : undefined
  switch (act) {
    case 'reconnect':
      btn.classList.add('spin')
      render(await ask('reconnect'))
      setTimeout(() => btn.classList.remove('spin'), 500)
      toast(last && last.connected ? T('reconnected') : T('stillOff'))
      break
    case 'focus':
      render(await ask('focus', { tabId }))
      break
    case 'release':
      render(await ask('release', { tabId }))
      toast(T('released'))
      break
    case 'releaseAll':
      render(await ask('releaseAll'))
      toast(T('releasedAll'))
      break
    case 'emergencyStop': {
      btn.disabled = true
      try {
        let r = await ask('emergencyStop')
        // 老后台没有 emergencyStop：退回「暂停」（暂停本身也会全部放开）
        if (!r || r.error) r = await ask('pause', { on: true })
        render(r)
        toast(r && !r.error ? T('stoppedToast') : T('failedToast', { e: (r && r.error) || '?' }))
      } finally {
        btn.disabled = false
      }
      break
    }
    case 'handoffDone': {
      // 只认按钮自己带的 id（画按钮时那次交接），不读 last：轮询刚换了新交接也不会把旧按钮算到新交接头上
      const id = btn.dataset.handoffId || undefined
      btn.disabled = true
      const r = await ask('handoffDone', { id })
      if (!r || r.error) {
        btn.disabled = false
        toast(T('failedToast', { e: (r && r.error) || '?' }))
        tick()
        break
      }
      render(r)
      // 后台说没对上（交接已结束或换了新的）：别报成功
      toast(r.handoffConfirmed !== false ? T('handedBack') : T('handoffExpired'))
      break
    }
    case 'copyPkg':
      copy(PKG, T('pkgCopied'))
      break
    case 'protectCurrent':
      btn.disabled = true
      await protect(btn.dataset.site)
      btn.disabled = false
      break
    case 'unprotect': {
      const site = btn.dataset.site
      btn.disabled = true
      const r = await ask('removeProtectedSite', { site })
      if (!r || r.error) {
        btn.disabled = false
        toast(siteError(r))
        break
      }
      render(r)
      toast(T('protectRemoved', { h: site }))
      break
    }
    case 'fileAccess':
      // 扩展详情页：「允许访问文件网址」就在里面。切换后 Chrome 会重载扩展，这个弹窗也会跟着关掉
      chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` })
      break
    case 'diagnostics': {
      const r = await ask('diagnostics')
      if (r && r.text) copy(r.text, T('copied'))
      else toast(T('noReport'))
      break
    }
  }
})

/** 开关的「后台确认过的」状态：从上一次拿到的 state 里读；还没拿到过就当是点之前的样子 */
const SWITCHES = {
  pause: { confirmed: (st) => !st.paused, msg: (on) => ({ on: !on }), ok: (on) => (on ? T('resumedToast') : T('pausedToast')) },
  cursor: { confirmed: (st) => st.cursorPace || (st.showCursor === false ? 'off' : 'fast'), msg: (cursorPace) => ({ cursorPace }), ok: (pace) => (pace === 'off' ? T('cursorOff') : `${T('cursorOn')} · ${T(pace === 'smooth' ? 'paceSmooth' : 'paceFast')}`) },
  window: { confirmed: (st) => st.ownWindow !== false, msg: (on) => ({ on }), ok: (on) => (on ? T('windowOn') : T('windowOff')) },
}

document.addEventListener('change', async (ev) => {
  const input = ev.target.closest('input[data-act],select[data-act]')
  if (!input) return
  const act = input.dataset.act
  const sw = SWITCHES[act]
  if (!sw) return
  const pace = act === 'cursor'
  const on = pace ? input.value : input.checked
  input.disabled = true
  const res = await ask(act, sw.msg(on))
  input.disabled = false
  if (!res || res.error) {
    // 没改成：开关退回后台确认过的状态，不报成功；也不拿这个错误去画「扩展没响应」
    if (pace) input.value = last ? sw.confirmed(last) : 'fast'
    else input.checked = last ? sw.confirmed(last) : !on
    toast(T('settingFailed', { e: (res && res.error) || '?' }))
    return
  }
  render(res)
  toast(sw.ok(on))
})

// 列表里 favicon 加载失败就换成小地球（CSP 不让写 onerror，只能在这里接）
document.addEventListener('error', (ev) => {
  const img = ev.target
  if (!(img instanceof HTMLImageElement) || !img.classList.contains('fav')) return
  badFav.add(img.getAttribute('src'))
  const s = document.createElement('span')
  s.innerHTML = ICON.globe
  img.replaceWith(s.firstChild)
}, true)

// 受保护网站：输入框回车添加（成功才清空，看不懂的网址留着让人改）
$('protectForm').addEventListener('submit', async (ev) => {
  ev.preventDefault()
  const input = $('protectInput')
  const site = input.value.trim()
  if (!site) return
  if (await protect(site)) input.value = ''
})

// 这个 Chrome 的名字：回车或点别处存；没存成就退回后台确认过的名字
const profileInput = $('profileName')
profileInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') { ev.preventDefault(); profileInput.blur() }
})
profileInput.addEventListener('change', async () => {
  const label = profileInput.value.trim()
  profileInput.__saving = true
  const r = await ask('setProfileLabel', { label })
  profileInput.__saving = false
  if (!r || r.error) {
    profileInput.value = (last && last.profile && last.profile.label) || ''
    toast(T('settingFailed', { e: (r && r.error) || '?' }))
    return
  }
  render(r)
  const saved = (r.profile && r.profile.label) || ''
  profileInput.value = saved
  toast(saved ? T('profileSaved', { l: saved }) : T('profileCleared'))
})

$('moreAct').addEventListener('click', () => {
  showAllActivity = !showAllActivity
  if (last) renderActivity(last)
})

applyStatic()
// Chrome 默认不让扩展读电脑上的文件，没开时 DSH 上传文件会失败：显示一行提醒和「去打开」（切换开关会重载扩展，不用盯着变）
try {
  chrome.extension.isAllowedFileSchemeAccess().then((ok) => { $('fileRow').hidden = ok !== false }, () => {})
} catch {}
tick()
timer = setInterval(tick, 1000)
addEventListener('unload', () => clearInterval(timer))

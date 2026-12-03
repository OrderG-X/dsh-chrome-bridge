/**
 * 受保护网站确认小窗（confirm.html?id=…）。
 * 打开后向后台要这次确认的详情（网站、标签页标题、要做的事、到期时刻、一次性 nonce），
 * 用户点「放行」或「拒绝」就带着 id + nonce 回给后台，然后关窗。Esc、关窗、倒计时走完都算拒绝。
 * 后台只认这个页面（confirm.html 且网址里的 id 对得上）发来的消息；扩展页面又不让自动化碰，网页和模型都点不到这里。
 * 「放行」按钮开窗后稍等一下才能点，默认焦点在「拒绝」上：正在别处打字时窗口突然弹出来，回车也只会拒绝。
 */

const $ = (id) => document.getElementById(id)

// ── 文字：按 Chrome 的界面语言选 中 / 英 / 俄（zh* → 中文，ru* → 俄文，其它 → 英文）──────────
// 三份的键要一致（scratch/test-ui-i18n.mjs 会查）。%x（单个字母）是占位符。

const I18N = {
  zh: {
    docTitle: 'DSH Bridge · 确认',
    heading: 'DSH 要在受保护网站上操作',
    deny: '拒绝',
    allow: '放行 %m 分钟',
    countdown: '%s 秒后自动拒绝',
    expired: '这次确认已经结束',
    untitled: '（无标题）',
    tool: {
      browser_tabs: '标签页', browser_read: '读页面', browser_click: '点击', browser_input: '输入',
      browser_nav: '跳转', browser_screenshot: '截图', browser_eval: '运行脚本', browser_wait: '等待',
      browser_dialog: '弹窗', browser_drag: '拖拽', browser_devtools: '开发者工具', browser_download: '下载',
      browser_fill: '填表', browser_handoff: '请你接手', browser_record: '录屏',
    },
    op: {
      click: '点击', clickEl: '点击', clickText: '点击', type: '打字', key: '按键', select: '选下拉', upload: '传文件',
      focus: '聚焦', hover: '悬停', scroll: '滚动', nav: '跳转', eval: '运行脚本', cdp: '调试命令',
      clickAndDownload: '点击下载', dialog: '处理弹窗', text: '读文字', html: '读网页源码', attr: '读属性',
      shot: '截图', shotMarked: '标注截图', waitFor: '等元素', network: '看网络请求', screencast: '录屏',
      mockSet: '改接口返回', harStart: '开始录网络记录', harExport: '导出网络记录',
      frameSnapshot: '读内嵌页面', frameTexts: '读内嵌页面文字', frameLocate: '定位内嵌元素',
      frameSetField: '在内嵌页面里填写', frameSelect: '在内嵌页面里选择',
      recordStart: '开始录屏', recordClip: '录一段', recordStop: '停止录屏',
      console: '读控制台', networkIdle: '等网络', open: '打开网页', info: '读标签页信息',
    },
  },
  en: {
    docTitle: 'DSH Bridge · Confirm',
    heading: 'DSH wants to act on a protected site',
    deny: 'Deny',
    allow: 'Allow for %m min',
    countdown: 'Denies automatically in %ss',
    expired: 'This request has ended',
    untitled: '(untitled)',
    tool: {
      browser_tabs: 'Tabs', browser_read: 'Read page', browser_click: 'Click', browser_input: 'Type',
      browser_nav: 'Navigate', browser_screenshot: 'Screenshot', browser_eval: 'Run script', browser_wait: 'Wait',
      browser_dialog: 'Dialog', browser_drag: 'Drag', browser_devtools: 'DevTools', browser_download: 'Download',
      browser_fill: 'Fill form', browser_handoff: 'Hand over to you', browser_record: 'Record',
    },
    op: {
      click: 'Click', clickEl: 'Click', clickText: 'Click', type: 'Type', key: 'Key press', select: 'Select', upload: 'Upload',
      focus: 'Focus', hover: 'Hover', scroll: 'Scroll', nav: 'Navigate', eval: 'Run script', cdp: 'Debugger command',
      clickAndDownload: 'Click & download', dialog: 'Handle dialog', text: 'Read text', html: 'Read HTML', attr: 'Read attribute',
      shot: 'Screenshot', shotMarked: 'Annotated screenshot', waitFor: 'Wait for element', network: 'Network', screencast: 'Record',
      mockSet: 'Mock a response', harStart: 'Start network log', harExport: 'Export network log',
      frameSnapshot: 'Read embedded page', frameTexts: 'Read embedded text', frameLocate: 'Locate embedded element',
      frameSetField: 'Fill in embedded page', frameSelect: 'Select in embedded page',
      recordStart: 'Start recording', recordClip: 'Record a clip', recordStop: 'Stop recording',
      console: 'Read console', networkIdle: 'Wait for network', open: 'Open page', info: 'Tab info',
    },
  },
  ru: {
    docTitle: 'DSH Bridge · Подтверждение',
    heading: 'DSH хочет действовать на защищённом сайте',
    deny: 'Запретить',
    allow: 'Разрешить на %m мин.',
    countdown: 'Автоотказ через %s сек.',
    expired: 'Этот запрос уже завершён',
    untitled: '(без названия)',
    tool: {
      browser_tabs: 'Вкладки', browser_read: 'Чтение', browser_click: 'Клик', browser_input: 'Ввод',
      browser_nav: 'Переход', browser_screenshot: 'Скриншот', browser_eval: 'Скрипт', browser_wait: 'Ожидание',
      browser_dialog: 'Диалог', browser_drag: 'Перетаскивание', browser_devtools: 'DevTools', browser_download: 'Загрузка',
      browser_fill: 'Заполнение формы', browser_handoff: 'Передача вам', browser_record: 'Запись экрана',
    },
    op: {
      click: 'Клик', clickEl: 'Клик', clickText: 'Клик', type: 'Ввод', key: 'Клавиша', select: 'Выбор', upload: 'Файл',
      focus: 'Фокус', hover: 'Наведение', scroll: 'Прокрутка', nav: 'Переход', eval: 'Скрипт', cdp: 'Команда отладчика',
      clickAndDownload: 'Клик и загрузка', dialog: 'Диалог', text: 'Текст', html: 'HTML', attr: 'Атрибут',
      shot: 'Скриншот', shotMarked: 'Скриншот с метками', waitFor: 'Ожидание элемента', network: 'Сеть', screencast: 'Запись',
      mockSet: 'Подмена ответа', harStart: 'Начать запись сети', harExport: 'Экспорт журнала сети',
      frameSnapshot: 'Чтение встроенной страницы', frameTexts: 'Чтение текста во фрейме', frameLocate: 'Поиск элемента во фрейме',
      frameSetField: 'Ввод во встроенной странице', frameSelect: 'Выбор во встроенной странице',
      recordStart: 'Начать запись', recordClip: 'Записать фрагмент', recordStop: 'Остановить запись',
      console: 'Консоль', networkIdle: 'Ожидание сети', open: 'Открыть страницу', info: 'Сведения о вкладке',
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

/** 取文字：缺键回落中文；%x（单个字母）换成 vars.x */
function T(key, vars = {}) {
  const v = key in D ? D[key] : I18N.zh[key]
  return String(v ?? key).replace(/%([a-z])/g, (m, k) => (k in vars ? String(vars[k]) : m))
}

function applyStatic() {
  document.documentElement.lang = LANG === 'zh' ? 'zh-CN' : LANG
  document.title = T('docTitle')
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = T(el.dataset.i18n)
}

// ── 和后台说话 ──────────────────────────────────────────────────────────────

const id = new URLSearchParams(location.search).get('id') || ''
let info = null
let skew = 0
let done = false
let timer = 0

async function send(msg) {
  try { return await chrome.runtime.sendMessage({ ...msg, id }) } catch { return null }
}

/** 结束了（过期、点完了）：换成一句话，稍后关窗 */
function finish(text, delay) {
  done = true
  clearInterval(timer)
  $('sheet').hidden = true
  const gone = $('gone')
  gone.textContent = text
  gone.hidden = false
  setTimeout(() => window.close(), delay)
}

function actionText(r) {
  const label = r.tool ? D.tool[r.tool] || r.tool : D.op[r.op] || r.op || ''
  return [label, r.hint].filter(Boolean).join(' · ')
}

function tick() {
  if (!info || done) return
  const left = Math.max(0, Math.ceil((info.expires - (Date.now() - skew)) / 1000))
  const text = T('countdown', { s: left })
  if ($('countdown').textContent !== text) $('countdown').textContent = text
  if (left <= 0) finish(T('expired'), 900)
}

async function decide(allow) {
  if (done || !info) return
  done = true
  $('allow').disabled = true
  $('deny').disabled = true
  const r = await send({ confirm: 'decide', nonce: info.nonce, allow: allow === true })
  if (!r || !r.ok) { finish(T('expired'), 1200); return }
  window.close()
}

async function load() {
  const r = await send({ confirm: 'get' })
  if (!r || r.expired || r.error || typeof r.nonce !== 'string') { finish(T('expired'), 1500); return }
  info = r
  skew = Date.now() - (Number(r.now) || Date.now())
  $('host').textContent = r.host || r.origin || ''
  $('host').title = r.origin || ''
  $('tabTitle').textContent = r.title || T('untitled')
  $('tabTitle').title = r.title || ''
  $('action').textContent = actionText(r)
  $('allowText').textContent = T('allow', { m: r.grantMinutes || 15 })
  $('sheet').removeAttribute('aria-busy')
  $('deny').focus()
  tick()
  timer = setInterval(tick, 250)
  // 稍等一下才让点「放行」：窗口刚弹出来时手上正在按的键、正在点的那一下不会误放行
  setTimeout(() => { if (!done) $('allow').disabled = false }, 600)
}

$('allow').addEventListener('click', (ev) => { if (ev.isTrusted) decide(true) })
$('deny').addEventListener('click', () => decide(false))
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') { ev.preventDefault(); decide(false) }
})

applyStatic()
load()

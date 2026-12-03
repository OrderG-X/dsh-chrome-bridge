/**
 * 首次安装欢迎页：连没连上 DSH（每 1.5 秒问一次后台）、急停快捷键、受保护网站是什么、一个「好了」。
 * 没连上时给出差的那一步：去 DSH「插件」页搜包名装上（一键复制包名）。
 * 状态是固定骨架：只改 class 和文字，不重画。
 */

const $ = (id) => document.getElementById(id)
const PKG = 'dsh-chrome-bridge'

// ── 文字：按 Chrome 的界面语言选 中 / 英 / 俄（zh* → 中文，ru* → 俄文，其它 → 英文）──────────
// 三份的键要一致（scratch/test-ui-i18n.mjs 会查）。%x（单个字母）是占位符。

const I18N = {
  zh: {
    docTitle: '欢迎使用 DSH Bridge',
    title: 'DSH Bridge 装好了',
    tagline: '让 DSH 用你的 Chrome 干活',
    checking: '正在检查…',
    onTitle: '已连上 DSH，随时可用',
    onSub: '在 DSH 里让它用一下浏览器试试',
    offTitle: '还差一步',
    offSub: 'DSH 还没连上这个 Chrome',
    offStep1: '在 DSH 的「插件」页搜这个包名，装上',
    offStep2: '重启 DSH',
    offStep3: '这里会自动变成「已连上」',
    copyPkg: '复制包名',
    pkgCopied: '包名已复制，去 DSH 的「插件」页粘贴搜索',
    copyFail: '复制失败，手动选中包名复制吧',
    stopTitle: '随时急停',
    stopText: '让 DSH 马上停下、放开所有标签页',
    protectTitle: '受保护网站',
    protectText: '银行、支付这类网站，可以在工具栏的 DSH Bridge 图标里加进来，DSH 动它们前会先弹窗问你',
    done: '好了',
  },
  en: {
    docTitle: 'Welcome to DSH Bridge',
    title: 'DSH Bridge is installed',
    tagline: 'Lets DSH work in your Chrome',
    checking: 'Checking…',
    onTitle: 'Connected to DSH, ready to go',
    onSub: 'Ask DSH to use the browser to try it out',
    offTitle: 'One step left',
    offSub: 'DSH isn\'t connected to this Chrome yet',
    offStep1: 'In DSH, search Plugins for this package and install it',
    offStep2: 'Restart DSH',
    offStep3: 'This page turns to "Connected" by itself',
    copyPkg: 'Copy name',
    pkgCopied: 'Package name copied; paste it into the DSH Plugins search',
    copyFail: 'Copy failed; select the package name and copy it by hand',
    stopTitle: 'Emergency stop',
    stopText: 'Stops DSH right away and releases every tab',
    protectTitle: 'Protected sites',
    protectText: 'Add sites like your bank or payments from the DSH Bridge icon in the toolbar; DSH asks you before touching them',
    done: 'Done',
  },
  ru: {
    docTitle: 'Добро пожаловать в DSH Bridge',
    title: 'DSH Bridge установлен',
    tagline: 'DSH работает в вашем Chrome',
    checking: 'Проверка…',
    onTitle: 'DSH подключён и готов к работе',
    onSub: 'Попросите DSH поработать в браузере, чтобы попробовать',
    offTitle: 'Остался один шаг',
    offSub: 'DSH ещё не подключён к этому Chrome',
    offStep1: 'В DSH найдите этот пакет на странице «Плагины» и установите',
    offStep2: 'Перезапустите DSH',
    offStep3: 'Здесь само появится «Подключено»',
    copyPkg: 'Скопировать',
    pkgCopied: 'Имя пакета скопировано — вставьте его в поиск на странице «Плагины» в DSH',
    copyFail: 'Не удалось скопировать — выделите имя пакета и скопируйте вручную',
    stopTitle: 'Экстренная остановка',
    stopText: 'Сразу останавливает DSH и отпускает все вкладки',
    protectTitle: 'Защищённые сайты',
    protectText: 'Банк, платёжные сервисы и т. п. можно добавить через значок DSH Bridge на панели — DSH спросит вас, прежде чем их трогать',
    done: 'Готово',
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

function setText(el, text) {
  if (el.textContent !== text) el.textContent = text
}

function toast(text) {
  const t = $('toast')
  t.textContent = text
  t.classList.add('show')
  clearTimeout(toast.h)
  toast.h = setTimeout(() => t.classList.remove('show'), 2200)
}

// ── 连接状态 ────────────────────────────────────────────────────────────────

function render(st) {
  if (!st || st.error) return   // 后台一时没回话：保持原样，下一轮再问
  const on = !!st.connected
  const card = $('status')
  const cls = `card hero ${on ? 'ok' : 'off'}`
  if (card.className !== cls) card.className = cls
  setText($('stTitle'), on ? T('onTitle') : T('offTitle'))
  setText($('stSub'), on ? T('onSub') : T('offSub'))
  $('steps').hidden = on
  if (st.shortcut) setText($('stopKey'), st.shortcut)
}

async function poll() {
  if (document.visibilityState === 'hidden') return
  let st = null
  try { st = await chrome.runtime.sendMessage({ welcome: 'state' }) } catch {}
  render(st)
}

$('copyPkg').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(PKG)
    toast(T('pkgCopied'))
  } catch {
    toast(T('copyFail'))
  }
})

$('done').addEventListener('click', () => {
  // 扩展开的标签页，页面自己 window.close() 不一定关得掉：按标签页 id 关
  try {
    chrome.tabs.getCurrent((tab) => {
      if (tab && tab.id != null) chrome.tabs.remove(tab.id)
      else window.close()
    })
  } catch {
    window.close()
  }
})

applyStatic()
poll()
setInterval(poll, 1500)
document.addEventListener('visibilitychange', poll)

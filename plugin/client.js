/**
 * dsh-chrome-bridge 的网页端：DSH「插件」页里我们这张卡的设置页。
 *
 *   连接状态（扩展 / 本机程序、版本、正在控制哪些标签页）+ 全部放开；文字有中 / 英 / 俄三份，跟着 DSH 的界面语言
 *   三个开关：允许 DSH 控制浏览器（这里只能关）、页面里显示 DSH 光标、新页开在单独窗口
 *   没连上时：差哪一步、一键帮你打开安装页
 *
 * 数据全走插件自己挂在 DSH webServer 上的路由（plugin/panel.js），每 2.5 秒刷一次；
 * 行卡片的概要和设置页同时挂着也只跑一份轮询（模块级共享，按订阅数开关）。
 * 走官方客户端插件机制：window.__ModuleLoader__.load({ id, factory })，factory 里 apply(ctx)
 * → 注册到 plugins.bundle.config（包详情页）和 plugins.row.config（行详情页）两个 keyed slot。
 * 拿不到 react 或 DSH 的组件就安静退出 / 用最朴素的替身，别把宿主页面搞崩。
 */
window.__ModuleLoader__.load({
  id: 'dsh-chrome-bridge',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const opt = (id) => { try { return require(id) } catch (_) { return null } }
    const React = opt('react')
    if (!React) {
      exports.apply = () => {}
      exports.inject = ['slots', 'locale']
      return module.exports
    }
    const UI = opt('@deepseek-ai/dsh-client-ui-primitives') || {}
    const h = React.createElement
    const { useState, useEffect } = React

    const PKG = 'dsh-chrome-bridge'
    const ROW = 'chrome-bridge'
    const NS = 'dsh-chrome-bridge'
    // 子路径反代下接口随 document.baseURI 偏移，根路径与桌面壳仍为 '/'
    const BASE = (() => { try { const p = new URL('.', document.baseURI).pathname.replace(/^\/+/, '/'); return p.startsWith('/') && p.endsWith('/') ? p : '/' } catch { return '/' } })()
    const ROUTE = BASE + 'dsh-chrome-bridge/panel'
    const REPO = 'https://github.com/OrderG-X/dsh-chrome-bridge'

    // 占位符用 %x：不跟 DSH 自己的 {name} 插值撞
    const zh = {
      title: 'Chrome 浏览器控制',
      checking: '正在检查…',
      connected: '已连接',
      paused: '已暂停',
      disconnected: '未连接',
      unsupported: '目前只支持 macOS、Windows、Linux',
      summaryOn: '已连接 · 正在控制 %n 个标签页',
      summaryIdle: '已连接，没有在控制的标签页',
      summaryOff: '还没连上 Chrome，点开看怎么装',
      summaryPaused: '已暂停：DSH 暂时不能操作浏览器',
      summaryCanceled: '已暂停：你在 Chrome 调试条上点了取消',
      summaryHandoff: 'DSH 在等你：去 Chrome 里处理一下',
      handoffWaiting: 'DSH 停下来等你在 Chrome 里处理一下',
      handoffHow: '弄好后点页面顶部浮条上的完成按钮（或 Chrome 工具栏的 DSH Bridge 里），DSH 会接着干。',
      pausedCanceled: '你点了 Chrome 调试提示条上的「取消」，所以自动暂停了。',
      storeBuild: '商店版',
      localBuild: '本地版',
      controlling: '正在控制 %n 个标签页',
      controllingIdle: '没有在控制的标签页',
      releaseAll: '全部放开',
      released: '已全部放开',
      allowControl: '允许 DSH 控制浏览器',
      allowControlHint: '关掉后，DSH 碰不了浏览器。要重新打开，得去 Chrome 工具栏点 DSH Bridge 图标——DSH 自己打不开。',
      resumeInChrome: '要恢复：点 Chrome 工具栏上的 DSH Bridge 图标，在里面把控制重新打开。',
      showCursor: '页面里显示 DSH 光标',
      showCursorHint: '关掉只是不显示光标，点击、输入照做。',
      ownWindow: '新页开在单独窗口',
      ownWindowHint: 'DSH 新开的页放进一个单独的 Chrome 窗口，登录状态照样在，不往你正在用的窗口里塞，也不抢焦点。关掉就开在你当前窗口的后台。',
      ownWindowOld: 'Chrome 里的扩展更新后才有这个开关，现在新页开在你当前窗口的后台。',
      outdated: 'Chrome 里的扩展版本旧了，更新后才能在这里改开关。',
      setupTitle: '还差一步：把扩展装进 Chrome',
      setupStoreTitle: '扩展装好了，但还没连上',
      setupStep1: '打开 Chrome，地址栏输入 chrome://extensions，打开右上角的「开发者模式」',
      setupStep2: '点「加载已解压的扩展程序」，选这个文件夹：',
      setupStep3: '装好后这里会自动变成「已连接」',
      setupStoreAlt: '更省事：直接从 Chrome 应用商店装，不用开发者模式。',
      openStore: '去商店装',
      storeOpened: '已在 Chrome 里打开商店页，点「添加至 Chrome」就行',
      setupStore1: '确认 Chrome 开着，并且 DSH Bridge 扩展是启用状态',
      setupStore2: '还不行就重启一下 Chrome',
      openInstall: '帮我打开安装页',
      installOpened: '已在 Chrome 里打开扩展页',
      pathCopied: '，文件夹路径也复制好了（文件框里按 ⌘⇧G 再 ⌘V）',
      pathCopiedWin: '，文件夹路径也复制好了（粘进文件框顶上的地址栏、回车）',
      plugin: '插件 v%v',
      guide: '使用说明',
      failed: '没成功：%e',
      unreachable: '读不到插件状态，重启 DSH 后再试',
      launchErr: '本机宿主启动报错：%e',
      cmdAutoRunWarn: '检测到 Windows cmd 配了 AutoRun：若它会往终端输出文字，会冲断浏览器原生消息管道。',
      protectedSites: 'Chrome 里有 %n 个受保护网站，DSH 动它们前会先弹窗问你。增删请点 Chrome 工具栏的 DSH Bridge 图标。',
    }
    const en = {
      title: 'Chrome Bridge',
      checking: 'Checking…',
      connected: 'Connected',
      paused: 'Paused',
      disconnected: 'Not connected',
      unsupported: 'Supports macOS, Windows and Linux only',
      summaryOn: 'Connected · controlling %n tab(s)',
      summaryIdle: 'Connected, no tabs under control',
      summaryOff: 'Not connected to Chrome yet — open for setup steps',
      summaryPaused: 'Paused: DSH cannot operate the browser',
      summaryCanceled: 'Paused: you clicked Cancel on Chrome\'s debugging bar',
      summaryHandoff: 'DSH is waiting for you in Chrome',
      handoffWaiting: 'DSH paused to let you do something in Chrome',
      handoffHow: 'When you are done, click the finish button in the bar at the top of the page (or in DSH Bridge on Chrome\'s toolbar) and DSH carries on.',
      pausedCanceled: 'You clicked Cancel on Chrome\'s debugging bar, so control was paused automatically.',
      storeBuild: 'Web Store',
      localBuild: 'Local',
      controlling: 'Controlling %n tab(s)',
      controllingIdle: 'No tabs under control',
      releaseAll: 'Release all',
      released: 'Released all tabs',
      allowControl: 'Allow DSH to control the browser',
      allowControlHint: 'When off, DSH can\'t touch the browser. To turn it back on, click the DSH Bridge icon in Chrome\'s toolbar; DSH can\'t do that itself.',
      resumeInChrome: 'To resume, click the DSH Bridge icon in Chrome\'s toolbar and turn control back on there.',
      showCursor: 'Show the DSH cursor on pages',
      showCursorHint: 'Off only hides the cursor; clicks and typing still happen.',
      ownWindow: 'Open new pages in a separate window',
      ownWindowHint: 'Pages DSH opens go into their own Chrome window, with your logins, instead of piling up in the window you are using, and never take focus. Off: background tabs in your current window.',
      ownWindowOld: 'Update the extension in Chrome to get this switch; for now new pages open as background tabs in your current window.',
      outdated: 'The extension in Chrome is out of date; update it to change these switches here.',
      setupTitle: 'One step left: add the extension to Chrome',
      setupStoreTitle: 'The extension is installed but not connected yet',
      setupStep1: 'Open chrome://extensions in Chrome and turn on Developer mode (top right)',
      setupStep2: 'Click "Load unpacked" and choose this folder:',
      setupStep3: 'This page turns to "Connected" once it is loaded',
      setupStoreAlt: 'Easier: install it from the Chrome Web Store, no Developer mode needed.',
      openStore: 'Get it from the store',
      storeOpened: 'Opened the store page in Chrome; click "Add to Chrome"',
      setupStore1: 'Make sure Chrome is running and the DSH Bridge extension is enabled',
      setupStore2: 'If it still does not connect, restart Chrome',
      openInstall: 'Open the install page for me',
      installOpened: 'Opened the extensions page in Chrome',
      pathCopied: '; the folder path is on the clipboard (⌘⇧G then ⌘V in the file picker)',
      pathCopiedWin: '; the folder path is on the clipboard (paste it into the file picker\'s address bar)',
      plugin: 'Plugin v%v',
      guide: 'Guide',
      failed: 'That did not work: %e',
      unreachable: 'Could not read the plugin status; restart DSH and try again',
      launchErr: 'Local host failed to start: %e',
      cmdAutoRunWarn: 'Windows cmd AutoRun is configured: if it prints anything to stdout, it breaks the browser native messaging pipe.',
      protectedSites: 'Protected sites in Chrome: %n. DSH asks you before touching them; add or remove them from the DSH Bridge icon in Chrome\'s toolbar.',
    }

    const ru = {
      title: 'Управление Chrome',
      checking: 'Проверка…',
      connected: 'Подключено',
      paused: 'Пауза',
      disconnected: 'Не подключено',
      unsupported: 'Работает только на macOS, Windows и Linux',
      summaryOn: 'Подключено · вкладок под управлением: %n',
      summaryIdle: 'Подключено, вкладок под управлением нет',
      summaryOff: 'Chrome ещё не подключён — откройте, чтобы увидеть шаги',
      summaryPaused: 'Пауза: DSH не может работать с браузером',
      summaryCanceled: 'Пауза: вы нажали «Отмена» на панели отладки Chrome',
      summaryHandoff: 'DSH ждёт вас в Chrome',
      handoffWaiting: 'DSH остановился и ждёт, пока вы сделаете шаг в Chrome',
      handoffHow: 'Когда закончите, нажмите кнопку завершения на панели вверху страницы (или в DSH Bridge на панели инструментов Chrome) — DSH продолжит.',
      pausedCanceled: 'Вы нажали «Отмена» на панели отладки Chrome, поэтому включилась пауза.',
      storeBuild: 'Из магазина',
      localBuild: 'Локальная',
      controlling: 'Вкладок под управлением: %n',
      controllingIdle: 'Вкладок под управлением нет',
      releaseAll: 'Отпустить все',
      released: 'Все вкладки отпущены',
      allowControl: 'Разрешить DSH управлять браузером',
      allowControlHint: 'Выкл.: DSH не может трогать браузер. Включить обратно можно только через значок DSH Bridge на панели инструментов Chrome — сам DSH этого сделать не может.',
      resumeInChrome: 'Чтобы продолжить, нажмите значок DSH Bridge на панели инструментов Chrome и снова включите управление.',
      showCursor: 'Показывать курсор DSH',
      showCursorHint: 'Выкл. только скрывает курсор, клики и ввод продолжаются.',
      ownWindow: 'Новые страницы в отдельном окне',
      ownWindowHint: 'Страницы, которые открывает DSH, попадают в отдельное окно Chrome (ваши входы в аккаунты сохраняются), не засоряют ваше окно и не перехватывают фокус. Выкл.: фоновые вкладки в текущем окне.',
      ownWindowOld: 'Обновите расширение в Chrome, чтобы появился этот переключатель; пока новые страницы открываются фоном в текущем окне.',
      outdated: 'Расширение в Chrome устарело; обновите его, чтобы менять переключатели здесь.',
      setupTitle: 'Остался один шаг: добавить расширение в Chrome',
      setupStoreTitle: 'Расширение установлено, но ещё не подключено',
      setupStep1: 'Откройте в Chrome chrome://extensions и включите «Режим разработчика» справа вверху',
      setupStep2: 'Нажмите «Загрузить распакованное расширение» и выберите эту папку:',
      setupStep3: 'Как только расширение загрузится, здесь появится «Подключено»',
      setupStoreAlt: 'Проще: установить из Chrome Web Store, режим разработчика не нужен.',
      openStore: 'Открыть магазин',
      storeOpened: 'Страница магазина открыта в Chrome — нажмите «Установить»',
      setupStore1: 'Проверьте, что Chrome запущен, а расширение DSH Bridge включено',
      setupStore2: 'Если не помогло — перезапустите Chrome',
      openInstall: 'Открыть страницу установки',
      installOpened: 'Страница расширений открыта в Chrome',
      pathCopied: '; путь к папке скопирован (в окне выбора файлов ⌘⇧G, затем ⌘V)',
      pathCopiedWin: '; путь к папке скопирован (вставьте его в адресную строку окна выбора файлов)',
      plugin: 'Плагин v%v',
      guide: 'Инструкция',
      failed: 'Не получилось: %e',
      unreachable: 'Не удалось прочитать состояние плагина; перезапустите DSH и попробуйте снова',
      launchErr: 'Не удалось запустить локальный хост: %e',
      cmdAutoRunWarn: 'В Windows cmd настроен AutoRun: любой вывод в stdout обрывает канал native messaging браузера.',
      protectedSites: 'Защищённых сайтов в Chrome: %n. Прежде чем их трогать, DSH спросит вас; добавить или убрать их можно через значок DSH Bridge на панели инструментов Chrome.',
    }

    const fmt = (s, vars) => String(s).replace(/%([a-z])/g, (m, k) => (vars && k in vars ? String(vars[k]) : m))

    const CSS = `
.dcb{display:grid;gap:12px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}
.dcb-card{border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l));background:var(--dsw-alias-settings-card-fill,transparent);border-radius:12px;overflow:hidden}
.dcb-row{display:flex;align-items:flex-start;gap:12px;padding:12px 14px}
.dcb-row+.dcb-row{border-top:1px solid var(--dsw-alias-border-l)}
.dcb-main{flex:1;min-width:0;display:grid;gap:2px}
.dcb-title{font-weight:600;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dcb-sub{color:var(--dsw-alias-label-secondary);font-size:12px}
.dcb-hint{color:var(--dsw-alias-label-tertiary);font-size:12px;margin:0}
.dcb-dot{width:9px;height:9px;border-radius:50%;flex:none;margin-top:6px;background:var(--dsw-alias-label-tertiary)}
.dcb-dot[data-s=on]{background:var(--dsw-alias-state-success-primary,#34c759);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-success-primary,#34c759) 22%,transparent)}
.dcb-dot[data-s=paused]{background:var(--dsw-alias-state-warn-primary,#ff9f0a)}
.dcb-dot[data-s=off]{background:var(--dsw-alias-state-error-primary,#ff453a)}
.dcb-dot[data-s=handoff]{background:#4d6bfe;box-shadow:0 0 0 3px color-mix(in srgb,#4d6bfe 24%,transparent)}
.dcb-ask{margin-top:6px;padding:8px 10px;border-radius:10px;display:grid;gap:2px;background:color-mix(in srgb,#4d6bfe 10%,transparent)}
.dcb-ask b{font-weight:600}
.dcb-ask q{color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.dcb-tabs{margin:6px 0 0;padding:0;list-style:none;display:grid;gap:2px}
.dcb-tabs li{color:var(--dsw-alias-label-secondary);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dcb-steps{margin:6px 0 0;padding-left:18px;display:grid;gap:4px;color:var(--dsw-alias-label-secondary)}
.dcb-path{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;padding:1px 6px;border-radius:6px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);user-select:all}
.dcb-note{font-size:12px;padding:8px 12px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#ff9f0a) 12%,transparent);color:var(--dsw-alias-label-primary)}
.dcb-note[data-tone=ok]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#34c759) 12%,transparent)}
.dcb-note[data-tone=err]{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ff453a) 12%,transparent)}
.dcb-foot{display:flex;gap:10px;align-items:center;color:var(--dsw-alias-label-tertiary);font-size:12px}
.dcb-foot a{color:var(--dsw-alias-link);text-decoration:none}
.dcb-foot a:hover{text-decoration:underline}
.dcb-tag{font-size:11px;font-weight:500;padding:0 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l);color:var(--dsw-alias-label-secondary)}
.dcb-btn{font:inherit;font-size:12px;padding:4px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l);background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;white-space:nowrap}
.dcb-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dcb-btn:disabled{opacity:.45;cursor:default}
.dcb-switch{flex:none;margin-top:2px}`
    function ensureCss() {
      if (typeof document === 'undefined' || document.querySelector('style[data-plugin-css="dsh-chrome-bridge"]')) return
      const tag = document.createElement('style')
      tag.dataset.plugin = PKG
      tag.dataset.pluginCss = 'dsh-chrome-bridge'
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    // ── DSH 组件，拿不到就用朴素替身 ────────────────────────────────────────
    function Toggle({ checked, disabled, label, onChange }) {
      if (UI.Switch) return h('span', { className: 'dcb-switch' }, h(UI.Switch, { checked, disabled, label, onChange }))
      return h('input', { className: 'dcb-switch', type: 'checkbox', role: 'switch', 'aria-label': label, checked, disabled, onChange: (e) => onChange(e.target.checked) })
    }
    function Btn({ onClick, disabled, children, primary }) {
      if (UI.Button) return h(UI.Button, { variant: primary ? 'primary' : 'outline', size: 'sm', disabled, onClick }, children)
      return h('button', { type: 'button', className: 'dcb-btn', disabled, onClick }, children)
    }

    // ── 数据 ──────────────────────────────────────────────────────────────
    async function fetchState(action) {
      const res = await fetch(ROUTE, action
        ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(action), credentials: 'same-origin' }
        : { credentials: 'same-origin', cache: 'no-store' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res.json()
    }

    /*
     * 共享轮询：行卡片的一句话概要（Summary）和设置页（Page）常常同时挂着，各跑各的就是两倍请求。
     * 这里按订阅数开关一个 2.5 秒的定时器，结果推给所有订阅者；页面藏起来时不刷，切回前台立刻刷一次。
     * 两道防线，免得旧结果盖掉新结果：
     *   seq：每次请求带个序号，晚回来的旧序号不收；
     *   gen：写操作（act）开始和结束时各加一，期间发出或还没回来的读（load）一律作废 ——
     *        不然一个赶在 POST 生效前被服务端处理的 GET，回来会把刚点成功的「已暂停」又盖回去。
     */
    const shared = { state: null, error: '', subs: new Set(), timer: 0, inflight: null, inflightGen: -1, seq: 0, applied: 0, gen: 0, acting: 0 }
    function emit() { for (const fn of shared.subs) fn(shared.state, shared.error) }
    function take(my, s) {
      if (my < shared.applied) return
      shared.applied = my
      shared.state = s
      shared.error = ''
      emit()
    }
    function load() {
      if (shared.inflight && shared.inflightGen === shared.gen) return shared.inflight
      const my = ++shared.seq
      const g = shared.gen
      const stale = () => g !== shared.gen || shared.acting > 0
      const p = fetchState().then((s) => { if (!stale()) take(my, s) }, (e) => {
        if (stale() || my < shared.applied) return
        shared.error = String((e && e.message) || e)
        emit()
      }).finally(() => { if (shared.inflight === p) shared.inflight = null })
      shared.inflight = p
      shared.inflightGen = g
      return p
    }
    function onVisible() {
      if (document.visibilityState === 'visible') load()
    }
    function subscribe(fn) {
      shared.subs.add(fn)
      if (shared.subs.size === 1) {
        load()
        shared.timer = setInterval(() => {
          if (typeof document === 'undefined' || document.visibilityState !== 'hidden') load()
        }, 2500)
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
      }
      return () => {
        if (!shared.subs.delete(fn)) return
        if (!shared.subs.size) {
          clearInterval(shared.timer)
          shared.timer = 0
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
        }
      }
    }
    async function act(action) {
      const my = ++shared.seq
      shared.gen++
      shared.acting++
      let s
      try {
        s = await fetchState(action)
      } finally {
        shared.acting--
        shared.gen++
      }
      take(my, s)
      return s
    }

    function useBridgeState() {
      const [snap, setSnap] = useState(() => ({ state: shared.state, error: shared.error }))
      useEffect(() => subscribe((state, error) => setSnap({ state, error })), [])
      return { state: snap.state, error: snap.error, act }
    }

    function phaseOf(s) {
      if (!s) return 'checking'
      if (s.platform && !['darwin', 'win32', 'linux'].includes(s.platform)) return 'unsupported'
      if (!s.connected) return 'off'
      return s.paused ? 'paused' : 'on'
    }

    // ── 概要（行卡片上的一句话）────────────────────────────────────────────
    function Summary({ t }) {
      const { state } = useBridgeState()
      const p = phaseOf(state)
      if (p === 'checking') return t('checking')
      if (p === 'unsupported') return t('unsupported')
      if (p === 'off') return t('summaryOff')
      if (p === 'paused') return state.pauseReason === 'canceled_by_user' ? t('summaryCanceled') : t('summaryPaused')
      if (state.handoff) return t('summaryHandoff')
      return state.attachedCount ? fmt(t('summaryOn'), { n: state.attachedCount }) : t('summaryIdle')
    }

    // ── 设置页 ────────────────────────────────────────────────────────────
    function Page({ t }) {
      const { state, error, act } = useBridgeState()
      const [busy, setBusy] = useState(false)
      const [note, setNote] = useState(null)
      const p = phaseOf(state)
      const can = !!state && state.connected && !state.outdated && !busy

      const run = async (action, ok) => {
        setBusy(true)
        try {
          const s = await act(action)
          if (s.actionError) setNote({ tone: 'err', text: fmt(t('failed'), { e: s.actionError }) })
          else setNote(ok ? { tone: 'ok', text: typeof ok === 'function' ? ok(s) : ok } : null)
        } catch (e) {
          setNote({ tone: 'err', text: fmt(t('failed'), { e: String((e && e.message) || e) }) })
        } finally {
          setBusy(false)
        }
      }

      const statusTitle = { checking: t('checking'), on: t('connected'), paused: t('paused'), off: t('disconnected'), unsupported: t('unsupported') }[p]
      const ext = state && state.ext
      // 老扩展没有 handoff / pauseReason：都当没有，什么也不多显示
      const handoff = p === 'on' && state.handoff ? state.handoff : null
      const canceled = p === 'paused' && state.pauseReason === 'canceled_by_user'
      const protectedN = state && state.connected && Number.isInteger(state.protectedCount) ? state.protectedCount : 0
      const status = h('div', { className: 'dcb-card' },
        h('div', { className: 'dcb-row' },
          h('span', { className: 'dcb-dot', 'data-s': p === 'unsupported' ? 'off' : handoff ? 'handoff' : p }),
          h('div', { className: 'dcb-main' },
            h('div', { className: 'dcb-title' }, statusTitle,
              ext ? h('span', { className: 'dcb-tag' }, `${ext.store ? t('storeBuild') : t('localBuild')} v${ext.version}`) : null),
            state && state.connected
              ? h('div', { className: 'dcb-sub' }, state.attachedCount ? fmt(t('controlling'), { n: state.attachedCount }) : t('controllingIdle'))
              : null,
            state && state.tabs && state.tabs.length
              ? h('ul', { className: 'dcb-tabs' }, state.tabs.map((tab, i) => h('li', { key: i, title: tab.url }, tab.title || tab.url)))
              : null,
            handoff
              ? h('div', { className: 'dcb-ask', role: 'status' },
                h('b', null, t('handoffWaiting')),
                handoff.reason ? h('q', null, String(handoff.reason)) : null,
                h('span', { className: 'dcb-hint' }, t('handoffHow')))
              : null,
            canceled ? h('p', { className: 'dcb-hint' }, t('pausedCanceled')) : null,
            p === 'paused' ? h('p', { className: 'dcb-hint' }, t('resumeInChrome')) : null,
            // 受保护网站只报个数、只说去哪改：清单的增删和放行只能在 Chrome 里点，DSH 这边碰不了
            protectedN > 0 ? h('p', { className: 'dcb-hint' }, fmt(t('protectedSites'), { n: protectedN })) : null),
          state && state.connected
            ? h(Btn, { disabled: !can || !state.attachedCount, onClick: () => run({ action: 'releaseAll' }, t('released')) }, t('releaseAll'))
            : null))

      const setup = p === 'off' ? h('div', { className: 'dcb-card' },
        h('div', { className: 'dcb-row' },
          h('div', { className: 'dcb-main' },
            h('div', { className: 'dcb-title' }, state.store ? t('setupStoreTitle') : t('setupTitle')),
            state.store
              ? h('ol', { className: 'dcb-steps' }, h('li', null, t('setupStore1')), h('li', null, t('setupStore2')))
              : h('ol', { className: 'dcb-steps' },
                h('li', null, t('setupStep1')),
                h('li', null, t('setupStep2'), ' ', h('span', { className: 'dcb-path' }, state.extDir)),
                h('li', null, t('setupStep3'))),
            state.store ? null : h('p', { className: 'dcb-hint' }, t('setupStoreAlt'))),
          state.store ? null : h(Btn, { primary: true, disabled: busy, onClick: () => run({ action: 'install', via: 'store' }, t('storeOpened')) }, t('openStore')),
          h(Btn, { primary: !!state.store, disabled: busy, onClick: () => run({ action: 'install' }, (s) => t('installOpened') + (s.assist && s.assist.clipboard ? t(state.platform === 'win32' ? 'pathCopiedWin' : 'pathCopied') : '')) }, t('openInstall')))) : null

      const switches = state && state.connected ? h('div', { className: 'dcb-card' },
        h('div', { className: 'dcb-row' },
          h('div', { className: 'dcb-main' },
            h('div', { className: 'dcb-title' }, t('allowControl')),
            h('p', { className: 'dcb-hint' }, t('allowControlHint'))),
          h(Toggle, {
            label: t('allowControl'),
            checked: !state.paused,
            // 只能往「关」的方向拨：打开要去 Chrome 里点
            disabled: !can || state.paused,
            onChange: (on) => { if (!on) run({ action: 'pause' }) },
          })),
        h('div', { className: 'dcb-row' },
          h('div', { className: 'dcb-main' },
            h('div', { className: 'dcb-title' }, t('showCursor')),
            h('p', { className: 'dcb-hint' }, t('showCursorHint'))),
          h(Toggle, { label: t('showCursor'), checked: state.showCursor !== false, disabled: !can, onChange: (on) => run({ action: 'cursor', on }) })),
        // 商店里还没更新的老扩展没有这个设置（state 里没有 ownWindow）：照实说，开关不给点
        state.outdated ? null : h('div', { className: 'dcb-row' },
          h('div', { className: 'dcb-main' },
            h('div', { className: 'dcb-title' }, t('ownWindow')),
            h('p', { className: 'dcb-hint' }, 'ownWindow' in state ? t('ownWindowHint') : t('ownWindowOld'))),
          h(Toggle, { label: t('ownWindow'), checked: state.ownWindow !== false && 'ownWindow' in state, disabled: !can || !('ownWindow' in state), onChange: (on) => run({ action: 'window', on }) }))) : null

      const notes = [
        error && !state ? { tone: 'err', text: t('unreachable') } : null,
        p === 'off' && state && state.launchError ? { tone: 'err', text: fmt(t('launchErr'), { e: state.launchError }) } : null,
        p === 'off' && state && !state.launchError && state.autoRun ? { tone: 'warn', text: t('cmdAutoRunWarn') } : null,
        state && state.outdated ? { tone: 'warn', text: t('outdated') } : null,
        note,
      ].filter(Boolean)

      return h('div', { className: 'dcb' },
        status,
        setup,
        switches,
        ...notes.map((n, i) => h('div', { key: `n${i}`, className: 'dcb-note', 'data-tone': n.tone }, n.text)),
        h('div', { className: 'dcb-foot' },
          state && state.plugin ? h('span', null, fmt(t('plugin'), { v: state.plugin })) : null,
          h('a', { href: REPO, target: '_blank', rel: 'noopener noreferrer' }, t('guide'))))
    }

    function makeCard(boundT) {
      return function ChromeBridgeCard(props) {
        ensureCss()
        const t = typeof props.t === 'function' ? props.t : boundT
        return props.view === 'summary' ? h(Summary, { t }) : h(Page, { t })
      }
    }

    function apply(ctx) {
      const t = ctx.locale && typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : (k) => zh[k] || k
      if (ctx.locale && typeof ctx.locale.register === 'function') {
        ctx.effect(() => ctx.locale.register(NS, { zh, en, ru }), 'dsh-chrome-bridge: dictionaries')
      }
      const Card = makeCard(t)
      const mount = (name, key) => {
        const reg = () => ctx.slots.register({ name, key, locale: NS }, Card)
        ctx.effect(() => (typeof ctx.slots.inject === 'function' ? ctx.slots.inject(name, reg) : reg()), `dsh-chrome-bridge: ${name}`)
      }
      mount('plugins.bundle.config', PKG)
      mount('plugins.row.config', `${PKG}#${ROW}`)
    }

    exports.apply = apply
    exports.inject = ['slots', 'locale']
    return module.exports
  },
})

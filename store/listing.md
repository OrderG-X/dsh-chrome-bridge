# Chrome Web Store — listing copy (paste into the dashboard)

Everything below is meant to be copy-pasted as-is. `<…>` marks the few values you fill in yourself.

## Store listing tab

**Name** (75 chars max)

```
DSH Bridge
```

**Summary** (132 chars max). The dashboard shows this as "Summary from package": it comes from the extension's own `plugin/vendor/extension/_locales/<lang>/messages.json` (`extDescription`), so there is nothing to paste. Edit it there.

```
Lets DSH work in the Chrome you already use: real clicks and typing, a cursor you can see, and your own logins.
```

**Description**

```
DSH Bridge lets DSH (DeepSeek Harness), the AI agent running on your computer, work in the Chrome you already use — with your logins and your tabs. Sixteen native tools, one local extension. Chrome’s yellow debugging bar is its normal signal that DSH is controlling a tab. Click Cancel to pause safely and resume from the extension panel when you’re ready.

What it does:
• Faster text-first workflows — DSH can click in a single local request, run several steps with browser_batch, and return only what changed by default. DeepSeek and other text-only models can read, act and verify on ordinary pages and forms without screenshots; canvas-heavy pages guide DSH to switch to marked screenshots or coordinates.
• Real clicks and typing — clicks, typing, keys, scrolling, drag and drop and file pickers go through Chrome's own input system (the DevTools Protocol), so pages react just as they do to you.
• Sees the page — screenshots of the visible area, the whole page or a single element (cross-site iframe content is in the picture too). Screenshots can label clickable elements with numbers (Set-of-Mark) so the agent can act on what it sees, and are scaled down automatically to keep them small.
• Records what happened — one call saves a real animated .gif you can double-click to watch, plus a 3×3 keyframe sheet. Only if the agent explicitly asks for mp4 or webm does it use ffmpeg on your machine, and if ffmpeg is missing it saves the .gif instead.
• Debugs like DevTools — console and network inspection, response bodies, network mocks that keep working across reloads and downloads, and HAR 1.2 export in which tokens, cookies and API keys are redacted inside the extension before the file is written.
• Works across browsers and profiles — several Chrome or Edge profiles can be connected at once, and each tab can be addressed as profile:tabId.
• Protected sites, only if you add them — put your bank or payment site on a list and DSH must ask before it reads or acts there, in a separate confirmation window that a web page and the model cannot fake (a grant lasts 15 minutes). The list starts empty, so nothing changes until you add a site.
• A cursor you can watch — every action shows an on-page cursor with a small label saying what it is about to do. It shows up in screenshots too.
• A simple panel — click the toolbar icon to see whether everything is connected, which tabs DSH is working in and what it did recently. One switch stops all control; "Release all" lets go of every tab.
• Stays out of your way — pages DSH opens go into a separate background window of your Chrome (same logins), so your own window keeps its tabs and its focus. You can turn this off in the panel.
• Easy to stop — press Alt+Shift+X (in Chrome, from any tab) for an emergency stop, or the red "Stop DSH" button in the panel. While DSH works in a tab, Chrome shows its "is debugging this browser" bar: press Cancel and the extension pauses at once. Control comes back only when you turn it on again in the panel.
• Steps aside for you — if you use the keyboard or mouse in a page DSH is driving, it notices, pauses and asks you to hand control back when you are done. It never fights you for the page.
• Hands back to you — when a page needs your login, a verification code, two-factor confirmation or a payment approval, DSH pauses, shows a small banner on the page and a note in the panel, and waits for you to click "I'm done" before it continues.
• Your language — the panel follows Chrome's language: English, Chinese or Russian.

What you need:
• macOS, Windows or Linux with Chrome 116 or newer. DSH includes Node.js. A standalone cb installation needs Node.js 18 or newer.
• DSH with the dsh-chrome-bridge plugin: on DSH's Plugins page, click "Add plugin" and enter dsh-chrome-bridge. The plugin sets up a small local helper program that this extension talks to.
Without that helper the extension does nothing, and its panel tells you what is missing.

New in 2.2.0: opt-in snapshots can find controls in closed shadow roots. Cross-site iframe actions report the target frame’s changes. On macOS, the optional dsh-mac-computer-use companion can handle native file dialogs.

Privacy: the extension has no server and no analytics, makes no outside requests of its own and opens no network port. It reads a page only when DSH on your computer asks, and passes it to DSH over a local channel only your user account can use (a private Unix socket on macOS and Linux; on Windows a named pipe that needs a token kept in your own user folder). Recordings are encoded on your machine; the protected-site list you create lives only in Chrome's local storage on that machine; HAR exports are redacted inside the extension before the file is written. What DSH does next — including sending anything to the AI model provider you chose in DSH — is up to DSH and your settings. All of its code, including the on-page cursor, ships inside the package; it never loads remote code. Version 2.2.0 adds no new Chrome permissions, so an existing install updates without being disabled and needs no new approval.

Privacy policy: https://github.com/OrderG-X/dsh-chrome-bridge/blob/main/PRIVACY.md
Source code and issues: https://github.com/OrderG-X/dsh-chrome-bridge
```

**Category**

```
Developer Tools
```

**Language** — English is the default. The package ships `_locales/en`, `zh_CN`, `zh_TW` and `ru`, so the dashboard also offers those languages: paste the zh_CN copy below into 中文（简体） and the ru copy into Русский (中文（繁體）can stay empty — it falls back to English). The popup itself follows Chrome's UI language (Chinese, Russian, otherwise English).

**Homepage URL**

```
https://github.com/OrderG-X/dsh-chrome-bridge
```

**Support URL**

```
https://github.com/OrderG-X/dsh-chrome-bridge/issues
```

**Privacy policy URL**

```
https://github.com/OrderG-X/dsh-chrome-bridge/blob/main/PRIVACY.md
```

## 中文商品详情（zh_CN）

在「商品详情」顶部的语言下拉里选 **中文（简体）**，把下面两段贴进去（名称、类别、网址都跟英文一样，不用再填）。

**Summary (zh_CN)**（132 字以内；就是扩展里 `_locales/zh_CN/messages.json` 那句，后台显示为「软件包中的摘要」，不用贴）

```
让 DSH 直接操作你正在用的 Chrome：真点击、真输入，页面里看得到它的光标，你的登录状态都在。
```

**Description (zh_CN)**

```
DSH Bridge 让你电脑上的 DSH（DeepSeek Harness）智能体直接操作你正在用的 Chrome——用你的登录状态、你的标签页。十六个原生工具，一个本地扩展。看到 Chrome 的调试黄条是正常的，它提醒你 DSH 正在控制标签页。点「取消」即可安全暂停，需要时再从扩展面板恢复。

能做什么：
• 极速纯文字操作——一次本地请求完成点击，browser_batch 一次跑多步，默认只回看页面变化，节省 Token。DeepSeek 等纯文本模型也能在常规网页和表单上完成读取、操作和核验，无需截图；大面积画布页则会自动提示改用标注截图或坐标。
• 真点击、真输入——点击、打字、按键、滚动、拖拽、选文件，都走 Chrome 自己的输入通道（开发者工具协议），网页的反应和你亲手操作一样。
• 看得见页面——能截可见区域、整页或单个元素（跨站 iframe 里的内容也照样在画面里）；截图可以给可点元素标上编号（Set-of-Mark），还会自动等比缩小省体积。
• 录下来——一次调用直接保存双击就能看的 GIF 动图，另附 3×3 关键帧拼图。只有明确要 mp4 / webm 时才用你本机的 ffmpeg，没装就保底存 GIF。
• 像开发者工具一样查——控制台、网络请求、响应内容；网络 Mock 在刷新页面、下载文件后照样生效；导出的 HAR 1.2 在扩展内先把 Token、Cookie、API Key 脱敏，再写进文件。
• 多浏览器 / 多 Profile——可以同时连着几个 Chrome / Edge 的 Profile，标签页用 profile:tabId 指代。
• 受保护网站（只有你加了才生效）——把银行、支付网站加进清单后，DSH 读它或操作它之前必须先在独立确认窗里问你，网页和模型都伪造不了（放行 15 分钟）。清单默认是空的，你不加就一点不打扰。
• 看得见它在干什么——每一步都会在页面上显示一个光标，旁边写着它要做什么，截图里也看得到。
• 简单的面板——点工具栏图标，就能看到连没连上、DSH 正在操作哪些标签页、最近做了什么。一个开关停掉所有控制，「全部放开」一键放开所有标签页。
• 不打扰你——DSH 新开的页放进你 Chrome 里一个单独的后台窗口（登录状态一样），你自己的窗口不多标签页、不抢焦点。不想要可以在面板里关掉。
• 随时能叫停——按 Alt+Shift+X 随时急停，面板里还有一个醒目的红色「停止 DSH」按钮。DSH 操作期间，Chrome 会一直显示「正在调试此浏览器」的提示条，点「取消」它立刻暂停。要恢复控制，只能由你在面板里手动打开。
• 会给你让路——你在 DSH 正在操作的页面里动键鼠时，它会察觉并暂停覆盖，等你说一声再继续，不跟你抢页面。
• 需要你时交回给你——登录、验证码、两步验证、确认支付这类必须本人来的步骤，DSH 会暂停，在页面上弹一条小提示、面板里也提示，等你点「我已完成」再接着做。
• 跟着你的语言——面板跟随 Chrome 的语言：中文、英文、俄文。

需要什么：
• macOS、Windows 或 Linux，使用 Chrome 116 或更新版本。DSH 已内置 Node.js，只有独立运行 cb 命令行时才需要 Node.js 18 或更新版本。
• DSH 装上 dsh-chrome-bridge 插件：在 DSH「插件」页点「添加插件」，填 dsh-chrome-bridge。插件会装好一个本机程序，扩展就是和它对话。
没有这个本机程序时，扩展什么也不做，面板会告诉你差哪一步。

2.2.0 新增按需读取闭合 Shadow DOM 控件、跨站框架动作后局部增量回看，以及 macOS 原生文件对话框的 dsh-mac-computer-use 可选提示。

隐私：扩展没有服务器、没有统计，自己不发任何外部请求，也不开网络端口。只有你电脑上的 DSH 要求时，它才读取页面，并通过只有你这个系统用户能用的本地通道交给 DSH（macOS、Linux 上是私有的 Unix socket；Windows 上是要凭你用户目录里的令牌才能用的命名管道）。录屏在你本机编码；你建立的受保护网站清单只存在这台机器的 Chrome 本地存储里；HAR 在扩展内脱敏后才写文件。DSH 之后怎么用这些内容——包括发给你在 DSH 里选的模型服务商——由 DSH 和你的设置决定。扩展的全部代码（包括页内光标）都随包内置，不加载任何远程代码。2.2.0 没有新增任何 Chrome 权限，老用户自动更新，不会被停用，也不用重新授权。

完整隐私政策：https://github.com/OrderG-X/dsh-chrome-bridge/blob/main/PRIVACY.md
源码和问题反馈：https://github.com/OrderG-X/dsh-chrome-bridge
```

## Русское описание (ru)

在「商品详情」顶部的语言下拉里选 **Русский**，把下面这段贴进「说明」（摘要来自扩展里的 `_locales/ru/messages.json`，不用贴）。

**Description (ru)**

```
DSH Bridge позволяет DSH (DeepSeek Harness) — ИИ-агенту, который работает на вашем компьютере, — действовать в вашем обычном Chrome: с вашими входами в аккаунты и вашими вкладками. Шестнадцать встроенных инструментов в одном локальном расширении. Жёлтая полоса отладки — обычное уведомление Chrome об управлении вкладкой. Нажмите «Отмена», чтобы безопасно приостановить DSH. Возобновить управление можно в панели расширения.

Что умеет:
• Быстрая работа через текст — один локальный запрос на клик, несколько шагов за вызов browser_batch и только изменения страницы по умолчанию. DeepSeek и другие текстовые модели могут читать обычные страницы и формы, выполнять действия и проверять результат без снимков экрана; на страницах с большим canvas расширение подскажет перейти на снимок с номерами или координаты.
• Настоящие клики и ввод — клики, набор текста, клавиши, прокрутка, перетаскивание и выбор файлов идут через собственный механизм ввода Chrome (DevTools Protocol), поэтому страница реагирует так же, как на ваши действия.
• Видит страницу — снимки видимой области, всей страницы или отдельного элемента (содержимое межсайтовых iframe тоже попадает в кадр); на снимке можно пронумеровать кликабельные элементы (Set-of-Mark), а размер автоматически уменьшается.
• Записывает происходящее — один вызов сохраняет настоящий анимированный GIF, который открывается двойным щелчком, плюс сетку ключевых кадров 3×3. Только если явно запрошены mp4 или webm, используется ffmpeg на вашей машине; без него сохраняется GIF.
• Отладка как в DevTools — консоль, сетевые запросы, тела ответов; сетевые моки работают и после перезагрузки страницы, и после скачивания; экспорт HAR 1.2 очищает токены, cookie и API-ключи ещё внутри расширения, до записи файла.
• Несколько браузеров и профилей — можно подключить несколько профилей Chrome или Edge; вкладка адресуется как profile:tabId.
• Защищённые сайты — только если вы их добавите: банк или платёжный сайт попадает в список, и DSH обязан спросить разрешение в отдельном окне, которое не подделать ни странице, ни модели (разрешение действует 15 минут). Список по умолчанию пуст, без вашего участия ничего не меняется.
• Видно, что он делает — при каждом действии на странице появляется курсор с подписью о том, что он собирается сделать. Его видно и на снимках.
• Простая панель — нажмите значок на панели инструментов: видно, всё ли подключено, в каких вкладках работает DSH и что он делал недавно. Один переключатель останавливает всё управление, «Отпустить все» освобождает все вкладки.
• Не мешает — страницы, которые открывает DSH, попадают в отдельное фоновое окно вашего Chrome (с теми же входами), а ваше окно сохраняет свои вкладки и фокус. Это можно отключить в панели.
• Легко остановить — нажмите Alt+Shift+X в любой момент для аварийной остановки или красную кнопку «Остановить DSH» в панели. Пока DSH работает во вкладке, Chrome показывает полосу «…отлаживает этот браузер»: нажмите «Отмена», и расширение сразу приостановится. Вернуть управление можно только вручную, в панели.
• Уступает вам — если вы пользуетесь клавиатурой или мышью на странице, которой управляет DSH, он это замечает, приостанавливается и ждёт, пока вы вернёте управление. Он не спорит с вами за страницу.
• Передаёт управление вам — когда нужен ваш вход, код подтверждения, двухфакторная проверка или подтверждение платежа, DSH приостанавливается, показывает небольшую плашку на странице и заметку в панели и ждёт, пока вы нажмёте «Готово», прежде чем продолжить.
• На вашем языке — панель следует языку Chrome: русский, английский или китайский.

Что нужно:
• macOS, Windows или Linux с Chrome 116 или новее. Node.js входит в DSH. Для отдельного запуска cb нужен Node.js 18 или новее.
• DSH с плагином dsh-chrome-bridge: на странице «Плагины» (Plugins) в DSH нажмите «Добавить плагин» (Add plugin) и введите dsh-chrome-bridge. Плагин установит небольшую локальную программу, с которой и общается это расширение.
Без этой программы расширение ничего не делает, а панель подскажет, чего не хватает.

В 2.2.0 снимки по запросу находят элементы в закрытом Shadow DOM, действия показывают изменения в целевом межсайтовом фрейме, а системные файловые диалоги macOS можно обработать через дополнительный плагин dsh-mac-computer-use.

Конфиденциальность: у расширения нет сервера и аналитики, оно само не делает внешних запросов и не открывает сетевых портов. Страницу оно читает только по запросу DSH на вашем компьютере и передаёт её DSH по локальному каналу, доступному только вашей учётной записи (закрытый Unix-сокет в macOS и Linux; в Windows — именованный канал, для доступа к которому нужен токен из вашей папки пользователя). Запись кодируется на вашей машине; список защищённых сайтов хранится только в локальном хранилище Chrome на этой машине; HAR очищается внутри расширения до записи файла. Что DSH делает дальше — в том числе отправляет ли что-то выбранному в DSH поставщику ИИ-модели, — зависит от DSH и ваших настроек. Весь код расширения, включая курсор на странице, входит в пакет: удалённый код не загружается. Версия 2.2.0 не запрашивает новых разрешений Chrome, поэтому обновление проходит без отключения расширения и без нового подтверждения.

Политика конфиденциальности: https://github.com/OrderG-X/dsh-chrome-bridge/blob/main/PRIVACY.md
Исходный код и вопросы: https://github.com/OrderG-X/dsh-chrome-bridge
```

## Privacy practices tab

**Single purpose description**

```
Bridge the user's own Chrome to a locally running DSH agent, so that agent can read and operate the pages the user points it at.
```

**Justification per permission** (one box each; paste the matching line)

- `debugger`:
```
Required to dispatch real Chrome DevTools Protocol input events (mouse, keyboard, scrolling, drag, file chooser), to read the DOM, console and network activity of the tab the user asked the agent to work on, and — only on that same tab — to serve network mocks (Fetch domain), record a HAR and capture screencast frames for an animated GIF the user asked for. Chrome shows a permanent debugging banner while attached, and the user can cancel it at any time — cancelling pauses the bridge until the user resumes it in the panel, or presses Alt+Shift+X to stop it outright.
```
- `tabGroups`:
```
Puts the tabs an agent is currently driving into one labelled tab group, and takes the group apart as soon as it lets go, so the user can see at a glance which pages are under control. No tab data leaves the machine.
```
- `tabs`:
```
Required to list the user's tabs (title and URL) so the agent can pick the right one, and to open, close, focus or reload a tab when the user asks for it.
```
- `scripting`:
```
Injects small local UI/control helpers into the tab the user's own agent is currently working on: the packaged on-page cursor overlay (in-page-cursor.js), a temporary favicon link showing a small mouse, an isolated-world user-input detector (records only that the user clicked or typed so the agent yields, never which key or content), and the isolated-world handoff banner when waiting for the user. The same isolated-world scripts are injected into subframes of that tab — including cross-site iframes — so the agent can read and operate content the user can already see there. No other tab is touched, and nothing is sent anywhere.
```
- `nativeMessaging`:
```
The only channel to the local helper process that performs the work. It is a stdio pipe to an executable the user installed on the same machine; the extension never talks to a remote server.
```
- `alarms`:
```
Keeps the MV3 service worker alive while a debugging session is attached, so long-running user actions do not get interrupted when the worker would otherwise be suspended.
```
- `storage`:
```
Stores the extension's own small local settings (for example whether the on-page cursor is enabled) and the protected-site list the user builds by hand in the popup. That list never leaves the machine and is never written to logs.
```
- Host permission `<all_urls>`:
```
The agent works on whatever page the user points it at, and the on-page cursor overlay must be able to draw on any page. The extension reads a page only while the user's own local agent is operating on it.
```

No other permissions are requested or needed. **Version 2.2.0 adds no permission and no host permission** — the list above is unchanged from 1.x, so existing installs update without a "disabled" prompt or a new approval. The Alt+Shift+X emergency stop is a `commands` entry in the manifest: it shows no permission prompt and adds no warning, and the user can rebind or disable it at `chrome://extensions/shortcuts`.

**Remote code** — answer **No**.

Everything the extension itself runs ships inside the package: the background service worker, the popup, the protected-site confirmation window, the welcome page and the on-page cursor `in-page-cursor.js`. Nothing is fetched at runtime, and the cursor is injected from the packaged file with `chrome.scripting.executeScript({ files: ["in-page-cursor.js"] })`, never from a string.

The agent can explicitly run page JavaScript in a tab with `browser_eval`, as it could in DevTools. It runs inside that page with `userGesture: false` by default.

On a web page it only does what the user's own local DSH agent asks for at that moment, over `chrome.debugger`, on the site the user pointed it at: real input events, DOM/text/screenshot reads, and a short whitelist of CDP methods. `Target.*`, `Browser.*`, `Storage.*` and `DOM.setFileInputFiles` are refused. This matches PRIVACY.md line for line.

**Data usage** — the extension itself collects and transmits nothing; it reads page content locally and hands it to the locally running agent the user installed. Tick the data types the extension *accesses* (website content, browsing activity) and answer "no" to selling/transferring for unrelated purposes; the privacy policy above states exactly that.

## Test instructions tab (for the reviewer)

The dashboard box ("其他说明") takes **500 characters max**. The block below is 486 characters.

```
No local helper → panel says "not connected" (expected).
Standalone cb check (Node.js 18+):
git clone https://github.com/OrderG-X/dsh-chrome-bridge
cd dsh-chrome-bridge
node -e "import('./plugin/setup.js').then(m=>m.ensureInstalled())"
Press Reconnect in the panel; it turns green. Then (cb = ~/.dsh/bin/cb, Windows: %USERPROFILE%\.dsh\bin\cb.cmd):
cb open https://example.com --front
cb click active 100 100
Expect cursor, tab group, debug bar; cb profiles works. Alt+Shift+X stops it.
```

The setup command registers the local helper for the existing store extension. The coordinate click on example.com shows the on-page cursor, the "DSH at work" tab group and Chrome's debugging bar. On Windows, use Command Prompt and replace `cb` with the path shown above.

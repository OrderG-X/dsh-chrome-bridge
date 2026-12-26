<div align="center">

<img src="assets/hero.svg" alt="dsh-chrome-bridge — 让 DSH 的 agent 在你正在用的 Chrome 里动手" width="760" />

<p>
  <a href="https://github.com/OrderG-X/dsh-chrome-bridge/releases"><img src="https://img.shields.io/github/v/release/OrderG-X/dsh-chrome-bridge?label=release&color=4D6BFE" alt="release" /></a>
  <img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT" />
  <a href="https://chromewebstore.google.com/detail/bippcbbbipppmhjkjomgdnjbooecbimo"><img src="https://img.shields.io/chrome-web-store/v/bippcbbbipppmhjkjomgdnjbooecbimo?label=Chrome%20Web%20Store&logo=googlechrome&logoColor=white&color=4285F4" alt="Chrome Web Store" /></a>
  <img src="https://img.shields.io/badge/chrome-%E2%89%A5%20116-4285F4?logo=googlechrome&logoColor=white" alt="Chrome >= 116" />
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-000000" alt="macOS | Windows | Linux" />
  <img src="https://img.shields.io/badge/standalone%20CLI-Node.js%2018%2B-43853d?logo=node.js&logoColor=white" alt="独立命令行使用 Node.js 18+" />
  <img src="https://img.shields.io/badge/CDP-chrome.debugger-4D6BFE" alt="chrome.debugger" />
</p>

<p>
  <a href="README.md">English</a> ·
  <a href="README.zh.md"><b>简体中文</b></a> ·
  <a href="docs/NOTES.zh.md">开发踩坑记录</a>
</p>

</div>

---

**让 DSH 极速操作你正在用的 Chrome，纯文本模型也能用。** 沿用你的标签页和登录状态，完成点击、填表和结果核验。

> **一句话**：DeepSeek Harness（DSH）插件，让模型直接操作你平时用的 Chrome：打开网页、点击、打字、填表、读网页、截图、多标签页，用的是你已有的登录状态。
>
> **什么时候用**：「帮我在网页上填个表」「打开这个后台看一下」「给这个网站截个图」，凡是要在浏览器里动手的事。
>
> **安装**：在 macOS、Windows 或 Linux 上使用 Chrome 116+。打开 DSH「插件」页，添加 `dsh-chrome-bridge`，重启 DSH，再从 [Chrome 应用商店](https://chromewebstore.google.com/detail/bippcbbbipppmhjkjomgdnjbooecbimo) 安装 DSH Bridge。DSH 已内置 Node.js。只有独立运行 `cb` 命令行时才需要 Node.js 18+。
>
> **看到 Chrome 调试黄条是正常的。** 这是 Chrome 在提醒你 DSH 正在控制标签页。点「取消」即可安全暂停，需要时再从扩展面板恢复。
>
> **同一套可见光标。** 网页交给 Chrome Bridge，Mac 原生 App 交给 [Mac Computer Use](https://github.com/OrderG-X/dsh-mac-computer-use)。

![页内光标在真实页面上操作](assets/cursor-demo.gif)

<sub>每次点击都会有个小光标飞到目标上，并标出它在干什么。干活时页面四边有一圈淡淡的流光，要点的元素会描一圈边。光标**会进截图**，流光和描边不会，免得干扰模型看图。</sub>

## v2.2.0

- 用 `browser_read what=snapshot source=ax` 按需查找主文档闭合 Shadow DOM 的控件。编号支持点击、聚焦、悬停和键入。默认 `source=dom` 保留原有快速路径。
- 操作跨站 iframe 编号后，回执会显示目标框架的局部增量。目标文档无法核验时会提示重读。
- macOS 上装有可选的 `dsh-mac-computer-use` 时，文件和下载相关提示可引导操作原生对话框。Chrome 权限不变。

## 🆕 v2.1 极速操作，纯文本模型也能完成网页任务

- **单跳极速点击**：一次本地请求就能在扩展内定位编号、完成点击并返回结果。
- **一次调用跑多步**：`browser_batch` 按顺序点击、填表和等待，完成后统一回看页面。
- **默认只回看变化**：`observe="diff"` 只返回有变化的内容，省下重复阅读页面的 Token。
- **零截图完成常见流程**：DeepSeek 等纯文本模型可通过编号快照读取、操作并核验网页，完成常规填表、搜索和后台操作。

### v2.0 的功能也都在

- **`browser_record`** —— 第 15 个工具。一次调用把标签页录成双击就能看的 GIF 动图（纯 JS 编码器、零依赖，另附 3×3 关键帧拼图）。只有在明确要 `format=mp4|webm` 时才调用本机 `ffmpeg`，没装就自动保底 `.gif`。
- **编号截图** —— `marks: true` 给画面里的可点元素画上 Set-of-Mark 编号（后台 `OffscreenCanvas` 绘制，不碰页面 DOM）并附编号图例；`maxWidth`（默认 1280，`0` 关闭）自动等比缩小省 token。
- **跨站 iframe 穿透** —— `browser_read`（snapshot / text）、`browser_click`、`browser_input`、`browser_fill` 现在能进跨源 iframe 操作，用的是已有的 `scripting` 权限和隔离世界，不需要新权限（跨站框架里的文件上传仍不支持）。
- **网络 Mock + 脱敏 HAR** —— `browser_devtools` 新增 `mock` / `unmock` / `mocks` / `har_start` / `har_export`。Mock 刷新页面、下载文件后照样生效；HAR 1.2 在扩展内先把 Authorization / Cookie / API Key / Token / 敏感字段脱敏，再以 `0600` 独占创建写盘。
- **多浏览器 / 多 Profile 同时连** —— 每个宿主注册到 `hosts/<pid>.json`；可用 `browser_tabs action=profiles`、`profile` 参数、`profile:tabId` 写法、`cb profiles`、`cb --host` / `--profile`。同一浏览器的解压版和商店版会被识别为重复安装，自动择高版本。
- **受保护网站、欢迎页、更硬的确认** —— 清单默认是空的，只放你自己在弹窗里加的域名；读或操作前先弹带 nonce 的确认小窗（默认聚焦「拒绝」、`Esc` 即拒绝、放行只给 15 分钟）。红色 **Stop DSH（Alt+Shift+X）** 更醒目；`welcome.html` 只在商店首次安装时打开一次。
- **权限零新增** —— manifest 仍然只要 `debugger`、`tabs`、`scripting`、`tabGroups`、`alarms`、`nativeMessaging`、`storage` 和 `<all_urls>`，老用户自动更新，不会被停用。

## ✨ 为什么还要再造一个

现有方案每次都要你点一下：

| 方案 | 毛病 |
|---|---|
| `chrome-devtools-mcp --autoConnect` | **每次**连接 Chrome 都弹"要允许远程调试吗" |
| Browser MCP（商店扩展） | **每个标签页**都要点扩展图标 → Connect |
| 各种 WebSocket 桥 | 开一个 TCP 端口，谁连上都能用 |
| **dsh-chrome-bridge** | 没有要点的东西，也没有在监听的端口 |

三点关键差异：

- 🔌 **native messaging，不开端口** —— 扩展通过 Chrome 的原生消息管道跟本地 Node 宿主通信；CLI 通过一个 `0600` 的 Unix socket 找宿主，还带 token 校验。没有 TCP 端口可扫，没有 origin 可伪造
- 🎯 **`chrome.debugger`，不是注入脚本** —— 点击和按键走真实 CDP `Input.*` 事件，带 user gesture：弹窗能开、焦点正常、那些拒绝合成事件的站点也照常工作。顺带白拿截图、网络、console 和任意 CDP
- 👀 **人看得见的光标** —— 半透明的蓝色箭头带个「🌐 DSH」名牌，沿弧线滑到目标，名牌写着它在干什么（点击 / 输入 / 拖拽 / 滚动），点下去有一圈淡波纹。跟 [dsh-mac-computer-use](https://github.com/OrderG-X/dsh-mac-computer-use) 的桌面光标是同一套样式（那边实心、名牌是显示器图标），一眼分得清是在浏览器里还是桌面上。盖得住弹框和全屏，换页面也接着上一页的位置。它渲染在页面里，所以**会出现在截图里**

## 🏗 架构

```
DSH 的 agent（harness 自带，本仓库不提供）
  ├── browser_* 原生工具（DSH 插件） ─┐
  └── cb CLI          （命令行）     ─┤
                                     ▼
                    Unix socket  /tmp/dsh-bridge-<uid>/   (0700 目录 + token)
                                     ▼
                    Node 原生宿主  ←─ native messaging (stdio) ─→  Chrome 扩展 (MV3)
                                                                        │ chrome.debugger
                                                                        ▼
                                                                   真实 CDP
```

**本仓库不含 agent** —— 上面那个 agent 是 DSH（harness）自带的，我们只给它一双手。

扩展 ID 由 `plugin/vendor/extension/manifest.json` 里的公钥固定，所以**每台机器上装的 ID 都一样**，注册文件不用改。商店版有商店分配的 ID，宿主两个都认。

## 🚀 安装

**DSH 兼容性：** 适配 0.3.x / 0.4.x 系列（含 alpha、beta、RC 预览更新）。包声明 `<0.5.0-0`，不新增最低版本限制，既有旧版仍可安装。已在 macOS、Windows 实测 0.3.0-rc.4、0.3.0-rc.5 与 0.4.0-alpha.1；其余允许安装的构建不代表已经逐一实测。0.5.x 及以后暂不支持。

**宿主就在插件包里。** 装插件时它会把原生宿主和 MV3 扩展复制到固定位置、并替你写好 native messaging 注册 —— 不用 `git clone`、不用跑 `install.sh`、不用 `python3`。

在 **macOS、Windows 或 Linux** 上使用 **Chrome 116+**。DSH 插件使用 DSH 内置的 Node.js。独立运行 `cb` 命令行才需要另外安装 **Node.js 18+**。

**1.** 侧栏 → **插件** → **添加插件** → 填这个包名 → 安装 → 启用 → **重启 DSH**：

```
dsh-chrome-bridge
```

这是 npm 包：按包名装时，DSH 连不上 npm 官方源会自动改用国内镜像（npmmirror），不经过 GitHub。也可以粘贴发布包地址 `https://github.com/OrderG-X/dsh-chrome-bridge/releases/latest/download/dsh-chrome-bridge.tgz`，那样要能连上 GitHub。

**2.** 插件首次加载会自己装好宿主（`~/.dsh/chrome-bridge`、`~/dsh-bridge-extension`，以及 Chrome `NativeMessagingHosts` 里的 `com.dsh.bridge.json`）。剩下只差把扩展装进 Chrome，两种装法选一个：

**推荐：从 Chrome 应用商店装** —— 打开 [DSH Bridge 商店页](https://chromewebstore.google.com/detail/bippcbbbipppmhjkjomgdnjbooecbimo) → **添加至 Chrome**。不用开发者模式，扩展以后也会自动更新。

**或者：加载未打包的扩展**（想用仓库里最新的扩展时）。Chrome 137+ 移除了 `--load-extension`，这一下得你自己点，插件会把你送到那一下面前：

- 第一次有 `browser_*` 工具发现没宿主可连时，它会**在后台标签页打开 `chrome://extensions`**，并**把 `~/dsh-bridge-extension` 复制进剪贴板**（每个会话只做一次；报错文字里也写着这几步）；
- 文件框里按 **⌘⇧G** → **⌘V** → 回车 就选好了，不用在目录树里翻（Windows：粘进文件框顶上的地址栏 → 回车；Linux：**Ctrl+L** → 粘贴 → 回车）。

一辈子做一次：

1. 打开 `chrome://extensions`
2. 右上角打开**开发者模式**
3. **加载未打包的扩展程序** → **⌘⇧G** → **⌘V** → 回车（路径已经在剪贴板里；Windows / Linux 见上一条）

用源码装的话，一条 `./bridge setup` 就把这套走完：装宿主、打开页面、复制路径，然后**等你点完自动检测**，连上会打 ✅。

**3.** 验证（`cb` 命令行也顺带装好了）：

```bash
cb status     # 宿主 pid … | 扩展连接: ✅
cb tabs
```

第 2 步没做之前，`browser_*` 工具会**带着这几步明确报错**，不会静默失败。

**想让 DSH 往网页里上传文件**：在 `chrome://extensions` 点开 DSH Bridge 的**详情**，打开**允许访问文件网址**（Chrome 默认关着，关着时上传会失败；扩展面板里也有一行「上传文件 · 去打开」）。打开后，DSH 点了网页上的上传按钮，系统的选文件窗口不会弹出来，文件直接由它塞进去。

### 🧩 十六个原生工具

| 工具 | 干什么 |
|---|---|
| `browser_tabs` | 列 / 找 / 开 / 关 / 切标签页（`open` 支持 `wait="dom"` 和默认 `observe="diff"`）；**`profiles` 看所有已连接的浏览器 / Profile**，`profile` 指定目标 |
| `browser_read` | **给能点/能填的元素编号**（`snapshot`，**同源和跨站 iframe 都列出；跨站框架里的元素是高位编号（≥ 10001，和主文档不冲突），照样用 `ref` 操作**；新增 `mode="page"` 混排正文段落与交互元素，页内计算 `diff=true`、`scope=viewport`、`query`、`limit` / `cursor` 翻页）/ 读文字 / **Markdown** / **表格** / HTML / 属性 / 页面信息 |
| `browser_click` | 单跳极速点击：按编号（`ref`）、选择器、文字或坐标点；支持 `button`、`count`、`expect` 与默认 `observe="diff"`；跨站 iframe 里也能点；还会报告**是什么挡住了目标**、以及 `window.open` 新开页的 `tabId` |
| `browser_input` | 输入（支持 `clear` / `submit`） / 填值 / 勾选 / 按键 / 选下拉 / 传文件 / 悬停 / 极速滚动，默认 `observe="diff"`；跨站 iframe 里能输入、选下拉、悬停、滚动，传文件仍限主文档 |
| `browser_fill` | **一次填一整张表**：`fields` 里每项是 `{ ref, value }`（复选框写 **`{ ref, action: "check", checked }`**，下拉加 `action: "select"`），可选 `submitRef`、`expect` 与默认 `observe="diff"` |
| `browser_nav` | 跳转网址、**后退 / 前进 / 刷新**，支持 `wait="dom"|"load"|"idle"|"none"`（默认 `dom`）、`expect` 与默认 `observe="diff"` |
| `browser_batch` | **一次调用连贯执行 1–12 步**（仅限安全步骤：`click`/`type`/`key`/`select`/`check`/`fill`/`hover`/`scroll`/`wait`/`nav`），只在末尾观察一次页面；遇跳转、弹窗、受保护网站、报错或人工接管立即停步 |
| `browser_screenshot` | 截图，**以图片返回**（视口 / 整页 / 元素）；**默认 JPEG**；**`marks: true`** 给可点元素标编号并附图例（Set-of-Mark），**`maxWidth`**（默认 1280，`0` 关闭）自动缩小省 token |
| `browser_eval` | 页面里跑 JS |
| `browser_wait` | 等元素、**文字、网址或某个请求的网址**（`responseUrl`）出现；可以**等网络空闲**（`network: "idle"`）、**等新标签页**（`newTab: true`），或等它消失（`gone`） |
| `browser_dialog` | 放行 alert / confirm / prompt |
| `browser_drag` | 拖拽：按编号、选择器、**可见文字**或坐标；HTML5 拖放和靠鼠标拖的组件（滑块、排序列表）都行 |
| `browser_download` | **下载文件**到「下载」文件夹或会话工作目录，保留已有同名文件。**`click: true`** 点击网页自己的导出按钮，可捕获符合条件的文件响应（上限 45 MB）或 `blob:` / `data:` 下载（上限 300 MB）。 |
| `browser_devtools` | **控制台输出 + 未捕获的 JS 报错、网络请求（状态码、耗时）、某个请求的返回内容**；**`mock` / `unmock` / `mocks`** 模拟响应（刷新、下载后仍生效），**`har_start` / `har_export`** 导出 HAR 1.2（扩展内先脱敏） |
| `browser_handoff` | **把页面交回给你**：登录、验证码、两步验证、确认支付这类必须本人来的步骤，它会暂停，在页面上弹一条小浮条、面板里也提示，等你点 **「我已完成」** 才继续 |
| `browser_record` | **把标签页录成真正的 GIF 动图**（纯 JS 编码、零依赖，双击就能看，另附 3×3 关键帧拼图）；只有明确传 `format=mp4`/`webm` 才用本机 `ffmpeg`，没装自动保底 `.gif` |

> 新装的 bundle 不会热加载，必须重启一次 app。
> CLI 的 `dsh plugin add` 对 app 独占的 profile 会拒绝，那种情况走侧栏。
> 更新：DSH 0.2.2 起，在「插件」页点开它，点「更新到 …」；更老的 DSH 要卸载后重装。新版发布后大约一天才装得到（DSH 装插件用的 pnpm 默认不装刚发布的版本），急的话填发布包地址（这样装的以后不能点更新）。

### 🌍 工具文案支持英文 / 俄文

模型看到的 `browser_*` 工具描述、参数说明、参数不对 / 没连上这类报错、工具自己写的结果提示（标签页、快照、等待、点击、下载、DevTools……；网页正文、DevTools 抓到的内容保持原样），以及没连上时给的安装步骤，默认都是中文。把 `config.locale` 设成 `en` 或 `ru`，DSH 就交给模型英文 / 俄文；工具名和参数完全不变：

```yaml
# profile 的 patch 层，例如 ~/.dsh/profiles/<profile>/cordis.patch.yml
- id: chrome-bridge
  config:
    locale: ru      # en | ru | zh（默认）
```

改完重启 DSH——描述是会话开始时模型就拿到的那部分上下文。某条译文缺 key，或者漏了中文里用到的 `%占位符`，那一条就回落到中文，所以不会出现半截空文案或缺细节的报错。还剩中文：快照每行里的状态词（已勾选、已展开、不可用、只读……，选项个数、跨站框架那句提示）；扩展自己拼的少数文案（它自己的部分报错、超长页面文字的截断提示）和本机程序自己发的提示（比如等扩展回话超时）——那些在扩展 / 本机程序里，另做一批改动；本机程序起不来时写进 `launch-error.txt` 的原因；以及只出现在 DSH 日志里、给开发者看的 trace 日志。

### 👀 它干活的时候你能看见什么

- **点工具栏上的扩展图标**有个实时面板（跟着 Chrome 的语言显示中文、英文或俄文）：Chrome ↔ 本机程序 ↔ DSH 三段连没连上；**哪个 DSH 对话在动哪几个标签页**（一键切过去看、一键放开）；最近做了什么、哪步失败了为什么；**暂停开关**——关掉后 DSH 一律动不了浏览器，直到你再打开；还有「复制问题报告」方便报 bug。图标角标是正在控制的标签页数（`!` = 本机程序断了，`⏸` = 已暂停）。
- **DSH 侧栏「插件」→「Chrome 浏览器控制」**也有一张设置卡：连没连上、扩展是本地版还是商店版、正在控制哪些标签页（一键全部放开）；可以在这里暂停、开关页内光标、选新页开在哪。没连上时会告诉你差哪一步，并能一键打开安装页。**恢复控制只能在 Chrome 的扩展面板里点** —— 模型也摸得到 DSH 这边，那一下必须是你本人。
- **受保护网站由你决定。** 在扩展弹窗里能手动加域名（银行、支付……）；加进去以后，DSH 每次要读或操作它之前，都会弹一个独立的确认小窗：默认聚焦「拒绝」，`Esc` 就是拒绝，放行只给这个标签页 + 这个 origin 15 分钟。清单默认是空的，你不加就什么都不变。
- **急停：`Alt+Shift+X`** 在任何页面一按，所有标签页立刻暂停；面板里还有一个醒目的红色「停止 DSH」按钮。点 Chrome 调试黄条上的**「取消」现在也是暂停**：agent 立刻放手、不会自己重连，这页一直不能碰，直到你在面板里手动打开。快捷键可在 `chrome://extensions/shortcuts` 改。
- **它会给你让路。** 你在 agent 正在操作的页面里动键鼠，它会察觉、停掉自己的输入，并提示你交回控制。真需要本人来的步骤（登录、验证码、两步验证、确认支付）会调 `browser_handoff`：页面里一条小浮条、面板里一条提示，然后等你点 **「我已完成」**。
- **每步操作都会回执并自动回看变化。** `click` / `input` / `fill` / `nav` / `drag` / `batch` 默认带 `observe="diff"`，末尾自动附紧凑的变化摘要和页面增量（同源未受保护、无弹窗时）；减少「做一步再读一步」的额外回合。
- **新页开在单独的 Chrome 窗口里。** agent 新开的页放进同一个 Chrome 用户的另一个「干活窗口」，登录状态都在，但你自己的窗口不多标签页、焦点也不动；窗口在后台打开，之后的新页都进它。随时可以关掉它，下次开页会再开一个。想让新页像以前一样开在你当前窗口的后台，就在扩展面板或 DSH 设置卡里关掉「新页开在单独窗口」（或 `cb window off`）。
- **agent 不会默认去动你正在看的那一页。** `browser_*` 工具不传 `tab` 时，只接着用这个会话自己打开或点名操作过的标签页；一个都没有就报错说明。要操作你当前这页，得明确传 `tab="active"`。
- agent 碰过的标签页会**自动加上标签组「DSH · 会话名」**（拿不到会话名时叫「DSH 正在操作」）。你自己的标签页原地成组、不挪位置，只有 agent 自己开的才归到一起；固定的、已经在你自己分组里的不动。一放开就自动拆掉 —— 空闲 5 分钟、`cb detach`、标签页被关、或者你点掉 Chrome 那条调试提示（点掉即暂停），都算放开。
- 标签上那只小鼠标（favicon + 工具栏图标）的意思是**这个页面里真的有一只鼠标**：agent 画出页内光标（点击、输入）时才亮，光标被收掉、页面导航、或松手就灭 —— 光读页面不会亮。
- 页面里还有页内光标把每次点击、输入、拖拽、滚动画出来，而且会进截图（四边的流光和目标描边不进）。面板里可选**极速（默认，可见光标不卡点击）/ 流畅（等光标滑到位再点）/ 关闭**三档。密码框只显示圆点。

### 🛠 从源码装（开发用）

```bash
git clone https://github.com/OrderG-X/dsh-chrome-bridge.git
cd dsh-chrome-bridge
./install.sh        # 仅限 macOS：和插件自动安装的落盘位置一致，另外多一个管理命令
./bridge status     # 仓库版本 / 已装版本 / 运行版本 + 连接状态
```

`./install.sh` 仅限 macOS。Windows / Linux 不用它——直接在 DSH 里装插件，宿主和 native messaging 注册会自动完成。

想要原生工具就把本地路径填进 DSH：**插件 → 添加插件** → `/本仓库绝对路径/plugin`（装的是 `link:`，`git pull` 一下就更新）。

## 📖 用法

### `cb` 命令行

```bash
cb doctor / cb status / cb version / cb reload   # 一键排障体检 / 改完扩展热重载
cb profiles [--json]                    # 列出全部存活的浏览器 / Profile（商店版 + 解压版，重复的自动合并）

cb tabs                                 # 列标签页（* = 当前活动）
cb find 关键词                           # 按标题/URL 找
cb open <网址> [--front]                # 新页开进干活窗口（后台）或前台
cb close <tab> / cb attach|detach <tab>
cb window [on|off]                      # 新页开在单独窗口（默认）还是当前窗口后台
cb info   active                        # 标题/URL/视口/有没有弹窗挡着
cb logs                                 # 最近的动作和报错

cb text   active [选择器]                # 可见文字（抓内容首选）
cb html   active [选择器]
cb attr   active <选择器> <属性名>
cb wait-for active "<选择器>"            # 等元素出现且可见

cb eval   active "<js>"                 # 页面里跑 JS
cb eval   active --file page.js         # 从文件读 JS
cb click-el   active "<选择器>"          # 真实鼠标事件
cb click-text active "登录"
cb click  active <x> <y>
cb type   active "内容" --into "<选择器>"
cb key    active Enter                  # 组合键写 "meta+a"
cb focus / cb select / cb upload / cb hover / cb scroll
cb dialog active accept                 # 放行 alert/confirm，否则页面会一直卡死

cb nav    active https://example.com
cb shot   active --out /tmp/x.png       # --full 整页，--sel "<选择器>" 只截元素
cb console active / cb network active --reload
cb record active --ms 5000 --out /tmp/frames   # 录 screencast 帧（做 GIF 用；要直接出 GIF 用 browser_record）
cb cursor active click 400 300          # 手动驱动光标
cb cdp    active Page.reload '{}'       # 原始 CDP 逃生口
```

`active` 可以换成具体 tabId；多浏览器同时连着时也可以写 `<profile>:<tabId>`。每条命令都支持 `--host <id|label>` / `--profile <id|label>`（按 id / label / 浏览器名前缀匹配）。加 `--json` 出原始 JSON。点击和输入默认带动光标，`--no-cursor` 可关。

### 管理命令

```bash
dsh-chrome-bridge status      # 仓库版本 / 已装版本 / 运行版本 + 连接状态
dsh-chrome-bridge update      # 同步代码 + 热重载扩展（不用点 Chrome）
dsh-chrome-bridge test        # 端到端自检
dsh-chrome-bridge logs        # 扩展日志 + 宿主日志
dsh-chrome-bridge uninstall
```

## 🔒 安全

说实话：**这个扩展能读和操作你所有已登录的页面。**

- 桥是**纯本地**的。原生消息是私有管道；CLI socket 是 `0600` 且额外带 token。**自己不监听任何网络端口**（DSH 设置卡走的是 DSH 自带的本机网页服务，那条路由只收本机、拒跨站请求，也不能恢复控制）
- **零远程代码。** 扩展代码随包内置，页内光标 `in-page-cursor.js` 通过 `chrome.scripting.executeScript({ files })` 以文件方式注入。`browser_eval` 在受控页面里运行 JavaScript，默认 `userGesture: false`。CDP 白名单排除 `Target.*`、`Browser.*`、`Storage.*` 和 `DOM.setFileInputFiles`。
- **下载限制。** 公网页面通过 URL 下载时禁止访问 localhost 和内网地址。当前页面本身在 localhost 或内网时，允许同主机跨端口下载。插件不会向跨站 URL 转发 Chrome Cookie。跨 CORS 下载回退时，插件仅对同站 URL 调用 `Network.getCookies`，扩展 v2.0.0 还要求这些 URL 与当前受控标签页同主机。
- **录屏不出本机。** 帧由随包内置的编码器在你机器上编码成 GIF；只有明确要 `mp4` / `webm` 时才在本机跑 `ffmpeg`。文件以 `0600` 独占创建，不覆盖已有文件。
- **HAR 先脱敏再落盘。** Authorization、Cookie、API Key、Token 这类头，名字敏感的查询 / JSON / 表单字段，以及网址和 referer 里的账号密码、敏感参数，都在扩展内清掉；文件 `0600` 独占创建。脱敏按字段名和模式匹配，不能保证识别所有应用的秘密，导出的 HAR 仍请当作敏感数据。
- **网络 Mock 不出这个标签页。** 规则只存在扩展内存里 10 分钟，只通过 CDP Fetch 在该受控标签页生效，解绑、暂停或重启扩展就消失。
- **受保护网站是你自己开的闸。** 清单默认空的，只有你在弹窗里加域名才有内容；清单存在 `chrome.storage.local`，从不写日志，只有弹窗能改它、能答确认窗。一次放行只给一个标签页 + 一个 origin，15 分钟。
- 附加期间 Chrome 一直显示"…正在调试此浏览器"的提示条 —— 这条提示条正是重点，你随时看得见它在工作
- 能以你的身份跑的程序本来就能读你的 Chrome 配置，这个不扩大边界。但它让这件事变得**很方便**，所以让 agent 无人值守地跑之前值得想一下
- **装了 DSH 插件之后，模型操作你的浏览器不会再问你要批准。** 插件工具跑在 DSH 宿主进程里，**不走** `bash` 那套沙箱和批准流程 —— 这正是"原生"的意义，但也意味着一个无人看管的 agent 手里握着你的浏览器。想要那道闸门，就在侧栏把插件停用
- 随时断开：**`Alt+Shift+X`**（急停）、面板里的红色「停止 DSH」、点提示条上的**取消**（暂停，回面板恢复），或 `cb detach <tab>`

## ⚠️ 已知限制

- **Windows、Linux 是新支持的** —— 每天在 GitHub 的 Windows / Linux 机器上自动跑一遍「装好 → 真 Chrome 连上 → 读页面」，但还没在真人电脑上用过，遇到问题请提 issue。Windows 上也给 Edge 写了注册，没测过
- **`chrome://` 内部页进不去** —— 浏览器禁止注入，换普通标签页
- `alert()` 会把页面卡死：`cb info` 会警告，`cb dialog accept` 放行
- Chrome 会把后台标签页的 `alert()` 推迟到该标签页获得焦点才弹
- 不走商店的话，Chrome 137+ 移除了 `--load-extension`，首次得在 `chrome://extensions` 手动加载
- 商店版会比仓库版晚一点：新版扩展要等商店审核

## 🔎 相关项目

DSH 浏览器插件这个方向已经挺热闹，值得一看：

- [dsh-plugin-browser-use](https://github.com/fatmind/dsh-plugin-browser-use) —— 复用已登录的 Chrome，暴露 `wc3_*` 工具
- [dsh-plugin-browser](https://github.com/menotbobbybrown/dsh-plugin-browser) —— 基于 Playwright 的浏览器自动化插件
- [dsh-browser-bridge](https://github.com/liyongzheng666/dsh-browser-bridge) —— localhost WebSocket 桥 + Firefox 扩展
- [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) —— DSH 插件精选目录

**这里的区别**：**不开监听端口**（走 native messaging）、**真实 CDP 输入事件**（`chrome.debugger`）、**页内光标会出现在截图里**。

## 💬 反馈

遇到问题或想要新功能，[提一个 issue](https://github.com/OrderG-X/dsh-chrome-bridge/issues/new/choose)。报问题时写上 DSH 版本和插件版本，修起来最快。

## 🤝 贡献

欢迎 issue 和 PR。

`docs/NOTES.zh.md` 是开发过程中踩过的每一个坑的流水账——动扩展或插件之前先读它，能省你一天。里面还写了一套**不用重启你的 app 就能验证插件**的办法（临时 profile + headless）。

MIT 协议。

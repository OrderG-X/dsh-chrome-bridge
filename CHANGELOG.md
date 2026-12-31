# 更新日志 / Changelog

本文件汇总 `dsh-chrome-bridge` 历次正式发布记录，完整安装包与附件见 [GitHub Releases](https://github.com/OrderG-X/dsh-chrome-bridge/releases)。

## [v2.3.2](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v2.3.2) — 打开设置卡不再扫描浏览器资料目录

- 修复 [#16](https://github.com/OrderG-X/dsh-chrome-bridge/issues/16) 反馈的阻塞路径：设置卡轮询及工具连接失败提示不再扫描 Chrome 用户资料目录。连接后通过扩展握手确认版本及安装来源；未连接时不推测扩展的安装状态。
- 连接失败不会自动打开浏览器或写入剪贴板。保留显式安装入口、原生宿主注册和上一版本的取消/超时处理。
- 仅更新 DSH 插件。Chrome 扩展仍为 2.3.0，代码和权限未改动，无需重装。

Settings polling and connection errors no longer scan Chrome profiles. When connected, the extension handshake identifies the version and installation source; when disconnected, installation is not assumed. Errors no longer open the browser or change the clipboard. The Chrome extension and its permissions are unchanged.

## [v2.3.1](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v2.3.1) — 标签页工具取消和超时修复

- 修复 `browser_tabs` 在等待浏览器桥时不响应 DSH 停止信号的问题（[#14](https://github.com/OrderG-X/dsh-chrome-bridge/issues/14)）。取消时结束本次等待、关闭当前连接并停止后续桥接请求，不自动重发已经发送的操作；页面操作可能已经执行，请先核对再重试。
- 为 `browser_tabs` 整次调用设置 150 秒上限，保留原有单次请求时限。标签页连接失败时直接引导至设置页诊断，不在工具等待期间同步打开浏览器或修改剪贴板。
- DSH 支持声明不变，Chrome 扩展仍为 2.3.0，权限和扩展代码均未改动。

Fixes `browser_tabs` not responding to the DSH stop signal while waiting for the bridge. Cancelling closes the current connection and stops subsequent bridge requests without automatically replaying a request already sent. An action may already have taken effect; check before retrying. The whole tool call has a 150-second limit in addition to the existing per-request limits. Connection failures direct users to settings rather than synchronously opening Chrome or changing the clipboard. The DSH compatibility range, Chrome extension 2.3.0 code and permissions are unchanged.

## [v2.3.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v2.3.0) — 不再挪动你的标签页，标签组显示会话名，操作动画升级

- 修复 DSH 操作你的标签页时，标签页会被挪到别的位置、放开后也回不去的问题。现在你的标签页原地单独成组，只有 DSH 自己开的标签页才归到一起。
- 标签组改叫「DSH · 会话名」，会话改名后跟着变；扩展弹窗里也显示会话名。拿不到会话名时仍叫「DSH 正在操作」。
- DSH 操作页面时四边有一圈淡淡的流光，停手后自动淡掉；要点的元素会先描一圈边，光标移动更顺。截图里不会出现流光和描边，系统开了「减少动态效果」时不转动。
- 需要更新 Chrome 扩展到 2.3.0，权限不变。只更新 DSH 插件的话，以上改动不会生效。

Your tabs no longer move when DSH works in them: each one is grouped in place, and only tabs DSH opened itself are gathered into one group. Tab groups are now titled "DSH · <conversation title>" and follow renames; the extension popup shows the title too. While DSH is working, the page edge shows a soft flowing glow, the element about to be clicked is outlined, and the cursor moves more smoothly. The glow and outline are left out of screenshots, and the glow stays still when the system asks for reduced motion. Requires Chrome extension 2.3.0 (no new permissions); updating the DSH plugin alone does not enable these changes.

## [v2.2.4](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v2.2.4) — DSH 0.4.x 兼容性

- 兼容 DSH 0.3.x / 0.4.x 两代模型请求结束事件，恢复截图过多时的自动卸图重试。已结束的成功请求及已取消的请求不会误重试。
- 声明 `engines.dsh: "<0.5.0-0"`，允许 0.4.x 正式版及预览版更新，不新增最低版本要求。
- Chrome 扩展与权限不变。

Compatible with both request lifecycle events used by DSH 0.3.x and 0.4.x. Restores the image-limit recovery on 0.4.0-alpha.1 without retrying successful or cancelled requests. Declares `engines.dsh: "<0.5.0-0"` with no new minimum version; Chrome extension and permissions unchanged.

## [v2.2.3](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v2.2.3) — 浏览器没打开时，直接说要打开浏览器（2026-12-22）

- 浏览器没打开时，报错直接写「Chrome 没有打开」，不再列一串安装排查步骤（[#12](https://github.com/OrderG-X/dsh-chrome-bridge/issues/12)）。扩展装在 Edge 等浏览器里时会点名对应的浏览器；查不准时保留原来的排查步骤。
- 报错和 `browser_tabs` 的工具说明要求模型先把原因和要做的事告诉用户，等用户做完再重试（中 / 英 / 俄）。
- 修复刚打开 Chrome 就调用工具时，可能报「找不到匹配的浏览器 Profile「pid-…」」的问题。之前会话还可能一直记着这个临时编号，之后省略 `tab` 的操作都会失败。
- 不会替用户启动浏览器。Chrome 扩展没有改动，不用更新扩展。

When the browser is closed, the error now says so directly instead of listing setup steps ([#12](https://github.com/OrderG-X/dsh-chrome-bridge/issues/12)), and names Edge or another browser if that is where the extension is installed. When it cannot tell, the previous checklist is kept. Errors and the `browser_tabs` description now ask the model to tell the user what to do before retrying (zh / en / ru). Also fixes a race right after Chrome starts, where a tool call could fail with "no matching browser profile pid-…" and the session could keep that temporary ID. The plugin does not start the browser for you. The Chrome extension is unchanged and needs no update.

## [v2.2.2](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v2.2.2) — 修复 Windows `%TEMP%` 权限异常导致原生宿主秒断（2026-12-20）

- Windows `%TEMP%` 父目录权限异常时，即使子目录已存在，`mkdirSync` 也会抛 `EPERM` 撞崩宿主（[#11](https://github.com/OrderG-X/dsh-chrome-bridge/issues/11)）。现改为先 `lstatSync` 检查目录，并将 Windows 默认运行目录迁至 `~/.dsh/chrome-bridge/run`（避开 `%TEMP%` 权限问题与存储感知自动清理，升级未重启浏览器期间平滑兼容旧目录）。
- 宿主目录落盘 `package.json`（`"type": "module"`），防止上级用户目录存在 CommonJS `package.json` 导致宿主启动报错；宿主启动失败原因与 Windows `cmd AutoRun` 风险直接透出到 DSH 插件设置页。
- 浏览器扩展日志时间改为本地时间显示（扩展 v2.2.1；仅更新 DSH 插件即可立即修复 [#11](https://github.com/OrderG-X/dsh-chrome-bridge/issues/11) 断连，无需等待商店版扩展更新）。

Fixes immediate native host disconnects on Windows when `%TEMP%` parent ACLs cause `mkdirSync` to throw `EPERM` even on existing directories ([#11](https://github.com/OrderG-X/dsh-chrome-bridge/issues/11)): checks `lstatSync` first, moves the default Windows runtime directory to `~/.dsh/chrome-bridge/run` with seamless fallback to legacy `%TEMP%\dsh-bridge`, writes `{"type":"module"}` to the host directory, surfaces host startup errors and Windows `cmd AutoRun` warnings on the DSH settings page, and formats extension log timestamps in local time. Updating the DSH plugin alone fixes the disconnect immediately without waiting for a Web Store extension update.

## [v2.2.1](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v2.2.1) — 支持从子路径打开 DSH（2026-12-19）

- DSH 放在带路径的反向代理后面时（比如 NAS 的 `/app/Harness/dsh/`），浏览器桥的设置页能正常读到连接状态。
- Chrome 扩展没有改动，不用更新扩展。

When DSH sits behind a reverse proxy with a path prefix (for example `/app/Harness/dsh/` on a NAS), the settings page now loads the connection status. The Chrome extension is unchanged and needs no update.

## v2.2.0 — 闭合 Shadow 快照、跨站框架回看和 macOS 原生对话框提示

- `browser_read what=snapshot source=ax` 按需查找主文档闭合 Shadow DOM 的可操作控件，支持按编号点击、聚焦、悬停和键入。默认 DOM 快照保持原路径。
- 跨站 iframe 动作后回看目标框架的局部变化。在框架离开或访问无法核验时提示重新读取。
- 在 macOS 上检测到桌面伴侣时，为文件选择和下载提示提供原生对话框操作入口。Chrome 权限零新增。

## [v2.1.2](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v2.1.2) — 快照编号防误点、图标补名与画布提示（2026-12-07）

- 快照的文档绑定与增量基线按 DSH 会话隔离。旧文档或过期分页会提示重读。
- 记录控件的静态名称与列表行身份，点击按下前再次复核。虚拟列表复用节点后，旧编号会失效。
- 显式快照按需查询少量无名控件的 Chrome 无障碍名称。大面积画布且控件稀少时，快照提示改用编号截图或坐标。
- README 与中英俄商店文案突出 v2.1 单跳动作、批处理和纯文字工作流，并说明 Chrome 调试提示条与 DSH 内置 Node.js。Chrome 权限零新增。

## [v2.1.1](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v2.1.1) — 修复全平台 E2E 回归（开页多余空白历史、拖拽国际化报错、相对路径 iframe 快照与 Windows 单测）（2026-12-06）

- **新开页历史记录清理**：`ops.open(wait != "none")` 导航落稳后通过 `Page.resetNavigationHistory` 清除预开的 `about:blank` 条目（重定向链则记录条目 ID 由 `historyNav` 兜底拦截），修复新开页首次 `back` 退到空白页而不报「已经是历史第一页」的问题。
- **单跳拖拽国际化报错与画布拖拽**：`sw/actions.js` `planDrag` 改为抛出结构化错误码（区分起点/终点缺失、同元素、起点/终点越界），`plugin/tools/drag.js` 映射到中/英/俄三语国际化提示，并允许同元素（如 `<canvas>`）不同坐标间的合法拖拽。
- **相对路径 iframe 标签与二次脱敏**：`redactUrlParts` / `redactUrl` 不再对相对 `src="/frame"` 或纯 `title`/`name` 拼接基址，同时剥离协议相对 `//user:pass@host` 凭据并保留 `••••` 脱敏标记不被 URL 百分号重编码。
- **跨平台测试修复**：Windows 单测改用命名管道路径，更新 `reload` E2E 正则适配默认 `observe="diff"` 输出，并新增 `test-v21-speed.mjs` 第 25 组回归用例。

## [v2.1.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v2.1.0) — 极速架构与模型提效大升级：单跳动作、`browser_batch`、默认增量回看与三档光标（2026-12-06）

- **大幅减少模型思考回合**：
  - 新增第 16 个原生工具 **`browser_batch`**：单次调用连贯执行 1–12 步安全操作（`click`/`type`/`key`/`select`/`check`/`fill`/`hover`/`scroll`/`wait`/`nav`），仅在末尾观察一次页面；严格禁入 `eval`/`handoff`/`upload`/`download`/`dialog` 与 `javascript:`/`data:`，遇跳转（含同 URL 刷新）、弹窗、受保护站点、报错或人工接管立刻停步。
  - **动作默认 `observe="diff"`**：`click`/`input`/`fill`/`nav`/`drag`/`dialog`/`tabs open`/`batch` 自动附带紧凑页面增量（无基线时返回首屏）；受保护站点、意外跨源跳转与阻塞弹窗严格 fail-closed 跳过且零确认弹窗、零内容泄漏。
  - **工具提效增强**：`browser_click`/`browser_fill`/`browser_nav` 支持 `expect` 动作后条件等待；`browser_input` `type` 支持 `clear` 与 `submit`；`browser_read snapshot` 新增 `mode="page"` 混排标题正文与交互元素；去掉工具 schema 中的 `oneOf` 并大幅压缩 `browser_batch` schema 体积以兼容所有模型平台。
- **底层扩展 SW 极速引擎（零新增 Chrome 权限，按 `version().caps` 协商并完全兼容旧版商店扩展）**：
  - **单跳合成 `act`**：点击/输入/填表/滚动与统一回执（含 `docToken` 同 URL 刷新检测）合并为单次本地通信，免除多余 `probeState`/`locate` 来回。
  - **消除隐性长等待**：`scroll` 滚轮回退从 1500ms 降至 ~60–85ms；`nav`/`open` 默认 `wait="dom"` 生命周期等待（支持二次跳转自动重绑 `loaderId`、开页失败自动清理空白页）；`waitCondition` 改用页内 `MutationObserver` 替代轮询；`dragGesture` 移入 SW 单跳执行；`snapshotScan` 在页内计算 diff 与分页（4000+ 节点无变化回包仅 ~300 字节）。
  - **连接与视口优化**：冷启动 `ensure()` 7 个 CDP enable 并行下发；`DETACH_IDLE_MS` 延长至 5 分钟减少长思考反复重连；视口内未遮挡元素免滚（被吸顶栏挡住时自动居中重滚）；受保护站点子帧探测加 1 秒事件失效缓存并在动态 iframe 抖动时重检而非误报拒绝。
- **页内光标三档速度（极速 / 流畅 / 关闭）**：弹窗升级为三档选择器（中/英/俄三语），默认「极速」保留可见光标与同步 `beginAgent` 且不再阻塞 `mousePressed`，完全兼容旧 `showCursor` 偏好与 DSH 设置页接口。
- **安全与红队加固**：回执脱敏按长度降序并覆盖表单 `+` 与小写 `%xx` 编码；快照短数字框（`<4` 位）不再误替换网址与标题；点击「放开」后中止尚未发出的 `mouseReleased`/`keyUp` 且自动观察绝不重连调试器。

## [v2.0.3](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v2.0.3) — 修复页内光标消失与操作卡顿，强化人工接管、跨框与敏感字段保护（2026-12-05）

- **页内光标 v6（不再自我隐身/消失）**：DSH 自身点击、输入、拖拽前自动同步 `beginAgent`，`.near` 避让 4 秒自动恢复；修复 `hide()` 淡出后重现与在途动效残留；升级自动替换已打开页面里的旧 v5 光标；隐藏/接管后再次输入或滚动自动恢复光标。
- **操作流畅度与可靠性**：缩短点击滑行等待、`--no-cursor` 完整跳过视觉特效、v1.16+ 跳过冗余 `Emulation.setFocusEmulationEnabled`（按宿主独立缓存版本）、`locate()` 脚本体积大幅瘦身、无缩图截图跳过冗余位图解码。
- **人工接管与放开安全**：引入 `controlEpoch` 接管代次、`releaseAllEpoch` 与调试会话 `attachSeq` 配对，确保启动期/排队中/滑行中/拖拽中的旧请求在用户放开或按键接管后立即中止且绝不重连或跨会话释放；输入监听器仅节流重复键并采用按次按签名配额，支持同源 iframe 缩放/镜像降级与跨站 iframe 无误判。
- **防误点与截图修复**：`clickText` 先滚动再测文本坐标、严格视口上界 `<`、按下前复核真实命中元素防止虚拟列表换字/重排/遮挡消失误点；修复 `shot --sel` 异步异常挂起与滚动页元素截图坐标偏移（含旧兜底路径）。
- **跨框与隐私脱敏**：新增 `frameScroll` 支持跨站 iframe 内精准滚动（支持 Shadow DOM 祖先遍历）且不带动主页面；保留 Shadow DOM 与同源 iframe 的原生 HTML5 拖拽并拒绝不支持的跨站原生拖放；扩展中文/俄文及 `<label for>`/`aria-labelledby` 验证码/密码字段在快照与输入名牌上的脱敏。

## [v2.0.2](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v2.0.2) — 设置页 HTTP 路由接入 DSH 0.2.2 / 0.2.3 双代宿主鉴权（2026-12-04）

- **DSH 0.2.3+ 宿主鉴权**：`plugin/index.js` 注册 `/dsh-chrome-bridge/panel` 时显式声明 `auth: 'required'`，仅放行 `peer.principal.kind === 'owner'` 主体。
- **DSH 0.2.2 宿主鉴权**：在 Cordis 4.2 严格 `inject` 下通过 `ctx.get('connection')` 反射读取并调用 `connection.requestRejection(req)`；若 `connection` 服务存在但缺失该方法则默认拒绝（fail-closed）。
- **跨站围栏与回归测试**：保留 `Sec-Fetch-Site`、同源 Origin、`dsh-app://app`（限本机）与 JSON POST 校验，新增 `scratch/test-panel-auth.mjs` 纳入单测清单；未触碰 Chrome 扩展包 `plugin/vendor/extension/`。

## [v2.0.1](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v2.0.1) — v2.0.1: 修复 Windows Service Worker 标注截图崩溃与跨平台 CI 适配（2026-12-03）

## [v2.0.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v2.0.0) — DSH Chrome Bridge v2.0.0（插件 v2.0.0 + 扩展 v2.0.0，权限零新增）（2026-12-03）

- **15 native `browser_*` tools & native GIF recording (`browser_record`)**：内置零依赖纯 JS GIF89a 编码器与 3×3 关键帧拼图，无需额外权限、双击即看；显式传 `format: mp4 | webm` 时调用本机 `ffmpeg`（未安装自动保底 GIF）。
- **Set-of-Mark screenshots (`browser_screenshot`)**：新增 `marks: true`（后台 `OffscreenCanvas` 绘制编号标注图，零 DOM 污染）与 `maxWidth`（默认 `1280`，省 token）。
- **Cross-origin iframe (OOPIF) penetration**：`browser_read` / `browser_click` / `browser_input` / `browser_fill` 现已穿透跨站 iframe（隔离编号、嵌套坐标与缩放换算、导航防误点）。
- **Unified Fetch Hub, Network Mock & Redacted HAR 1.2 (`browser_devtools`)**：新增 `mock` / `unmock` / `mocks` / `har_start` / `har_export`，与下载拦截共存不打架；HAR 导出前在扩展内自动脱敏 Cookie / Authorization / API Key / Token / 敏感字段，独占 `0600` 落盘。
- **Multi-Profile / Multi-Browser coexistence**：独立宿主实例通道 `h-<pid>.sock` + `hosts/<pid>.json` 注册表，支持 `browser_tabs action=profiles`、`profile:tabId`、`cb profiles [--json]`、`cb --host` / `--profile` 与 `cb doctor`。
- **Opt-in Protected Sites & Safety v2.0**：默认空列表零打扰；用户可在弹窗手动添加敏感域名，触发独立防伪造确认小窗（`confirm.html`，nonce 校验、默认聚焦拒绝/Esc、放行 15 分钟）；新增醒目红色 `Stop DSH (Alt+Shift+X)` 按钮与商店首次安装欢迎页（`welcome.html`）。
- **Modular MV3 architecture & zero new Chrome permissions**：扩展 `background.js` 拆分为 20 个静态 ES 模块（`sw/`），插件拆分为 `core/` + `tools/` + `features/`；Chrome 扩展权限零新增，老用户自动静默升级。
- **Reliability & Security hardening**：贯通全链路超时、`clickAndDownload` 导出按钮下载、SSRF 防护、`browser_handoff` 与人类接管让路、弹窗修每秒重绘丢点击、跨平台安装自愈。

- 19/19 unit test suites passed (419 zh/en/ru i18n keys aligned)
- ~138 real Chrome 158 isolated E2E checks passed
- 5-way heterogeneous cross-review + Grok 4.7 xhigh & GPT-6.2 Astra dual PASS

## [v1.20.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.20.0) — 工具返回的提示、安装步骤也能切英文 / 俄文（#8）（2026-11-20）

- 新增：切到英文 / 俄文（DSH 配置里给这个插件加 `locale: en` 或 `ru`，重启 DSH）后，模型看到的工具返回提示也是英文 / 俄文了：标签页、快照、等待、点击、输入、下载、DevTools 的结果和报错，还有没连上 Chrome 时给的安装步骤（感谢 @Blqd 的 PR #8，俄文由 @Blqd 维护）。默认还是中文，一个字都没变。
- 合并前补的：修了作者原版里两处会让工具报错的地方（列标签页、读很长的页面），英文 / 俄文「等东西消失」原来读着像「找到了」，已改。
- 还是中文：快照每行里的状态词（已勾选、已展开、不可用……）、扩展和本机程序自己的少数提示。README 里有完整清单。
- 这版只改插件，不用更新 Chrome 扩展。

Switching to English or Russian (add `locale: en` or `ru` to this plugin's config in your DSH profile, then restart DSH) now also covers what the tools send back to the model: the results and errors of tabs, snapshots, waits, clicks, input, downloads and DevTools, plus the install steps shown when Chrome isn't connected. Thanks to @Blqd for PR #8; @Blqd also maintains the Russian dictionary. Chinese stays the default and is unchanged word for word. Before merging we fixed two spots in the PR that made tools throw (listing tabs, reading very long pages) and reworded the en / ru "waited until gone" result, which read like "found". Still Chinese: the state words inside snapshot lines (checked, expanded, disabled…) and a few messages the extension and the native host build themselves; the README has the full list. This release only changes the plugin; the Chrome extension stays the same.

安装 / 更新：DSH 0.2.2 起在「插件」页点开它，点「更新到 …」；更老的 DSH 先卸载，再按包名添加一次（新版发布大约一天后才装得到）。包名 `dsh-chrome-bridge`。

## [v1.19.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.19.0) — 修好上传文件：报错说清楚怎么开权限，页面弹的选文件窗口直接替你填（#7）（2026-11-20）

- 修复：上传文件报 `Not allowed`。原因是 Chrome 默认不让扩展把电脑上的文件交给网页，要在扩展详情里打开「允许访问文件网址」。现在报错会直接给出那个开关的地址；扩展面板里没开时也会多一行「上传文件」，点「去打开」就到那个开关。
- 新增：模型点了网页上的「上传」按钮、页面要选文件时，系统的选文件窗口不再弹出来让人抢鼠标。插件会告诉模型「页面要选文件」，模型直接把文件交给它。只拦模型自己点的那一下；用户自己点上传按钮照常弹窗口。
- 选文件夹的按钮、新式「打开文件」窗口（showOpenFilePicker）暂时没法代选，会告诉模型请用户自己选。
- 用户已经自己选好的文件，模型不会再盖掉；同一个页面上几个对话同时操作，选文件窗口不会被别的对话拿走。
- 修复：Windows 上传文件一直被拒（扩展只认 / 开头的路径）。
- 修复：按选择器往只收一个文件的框里塞多个文件，以前会说「都交了」，现在报「一次只收一个」。
- 扩展版本 1.15.0：商店版审核通过后 Chrome 会自动更新。上面大部分改动都在扩展里，要等扩展更新后才生效。

Fixes file upload failing with `Not allowed` (#7). Chrome blocks extensions from handing local files to web pages unless "Allow access to file URLs" is turned on in the extension's details page. The error now links to that switch, and the extension popup shows a "File uploads" row with an "Open" button while it is off. When the model clicks a page's upload button, the system file picker no longer pops up for someone to grab the mouse: the plugin tells the model the page is asking for a file, and the model hands the file over directly. Only the model's own click is intercepted; the user's own clicks still open the normal dialog. Folder pickers and the newer showOpenFilePicker dialog can't be filled yet, and the model is told to ask the user to pick. Files the user already picked are not overwritten, and several conversations working on one page can't take each other's file picker. Also fixes uploads always being rejected on Windows, and uploading several files to a single-file input by selector no longer reports success. Extension version 1.15.0: most of these changes live in the extension, so they take effect once the Web Store copy updates after review.

安装 / 更新：DSH 0.2.2 起在「插件」页点开它，点「更新到 …」；更老的 DSH 先卸载，再按包名添加一次（新版发布大约一天后才装得到）。包名 `dsh-chrome-bridge`。

## [v1.18.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.18.0) — 扩展面板和设置卡片支持中文 / 英文 / 俄文，说法改得更好懂（2026-11-16）

- 新增：Chrome 里的扩展面板跟着 Chrome 的语言走（中文、英文、俄文，其它语言显示英文）；标签组名、图标提示、商店里的扩展简介也一样。
- 新增：DSH 插件页上的设置卡片加了俄文（中文、英文原来就有），跟着 DSH 的语言走。
- 改进：面板去掉了进程号、通信地址这类工程字眼，「本地宿主」改叫「本机程序」，「会话」改叫「对话」，「全部松手」改叫「全部放开」，「复制诊断信息」改叫「复制问题报告」；每个开关下面直接写一句关掉会怎样。
- 改进：面板底部的按钮不再透出下面的卡片。
- 改进：插件页上的介绍改成白话，并有英文版。
- 兼容：老版本建的「DSH agent 正在操作」标签组照样认得、照样拆得掉。
- 扩展版本 1.14.0：商店版审核通过后 Chrome 会自动更新。

The extension popup now follows Chrome's language — Chinese, English or Russian (other languages get English) — and so do the tab-group name, the toolbar tooltip and the store summary. The settings card on DSH's Plugins page gains Russian alongside Chinese and English. The popup drops engineering terms such as process IDs and socket paths, uses plainer labels ("Local helper", "Conversation", "Release all", "Copy report"), and explains under each switch what turning it off does; the bottom buttons no longer show the cards behind them. The plugin-page description is rewritten in plain words and now has an English version. Tab groups created by older versions ("DSH agent 正在操作") are still recognised and cleaned up. Extension version 1.14.0 — the Web Store copy updates automatically once review passes.

安装 / 更新：DSH 0.2.2 起在「插件」页点开它，点「更新到 …」；更老的 DSH 先卸载，再按包名添加一次（新版发布大约一天后才装得到）。包名 `dsh-chrome-bridge`。

## [v1.17.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.17.0) — 工具说明和报错可以切成英文 / 俄文；按文字拖拽不再找错元素（2026-11-16）

- 新增：模型看到的 `browser_*` 工具说明、参数说明，以及参数不对、没连上这类报错，可以切成英文或俄文（issue #5，感谢 @Blqd 的 PR #6，俄文由 @Blqd 维护）。默认还是中文，老用户什么都不变；想切的话在 DSH 配置里给这个插件加 `locale: en`（或 `ru`），重启 DSH。写法见 README。
- 修复：按文字拖拽（fromText / toText）时，如果页面上另有一行把几项连在一起的小字（比如「顺序：A、B、C」），原来会找到那行小字、拖了个空还说成功。现在文字完全相同的元素优先；起点终点是同一个元素时直接报错。
- 暂未翻译：工具返回内容、没连上时的安装步骤、部分操作内部的报错、设置卡片、扩展弹窗、宿主提示，以后单独做。

The model-facing text of the `browser_*` tools — descriptions, parameter docs, and the errors for bad arguments or a missing connection — can now be English or Russian (issue #5, thanks to @Blqd for PR #6, who also maintains the Russian dictionary). Chinese stays the default, so nothing changes unless you opt in: add `locale: en` (or `ru`) to this plugin's config in your DSH profile and restart DSH — see the README. We ran the English version against a real model before releasing. Also fixed: dragging by text (`fromText` / `toText`) could pick a small line that merely mentions several items (e.g. "Order: A, B, C") instead of the item itself and then report success; exact text matches now win, and a drag whose start and end resolve to the same element fails with a clear error. Not translated yet: tool results, the install steps shown when Chrome isn't connected, errors raised deeper inside some actions, the settings card, the popup and the native host messages.

安装 / 更新：DSH 0.2.2 起在「插件」页点开它，点「更新到 …」；更老的 DSH 先卸载，再按包名添加一次（新版发布大约一天后才装得到）。包名 `dsh-chrome-bridge`。

## [v1.16.4](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.16.4) — Windows 上不再挡 DSH 升级；DSH 自带的图片卸载照常启动（2026-11-12）

- Windows 桌面版：宿主改用复制到自己目录里的独立 node，不再用 DSH 安装目录里的程序跑，DSH 升级不会再被它挡住、悄悄失败（issue #3）。已经在跑的旧宿主，等它手上没有操作时自动换下，扩展马上重连。同时开着两个浏览器（或两个 Chrome 用户）都装了扩展的，后台那个要重启一次浏览器才换。
- 不再抢先注册图片卸载那一步，DSH 自带的图片卸载插件照常启动；我们只在模型因为图片太多报错时补一刀（issue #4）。
- 测试流程新增一项：装上插件后，DSH 自带的部分要是没启动，直接报错。

On Windows desktop, the native host now runs on its own copy of DSH's standalone node instead of the DSH executable, so it no longer holds the install directory and DSH updates stop failing silently (issue #3). A host still running the old way is swapped out automatically once it is idle (if two browsers both have the extension, restart the one in the background once). The plugin also no longer registers the `image/offload` message projection itself, so DSH's built-in image-offload plugin activates normally (issue #4). CI now fails if installing the plugin stops any built-in DSH entry from activating.

安装 / 更新：DSH 0.2.2 起在「插件」页点开它，点「更新到 …」；更老的 DSH 先卸载，再按包名添加一次（新版发布大约一天后才装得到）。包名 `dsh-chrome-bridge`。

## [v1.16.3](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.16.3) — nvm 等装的 node 也能连上；连不上时说清原因（2026-11-08）

- macOS / Linux：装插件时把 DSH 自己用的 node 写进启动脚本，nvm、fnm、volta 装的 node 不在固定路径也能拉起宿主（issue #2）。DSH 换了 node，下次加载会自动重写。
- 实在找不到 node 时，DSH 报错直接说「找不到可用的 node」，不再只显示「没连上」。
- 扩展弹窗（1.13.2）去掉了 DSH 插件装法里不存在的 `dsh-chrome-bridge update` 命令，改成正确的指引。

On macOS / Linux the native-host launcher now uses the node DSH itself runs on, so nvm / fnm / volta users connect out of the box (issue #2). If no node can be found, DSH now says so instead of a generic "not connected". The extension popup (1.13.2) no longer suggests a `dsh-chrome-bridge update` command that plugin installs don't have.

安装 / 更新：DSH 0.2.2 起在「插件」页点开它，点「更新到 …」；更老的 DSH 先卸载，再按包名添加一次（新版发布大约一天后才装得到）。包名 `dsh-chrome-bridge`。

## [v1.16.2](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.16.2) — 说明里写上新版 DSH 怎么更新（2026-11-06）

- DSH 0.2.2 起，「插件」页点开插件就能「更新到」新版，说明里改成这样写（老版本 DSH 仍然卸载再添加）。
- 代码没有改动，已经装好的不用更新。

The README now explains updating on DSH 0.2.2+: open the plugin on the Plugins page and click "Update to …" (older DSH: uninstall and add again). No code changes.

安装 / 更新：DSH 0.2.2 起在「插件」页点开它，点「更新到 …」；更老的 DSH 先卸载，再按包名添加一次（新版发布大约一天后才装得到）。包名 `dsh-chrome-bridge`。

## [v1.16.1](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.16.1) — 修复：刚打开的慢网页列不出来、接着操作报「没指定标签页」（2026-11-06）

插件更新到 1.16.1，Chrome 扩展更新到 1.13.1。本地版扩展跟着插件自动更新；商店版要等商店审核通过。

- **修复：打开一个加载慢的网页后，紧接着操作它会报「没指定标签页」**。网站还没回话的那一小会儿，扩展列标签页时把这一页漏掉了，DSH 以为它被关了。现在没加载完的页也列得出来，不传 tab 也能接着用刚打开的页。
- 测试里加了一个故意慢 2 秒的页面，以后不会再犯。

商店版扩展还没更新时，这个问题照旧：可以先在操作时写明标签页 id。

Fixed: right after opening a slow-loading page, using it without passing `tab` failed with "no tab specified", and the page was missing from the tab list until the site answered. Pages that are still loading are now listed. Extension 1.13.1 (Web Store copy pending review).

安装 / 更新：DSH 0.2.2 起在「插件」页点「更新」；更老的 DSH 先卸载，再按包名 `dsh-chrome-bridge` 添加一次（新版发布大约一天后按包名才装得到）。

## [v1.16.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.16.0) — 新页开在单独窗口，不打扰你正在用的窗口（2026-11-03）

插件更新到 1.16.0，Chrome 扩展更新到 1.13.0。本地版扩展跟着插件自动更新；商店版要等商店审核通过。

- **新页开在单独窗口**（#1）：agent 新开的页放进你 Chrome 里一个单独的后台窗口，登录状态都在；你自己的窗口不多标签页，焦点也不动。之后新开的页都进这个窗口；关掉它，下次会再开一个。不想要的话，在扩展面板或 DSH 设置卡里关掉「新页开在单独窗口」（或者运行 `cb window off`），新页就像以前一样开在你当前窗口的后台。
- **修复：Chrome 开着几天后突然连不上，报「token 不匹配」**。原因是 Mac 每天 0 点会删掉 /tmp 里 3 天没用过的文件，把连接用的口令文件删了。现在宿主会自己把它写回去；如果连接文件整个被删，宿主会自动重开。这条只靠插件更新，商店版扩展不用等审核。
- **修复：开着好几个 Chrome 窗口时，被操作的标签页会被挪进当前窗口**。
- `tab="active"` 遇到多个窗口时，取你最后在用的那个窗口里的页。
- 你在隐身窗口里时，新页开进隐身的单独窗口，不会把隐身浏览带进普通窗口。你把自己的页拖进干活窗口，DSH 也不会把它切走。
- 宿主更稳：重启时会等手上的操作做完；等不到就明确说「做没做成不确定」，免得模型盲目重做。还修了两个老问题：收到坏请求会崩溃；两个请求撞了编号会拿错结果。

商店版扩展还没更新时，新页照旧开在你当前窗口的后台，其它修复照常生效。

New pages the agent opens now go into a separate background Chrome window (same profile, so your logins work), so your own window keeps its tabs and focus; switch it off in the panel, the DSH settings card or with `cb window off`. Fixed: after Chrome had been open for a few days, the bridge could stop working with "token mismatch" because macOS's daily /tmp cleanup deleted the token file; the host now restores it. Fixed: with several Chrome windows, a controlled tab could be moved into the current window. Incognito pages get their own incognito work window, and a tab you drag into the work window is never switched away. The host now finishes in-flight calls before restarting (or says the outcome is unknown), and no longer crashes on malformed requests or mixes up results when two clients reuse an id. Extension 1.13.0 (Web Store copy pending review).

安装 / 更新：在 DSH「插件」页卸载后，按包名 `dsh-chrome-bridge` 再添加一次（新版发布大约一天后按包名才装得到）。

## [v1.15.2](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.15.2) — npm 页补上说明（2026-10-31）

- npm 上以前没有说明（包里没带 README），现在有了：怎么装、怎么更新、系统要求。
- 简介改成从 Chrome 应用商店装扩展（以前写的是只能手动加载）。
- 代码没有改动，已经装好的不用更新。

The npm page now has a README (install, update, requirements), and the package description points to the Chrome Web Store. No code changes.

## [v1.15.1](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.15.1) — 安装说明更新（2026-10-31）

- 安装改成：DSH「插件」页 →「添加插件」，填 `dsh-chrome-bridge`。新版 DSH 的 `dsh plugin add` 要带 `--profile`，桌面版的 profile 又不让命令行装，以前 README 里的写法照着做会报错。
- 按包名装时，DSH 连不上 npm 官方源会自动改用国内镜像（npmmirror），不用连 GitHub。
- 代码没有改动，已经装好的不用更新。

Install instructions now say: DSH Plugins page → Add plugin → enter `dsh-chrome-bridge`. The old `dsh plugin add` line fails on current DSH (it needs `--profile`, and the desktop profile is app-managed). By package name, DSH falls back to the npmmirror mirror when npm is unreachable. No code changes.

## [v1.15.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.15.0) — 能下载文件，能读写 iframe 里的内容（2026-10-25）

插件更新到 1.15.0；Chrome 扩展没变，商店版不用等审核。

- **下载文件**（新工具 `browser_download`）：按快照里的编号、选择器或网址下载，带着你在这个网站的登录状态。默认存进「下载」文件夹，也可以存进当前工作目录。认得服务器给的中文文件名、跳转、blob 链接；重名不覆盖；下到的是网页（多半是要先登录）会提醒。
- **iframe**：同源 iframe 里的按钮、输入框、下拉框会出现在快照里，能按编号点、打字、选、截图；读文字也会带上 iframe 里的字。跨站 iframe 浏览器不让读，会给一行提示。
- **Windows**：中文用户名下读注册表不再乱码。

Downloads (new `browser_download` tool, uses your login on that site) and same-origin iframes (snapshot, click, type, select, screenshot, read text). The Chrome extension is unchanged.

安装 / 更新：`dsh plugin add https://github.com/OrderG-X/dsh-chrome-bridge/releases/latest/download/dsh-chrome-bridge.tgz`

## [v1.14.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.14.0) — 支持 Windows 和 Linux（2026-10-24）

插件更新到 1.14.0；Chrome 扩展没变（还是 1.12.0），商店版不用等审核。

- **Windows**：装插件时自动写好 Chrome（和 Edge）的原生宿主注册（注册表），宿主走 Windows 命名管道。扩展照旧从 Chrome 应用商店装，或在 `chrome://extensions` 加载已解压的 `%USERPROFILE%\dsh-bridge-extension`（路径会复制好，粘进文件框顶上的地址栏）。
- **Linux**：注册写进 `~/.config/google-chrome/NativeMessagingHosts`。
- **每天自动真机测试**：GitHub 的 macOS / Windows / Linux 机器上，自动安装 → 真 Chrome 加载扩展 → 宿主连上 → 读真页面，三家都通过。Windows、Linux 还没在真人电脑上用过，遇到问题请[提 issue](https://github.com/OrderG-X/dsh-chrome-bridge/issues/new/choose)。
- macOS 上用法不变。

安装 / 更新：`dsh plugin add https://github.com/OrderG-X/dsh-chrome-bridge/releases/latest/download/dsh-chrome-bridge.tgz`

## [v1.13.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.13.0) — 不会默认去动你正在看的页面，暂停更牢（2026-10-21）

插件更新到 1.13.0，扩展更新到 1.12.0。本地版扩展在 DSH 重启后自动更新；商店版要等商店审核通过。

- **不会默认去动你正在看的页面**：模型用浏览器工具时不指定标签页，只接着用它自己打开或操作过的那一页；一个都没有就报错说明。要操作你当前这页，得明确说。
- **暂停更牢**：扩展自己的页面任何时候都不让自动化碰；恢复控制只认你在工具栏面板里亲手点的那一下。
- **隐私和安全**：密码不进工具结果，也不进「最近动作」；上传只能用工作目录和临时目录里的文件，隐藏文件不行；本地通信文件放进只有你能访问的目录；去掉了遗留的 spoof.js。
- **更稳**：长时间等待、整页截图不再被误判超时；页面加载中关掉标签页立刻报错；不再挪动你固定的、自己分好组的标签页；断线重连有退避。

安装 / 更新：`dsh plugin add https://github.com/OrderG-X/dsh-chrome-bridge/releases/latest/download/dsh-chrome-bridge.tgz`

## [v1.12.1](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.12.1) — 商店上线，装扩展不用开发者模式了（2026-10-19）

插件更新到 1.12.1。扩展没改，还是 1.11.0。

DSH Bridge 已经在 Chrome 应用商店上线：<https://chromewebstore.google.com/detail/bippcbbbipppmhjkjomgdnjbooecbimo>

- **装扩展更省事**：从商店点「添加至 Chrome」就行，不用开发者模式。
- **DSH 设置页**：没连上时多了一个「去商店装」按钮。
- **报错提示**：先给商店链接，再给「加载已解压」的步骤。

安装 / 更新：`dsh plugin add https://github.com/OrderG-X/dsh-chrome-bridge/releases/latest/download/dsh-chrome-bridge.tgz`

## [v1.12.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.12.0) — 页内光标换新：跟桌面光标统一样式（2026-10-18）

插件更新到 1.12.0。扩展没改，还是 1.11.0，不用在 Chrome 里重新加载。

- **新样式**：半透明浅蓝箭头，名牌带地球图标「🌐 DSH」。跟 [dsh-mac-computer-use](https://github.com/OrderG-X/dsh-mac-computer-use) 的桌面光标同一套样式（那边是实心蓝 + 显示器图标），一眼分得清是在操作浏览器还是桌面。
- **更顺的动效**：沿浅弧线滑过去，到点轻轻回弹；点击时缩一下再弹回，带一圈柔和涟漪。
- **更清楚**：透明度调高了，闲置 6 秒后才变淡。

安装 / 更新：`dsh plugin add https://github.com/OrderG-X/dsh-chrome-bridge/releases/latest/download/dsh-chrome-bridge.tgz`

## [v1.11.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.11.0) — DSH 里的中文卡片和设置页（2026-10-17）

插件和扩展都更新到 1.11.0。

- **插件卡片换成中文**：DSH「插件」页里显示「Chrome 浏览器控制」和一句说明，不再只是英文包名（英文环境显示 Chrome Bridge）。
- **新的设置页**（点进插件就有）：
  - 连没连上、扩展是本地版还是商店版、正在控制哪些标签页，一键全部松手。
  - 开关：暂停 DSH 控制浏览器、页面里显示 DSH 光标。
  - 没连上时告诉你差哪一步，能一键打开安装页。
- **安全**：设置页只能暂停，不能恢复控制 —— 恢复只能在 Chrome 工具栏的 DSH Bridge 面板里点。设置页的数据路由只收本机请求、拒绝跨站。

商店版扩展还是 1.10.0：商店用户能看到状态，但要等商店更新后才能在设置页里切开关。

安装 / 更新：`dsh plugin add https://github.com/OrderG-X/dsh-chrome-bridge/releases/latest/download/dsh-chrome-bridge.tgz`

## [v1.10.1](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.10.1) — 认得商店版扩展（2026-10-17）

只改插件，扩展本体不变（仍是 1.10.0）。为 Chrome 应用商店版做准备（商店审核中）。

- **认得商店版扩展**：本机宿主同时放行本地「加载已解压」版和商店版的扩展 ID。
- **装好的判据只看宿主连不连得上**：连得上就不再提示任何安装步骤；装了商店版但连不上时，不再让人去「加载已解压」，改成提示检查扩展是否启用、重启 Chrome。
- **自动重载只管本地解压版**：商店版不会因为版本号对不上被反复重载、掐断连接。
- 没装扩展时的引导末尾加了一句「也可以从 Chrome 应用商店安装」（商店链接等审核通过后补上）。

安装 / 更新：`dsh plugin add https://github.com/OrderG-X/dsh-chrome-bridge/releases/latest/download/dsh-chrome-bridge.tgz`

## [v1.10.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.10.0) — 11 个工具、扩展面板、光标重做（2026-10-17）

这一版把浏览器工具补齐到 11 个，加了扩展面板，光标整个重做。

**工具**
- 读页面时给可交互元素编号，点击 / 输入直接用 `[n]`，不用再猜选择器。
- 新增 `browser_drag`：按编号、选择器、文字或坐标拖拽，原生拖放和鼠标拖拽都支持。
- 新增 `browser_devtools`：看控制台、网络请求、请求的返回内容。
- `browser_nav` 能后退 / 前进 / 刷新；`browser_wait` 能等文字、等网址、等元素消失。

**扩展面板**（点工具栏上的扩展图标）
- iOS 玻璃质感。连接链路一眼看清；按 DSH 会话列出它在动哪些标签页，可以一键切过去、一键松手。
- 最近动作和失败原因；「允许 DSH 控制」暂停开关；「页面里显示光标」开关；复制诊断信息。

**页内光标 v3**
- 蓝色箭头 + DSH 名牌，沿弧线滑过去，名牌写着正在干什么（点击 / 输入 / 拖拽 / 滚动 / 悬停）。
- 盖得住模态框和全屏；换页面从上一页的位置接着出现；后台标签页也不会卡在半路。
- 点击前等光标到位；密码框只显示圆点。

**标签页上的小鼠标**
- 图标换成和光标同款。
- 修了两个老问题：页面有自己图标时小鼠标挂不上；没图标的页面松手后小鼠标不走。

升级：DSH 重启后插件会自动把扩展更新到 1.10.0。

## [v1.7.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.7.0) — 独立审计后的 9 条修复（2026-10-17）

找了一个独立审计员（另一个 agent）对扩展和插件做只读对抗审查，12 条发现里 9 条真问题，这一版全修了。真机复现过的几条：

- **空闲松手后 scroll/key/hover/dialog 永久失败**：这几个 op 直接发 CDP 命令、绕过了自动重连。现在统一在 send() 里 ensure()，提示也改成直接重试即可。
- **松手后小鼠标灭了不再亮**（页内光标其实还在）：图标状态改为只认 cursorReady，松手时清掉并用 scripting 在 MAIN world 收掉页内光标。
- **scroll 挂死**：Chrome 155 里 Input.dispatchMouseEvent(mouseWheel) **事件生效但不回包**，等回复会挂到 45 秒客户端超时。改成不等回包；后台标签页 Chrome 不为滚轮合成帧，退回 JS scrollBy（实测前后台都能滚）。
- **多个受控标签页共用一个组**（v1.6.3 已修）+ 组按窗口记。
- 宿主掉线时逐个断真实调试会话、netPending 加上限、worker 里的异步调用统一挂 catch。

另有插件侧三条（hover 坐标、截图 jpeg 的 mediaType、安装提示按真实状态分支）。

## [v1.6.3](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.6.3) — 多个受控标签页共用一个组（2026-10-17）

自审发现并修掉：

- 同时操作多个标签页时，`chrome.tabs.group({tabIds:[id]})` 不带 `groupId` 会给**每个标签页各建一个同名蓝组** —— 实测 3 个标签页 = 3 个「DSH agent 正在操作」，看着像坏了。现在统一复用同一个组（记录里的 id → 按标题找 → 都没有才新建）。
- 文档补齐 `scripting` 权限的用途说明（PRIVACY.md + 商店 listing），上架时要逐条说明。

实测：3 个标签页同一 groupId ✅ / 关掉其中一个其余留组 ✅ / 70 秒空闲自动松手拆组 ✅ / 重载扩展不误拆已 attach 的 ✅。

## [v1.6.2](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.6.2) — 小鼠标的语义：页面里真有光标才亮（2026-10-17）

按用户提的语义改：

- **蓝色标签组**「DSH agent 正在操作」= 这个标签页正在被操作（attach 即亮，照旧）
- **标签上的小鼠标**（favicon + 工具栏图标）= **这个页面里真的有一只鼠标**：
  - agent 画出页内光标（点击 / 输入 / cb cursor move|click）时才亮
  - cb cursor hide、页面导航、agent 松手 → 灭
  - **只读文本（cb text）不再点亮**

四条路径实测：读→无、点→有、hide→灭、导航→灭。

## [v1.6.1](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.6.1) — favicon 回退成静态（动画在标签栏上做不到）（2026-10-17）

实测两个都试过，结论是**标签页 favicon 动画做不了**：

- 每 90ms 换一个 `<link rel=icon>`：Chrome 大约 1~2 秒才刷新一次 favicon，帧根本显示不出来
- 用 animated GIF 当 favicon：Chrome 不播（6 次采样颜色恒定）

所以回到静态的那只小鼠标（v1.5.2 的素材，光晕还在图里，只是不呼吸），并去掉每帧改 DOM 的定时器。
想要会动的光晕，走**页内光标**（原本就是流动的渐变 + 雾状）和接下来的**侧栏面板**。

## [v1.6.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.6.0) — 标签页上那只鼠标会呼吸了（2026-10-17）

受控标签页的 favicon 现在是**12 帧动画**：箭头本体不动，外圈一层淡蓝光晕随相位呼吸，再叠一层更散、反向旋转的光晕 —— 就是 Codex 光标周边那种光影。

实现：页面里的 `<link rel=icon>` 每 90ms 换一帧（PNG 全 alpha，比 GIF 干净，也不受页面 CSP 影响）。松手 / 导航即停并移除。

## [v1.5.2](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.5.2) — 图标换成真正的光标素材（2026-10-17）

上一版图标是我拿页内光标的雾状 mask 自己填色拼出来的，形状发胖、缩到 16px 就糊。

这版直接用**桌面光标那份 300×300 素材**（取自 Codex 的箭头、重新配色成蓝色），裁掉多余留白 + 一层淡阴影（浅色标签栏上也有轮廓），16/32px 补一点锐化。工具栏图标与标签页 favicon 同源。

## [v1.5.1](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.5.1) — 换成咱们自己的鼠标（2026-10-17）

上一版的鼠标是我临时画的箭头，不对味。现在直接用**页内光标那把形状**（Codex 风圆角箭头，从 `in-page-cursor.js` 的 mask 取出），填同一套蓝色渐变、加白描边 + 淡阴影：

- 标签页 favicon（受控时）和工具栏图标都用它；16px 单独用粗描边，缩到标签栏大小也认得出
- 松手/导航自动还原，逻辑不变

## [v1.5.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.5.0) — 标签页上有只小鼠标（像 Codex 那样）（2026-10-17）

受控标签页的 **favicon 直接换成小鼠标**：

- agent 一碰某个标签页，那个标签页在标签栏上的图标就变成小鼠标（`chrome.scripting` 注入 data URL 的 `<link rel=icon>`，绕开页面 CSP）
- 松手（空闲 60 秒 / `cb detach` / 关标签 / 点掉调试提示）就移除，页面自己的 favicon 自动回来；页面导航后 favicon 也会自然复原，下次控制再补
- 和已有的两重提示叠加：蓝色标签组「DSH agent 正在操作」+ 工具栏图标变鼠标

新增 `scripting` 权限。扩展与插件版本 1.5.0。

## [v1.4.1](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.4.1) — 小鼠标图标就位（2026-10-17）

小修：v1.4.0 里那个蓝点角标跟图标同色、根本看不见 —— 去掉它，**工具栏图标换成小鼠标本身**就是这个标签页正在被操作的提示（实测在 Chrome 里能看到蓝底白箭头图标）。标签组「DSH agent 正在操作」照旧。

## [v1.4.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.4.0) — 看得见 agent 在动哪个标签页（2026-10-17）

三处看得见的提示，都是实机验收过的：

- **受控标签页自动进组**：agent 碰过的标签页会加入蓝色标签组 `DSH agent 正在操作`；松手就还原 —— 空闲 60 秒断开、`cb detach`、标签页被关、或点掉 Chrome 那条调试提示，都会把组拆掉、角标清空，不留痕。
- **小鼠标提示**：只有被控制的那个标签页，工具栏图标换成小鼠标（cursor16/32/48）+ 蓝点角标 + 「DSH agent 正在操作这个标签页」。
- **自愈**：MV3 的 worker 随时会被挂起、扩展重载会清空内存状态，而 Chrome 里的组是持久的 —— worker 起来时用 `chrome.debugger.getTargets()` 对账：还挂着会话的认领回来，没会话的孤儿组与残留角标拆掉。

新增 `tabGroups` 权限；`tabs` 接口多返回 `grouped` / `groupId`（面板要用）。扩展与插件版本都到 1.4.0。

## [v1.3.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.3.0) — 引导式安装：把最后一次点选铺到你手边（2026-10-17）

装法不变（`dsh plugin add` 一条命令装好宿主与注册），但**最后一次点选**不再让你自己找页面、找目录：

- 插件第一次发现连不上宿主时（每个会话一次），会**用后台标签页打开 `chrome://extensions`**，并**把 `~/dsh-bridge-extension` 复制进剪贴板** —— 文件框里 ⌘⇧G → ⌘V → 回车就选好了
- 报错文字里同步写着这三步，不会静默失败
- 源码安装多了 `./bridge setup`：装宿主 → 打开页面 → 复制路径 → **轮询 socket，扩展一连上自动打 ✅**（不用自己判断成没成）

商店路线暂时搁置（Chrome 137+ 已实测无法脚本装扩展，商店还要审 `debugger` 权限），所以把这段手动做到最省事。

## [v1.2.1](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.2.1) — 后台标签页点得动了 + Trusted Types 站点不再失效（2026-10-17）

实测踩出来的两个真 bug，都会让 agent 在真实页面里干不了活：

- **后台标签页里 `browser_click`（按选择器/按文字）会卡死**：等两次 `requestAnimationFrame` 才取坐标，而 Chrome 在隐藏标签页里会暂停 rAF，Promise 永不 resolve → 45 秒超时且不回话。改为 rAF 之外挂 120ms 定时器兜底，后台标签页现在正常返回（`点了 a「Learn more」 @ (857, 780)`）。
- **Gmail 这类开了 Trusted Types 的站点注入不了页内光标**：`sr.innerHTML` 被浏览器直接拒绝（`This document requires 'TrustedHTML' assignment`），连带整个点击作废。改成 DOM API 搭浮层、样式走 `<style>.textContent`，注入恢复正常。

扩展 1.3.1 → 1.3.2，插件 1.2.0 → 1.2.1；tarball 资产名不变，目录条目用的 `latest/download` 现在就是本版。

## [v1.2.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.2.0) — 宿主随包自带，装完只差一次点选（2026-10-17）

目录收录反馈（awesome-dsh-plugin #6843）第二条路的落实：把宿主打进包，让 `dsh plugin add` 一步到位。

- **插件包自带宿主**：MV3 扩展、Node 原生宿主、`cb` CLI、页内光标脚本都收进 `plugin/vendor/`（单一来源）
- **首次加载自动安装**：`plugin/setup.js` 幂等地把扩展落到 `~/dsh-bridge-extension`、宿主落到 `~/.dsh/chrome-bridge/host/`，并写好 Chrome 的 `NativeMessagingHosts/com.dsh.bridge.json`；扩展 ID 用 Node 从 manifest key 推导，**不再需要 python3、不再需要 clone 仓库/install.sh**
- **报错即指引**：未加载扩展时 `browser_*` 直接给出剩余步骤（打开 `chrome://extensions` → 开发者模式 → 加载已解压的扩展程序 → 选 `~/dsh-bridge-extension`）
- 唯一保留的手动步骤就是这一次点选：Chrome 137+ 移除了 `--load-extension`，非商店扩展无法被脚本装入
- `install.sh`/`bridge` 走同一套落盘位置；README 中英主流程改为「一条命令 + 一次点选」

## [v1.1.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.1.0) — 前置安装写明白 + 报错带指引（2026-10-17）

目录收录反馈（awesome-dsh-plugin #6843）的配套修正：

- **未装宿主时报错改为带完整安装指引**：clone 仓库 → 跑 `./install.sh` → chrome://extensions 加载 `~/dsh-bridge-extension`，一步不落地写在错误信息里，不再静默失败
- **包描述写明一次性前置**：browser_* 工具需要配套 Chrome 扩展（README 有完整步骤），install.sh 在非 macOS 上会给明确提示
- **安装包补上 image-guard.js**：修复打包清单遗漏；「图片超过 64 张自动卸下最老的并重试」能力现在随包正常分发

## [v1.0.0](https://github.com/OrderG-X/dsh-chrome-bridge/releases/tag/v1.0.0) — 首个公开版本（2026-10-07）

让 DSH 的 agent 在你正在用的 Chrome 里动手：带登录态、不新开浏览器、装一次永久可用。

### 三个关键差异
- **native messaging，不开 TCP 端口** —— 扩展 ↔ 本地 Node 宿主走原生消息管道；CLI 走 0600 Unix socket + token
- **chrome.debugger → 真实 CDP** —— 点击/按键是真实 Input 事件（带 user gesture），顺带白拿截图、网络、console
- **人看得见的光标** —— 页内小光标，且**会出现在截图里**，人和模型看到同一画面

### 包含
- MV3 Chrome 扩展 + Node 原生宿主 + `cb` CLI + 管理脚本
- **9 个 DSH 原生工具**：browser_tabs / read / click / input / nav / screenshot / eval / wait / dialog
- DSH 技能（新会话自动知道怎么用）
- 截图以图片形式返回给模型
- 动态 hero + 真实操作演示 GIF

**本仓库不含 agent** —— agent 是 DSH（harness）自带的，这里只给它一双手。

### 安装
```bash
git clone https://github.com/OrderG-X/dsh-chrome-bridge.git
cd dsh-chrome-bridge && ./install.sh
```
然后在 chrome://extensions 加载 `~/dsh-bridge-extension`（一次性）。

MIT。

# scratch —— 测试与开发工具

这里的脚本分三档：**不需要浏览器的单测**（CI 必跑）、**真浏览器实机测试**（本机装好插件和扩展后手动跑）、**端到端**（干净机器上从头装一遍，CI 的 `E2E_CMD`）。

## 一、单测（不需要浏览器）

```bash
node scratch/run-unit-tests.mjs   # 全部，按顺序跑，末尾汇总通过数
node scratch/test-i18n.mjs        # 也可以单个跑
npm --prefix plugin test          # 等价（在 plugin/ 里 npm test 也行）
```

清单只有一份：`scratch/run-unit-tests.mjs`。CI 的 `TEST_CMD` / `TEST_CMD_WINDOWS` 都指向它，新加单测改这里即可，不要再去 `.github/plugin.env` 抄命令。

| 文件 | 管什么 |
|---|---|
| `test-i18n.mjs` | `plugin/i18n/` 三种语言字典：键一致、`%占位符` 一致、en 里没中文、ru 里是西里尔字母 |
| `test-ui-i18n.mjs` | 给人看的界面文字：扩展弹窗、DSH 设置卡、商店摘要，zh / en / ru 是否对齐 |
| `test-setup.mjs` | 假 HOME 跑一遍首次加载自动安装：落盘位置、注册文件里的 path 与 allowed_origins |
| `test-groups.mjs` | 受控标签页进蓝色组 / 退出拆组，用户固定的和已分组的标签页不动 |
| `test-window.mjs` | 新页开在单独干活窗口的开关；「用户正在看的那一页」怎么挑 |
| `test-host-heal.mjs` | 宿主自愈：token 文件被系统清掉会补写，socket 没了等调用回完再退出 |
| `test-image-guard.mjs` | 图片限额守卫（`plugin/index.js` 的 request-error 监听器） |
| `test-win.mjs` | Windows / Linux 分支：`paths()`、`run.bat`、注册目录（在 Mac 上也能跑） |
| `test-download.mjs` | `browser_download` 起名：Content-Disposition、非法字符、补扩展名、重名加 (1) |
| `test-host-protocol.mjs` | 宿主协议：请求 / 回包、日志轮转、升级时把手上的调用排空 |
| `test-security-tools.mjs` | 工具参数校验与越权拦截（扩展页、跨站框架、上传路径等） |
| `test-panel-auth.mjs` | 设置页路由：DSH 0.2.2 / 0.2.3 双代宿主鉴权、owner peer、跨站 Origin / Sec-Fetch-Site 围栏 |
| `test-cb.mjs` | `cb` 命令行：doctor、上传 / 截图守卫、`eval --file` |
| `test-ext-core.mjs` | 扩展核心引擎：写队列、白名单、黄条暂停、handoff 与下载 |
| `test-cursor-perf.mjs` | 页内光标不消失、人工接管后恢复、屏外 clickText、过期点击拦截与 2.0.2 性能瘦身 |
| `test-oopif.mjs` | 跨站 iframe（OOPIF）穿透、隔离 ref 与受保护网站确认闸门 |
| `test-mock-har.mjs` | Fetch 中枢、网络 Mock 与脱敏 HAR 1.2 导出 |
| `test-gif-record.mjs` | Set-of-Mark 截图、`browser_record` 与零依赖 GIF 编码 |
| `test-multi-profile.mjs` | 多 Profile 宿主注册表、路由与 `cb --host` |
| `test-confirm-welcome.mjs` | 受保护网站确认闸门（拒绝 / 超时 / 伪造）与首次安装欢迎页 |
| `test-v21-speed.mjs` | v2.1.0 极速架构端到端回归：单跳 `act`、`browser_batch`、默认 `observe=diff`、生命周期、`MutationObserver` 等待、三档光标、安全围栏与旧扩展降级 |
| `check-ext-version.mjs` | 扩展升版防呆：相对最近 `v*` 标签改过扩展源码，`manifest.json` 版本就必须升 |

`check-ext-version.mjs` 的两条规矩：

- 浅克隆 / 没有 `v*` 标签时安全跳过（发版 CI 的 checkout 就是浅的）；
- `dist/dsh-bridge-store-<版本号>.zip`（或旧版 `dist/dsh-bridge-store.zip`）存在时，包内 manifest 版本必须和源码一致（`dist/` 不进仓库，CI 里自动跳过）。

## 二、真浏览器实机测试（需已装好插件 + 扩展）

这些脚本会在真 Chrome 里后台开本地测试页，走插件注册的 `browser_*` 工具（和模型调的是同一份代码），跑完自己收拾标签页。先确认 `cb status` 里扩展连接是 ✅。

```bash
node scratch/test-default-tab.mjs   # 不传 tab 时不碰用户正在看的那页
node scratch/test-refs.mjs          # 元素编号 snapshot + ref
node scratch/test-more.mjs          # console / network / 前进后退 / 等文字 / 拖拽
node scratch/test-panel.mjs         # DSH 设置卡后端（panel.js）与几条把门规则
node scratch/test-popup.mjs         # 扩展页面不让自动化碰（暂停开关不能被模型解除）
node scratch/test-favicon.mjs       # 控制时标签页小鼠标图标，松手换回
```

## 三、端到端（干净机器从头装，CI 的 `E2E_CMD`）

```bash
bash scratch/e2e.sh                 # CI 入口：逐个跑，一种没过不影响后面的，最后整体失败
node scratch/e2e-chrome.mjs         # 直接装：真 HOME 注册 → 起真浏览器 → 加载扩展 → 连宿主 → 读页面
node scratch/e2e-dsh.mjs            # 装进真 DSH（dsh plugin add）再走一遍
```

- `e2e-chrome.mjs` 支持 `--cjk-home`（中文带空格的用户目录）、`--headed`（有界面的 Chrome）、`--browser edge`，Windows 的 CI 会各跑一遍。
- `e2e-features.mjs`（下载、同源 iframe）和 `e2e-upload.mjs`（上传文件）由 `e2e-chrome.mjs` 在连上宿主后调用，不单独跑。
- `e2e-v2.mjs` 是 2.0 旗舰能力的真机验收（Set-of-Mark 截图、GIF 录屏、Mock / HAR、多 Profile、面板默认值），同样由 `e2e-chrome.mjs` 调用，不单独跑。
- `e2e-lib.mjs` 是公共件：找浏览器、用 `--remote-debugging-pipe` 启动并加载已解压扩展、跑 `cb`、记结果。

## 四、其他

- `check-ext-version.mjs`、`run-unit-tests.mjs` —— 上面第 1 节说的门禁与清单，不是测试用例本身。

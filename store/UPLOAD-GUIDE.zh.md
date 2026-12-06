# 更新 Chrome 应用商店扩展至 v2.1.0（2026-12-06）

在开发者后台更新现有的 [DSH Bridge 商店条目](https://chromewebstore.google.com/detail/bippcbbbipppmhjkjomgdnjbooecbimo)，条目 ID 为 `bippcbbbipppmhjkjomgdnjbooecbimo`。v2.1.0 带来全链路极速与提效升级：新增第 16 个工具 `browser_batch`、动作默认 `observe="diff"` 自动回看、单跳 `act` / 60ms 极速滚动 / `wait="dom"` 生命周期 / 页内 `MutationObserver` 等待 / SW 单跳拖拽 / 页内增量快照 `snapshotScan`、以及弹窗页内光标「极速 / 流畅 / 关闭」三档切换。**权限零新增**：仍是 `debugger`、`tabs`、`scripting`、`tabGroups`、`alarms`、`nativeMessaging`、`storage` + `<all_urls>`，老用户自动更新、不会被停用。

## 提交材料

| 东西 | 在哪 |
|---|---|
| 要上传的包 | `dist/dsh-bridge-store-<版本号>.zip`（重新生成：`./bridge store-pack`） |
| 所有要填的文案 | [store/listing.md](listing.md)（一段一段复制粘贴） |
| 截图（5 张内容图，都 1280×800） | `store/screenshots/1-real-chrome.png`、`2-fifteen-tools.png`、`3-panel.png`、`4-protected-sites.png`、`5-devtools-record.png` |
| 小宣传图（第 6 张） | `store/screenshots/promo-440x280.png` |
| 隐私政策网址 | https://github.com/OrderG-X/dsh-chrome-bridge/blob/main/PRIVACY.md |

截图对应本次要讲的故事：真实 Chrome 里的页内光标（`1-real-chrome`）、15 个工具（`2-fifteen-tools`）、扩展面板（`3-panel`）、受保护网站的确认小窗（`4-protected-sites`）、DevTools 面板与录屏结果（`5-devtools-record`）。

## 上传并送审

1. 在仓库根目录运行 `./bridge store-pack`。确认输出显示扩展版本 `2.1.0`，并生成 `dist/dsh-bridge-store-2.1.0.zip`。
2. 登录 [Chrome Web Store 开发者后台](https://chrome.google.com/webstore/devconsole)，打开现有 DSH Bridge 条目，核对条目 ID。
3. 在 **Package** 页点 **Upload New Package**，上传 ZIP。确认后台显示待提交的版本为 `2.1.0`。[Google 官方更新说明](https://developer.chrome.com/docs/webstore/update)
4. 在 **Store listing** 和 **Privacy practices** 页按 [listing.md](listing.md) 更新本次涉及的文案、5 张截图和权限说明。**权限列表保持原样**，不要删掉已有项；在说明里写清「2.1.0 未新增权限」。**Remote code** 选 **No**。
5. 在 **Test instructions** 页粘贴 [审核说明](listing.md#test-instructions-tab-for-the-reviewer) 代码块。核对后台字符数不超过 500（当前 **496** 字符），再点 **Submit for review**。

## 审核通过之后

在原商店条目确认已发布版本为 `2.1.0`，再确认商店版能连接本机宿主。然后验证三件事：

- 老版本静默升级到 `2.1.0` 后扩展没有被停用（权限未变，不应出现重新授权提示）；
- 扩展弹窗里「受保护网站」默认是空列表，手动加一个域名后，操作该站点前会弹确认小窗；
- 首次安装（不是更新）才会打开一次 `welcome.html`。

## 万一被拒 / 被打回

九成是问 `debugger` 权限的用途：`listing.md` 里已经按商店的口径写好了理由（含 Mock / HAR / 录屏的新增用途），直接把那一段回给审核即可。
如果被问「为什么要注入所有框架」，指向 `scripting` 那一段：跨站 iframe 也属于用户当前正在看的页面，注入只用 ISOLATED world、只在该受控标签页内，不碰其他标签页。
被要求补充材料也别改代码，先回话，我来处理。

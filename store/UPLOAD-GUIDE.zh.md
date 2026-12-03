# 更新 Chrome 应用商店扩展至 v1.16.0（2026-12-03）

在开发者后台更新现有的 [DSH Bridge 商店条目](https://chromewebstore.google.com/detail/bippcbbbipppmhjkjomgdnjbooecbimo)，条目 ID 为 `bippcbbbipppmhjkjomgdnjbooecbimo`。v1.16.0 随包提供页内光标 `in-page-cursor.js`，并加入 `Alt+Shift+X` 急停和人工协助交接。

## 提交材料

| 东西 | 在哪 |
|---|---|
| 要上传的包 | `dist/dsh-bridge-store.zip`（重新生成：`./bridge store-pack`） |
| 所有要填的文案 | [store/listing.md](listing.md)（一段一段复制粘贴） |
| 截图 | `store/screenshots/1-real-chrome.png`、`2-eleven-tools.png`、`3-panel.png`（都 1280×800） |
| 小宣传图 | `store/screenshots/promo-440x280.png` |
| 隐私政策网址 | https://github.com/OrderG-X/dsh-chrome-bridge/blob/main/PRIVACY.md |

## 上传并送审

1. 在仓库根目录运行 `./bridge store-pack`。确认输出显示扩展版本 `1.16.0`，并生成 `dist/dsh-bridge-store.zip`。
2. 登录 [Chrome Web Store 开发者后台](https://chrome.google.com/webstore/devconsole)，打开现有 DSH Bridge 条目，核对条目 ID。
3. 在 **Package** 页点 **Upload New Package**，上传 ZIP。确认后台显示待提交的版本为 `1.16.0`。[Google 官方更新说明](https://developer.chrome.com/docs/webstore/update)
4. 在 **Store listing** 和 **Privacy practices** 页按 [listing.md](listing.md) 更新本次涉及的文案、截图和权限说明。**Remote code** 选 **No**。
5. 在 **Test instructions** 页粘贴 [审核说明](listing.md#test-instructions-tab-for-the-reviewer) 代码块。核对后台字符数不超过 500，再点 **Submit for review**。

## 审核通过之后

在原商店条目确认已发布版本为 `1.16.0`，再确认商店版能连接本机宿主。

## 万一被拒 / 被打回

九成是问 `debugger` 权限的用途：`listing.md` 里已经按商店的口径写好了理由，直接把那一段回给审核即可。
被要求补充材料也别改代码，先回话，我来处理。

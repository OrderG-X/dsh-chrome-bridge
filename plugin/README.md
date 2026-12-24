# Chrome 浏览器控制

让 DSH 直接操作你正在用的 Chrome：真点击、真输入，页面里看得到它的光标，你的登录状态都在。

- 自带 16 个 `browser_*` 原生工具：读页面（含跨站 iframe 与 `mode="page"`）、单跳极速点击/输入/拖拽、批量连贯执行 `browser_batch`、默认 `observe="diff"` 自动回看变化、批量填表、下载（含点了才生成的文件）、页内等待、看 console 和网络请求、网络 Mock 与脱敏 HAR，以及需要你本人过登录 / 验证码时把页面交还给你的 `browser_handoff`、把操作过程录成 GIF 动图的 `browser_record`。
- 截图可以给可点元素标编号（`marks`），也能在跨站 iframe 里操作；同时连多个浏览器 / Profile 也认得。
- 它不会擅自碰你标为受保护的页面：清单默认是空的，只有你在扩展弹窗里加了域名，读或操作它之前才会先弹确认小窗（默认拒绝，放行 15 分钟）。
- 它新开的页放进一个单独的窗口，不往你正在用的窗口里塞，也不抢焦点。
- 它不会擅自去动你正在看的那一页。
- 随时能暂停：按 `Alt+Shift+X` 急停，或点 Chrome 工具栏上的 DSH Bridge 图标，关掉「允许 DSH 控制浏览器」。点 Chrome 调试提示条上的「取消」也是暂停 —— 恢复只能回面板手动打开。
- 需要登录、验证码、两步验证、确认支付时，它会把页面交回给你，等你点「我已完成」再继续；你在它操作的页面里动键鼠，它也会自动让路。

## 怎么装

1. 在 DSH「插件」页点「添加插件」，填 `dsh-chrome-bridge`，然后重启 DSH。
2. 从 [Chrome 应用商店](https://chromewebstore.google.com/detail/bippcbbbipppmhjkjomgdnjbooecbimo) 装上 DSH Bridge 扩展。

装好后，插件页上它会显示「已连接」。

想让 DSH 帮你往网页里上传文件：在 Chrome 打开扩展的「详情」，打开「允许访问文件网址」（Chrome 默认关着）。点 DSH Bridge 图标，面板里也有一行「上传文件 · 去打开」。

## 怎么更新

在「插件」页点开它，点「更新到 …」。新版发布后大约一天才装得到。

## 语言

- Chrome 里的扩展面板跟着 Chrome 的语言走：中文、英文、俄文。
- 插件页上的这张设置卡片跟着 DSH 的语言走。
- 想让模型看到的工具说明也换成英文或俄文，看[完整说明](https://github.com/OrderG-X/dsh-chrome-bridge/blob/main/README.zh.md#-工具文案支持英文--俄文)里「工具文案支持英文 / 俄文」那一节。

## 系统要求

**DSH 兼容性：** 适配 0.3.x / 0.4.x 系列（含 alpha、beta、RC 预览更新）。包声明 `<0.5.0-0`，不新增最低版本限制，既有旧版仍可安装。已在 macOS、Windows 实测 0.3.0-rc.4、0.3.0-rc.5 与 0.4.0-alpha.1；其余允许安装的构建不代表已经逐一实测。0.5.x 及以后暂不支持。

macOS、Windows 或 Linux，Chrome 116 或更新。

完整说明：https://github.com/OrderG-X/dsh-chrome-bridge

English: https://github.com/OrderG-X/dsh-chrome-bridge/blob/main/plugin/README.en.md

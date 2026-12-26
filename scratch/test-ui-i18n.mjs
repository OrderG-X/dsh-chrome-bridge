/**
 * 给人看的界面文字（扩展弹窗、DSH 设置卡、扩展的商店摘要）三种语言是否对齐：
 *   ① 弹窗 popup.js 的 I18N：zh / en / ru 键一样（含 tool、op 两张小表），字符串里的 %占位符一样
 *   ② popup.html 里 data-i18n / data-i18n-title 用到的键、popup.js 里 T('…') 用到的键都在字典里
 *   ③ 设置卡 client.js 的 zh / en / ru 键一样、占位符一样
 *   ④ 扩展的 _locales：每种语言都有 extDescription、不超过 132 字；manifest 走 __MSG_extDescription__
 *   ⑤ 标签组：老版本的组名「DSH agent 正在操作」也认得（不然升级后老组拆不掉）
 *   ⑥ 页内光标 v5：插件自带的和扩展包里的两份一字不差、不拼 HTML 字符串（Trusted Types 站点会拒）、v5 的方法都在
 *   ⑦ 弹窗列表：倒计时 / 几秒前只改小节点，不再每秒整块重建（不然按钮在按下和松开之间被换掉，点击丢了）
 *   ⑧ 弹窗：新字段（handoff、pauseReason、disconnectReason、shortcut）和新消息（emergencyStop、handoffDone）都接上了
 *   ⑨ 设置卡：轮询是模块级共享的一份；写操作期间的旧轮询作废；切回前台立刻刷
 *   ⑩ 弹窗：交接按钮绑 id、看后台确认；三个开关失败就退回原样、不报成功
 *   ⑪ 页内光标：名牌按实际宽度翻边 / 收窄，不出视口；浮条完成按钮只认真人点击
 *   ⑫ 确认小窗 confirm.* 和欢迎页 welcome.*：三语对齐、用到的键都在、没人用的键没有、字典外没写死中文
 *   ⑬ 扩展页面（popup / confirm / welcome）和设置卡 client.js 都没有内联脚本（MV3 CSP 不让跑）
 *   ⑭ 弹窗的受保护网站卡片：输入框是固定骨架、清单只在内容变了时重画；名字框打字时不被刷新盖掉
 * 纯读文件，不碰浏览器和宿主。
 *
 *   node scratch/test-ui-i18n.mjs
 */

import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const EXT = path.join(ROOT, 'plugin/vendor/extension')
const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n')

let failed = 0
function check(name, fn) {
  try { fn(); console.log(`✓ ${name}`) } catch (e) { failed++; console.log(`✗ ${name}\n  ${e.message}`) }
}

const holes = (v) => (typeof v === 'string' ? [...v.matchAll(/%([a-z])/g)].map((m) => m[1]).sort().join(',') : null)
function sameShape(dicts, where) {
  const [base, ...rest] = Object.keys(dicts)
  const keys = (o) => Object.keys(o).sort()
  for (const lang of rest) {
    assert.deepStrictEqual(keys(dicts[lang]), keys(dicts[base]), `${where}：${lang} 和 ${base} 的键不一样`)
    for (const k of keys(dicts[base])) {
      const a = dicts[base][k], b = dicts[lang][k]
      if (a && typeof a === 'object') { sameShape({ [base]: a, [lang]: b }, `${where}.${k}`); continue }
      assert.ok(typeof b === 'string' || typeof b === 'function', `${where}：${lang}.${k} 不是文字`)
      // 函数（带单复数的）不比占位符；两边都是字符串时要一样
      if (typeof a === 'string' && typeof b === 'string') {
        assert.strictEqual(holes(b), holes(a), `${where}：${lang}.${k} 的占位符和 ${base} 不一样`)
      }
      assert.ok(typeof b === 'function' || b.trim(), `${where}：${lang}.${k} 是空的`)
    }
  }
}

// ① ② 弹窗
const popupJs = read(path.join(EXT, 'popup.js'))
const dictSrc = popupJs.slice(popupJs.indexOf('const plural = {'), popupJs.indexOf('const LANG = '))
const I18N = new Function(`${dictSrc}; return I18N`)()
check('弹窗：中 / 英 / 俄 三份字典键一样、占位符一样', () => {
  assert.deepStrictEqual(Object.keys(I18N).sort(), ['en', 'ru', 'zh'])
  sameShape(I18N, 'popup')
})
check('弹窗：带单复数的函数都能算出文字', () => {
  for (const lang of Object.keys(I18N)) {
    for (const [k, v] of Object.entries(I18N[lang])) {
      if (typeof v !== 'function') continue
      for (const n of [0, 1, 2, 5, 11, 21, 22]) assert.ok(/\S/.test(v({ n })) && !/undefined/.test(v({ n })), `${lang}.${k}(${n})`)
    }
  }
})
check('弹窗：popup.html 和 popup.js 用到的键都在字典里', () => {
  const html = read(path.join(EXT, 'popup.html'))
  const used = new Set([
    ...[...html.matchAll(/data-i18n(?:-title|-placeholder)?="([^"]+)"/g)].map((m) => m[1]),
    ...[...popupJs.matchAll(/\bT\('([a-zA-Z]+)'/g)].map((m) => m[1]),
  ])
  assert.ok(used.size > 40, `只找到 ${used.size} 个键，正则可能没对上`)
  const missing = [...used].filter((k) => !(k in I18N.zh))
  assert.deepStrictEqual(missing, [], `字典里没有：${missing.join(', ')}`)
})
check('弹窗：tool / op 两张表认得新工具和新动作', () => {
  const need = {
    tool: ['browser_fill', 'browser_handoff', 'browser_record'],
    op: ['clickAndDownload', 'handoff', 'networkIdle', 'waitNewTab', 'diagnostics', 'recordStart', 'recordStop', 'recordClip',
      'shotMarked', 'mockSet', 'mockClear', 'harStart', 'harExport', 'frameSnapshot', 'frameSetField', 'frameSelect'],
  }
  for (const lang of Object.keys(I18N)) {
    for (const [table, keys] of Object.entries(need)) {
      const miss = keys.filter((k) => !(k in I18N[lang][table]))
      assert.deepStrictEqual(miss, [], `${lang}.${table} 缺：${miss.join(', ')}`)
    }
  }
})
check('弹窗：字典里的键都有人用（tool / op 两张表除外）', () => {
  const html = read(path.join(EXT, 'popup.html'))
  const unused = Object.keys(I18N.zh).filter((k) => !['tool', 'op'].includes(k)
    && !html.includes(`"${k}"`) && !popupJs.includes(`T('${k}'`))
  assert.deepStrictEqual(unused, [], `没人用：${unused.join(', ')}`)
})
check('弹窗：popup.js 字典以外不再有写死的中文（注释除外）', () => {
  const rest = popupJs.slice(0, popupJs.indexOf('const plural = {')) + popupJs.slice(popupJs.indexOf('const LANG = '))
  const bad = rest.split('\n').map((l, i) => [l.replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, ''), i])
    .filter(([l]) => !/^\s*\*/.test(l) && /[一-鿿]/.test(l))
  assert.deepStrictEqual(bad.map(([l]) => l.trim()), [])
})

// ③ 设置卡
const clientJs = read(path.join(ROOT, 'plugin/client.js'))
const cardDict = (name) => {
  const m = new RegExp(`const ${name} = (\\{[\\s\\S]*?\\n    \\})`).exec(clientJs)
  assert.ok(m, `client.js 里找不到 ${name}`)
  return new Function(`return ${m[1]}`)()
}
check('设置卡：中 / 英 / 俄 三份字典键一样、占位符一样，都注册了', () => {
  sameShape({ zh: cardDict('zh'), en: cardDict('en'), ru: cardDict('ru') }, 'card')
  assert.match(clientJs, /ctx\.locale\.register\(NS, \{ zh, en, ru \}\)/)
})

// ④ 扩展的 _locales
check('扩展：manifest 走 _locales，每种语言的摘要都在、不超过 132 字', () => {
  const m = JSON.parse(read(path.join(EXT, 'manifest.json')))
  assert.strictEqual(m.description, '__MSG_extDescription__')
  assert.strictEqual(m.default_locale, 'en')
  const locs = fs.readdirSync(path.join(EXT, '_locales'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
  for (const need of ['en', 'ru', 'zh_CN']) assert.ok(locs.includes(need), `缺 _locales/${need}`)
  for (const loc of locs) {
    const msg = JSON.parse(read(path.join(EXT, '_locales', loc, 'messages.json'))).extDescription.message
    assert.ok(msg && [...msg].length <= 132, `_locales/${loc} 摘要为空或超过 132 字`)
  }
})

// ⑤ 标签组
check('标签组：几种语言的组名和老版本的组名都认作「我们的组」', () => {
  const bg = read(path.join(EXT, 'sw/tabui.js'))
  assert.match(bg, /const OUR_GROUP_TITLES = new Set\(\[\.\.\.Object\.values\(GROUP_TITLES\), 'DSH agent 正在操作'\]\)/)
  assert.doesNotMatch(bg, /tabGroups\.query\(\{ title: GROUP_TITLE/, '按单个组名查会漏掉别的语言和老版本的组')
})

// ⑥ 页内光标 v5
const CURSOR_FILES = ['plugin/vendor/in-page-cursor.js', 'plugin/vendor/extension/in-page-cursor.js']
check('页内光标：插件自带的和扩展包里的两份逐字节一致', () => {
  const [a, b] = CURSOR_FILES.map((f) => fs.readFileSync(path.join(ROOT, f)))
  assert.ok(a.length > 1000, 'in-page-cursor.js 太短，可能读错了文件')
  assert.ok(a.equals(b), `${CURSOR_FILES[0]} 和 ${CURSOR_FILES[1]} 不一样：改完一份记得同步另一份`)
})
const cursorJs = read(path.join(ROOT, CURSOR_FILES[0]))
check('页内光标：不拼 HTML 字符串（innerHTML / outerHTML / insertAdjacentHTML / document.write）', () => {
  assert.doesNotMatch(cursorJs, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/)
})
check('页内光标：版本号是 7，老方法和新方法都导出了', () => {
  assert.match(cursorJs, /const VERSION = 7;/)
  const exported = /window\.__dshCursor = \{([\s\S]*?)\};/.exec(cursorJs)
  assert.ok(exported, '找不到 window.__dshCursor = { … }')
  const names = exported[1].split(/[\s,]+/).map((x) => x.replace(/:.*$/, '')).filter(Boolean)
  const need = ['move', 'place', 'click', 'press', 'down', 'up', 'label', 'scroll', 'hide', 'pos', 'veil',
    'beginAgent', 'endAgent', 'takeover', 'clearTakeover', 'showHandoff', 'handoffStatus', 'hideHandoff', 'version']
  const miss = need.filter((k) => !names.includes(k))
  assert.deepStrictEqual(miss, [], `没导出：${miss.join(', ')}`)
  for (const k of need.filter((k) => k !== 'version')) assert.match(cursorJs, new RegExp(`const ${k} = `), `${k} 没定义`)
})
check('页内光标：协作浮条走 popover="manual"、只有浮条本身接收点击、跟着深浅色', () => {
  assert.match(cursorJs, /setAttribute\('popover', 'manual'\)/)
  assert.match(cursorJs, /'pointer-events:none'/)
  assert.match(cursorJs, /\.bar \{ pointer-events: auto;/)
  assert.match(cursorJs, /@media \(prefers-color-scheme: dark\)/)
  assert.match(cursorJs, /e\.isTrusted/)
})
check('页内光标：能被 Runtime.evaluate / executeScript 当表达式跑、返回 ready', () => {
  assert.match(cursorJs.trim(), /^[\s\S]*\(\(\) => \{[\s\S]*return 'ready';\n\}\)\(\);$/)
  new Function(cursorJs)   // 语法过得去
})

// ⑦ 弹窗列表不再每秒整块重建
check('弹窗：倒计时 / 几秒前 / 次数 / 耗时只进 data-tick-* 小节点，结构没变不重建', () => {
  for (const attr of ['data-tick-tab', 'data-tick-sess', 'data-tick-act']) assert.ok(popupJs.includes(attr), `没用上 ${attr}`)
  const from = popupJs.indexOf('// ── 会话 ──')
  const to = popupJs.indexOf('// ── 主循环 ──')
  assert.ok(from > 0 && to > from, '找不到「会话」「主循环」两段的分隔注释')
  const lists = popupJs.slice(from, to)
  // 会跳的东西（ago / span / tabState / 耗时）只能出现在算 ticks 的地方，不能拼进 html
  const bad = lists.split('\n').map((l) => l.replace(/\/\/.*$/, ''))
    .filter((l) => /\bago\(|\bspan\(|\btabState\(|a\.ms\b/.test(l))
    .filter((l) => !/setTick\(|ticks\.set\(|^\s*function tabState\(|^\s*return \{ text:/.test(l))
  assert.deepStrictEqual(bad.map((l) => l.trim()), [])
  // 列表只经 renderList 改 DOM（它比的是去掉跳动小字后的结构）
  assert.doesNotMatch(lists, /setHTML\(\$\('(sessions|activity)'\)/)
  assert.match(lists, /renderList\(\$\('sessions'\)/)
  assert.match(lists, /renderList\(\$\('activity'\)/)
  assert.match(popupJs, /function renderList\(el, html, ticks\) \{\n  if \(el\.__html !== html\)/)
})

// ⑧ 弹窗接上新字段、新消息
check('弹窗：紧急停止、协作交回、断连原因、暂停原因都接上了', () => {
  for (const act of ['emergencyStop', 'handoffDone', 'copyPkg']) assert.ok(popupJs.includes(`data-act="${act}"`), `没有 data-act="${act}"`)
  assert.match(popupJs, /ask\('emergencyStop'\)/)
  assert.match(popupJs, /ask\('handoffDone', \{ id \}\)/)
  for (const r of ['hostExited', 'forbidden']) assert.ok(popupJs.includes(`'${r}'`), `断连原因 ${r} 没处理`)
  assert.ok(popupJs.includes("'canceled_by_user'"), '暂停原因 canceled_by_user 没处理')
  assert.match(popupJs, /st\.shortcut/)
  const html = read(path.join(EXT, 'popup.html'))
  assert.doesNotMatch(html, /id="status"[^>]*aria-live/, '状态卡每秒刷新，不能挂 aria-live')
  assert.match(html, /id="toast"[^>]*role="status"/)
  const css = read(path.join(EXT, 'popup.css'))
  assert.match(css, /\.hero-title small \{[^}]*-webkit-line-clamp: 2/, '副标题要两行截断')
})

// ⑨ 设置卡共享轮询
check('设置卡：轮询是模块级共享的一份（按订阅数开关），透传 handoff / pauseReason', () => {
  assert.equal((clientJs.match(/setInterval\(/g) || []).length, 1, 'client.js 里应该只有一个 setInterval')
  assert.match(clientJs, /function subscribe\(fn\)/)
  assert.match(clientJs, /shared\.subs\.size === 1/)
  assert.match(clientJs, /state\.handoff/)
  assert.match(clientJs, /canceled_by_user/)
  const panelJs = read(path.join(ROOT, 'plugin/panel.js'))
  assert.match(panelJs, /handoff: handoffOf\(st\.handoff\)/)
  assert.match(panelJs, /pauseReason:/)
  // 红线：DSH 这条 HTTP 路由只能暂停，不能解除暂停
  assert.match(panelJs, /call\('panel', \{ action: 'pause', on: true \}/)
  assert.doesNotMatch(panelJs, /action: 'pause', on: (?!true)/)
})
check('设置卡：写操作期间的旧轮询回包作废（gen），切回前台立刻刷、订阅归零就摘掉监听', () => {
  const act = /async function act\(action\) \{([\s\S]*?)\n    \}/.exec(clientJs)
  assert.ok(act, '找不到 act()')
  assert.match(act[1], /shared\.gen\+\+[\s\S]*await fetchState\(action\)/, 'act() 开始时要先把 gen 加一')
  assert.match(act[1], /finally \{[\s\S]*shared\.gen\+\+/, 'act() 结束时也要把 gen 加一（期间发出的读作废）')
  const load = /function load\(\) \{([\s\S]*?)\n    \}/.exec(clientJs)
  assert.ok(load, '找不到 load()')
  assert.match(load[1], /const g = shared\.gen/)
  assert.match(load[1], /g !== shared\.gen/)
  assert.match(clientJs, /document\.addEventListener\('visibilitychange', onVisible\)/)
  assert.match(clientJs, /document\.removeEventListener\('visibilitychange', onVisible\)/)
  assert.match(clientJs, /function onVisible\(\) \{\n\s*if \(document\.visibilityState === 'visible'\) load\(\)/)
})

// ⑩ 弹窗：交接按钮、开关回滚
check('弹窗：交接按钮带 data-handoff-id、点了读按钮自己的 id、后台没确认不报成功', () => {
  assert.match(popupJs, /data-act="handoffDone" data-handoff-id="\$\{hid\}"/)
  assert.match(popupJs, /const id = btn\.dataset\.handoffId/)
  assert.match(popupJs, /handoffConfirmed !== false \? T\('handedBack'\) : T\('handoffExpired'\)/)
  const hc = /case 'handoffDone': \{([\s\S]*?)\n    \}/.exec(popupJs)
  assert.ok(hc, "找不到 case 'handoffDone'")
  assert.doesNotMatch(hc[1], /last\.handoff/, '别从 last 里取交接 id（轮询换了交接会对错）')
})
check('弹窗：pause / cursor / window 开关失败就退回后台确认过的状态、只报错', () => {
  for (const k of ['pause', 'cursor', 'window']) assert.match(popupJs, new RegExp(`\\n  ${k}: \\{ confirmed: `), `开关 ${k} 没登记确认状态`)
  const ch = popupJs.slice(popupJs.indexOf("document.addEventListener('change'"))
  const err = /if \(!res \|\| res\.error\) \{([\s\S]*?)\n  \}/.exec(ch)
  assert.ok(err, '没处理开关失败')
  assert.match(err[1], /input\.checked = last \? sw\.confirmed\(last\) : !on/)
  assert.match(err[1], /T\('settingFailed'/)
  assert.match(err[1], /return/)
  assert.doesNotMatch(err[1], /Toast'\)|cursorO|windowO|render\(/, '失败时不能报成功、也不能拿报错去画「扩展没响应」')
})

// ⑪ 页内光标：名牌不出视口、完成按钮只认真人
check('页内光标：名牌按实际宽度比左右空间，两边都不够就收窄 maxWidth', () => {
  assert.match(cursorJs, /const tagNeed = \(\) =>/)
  const edge = /const edge = \(px, py\) => \{([\s\S]*?)\n  \};/.exec(cursorJs)
  assert.ok(edge, '找不到 edge()')
  assert.match(edge[1], /const need = tagNeed\(\)/)
  assert.match(edge[1], /vw\(\) - px/)
  assert.match(edge[1], /tag\.style\.maxWidth = fit \+ 'px'/)
  assert.doesNotMatch(edge[1], /\? 310 : 240/, '不能再用写死的 310 / 240 判断翻不翻')
})
check('页内光标：浮条「完成」按钮只认 isTrusted 的点击', () => {
  assert.match(cursorJs, /btn\.addEventListener\('click', \(ev\) => \{\n\s*if \(!ev\.isTrusted\) return;/)
})

// ⑫ 确认小窗、欢迎页：各自一份 I18N（const I18N = { … } 到 const LANG = 之间）
for (const page of ['confirm', 'welcome']) {
  const js = read(path.join(EXT, `${page}.js`))
  const html = read(path.join(EXT, `${page}.html`))
  const from = js.indexOf('const I18N = {')
  const to = js.indexOf('const LANG = ')
  const dict = from >= 0 && to > from ? new Function(`${js.slice(from, to)}; return I18N`)() : null
  check(`${page}：中 / 英 / 俄 三份字典键一样、占位符一样`, () => {
    assert.ok(dict, `${page}.js 里找不到 const I18N = { … } const LANG =`)
    assert.deepStrictEqual(Object.keys(dict).sort(), ['en', 'ru', 'zh'])
    sameShape(dict, page)
  })
  check(`${page}：html 和 js 用到的键都在字典里、字典里的键都有人用`, () => {
    const used = new Set([
      ...[...html.matchAll(/data-i18n(?:-title|-placeholder)?="([^"]+)"/g)].map((m) => m[1]),
      ...[...js.matchAll(/\bT\('([a-zA-Z]+)'/g)].map((m) => m[1]),
    ])
    assert.ok(used.size >= 5, `${page} 只找到 ${used.size} 个键，正则可能没对上`)
    const missing = [...used].filter((k) => !(k in dict.zh))
    assert.deepStrictEqual(missing, [], `字典里没有：${missing.join(', ')}`)
    const unused = Object.keys(dict.zh).filter((k) => !['tool', 'op'].includes(k) && !used.has(k))
    assert.deepStrictEqual(unused, [], `没人用：${unused.join(', ')}`)
  })
  check(`${page}：js 字典以外不再有写死的中文（注释除外）`, () => {
    const rest = js.slice(0, from) + js.slice(to)
    const bad = rest.split('\n').map((l) => l.replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, ''))
      .filter((l) => !/^\s*\*/.test(l) && /[一-鿿]/.test(l))
    assert.deepStrictEqual(bad.map((l) => l.trim()), [])
  })
}
check('确认小窗：认 Esc = 拒绝、放行只认真人点击、默认焦点在「拒绝」、放行按钮开窗后稍等才能点', () => {
  const js = read(path.join(EXT, 'confirm.js'))
  const html = read(path.join(EXT, 'confirm.html'))
  assert.match(js, /ev\.key === 'Escape'[\s\S]{0,60}decide\(false\)/)
  assert.match(js, /\$\('allow'\)\.addEventListener\('click', \(ev\) => \{ if \(ev\.isTrusted\) decide\(true\)/)
  assert.match(js, /confirm: 'decide', nonce: info\.nonce/)
  assert.match(html, /<button id="deny"[^>]*autofocus/)
  assert.match(html, /<button id="allow"[^>]*disabled/)
  assert.doesNotMatch(js, /innerHTML/, '网页标题是网页自己写的，只能 textContent')
})
check('欢迎页：轮询 welcome 状态、能复制包名、显示急停快捷键、说明受保护网站', () => {
  const js = read(path.join(EXT, 'welcome.js'))
  const html = read(path.join(EXT, 'welcome.html'))
  assert.match(js, /sendMessage\(\{ welcome: 'state' \}\)/)
  assert.match(js, /setInterval\(poll, \d+\)/)
  assert.match(js, /clipboard\.writeText\(PKG\)/)
  assert.match(js, /const PKG = 'dsh-chrome-bridge'/)
  assert.match(html, /<code>dsh-chrome-bridge<\/code>/)
  assert.match(html, /id="stopKey">Alt\+Shift\+X</)
  assert.match(html, /data-i18n="protectText"/)
})

// ⑬ 没有内联脚本：<script> 只能 src 引外部文件、不能有 on* 事件属性和 javascript: 链接；js 里不拼可执行字符串
check('扩展页面（popup / confirm / welcome）没有内联脚本，引用的脚本和样式文件都在', () => {
  for (const page of ['popup', 'confirm', 'welcome']) {
    const html = read(path.join(EXT, `${page}.html`))
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    assert.ok(scripts.length >= 1, `${page}.html 没有 <script src>`)
    for (const [, attrs, body] of scripts) {
      assert.match(attrs, /\bsrc="[^"]+\.js"/, `${page}.html 有不带 src 的 <script>`)
      assert.strictEqual(body.trim(), '', `${page}.html 的 <script src> 里面还写了代码`)
      const src = /\bsrc="([^"]+)"/.exec(attrs)[1]
      assert.ok(fs.existsSync(path.join(EXT, src)), `${page}.html 引用的 ${src} 不存在`)
    }
    for (const [, href] of html.matchAll(/<link [^>]*href="([^"]+)"/g)) assert.ok(fs.existsSync(path.join(EXT, href)), `${page}.html 引用的 ${href} 不存在`)
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${page}.html 有 on* 内联事件`)
    assert.doesNotMatch(html, /javascript:/i, `${page}.html 有 javascript: 链接`)
    const js = read(path.join(EXT, `${page}.js`))
    assert.doesNotMatch(js, /\beval\(|new Function\(|setTimeout\(\s*['"`]|setInterval\(\s*['"`]/, `${page}.js 里拼了可执行字符串`)
  }
})
check('设置卡 client.js：不往页面里塞脚本（innerHTML / dangerouslySetInnerHTML / eval / new Function）', () => {
  assert.doesNotMatch(clientJs, /innerHTML|dangerouslySetInnerHTML|\beval\(|new Function\(|createElement\('script'\)/)
})

// ⑭ 受保护网站卡片
check('弹窗：受保护网站输入框是固定骨架，清单只经 setHTML 在内容变了时重画；名字框有焦点时不被刷新盖掉', () => {
  const html = read(path.join(EXT, 'popup.html'))
  assert.match(html, /<form class="row protect-add" id="protectForm"[\s\S]*?<input class="field" id="protectInput"/)
  assert.match(html, /<input class="field small" id="profileName"/)
  assert.match(popupJs, /setHTML\(\$\('protectList'\), /)
  assert.doesNotMatch(popupJs, /protectInput[^\n]*innerHTML|protectForm'\)\.innerHTML/)
  assert.match(popupJs, /document\.activeElement !== name && !name\.__saving/)
  for (const act of ['protectCurrent', 'unprotect']) assert.ok(popupJs.includes(`data-act="${act}"`), `没有 data-act="${act}"`)
  assert.match(popupJs, /ask\('addProtectedSite', \{ site \}\)/)
  assert.match(popupJs, /ask\('removeProtectedSite', \{ site \}\)/)
  assert.match(popupJs, /ask\('setProfileLabel', \{ label \}\)/)
})
check('设置卡：受保护网站只报个数、只提示去 Chrome 里改，没有增删按钮', () => {
  assert.match(clientJs, /state\.protectedCount/)
  assert.doesNotMatch(clientJs, /ProtectedSite|action: 'protect|action: 'unprotect/)
})

console.log(failed ? `\n${failed} 项没过` : '\n全部通过')
process.exit(failed ? 1 : 0)

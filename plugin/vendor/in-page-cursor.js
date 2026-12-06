// 页内光标浮层（v6）—— 让用户一眼看出 DSH 在页面里干什么，人一伸手它就让路
//
// 不是系统光标，是注进页面的一层 DOM。扩展用 Runtime.evaluate 或
// chrome.scripting.executeScript({ files: ['in-page-cursor.js'], world: 'MAIN' }) 注入一次，之后调：
//   window.__dshCursor.move(x, y, { duration?, straight? })  沿弧线滑到视口坐标，返回动画时长（ms）
//   window.__dshCursor.place(x, y)        直接摆过去（新页面接着上一页的位置出现）
//   window.__dshCursor.click(x, y, n)     按下 + 涟漪（n=2 双击两圈）
//   window.__dshCursor.press()            只做按下反馈
//   window.__dshCursor.down() / up()      拖拽：按住 / 松开
//   window.__dshCursor.label(text, ms)    名牌从「DSH」展开成「DSH · 点击 登录」，过会儿收回
//   window.__dshCursor.scroll(dy)         滚动提示
//   window.__dshCursor.pos()              当前位置 { x, y }
//   window.__dshCursor.hide()             淡出并移除光标（协作浮条不受影响）
// v5 新增 —— 分清人和 DSH、把页面交给人：
//   beginAgent(ms = 1500)   接下来 ms 毫秒里的输入算 DSH 自己发的（CDP 发的事件也是 isTrusted，只能靠这个窗口分）
//   endAgent(graceMs = 120) 动作做完，窗口收到 graceMs 后结束
//   takeover()              12 秒内人按过鼠标 / 键盘（不在 DSH 的窗口里）→ { at, type }，否则 null
//   clearTakeover()         清掉「人接手了」的记号
//   showHandoff({ id, reason, title, doneLabel })  页面顶部居中弹出协作浮条，人点「完成」就交回
//   handoffStatus(id)       'done'（人点了完成）/ 'waiting'（浮条还在）/ 'gone'（浮条没了，比如页面跳走）
//   hideHandoff()           收掉浮条并清状态
//
// 设计要点：
//   * 外观学多人协作工具（Figma 那种）：箭头 + 跟着走的名牌，谁在动一眼就知道
//   * 跟桌面光标（dsh-mac-computer-use）同一个箭头、同一个蓝、同一套动效；区分靠两样：
//     浏览器这边半透明、淡一些，名牌带地球图标；桌面那边实心，名牌带显示器图标
//   * 动效走克制路线，跟桌面光标同一个弹簧、同一套算法：沿轻微的弧线滑过去，先快后慢，
//     顺着速度方向轻轻拉长、略侧倾，名牌晚半拍跟上，到了冲过头最多 3px 再落回；
//     点击时以尖端为支点缩一下，一圈淡波纹
//   * 距离越远走得越久（上限 0.62 秒），跟扩展里点击前的等待（≤0.7 秒）配套
//   * 动画全用 Web Animations（按时间算，不靠 requestAnimationFrame）：后台标签页 rAF 停了也不会卡在半路，
//     截图拍到的永远是该在的位置
//   * 进浏览器 top layer（popover）：页面开了模态框 / 全屏也盖不住它
//   * 自定义元素 + Shadow DOM + all:initial：页面 CSS 影响不到它；光标 pointer-events:none：绝不挡真实点击
//   * 全用 DOM API 搭（不拼 HTML 字符串）：Gmail 这类开了 Trusted Types 的站点也能注入
//   * 贴边自动翻：名牌靠右 / 靠下放不下就翻到左边 / 上面，不会被视口切掉
//   * 三段淡出：6 秒没动作变淡、15 秒没动作隐身，下一个动作立刻回来；人的鼠标凑到 72px 以内就几乎透明，不挡字
//   * 人一按鼠标 / 键盘就让路（淡出），并记下「人接手了」，扩展据此停手
//   * 协作浮条：只有浮条本身接收点击，页面其余地方照常能点；跟着系统深浅色走
//   * 系统开了「减少动态效果」就不做动画

(() => {
  const VERSION = 6;
  const TAG = 'dsh-cursor';
  const BAR_TAG = 'dsh-handoff';
  const prev = window.__dshCursor;
  const old = document.querySelector(TAG) || document.getElementById('__dsh_cursor__');
  if (old && prev && prev.version === VERSION && old.isConnected) return 'ready';

  // 换代 / 重注：位置、人机窗口、接手记号、没点完的协作浮条都接着用
  let keep = null;
  let carry = null;
  try { keep = old && prev && prev.pos ? prev.pos() : null; } catch {}
  try { carry = prev && typeof prev.__state === 'function' ? prev.__state() : null; } catch {}
  try { if (prev && typeof prev.__teardown === 'function') prev.__teardown(); } catch {}
  if (old) old.remove();
  for (const n of document.querySelectorAll(BAR_TAG)) n.remove();

  const reduce = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };
  const SVG = 'http://www.w3.org/2000/svg';
  const el = (tag, cls) => { const e = document.createElement(tag); if (cls) e.className = cls; return e; };
  const svgEl = (tag, attrs) => {
    const e = document.createElementNS(SVG, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  };
  const hostCss = (extra) => [
    'all:initial', 'display:block', 'position:fixed', 'margin:0', 'padding:0', 'border:0',
    'background:transparent', 'overflow:visible', 'z-index:2147483647', ...extra,
  ].map((s) => s + ' !important').join(';');
  /** 样式优先走 adoptedStyleSheets（页面 CSP 不许内联 <style> 时也生效），不行再退回 <style> */
  const adopt = (root, css) => {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      root.adoptedStyleSheets = [sheet];
      return;
    } catch {}
    const s = document.createElement('style');
    s.textContent = css;
    root.append(s);
  };
  /** top layer：模态框、全屏元素也在 top layer 里，后进的在上面 —— 有它们的时候重新进一次，保证我们在最上面 */
  const raiseHost = (h) => {
    try {
      if (!h.isConnected) return;
      if (!h.hasAttribute('popover')) h.setAttribute('popover', 'manual');
      const covered = document.fullscreenElement || document.querySelector('dialog:modal');
      if (h.matches(':popover-open')) {
        if (!covered) return;
        h.hidePopover();
      }
      h.showPopover();
    } catch {}
  };

  const host = document.createElement(TAG);
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = hostCss(['inset:0 auto auto 0', 'width:0', 'height:0', 'pointer-events:none', 'contain:layout style']);
  const sr = host.attachShadow({ mode: 'open' });

  adopt(sr, `
    :host { all: initial; }
    .cur { position: fixed; left: 0; top: 0; width: 0; height: 0; pointer-events: none; opacity: .9;
           transition: opacity .35s ease; will-change: transform; }
    .cur.idle { opacity: .35; }
    .cur.idle .what, .cur.dormant .what { max-width: 0; opacity: 0; padding-left: 0; }
    .cur.near { opacity: .1; transition-duration: .18s; }
    .cur.dormant { opacity: 0; transition-duration: .6s; }
    .cur.yield { opacity: 0; transition-duration: .22s; }
    .arrow { position: absolute; left: -4px; top: -3px; width: 26px; height: 26px; overflow: visible;
             filter: drop-shadow(0 1.5px 2.5px rgba(16, 24, 64, .3)); transform-origin: 4px 3px; }
    .halo { position: absolute; left: -11px; top: -11px; width: 22px; height: 22px; border-radius: 50%;
            background: rgba(111, 139, 255, .2); border: 1.5px solid rgba(111, 139, 255, .65);
            opacity: 0; transform: scale(.4); transition: opacity .15s ease, transform .18s ease; }
    .cur.down .halo { opacity: 1; transform: scale(1); }
    .tag { position: absolute; left: 17px; top: 21px; display: flex; align-items: center; max-width: 280px;
           height: 22px; overflow: hidden; padding: 0 8px 0 7px; border-radius: 4px 11px 11px 11px; box-sizing: border-box;
           background: linear-gradient(135deg, rgba(111, 139, 255, .92), rgba(77, 107, 254, .9)); color: #fff; white-space: nowrap;
           font: 600 11.5px/22px -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", system-ui, sans-serif;
           letter-spacing: .2px; box-shadow: 0 2px 8px rgba(30, 50, 160, .28), 0 0 0 1px rgba(255, 255, 255, .55);
           transition: opacity .2s ease; }
    /* 贴右边：名牌翻到箭头左边；贴底边：翻到箭头上面。缺角始终朝着箭头尖 */
    .tag.fx { left: auto; right: 7px; border-radius: 11px 4px 11px 11px; }
    .tag.fy { top: auto; bottom: 7px; border-radius: 11px 11px 11px 4px; }
    .tag.fx.fy { border-radius: 11px 11px 4px 11px; }
    .ico { flex: none; width: 12px; height: 12px; margin-right: 5px; }
    .who { flex: none; }
    .what { display: inline-block; max-width: 0; opacity: 0; overflow: hidden; text-overflow: ellipsis;
            font-weight: 500; padding-left: 0;
            transition: max-width .32s cubic-bezier(.2, .8, .2, 1), opacity .2s ease, padding .32s ease; }
    .tag.open .what { max-width: 230px; opacity: 1; padding-left: 6px; }
    .what::before { content: "·"; margin-right: 6px; opacity: .7; }
    .ring { position: fixed; left: 0; top: 0; width: 40px; height: 40px; margin: -20px 0 0 -20px; border-radius: 50%;
            border: 1.5px solid rgba(111, 139, 255, .75); background: rgba(111, 139, 255, .12);
            box-sizing: border-box; pointer-events: none; opacity: 0;
            box-shadow: 0 0 0 1px rgba(255, 255, 255, .55); }
    .dot { position: fixed; left: 0; top: 0; width: 7px; height: 7px; margin: -3.5px 0 0 -3.5px; border-radius: 50%;
           background: rgba(111, 139, 255, .85); box-shadow: 0 0 0 2px rgba(255, 255, 255, .85); pointer-events: none; opacity: 0; }
    .wheel { position: absolute; left: 20px; top: -26px; width: 20px; height: 20px; border-radius: 50%;
             background: rgba(111, 139, 255, .85); color: #fff; display: grid; place-items: center; opacity: 0;
             box-shadow: 0 2px 6px rgba(30, 50, 160, .28); }
    .wheel.low { top: 30px; }
    .wheel svg { width: 12px; height: 12px; }
  `);

  const cur = el('div', 'cur');
  const halo = el('div', 'halo');

  // 箭头：圆角经典指针，淡蓝渐变 + 白描边；尖端在 (4, 3)。形状跟桌面光标一模一样
  const arrow = svgEl('svg', { class: 'arrow', viewBox: '0 0 24 24', width: '26', height: '26' });
  const defs = svgEl('defs', {});
  const grad = svgEl('linearGradient', { id: 'dshg', x1: '0', y1: '0', x2: '1', y2: '1' });
  grad.append(svgEl('stop', { offset: '0', 'stop-color': '#9fb2ff' }), svgEl('stop', { offset: '1', 'stop-color': '#6f8bff' }));
  defs.append(grad);
  arrow.append(defs, svgEl('path', {
    d: 'M4 3.2v16.1c0 .8.95 1.2 1.5.62l3.86-4.02 3.07 6.3c.25.5.86.71 1.36.47l2.04-.98c.5-.24.71-.84.47-1.34l-3.05-6.25 5.5-.2c.82-.03 1.2-1.03.6-1.6L5.65 2.5C5.06 1.95 4 2.37 4 3.2z',
    fill: 'url(#dshg)', stroke: '#fff', 'stroke-width': '1.6', 'stroke-linejoin': 'round', 'paint-order': 'stroke',
  }));

  // 名牌：地球图标 = 浏览器里的 DSH（桌面那边是显示器图标）
  const tag = el('div', 'tag');
  const ico = svgEl('svg', { class: 'ico', viewBox: '0 0 12 12', fill: 'none', stroke: '#fff', 'stroke-width': '1.3' });
  ico.append(
    svgEl('circle', { cx: '6', cy: '6', r: '4.8' }),
    svgEl('path', { d: 'M1.2 6h9.6M6 1.2c1.6 1.4 2.4 3 2.4 4.8S7.6 9.4 6 10.8M6 1.2C4.4 2.6 3.6 4.2 3.6 6S4.4 9.4 6 10.8' }),
  );
  const who = el('span', 'who');
  who.textContent = 'DSH';
  const what = el('span', 'what');
  tag.append(ico, who, what);

  const wheel = el('div', 'wheel');
  const wheelSvg = svgEl('svg', { viewBox: '0 0 12 12', fill: 'none', stroke: '#fff', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
  const wheelPath = svgEl('path', { d: 'M3 4.5 6 7.5 9 4.5' });
  wheelSvg.append(wheelPath);
  wheel.append(wheelSvg);

  cur.append(halo, arrow, tag, wheel);
  sr.append(cur);
  (document.body || document.documentElement).appendChild(host);

  const raise = () => {
    if (!host.isConnected) (document.body || document.documentElement).appendChild(host);
    raiseHost(host);
  };
  raise();

  // ── 状态 ──
  let x = keep ? keep.x : null;
  let y = keep ? keep.y : null;
  let shown = false;
  let hiding = false;
  let idleTimer = 0;
  let dormantTimer = 0;
  let labelTimer = 0;
  let hideTimer = 0;
  let hideAnim = null;
  let nearTimer = 0;
  let glide = null;
  let agentUntil = carry && carry.agentUntil > Date.now() ? carry.agentUntil : 0;
  let taken = carry && carry.taken ? carry.taken : null;           // { at, type }：人最近一次接手
  let handoffResolved = carry && carry.handoffResolved != null ? carry.handoffResolved : null;
  let lastUser = null;                                                // 人的鼠标最后在哪 { x, y, at }

  const at = (px, py) => `translate3d(${px}px, ${py}px, 0)`;
  const vw = () => Math.min(window.innerWidth || 0, document.documentElement.clientWidth || window.innerWidth || 0) || window.innerWidth || 0;
  const vh = () => Math.min(window.innerHeight || 0, document.documentElement.clientHeight || window.innerHeight || 0) || window.innerHeight || 0;

  /** 名牌要占多宽：展开时 .what 还在过渡里、offsetWidth 不准，按全文宽（scrollWidth）和 max-width 封顶来算 */
  const TAG_MAX = 280, WHAT_MAX = 230, WHAT_PAD = 6;
  const tagNeed = () => {
    const base = tag.offsetWidth - what.offsetWidth;   // 图标 + DSH + 内边距
    if (!tag.classList.contains('open')) return Math.min(TAG_MAX, base);
    const text = what.scrollWidth - (parseFloat(getComputedStyle(what).paddingLeft) || 0);
    return Math.min(TAG_MAX, base + Math.min(WHAT_MAX, text) + WHAT_PAD);
  };
  /** 收起时也按展开后的常见宽度预留，标签一展开名牌不至于左右跳 */
  const TAG_RESERVE = 223;
  const EDGE_GAP = 4;
  /** 贴边就翻：按名牌实际宽度比左右剩余空间，放得下的一边优先右边；两边都放不下就去宽的一边、收窄到刚好不出视口。
   *  贴底就翻到上面；滚轮提示顶到上沿就挪到下面 */
  const edge = (px, py) => {
    if (px == null || py == null) return;
    tag.style.maxWidth = '';
    const need = tagNeed();
    const right = vw() - px - 17 - EDGE_GAP;   // 名牌不翻：左缘在箭头尖右边 17px
    const left = px - 7 - EDGE_GAP;            // 翻到左边：右缘在箭头尖左边 7px
    const plan = Math.max(need, TAG_RESERVE);
    let fx;
    let fit = null;
    if (plan <= right) fx = false;
    else if (plan <= left) fx = true;
    else if (need <= right) fx = false;
    else if (need <= left) fx = true;
    else { fx = left > right; fit = Math.max(0, Math.floor(fx ? left : right)); }
    tag.classList.toggle('fx', fx);
    if (fit != null) tag.style.maxWidth = fit + 'px';
    tag.classList.toggle('fy', py > vh() - 56);
    wheel.classList.toggle('low', py < 34);
  };
  /** 人的鼠标凑到 72px 以内：几乎透明，别挡人看字；4 秒过期后自动恢复 */
  const near = () => {
    clearTimeout(nearTimer);
    nearTimer = 0;
    const left = lastUser ? 4000 - (Date.now() - lastUser.at) : 0;
    const on = left > 0 && x !== null && Math.hypot(lastUser.x - x, lastUser.y - y) < 72;
    cur.classList.toggle('near', on);
    if (on) nearTimer = setTimeout(() => { nearTimer = 0; cur.classList.remove('near'); }, left + 20);
  };
  const cancelHide = () => {
    hiding = false;
    clearTimeout(hideTimer);
    hideTimer = 0;
    if (hideAnim) {
      try { hideAnim.cancel(); } catch {}
      hideAnim = null;
    }
  };
  const wake = () => {
    cur.classList.remove('idle', 'dormant', 'yield');
    clearTimeout(idleTimer);
    clearTimeout(dormantTimer);
    idleTimer = setTimeout(() => cur.classList.add('idle'), 6000);
    dormantTimer = setTimeout(() => cur.classList.add('dormant'), 15000);
  };
  const appear = () => {
    if (shown) return;
    shown = true;
    if (!reduce()) {
      arrow.animate([{ transform: 'scale(.6)', opacity: 0 }, { transform: 'scale(1.04)', opacity: 1, offset: .7 }, { transform: 'scale(1)', opacity: 1 }],
        { duration: 280, easing: 'ease-out' });
      tag.animate([{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], { duration: 260, delay: 60, easing: 'ease-out', fill: 'backwards' });
    }
  };
  /** 正在飞的话，取它此刻的位置（动画值），好从半路接着飞 */
  const current = () => {
    if (glide && glide.playState === 'running') {
      try {
        const m = new DOMMatrixReadOnly(getComputedStyle(cur).transform);
        return { x: m.m41, y: m.m42 };
      } catch {}
    }
    return { x, y };
  };

  const place = (px, py) => {
    cancelHide();
    raise();
    if (glide) { glide.cancel(); glide = null; }
    x = Math.round(px); y = Math.round(py);
    cur.style.transform = at(x, y);
    edge(x, y);
    appear();
    wake();
    near();
  };

  // 弹簧：跟桌面光标同一个模型（阻尼比 0.86 上下，几乎不回弹）。这里按时长反推刚度，
  // 保证 duration 时已经落到 0.5px 以内；回弹量按距离把阻尼调一调，最多冲过头 3px。
  const spring = (dist, T) => {
    const f = Math.min(0.005, 3 / dist);                       // 允许冲过头的比例
    const lf = Math.log(f);
    const zeta = Math.min(0.95, -lf / Math.sqrt(Math.PI * Math.PI + lf * lf));
    const zw = Math.log(Math.max(8, 4 * dist)) / T;            // 到 T 时离终点不到 0.5px
    const wd = (zw / zeta) * Math.sqrt(1 - zeta * zeta);
    const r = zeta / Math.sqrt(1 - zeta * zeta);
    return (t) => 1 - Math.exp(-zw * t) * (Math.cos(wd * t) + r * Math.sin(wd * t));
  };

  const move = (px, py, opts = {}) => {
    px = Math.round(px); py = Math.round(py);
    cancelHide();
    raise();
    wake();
    if (x === null) { place(px, py); return 0; }
    const from = current();
    if (glide) { glide.cancel(); glide = null; }
    x = px; y = py;
    cur.style.transform = at(px, py);   // 先把终点写死：动画结束（哪怕没帧可画）就停在这
    edge(px, py);
    near();
    appear();
    const dx = px - from.x, dy = py - from.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 2 || opts.duration === 0 || reduce()) return 0;
    const duration = Math.round(opts.duration != null ? opts.duration : Math.min(260, 110 + dist * 0.18));
    if (opts.straight) {                // 拖拽：匀速直线，跟真实的拖动步子对齐
      glide = cur.animate([{ transform: at(from.x, from.y) }, { transform: at(px, py) }], { duration, easing: 'linear' });
      return duration;
    }
    // 二次贝塞尔弧线：控制点在中点往一侧偏，偏移量随距离走、有上限（桌面光标同一个弯法）
    const ux = dx / dist, uy = dy / dist;
    const bend = Math.min(44, dist * 0.12) * (dx >= 0 ? -1 : 1);
    const cx = (from.x + px) / 2 - uy * bend;
    const cy = (from.y + py) / 2 + ux * bend;
    const curve = (p) => {             // p 略大于 1 时沿着到达方向冲出去一点 —— 回弹就是这么来的
      const q = 1 - p;
      return [q * q * from.x + 2 * q * p * cx + p * p * px, q * q * from.y + 2 * q * p * cy + p * p * py];
    };
    const P = spring(dist, duration / 1000);
    // 按帧采样：位置、速度 → 拉伸 / 侧倾 / 名牌落后，全跟桌面光标一个算法
    const N = 30;
    const pts = [];
    for (let i = 0; i <= N; i++) pts.push(i === N ? [px, py] : curve(P((i / N) * duration / 1000)));
    const dt = duration / 1000 / N;
    const posF = [], armF = [], tagF = [];
    for (let i = 0; i <= N; i++) {
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(N, i + 1)];
      const span = (Math.min(N, i + 1) - Math.max(0, i - 1)) * dt;
      const vx = i === 0 || i === N ? 0 : (b[0] - a[0]) / span;
      const vy = i === 0 || i === N ? 0 : (b[1] - a[1]) / span;
      const v = Math.hypot(vx, vy);
      const amt = Math.min(1, v / 2600);
      const k = 1 + 0.07 * amt;                                // 顺着方向最多拉长 7%
      const th = v > 1 ? Math.atan2(vy, vx) * 180 / Math.PI : 0;
      const tilt = v > 1 ? (vx / v) * 5.7 * amt : 0;           // 侧倾最多 5.7°（0.1 弧度）
      const lx = Math.max(-5, Math.min(5, -vx * 0.004));       // 名牌晚半拍，最多落后 5px
      const ly = Math.max(-5, Math.min(5, -vy * 0.004));
      const offset = i / N;
      posF.push({ offset, transform: at(pts[i][0], pts[i][1]) });
      armF.push({ offset, transform: `rotate(${th.toFixed(2)}deg) scale(${k.toFixed(4)}, ${(1 / Math.sqrt(k)).toFixed(4)}) rotate(${(-th + tilt).toFixed(2)}deg)` });
      tagF.push({ offset, translate: `${lx.toFixed(1)}px ${ly.toFixed(1)}px` });
    }
    glide = cur.animate(posF, { duration, easing: 'linear' });
    arrow.animate(armF, { duration, easing: 'linear' });
    tag.animate(tagF, { duration, easing: 'linear' });
    return duration;
  };

  const press = () => {
    if (hiding || !shown) return;
    wake();
    if (reduce()) return;
    arrow.animate([
      { transform: 'scale(1)' },
      { transform: 'scale(.86)', offset: .35 },
      { transform: 'scale(1.03)', offset: .75 },
      { transform: 'scale(1)' },
    ], { duration: 260, easing: 'ease-out' });
  };

  const ripple = (px, py, delay) => {
    const ring = el('div', 'ring');
    const dot = el('div', 'dot');
    for (const n of [ring, dot]) { n.style.left = px + 'px'; n.style.top = py + 'px'; }
    sr.append(ring, dot);
    if (!reduce()) {
      ring.animate([{ transform: 'scale(.3)', opacity: .9 }, { transform: 'scale(1)', opacity: 0 }],
        { duration: 560, delay, easing: 'cubic-bezier(.2, .7, .3, 1)', fill: 'both' });
      dot.animate([{ transform: 'scale(.5)', opacity: 1 }, { transform: 'scale(1)', opacity: 1, offset: .3 }, { transform: 'scale(1)', opacity: 0 }],
        { duration: 600, delay, easing: 'ease-out', fill: 'both' });
    }
    setTimeout(() => { ring.remove(); dot.remove(); }, 800 + delay);
  };

  const click = (px, py, count = 1) => {
    if (hiding || !shown) return;
    if (px == null) { px = x; py = y; }
    press();
    const n = Math.max(1, Math.min(3, Number(count) || 1));
    for (let i = 0; i < n; i++) ripple(Math.round(px), Math.round(py), i * 130);
  };

  const down = () => { if (hiding || !shown) return; wake(); cur.classList.add('down'); if (!reduce()) arrow.animate([{ transform: 'scale(1)' }, { transform: 'scale(.88)' }], { duration: 120, fill: 'forwards' }); };
  const up = () => { if (hiding || !shown) return; wake(); cur.classList.remove('down'); arrow.getAnimations().forEach((a) => a.cancel()); };

  const label = (text, ms = 2600) => {
    if (hiding) return;
    wake();
    what.textContent = text == null ? '' : String(text);
    tag.classList.toggle('open', !!what.textContent);
    edge(x, y);
    clearTimeout(labelTimer);
    if (what.textContent) labelTimer = setTimeout(() => tag.classList.remove('open'), ms);
  };

  const scroll = (dy = 1) => {
    if (hiding || !shown) return;
    wake();
    wheelPath.setAttribute('d', dy < 0 ? 'M3 7.5 6 4.5 9 7.5' : 'M3 4.5 6 7.5 9 4.5');
    if (reduce()) return;
    const s = dy < 0 ? -1 : 1;
    wheel.animate([
      { opacity: 0, transform: `translateY(${-4 * s}px)` },
      { opacity: 1, transform: 'translateY(0)', offset: .25 },
      { opacity: 1, transform: `translateY(${3 * s}px)`, offset: .75 },
      { opacity: 0, transform: `translateY(${5 * s}px)` },
    ], { duration: 900, easing: 'ease-in-out' });
  };

  const hide = () => {
    clearTimeout(idleTimer);
    clearTimeout(dormantTimer);
    clearTimeout(labelTimer);
    clearTimeout(nearTimer);
    nearTimer = 0;
    cancelHide();
    hiding = true;
    const wasShown = shown;
    shown = false;
    if (reduce() || !wasShown || !host.isConnected) { host.remove(); return; }
    hideAnim = cur.animate([{ opacity: getComputedStyle(cur).opacity }, { opacity: 0 }], { duration: 180, fill: 'forwards' });
    hideTimer = setTimeout(() => {
      hideTimer = 0;
      if (hideAnim) {
        try { hideAnim.cancel(); } catch {}
        hideAnim = null;
      }
      host.remove();
    }, 200);
  };

  const pos = () => (x === null ? null : { x, y });

  // ── 人和 DSH 分开：CDP 发的输入也是 isTrusted，只能靠 DSH 自己报的时间窗 ──
  const TAKEOVER_MS = 12000;
  const beginAgent = (ms = 1500) => {
    const n = Math.max(0, Math.min(60000, Number(ms) || 0));
    agentUntil = Math.max(agentUntil, Date.now() + n);
    return true;
  };
  const endAgent = (graceMs = 120) => {
    agentUntil = Date.now() + Math.max(0, Math.min(5000, Number(graceMs) || 0));
    return true;
  };
  const takeover = () => (taken && Date.now() - taken.at < TAKEOVER_MS ? { at: taken.at, type: taken.type } : null);
  const clearTakeover = () => { taken = null; return true; };

  // ── 协作浮条：页面顶部居中，只有它自己接收点击 ──
  let bar = null;   // { id, host }
  const barCss = `
    :host { all: initial; }
    .bar { pointer-events: auto; box-sizing: border-box; display: flex; align-items: center; gap: 12px;
           width: max-content; max-width: min(560px, calc(100vw - 24px)); padding: 10px 10px 10px 12px; border-radius: 18px;
           font: 13px/1.4 -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", system-ui, sans-serif;
           color: #0b0b0f; background: linear-gradient(180deg, rgba(255, 255, 255, .55), rgba(255, 255, 255, 0) 60%), rgba(246, 247, 252, .86);
           -webkit-backdrop-filter: blur(24px) saturate(1.8); backdrop-filter: blur(24px) saturate(1.8);
           box-shadow: 0 14px 38px rgba(30, 42, 110, .22), 0 2px 6px rgba(30, 42, 110, .12),
                       inset 0 0 0 .5px rgba(60, 60, 67, .18), inset 0 1px 0 rgba(255, 255, 255, .9); }
    .badge { flex: none; width: 34px; height: 34px; border-radius: 11px; display: grid; place-items: center; color: #fff;
             background: linear-gradient(180deg, #8fa3ff, #4d6bfe);
             box-shadow: inset 0 .5px 0 rgba(255, 255, 255, .5), 0 3px 10px rgba(77, 107, 254, .38); }
    .badge svg { width: 18px; height: 18px; }
    .txt { flex: 1; min-width: 0; display: grid; gap: 1px; }
    .t { font-weight: 650; font-size: 13.5px; letter-spacing: -.1px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .r { color: rgba(60, 60, 67, .78); font-size: 12.5px; overflow: hidden; display: -webkit-box;
         -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow-wrap: anywhere; }
    .r:empty { display: none; }
    .done { flex: none; appearance: none; border: 0; margin: 0; cursor: pointer; height: 34px; padding: 0 16px; border-radius: 17px;
            font-family: inherit; font-size: 13px; font-weight: 600; line-height: 34px; color: #fff; white-space: nowrap;
            background: linear-gradient(180deg, #34c759, #28a745);
            box-shadow: 0 4px 12px rgba(52, 199, 89, .35), inset 0 1px 0 rgba(255, 255, 255, .35);
            transition: transform .2s cubic-bezier(.3, 1.35, .5, 1), filter .15s; }
    .done:hover { filter: brightness(1.06); }
    .done:active { transform: scale(.95); }
    .done:focus-visible { outline: 2px solid #0a84ff; outline-offset: 2px; }
    @media (prefers-color-scheme: dark) {
      .bar { color: #fff; background: linear-gradient(180deg, rgba(255, 255, 255, .08), rgba(255, 255, 255, 0) 60%), rgba(36, 38, 48, .86);
             box-shadow: 0 16px 40px rgba(0, 0, 0, .5), 0 2px 6px rgba(0, 0, 0, .3),
                         inset 0 0 0 .5px rgba(255, 255, 255, .14), inset 0 1px 0 rgba(255, 255, 255, .12); }
      .r { color: rgba(235, 235, 245, .7); }
      .done { background: linear-gradient(180deg, #30d158, #24a148); }
    }
    @media (max-width: 420px) { .bar { flex-wrap: wrap; } .done { flex: 1 1 100%; } }
  `;

  const removeBar = (animate) => {
    const b = bar;
    bar = null;
    if (!b) return;
    if (!animate || reduce()) { b.host.remove(); return; }
    try {
      const box = b.host.shadowRoot && b.host.shadowRoot.querySelector('.bar');
      if (box) box.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-8px) scale(.98)' }], { duration: 160, easing: 'ease-in', fill: 'forwards' });
    } catch {}
    setTimeout(() => b.host.remove(), 170);
  };

  const showHandoff = ({ id, reason, title, doneLabel } = {}) => {
    removeBar(false);
    handoffResolved = null;
    const h = document.createElement(BAR_TAG);
    h.style.cssText = hostCss(['inset:12px 0 auto 0', 'width:fit-content', 'height:auto', 'margin:0 auto', 'pointer-events:none']);
    const root = h.attachShadow({ mode: 'open' });
    adopt(root, barCss);
    const box = el('div', 'bar');
    box.setAttribute('role', 'region');
    const badge = el('span', 'badge');
    const hand = svgEl('svg', { viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
    hand.append(
      svgEl('circle', { cx: '8', cy: '5.2', r: '2.4' }),
      svgEl('path', { d: 'M3.4 13.4c.6-2.5 2.4-3.9 4.6-3.9s4 1.4 4.6 3.9' }),
    );
    badge.append(hand);
    const txt = el('div', 'txt');
    const t = el('div', 't');
    t.textContent = title == null || title === '' ? 'DSH' : String(title);
    const r = el('div', 'r');
    r.textContent = reason == null ? '' : String(reason);
    txt.append(t, r);
    const btn = el('button', 'done');
    btn.type = 'button';
    btn.textContent = doneLabel == null || doneLabel === '' ? 'OK' : String(doneLabel);
    box.setAttribute('aria-label', t.textContent);
    box.append(badge, txt, btn);
    // 浮条上的按键、点击别漏给页面（页面上的「点外面就关菜单」之类不该被我们触发）
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'keydown', 'keyup']) {
      box.addEventListener(type, (e) => e.stopPropagation());
    }
    const entry = { id, host: h, args: { id, reason, title, doneLabel } };
    btn.addEventListener('click', (ev) => {
      if (!ev.isTrusted) return;   // 页面脚本 btn.click() / dispatchEvent 造的点击不算人点的
      if (bar !== entry) return;
      handoffResolved = id;
      taken = null;
      removeBar(true);
    });
    root.append(box);
    (document.body || document.documentElement).appendChild(h);
    bar = entry;
    raiseHost(h);
    if (!reduce()) {
      box.animate([{ opacity: 0, transform: 'translateY(-12px) scale(.97)' }, { opacity: 1, transform: 'none' }],
        { duration: 340, easing: 'cubic-bezier(.3, 1.35, .5, 1)' });
    }
    cur.classList.add('yield');   // 轮到人了：光标先让开
    return true;
  };

  const handoffStatus = (id) => {
    if (handoffResolved != null && handoffResolved === id) return 'done';
    if (bar && bar.id === id && bar.host.isConnected) return 'waiting';
    return 'gone';
  };

  const hideHandoff = () => {
    removeBar(true);
    handoffResolved = null;
    return true;
  };

  // ── 监听人：按下 / 按键算接手，鼠标挪近了让路 ──
  const ours = (e) => {
    try {
      const path = e.composedPath ? e.composedPath() : [];
      return path.includes(host) || (bar && path.includes(bar.host));
    } catch { return false; }
  };
  const onInput = (e) => {
    if (!e.isTrusted || Date.now() < agentUntil || ours(e)) return;
    taken = { at: Date.now(), type: e.type };
    clearTimeout(labelTimer);
    tag.classList.remove('open');
    cur.classList.add('yield');
  };
  const onPointerMove = (e) => {
    if (!e.isTrusted || Date.now() < agentUntil) return;
    lastUser = { x: e.clientX, y: e.clientY, at: Date.now() };
    if (shown) near();
  };
  const LISTEN = { capture: true, passive: true };
  window.addEventListener('pointerdown', onInput, LISTEN);
  window.addEventListener('keydown', onInput, LISTEN);
  window.addEventListener('pointermove', onPointerMove, LISTEN);
  // 模态框 / 全屏出来后，浮条要回到最上面
  const onFullscreen = () => { if (bar) raiseHost(bar.host); if (shown && host.isConnected) raiseHost(host); };
  document.addEventListener('fullscreenchange', onFullscreen, true);

  const __state = () => ({
    agentUntil, taken, handoffResolved,
    handoff: bar && bar.host.isConnected ? bar.args : null,
  });
  const __teardown = () => {
    window.removeEventListener('pointerdown', onInput, LISTEN);
    window.removeEventListener('keydown', onInput, LISTEN);
    window.removeEventListener('pointermove', onPointerMove, LISTEN);
    document.removeEventListener('fullscreenchange', onFullscreen, true);
    clearTimeout(idleTimer);
    clearTimeout(dormantTimer);
    clearTimeout(labelTimer);
    clearTimeout(nearTimer);
    cancelHide();
    removeBar(false);
    host.remove();
  };

  window.__dshCursor = {
    move, place, click, press, down, up, label, scroll, hide, pos,
    beginAgent, endAgent, takeover, clearTakeover, showHandoff, handoffStatus, hideHandoff,
    __state, __teardown, version: VERSION,
  };
  if (keep) place(keep.x, keep.y);
  // 重注前浮条还挂着、人还没点完成：接着挂出来
  if (carry && carry.handoff && carry.handoffResolved == null) showHandoff(carry.handoff);
  return 'ready';
})();

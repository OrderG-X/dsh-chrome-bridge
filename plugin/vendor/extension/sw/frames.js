import { onTabDetached } from './cdp.js'
import { ensureUrlAllowed, isUrlAllowed } from './confirm.js'
import { registerOps } from './ops.js'
import { HANDOFF_LOCKED, PAUSED_MSG, QUEUED, S, TAKEOVER_OPS } from './state.js'
import { timeLeft } from './util.js'

// Standalone helper serialized by refs.js locate() and ops.js type().
export function isSensitiveField(el, style, frame) {
  if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !el.isContentEditable) return false;
  const value = String(el.isContentEditable ? el.innerText || '' : el.value || '');
  const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
  const getById = (id) => (root && typeof root.getElementById === 'function' && root.getElementById(id)) ||
    (doc && typeof doc.getElementById === 'function' && doc.getElementById(id)) || null;
  const labelParts = [];
  if (el.labels && el.labels.length) {
    for (const l of el.labels) labelParts.push((l && (l.innerText || l.textContent)) || '');
  } else {
    const id = el.id || (typeof el.getAttribute === 'function' ? el.getAttribute('id') || '' : '');
    const qRoot = (root && typeof root.querySelectorAll === 'function' ? root : null) ||
      (doc && typeof doc.querySelectorAll === 'function' ? doc : null);
    if (id && qRoot) {
      try {
        const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : String(id).replace(/["\\]/g, '\\$&');
        for (const l of qRoot.querySelectorAll(`label[for="${esc}"]`)) labelParts.push(l.innerText || l.textContent || '');
      } catch {}
    }
    const wrap = typeof el.closest === 'function' ? el.closest('label') : null;
    if (wrap) labelParts.push(wrap.innerText || wrap.textContent || '');
  }
  const by = typeof el.getAttribute === 'function' ? el.getAttribute('aria-labelledby') || '' : '';
  if (by) {
    for (const refId of by.trim().split(/\s+/)) {
      const n = refId && getById(refId);
      if (n) labelParts.push(n.innerText || n.textContent || '');
    }
  }
  const fields = [
    ...['name', 'id', 'autocomplete', 'aria-label', 'placeholder', 'title'].map(attr => el.getAttribute(attr) || ''),
    ...labelParts,
  ].join(' ');
  return ['password', 'tel'].includes(el.type) ||
    (style.webkitTextSecurity && style.webkitTextSecurity !== 'none') ||
    (/^numeric$/i.test(el.getAttribute('inputmode') || '') && !!value) ||
    /(?:^|[\s_-])pin(?:$|[\s_-])|otp|passcode|verif|2fa|mfa|sms[_-]?code|auth[_-]?code|cvv|cvc|card|secret|token|api[_-]?key|pwd|pass(?:word|wd)?|验证码|校验码|动态码|安全码|口令|密码|密钥|银行卡|卡号|令牌|парол|код\s*(?:подтвержд|доступа|безопасн|проверк)|смс[- ]?код|пин[- ]?код|секрет|токен|номер\s*карт/i.test(fields) ||
    /(?:^|\s)(?:one-time-code|cc-number|cc-csc)(?:\s|$)/i.test(fields) ||
    (/(?:^|[\s_-])code(?:$|[\s_-])/i.test(fields) && (Boolean(frame) || /^[a-z0-9]{4,10}$/i.test(value.trim()))) ||
    /(?:\d[\s-]?){11}\d/.test(value);
}

// Serialized by Chrome for isolated frames and by refs.js for the main snapshot.
export function scanPage(selector, scope, query, frame) {
  const sensitive = (el, style) => {
    if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !el.isContentEditable) return false;
    const value = String(el.isContentEditable ? el.innerText || '' : el.value || '');
    const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
    const getById = (id) => (root && typeof root.getElementById === 'function' && root.getElementById(id)) ||
      (doc && typeof doc.getElementById === 'function' && doc.getElementById(id)) || null;
    const labelParts = [];
    if (el.labels && el.labels.length) {
      for (const l of el.labels) labelParts.push((l && (l.innerText || l.textContent)) || '');
    } else {
      const id = el.id || (typeof el.getAttribute === 'function' ? el.getAttribute('id') || '' : '');
      const qRoot = (root && typeof root.querySelectorAll === 'function' ? root : null) ||
        (doc && typeof doc.querySelectorAll === 'function' ? doc : null);
      if (id && qRoot) {
        try {
          const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : String(id).replace(/["\\]/g, '\\$&');
          for (const l of qRoot.querySelectorAll(`label[for="${esc}"]`)) labelParts.push(l.innerText || l.textContent || '');
        } catch {}
      }
      const wrap = typeof el.closest === 'function' ? el.closest('label') : null;
      if (wrap) labelParts.push(wrap.innerText || wrap.textContent || '');
    }
    const by = typeof el.getAttribute === 'function' ? el.getAttribute('aria-labelledby') || '' : '';
    if (by) {
      for (const refId of by.trim().split(/\s+/)) {
        const n = refId && getById(refId);
        if (n) labelParts.push(n.innerText || n.textContent || '');
      }
    }
    const fields = [
      ...['name', 'id', 'autocomplete', 'aria-label', 'placeholder', 'title'].map(attr => el.getAttribute(attr) || ''),
      ...labelParts,
    ].join(' ');
    return ['password', 'tel'].includes(el.type) ||
      (style.webkitTextSecurity && style.webkitTextSecurity !== 'none') ||
      (/^numeric$/i.test(el.getAttribute('inputmode') || '') && !!value) ||
      /(?:^|[\s_-])pin(?:$|[\s_-])|otp|passcode|verif|2fa|mfa|sms[_-]?code|auth[_-]?code|cvv|cvc|card|secret|token|api[_-]?key|pwd|pass(?:word|wd)?|验证码|校验码|动态码|安全码|口令|密码|密钥|银行卡|卡号|令牌|парол|код\s*(?:подтвержд|доступа|безопасн|проверк)|смс[- ]?код|пин[- ]?код|секрет|токен|номер\s*карт/i.test(fields) ||
      /(?:^|\s)(?:one-time-code|cc-number|cc-csc)(?:\s|$)/i.test(fields) ||
      (/(?:^|[\s_-])code(?:$|[\s_-])/i.test(fields) && (Boolean(frame) || /^[a-z0-9]{4,10}$/i.test(value.trim()))) ||
      /(?:\d[\s-]?){11}\d/.test(value);
  };
  if (scope === 'mask') return sensitive(selector, query);
  // innerText on an ancestor can include a masked editable child's contents.
  // Redact before query matching or truncation as well as before returning text.
  function redactWithin(root) {
    const hiddenValues = new Set();
    function collectSecrets(root) {
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) collectSecrets(el.shadowRoot);
        if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !el.isContentEditable) continue;
        if (!sensitive(el, getComputedStyle(el))) continue;
        const values = [el.value, el.innerText, el.tagName === 'TEXTAREA' && el.defaultValue];
        for (const value of values) if (value) hiddenValues.add(String(value));
      }
    }
    collectSecrets(root);
    if (root.shadowRoot) collectSecrets(root.shadowRoot);
    const secrets = [...hiddenValues].sort((a, b) => b.length - a.length);
    return text => {
      for (const secret of secrets) text = text.replaceAll(secret, '••••');
      return text;
    };
  }
  const redact = frame ? redactWithin(document) : text => text;
  if (scope === 'frameText') return redact(document.body?.innerText || '').trim().slice(0, 16000);
  const key = frame ? '__dshFrameSnap' : '__dshSnap';
  const S = window[key] ||= { next: 1, shadow: new Map(), ids: new WeakMap() };
  if (frame) S.label = el => {
    if (sensitive(el, getComputedStyle(el))) return '••••';
    const text = el.innerText || el.value || el.getAttribute('aria-label') || '';
    return redactWithin(el)(text).replace(/\s+/g, ' ').trim().slice(0, 60);
  };
  const ATTR = 'data-dsh-ref';
  const norm = (s) => redact(s || '').replace(/\s+/g, ' ').trim();
  const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  const q = (s) => JSON.stringify(s);

  const root = selector ? document.querySelector(selector) : document.body;
  const viewport = scope === 'viewport';
  if (!root) return { error: 'scope' };

  const TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY']);
  const ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'option', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'treeitem', 'listbox']);
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK']);
  const FORM = new Set(['INPUT', 'SELECT', 'TEXTAREA']);

  // 框架里的元素按它自己那一页算样式
  const css = (el) => (el.ownerDocument.defaultView || window).getComputedStyle(el);
  const cursorOf = (el) => { try { return css(el).cursor } catch { return '' } };
  const shown = (el, st) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    if (st.visibility === 'hidden') return false;
    // 自定义样式的复选框常常把 <input> 设成透明叠在上面 —— 它照样接得住点击
    if (!FORM.has(el.tagName) && Number(st.opacity) === 0) return false;
    return true;
  };
  const interactive = (el, st) => {
    const tag = el.tagName;
    if (TAGS.has(tag)) {
      if (tag === 'A') return el.hasAttribute('href') || el.hasAttribute('onclick');
      if (tag === 'INPUT') return el.type !== 'hidden';
      return true;
    }
    const role = (el.getAttribute('role') || '').split(' ')[0];
    if (ROLES.has(role)) return true;
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return true;
    if (el.hasAttribute('onclick')) return true;
    if (el.getAttribute('tabindex') !== null && el.tabIndex >= 0 && role !== 'dialog') return true;
    // 手搓的 <div> 按钮：认 cursor:pointer，但只认「从这里开始变成手型」的那一层，子元素继承的不算
    if (st.cursor === 'pointer') {
      const p = el.parentElement;
      return !p || cursorOf(p) !== 'pointer';
    }
    return false;
  };
  const roleOf = (el) => {
    const r = (el.getAttribute('role') || '').split(' ')[0];
    if (r) return r;
    const tag = el.tagName;
    if (tag === 'A') return 'link';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'SELECT') return el.multiple ? 'listbox' : 'combobox';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      return ({ checkbox: 'checkbox', radio: 'radio', range: 'slider', file: 'file', button: 'button',
        submit: 'button', reset: 'button', image: 'button', search: 'searchbox', number: 'spinbutton',
        color: 'color', date: 'date', 'datetime-local': 'date', month: 'date', week: 'date', time: 'time' })[t] || 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return 'clickable';
  };
  const byId = (el, id) => {
    const r = el.getRootNode();
    return (r.getElementById && r.getElementById(id)) || document.getElementById(id);
  };
  const nameOf = (el, masked) => {
    const aria = norm(el.getAttribute('aria-label'));
    if (aria) return aria;
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = norm(lb.split(/\s+/).map((id) => { const n = byId(el, id); return n ? n.innerText || n.textContent : ''; }).join(' '));
      if (t) return t;
    }
    if (el.labels && el.labels.length) {
      const t = norm([...el.labels].map((l) => l.innerText).join(' '));
      if (t) return t;
    }
    if (el.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes(el.type)) return masked ? '••••' : norm(el.value || el.type);
    if (el.tagName === 'INPUT' && el.type === 'image') return norm(el.alt || el.title || 'image');
    if (!FORM.has(el.tagName) && !masked) {
      const t = norm(el.innerText);
      if (t) return t;
      const img = el.querySelector('img[alt]');
      if (img && norm(img.alt)) return norm(img.alt);
      const svgTitle = el.querySelector('svg title');
      if (svgTitle && norm(svgTitle.textContent)) return norm(svgTitle.textContent);
    }
    return norm(el.getAttribute('title'));
  };
  const hrefOf = (el) => {
    const h = el.getAttribute('href');
    if (!h || h.startsWith('javascript:')) return '';
    try {
      const u = new URL(h, el.baseURI);
      return u.origin === location.origin ? (u.pathname + u.search + u.hash) : (u.host + u.pathname);
    } catch { return h; }
  };
  const stateOf = (el, role, masked) => {
    const out = [];
    const tag = el.tagName;
    if (tag === 'INPUT' && ['checkbox', 'radio'].includes(el.type)) { if (el.checked) out.push('已勾选'); }
    else if (el.getAttribute('aria-checked') === 'true') out.push('已勾选');
    if (el.getAttribute('aria-selected') === 'true') out.push('已选中');
    const ex = el.getAttribute('aria-expanded');
    if (ex === 'true') out.push('已展开'); else if (ex === 'false') out.push('已收起');
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') out.push('不可用');
    if (el.readOnly) out.push('只读');
    let extra = '';
    if (tag === 'SELECT') {
      const o = el.selectedOptions && el.selectedOptions[0];
      extra = ' = ' + q(cut(norm(o ? o.textContent : ''), 40)) + '（' + el.options.length + ' 个选项）';
    } else if (masked) {
      if (el.isContentEditable ? norm(el.innerText) : el.value) extra = ' = ••••';
    } else if ((tag === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file'].includes(el.type)) || tag === 'TEXTAREA') {
      if (el.value) extra = ' = ' + q(cut(norm(el.value), 60));
    } else if (role === 'textbox' && el.isContentEditable) {
      const t = norm(el.innerText);
      if (t) extra = ' = ' + q(cut(t, 60));
    }
    const ph = el.getAttribute('placeholder');
    if (ph && !el.value) extra += ' 提示' + q(cut(norm(ph), 40));
    if (tag === 'A') { const h = hrefOf(el); if (h) extra += ' → ' + cut(h, 70); }
    return extra + (out.length ? ' (' + out.join('，') + ')' : '');
  };

  S.ids ||= new WeakMap();
  S.refs ||= new Map();
  for (const [ref, weak] of S.refs) {
    if (!weak.deref()?.isConnected) { S.refs.delete(ref); S.shadow.delete(ref); }
  }
  const assign = (el) => {
    let n = S.ids.get(el);
    if (!frame && n >= 10000 && n % 10000) {
      S.refs.delete(n);
      S.shadow.delete(n);
      n = null;
    }
    if (frame && !n && S.next >= 10000) return null;
    if (!n) {
      n = S.next++;
      if (!frame && n >= 10000) n = (n - 9999) * 10000;
      S.ids.set(el, n);
    }
    if (!frame && el.getAttribute(ATTR) !== String(n)) el.setAttribute(ATTR, String(n));
    if (!S.refs.has(n)) S.refs.set(n, new WeakRef(el));
    if (el.getRootNode() !== document) S.shadow.set(n, S.refs.get(n));
    return n;
  };
  const inViewport = (el) => {
    const rect = el.getBoundingClientRect();
    let left = rect.left, top = rect.top, right = rect.right, bottom = rect.bottom;
    if (frame?.clip) {
      left = Math.max(left, frame.clip.left); top = Math.max(top, frame.clip.top);
      right = Math.min(right, frame.clip.right); bottom = Math.min(bottom, frame.clip.bottom);
    }
    const parentOf = (node) => node.parentElement || node.getRootNode().host;
    let node = el;
    for (let view = el.ownerDocument.defaultView; view;) {
      for (let parent = parentOf(node); parent; parent = parentOf(parent)) {
        const { overflowX, overflowY } = css(parent);
        const clips = (overflow) => /^(hidden|auto|clip|scroll)$/.test(overflow);
        if (!clips(overflowX) && !clips(overflowY)) continue;
        const bounds = parent.getBoundingClientRect();
        if (clips(overflowX)) {
          left = Math.max(left, bounds.left + parent.clientLeft);
          right = Math.min(right, bounds.left + parent.clientLeft + parent.clientWidth);
        }
        if (clips(overflowY)) {
          top = Math.max(top, bounds.top + parent.clientTop);
          bottom = Math.min(bottom, bounds.top + parent.clientTop + parent.clientHeight);
        }
      }
      left = Math.max(0, left);
      top = Math.max(0, top);
      right = Math.min(view.innerWidth, right);
      bottom = Math.min(view.innerHeight, bottom);
      if (right <= left || bottom <= top) return false;
      if (view === window) return true;
      const frame = view.frameElement;
      if (!frame) return false;
      const bounds = frame.getBoundingClientRect();
      const x = bounds.left + frame.clientLeft, y = bounds.top + frame.clientTop;
      left += x; right += x; top += y; bottom += y;
      view = view.parent;
      node = frame;
    }
    return false;
  };

  const rows = [];
  let count = 0, outside = 0, scanned = 0, capped = false;
  const scanLimit = 30000;
  const walk = (el, depth = 0, path = []) => {
    if (scanned >= scanLimit || SKIP.has(el.tagName) || el.id === '__dsh_cursor__') return;
    scanned++;
    let st;
    try { st = css(el); } catch { return; }
    if (st.display === 'none') return;
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      if (frame || !shown(el, st)) return;
      const label = '[iframe] ' + cut(el.getAttribute('src') || el.getAttribute('title') || el.getAttribute('name') || '', 80);
      const context = !query && (!viewport || inViewport(el));
      const parent = el.ownerDocument.defaultView;
      const index = Array.prototype.indexOf.call(parent.frames || [], el.contentWindow);
      const childPath = [...path, index];
      let doc = null;
      try { doc = el.contentDocument; } catch {}
      if (doc?.body && doc.defaultView?.origin === parent.origin && depth < 5) {
        if (context) rows.push({ line: label + ' ↓' });
        walk(doc.body, depth + 1, childPath);
        if (context) rows.push({ line: '[/iframe]' });
      } else {
        rows.push({ crossPath: childPath, line: context ? label + '（跨站框架，读不到里面：browser_screenshot 看，按坐标 x/y 点）' : null });
      }
      return;
    }
    const masked = sensitive(el, st);
    if (shown(el, st)) {
      const heading = /^H([1-3])$/.exec(el.tagName);
      if (heading && !masked && !query && (!viewport || inViewport(el))) {
        const title = norm(el.innerText);
        if (title) rows.push({ line: '#'.repeat(Number(heading[1])) + ' ' + cut(title, 80) });
      }
      if (interactive(el, st)) {
        const role = roleOf(el);
        const name = nameOf(el, masked);
        const state = stateOf(el, role, masked);
        const value = masked ? '' : norm(String(el.value || ''));
        if (!query || (role + ' ' + name + ' ' + value + ' ' + state).toLowerCase().includes(query)) {
          if (viewport && !inViewport(el)) outside++;
          else {
            const ref = assign(el);
            if (ref === null) capped = true;
            else {
              rows.push({ ref, line: '[' + ref + '] ' + role + (name ? ' ' + q(cut(name, 80)) : '') + state });
              count++;
            }
          }
        }
      }
    }
    if (el.tagName === 'SELECT' || el.tagName === 'svg' || (masked && el.isContentEditable)) return;
    for (const child of el.children) walk(child, depth, path);
    if (el.shadowRoot) for (const child of el.shadowRoot.children) walk(child, depth, path);
  };
  walk(root);
  return { rows, count, outside, capped: capped || scanned >= scanLimit, title: document.title, url: location.href, documentId: S.documentId ||= Math.random().toString(36).slice(2) };
}

// Cross-origin WindowProxy exposes indexed child windows. This associates an
// owner with its browsing context even for duplicate URLs, srcdoc and redirects.
function frameInfo(scrollChild = null, metadataOnly = false, point = null) {
  const path = []
  for (let w = window; w !== w.top; w = w.parent) {
    const index = Array.prototype.indexOf.call(w.parent.frames, w)
    if (index < 0) return null
    path.unshift(index)
  }
  const info = { path, width: innerWidth, height: innerHeight, href: location.href, origin: self.origin }
  if (metadataOnly) return info
  function hitAt(x, y) {
    let hit = document.elementFromPoint(x, y)
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y)
      if (!inner || inner === hit) break
      hit = inner
    }
    return hit
  }
  if (point) {
    const frame = window.frames[point.child]
    return Boolean(frame && hitAt(point.x, point.y)?.contentWindow === frame)
  }
  const children = {}
  function scale(el, rect, style) {
    // offsetWidth rounds to integral CSS pixels. Preserve fractional sizes
    // before applying zoom or an axis-aligned transform.
    function size(axis, sides, fallback) {
      const base = parseFloat(style[axis])
      if (!Number.isFinite(base)) return fallback
      const extra = sides.reduce((sum, side) => sum + (parseFloat(style['padding' + side]) || 0)
        + (parseFloat(style['border' + side + 'Width']) || 0), 0)
      return style.boxSizing === 'border-box' ? base : base + extra
    }
    return [rect.width / size('width', ['Left', 'Right'], el.offsetWidth),
      rect.height / size('height', ['Top', 'Bottom'], el.offsetHeight)]
  }
  function owners(root) {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) owners(el.shadowRoot)
      if (!['IFRAME', 'FRAME'].includes(el.tagName)) continue
      const i = Array.prototype.indexOf.call(window.frames, el.contentWindow)
      if (i < 0) continue
      if (i === scrollChild) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
      const r = el.getBoundingClientRect(), st = getComputedStyle(el)
      if (!r.width || !r.height || st.visibility === 'hidden' || Number(st.opacity) === 0) continue
      // A non-axis-aligned box cannot be mapped by adding offsets. Never
      // turn its bounding rectangle into a plausible but incorrect click.
      let left = 0, top = 0, right = innerWidth, bottom = innerHeight, aligned = true
      for (let p = el; p; p = p.parentElement || p.getRootNode().host) {
        const style = getComputedStyle(p)
        if (style.transform !== 'none' && style.transform) {
          const m = new DOMMatrixReadOnly(style.transform)
          if (!m.is2D || m.b || m.c || m.a <= 0 || m.d <= 0) aligned = false
        }
        if (style.perspective && style.perspective !== 'none' || style.rotate && style.rotate !== 'none') aligned = false
        if (style.scale && style.scale !== 'none' && style.scale.split(/\s+/).some(v => parseFloat(v) <= 0)) aligned = false
        if (p === el) continue
        const b = p.getBoundingClientRect()
        if (!/^(hidden|auto|scroll|clip)$/.test(style.overflowX) && !/^(hidden|auto|scroll|clip)$/.test(style.overflowY)) continue
        const [cx, cy] = scale(p, b, style)
        if (/^(hidden|auto|scroll|clip)$/.test(style.overflowX)) {
          left = Math.max(left, b.left + cx * p.clientLeft); right = Math.min(right, b.left + cx * (p.clientLeft + p.clientWidth))
        }
        if (/^(hidden|auto|scroll|clip)$/.test(style.overflowY)) {
          top = Math.max(top, b.top + cy * p.clientTop); bottom = Math.min(bottom, b.top + cy * (p.clientTop + p.clientHeight))
        }
      }
      const [sx, sy] = scale(el, r, st)
      const visibleLeft = Math.max(left, r.left), visibleRight = Math.min(right, r.right)
      const visibleTop = Math.max(top, r.top), visibleBottom = Math.min(bottom, r.bottom)
      if (aligned && visibleRight > visibleLeft && visibleBottom > visibleTop) {
        const x = (visibleLeft + visibleRight) / 2, y = (visibleTop + visibleBottom) / 2
        const hit = hitAt(x, y)
        aligned = hit === el || el.contains(hit)
      } else aligned = false
      children[i] = { x: r.left + sx * (el.clientLeft + (parseFloat(st.paddingLeft) || 0)),
        y: r.top + sy * (el.clientTop + (parseFloat(st.paddingTop) || 0)), sx, sy,
        left, top, right, bottom, aligned }
    }
  }
  if (window.length) owners(document)
  return { ...info, children }
}

async function frameAction(local, action, args) {
  const store = window.__dshFrameSnap
  const el = store?.refs.get(local)?.deref()
  if (!el?.isConnected || el.ownerDocument !== document || store.ids.get(el) !== local) return null
  if (action === 'locate') {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    const r = el.getBoundingClientRect()
    return { tag: el.tagName.toLowerCase(), text: store.label(el),
      draggable: Boolean(el.closest && el.closest('[draggable="true"]')),
      box: { x: r.left, y: r.top, width: r.width, height: r.height } }
  }
  if (action === 'scroll') {
    const dx = Number.isFinite(Number(args.dx)) ? Number(args.dx) : 0
    const dy = Number.isFinite(Number(args.dy)) ? Number(args.dy) : 600
    const scrollable = (n) => {
      if (!n || n.nodeType !== 1) return false
      const canY = n.scrollHeight > n.clientHeight + 1
      const canX = n.scrollWidth > n.clientWidth + 1
      if (!canY && !canX) return false
      const st = getComputedStyle(n)
      if (!st || (st.overflowY === undefined && st.overflowX === undefined)) return n === el
      return (canY && /auto|scroll|overlay/.test(st.overflowY)) || (canX && /auto|scroll|overlay/.test(st.overflowX))
    }
    const parentOf = (n) => n.parentElement || (n.getRootNode && n.getRootNode().host) || null
    let target = el
    if (!scrollable(target)) {
      let cur = parentOf(el)
      while (cur && !scrollable(cur)) cur = parentOf(cur)
      target = cur || document.scrollingElement || document.documentElement || el
    }
    target.scrollBy({ left: dx, top: dy, behavior: 'instant' })
    return { scrollTop: Math.round(target.scrollTop), scrollHeight: target.scrollHeight }
  }
  if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') return 'disabled'
  if (action === 'focus') {
    el.focus()
    return el.getRootNode().activeElement === el ? 'ok' : 'rejected'
  }
  if (action === 'check') {
    const native = el.tagName === 'INPUT' && ['checkbox', 'radio'].includes(el.type)
    if (!native && !['checkbox', 'switch', 'radio'].includes(el.getAttribute('role'))) return 'wrong'
    const checked = () => native ? (el.indeterminate ? 'mixed' : String(el.checked)) : el.getAttribute('aria-checked')
    if (checked() === String(args.checked)) return 'ok'
    if (native && el.type === 'radio' && !args.checked) return 'wrong'
    el.click()
    await Promise.resolve()
    return el.isConnected && checked() === String(args.checked) ? 'ok' : 'rejected'
  }
  let proto, value, option
  if (action === 'select') {
    if (el.tagName !== 'SELECT') return 'wrong'
    option = [...el.options].find(o => o.value === args.value) ||
      [...el.options].find(o => o.textContent.trim() === args.value)
    if (!option) return 'noOption'
    if (option.disabled || option.parentElement?.disabled) return 'disabled'
    proto = HTMLSelectElement.prototype
    value = option.value
  } else {
    if (action !== 'fill' || el.readOnly || el.getAttribute('aria-readonly') === 'true') return 'wrong'
    if (el.tagName === 'TEXTAREA') proto = HTMLTextAreaElement.prototype
    else if (el.tagName === 'INPUT' && /^(text|search|email|tel|password|url|number)$/.test(el.type)) proto = HTMLInputElement.prototype
    else return 'wrong'
    el.focus()
    if (!el.isConnected || el.getRootNode().activeElement !== el) return 'wrong'
    value = String(args.value ?? '')
  }
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  await Promise.resolve()
  if (!el.isConnected || el.value !== value) return 'rejected'
  return option ? { value, label: option.textContent.trim() } : 'ok'
}

const tabSlots = new Map()
let nextSlot = 0
let endSlot = 0
let allocation = Promise.resolve()
function reserveSlot() {
  // Reserve blocks before use so a restarted MV3 worker never recycles a ref.
  const pending = allocation.then(async () => {
    if (nextSlot === endSlot) {
      nextSlot = (await chrome.storage.session.get('dshFrameSlot')).dshFrameSlot || 1
      endSlot = nextSlot + 256
      await chrome.storage.session.set({ dshFrameSlot: endSlot }).catch(error => { endSlot = nextSlot; throw error })
    }
    return nextSlot++
  })
  allocation = pending.catch(() => {})
  return pending
}

function inject(tabId, target, func, args = []) {
  return chrome.scripting.executeScript({ target: { tabId: Number(tabId), ...target }, world: 'ISOLATED', func, args })
}

async function inDocument(tabId, frame, func, args) {
  // Target the actual document: a frameId check after a write would be too late.
  try {
    const [row] = await inject(tabId, { documentIds: [frame.documentId] }, func, args)
    return row?.documentId === frame.documentId && row.frameId === frame.frameId ? row.result : null
  } catch (error) {
    if (/no document|no frame|frame .*removed|no matching/i.test(error.message)) return null
    throw error
  }
}

async function tree(tabId) {
  const result = await inject(tabId, { allFrames: true }, frameInfo, [null, true])
  const byPath = new Map()
  for (const { frameId, documentId, result: info } of result) {
    if (info && documentId) byPath.set(info.path.join('.'), { frameId, documentId, ...info })
  }
  return byPath
}

async function loadGeometry(tabId, byPath, path) {
  for (let i = 0; i < path.length; i++) {
    const parent = byPath.get(path.slice(0, i).join('.'))
    if (!parent) return null
    if (!parent.children) {
      const info = await inDocument(tabId, parent, frameInfo)
      if (!info) return null
      parent.children = info.children
    }
  }
  return geometry(byPath, path)
}

function geometry(byPath, path) {
  let parent = byPath.get('')
  if (!parent) return null
  let x = 0, y = 0, sx = 1, sy = 1, aligned = true
  let left = 0, top = 0, right = parent.width, bottom = parent.height
  for (let i = 0; i < path.length; i++) {
    const b = parent.children[path[i]]
    parent = byPath.get(path.slice(0, i + 1).join('.'))
    if (!b || !parent) return null
    left = Math.max(left, x + sx * b.left); right = Math.min(right, x + sx * b.right)
    top = Math.max(top, y + sy * b.top); bottom = Math.min(bottom, y + sy * b.bottom)
    x += sx * b.x; y += sy * b.y; sx *= b.sx; sy *= b.sy
    aligned &&= b.aligned
    left = Math.max(left, x); top = Math.max(top, y)
    right = Math.min(right, x + sx * parent.width); bottom = Math.min(bottom, y + sy * parent.height)
  }
  return { x, y, sx, sy, aligned, clip: { left: (left-x)/sx, top: (top-y)/sy, right: (right-x)/sx, bottom: (bottom-y)/sy } }
}

function frameGate(tabId, op, timeoutMs) {
  const deadline = Number.isFinite(timeoutMs) ? Date.now() + timeoutMs : Infinity
  return async (frames, path, previous) => {
    const urls = new Set()
    const add = frame => {
      if (frame?.href) urls.add(frame.href)
      if (frame?.origin && frame.origin !== 'null') urls.add(frame.origin)
    }
    add(previous)
    for (let depth = 0; depth <= path.length; depth++) add(frames.get(path.slice(0, depth).join('.')))
    for (const href of urls) {
      if (!isUrlAllowed(tabId, href)) await ensureUrlAllowed(tabId, href, { op })
      if (S.paused) throw new Error(PAUSED_MSG)
      if (deadline !== Infinity) timeLeft(deadline)
    }
    if ([...urls].some(href => !isUrlAllowed(tabId, href))) throw new Error('USER_DENIED_SENSITIVE')
  }
}

async function collect({ tabId, paths, scope, query = '', timeoutMs }, textOnly) {
  tabId = Number(tabId)
  const allow = frameGate(tabId, textOnly ? 'frameTexts' : 'frameSnapshot', timeoutMs)
  let slots = tabSlots.get(tabId)
  if (!slots) tabSlots.set(tabId, slots = new Map())
  const frames = await tree(tabId)
  const liveDocs = new Set([...frames.values()].map(f => f.documentId))
  for (const [slot, f] of slots) if (!liveDocs.has(f.documentId)) slots.delete(slot)
  const groups = []
  // Chrome only guarantees the main frame's position in allFrames results.
  const ordered = [...frames.values()].sort((a, b) => {
    for (let i = 0; i < Math.min(a.path.length, b.path.length); i++) {
      if (a.path[i] !== b.path[i]) return a.path[i] - b.path[i]
    }
    return a.path.length - b.path.length
  })
  for (const f of ordered) {
    if (!f.frameId || f.href.startsWith('chrome-extension:')) continue
    const root = paths?.find(p => p.length <= f.path.length && p.every((n, i) => n === f.path[i]))
    if (paths ? !root : f.origin === frames.get('')?.origin) continue
    await allow(frames, f.path)
    const g = await loadGeometry(tabId, frames, f.path)
    if (!g) continue
    const path = root || f.path
    if (textOnly) {
      const text = await inDocument(tabId, f, scanPage, [null, 'frameText', '', {}])
      if (text != null) groups.push({ path, src: f.href.slice(0, 120), text })
      if (groups.length === 30) break
      continue
    }
    const data = await inDocument(tabId, f, scanPage, [null, scope || 'all', query, { clip: g.clip }])
    if (!data?.rows) continue
    let slot = [...slots].find(([, entry]) => entry.documentId === f.documentId)?.[0]
    if (!slot) slot = await reserveSlot()
    slots.set(slot, { frameId: f.frameId, documentId: f.documentId, href: f.href, origin: f.origin })
    const rows = data.rows.map(row => {
      if (row.ref == null) return row
      const ref = slot * 10000 + row.ref
      return { ref, line: '[' + ref + ']' + row.line.slice(row.line.indexOf(']') + 1) }
    })
    groups.push({ path, rows, count: data.count, outside: data.outside, capped: data.capped })
  }
  return { groups }
}

async function act({ tabId, ref, timeoutMs, ...args }, action) {
  tabId = Number(tabId)
  const slot = Math.floor(ref / 10000)
  const entry = tabSlots.get(tabId)?.get(slot)
  if (!entry || !Number.isSafeInteger(ref) || !(ref % 10000)) return { gone: true }

  const op = action === 'locate' ? 'frameLocate' : action === 'select' ? 'frameSelect' : action === 'scroll' ? 'frameScroll' : 'frameSetField'
  const allow = frameGate(tabId, op, timeoutMs)
  let frames = await tree(tabId)
  const frame = [...frames.values()].find(f => f.documentId === entry.documentId && f.frameId === entry.frameId)
  if (!frame) return { gone: true }
  await allow(frames, frame.path, entry)
  const apply = () => tabSlots.get(tabId)?.get(slot) === entry
    ? inDocument(tabId, entry, frameAction, [ref % 10000, action, args]) : null
  if (action !== 'locate') {
    // Confirm the frame still has the active document after the prompt.
    // Pin the write to its document ID to also cover the injection race.
    try {
      const [active] = await inject(tabId, { frameIds: [entry.frameId] }, frameInfo, [null, true])
      if (active?.documentId !== entry.documentId) return { gone: true }
    } catch (error) {
      if (/no frame|frame .*removed/i.test(error.message)) return { gone: true }
      throw error
    }
    const result = await apply()
    return result == null ? { gone: true } : { result }
  }
  for (let depth = 0; depth < frame.path.length; depth++) {
    const parent = frames.get(frame.path.slice(0, depth).join('.'))
    if (!parent || !await inDocument(tabId, parent, frameInfo, [frame.path[depth]])) return { gone: true }
  }
  const target = await apply()
  if (!target) return { gone: true }
  frames = await tree(tabId)
  if (frames.get(frame.path.join('.'))?.documentId !== frame.documentId) return { gone: true }
  await allow(frames, frame.path, entry)
  const g = await loadGeometry(tabId, frames, frame.path)
  if (!g?.aligned) return { gone: true }
  const r = target.box
  const box = { x: g.x + r.x * g.sx, y: g.y + r.y * g.sy, width: r.width * g.sx, height: r.height * g.sy }
  const left = Math.max(r.x, g.clip.left), right = Math.min(r.x + r.width, g.clip.right)
  const top = Math.max(r.y, g.clip.top), bottom = Math.min(r.y + r.height, g.clip.bottom)
  if (right <= left || bottom <= top) return { gone: true }
  let x = (left + right) / 2, y = (top + bottom) / 2
  // The iframe's center can be visible while an overlay covers the control.
  for (let i = frame.path.length - 1; i >= 0; i--) {
    const parent = frames.get(frame.path.slice(0, i).join('.'))
    const child = frame.path[i]
    const bounds = parent.children[child]
    x = bounds.x + x * bounds.sx
    y = bounds.y + y * bounds.sy
    if (!await inDocument(tabId, parent, frameInfo, [null, false, { child, x, y }])) return { gone: true }
  }
  return { ...target, box, x, y, shadow: true, crossFrame: true, frameId: frame.frameId }
}

export function initFrames() {
  const ops = {
    frameSnapshot: args => collect(args, false),
    frameTexts: args => collect(args, true),
    frameLocate: args => act(args, 'locate'),
    frameScroll: args => act(args, 'scroll'),
    frameSetField: args => act(args, ['focus', 'fill', 'check'].includes(args.action) ? args.action : 'invalid'),
    frameSelect: args => act(args, 'select'),
  }
  for (const name of Object.keys(ops)) {
    QUEUED.add(name)
    HANDOFF_LOCKED.add(name)
    if (['frameLocate', 'frameScroll', 'frameSetField', 'frameSelect'].includes(name)) TAKEOVER_OPS.add(name)
  }
  registerOps(ops)
  onTabDetached((id, reason) => {
    if (reason === 'target_closed') tabSlots.delete(id)
  })
  chrome.tabs.onRemoved.addListener(id => tabSlots.delete(id))
}

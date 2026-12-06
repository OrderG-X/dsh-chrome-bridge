import { onTabDetached } from './cdp.js'
import { ensureUrlAllowed, isUrlAllowed, matchesProtectedSite } from './confirm.js'
import { RELEASED_MSG } from './cursor.js'
import { AX_REF_BASE } from './ref-space.js'
import { getRecentSecrets, makeSecretRedactor, originOf, pageAccess, rememberSecrets } from './page-access.js'
import { consumeActionSecrets, protectSecrets } from './recent-secrets.js'
import { registerOps } from './ops.js'
import { HANDOFF_LOCKED, PAUSED_MSG, QUEUED, S, TAKEOVER_OPS } from './state.js'
import { timeLeft, within } from './util.js'

export function sensitiveValue(text) {
  return /^\d{4,}$/.test(text) || /(?:\d\s*){6}|(?:bearer\s+|sk[-_]|gh[pousr]_|eyJ|AKIA)[\w./+=-]{6,}/i.test(text) ||
      (text.match(/[\w+/-]{24,}/g) || []).some(word => /[a-z]/i.test(word) && /\d/.test(word))
}

// Standalone helper serialized by refs.js locate() and ops.js type().
export function isSensitiveField(el, style, frame, staticOnly = false) {
  if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !el.isContentEditable) return false;
  const value = staticOnly ? '' : String(el.isContentEditable ? el.innerText || '' : el.value || '');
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
    (/^numeric$/i.test(el.getAttribute('inputmode') || '') && (staticOnly || !!value)) ||
    /(?:^|[\s_-])pin(?:$|[\s_-])|otp|passcode|verif|2fa|mfa|sms[_-]?code|auth[_-]?code|cvv|cvc|card|secret|token|api[_-]?key|pwd|pass(?:word|wd)?|验证码|校验码|动态码|安全码|口令|密码|密钥|银行卡|卡号|令牌|парол|код\s*(?:подтвержд|доступа|безопасн|проверк)|смс[- ]?код|пин[- ]?код|секрет|токен|номер\s*карт/i.test(fields) ||
    /(?:^|\s)(?:one-time-code|cc-number|cc-csc)(?:\s|$)/i.test(fields) ||
    (/(?:^|[\s_-])code(?:$|[\s_-])/i.test(fields) && (staticOnly || Boolean(frame) || /^[a-z0-9]{4,10}$/i.test(value.trim()))) ||
    /(?:\d[\s-]?){11}\d/.test(value);
}

// Serialized by Chrome for isolated frames and by refs.js for the main snapshot.
export function scanPage(selector, scope, query, frame, options) {
  const maskField = options?.maskField || ((el, style, frame, staticOnly = false) => {
    if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !el.isContentEditable) return false;
    const value = staticOnly ? '' : String(el.isContentEditable ? el.innerText || '' : el.value || '');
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
      (/^numeric$/i.test(el.getAttribute('inputmode') || '') && (staticOnly || !!value)) ||
      /(?:^|[\s_-])pin(?:$|[\s_-])|otp|passcode|verif|2fa|mfa|sms[_-]?code|auth[_-]?code|cvv|cvc|card|secret|token|api[_-]?key|pwd|pass(?:word|wd)?|验证码|校验码|动态码|安全码|口令|密码|密钥|银行卡|卡号|令牌|парол|код\s*(?:подтвержд|доступа|безопасн|проверк)|смс[- ]?код|пин[- ]?код|секрет|токен|номер\s*карт/i.test(fields) ||
      /(?:^|\s)(?:one-time-code|cc-number|cc-csc)(?:\s|$)/i.test(fields) ||
      (/(?:^|[\s_-])code(?:$|[\s_-])/i.test(fields) && (staticOnly || Boolean(frame) || /^[a-z0-9]{4,10}$/i.test(value.trim()))) ||
      /(?:\d[\s-]?){11}\d/.test(value);
  });
  const sensitive = (el, style, staticOnly = false) => maskField(el, style, frame, staticOnly);
  if (scope === 'mask') return sensitive(selector, query);
  // innerText on an ancestor can include a masked editable child's contents.
  // Redact before query matching or truncation as well as before returning text.
  function secretsWithin(root, minLen) {
    const hiddenValues = new Set();
    for (const extra of (options?.extraSecrets || [])) {
      if (typeof extra === 'string' && extra.length >= minLen) hiddenValues.add(extra.slice(0, 512));
    }
    function collectSecrets(root) {
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) collectSecrets(el.shadowRoot);
        if (options && !frame && (el.tagName === 'IFRAME' || el.tagName === 'FRAME')) {
          try { if (el.contentDocument?.body) collectSecrets(el.contentDocument); } catch {}
        }
        if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !el.isContentEditable) continue;
        if (!sensitive(el, getComputedStyle(el))) continue;
        const values = [el.value, el.innerText, el.tagName === 'TEXTAREA' && el.defaultValue];
        for (const value of values) {
          const s = value ? String(value) : '';
          if (s.length >= minLen) hiddenValues.add(s);
        }
      }
    }
    collectSecrets(root);
    if (root.shadowRoot) collectSecrets(root.shadowRoot);
    return [...hiddenValues].sort((a, b) => b.length - a.length);
  }
  if (scope === 'axSecrets') {
    const secrets = secretsWithin(document, 4);
    return secrets.reduce((size, text) => size + text.length, 0) <= 64_000 ? secrets : null;
  }
  function redactWithin(root, minLen = 4) {
    const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const enc = typeof TextEncoder === 'function' ? new TextEncoder() : null;
    const buildRegex = (secret) => {
      if (!enc || secret.length > 256) return null;
      let pat = '';
      for (const ch of secret) {
        if (ch === ' ') { pat += '(?: |%20|\\+)'; continue; }
        if (/^[a-zA-Z0-9]$/.test(ch)) { pat += ch; continue; }
        let pct = '';
        for (const b of enc.encode(ch)) {
          const h = b.toString(16).padStart(2, '0');
          pct += '%' + h.replace(/[a-f]/g, c => '[' + c + c.toUpperCase() + ']');
        }
        pat += '(?:' + escRe(ch) + '|' + pct + ')';
      }
      return new RegExp(pat, 'g');
    };
    const secrets = secretsWithin(root, minLen);
    const rules = secrets.map(secret => {
      const re = buildRegex(secret);
      if (re) return { secret, re, extras: [] };
      const extras = new Set();
      try {
        const e1 = encodeURIComponent(secret);
        if (e1 && e1 !== secret) { extras.add(e1); if (e1.includes('%20')) extras.add(e1.replace(/%20/g, '+')); }
        const e2 = new URLSearchParams([['x', secret]]).toString().slice(2);
        if (e2 && e2 !== secret) { extras.add(e2); if (e2.includes('+')) extras.add(e2.replace(/\+/g, '%20')); }
      } catch {}
      return { secret, re: null, extras: [...extras].map(v => new RegExp(escRe(v), 'gi')) };
    });
    return text => {
      let out = String(text ?? '');
      for (const { secret, re, extras } of rules) {
        if (re) out = out.replace(re, '••••');
        else {
          out = out.replaceAll(secret, '••••');
          for (const x of extras) out = out.replace(x, '••••');
        }
      }
      return out;
    };
  }
  const deferRedaction = options?.deferRedaction;
  let idRedact;
  const pageRedact = () => (idRedact ||= (frame || options) ? redactWithin(document, 4) : text => text);
  const redact = !deferRedaction ? pageRedact() : text => text;
  const redactMeta = (frame || options) && !deferRedaction ? redactWithin(document, 6) : text => text;
  const redactUrlParts = (raw, depth = 0) => {
    const s = String(raw ?? '').replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '').replace(/[\t\n\r]+/g, '');
    if (!s) return '';
    const cleanRest = (u) => redact((u.pathname + u.search + u.hash).replace(/(?:%E2%80%A2){4}/gi, '••••'));
    const validBase = () => {
      try {
        const b = new URL(document.baseURI || location.href);
        if (b.origin && b.origin !== 'null') {
          new URL('//x.invalid/', b.href);
          return b.href;
        }
      } catch {}
      return 'https://redact.invalid/';
    };
    if (/^[/\\]{2}/.test(s)) {
      try {
        const u = new URL(s, validBase());
        if (u.origin && u.origin !== 'null' && u.hostname !== 'redact.invalid') {
          return '//' + u.host + cleanRest(u);
        }
      } catch {}
      return '••••';
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) {
      const base = validBase();
      try {
        const u = new URL(s, base);
        if (u.protocol === 'blob:') {
          if (depth > 0) return '••••';
          const inner = redactUrlParts(u.pathname, 1);
          return inner === '••••' ? '••••' : 'blob:' + inner;
        }
        if (u.origin && u.origin !== 'null') {
          if (u.hostname === 'redact.invalid') return cleanRest(u);
          if (/^(?:https?|wss?|ftp):(?![/\\]{2})/i.test(s) && u.origin !== new URL(base).origin) {
            return (u.username || u.password) ? '••••' : redact(s);
          }
          return u.origin + cleanRest(u);
        }
        return (u.username || u.password) ? '••••' : redact(s);
      } catch {}
      return '••••';
    }
    return redact(s);
  };
  if (scope === 'frameText') {
    const rawText = redact(document.body?.innerText || '').trim();
    const rawSrc = redactUrlParts(location.href);
    return { text: rawText.slice(0, 65536), textOverCap: rawText.length > 65536, src: rawSrc.slice(0, 16384), srcTooLong: rawSrc.length > 16384 };
  }
  const key = frame ? '__dshFrameSnap' : '__dshSnap';
  const S = window[key] ||= { next: 1, shadow: new Map(), ids: new WeakMap() };
  if (frame) S.masked = el => maskField(el, getComputedStyle(el), true);
  if (frame) S.label = el => sensitive(el, getComputedStyle(el)) ? '••••' : '';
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
  const nameOf = (el, masked, staticOnly = false, n = norm) => {
    if (staticOnly && masked) return '••••';
    const aria = n(el.getAttribute('aria-label'));
    if (aria) return aria;
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = n(lb.split(/\s+/).map((id) => { const node = byId(el, id); return node ? node.innerText || node.textContent : ''; }).join(' '));
      if (t) return t;
    }
    if (el.labels && el.labels.length) {
      const t = n([...el.labels].map((l) => l.innerText).join(' '));
      if (t) return t;
    }
    if (el.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes(el.type)) {
      return masked ? '••••' : n((staticOnly ? el.getAttribute('value') : el.value) || el.type);
    }
    if (el.tagName === 'INPUT' && el.type === 'image') return n(el.alt || el.title || 'image');
    if (!FORM.has(el.tagName) && !masked && !(staticOnly && el.isContentEditable)) {
      const t = n(staticOnly ? el.textContent : el.innerText);
      if (t) return t;
      const img = el.querySelector('img[alt]');
      if (img && n(img.alt)) return n(img.alt);
      const svgTitle = el.querySelector('svg title');
      if (svgTitle && n(svgTitle.textContent)) return n(svgTitle.textContent);
    }
    return n(el.getAttribute('title'));
  };
  const scrubDynamic = (s, n = norm) => n(String(s || '')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)(?:\s+ago)?\b/gi, '')
    .replace(/\d+(?:\.\d+)?\s*(?:秒|分钟?|小时|天)(?:前|后)?/g, '')
    .replace(/\d+(?:\.\d+)?\s*(?:сек(?:унд[ауы]?)?|мин(?:ут[ауы]?)?|час(?:а|ов)?|дн(?:я|ей)?)(?:\s+назад)?/gi, '')
    .replace(/\d+(?:\.\d+)?%/g, '')
    .replace(/\(\s*\d+\+?\s*\)/g, ''));
  const volatileRowNode = (node) => {
    const tag = node.tagName;
    if (tag === 'TIME' || tag === 'PROGRESS') return true;
    const role = (node.getAttribute('role') || '').toLowerCase();
    if (role === 'timer' || role === 'status' || role === 'progressbar') return true;
    const live = (node.getAttribute('aria-live') || '').toLowerCase();
    return Boolean((live && live !== 'off') || node.hasAttribute('data-countdown'));
  };
  const pureCounterRe = /^[($£€¥￥₹₽+\-.,\s]?\d[\d.,:\s+/%]*[)）+]?$/;
  const rowSelector = 'tr, [role="row"], [role="listitem"], li, [data-row-key], [data-index], [aria-rowindex]';
  const parentOf = (node) => node.assignedSlot || node.parentElement || node.getRootNode().host;
  const rowOf = (el) => {
    for (let node = el; node; node = parentOf(node)) {
      if (node.matches(rowSelector)) return node;
    }
    return null;
  };
  const rowContext = (row, n = norm) => {
    const key = n(row.getAttribute('data-row-key'));
    const idx = n(row.getAttribute('data-index'));
    const ariaIdx = n(row.getAttribute('aria-rowindex'));
    if (key) return [key, '', ''];
    const parts = [];
    let chars = 0;
    const text = (node) => {
      if (chars >= 512) return;
      if (node.nodeType !== 1 && node.nodeType !== 3) return;
      if (node.nodeType === 1 && (FORM.has(node.tagName) || SKIP.has(node.tagName) || node.isContentEditable || volatileRowNode(node))) return;
      if (node.childNodes?.length && node.nodeType !== 3) {
        for (const child of node.childNodes) {
          text(child);
          if (chars >= 512) break;
        }
      } else {
        const rawText = n(node.nodeValue || node.textContent);
        if (!rawText || pureCounterRe.test(rawText)) return;
        const value = scrubDynamic(rawText, n);
        if (value && !pureCounterRe.test(value)) { parts.push(value.slice(0, 512 - chars)); chars += value.length + 1; }
      }
    };
    text(row);
    return ['', idx || ariaIdx, parts.join(' ')];
  };
  const rowCache = new WeakMap();
  const hrefOf = (el) => {
    const h = el.getAttribute('href');
    if (!h || h.startsWith('javascript:')) return '';
    try {
      const u = new URL(h, el.baseURI);
      return u.origin === location.origin ? (u.pathname + u.search + u.hash) : (u.host + u.pathname);
    } catch { return h; }
  };
  const idNorm = (s) => pageRedact()(s || '').replace(/\s+/g, ' ').trim();
  const identityOf = (el, style, scanning) => {
    const n = deferRedaction ? idNorm : norm;
    const row = rowOf(el);
    let context = row && scanning && rowCache.get(row);
    if (row && !context) {
      context = rowContext(row, n);
      if (scanning) rowCache.set(row, context);
    }
    const idAttr = !row && n(el.getAttribute('id'));
    const name = idAttr ? '#' + idAttr : scrubDynamic(nameOf(el, sensitive(el, style, true), true, n), n);
    const href = el.tagName === 'A' ? hrefOf(el) : '';
    return JSON.stringify([el.tagName.toLowerCase(), roleOf(el), name, href, context || null]);
  };
  const swRedact = Boolean(options?.swRedact);
  const observation = options?.observation;
  const rawVal = (s) => { const str = String(s ?? ''); return str.length > 16384 ? { tooLong: true } : str; };
  const stateObj = (el, role, masked) => {
    const out = [];
    const tag = el.tagName;
    if (tag === 'INPUT' && ['checkbox', 'radio'].includes(el.type)) { if (el.checked) out.push('已勾选'); }
    else if (el.getAttribute('aria-checked') === 'true') out.push('已勾选');
    if (el.getAttribute('aria-selected') === 'true') out.push('已选中');
    const ex = el.getAttribute('aria-expanded');
    if (ex === 'true') out.push('已展开'); else if (ex === 'false') out.push('已收起');
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') out.push('不可用');
    if (el.readOnly) out.push('只读');
    const obj = { out };
    if (tag === 'SELECT') {
      const o = el.selectedOptions && el.selectedOptions[0];
      obj.selText = rawVal(norm(o ? o.textContent : ''));
      obj.optCount = el.options.length;
    } else if (masked) {
      if (el.isContentEditable ? norm(el.innerText) : el.value) obj.maskedVal = true;
    } else if ((tag === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file'].includes(el.type)) || tag === 'TEXTAREA') {
      if (el.value) obj.val = rawVal(norm(el.value));
    } else if (role === 'textbox' && el.isContentEditable) {
      const t = norm(el.innerText);
      if (t) obj.val = rawVal(t);
    }
    if (observation && (obj.maskedVal || obj.val !== undefined)) {
      // Track field changes without putting the value into the diff rows.
      const value = String(el.isContentEditable ? el.innerText : el.value);
      let [a, b] = observation;
      for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        a = Math.imul(a ^ code, 0x01000193);
        b = Math.imul(b ^ code, 0x85ebca6b);
      }
      obj.valueStamp = [value.length, a, b].join(':');
    }
    const ph = el.getAttribute('placeholder');
    if (ph && !el.value) obj.ph = rawVal(norm(ph));
    if (tag === 'A') { const rawH = hrefOf(el); const h = rawH ? (rawH.startsWith('/') ? redact(rawH) : redactMeta(rawH)) : ''; if (h) obj.href = rawVal(h); }
    return obj;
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
    if (tag === 'A') { const rawH = hrefOf(el); const h = rawH ? (rawH.startsWith('/') ? redact(rawH) : redactMeta(rawH)) : ''; if (h) extra += ' → ' + cut(h, 70); }
    return extra + (out.length ? ' (' + out.join('，') + ')' : '');
  };

  S.ids ||= new WeakMap();
  S.refs ||= new Map();
  S.identities ||= new Map();
  S.matches = (ref, el) => S.identities.get(ref) === identityOf(el, css(el), false);
  const discard = (ref) => { S.refs.delete(ref); S.shadow.delete(ref); S.identities.delete(ref); };
  for (const [ref, weak] of S.refs) {
    if (!weak.deref()?.isConnected) discard(ref);
  }
  const assign = (el, style) => {
    let n = S.ids.get(el);
    const identity = identityOf(el, style, true);
    // Once a node represents a different item, a later read must not retarget an old ref.
    if (n && (S.identities.get(n) !== identity || !frame && n >= 10000 && n % 10000)) {
      discard(n);
      S.ids.delete(el);
      n = null;
    }
    if (frame && !n && S.next >= 10000) return null;
    if (!n) {
      n = S.next++;
      if (!frame && n >= 10000) n = (n - 9999) * 10000;
      S.ids.set(el, n);
    }
    S.identities.set(n, identity);
    if (!frame && el.getAttribute(ATTR) !== String(n)) el.setAttribute(ATTR, String(n));
    if (!S.refs.has(n)) S.refs.set(n, new WeakRef(el));
    if (el.getRootNode() !== document) S.shadow.set(n, S.refs.get(n));
    return n;
  };
  const visibleRect = (el) => {
    const rect = el.getBoundingClientRect();
    let left = rect.left, top = rect.top, right = rect.right, bottom = rect.bottom;
    if (frame?.clip) {
      left = Math.max(left, frame.clip.left); top = Math.max(top, frame.clip.top);
      right = Math.min(right, frame.clip.right); bottom = Math.min(bottom, frame.clip.bottom);
    }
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
      if (view === window) return { width: right - left, height: bottom - top };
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
  const inViewport = (el) => Boolean(visibleRect(el));

  const rows = [];
  const pageMode = options?.mode === 'page';
  const textTags = /^(P|LI|DT|DD|TD|TH|OUTPUT|FIGCAPTION|BLOCKQUOTE|H[4-6])$/;
  const nodeId = el => {
    S.rowIds ||= new WeakMap();
    if (!S.rowIds.has(el)) S.rowIds.set(el, S.nextRowId = (S.nextRowId || 0) + 1);
    return S.rowIds.get(el);
  };

  let count = 0, outside = 0, scanned = 0, capped = false;
  let visibleControls = 0, maxCanvasArea = 0, totalCanvasArea = 0;
  const scanLimit = 30000;
  const walk = (el, depth = 0, path = [], captureText = false) => {
    if (scanned >= scanLimit || SKIP.has(el.tagName) || el.id === '__dsh_cursor__') return;
    scanned++;
    let st;
    try { st = css(el); } catch { return; }
    if (st.display === 'none') return;
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      if (frame || !shown(el, st)) return;
      const rawIframeSrc = el.getAttribute('src');
      const hasIframeSrc = Boolean(rawIframeSrc && rawIframeSrc.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, ''));
      const safeIframeAttr = hasIframeSrc
        ? redactUrlParts(rawIframeSrc)
        : redact(el.getAttribute('title') || el.getAttribute('name') || '');
      const label = '[iframe] ' + cut(safeIframeAttr, 80);
      const context = !query && (!viewport || inViewport(el));
      const parent = el.ownerDocument.defaultView;
      const index = Array.prototype.indexOf.call(parent.frames || [], el.contentWindow);
      const childPath = [...path, index];
      let doc = null;
      try { doc = el.contentDocument; } catch {}
      if (doc?.body && doc.defaultView?.origin === parent.origin && depth < 5) {
        if (context) rows.push({
          line: label + ' ↓',
          ...(swRedact && { raw: { kind: 'iframe', isUrl: hasIframeSrc, val: rawVal(safeIframeAttr), suffix: ' ↓' } }),
        });
        walk(doc.body, depth + 1, childPath);
        if (context) rows.push({ line: '[/iframe]' });
      } else {
        const suffix = '（跨站框架，读不到里面：browser_screenshot 看，按坐标 x/y 点）';
        rows.push({
          crossPath: childPath,
          line: context ? label + suffix : null,
          ...(context && swRedact && { raw: { kind: 'iframe', isUrl: hasIframeSrc, val: rawVal(safeIframeAttr), suffix } }),
        });
      }
      return;
    }
    const masked = sensitive(el, st);
    let scanDirectText = false;
    if (shown(el, st)) {
      const heading = (observation ? /^H([1-6])$/ : /^H([1-3])$/).exec(el.tagName);
      if (heading && !masked && !query && (!viewport || inViewport(el))) {
        const title = norm(el.innerText);
        if (title) rows.push({
          ...(observation && { key: 'heading:' + nodeId(el) }),
          line: '#'.repeat(Number(heading[1])) + ' ' + cut(title, 80),
          ...(swRedact && { raw: { kind: 'h', level: Number(heading[1]), title: rawVal(title) } }),
        });
      }
      const clickable = interactive(el, st);
      if (el.tagName === 'CANVAS' && el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) !== false) {
        const canvas = visibleRect(el);
        if (canvas) {
          const area = canvas.width * canvas.height;
          totalCanvasArea += area;
          if (canvas.width >= 300 && canvas.height >= 200) maxCanvasArea = Math.max(maxCanvasArea, area);
        }
      }
      if (clickable && visibleControls <= 5 && inViewport(el)) visibleControls++;
      const semantic = textTags.test(el.tagName) ||
        (observation && !el.children.length && /^(DIV|SPAN|SMALL|STRONG|LABEL|EM|B|I)$/.test(el.tagName));
      const status = observation && el.matches('[role="status"],[role="alert"],[aria-live]:not([aria-live="off"])');
      const metric = pageMode && !el.children.length && /^(SPAN|DIV|STRONG|B)$/.test(el.tagName) && /[0-9¥￥$€£₽%]/.test(el.innerText || '');
      const readable = (pageMode || observation) && !clickable && !heading && !masked &&
        !el.closest?.('a,button,[contenteditable="true"]') && (!viewport || inViewport(el));
      const hasInteractiveDescendant = (node) => {
        if (node.shadowRoot && hasInteractiveDescendant(node.shadowRoot)) return true;
        for (const c of node.querySelectorAll('*')) {
          let cs; try { cs = css(c); } catch { cs = null; }
          if (cs && shown(c, cs) && interactive(c, cs)) return true;
          if (c.shadowRoot && hasInteractiveDescendant(c.shadowRoot)) return true;
        }
        return false;
      };
      const mixed = readable && (semantic || captureText) && (el.children.length || el.shadowRoot) &&
        (Boolean(el.querySelector?.('a,button,input,select,textarea,[role],p,li,dt,dd,td,th,output,figcaption,blockquote')) || hasInteractiveDescendant(el));
      scanDirectText = observation && readable && !status && el.children.length &&
        Array.prototype.some.call(el.childNodes, node => node.nodeType === 3 && node.nodeValue.trim());
      if (readable && (status || (semantic || captureText || metric) && !mixed && !scanDirectText)) {
        const text = norm(el.innerText);
        if (text && (!query || text.toLowerCase().includes(query))) {
          rows.push({
            key: 'text:' + nodeId(el), line: cut(text, 120),
            ...(swRedact && { raw: { kind: 't', text: rawVal(text) } }),
          });
        }
        if (!status || !el.children.length) return;
      }
      captureText = readable && !status && (semantic || captureText);
      if (clickable) {
        const role = roleOf(el);
        const name = nameOf(el, masked);
        const state = stateOf(el, role, masked);
        const value = masked ? '' : norm(String(el.value || ''));
        if (!query || (role + ' ' + name + ' ' + value + ' ' + state).toLowerCase().includes(query)) {
          if (viewport && !inViewport(el)) outside++;
          else {
            const ref = assign(el, st);
            if (ref === null) capped = true;
            else {
              const list = pageMode && role === 'link' && (el.closest?.('ul,ol,nav,[role=list]') || el.parentElement);
              rows.push({
                ...(list && { linkGroup: nodeId(list) }), ref,
                ...(options?.axNames && !masked && !name && !norm(el.getAttribute('placeholder')) && { axCandidate: true }),
                line: '[' + ref + '] ' + role + (name ? ' ' + q(cut(name, 80)) : '') + state,
                ...(swRedact && { raw: { kind: 'el', role, name: rawVal(name), st: stateObj(el, role, masked) } }),
              });
              count++;
            }
          }
        }
      }
    }
    if (el.tagName === 'SELECT' || el.tagName === 'svg' || (masked && el.isContentEditable)) return;
    if ((captureText || scanDirectText) && el.childNodes) {
      for (const node of el.childNodes) {
        if (node.nodeType === 1) walk(node, depth, path, captureText);
        else if (node.nodeType === 3) {
          const text = norm(node.nodeValue);
          if (text && (!query || text.toLowerCase().includes(query)))
            rows.push({
              key: 'text:' + nodeId(node), line: cut(text, 120),
              ...(swRedact && { raw: { kind: 't', text: rawVal(text) } }),
            });
        }
      }
    } else for (const child of el.children) walk(child, depth, path);
    if (el.shadowRoot) for (const child of el.shadowRoot.children) walk(child, depth, path);
  };
  walk(root);
  if (pageMode) {
    for (let i = 0; i < rows.length;) {
      let end = i + 1;
      while (rows[i].linkGroup && end < rows.length && rows[end].linkGroup === rows[i].linkGroup) end++;
      if (end - i > 3) rows.splice(i + 2, end - i - 2, { key: 'links:' + rows[i].ref, line: '…另有 ' + (end - i - 2) + ' 个同类项' });
      i += Math.min(end - i, 3);
    }
    for (const row of rows) if (row.line) row.line = cut(row.line, 120);
  }
  return {
    rows, count, outside, capped: capped || scanned >= scanLimit,
    canvasHint: count <= 5 && visibleControls <= 5 && totalCanvasArea > 0 && maxCanvasArea >= window.innerWidth * window.innerHeight * 0.35,
    title: options ? redactMeta(document.title) : document.title,
    url: options ? redactUrlParts(location.href) : location.href,
    selfOrigin: typeof self !== 'undefined' && typeof self.origin === 'string' ? self.origin : location.origin,
    ...(swRedact && { rawTitle: rawVal(redactMeta(document.title)), rawUrl: rawVal(redactUrlParts(location.href)) }),
    ...(deferRedaction && { transientSecrets: secretsWithin(document, observation ? 1 : 4) }),
    documentId: S.documentId ||= Math.random().toString(36).slice(2),
  };
}

// Cross-origin WindowProxy exposes indexed child windows. This associates an
// owner with its browsing context even for duplicate URLs, srcdoc and redirects.
function frameInfo(scrollChild = null, metadataOnly = false, point = null, trackNavigation = false) {
  const path = []
  for (let w = window; w !== w.top; w = w.parent) {
    const index = Array.prototype.indexOf.call(w.parent.frames, w)
    if (index < 0) return null
    path.unshift(index)
  }
  const info = { path, width: innerWidth, height: innerHeight, href: location.href, origin: self.origin }
  if (trackNavigation && globalThis.navigation?.currentEntry) {
    if (globalThis.__dshFrameNavigation === undefined) {
      globalThis.__dshFrameNavigation = 0
      navigation.addEventListener('currententrychange', () => { globalThis.__dshFrameNavigation++ })
    }
    info.navigation = [globalThis.__dshFrameNavigation, navigation.currentEntry.id].join(':')
  }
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
  if (point && !point.map) {
    const frame = window.frames[point.child]
    return Boolean(frame && hitAt(point.x, point.y)?.contentWindow === frame)
  }
  if (point?.map && Array.isArray(point.expectedPath)) {
    if (info.path.length !== point.expectedPath.length || info.path.some((v, idx) => v !== point.expectedPath[idx])) {
      return { ok: false }
    }
  }
  const children = {}
  let mapped = null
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
      if (el.shadowRoot) { owners(el.shadowRoot); if (mapped) return }
      if (!['IFRAME', 'FRAME'].includes(el.tagName)) continue
      const i = Array.prototype.indexOf.call(window.frames, el.contentWindow)
      if (i < 0) continue
      if (point?.map && i !== point.child) continue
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
      const bx = r.left + sx * (el.clientLeft + (parseFloat(st.paddingLeft) || 0))
      const by = r.top + sy * (el.clientTop + (parseFloat(st.paddingTop) || 0))
      if (point?.map) {
        const px = Number(point.x), py = Number(point.y)
        const hit = aligned && Number.isFinite(px) && Number.isFinite(py) &&
          px >= 0 && px <= innerWidth && py >= 0 && py <= innerHeight &&
          px >= visibleLeft && px <= visibleRight && py >= visibleTop && py <= visibleBottom &&
          sx > 0 && sy > 0 && Number.isFinite(sx) && Number.isFinite(sy)
          ? hitAt(px, py) : null
        mapped = hit && hit.contentWindow === window.frames[point.child]
          ? { ok: true, x: (px - bx) / sx, y: (py - by) / sy }
          : { ok: false }
        return
      }
      if (aligned && visibleRight > visibleLeft && visibleBottom > visibleTop) {
        const x = (visibleLeft + visibleRight) / 2, y = (visibleTop + visibleBottom) / 2
        const hit = hitAt(x, y)
        aligned = hit === el || el.contains(hit)
      } else aligned = false
      children[i] = { x: bx, y: by, sx, sy, left, top, right, bottom, aligned }
    }
  }
  if (window.length) owners(document)
  if (point?.map) return mapped || { ok: false }
  return { ...info, children }
}

export async function frameAction(local, action, args, mainElement) {
  const store = window.__dshFrameSnap
  const el = mainElement || store?.refs.get(local)?.deref()
  if (!el?.isConnected || (!mainElement && (el.ownerDocument !== document || store.ids.get(el) !== local))) return null
  if (!mainElement && store.matches && !store.matches(local, el)) return { targetChanged: true }
  if (action === 'locate') {
    if (!args?.verifyHit && !args?.verifyPoint) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    const r = el.getBoundingClientRect()
    if (r.width < 1 || r.height < 1) return null
    return { tag: el.tagName.toLowerCase(), text: store.label ? store.label(el) : '',
      draggable: Boolean(el.closest && el.closest('[draggable="true"]')),
      box: { x: r.left, y: r.top, width: r.width, height: r.height } }
  }
  if (action === 'verifyPoint') {
    if (Array.isArray(args?.expectedPath)) {
      const livePath = []
      for (let w = window; w !== w.top; w = w.parent) {
        if (!w?.parent?.frames) return false
        const index = Array.prototype.indexOf.call(w.parent.frames, w)
        if (index < 0) return false
        livePath.unshift(index)
      }
      if (livePath.length !== args.expectedPath.length || livePath.some((v, i) => v !== args.expectedPath[i])) return false
    }
    const r = el.getBoundingClientRect()
    if (r.width < 1 || r.height < 1) return false
    const cx = Number(args.x), cy = Number(args.y)
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) return false
    if (typeof innerWidth === 'number' && (cx < 0 || cx > innerWidth)) return false
    if (typeof innerHeight === 'number' && (cy < 0 || cy > innerHeight)) return false
    if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) return false
    const visibleInClip = (node) => {
      let anc = node.parentElement || (node.getRootNode && node.getRootNode().host) || null
      const clipRe = /hidden|clip|auto|scroll/
      while (anc && anc !== document.body && anc !== document.documentElement) {
        const as = typeof getComputedStyle === 'function' ? getComputedStyle(anc) : null
        const ox = clipRe.test(as?.overflowX || as?.overflow || '')
        const oy = clipRe.test(as?.overflowY || as?.overflow || '')
        if ((ox || oy) && typeof anc.getBoundingClientRect === 'function') {
          const ar = anc.getBoundingClientRect()
          if (ox && (ar.width <= 0 || cx < ar.left || cx > ar.right)) return false
          if (oy && (ar.height <= 0 || cy < ar.top || cy > ar.bottom)) return false
        }
        anc = anc.parentElement || (anc.getRootNode && anc.getRootNode().host) || null
      }
      return true
    }
    if (!visibleInClip(el)) return false
    if (typeof document.elementFromPoint !== 'function') return true
    let hit = document.elementFromPoint(cx, cy)
    while (hit?.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function') {
      const inner = hit.shadowRoot.elementFromPoint(cx, cy)
      if (!inner || inner === hit) break
      hit = inner
    }
    if (!hit) return false
    const inside = (node, anc) => {
      while (node) {
        if (anc && typeof anc.contains === 'function' && anc.contains(node)) return true
        if (node === anc) return true
        node = node.getRootNode ? node.getRootNode().host : null
      }
      return false
    }
    if (inside(hit, el)) return true
    const clickableAnc = (node) => {
      if (!node || node === document.body || node === document.documentElement) return false
      const tag = node.tagName
      if (tag === 'A' || tag === 'BUTTON' || tag === 'LABEL' || tag === 'SUMMARY') return true
      const role = typeof node.getAttribute === 'function' ? (node.getAttribute('role') || '') : ''
      if (/^(button|link|tab|menuitem|option|checkbox|radio|switch)$/i.test(role)) return true
      if (typeof node.onclick === 'function' || (typeof node.getAttribute === 'function' && (node.getAttribute('onclick') || node.getAttribute('tabindex') != null))) return true
      const hs = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null
      return hs?.cursor === 'pointer'
    }
    const st = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null
    return st?.pointerEvents === 'none' && inside(el, hit) && clickableAnc(hit)
  }
  if (action === 'scroll') {
    const dx = Number.isFinite(Number(args.dx)) ? Number(args.dx) : 0
    const dy = Number.isFinite(Number(args.dy)) ? Number(args.dy) : 600
    const view = el.ownerDocument?.defaultView || window
    const scrollable = (n) => {
      if (!n || n.nodeType !== 1) return false
      const canY = n.scrollHeight > n.clientHeight + 1
      const canX = n.scrollWidth > n.clientWidth + 1
      if (!canY && !canX) return false
      const st = view.getComputedStyle(n)
      if (!st || (st.overflowY === undefined && st.overflowX === undefined)) return n === el
      return (canY && /auto|scroll|overlay/.test(st.overflowY)) || (canX && /auto|scroll|overlay/.test(st.overflowX))
    }
    const parentOf = (n) => n.parentElement || (n.getRootNode && n.getRootNode().host) || null
    let target = el
    if (!scrollable(target)) {
      let cur = parentOf(el)
      while (cur && !scrollable(cur)) cur = parentOf(cur)
      target = cur || el.ownerDocument?.scrollingElement || el.ownerDocument?.documentElement || el
    }
    target.scrollBy({ left: dx, top: dy, behavior: 'instant' })
    return { scrollTop: Math.round(target.scrollTop), scrollHeight: target.scrollHeight }
  }
  if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') return 'disabled'
  if (action === 'focusedInput' || action === 'selectInputText') {
    let node = el
    for (let root = node.getRootNode(); node; root = node?.getRootNode()) {
      if (root.activeElement !== node) return { focused: false }
      node = root.host
    }
    if (el.readOnly || el.getAttribute('aria-readonly') === 'true') return { focused: false }
    const editable = el.isContentEditable || el.tagName === 'TEXTAREA' ||
      el.tagName === 'INPUT' && /^(text|search|email|tel|password|url|number)$/.test(el.type)
    if (!editable) return { focused: false }
    if (action === 'selectInputText') {
      if (el.isContentEditable) {
        const range = el.ownerDocument.createRange()
        range.selectNodeContents(el)
        const selection = el.getRootNode().getSelection?.() || el.ownerDocument.getSelection()
        selection.removeAllRanges()
        selection.addRange(range)
      } else el.select()
    }
    return { focused: true, sensitive: Boolean(store?.masked?.(el)) }
  }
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
  const wasSensitive = args.reportSensitive && store?.masked?.(el)
  let proto, value, option
  if (action === 'select') {
    if (el.tagName !== 'SELECT') return 'wrong'
    option = [...el.options].find(o => o.value === args.value) ||
      [...el.options].find(o => o.textContent.trim() === args.value)
    if (!option) return 'noOption'
    if (option.disabled || option.parentElement?.disabled) return 'disabled'
    proto = (el.ownerDocument.defaultView.HTMLSelectElement || HTMLSelectElement).prototype
    value = option.value
  } else {
    if (action !== 'fill' || el.readOnly || el.getAttribute('aria-readonly') === 'true') return 'wrong'
    if (el.tagName === 'TEXTAREA') proto = (el.ownerDocument.defaultView.HTMLTextAreaElement || HTMLTextAreaElement).prototype
    else if (el.tagName === 'INPUT' && /^(text|search|email|tel|password|url|number)$/.test(el.type)) proto = (el.ownerDocument.defaultView.HTMLInputElement || HTMLInputElement).prototype
    else return 'wrong'
    el.focus()
    if (!el.isConnected || el.getRootNode().activeElement !== el) return 'wrong'
    value = String(args.value ?? '')
  }
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value)
  const FieldEvent = el.ownerDocument.defaultView.Event || Event
  el.dispatchEvent(new FieldEvent('input', { bubbles: true, composed: true }))
  el.dispatchEvent(new FieldEvent('change', { bubbles: true }))
  await Promise.resolve()
  if (!el.isConnected || el.value !== value) return 'rejected'
  const result = option ? { value, label: option.textContent.trim() } : 'ok'
  return args.reportSensitive ? { result, sensitive: !option && Boolean(wasSensitive || store?.masked?.(el)) } : result
}

const tabSlots = new Map()

export async function focusedFrameInput(tabId, ref, documentId, selectText = false) {
  const entry = tabSlots.get(tabId)?.get(Math.floor(ref / 10000))
  if (!entry || entry.documentId !== documentId) return null
  const frame = await inDocument(tabId, entry, frameAction, [ref % 10000, selectText ? 'selectInputText' : 'focusedInput'])
  if (frame?.targetChanged) throw new Error('TARGET_CHANGED')
  return frame && typeof frame.focused === 'boolean' ? frame : frame === 'disabled' ? { focused: false } : null
}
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
    if (nextSlot * 10000 + 9999 >= AX_REF_BASE) throw new Error('Frame ref space exhausted')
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

function frameGate(tabId, op, timeoutMs, auto = false) {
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
      if (auto && matchesProtectedSite(href)) throw new Error('USER_DENIED_SENSITIVE')
      if (!isUrlAllowed(tabId, href)) {
        if (auto) throw new Error('USER_DENIED_SENSITIVE')
        await ensureUrlAllowed(tabId, href, { op })
      }
      if (S.paused) throw new Error(PAUSED_MSG)
      if (deadline !== Infinity) timeLeft(deadline)
    }
    if ([...urls].some(href => !isUrlAllowed(tabId, href))) throw new Error('USER_DENIED_SENSITIVE')
  }
}

async function collect({ tabId, paths, scope, query = '', mode, timeoutMs }, textOnly, { extraSecrets } = {}) {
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
  let mainSecrets = []
  let mainMetaRedactor = null
  let mainTextRedactor = null
  let mainSecretsFailed = false
  const mainFrame = frames.get('')
  const mainOrigin = mainFrame?.origin && mainFrame.origin !== 'null' ? mainFrame.origin : ''
  const cachedRecent = getRecentSecrets(tabId, mainOrigin)
  if (mainFrame) {
    const probedSecrets = await inDocument(tabId, frames.get(''), () => {
      // Self-contained JSON-only scripting call mirroring isSensitiveField (no function in executeScript args).
      const isMasked = (el) => {
        if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !el.isContentEditable) return false
        const st = (el.ownerDocument?.defaultView || window).getComputedStyle(el)
        const value = String(el.isContentEditable ? el.innerText || '' : el.value || '')
        const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null)
        const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null
        const getById = (id) => (root && typeof root.getElementById === 'function' && root.getElementById(id)) ||
          (doc && typeof doc.getElementById === 'function' && doc.getElementById(id)) || null
        const labelParts = []
        if (el.labels && el.labels.length) {
          for (const l of el.labels) labelParts.push((l && (l.innerText || l.textContent)) || '')
        } else {
          const id = el.id || (typeof el.getAttribute === 'function' ? el.getAttribute('id') || '' : '')
          const qRoot = (root && typeof root.querySelectorAll === 'function' ? root : null) ||
            (doc && typeof doc.querySelectorAll === 'function' ? doc : null)
          if (id && qRoot) {
            try {
              const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : String(id).replace(/["\\]/g, '\\$&')
              for (const l of qRoot.querySelectorAll(`label[for="${esc}"]`)) labelParts.push(l.innerText || l.textContent || '')
            } catch {}
          }
          const wrap = typeof el.closest === 'function' ? el.closest('label') : null
          if (wrap) labelParts.push(wrap.innerText || wrap.textContent || '')
        }
        const by = typeof el.getAttribute === 'function' ? el.getAttribute('aria-labelledby') || '' : ''
        if (by) {
          for (const refId of by.trim().split(/\s+/)) {
            const n = refId && getById(refId)
            if (n) labelParts.push(n.innerText || n.textContent || '')
          }
        }
        const ga = (attr) => (typeof el.getAttribute === 'function' ? el.getAttribute(attr) || '' : '')
        const fields = [
          ...['name', 'id', 'autocomplete', 'aria-label', 'placeholder', 'title'].map(ga),
          ...labelParts,
        ].join(' ')
        return ['password', 'tel'].includes(el.type) ||
          (st?.webkitTextSecurity && st.webkitTextSecurity !== 'none') ||
          (/^numeric$/i.test(ga('inputmode')) && !!value) ||
          /(?:^|[\s_-])pin(?:$|[\s_-])|otp|passcode|verif|2fa|mfa|sms[_-]?code|auth[_-]?code|cvv|cvc|card|secret|token|api[_-]?key|pwd|pass(?:word|wd)?|验证码|校验码|动态码|安全码|口令|密码|密钥|银行卡|卡号|令牌|парол|код\s*(?:подтвержд|доступа|безопасн|проверк)|смс[- ]?код|пин[- ]?код|секрет|токен|номер\s*карт/i.test(fields) ||
          /(?:^|\s)(?:one-time-code|cc-number|cc-csc)(?:\s|$)/i.test(fields) ||
          (/(?:^|[\s_-])code(?:$|[\s_-])/i.test(fields) && true) ||
          /(?:\d[\s-]?){11}\d/.test(value)
      }
      const out = new Set()
      const walk = (root) => {
        for (const el of root.querySelectorAll('*')) {
          if (out.size >= 50) return
          if (el.shadowRoot) walk(el.shadowRoot)
          if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
            try { if (el.contentDocument?.body) walk(el.contentDocument) } catch {}
          }
          if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !el.isContentEditable) continue
          if (!isMasked(el)) continue
          for (const v of [el.value, el.innerText, el.tagName === 'TEXTAREA' && el.defaultValue]) {
            const s = v ? String(v) : ''
            if (s.length >= 4) out.add(s.slice(0, 512))
          }
        }
      }
      walk(document)
      return [...out].sort((a, b) => b.length - a.length)
    }, []).catch(() => null)
    if (!Array.isArray(probedSecrets)) mainSecretsFailed = true
    else {
      mainSecrets = [...probedSecrets, ...cachedRecent]
      if (probedSecrets.length && mainOrigin) rememberSecrets(tabId, mainOrigin, probedSecrets)
      if (mainSecrets.length) {
        mainMetaRedactor = makeSecretRedactor(mainSecrets, 6)
        mainTextRedactor = makeSecretRedactor(mainSecrets, 4)
      }
    }
  }
  for (const f of ordered) {
    if (!f.frameId || f.href.startsWith('chrome-extension:')) continue
    const root = paths?.find(p => p.length <= f.path.length && p.every((n, i) => n === f.path[i]))
    if (paths ? !root : f.origin === frames.get('')?.origin) continue
    await allow(frames, f.path)
    const g = await loadGeometry(tabId, frames, f.path)
    if (!g) continue
    const path = root || f.path
    if (textOnly) {
      const res = await inDocument(tabId, f, scanPage, [null, 'frameText', '', {}])
      let text = typeof res === 'string' ? res : res?.text
      const originOnly = (() => { try { const o = new URL(f.href).origin; return o && o !== 'null' ? o : '' } catch { return '' } })()
      if (mainSecretsFailed) {
        if (originOnly) groups.push({ path, src: originOnly.slice(0, 120), text: '' })
        if (groups.length === 30) break
        continue
      }
      let src = typeof res === 'object' && res?.src ? res.src : f.href
      if (mainTextRedactor) {
        if (res?.srcTooLong) {
          src = originOnly
        } else {
          src = redactUrlWith(src, mainTextRedactor, f.href)
        }
        if (text != null) {
          text = mainTextRedactor(text)
          if (res?.textOverCap && text.length > 16000) text = text.slice(0, Math.min(text.length - 4096, 16000))
        }
      }
      if (text != null) groups.push({ path, src: src.slice(0, 120), text: text.slice(0, 16000) })
      if (groups.length === 30) break
      continue
    }
    if (mainSecretsFailed) continue
    const frameOpts = { ...(mode === 'page' && { mode }), swRedact: true, ...(extraSecrets && { deferRedaction: true }) }
    const data = await inDocument(tabId, f, scanPage, [null, scope || 'all', query, { clip: g.clip }, frameOpts])
    if (!data?.rows) continue
    let slot = [...slots].find(([, entry]) => entry.documentId === f.documentId)?.[0]
    if (!slot) slot = await reserveSlot()
    slots.set(slot, { frameId: f.frameId, documentId: f.documentId, href: f.href, origin: f.origin })
    const extra = extraSecrets && [...extraSecrets, ...(data.transientSecrets || [])]
    const red = extra ? makeSecretRedactor(extra, 1) : mainTextRedactor || (s => String(s ?? ''))
    const redUrl = (u) => {
      if (!extra && !mainTextRedactor && !mainMetaRedactor) return String(u ?? '')
      return redactUrlWith(u, red, f.href)
    }
    const rows = data.rows.map(row => {
      const ref = row.ref != null ? slot * 10000 + row.ref : undefined
      return formatRedactedRow({ ...row, ...(ref != null && { ref }) }, red, redUrl, mode, Boolean(extra?.length || mainTextRedactor))
    })
    groups.push({ path, rows, count: data.count, outside: data.outside, capped: data.capped })
  }
  return { groups }
}

// Baselines are scoped to a single active frame document and requesting session.
const FRAME_BASELINE_TTL = 120_000
async function observeFrame({ tabId, ref, token, refOwner, controlEpoch, lockOnly, discard, secretTokens, expectedOrigin, timeoutMs = 1800 }) {
  tabId = Number(tabId)
  if (discard) {
    const baseline = token && S.frameObservations.get(token)
    if (baseline && baseline.owner === refOwner && baseline.tabId === tabId) baseline.dispose()
    if (secretTokens?.length) consumeActionSecrets(secretTokens, refOwner, tabId)
    return { discarded: true }
  }
  if (lockOnly) return { controlEpoch: S.controlEpoch.get(tabId) || 0, releaseAllEpoch: S.releaseAllEpoch }
  const slot = Math.floor(ref / 10000)
  const entry = tabSlots.get(tabId)?.get(slot)
  const baseline = token && S.frameObservations.get(token)
  if (!entry || !Number.isSafeInteger(ref) || !(ref % 10000) || token &&
      (!baseline || baseline.owner !== refOwner || baseline.tabId !== tabId || baseline.slot !== slot ||
       baseline.entry.documentId !== entry.documentId || Date.now() >= baseline.expiresAt)) return { skipped: true }
  if (token) S.frameObservations.delete(token)
  const deadline = Date.now() + Math.min(timeoutMs, 1800)
  const attach = S.attachSeq.get(tabId)
  const epoch = S.controlEpoch.get(tabId) || 0
  const nav = S.mainNavGeneration.get(tabId) || 0
  const allEpoch = S.releaseAllEpoch
  const generation = S.frameGeneration.get(tabId), list = S.protectedListEpoch
  const checkRelease = () => {
    if (S.releasing.has(tabId) || S.releaseAllEpoch !== allEpoch || (S.controlEpoch.get(tabId) || 0) !== epoch ||
        Number.isInteger(controlEpoch) && controlEpoch !== epoch) throw new Error(RELEASED_MSG)
  }
  const guard = () => {
    checkRelease()
    timeLeft(deadline)
    const user = S.userTakeover.get(tabId)
    if (S.paused || !S.attached.has(tabId) || S.attachSeq.get(tabId) !== attach ||
        S.activeHandoff?.tabId === tabId || S.dialogs.has(tabId) || user && Date.now() - user.at <= 12000 ||
        (S.mainNavGeneration.get(tabId) || 0) !== nav || S.frameGeneration.get(tabId) !== generation ||
        S.protectedListEpoch !== list || tabSlots.get(tabId)?.get(slot) !== entry ||
        baseline && (baseline.attach !== attach || baseline.epoch !== epoch || baseline.nav !== nav ||
          baseline.allEpoch !== allEpoch || Date.now() >= baseline.expiresAt))
      throw new Error('Unverified frame')
  }
  const bounded = (fn) => { guard(); return within(fn(), timeLeft(deadline), 'Frame observation timed out') }
  const active = async () => {
    const [frame] = await bounded(() => inject(tabId, { frameIds: [entry.frameId] }, frameInfo, [null, true, null, true]))
    guard()
    if (frame?.documentId !== entry.documentId || !frame.result?.path?.length || frame.result.origin !== entry.origin || !frame.result.navigation)
      throw new Error('Unverified frame')
    return frame.result
  }
  let currentSecrets
  let saved = false
  try {
    const page = await bounded(() => pageAccess(tabId, { autoObserve: true, expectedOrigin: baseline?.origin || expectedOrigin }))
    if (page.reason || !page.committedSameOrigin) return { skipped: true }
    const hit = await active()
    if (baseline && (baseline.href !== hit.href || baseline.navigation !== hit.navigation ||
        baseline.path !== hit.path.join('.') || baseline.pageUrl !== page.committedUrl)) return { skipped: true }
    const allow = frameGate(tabId, 'frameObserve', timeLeft(deadline), true)
    await bounded(() => allow(new Map([[hit.path.join('.'), hit]]), hit.path, entry))
    const origin = originOf(page.committedUrl)
    const beforeSecrets = getRecentSecrets(tabId, origin)
    const observation = baseline?.observation || [...crypto.getRandomValues(new Uint32Array(2))]
    const data = await bounded(() => inDocument(tabId, entry, scanPage, [null, 'all', '', {}, {
      swRedact: true, observation, deferRedaction: true,
    }]))
    if (!Array.isArray(data?.rows) || data.capped || data.selfOrigin !== entry.origin) return { skipped: true }
    const current = await active()
    if (current.href !== hit.href || current.navigation !== hit.navigation || String(current.path) !== String(hit.path)) return { skipped: true }
    const after = await bounded(() => pageAccess(tabId, { autoObserve: true, expectedOrigin: origin }))
    guard()
    if (after.reason || after.committedUrl !== page.committedUrl) return { skipped: true }
    const inputSecrets = data.rows.map(row => row.raw?.st?.val).filter(value => typeof value === 'string' && sensitiveValue(value))
    const values = [...data.transientSecrets, ...inputSecrets]
    const secrets = new Set(values.flatMap(value => [value, value.replace(/\s+/g, ' ').trim()]).filter(Boolean))
    if ([...secrets].reduce((size, value) => size + value.length, 0) > 64_000) return { skipped: true }
    currentSecrets = protectSecrets([...secrets])
    const redact = makeSecretRedactor([...currentSecrets.rules, ...(baseline?.protectedValues.rules || []),
      ...beforeSecrets, ...getRecentSecrets(tabId, origin)], 1)
    const rows = new Map()
    const title = data.rawTitle?.tooLong ? '••••' : redact(data.rawTitle ?? data.title).slice(0, 100)
    if (title) rows.set('document-title', { line: '# ' + title })
    for (const row of data.rows) {
      const ref = row.ref == null ? undefined : slot * 10000 + row.ref
      const key = ref ?? row.key
      if (key === undefined) continue
      const line = formatRedactedRow({ ...row, ref }, redact, href => redactUrlWith(href, redact, hit.href), 'interactive', true).line
      const stamp = row.raw?.st?.valueStamp
      if (line) rows.set(key, { line, stamp })
    }
    if (!baseline) {
      const id = crypto.randomUUID()
      const dispose = () => {
        currentSecrets.erase()
        clearTimeout(timer)
        S.frameObservations.delete(id)
      }
      const timer = setTimeout(dispose, FRAME_BASELINE_TTL)
      timer.unref?.()
      S.frameObservations.set(id, { owner: refOwner, tabId, slot, entry, rows, origin, attach, epoch, nav, allEpoch,
        href: hit.href, navigation: hit.navigation, path: hit.path.join('.'), observation, pageUrl: page.committedUrl,
        expiresAt: Date.now() + FRAME_BASELINE_TTL, protectedValues: currentSecrets, dispose })
      saved = true
      while (S.frameObservations.size > 32) S.frameObservations.values().next().value.dispose()
      return { token: id, controlEpoch: epoch }
    }
    const previous = new Map(baseline.rows)
    const changes = []
    const safeOld = (key, line) => formatRedactedRow({ ref: typeof key === 'number' ? key : undefined, line }, redact, redact, 'interactive', true).line
    for (const [key, { line, stamp }] of rows) {
      const old = previous.get(key)
      if (!old) changes.push({ line: '[+] ' + line })
      else if (safeOld(key, old.line) !== line || old.stamp !== stamp) {
        changes.push({ line: '[~] ' + line, valueUpdated: line.includes('••••') && old.stamp !== stamp })
      }
      previous.delete(key)
    }
    for (const [key, { line }] of previous) changes.push({ line: '[-] ' + safeOld(key, line) })
    const output = []
    const updated = []
    let chars = 0
    for (const { line, valueUpdated } of changes) {
      if (output.length >= 20 || chars + line.length > 1800) break
      if (valueUpdated) updated.push(output.length)
      output.push(line)
      chars += line.length + 1
    }
    return { rows: output, updated, more: changes.length > output.length }
  } catch {
    checkRelease()
    return { skipped: true }
  } finally {
    if (!saved) currentSecrets?.erase()
    baseline?.dispose()
  }
}

async function act({ tabId, ref, timeoutMs, ...args }, action, { check, verifyDoc } = {}) {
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
  const apply = async (operation = action, options = args) => {
    if (tabSlots.get(tabId)?.get(slot) !== entry) return null
    check?.()
    const result = await inDocument(tabId, entry, frameAction, [ref % 10000, operation, options])
    if (result?.targetChanged) throw new Error('TARGET_CHANGED 目标内容已变化，请重新读取快照')
    return result
  }
  if (action !== 'locate') {
    const origin = originOf(frames.get('')?.href)
    // Confirm the frame still has the active document after the prompt.
    // Pin the write to its document ID to also cover the injection race.
    try {
      const [active] = await inject(tabId, { frameIds: [entry.frameId] }, frameInfo, [null, true])
      if (active?.documentId !== entry.documentId) return { gone: true }
    } catch (error) {
      if (/no frame|frame .*removed/i.test(error.message)) return { gone: true }
      throw error
    }
    if (verifyDoc) await verifyDoc()
    const result = await apply(action, action === 'fill' ? { ...args, reportSensitive: true } : args)
    check?.()
    if (action === 'fill' && (result?.sensitive || sensitiveValue(String(args.value ?? ''))) &&
        origin && entry.origin !== 'null') rememberSecrets(tabId, origin, [args.value])
    return result == null ? { gone: true } : { result: result?.result ?? result }
  }
  if (!args?.verifyHit && !args?.verifyPoint) {
    for (let depth = 0; depth < frame.path.length; depth++) {
      const parent = frames.get(frame.path.slice(0, depth).join('.'))
      if (!parent || !await inDocument(tabId, parent, frameInfo, [frame.path[depth]])) return { gone: true }
    }
  }
  const target = await apply()
  if (!target) return { gone: true }
  frames = await tree(tabId)
  if (frames.get(frame.path.join('.'))?.documentId !== frame.documentId) return { gone: true }
  await allow(frames, frame.path, entry)
  const vp = args?.verifyPoint
  if (vp && Number.isFinite(vp.x) && Number.isFinite(vp.y)) {
    // Atomically verify hit-test + live geometry and inverse-map at each ancestor layer in one call.
    let px = Number(vp.x), py = Number(vp.y)
    for (let i = 0; i < frame.path.length; i++) {
      const parent = frames.get(frame.path.slice(0, i).join('.'))
      const child = frame.path[i]
      if (!parent) return { gone: true, reason: 'moved' }
      const mapped = await inDocument(tabId, parent, frameInfo, [null, false, { child, x: px, y: py, map: true, expectedPath: frame.path.slice(0, i) }])
      if (!mapped?.ok || !Number.isFinite(mapped.x) || !Number.isFinite(mapped.y)) return { gone: true, reason: 'moved' }
      px = mapped.x
      py = mapped.y
    }
    const childHitOk = await apply('verifyPoint', { x: px, y: py, expectedPath: frame.path })
    if (!childHitOk) return { gone: true, reason: 'moved' }
    return { ...target, x: vp.x, y: vp.y, shadow: true, crossFrame: true, frameId: frame.frameId, documentId: frame.documentId }
  }
  const g = await loadGeometry(tabId, frames, frame.path)
  if (!g?.aligned) return { gone: true }
  const r = target.box
  const box = { x: g.x + r.x * g.sx, y: g.y + r.y * g.sy, width: r.width * g.sx, height: r.height * g.sy }
  const left = Math.max(r.x, g.clip.left), right = Math.min(r.x + r.width, g.clip.right)
  const top = Math.max(r.y, g.clip.top), bottom = Math.min(r.y + r.height, g.clip.bottom)
  if (right <= left || bottom <= top) return { gone: true }
  const localX = (left + right) / 2, localY = (top + bottom) / 2
  let x = localX, y = localY
  // Verify the exact clipped hit point inside the target child document before checking parent overlays.
  if (args?.verifyHit) {
    const childHitOk = await apply('verifyPoint', { x: localX, y: localY, expectedPath: frame.path })
    if (!childHitOk) return { gone: true }
  }
  // The iframe's center can be visible while an overlay covers the control.
  for (let i = frame.path.length - 1; i >= 0; i--) {
    const parent = frames.get(frame.path.slice(0, i).join('.'))
    const child = frame.path[i]
    const bounds = parent.children[child]
    x = bounds.x + x * bounds.sx
    y = bounds.y + y * bounds.sy
    if (!await inDocument(tabId, parent, frameInfo, [null, false, { child, x, y }])) return { gone: true }
  }
  return { ...target, box, x, y, shadow: true, crossFrame: true, frameId: frame.frameId, documentId: frame.documentId }
}

export function redactUrlWith(raw, redactFn, baseUrl, depth = 0) {
  const s = String(raw ?? '').replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '').replace(/[\t\n\r]+/g, '')
  if (!s) return ''
  const cleanRest = (u) => redactFn((u.pathname + u.search + u.hash).replace(/(?:%E2%80%A2){4}/gi, '••••'))
  const base = (() => {
    try {
      const b = new URL(baseUrl)
      if (b.origin && b.origin !== 'null') {
        new URL('//x.invalid/', b.href)
        return b.href
      }
    } catch {}
    return 'https://redact.invalid/'
  })()
  if (/^[/\\]{2}/.test(s)) {
    try {
      const u = new URL(s, base)
      if (u.origin && u.origin !== 'null' && u.hostname !== 'redact.invalid') {
        return '//' + u.host + cleanRest(u)
      }
    } catch {}
    return '••••'
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) {
    try {
      const u = new URL(s, base)
      if (u.protocol === 'blob:') {
        if (depth > 0) return '••••'
        const inner = redactUrlWith(u.pathname, redactFn, 'https://redact.invalid/', 1)
        return inner === '••••' ? '••••' : 'blob:' + inner
      }
      if (u.origin && u.origin !== 'null') {
        if (u.hostname === 'redact.invalid') return cleanRest(u)
        if (/^(?:https?|wss?|ftp):(?![/\\]{2})/i.test(s) && u.origin !== new URL(base).origin) {
          return (u.username || u.password) ? '••••' : redactFn(s)
        }
        return u.origin + cleanRest(u)
      }
      return (u.username || u.password) ? '••••' : redactFn(s)
    } catch {}
    return '••••'
  }
  return redactFn(s)
}

export function formatRedactedRow(row, red, redUrl, mode, hasSecrets) {
  const swCut = (s, n) => { const str = String(s ?? ''); return str.length > n ? str.slice(0, n - 1) + '…' : str }
  const swQ = (s) => JSON.stringify(String(s ?? ''))
  const safe = (v, isUrl = false) => {
    if (v && typeof v === 'object' && v.tooLong) return hasSecrets ? '••••' : ''
    return isUrl ? redUrl(v) : red(v)
  }
  const ref = row.ref
  let line
  if (row.raw) {
    const r = row.raw
    const prefix = typeof row.line === 'string' && /^\[[+~-]\] /.test(row.line) ? row.line.slice(0, 4) : ''
    if (r.kind === 'h') line = '#'.repeat(r.level) + ' ' + swCut(safe(r.title), 80)
    else if (r.kind === 't') line = swCut(safe(r.text), 120)
    else if (r.kind === 'iframe') line = '[iframe] ' + swCut(safe(r.val, r.isUrl !== false), 80) + (r.suffix || '')
    else {
      const st = r.st || {}
      let extra = ''
      if (st.selText !== undefined) extra = ' = ' + swQ(swCut(safe(st.selText), 40)) + '（' + st.optCount + ' 个选项）'
      else if (st.maskedVal) extra = ' = ••••'
      else if (st.val) extra = ' = ' + swQ(swCut(safe(st.val), 60))
      if (st.ph) extra += ' 提示' + swQ(swCut(safe(st.ph), 40))
      if (st.href) extra += ' → ' + swCut(safe(st.href, true), 70)
      if (st.out?.length) extra += ' (' + st.out.join('，') + ')'
      const name = r.name ? ' ' + swQ(swCut(safe(r.name), 80)) : ''
      line = '[' + ref + '] ' + red(r.role) + name + extra
    }
    if (mode === 'page') line = swCut(line, 120)
    if (prefix) line = prefix + line
  } else {
    const rawLine = row.line == null ? null : String(row.line)
    if (rawLine == null) line = null
    else {
      const diffPrefix = /^\[[+~-]\] /.test(rawLine) ? rawLine.slice(0, 4) : ''
      const body = diffPrefix ? rawLine.slice(4) : rawLine
      if (ref != null && body.startsWith('[') && body.includes(']')) line = diffPrefix + '[' + ref + ']' + red(body.slice(body.indexOf(']') + 1))
      else line = diffPrefix + red(body)
    }
  }
  return {
    ...(row.key && { key: row.key }),
    ...(ref != null && { ref }),
    ...(row.crossPath && { crossPath: row.crossPath }),
    ...(row.framePath && { framePath: row.framePath }),
    line,
  }
}

export function initFrames() {
  const ops = {
    frameSnapshot: (args, opts) => collect(args, false, opts),
    frameObserve: observeFrame,
    frameTexts: args => collect(args, true),
    frameLocate: args => act(args, 'locate'),
    frameScroll: args => act(args, 'scroll'),
    frameSetField: (args, opts) => act(args, ['focus', 'fill', 'check'].includes(args.action) ? args.action : 'invalid', opts),
    frameSelect: (args, opts) => act(args, 'select', opts),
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

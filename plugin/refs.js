/**
 * 元素编号：browser_read(what=snapshot) 给页面上能点 / 能填的元素编上号 [N]，
 * 之后 browser_click / browser_input / browser_screenshot 直接传 ref=N，不用猜 CSS 选择器。
 *
 * 编号怎么记：
 *   · 用 window.__dshSnap.refs 的 WeakRef 和 ids 的反向记录核对元素身份
 *   · 仅当 [data-dsh-ref="N"] 命中同一元素时，才把它当作动作的选择器
 *   · shadow root、同源 iframe 或属性被替换时，按元素的整页视口坐标定位
 *   · 跨站 iframe 由扩展在隔离世界维护编号；旧扩展保留框架提示
 *   · 同一个元素再快照沿用旧编号（模型手里的旧编号继续有效）；页面跳转后全部失效
 */

import { isSensitiveField, scanPage } from './vendor/extension/sw/frames.js'
import { frameField, isFrameRef, locateFrame, mergeFrameSnapshot, mergeFrameTexts } from './features/frames.js'
import { tt } from './i18n/index.js'

const ATTR = 'data-dsh-ref'

const SNAPSHOT_JS = (selector, scope, query) =>
  `(${scanPage})(${JSON.stringify(selector)}, ${JSON.stringify(scope)}, ${JSON.stringify(query)}, null)`

/** 在页面里跑：编号 → 元素。普通元素给选择器；shadow 里的给坐标（顺带滚进视口）。 */
const LOCATE_JS = (ref, wantPoint, expectedDocId) => `(async () => {
  const sel = ${JSON.stringify(`[${ATTR}="${ref}"]`)};
  const getRef = () => ${refElementJs(ref, expectedDocId)};
  const el = getRef();
  // 框架跳转过的话，旧元素还「连着」它那份已经作废的文档：defaultView 没了就算失效
  if (!el || !el.isConnected || !el.ownerDocument.defaultView) return { gone: true };
  const shadow = el.getRootNode() !== document || document.querySelector(sel) !== el;
  // 敏感输入不进入工具结果或光标名牌。
  const masked = (${isSensitiveField})(el, el.ownerDocument.defaultView.getComputedStyle(el));
  const out = { shadow, selector: shadow ? null : sel, tag: el.tagName.toLowerCase(),
    text: (masked ? '••••' : el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 60) };
  if (!${wantPoint ? 'true' : 'false'} && !shadow) return out;
  const point = await ${BOX_FN}(el);
  if (getRef() !== el) return { gone: true };
  if (!out.shadow && document.querySelector(sel) !== el) {
    out.shadow = true;
    out.selector = null;
  }
  return { ...out, ...point };
})()`

/**
 * 页内函数：滚进视口，给出中点和框（整页视口坐标）。后台标签页会暂停 rAF，所以定时器兜底（和扩展里 __dsh_point 同一个坑）。
 * 同源 iframe 里的元素：先由外到里把每层框架滚进视口，坐标再加上每层框架内容区在外层的位置（框 + 边框 + 内边距）。
 */
const BOX_FN = `(async (el) => {
  const frames = [];
  for (let w = el.ownerDocument.defaultView; w && w !== window && w.frameElement; w = w.parent) frames.push(w.frameElement);
  for (let i = frames.length - 1; i >= 0; i--) frames[i].scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  await new Promise((res) => { requestAnimationFrame(() => requestAnimationFrame(res)); setTimeout(res, 120); });
  const r = el.getBoundingClientRect();
  let left = r.left, top = r.top;
  for (const f of frames) {
    const fr = f.getBoundingClientRect();
    const fs = f.ownerDocument.defaultView.getComputedStyle(f);
    left += fr.left + f.clientLeft + (parseFloat(fs.paddingLeft) || 0);
    top += fr.top + f.clientTop + (parseFloat(fs.paddingTop) || 0);
  }
  return { x: Math.round(left + r.width / 2), y: Math.round(top + r.height / 2),
    box: { x: left, y: top, width: r.width, height: r.height } };
})`

/** 页内表达式：只信快照登记的元素，不从 DOM 属性反查编号。 */
export const refElementJs = (ref, expectedDocId) => `(() => {
  const number = ${Number(ref)};
  const state = window.__dshSnap;
  if (${expectedDocId !== undefined} && state?.documentId !== ${JSON.stringify(expectedDocId)}) return null;
  const el = state?.refs?.get(number)?.deref();
  if (!el || !el.isConnected || !el.ownerDocument.defaultView || state.ids?.get(el) !== number) return null;
  return el;
})()`

const tabDocs = new Map()
export const tabRefElementJs = (tabId, ref) => refElementJs(ref, tabDocs.get(tabId))

const goneError = (ref) => new Error(tt('err.refGone', { ref }))

/**
 * 拍快照：返回给模型看的文本。
 * @param call  与宿主通话的函数（index.js 的 call）
 */
const snapshotHistory = new Map()
const SNAPSHOT_CHARS = 8000

export async function snapshot(call, tabId, { selector, scope = 'all', diff = false, query = '', cursor = 0, limit = 300, maxItems } = {}) {
  const key = JSON.stringify([tabId, selector || '', scope, query.trim().toLowerCase()])
  const previous = snapshotHistory.get(key)
  const r = await call('eval', { tabId, expression: SNAPSHOT_JS(selector, scope, query.trim().toLowerCase()), userGesture: false })
  const v = r.value
  if (!v) throw new Error(tt('err.snapshotFailed'))
  if (v.error === 'scope') throw new Error(tt('err.noElement', { sel: selector }))

  await mergeFrameSnapshot(call, tabId, v, scope, query)

  tabDocs.delete(tabId)
  tabDocs.set(tabId, v.documentId)
  if (tabDocs.size > 256) tabDocs.delete(tabDocs.keys().next().value)

  const old = previous?.url === v.url && previous.documentId === v.documentId ? previous : null
  const lines = new Map(v.rows.filter(({ ref }) => ref !== undefined).map(({ ref, line }) => [ref, line]))
  let rows = v.rows.map(({ line }) => line)
  let mode = ''
  if (diff) {
    if (old && cursor > 0 && old.diffPage) {
      ({ rows, mode } = old.diffPage)
    } else if (old) {
      rows = []
      for (const [ref, line] of lines) {
        if (!old.lines.has(ref)) rows.push(`[+] ${line}`)
        else if (old.lines.get(ref) !== line) rows.push(`[~] ${line}`)
      }
      for (const [ref, line] of old.lines) if (!lines.has(ref)) rows.push(`[-] ${line}`)
      mode = tt('res.snap.diff', { count: rows.length })
    } else {
      mode = tt('res.snap.full')
    }
  }

  const head = [v.title, v.url, tt('res.snap.head', { count: v.count }), mode].filter(Boolean).join('\n')
  const page = []
  let chars = head.length
  const end = Math.min(rows.length, cursor + (maxItems ?? limit))
  for (let i = cursor; i < end; i++) {
    if (page.length && chars + rows[i].length + 1 > SNAPSHOT_CHARS) break
    page.push(rows[i])
    chars += rows[i].length + 1
  }
  const next = cursor + page.length
  snapshotHistory.delete(key)
  snapshotHistory.set(key, {
    url: v.url,
    documentId: v.documentId,
    lines: cursor > 0 && old ? old.lines : lines,
    diffPage: diff && next < rows.length ? { rows, mode } : null,
  })
  let cachedRows = [...snapshotHistory.values()].reduce((sum, entry) => sum + entry.lines.size + (entry.diffPage?.rows.length || 0), 0)
  for (const [view, entry] of snapshotHistory) {
    if (snapshotHistory.size === 1 || snapshotHistory.size <= 16 && cachedRows <= 60_000) break
    cachedRows -= entry.lines.size + (entry.diffPage?.rows.length || 0)
    snapshotHistory.delete(view)
  }
  const empty = diff && old ? tt('res.snap.noChanges') : tt('res.snap.nothing')
  let text = `${head}\n\n${page.join('\n') || empty}`
  if (next < rows.length) text += tt('res.snap.more', { more: rows.length - next, cursor: next })
  if (v.outside) text += tt('res.snap.outside', { count: v.outside })
  if (v.capped) text += tt('res.snap.scanCap')
  return text
}

/**
 * 编号 → 怎么操作它。
 * 普通元素：{ selector } —— 调用方照常走选择器那条路（wantPoint=true 时另给坐标）。
 * shadow DOM 里的：{ shadow: true, x, y } —— 调用方按坐标操作。
 */
export async function locate(call, tabId, ref, { wantPoint = false } = {}) {
  const n = Number(ref)
  if (!Number.isInteger(n) || n < 1) throw new Error(tt('err.refNotInt', { ref }))
  if (isFrameRef(n)) return locateFrame(call, tabId, n)
  const r = await call('eval', { tabId, expression: LOCATE_JS(n, wantPoint, tabDocs.get(tabId)), userGesture: false })
  const v = r.value
  if (!v || v.gone) throw goneError(n)
  return v
}

/**
 * 元素截图要的框：ref 或 selector 都行（shadow DOM 里的也行）。
 * 不走扩展的 shot(selector)：它取框只等 rAF，后台标签页里 rAF 是停的，会卡满 15 秒。
 */
export async function elementBox(call, tabId, { ref, selector }) {
  if (ref !== undefined && ref !== null) {
    const el = await locate(call, tabId, ref, { wantPoint: true })
    return el.box
  }
  const r = await call('eval', {
    tabId,
    expression: `(async () => {
      const el = document.querySelector(${JSON.stringify(selector)});
      return el ? (await ${BOX_FN}(el)).box : null;
    })()`,
    userGesture: false,
  })
  if (!r.value) throw new Error(tt('err.noElement', { sel: selector }))
  return r.value
}

/** 选择器无法定位时，直接聚焦快照记录的元素。 */
export async function focusShadow(call, tabId, ref) {
  if (isFrameRef(ref)) return frameField(call, tabId, 'frameSetField', { ref, action: 'focus' })
  const n = Number(ref)
  const r = await call('eval', {
    tabId,
    expression: `(() => {
      const el = ${tabRefElementJs(tabId, n)};
      if (!el) return null;
      el.focus();
      return el.getRootNode().activeElement === el;
    })()`,
  })
  if (r.value === null) throw goneError(n)
  if (!r.value) throw new Error(tt('err.refFocus', { n }))
}

/** shadow DOM / 框架里的下拉框：直接在页面里选（扩展的 select 只认 document.querySelector 找得到的）。 */
export async function selectInPage(call, tabId, ref, value) {
  if (isFrameRef(ref)) return frameField(call, tabId, 'frameSelect', { ref, value: String(value) })
  const n = Number(ref)
  const r = await call('eval', {
    tabId,
    expression: `(() => {
      const el = ${tabRefElementJs(tabId, n)};
      if (!el) return null;
      if (el.tagName !== 'SELECT') return { ok: false, why: ${JSON.stringify(tt('err.selectNotSelect'))} };
      const v = ${JSON.stringify(String(value))};
      const opts = [...el.options];
      if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') {
        return { ok: false, why: ${JSON.stringify(tt('err.fieldDisabled'))} };
      }
      const hit = opts.find((o) => o.value === v) || opts.find((o) => (o.textContent || '').trim() === v);
      if (hit?.disabled || hit?.parentElement?.disabled) return { ok: false, why: ${JSON.stringify(tt('err.fieldDisabled'))} };
      if (!hit) return { ok: false, why: ${JSON.stringify(tt('err.selectNoOption'))}, options: opts.map((o) => o.value).slice(0, 20) };
      el.value = hit.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, value: hit.value, label: (hit.textContent || '').trim() };
    })()`,
    userGesture: false,
  })
  const v = r.value
  if (v === null) throw goneError(n)
  if (!v.ok) {
    throw new Error(
      tt('err.selectFailed', {
        why: v.why,
        options: v.options ? tt('err.selectOptions', { options: v.options.join(', ') }) : '',
      }),
    )
  }
  return v
}

/** 按嵌套位置合并每个 iframe 的可见文字，旧版扩展保留跨站提示。 */
export async function frameTexts(call, tabId) {
  const r = await call('eval', {
    tabId,
    expression: `(() => {
      const out = [];
      const walk = (doc, depth, path) => {
        for (const f of doc.querySelectorAll('iframe, frame')) {
          const b = f.getBoundingClientRect();
          if (b.width < 2 || b.height < 2) continue;
          const src = (f.getAttribute('src') || f.getAttribute('title') || f.getAttribute('name') || '').slice(0, 120);
          const index = Array.prototype.indexOf.call(doc.defaultView.frames || [], f.contentWindow);
          const childPath = [...path, index];
          let d = null;
          try { d = f.contentDocument; } catch {}
          if (!d?.body || d.defaultView?.origin !== doc.defaultView.origin) { out.push({ src, cross: true, path: childPath }); continue; }
          out.push({ src, text: (d.body.innerText || '').trim() });
          if (depth < 4) walk(d, depth + 1, childPath);
        }
      };
      walk(document, 0, []);
      return out.slice(0, 30);
    })()`,
    userGesture: false,
  })
  const rows = Array.isArray(r.value) ? r.value : []
  return mergeFrameTexts(call, tabId, rows)
}

const elementFor = (tabId, { ref, selector }) => ref != null ? tabRefElementJs(tabId, ref)
  : selector ? `document.querySelector(${JSON.stringify(selector)})` : 'document.activeElement'

function missingTarget({ ref, selector }) {
  return ref != null ? goneError(ref) : new Error(tt('err.noElement', { sel: selector || tt('res.input.active') }))
}

export async function setField(call, tabId, args) {
  const { action, checked, value } = args
  if (action === 'select') return selectInPage(call, tabId, args.ref, value)
  if (isFrameRef(args.ref)) return frameField(call, tabId, 'frameSetField', args)
  const { value: result } = await call('eval', {
    tabId,
    userGesture: false,
    expression: `(async () => {
      const el = ${elementFor(tabId, args)};
      if (!el || !el.isConnected) return null;
      if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') return 'disabled';
      if (${action === 'check'}) {
        const desired = ${checked === true};
        const native = el.tagName === 'INPUT' && ['checkbox', 'radio'].includes(el.type);
        const custom = ['checkbox', 'switch', 'radio'].includes(el.getAttribute('role'));
        if (!native && !custom) return 'wrong';
        const state = () => native ? el.checked && !el.indeterminate : el.getAttribute('aria-checked') === 'true';
        const mixed = native ? el.indeterminate : el.getAttribute('aria-checked') === 'mixed';
        if (!mixed && state() === desired) return 'ok';
        if (native && el.type === 'radio' && !desired) return 'wrong';
        el.click();
        await Promise.resolve();
        return state() === desired && !(native && el.indeterminate) && el.getAttribute('aria-checked') !== 'mixed' ? 'ok' : 'rejected';
      }
      const view = el.ownerDocument.defaultView;
      if (el.isContentEditable) return 'wrong';
      const proto = el.tagName === 'TEXTAREA' ? view.HTMLTextAreaElement.prototype
        : el.tagName === 'INPUT' && ['text', 'search', 'password', 'email', 'tel', 'url', 'number'].includes(el.type)
          ? view.HTMLInputElement.prototype : null;
      if (!proto || el.readOnly || el.getAttribute('aria-readonly') === 'true') return 'wrong';
      el.focus();
      if (!el.isConnected) return null;
      if (el.getRootNode().activeElement !== el) return 'wrong';
      const value = ${JSON.stringify(String(value ?? ''))};
      el.select();
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
      el.dispatchEvent(new view.Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new view.Event('change', { bubbles: true }));
      await Promise.resolve();
      if (!el.isConnected) return null;
      if (el.value !== value) return 'rejected';
      return 'ok';
    })()`,
  })
  if (result == null) throw missingTarget(args)
  if (result === 'disabled') throw new Error(tt('err.fieldDisabled'))
  if (result === 'wrong') throw new Error(tt('err.fieldWrong'))
  if (result !== 'ok') throw new Error(tt('err.fieldRejected'))
}

export async function scrollElement(call, tabId, args) {
  const dx = Number.isFinite(Number(args.dx)) ? Number(args.dx) : 0
  const dy = Number.isFinite(Number(args.dy)) ? Number(args.dy) : 600
  if (args.ref != null && isFrameRef(args.ref)) {
    return frameField(call, tabId, 'frameScroll', { ref: args.ref, dx, dy })
  }
  const r = await call('eval', {
    tabId,
    userGesture: false,
    expression: `(() => {
      const el = ${elementFor(tabId, args)};
      if (!el) return null;
      const view = el.ownerDocument.defaultView || window;
      const scrollable = (n) => {
        if (!n || n.nodeType !== 1) return false;
        const canY = n.scrollHeight > n.clientHeight + 1;
        const canX = n.scrollWidth > n.clientWidth + 1;
        if (!canY && !canX) return false;
        const st = view.getComputedStyle(n);
        if (!st || (st.overflowY === undefined && st.overflowX === undefined)) return n === el;
        return (canY && /auto|scroll|overlay/.test(st.overflowY)) || (canX && /auto|scroll|overlay/.test(st.overflowX));
      };
      const parentOf = (n) => n.parentElement || (n.getRootNode && n.getRootNode().host) || null;
      let target = el;
      if (!scrollable(target)) {
        let cur = parentOf(el);
        while (cur && !scrollable(cur)) cur = parentOf(cur);
        target = cur || el.ownerDocument.scrollingElement || el.ownerDocument.documentElement || el;
      }
      target.scrollBy({ left: ${dx}, top: ${dy}, behavior: 'instant' });
      return { scrollTop: Math.round(target.scrollTop), scrollHeight: target.scrollHeight };
    })()`,
  })
  if (!r.value) throw missingTarget(args)
  return r.value
}

export async function readStructured(call, tabId, { what, selector, limit }) {
  const { value } = await call('eval', {
    tabId,
    userGesture: false,
    expression: `(() => {
      const root = ${selector ? `document.querySelector(${JSON.stringify(selector)})`
        : what === 'table' ? 'document.body' : "document.querySelector('main, [role=main]') || document.querySelector('article') || document.body"};
      if (!root) return null;
      const clean = (text) => String(text || '').replace(/\\s+/g, ' ').trim();
      const visible = (el) => {
        if (el.closest('script, style, noscript, template, [hidden], [aria-hidden=true]')) return false;
        const style = el.ownerDocument.defaultView.getComputedStyle(el);
        return style.visibility !== 'hidden' && (el.getClientRects().length > 0 || style.display === 'contents');
      };
      const max = ${Math.max(1, limit) + 1};
      let out = '';
      if (${what === 'table'}) {
        const tables = root.tagName === 'TABLE' ? [root] : root.querySelectorAll('table');
        for (const table of tables) {
          if (!visible(table)) continue;
          if (out) out += '\\n';
          for (const row of table.rows) {
            if (!visible(row)) continue;
            out += Array.from(row.cells, (cell) => clean(cell.innerText || cell.textContent)).join('\\t') + '\\n';
            if (out.length >= max) return out.slice(0, max);
          }
        }
        return out.replace(/\\n+$/, '');
      }
      const escape = (s) => s.replace(/[\\\\*_\`\\[\\]<>]/g, (char) => '\\\\' + char);
      const inline = (node) => {
        if (node.nodeType === 3) return escape(node.nodeValue.replace(/\\s+/g, ' '));
        if (node.nodeType !== 1 || !visible(node)) return '';
        if (node.tagName === 'BR') return ' ';
        const body = Array.from(node.childNodes, inline).join('');
        if (node.tagName !== 'A' || !body.trim() || !node.hasAttribute('href')) return body;
        try {
          const url = new URL(node.getAttribute('href'), node.baseURI);
          if (!['https:', 'http:', 'mailto:'].includes(url.protocol)) return body;
          return '[' + body.trim() + '](<' + url.href.replace(/>/g, '%3E') + '>)';
        } catch { return body; }
      };
      const append = (line) => { if (line && out.length < max) out += (out ? '\\n' : '') + line; };
      const walk = (el, depth = 0) => {
        if (out.length >= max || depth > 30 || !visible(el)) return;
        if (/^H[1-6]$/.test(el.tagName)) append('#'.repeat(Number(el.tagName[1])) + ' ' + clean(inline(el)) + '\\n');
        else if (['P', 'BLOCKQUOTE', 'A', 'PRE'].includes(el.tagName)) append(clean(inline(el)) + '\\n');
        else if (['OL', 'UL'].includes(el.tagName)) {
          let index = el.start || 1;
          for (const item of el.children) {
            if (out.length >= max) break;
            if (item.tagName !== 'LI' || !visible(item)) continue;
            const nodes = Array.from(item.childNodes);
            const text = clean(nodes.filter((node) => !['OL', 'UL'].includes(node.tagName)).map(inline).join(''));
            if (text) append('  '.repeat(depth) + (el.tagName === 'OL' ? index++ + '. ' : '- ') + text);
            for (const node of nodes) if (['OL', 'UL'].includes(node.tagName)) walk(node, depth + 1);
          }
          if (!depth && out) out += '\\n';
        } else {
          for (const child of el.children) walk(child, depth);
        }
      };
      walk(root);
      return (out.trim() || clean(inline(root))).slice(0, max);
    })()`,
  })
  if (value === null && selector) throw new Error(tt('err.noElement', { sel: selector }))
  return value || ''
}

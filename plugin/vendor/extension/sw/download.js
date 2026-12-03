import { ensure, evaluate, onCdpEvent } from './cdp.js'
import { isUrlAllowed } from './confirm.js'
import { clickPoint } from './cursor.js'
import { registerFetchConsumer } from './fetch-hub.js'
import { getOps } from './ops.js'
import { PAUSED_MSG, S } from './state.js'
import { checkPath, localHostname, sleep, timeLeft, within } from './util.js'

async function clickAndDownload({ tabId, selector, x, y, downloadDir, timeoutMs = 60000 }) {
  if (downloadDir !== undefined && downloadDir !== null) checkPath(downloadDir, true)
  if (!selector && ![x, y].every(Number.isFinite)) throw new Error('下载需要 selector 或坐标')
  const deadline = Date.now() + timeoutMs
  const id = Number(tabId)
  await within(ensure(id), timeLeft(deadline), '等待调试器超时')
  while (S.activeDownload) await within(S.activeDownload.cleaned, timeLeft(deadline), '等待下载超时')
  if (S.paused) throw new Error(PAUSED_MSG)
  let cleanup, interrupt, aborted = false
  const cleaned = new Promise(r => { cleanup = r })
  const interrupted = new Promise(r => { interrupt = () => { aborted = true; r() } })
  const check = () => {
    if (aborted || S.paused) throw new Error('下载已中止')
    return timeLeft(deadline)
  }
  const dlId = crypto.randomUUID()
  const MAX_FETCH_BYTES = 45 * 1024 * 1024
  const headerVal = (headers, name) => {
    const target = name.toLowerCase()
    const hit = (headers || []).find((h) => String(h.name || '').toLowerCase() === target)
    return hit ? String(hit.value || '') : ''
  }
  const isFileMime = (ct) => /^(application\/(pdf|zip|octet-stream|gzip|x-gzip|x-tar|msword|vnd\.|x-excel|x-msdownload)|text\/csv|audio\/|video\/|image\/)/i.test(String(ct || '').split(';')[0].trim())

  let unregisterFetch, stopTracking
  const redirects = new Map()
  const redirectKey = (src, kind, id) => JSON.stringify([src.sessionId, kind, id])
  function rememberRedirect(key, urls) {
    redirects.set(key, urls)
    if (redirects.size > 512) redirects.delete(redirects.keys().next().value)
  }
  let pageHost
  let pageUrl = ''
  let keepPageData = false
  let watchingClick = false
  let settled = false
  let resolveCapture, rejectCapture
  const captured = new Promise((res, rej) => { resolveCapture = res; rejectCapture = rej })
  captured.catch(() => {}) // A paused response may reject before the click command returns.
  const failCapture = (err) => { if (!settled) { settled = true; rejectCapture(err) } }

  const onPaused = (event, _stage, src) => {
    if (!watchingClick || settled) return
    const status = Number(event.responseStatusCode || 0)
    const networkKey = redirectKey(src, 'network', event.networkId)
    const previousKey = redirectKey(src, 'fetch', event.redirectedRequestId)
    const requestUrl = event.request?.url
    const urls = new Set([...(redirects.get(networkKey) || []), ...(redirects.get(previousKey) || []), requestUrl])
    if (status >= 300 && status < 400 && headerVal(event.responseHeaders, 'location')) {
      rememberRedirect(redirectKey(src, 'fetch', event.requestId), urls)
      if (event.networkId) rememberRedirect(networkKey, urls)
      return
    }
    const disp = headerVal(event.responseHeaders, 'content-disposition')
    const ctype = headerVal(event.responseHeaders, 'content-type')
    const clen = Number(headerVal(event.responseHeaders, 'content-length') || 0)
    const isAttachment = /^\s*attachment\b/i.test(disp)
    const isDoc = !event.resourceType || event.resourceType === 'Document'
    const want = status >= 200 && status < 300 && isDoc && (isAttachment || isFileMime(ctype))
    if (!want) return
    const denied = () => [...urls].some(url => !isUrlAllowed(id, url))
    const denial = () => new Error('USER_DENIED_SENSITIVE')
    const block = async finish => {
      try { await finish('Fetch.failRequest', { errorReason: 'BlockedByClient' }) }
      finally { rejectCapture(denial()) }
    }
    if (denied()) {
      settled = true
      return ({ finish }) => block(finish)
    }
    let url
    try { url = new URL(requestUrl) } catch {}
    const remoteIP = (event.networkId && S.netPending.get(id + '/' + event.networkId)?.remoteIP) || ''
    const privateRemote = remoteIP && localHostname(remoteIP) && (!pageHost || !localHostname(pageHost))
    if (!url || url.username || url.password || !['http:', 'https:'].includes(url.protocol) ||
        (localHostname(url.hostname) && url.hostname !== pageHost) || privateRemote) {
      failCapture(new Error('不允许抓取此来源的下载'))
      return
    }
    settled = true
    if (clen > MAX_FETCH_BYTES) {
      return async ({ finish }) => {
        try { await finish('Fetch.failRequest', { errorReason: 'Aborted' }) }
        finally { rejectCapture(new Error('文件超过点击直抓上限（45MB）')) }
      }
    }
    return async ({ getResponseBody, finish, signal }) => {
      if (denied()) return block(finish)
      let result
      try {
        const res = await getResponseBody()
        signal.throwIfAborted()
        if (denied()) throw denial()
        const body = String((res && res.body) || '')
        const base64Encoded = !!(res && res.base64Encoded)
        const totalBytes = base64Encoded ? Math.floor(body.length * 3 / 4) - (body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0)
          : new TextEncoder().encode(body).byteLength
        if (totalBytes > MAX_FETCH_BYTES) throw new Error('文件超过点击直抓上限（45MB）')
        result = {
          source: 'fetch',
          url: (event.request && event.request.url) || '',
          pageUrl,
          remoteIP,
          type: ctype,
          disposition: disp,
          suggestedFilename: '',
          body,
          base64Encoded,
          totalBytes,
        }
      } catch (e) {
        rejectCapture(e)
      } finally {
        if (!signal.aborted) await finish('Fetch.failRequest', { errorReason: 'Aborted' }).catch(() => {})
      }
      if (result) resolveCapture(result)
    }
  }

  const HOOK_JS = `(() => {
    if (window.__dshClickDlCleanup) try { window.__dshClickDlCleanup(true); } catch {}
    const id = ${JSON.stringify(dlId)};
    const state = { id, status: 'idle', url: '', filename: '', type: '', size: 0, error: '' };
    window.__dshClickDl = state;
    const origClick = HTMLAnchorElement.prototype.click;
    const origDispatch = EventTarget.prototype.dispatchEvent;
    const origRevoke = URL.revokeObjectURL;
    const deferred = [];
    const captureUrl = (url, filename) => {
      if (state.status !== 'idle') return false;
      state.status = 'loading';
      state.url = url;
      state.filename = filename || '';
      (async () => {
        try {
          state.ctl = new AbortController();
          const r = await fetch(url, { signal: state.ctl.signal });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const ab = await r.arrayBuffer();
          if (state.ctl.signal.aborted) return;
          const buf = new Uint8Array(ab);
          (window.__dshDl || (window.__dshDl = Object.create(null)))[id] = {
            buf, size: buf.byteLength, type: r.headers.get('content-type') || '', ctl: { abort() {} },
          };
          state.type = r.headers.get('content-type') || '';
          state.size = buf.byteLength;
          state.status = 'done';
        } catch (e) {
          state.error = String((e && e.message) || e);
          state.status = 'error';
        } finally {
          for (const u of deferred.splice(0)) try { origRevoke.call(URL, u); } catch {}
        }
      })();
      return true;
    };
    URL.revokeObjectURL = function (u) {
      if (state.status === 'loading' && u === state.url) { deferred.push(u); return; }
      return origRevoke.call(this, u);
    };
    HTMLAnchorElement.prototype.click = function () {
      const href = String(this.getAttribute('href') || this.href || '');
      if (/^(blob|data):/i.test(href) && captureUrl(href, this.getAttribute('download') || '')) return;
      return origClick.apply(this, arguments);
    };
    EventTarget.prototype.dispatchEvent = function (ev) {
      if (this instanceof HTMLAnchorElement && ev && ev.type === 'click' &&
          /^(blob|data):/i.test(this.href) && captureUrl(this.href, this.download)) return false;
      return origDispatch.apply(this, arguments);
    };
    const onClick = (ev) => {
      const a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
      if (!a) return;
      const href = String(a.getAttribute('href') || a.href || '');
      if (/^(blob|data):/i.test(href) && captureUrl(href, a.getAttribute('download') || '')) {
        ev.preventDefault();
        ev.stopPropagation();
      }
    };
    document.addEventListener('click', onClick, true);
    window.__dshClickDlCleanup = (dropData) => {
      state.ctl?.abort();
      if (dropData && window.__dshDl) delete window.__dshDl[id];
      delete window.__dshClickDl;
      EventTarget.prototype.dispatchEvent = origDispatch;
      HTMLAnchorElement.prototype.click = origClick;
      URL.revokeObjectURL = origRevoke;
      document.removeEventListener('click', onClick, true);
      for (const u of deferred.splice(0)) try { origRevoke.call(URL, u); } catch {}
      delete window.__dshClickDlCleanup;
    };
    return true;
  })()`

  let pageHooked = false
  S.activeDownload = { tabId: id, cleaned, interrupt }
  try {
    const page = new URL((await within(chrome.tabs.get(id), check(), '读取下载来源超时')).url)
    pageUrl = page.href
    pageHost = ['http:', 'https:'].includes(page.protocol) ? page.hostname : null
    stopTracking = onCdpEvent((src, method, event) => {
      if (src.tabId !== id || !watchingClick || settled || method !== 'Network.requestWillBeSent' || !event.redirectResponse?.url) return
      const key = redirectKey(src, 'network', event.requestId)
      rememberRedirect(key, new Set([...(redirects.get(key) || []), event.redirectResponse.url]))
    })
    unregisterFetch = registerFetchConsumer(id, {
      id: dlId, priority: 10, patterns: [{ requestStage: 'Response' }], onPaused, timeoutMs: check(),
    })
    await within(unregisterFetch.ready, check(), 'Fetch setup timed out')
    try { await evaluate(id, HOOK_JS, false, Math.min(5000, check())); pageHooked = true } catch {}
    check()
    watchingClick = true
    if (selector) await getOps().clickEl({ tabId: id, selector }, { deadline, check })
    else await clickPoint(id, x, y, { deadline, check })

    let downloadStarted = false
    const pollPage = (async () => {
      if (!pageHooked) return new Promise(() => {})
      const startLimit = Date.now() + Math.min(15000, check())
      while (!settled && !aborted && !S.paused) {
        let st = null
        try { st = await evaluate(id, 'window.__dshClickDl || null', false, Math.min(3000, check())) } catch { return new Promise(() => {}) }
        if (st && st.id === dlId) {
          if (st.status === 'loading') downloadStarted = true
          if (st.status === 'done') {
            return { source: 'page', dlId, url: st.url, type: st.type, suggestedFilename: st.filename, size: st.size }
          }
          if (st.status === 'error') throw new Error(st.error || '页面导出读取失败')
        }
        if (!downloadStarted && Date.now() >= startLimit) throw new Error('等待下载开始超时')
        await sleep(120)
      }
      return new Promise(() => {})
    })()

    const startGuard = new Promise((_, rej) => {
      const ms = Math.min(15000, check())
      const t = setTimeout(() => { if (!settled && !downloadStarted) rej(new Error('等待下载开始超时')) }, ms)
      captured.then(() => clearTimeout(t), () => clearTimeout(t))
      pollPage.then(() => clearTimeout(t), () => clearTimeout(t))
      interrupted.then(() => clearTimeout(t))
    })

    const result = await within(
      Promise.race([captured, pollPage, startGuard, interrupted.then(() => { throw new Error('下载已中止') })]),
      Math.min(timeoutMs, check()),
      '等待下载完成超时',
    )
    check()
    keepPageData = result.source === 'page'
    return result
  } finally {
    settled = true
    stopTracking?.()
    try {
      if (unregisterFetch) await within(unregisterFetch(), 2000, '关闭拦截超时')
    } catch {}
    try {
      await within(chrome.scripting.executeScript({ target: { tabId: id }, world: 'MAIN', injectImmediately: true,
        args: [dlId, !keepPageData], func: (id, dropData) => {
          if (window.__dshClickDl?.id === id) window.__dshClickDlCleanup?.(dropData)
        } }), 1500, '清理下载超时')
    } catch {}
    S.activeDownload = null
    cleanup()
  }
}

export {
  clickAndDownload,
}

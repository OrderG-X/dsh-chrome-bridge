import { evaluate, send } from './cdp.js'
import { closedShadowRows } from './closed-shadow.js'
import { getOps } from './ops.js'
import { formatRedactedRow, isSensitiveField, redactUrlWith, scanPage } from './frames.js'
import { clearRecentSecrets, getRecentSecrets, hashUrl, isOpaqueOrigin, makeSecretRedactor, originOf, pageAccess } from './page-access.js'
import { clearClosedSecretsUnverified, consumeActionSecrets, getActionSecrets, hasUnverifiedClosedSecrets } from './recent-secrets.js'
import { S } from './state.js'
import { areAllFramesAllowed, hasProtectedSites } from './confirm.js'
import { RELEASED_MSG } from './cursor.js'
import { timeLeft } from './util.js'

function rowKeys(rows) {
  const seen = new Map()
  return rows.map(row => {
    const key = row.ref != null ? 'ref:' + row.ref : row.key || JSON.stringify([row.framePath, row.crossPath, row.line])
    const n = seen.get(key) || 0
    seen.set(key, n + 1)
    return key + ':' + n
  })
}

function diffRows(previous, next, keysForRows = rowKeys) {
  const oldKeys = keysForRows(previous), keys = keysForRows(next)
  const old = new Map(oldKeys.map((key, i) => [key, previous[i]]))
  const current = new Set(keys)
  const surviving = oldKeys.filter(key => current.has(key))
  let index = 0
  const out = []
  for (const [i, key] of keys.entries()) {
    const row = next[i], prior = old.get(key)
    const moved = prior && surviving[index++] !== key
    if (!prior || moved || row.line !== prior.line) out.push({ ...row, line: (prior ? '[~] ' : '[+] ') + (row.line || '') })
    old.delete(key)
  }
  for (const row of old.values()) out.push({ ...(row.raw && { raw: row.raw }), ref: row.ref, line: '[-] ' + (row.line || '') })
  return out
}

function sliceRows(rows, args, cursor) {
  const limit = Math.min(2000, Math.max(1, Math.trunc(args.limit) || 300))
  const maxChars = Math.min(65536, Math.max(1, Math.trunc(args.maxChars) || 8000))
  const maxLine = args.mode === 'page' ? Math.min(120, maxChars) : maxChars
  const page = []
  let chars = 0
  for (const row of rows.slice(cursor, cursor + limit)) {
    const length = Math.min(maxLine, (row.line || '').length) + Number(page.length > 0)
    if (page.length && chars + length > maxChars) break
    page.push({ ...(row.ref !== undefined && { ref: row.ref }), ...(row.crossPath && { crossPath: row.crossPath }), ...(row.framePath && { framePath: row.framePath }), ...(args.swRedact && row.raw && { raw: row.raw }),
      ...(!args.autoObserve && row.axCandidate && { axCandidate: true }),
      line: row.line == null ? null : row.line.slice(0, maxLine) })
    chars += length
  }
  const nextCursor = cursor + page.length, more = Math.max(0, rows.length - nextCursor)
  return { page, more, nextCursor }
}

// Serialized once per document. Scans stay local, including the baseline for diffs.
function installScanner(scan, rowKeys, diffRows, sliceRows, maskField) {
  const cache = new Map()
  window.__dshScan = { version: 5, read(args, cached = false) {
    const { selector, scope = 'all', query = '', mode = 'interactive', diff, autoObserve } = args
    const cursor = Math.max(0, Math.trunc(args.cursor) || 0)
    const key = JSON.stringify([args.snapshotNamespace || '', selector || '', scope, query, mode])
    const swKey = Boolean(args.swRedact)
    let state = cache.get(key)
    const switchingToSwRedact = Boolean(swKey && state && !state.swKey)
    if (!state || (!cursor && !cached) || switchingToSwRedact) {
      const next = scan(selector, scope, query, null, { mode, maskField, axNames: true, ...(swKey ? { swRedact: true } : {}) })
      if (next.error) return next
      if (!state || switchingToSwRedact || state.url !== next.url || state.documentId !== next.documentId) {
        state = { snapshotId: crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'), revision: 0, rows: [], previous: null }
      }
      const changed = !state.revision || state.swKey !== swKey || state.title !== next.title || state.count !== next.count ||
        state.outside !== next.outside || state.capped !== next.capped || state.canvasHint !== next.canvasHint || state.rows.length !== next.rows.length ||
        next.rows.some((r, i) => r.line !== state.rows[i].line || r.ref !== state.rows[i].ref || r.axCandidate !== state.rows[i].axCandidate || String(r.crossPath) !== String(state.rows[i].crossPath))
      if (changed) {
        state.previous = { revision: state.revision, rows: state.rows }
        Object.assign(state, next, { swKey, revision: state.revision + 1, paths: next.rows.filter(r => r.crossPath).map(r => r.crossPath) })
      }
      cache.delete(key)
      cache.set(key, state)
      if (cache.size > 8) cache.delete(cache.keys().next().value)
    }
    let rows = state.rows, diffMode = 'full'
    if (diff && cursor && state.diffPage) {
      rows = state.diffPage.rows
      diffMode = state.diffPage.mode
    } else if (diff && args.prevSnapshotId === state.snapshotId) {
      if (args.prevRevision === state.revision) { rows = []; diffMode = 'unchanged' }
      else if (args.prevRevision === state.previous?.revision) { rows = diffRows(state.previous.rows, rows, rowKeys); diffMode = 'diff' }
    }
    const { page, more, nextCursor } = sliceRows(rows, args, cursor)
    if (!cursor) state.diffPage = diff && more ? { rows, mode: diffMode } : null
    const { snapshotId, revision, documentId, url, title, count, outside, capped, canvasHint, selfOrigin, rawTitle, rawUrl } = state
    return { snapshotId, revision, documentId, url, title, count, outside, capped, canvasHint, diffMode, selfOrigin,
      ...(swKey && { rawTitle, rawUrl }),
      paths: !autoObserve ? state.paths : undefined, unchanged: diffMode === 'unchanged', lines: page.map(r => r.line).filter(Boolean),
      ...((!autoObserve || swKey) && { rows: page }),
      nextCursor, more, totalRows: rows.length }
  } }
}

export async function snapshotScan({ tabId, timeoutMs = 15000, controlEpoch, ...args }) {
  const id = Number(tabId), deadline = Date.now() + timeoutMs
  const auto = args.autoObserve === true
  const closed = !auto && args.source === 'ax'
  const refOwner = args.refOwner
  delete args.refOwner
  // Keep the owner in the worker. Only the opaque namespace is needed by page-world pagination.
  if (closed) args.snapshotNamespace = (args.snapshotNamespace || '') + ':closed-shadow'

  const startEpoch = Number.isInteger(controlEpoch) ? controlEpoch : (S.controlEpoch.get(id) || 0)
  const startReleaseAll = S.releaseAllEpoch
  const skip = info => ({ skipped: true, reason: info.reason, url: info.url || '', title: info.title || '' })
  const released = () => S.paused || S.releasing.has(id) || S.releaseAllEpoch !== startReleaseAll || (S.controlEpoch.get(id) || 0) !== startEpoch || (auto && !S.attached.has(id))
  if (auto && released()) return skip({ reason: 'detached' })
  const guard = () => { if (released()) throw new Error(RELEASED_MSG) }
  const access = { autoObserve: auto, expectedOrigin: args.expectedOrigin }
  const page = await pageAccess(id, access)
  if (page.reason) {
    if (auto) return skip(page)
    throw new Error(page.reason === 'protected' ? 'USER_DENIED_SENSITIVE' : page.reason)
  }
  if (auto && released()) return skip({ reason: 'detached' })
  const origin = originOf(page.url)
  const opaque = isOpaqueOrigin(origin)
  const unverified = () => ({
    url: origin, title: '', lines: [], count: 0, diffMode: 'full',
    closedShadowStatus: 'unavailable', ...(!auto && { rows: [] }),
  })
  if (!closed && hasUnverifiedClosedSecrets(id, origin)) {
    guard()
    return unverified()
  }
  const recent = getRecentSecrets(id, origin)
  const tokenRules = getActionSecrets(args.secretTokens, refOwner, id, origin)
  if (args.secretTokens?.length && tokenRules === null) {
    consumeActionSecrets(args.secretTokens, refOwner, id)
    guard()
    return auto ? skip({ reason: 'unverified' }) : unverified()
  }
  const defer = closed || recent.some(rule => rule.minimum === 1) || tokenRules.length > 0
  // Never pass cached secrets into any page world; request untrimmed raw fields and redact in SW.
  const scanArgs = recent.length || defer ? { ...args, swRedact: true } : args
  const check = opaque ? `location.href === ${JSON.stringify(page.url)}` : `location.origin === ${JSON.stringify(origin)}`
  const read = `window.__dshScan.read(${JSON.stringify(scanArgs)})`
  const miss = 'DSH_SCANNER_MISSING'
  let result
  try {
    if (defer) {
      // Combine the two sets before formatting, so a shorter DOM secret cannot
      // mask only part of a closed secret. Raw rows stay out of both caches.
      result = await evaluate(id, `${check} && (${scanPage})(${JSON.stringify(args.selector ?? null)},
        ${JSON.stringify(args.scope ?? 'all')}, ${JSON.stringify(args.query ?? '')}, null,
        { mode: ${JSON.stringify(args.mode ?? 'interactive')}, maskField: ${isSensitiveField}, swRedact: true, axNames: true, deferRedaction: true })`, false, timeLeft(deadline), guard)
      if (result?.documentId) {
        result.paths = result.rows.filter(row => row.crossPath).map(row => row.crossPath)
        result.snapshotId = JSON.stringify([id, result.documentId,
          hashUrl(JSON.stringify([result.url, args.snapshotNamespace, args.selector, args.scope, args.query, args.mode, auto]))])
      }
    } else {
      result = await evaluate(id, `${check} && (window.__dshScan?.version === 5 ? ${read} : '${miss}')`, false, timeLeft(deadline), guard)
    }
    if (!defer && result === miss) {
      result = await evaluate(id, `${check} && ((${installScanner})(${scanPage}, ${rowKeys}, ${diffRows}, ${sliceRows}, ${isSensitiveField}), ${read})`, false, timeLeft(deadline), guard)
    }
    const extraFrames = !auto && (result?.paths?.length || S.frameSnapshots.has(result?.snapshotId)) && getOps().frameSnapshot
    if (result?.snapshotId && (extraFrames || defer)) {
      const scanClosed = closed ? async () => {
        if (opaque || isOpaqueOrigin(result.selfOrigin)) return { rows: [], status: 'unavailable' }
        // A selector or frame scan can take time. Re-check access before issuing any shadow CDP command.
        const current = await pageAccess(id, { expectedOrigin: origin })
        if (current.reason || !current.committedSameOrigin || current.committedUrl !== page.committedUrl)
          throw new Error(current.reason === 'protected' ? 'USER_DENIED_SENSITIVE' : '页面已变化')
        return closedShadowRows(id, { ...args, refOwner }, result, current, deadline, guard)
      } : undefined
      result = await withFrames(id, scanArgs, result, check, deadline, guard, scanClosed, refOwner, defer, tokenRules)
    }
  } catch (error) {
    if (args.secretTokens?.length) consumeActionSecrets(args.secretTokens, refOwner, id)
    if (auto && released()) return skip({ reason: 'detached' })
    throw error
  }
  if (result) delete result.paths
  if (auto && released()) return skip({ reason: 'detached' })
  const genBeforeAfter = S.frameGeneration.get(id)
  const after = await pageAccess(id, { ...access, expectedOrigin: origin, ...(opaque ? { expectedUrl: page.url } : {}) })
  if (!after.reason && hasProtectedSites() && genBeforeAfter !== S.frameGeneration.get(id)) {
    if (!await areAllFramesAllowed(id, auto)) {
      after.reason = 'protected'
      after.url = originOf(after.url)
      after.title = ''
    }
  }
  if (after.reason || result === false) {
    if (auto) return skip(after.reason ? after : { ...after, title: '', reason: 'origin_changed' })
    throw new Error(after.reason === 'protected' ? 'USER_DENIED_SENSITIVE' : '页面已变化')
  }
  const selfOrigin = typeof result?.selfOrigin === 'string' ? result.selfOrigin : ''
  const sandboxedOpaque = result && typeof result === 'object' && 'selfOrigin' in result && isOpaqueOrigin(selfOrigin)
  if (sandboxedOpaque) {
    clearRecentSecrets(id)
    clearClosedSecretsUnverified(id)
  }
  const postRecent = sandboxedOpaque ? [] : [...new Set([...recent, ...getRecentSecrets(id, origin)])]
  if (result && typeof result === 'object') {
    if (!auto && !defer && !sandboxedOpaque && !opaque) {
      await addAxNames(id, result, args, check, deadline, guard, postRecent)
      guard()
    } else for (const row of result.rows || []) delete row.axCandidate
    if (!closed && hasUnverifiedClosedSecrets(id, origin, result.documentId)) return unverified()
    if (postRecent.length && !defer) {
      const redactText = makeSecretRedactor(postRecent, 4)
      const redactMeta = makeSecretRedactor(postRecent, 6)
      const redactUrl = (u) => redactUrlWith(u, redactText, page.url)
      if (result.rawUrl !== undefined) result.url = (result.rawUrl && result.rawUrl.tooLong) ? origin : redactUrl(result.rawUrl)
      else if (typeof result.url === 'string') result.url = redactUrl(result.url)
      if (result.rawTitle !== undefined) result.title = (result.rawTitle && result.rawTitle.tooLong) ? '••••' : redactMeta(result.rawTitle)
      else if (typeof result.title === 'string') result.title = redactMeta(result.title)
      if (Array.isArray(result.rows)) {
        result.rows = result.rows.map(r => r ? formatRedactedRow(r, redactText, redactUrl, args.mode, true) : r)
        result.lines = result.rows.map(r => r?.line).filter(Boolean)
      } else if (Array.isArray(result.lines)) {
        result.lines = result.lines.map(redactText)
      }
    } else if (Array.isArray(result.rows)) {
      result.rows = result.rows.map(r => {
        if (!r || !r.raw) return r
        const { raw: _raw, ...rest } = r
        return rest
      })
    }
    delete result.rawTitle
    delete result.rawUrl
    delete result.selfOrigin
    if (auto) delete result.rows
  }
  if (args.secretTokens?.length) consumeActionSecrets(args.secretTokens, refOwner, id)
  return result
}

// Work only on unnamed refs in the returned page. The DOM cache and automatic observations stay local.
async function addAxNames(id, result, args, originCheck, deadline, guard, recent, shadowRedact) {
  const candidates = (result.rows || []).filter(row => row.axCandidate).slice(0, 15)
  for (const row of result.rows || []) delete row.axCandidate
  if (!candidates.length) return
  const budget = Math.min(deadline, Date.now() + 800)
  const nav = S.mainNavGeneration.get(id), frame = S.frameGeneration.get(id)
  const list = S.protectedListEpoch, attached = S.attachSeq.get(id)
  const check = () => {
    guard()
    if (!S.attached.has(id) || S.attachSeq.get(id) !== attached || S.mainNavGeneration.get(id) !== nav ||
        hasProtectedSites() && S.frameGeneration.get(id) !== frame ||
        S.protectedListEpoch !== list) throw new Error('页面已变化')
  }
  const isControlError = (err) => err && (err.message === RELEASED_MSG || err.message === '页面已变化' || err.message === 'USER_DENIED_SENSITIVE')
  const releaseCheck = () => {
    if (!S.attached.has(id) || S.attachSeq.get(id) !== attached) throw new Error('detached')
  }
  const docCheck = `${originCheck} && window.__dshSnap?.documentId === ${JSON.stringify(result.documentId)}`
  const objectGroup = 'dsh-snapshot-ax-' + crypto.randomUUID()
  let usedGroup = false
  try {
    // Redact both current sensitive fields and recent secrets in the worker before truncating the AX name.
    const secrets = shadowRedact ? [] : await evaluate(id, `${docCheck} ? (${scanPage})(null, 'axSecrets', '', null, { maskField: ${isSensitiveField} }) : null`, false, timeLeft(budget), check)
    if (!Array.isArray(secrets)) return
    const redactText = shadowRedact || makeSecretRedactor([...secrets, ...recent], 4)
    const found = []
    for (const row of candidates) {
      check()
      if (Date.now() >= budget) break
      try {
        const object = await send(id, 'Runtime.evaluate', {
          expression: `(() => {
            if (!(${docCheck})) return null;
            const ref = ${JSON.stringify(row.ref)}, state = window.__dshSnap, el = state.refs.get(ref)?.deref();
            return el?.isConnected && state.ids.get(el) === ref && state.matches(ref, el) ? el : null;
          })()`, objectGroup, silent: true,
        }, timeLeft(budget), check)
        const objectId = object?.result?.objectId
        if (!objectId || object.exceptionDetails) continue
        usedGroup = true
        const { node } = await send(id, 'DOM.describeNode', { objectId }, timeLeft(budget), check)
        if (!node?.backendNodeId) continue
        const { nodes } = await send(id, 'Accessibility.getPartialAXTree', {
          backendNodeId: node.backendNodeId, fetchRelatives: false,
        }, timeLeft(budget), check)
        const value = nodes?.find(item => item.backendDOMNodeId === node.backendNodeId && !item.ignored)?.name?.value
        if (typeof value !== 'string') continue
        const name = redactText(value).replace(/\s+/g, ' ').trim()
        if (name) found.push([row, name])
      } catch (err) {
        if (isControlError(err)) throw err
      }
    }
    check()
    for (const [row, name] of found) {
      if (row.raw) row.raw = { ...row.raw, name }
      const label = JSON.stringify(name.length > 80 ? name.slice(0, 79) + '…' : name)
      row.line = row.line.replace(/^(?:\[\+\]|\[~\])?\s*\[\d+\] \S+/, prefix => `${prefix} ${label}`)
      row.line = row.line.slice(0, args.mode === 'page' ? 120 : 65536)
    }
    result.lines = result.rows.map(row => row.line).filter(Boolean)
  } catch (err) {
    if (isControlError(err)) throw err
  } finally {
    if (usedGroup) await send(id, 'Runtime.releaseObjectGroup', { objectGroup }, Math.min(100, Math.max(1, deadline - Date.now())), releaseCheck).catch(() => {})
  }
}

// Keep cross-origin content exclusively in the worker. Only the main document's rows
// are cached in its page world. Unresolved crossPath markers keep the legacy merge contract.
async function withFrames(id, args, main, check, deadline, guard, scanClosed, refOwner, defer, tokenRules = []) {
  const key = scanClosed ? JSON.stringify([main.snapshotId, refOwner]) : main.snapshotId
  let state = S.frameSnapshots.get(key)
  const cursor = Math.max(0, Math.trunc(args.cursor) || 0)
  if (!state || !cursor) {
    let mainRows = defer ? main.rows : state?.mainRows
    if (!defer && (!mainRows || state.mainRevision !== main.revision)) {
      mainRows = []
      let offset = 0
      do {
        const pageArgs = { ...args, diff: false, limit: 2000, maxChars: 65536, cursor: offset }
        const data = await evaluate(id, `${check} && window.__dshScan?.read(${JSON.stringify(pageArgs)}, true)`, false, timeLeft(deadline), guard)
        if (data?.snapshotId !== main.snapshotId || data.revision !== main.revision) throw new Error('快照已变化，请重试')
        mainRows.push(...data.rows)
        offset = data.more ? data.nextCursor : 0
      } while (offset)
    }
    const shadow = await scanClosed?.()
    const incomplete = scanClosed && !shadow?.complete
    if (incomplete) {
      mainRows = []
      state = undefined
    }
    const combined = defer && [...(shadow?.secrets || []), ...(main.transientSecrets || []), ...getRecentSecrets(id, main.selfOrigin), ...tokenRules]
    const redact = combined && makeSecretRedactor(combined, 1)
    if (defer && !args.autoObserve && !incomplete && !isOpaqueOrigin(main.selfOrigin)) {
      await addAxNames(id, main, args, check, deadline, guard, [], redact)
    }
    const groups = !args.autoObserve && !incomplete && main.paths?.length && getOps().frameSnapshot ? (await getOps().frameSnapshot({ tabId: id, mode: args.mode, scope: args.scope, query: args.query,
      paths: main.paths, timeoutMs: timeLeft(deadline) }, { extraSecrets: combined || undefined })).groups : []
    const paths = new Map()
    let count = main.count, outside = main.outside, capped = main.capped
    for (const group of groups) {
      const path = group.path.join('.')
      if (!paths.has(path)) paths.set(path, [])
      paths.get(path).push(...group.rows.map(row => ({ ...row, framePath: group.path })))
      count += group.count
      outside += group.outside
      capped ||= group.capped
    }
    let redactRow = row => row
    if (defer) {
      const redactUrl = url => redactUrlWith(url, redact, main.url)
      redactRow = row => formatRedactedRow(row, redact, redactUrl, args.mode, combined.length > 0)
      if (state && combined.length) {
        // Treat any newly discovered value as sensitive in removed rows too.
        state.rows = state.rows.map(redactRow)
        if (state.previous) state.previous.rows = state.previous.rows.map(redactRow)
      }
      main = { ...main,
        title: incomplete ? '' : main.rawTitle?.tooLong ? '••••' : redact(main.rawTitle ?? main.title),
        url: incomplete || main.rawUrl?.tooLong ? originOf(main.url) : redactUrl(main.rawUrl ?? main.url),
      }
      delete main.rawTitle
      delete main.rawUrl
    }
    let rows = mainRows.flatMap(row => paths.get(row.crossPath?.join('.')) || [redactRow(row)])
    rows.push(...(shadow?.rows || []))
    count = (incomplete ? 0 : count) + (shadow?.rows.length || 0)
    if (defer && args.query) {
      rows = rows.filter(row => row.line?.toLowerCase().includes(args.query))
      count = rows.filter(row => row.ref != null).length
    }
    const changed = !state || state.closedShadowStatus !== shadow?.status || state.mainRevision !== main.revision ||
      defer && (state.title !== main.title || state.url !== main.url) || state.count !== count ||
      state.outside !== outside || state.capped !== capped || state.rows.length !== rows.length ||
      rows.some((r, i) => r.ref !== state.rows[i].ref || r.line !== state.rows[i].line || String(r.framePath) !== String(state.rows[i].framePath))
    if (changed) {
      // A worker restart or eviction creates a new baseline, so an old revision can never match.
      state = { tabId: id, snapshotId: state?.snapshotId || crypto.randomUUID(), rows,
        ...(!defer && { mainRows }), mainRevision: main.revision, count, outside, capped,
        ...(defer && { title: main.title, url: main.url }),
        revision: (state?.revision || 0) + 1, previous: state && { revision: state.revision, rows: state.rows } }
    }
    state.closedShadowStatus = shadow?.status
    S.frameSnapshots.delete(key)
    S.frameSnapshots.set(key, state)
    if (S.frameSnapshots.size > 4) S.frameSnapshots.delete(S.frameSnapshots.keys().next().value)
    state.page = state.rows
    state.mode = 'full'
    if (args.diff && args.prevSnapshotId === state.snapshotId) {
      if (args.prevRevision === state.revision) { state.page = []; state.mode = 'unchanged' }
      else if (state.previous && args.prevRevision === state.previous.revision) {
        state.page = diffRows(state.previous.rows, state.rows)
        state.mode = 'diff'
      }
    }
  }
  const { page, nextCursor, more } = sliceRows(state.page, args, cursor)
  const { rawTitle, rawUrl, transientSecrets, ...metadata } = main
  return { ...metadata, ...(defer ? { title: state.title, url: state.url } : { rawTitle, rawUrl }),
    rows: page, lines: page.map(r => r.line).filter(Boolean), count: state.count,
    outside: state.outside, capped: state.capped, snapshotId: state.snapshotId, revision: state.revision, diffMode: state.mode,
    unchanged: state.mode === 'unchanged', more, nextCursor, totalRows: state.page.length, closedShadowStatus: state.closedShadowStatus }
}

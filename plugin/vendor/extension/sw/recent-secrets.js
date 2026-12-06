import { S } from './state.js'

const TTL_MS = 15_000
const MAX_CLOSED_CHARS = 64_000
const encoder = new TextEncoder()

// Each matcher owns a one-time pad and compares against input without ever
// reconstructing the stored string. The cache can only invoke the matcher.
function protect(text) {
  const pad = new Uint16Array(text.length)
  for (let i = 0; i < pad.length; i += 32768) crypto.getRandomValues(pad.subarray(i, i + 32768))
  const cipher = pad.map((bits, i) => bits ^ text.charCodeAt(i))
  let active = true, refs = 1
  return {
    get active() { return active },
    retain() {
      if (!active) return false
      refs++
      return true
    },
    match(input, offset, from, length, ignoreHexCase = false) {
      if (!active || offset + length > input.length) return false
      for (let i = 0; i < length; i++) {
        let code = input.charCodeAt(offset + i)
        if (ignoreHexCase && code >= 97 && code <= 102) code -= 32
        if ((pad[from + i] ^ code) !== cipher[from + i]) return false
      }
      return true
    },
    erase() {
      if (!active) return
      if (--refs > 0) return
      active = false
      pad.fill(0)
      cipher.fill(0)
    },
  }
}

function matcher(value, minimum, expiresAt = Infinity) {
  let characters = ''
  const parts = [...value].map(ch => {
    const encoded = /^[a-z0-9]$/i.test(ch) ? '' : [...encoder.encode(ch)]
      .map(byte => '%' + byte.toString(16).padStart(2, '0').toUpperCase()).join('')
    const offset = characters.length
    characters += ch + encoded
    return { offset, length: ch.length, encodedLength: encoded.length, space: ch === ' ' }
  })
  const protectedChars = protect(characters)
  characters = ''
  const match = (input, start, encoded) => {
    if (!protectedChars.active) return 0
    let end = start
    for (const part of parts) {
      if (encoded && part.encodedLength && protectedChars.match(input, end, part.offset + part.length, part.encodedLength, true)) end += part.encodedLength
      else if (part.space && encoded && input[end] === '+') end++
      else if (protectedChars.match(input, end, part.offset, part.length)) end += part.length
      else return 0
    }
    return end - start
  }
  return Object.freeze({
    length: value.length, minimum, expiresAt,
    get expired() { return !protectedChars.active || Date.now() >= expiresAt },
    retain: protectedChars.retain,
    erase: protectedChars.erase,
    equals: input => Date.now() < expiresAt && input.length > 0 && match(input, 0, false) === input.length,
    redact(input) {
      if (!protectedChars.active || Date.now() >= expiresAt) return input
      let out = '', start = 0
      const last = input.length - parts.length
      for (let i = 0; i <= last; i++) {
        const length = Math.max(match(input, i, true), match(input, i, false))
        if (!length) continue
        out += input.slice(start, i) + '••••'
        start = i + length
        i = start - 1
      }
      return start ? out + input.slice(start) : input
    },
  })
}

export function protectSecrets(values) {
  const variants = values.flatMap(value => [value, value.replace(/\s+/g, ' ').trim()]).filter(Boolean)
  const rules = [...new Set(variants)].map(value => matcher(value, 1))
  return { rules, erase() {
    for (const rule of rules) rule.erase()
    rules.length = 0
  } }
}

export function clearRecentSecrets(tabId) {
  const id = Number(tabId)
  const entry = S.recentSecrets.get(id)
  if (!entry) return
  clearTimeout(entry.timer)
  for (const value of entry.values) value.erase()
  entry.values.clear()
  S.recentSecrets.delete(id)
}

function scheduleCleanup(id, entry) {
  clearTimeout(entry.timer)
  entry.timer = undefined
  let next = Infinity
  for (const rule of entry.values) next = Math.min(next, rule.expiresAt)
  if (next === Infinity) return clearRecentSecrets(id)
  entry.timer = setTimeout(() => {
    if (S.recentSecrets.get(id) === entry) prune(id, entry, true)
  }, Math.max(1, next - Date.now()))
  entry.timer.unref?.()
}

function prune(id, entry, fromTimer = false) {
  const now = Date.now()
  let changed = false
  for (const rule of entry.values) {
    if (rule.expiresAt > now) continue
    rule.erase()
    entry.values.delete(rule)
    changed = true
  }
  if (changed || fromTimer) scheduleCleanup(id, entry)
  return S.recentSecrets.get(id)
}

function recentEntry(id, origin) {
  if (!origin || origin === 'null') return
  const entry = S.recentSecrets.get(id)
  if (!entry) return
  if (entry.origin !== origin) return clearRecentSecrets(id)
  return prune(id, entry)
}

export function markClosedSecretsUnverified(tabId, origin, docId) {
  if (!origin || origin === 'null') return
  const id = Number(tabId)
  S.unverifiedClosedDocs.set(id, { origin, docId: docId || null })
}

export function clearClosedSecretsUnverified(tabId, onlyOrigin) {
  const id = Number(tabId)
  if (onlyOrigin !== undefined) {
    const entry = S.unverifiedClosedDocs.get(id)
    if (!entry || entry.origin === onlyOrigin) return
  }
  S.unverifiedClosedDocs.delete(id)
}

export function hasUnverifiedClosedSecrets(tabId, origin, docId) {
  if (!origin || origin === 'null') return false
  const id = Number(tabId)
  const entry = S.unverifiedClosedDocs.get(id)
  if (!entry) return false
  if (entry.origin !== origin) {
    S.unverifiedClosedDocs.delete(id)
    return false
  }
  if (docId && entry.docId && entry.docId !== docId) {
    S.unverifiedClosedDocs.delete(id)
    return false
  }
  return true
}

export function retainRecentSecrets(tabId, origin, maxMinimum = 1) {
  const retained = []
  for (const rule of getRecentSecrets(tabId, origin)) {
    if (rule.minimum > maxMinimum) continue
    if (rule.retain?.()) retained.push(rule)
  }
  return retained
}

export function holdActionSecrets(tabId, owner, origin, rules) {
  if (!origin || origin === 'null' || !rules?.length) return undefined
  const retained = []
  for (const rule of rules) if (rule?.retain?.()) retained.push(rule)
  if (!retained.length) return undefined
  const id = Number(tabId)
  const token = crypto.randomUUID()
  const dispose = () => {
    clearTimeout(timer)
    if (!S.actionSecrets.delete(token)) return
    for (const rule of retained) rule.erase()
    retained.length = 0
  }
  const timer = setTimeout(dispose, TTL_MS)
  timer.unref?.()
  S.actionSecrets.set(token, { owner, tabId: id, origin, rules: retained, timer, dispose })
  while (S.actionSecrets.size > 32) S.actionSecrets.values().next().value.dispose()
  return token
}

export function getActionSecrets(tokens, owner, tabId, origin, { retain = false } = {}) {
  if (!Array.isArray(tokens) || !tokens.length) return []
  if (!origin || origin === 'null') return null
  const id = Number(tabId)
  const out = []
  for (const token of tokens) {
    const entry = S.actionSecrets.get(token)
    if (!entry || entry.owner !== owner || entry.tabId !== id || entry.origin !== origin || !entry.rules.length) {
      if (retain) for (const rule of out) rule.erase()
      return null
    }
    for (const rule of entry.rules) {
      if (rule.expired || (retain && !rule.retain?.())) {
        if (retain) for (const r of out) r.erase()
        return null
      }
      out.push(rule)
    }
  }
  return out
}

export function consumeActionSecrets(tokens, owner, tabId) {
  if (!Array.isArray(tokens) || !tokens.length) return
  const id = Number(tabId)
  for (const token of tokens) {
    const entry = S.actionSecrets.get(token)
    if (entry && entry.owner === owner && entry.tabId === id) entry.dispose()
  }
}

export function clearActionSecrets(tabId) {
  const id = Number(tabId)
  for (const entry of [...S.actionSecrets.values()]) {
    if (entry.tabId === id) entry.dispose()
  }
}

export function rememberSecrets(tabId, origin, secrets, minimum = 4) {
  const id = Number(tabId)
  if (!origin || origin === 'null') { clearRecentSecrets(id); return false }
  if (!secrets?.length) return true
  const entry = recentEntry(id, origin) || { origin, values: new Set() }
  const { values } = entry
  const expiresAt = Date.now() + TTL_MS
  const ordinary = [...values].filter(rule => rule.minimum !== 1)
  let closedChars = [...values].reduce((sum, rule) => sum + (rule.minimum === 1 ? rule.length : 0), 0)
  let allStored = true
  for (const raw of secrets) {
    if (typeof raw !== 'string' || raw.length < minimum) continue
    const value = raw.slice(0, minimum === 1 ? 16384 : 512)
    const existing = [...values].find(rule => rule.length === value.length && rule.equals(value))
    const policy = Math.min(minimum, existing?.minimum ?? minimum)
    const newClosedChars = policy === 1 && existing?.minimum !== 1 ? value.length : 0
    if (closedChars + newClosedChars > MAX_CLOSED_CHARS) {
      allStored = false
      continue
    }
    if (existing?.minimum === policy && existing.expiresAt === expiresAt) continue
    if (existing) {
      existing.erase()
      values.delete(existing)
      if (existing.minimum !== 1) ordinary.splice(ordinary.indexOf(existing), 1)
    } else if (minimum !== 1 && ordinary.length >= 50) {
      const index = ordinary.findIndex(rule => rule.minimum >= minimum)
      if (index < 0) continue
      const [evicted] = ordinary.splice(index, 1)
      evicted.erase()
      values.delete(evicted)
    }
    // Only an explicitly observed value receives a new deadline.
    const rule = matcher(value, policy, expiresAt)
    values.add(rule)
    if (policy === 1) closedChars += newClosedChars
    else ordinary.push(rule)
  }
  if (!values.size) return allStored
  S.recentSecrets.set(id, entry)
  scheduleCleanup(id, entry)
  return allStored
}

export function getRecentSecrets(tabId, origin) {
  const entry = recentEntry(Number(tabId), origin)
  return entry ? [...entry.values] : []
}

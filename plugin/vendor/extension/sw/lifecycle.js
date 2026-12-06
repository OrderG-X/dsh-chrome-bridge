import { S } from './state.js'

export function waitPhase(wait) {
  if (wait === true) return 'load'
  if (wait === false) return 'none'
  if (!['none', 'dom', 'load', 'idle'].includes(wait)) throw new Error('Invalid lifecycle wait')
  return wait
}

// Subscribe before navigating. CDP may deliver events before Page.navigate's reply.
export function watchLifecycle(id, phase, deadline) {
  const entries = S.loadWaiters.get(id) || new Set()
  const buffered = []
  const priorLoader = S.mainDocuments.get(id)?.loaderId || null
  let bound, latestRebind, done, resolve, timer, stable, idlePoll, dom = false, loaded = false, loadAt = 0, postLoadIdle = false
  const promise = new Promise(r => { resolve = r })
  function finish(value) {
    if (done) return
    done = true
    clearTimeout(timer)
    clearTimeout(stable)
    clearInterval(idlePoll)
    entries.delete(entry)
    if (!entries.size) S.loadWaiters.delete(id)
    resolve(value)
  }
  function hasPendingNetwork() {
    return [...S.netPending.values()].some(r => r.tabId === id && !['EventSource', 'WebSocket'].includes(r.type))
  }
  function isNetworkQuiet() {
    return !hasPendingNetwork() && Date.now() - Math.max(S.netChanged.get(id) || 0, loadAt) >= 500
  }
  function observe(name, frameId, loaderId) {
    if (done) return
    if (!bound) {
      if (buffered.length < 256) buffered.push([name, frameId, loaderId])
      return
    }
    if ((bound.frameId && frameId !== bound.frameId) || (bound.loaderId && loaderId !== bound.loaderId)) return
    if (name === 'networkIdle' && loaded) postLoadIdle = true
    if (name === 'DOMContentLoaded') dom = true
    if (name === 'load') { dom = true; if (!loaded) { loaded = true; loadAt = Date.now(); postLoadIdle = false } }
    if (phase === 'load') { if (loaded) finish(true); return }
    if (phase === 'idle') {
      if (!loaded) return
      if (!hasPendingNetwork() && (postLoadIdle || isNetworkQuiet())) { finish(true); return }
      if (!idlePoll) {
        idlePoll = setInterval(() => {
          if (!hasPendingNetwork() && (postLoadIdle || isNetworkQuiet())) finish(true)
        }, 50)
      }
      return
    }
    if (!dom) return
    if (!stable) stable = setTimeout(() => finish(true), Math.min(150, Math.max(0, deadline - Date.now())))
  }
  function rebind(frameId, loaderId) {
    if (done || !frameId || !loaderId) return
    if (priorLoader && loaderId === priorLoader) return
    if (!bound) { latestRebind = { frameId, loaderId }; return }
    if (frameId !== bound.frameId || loaderId === bound.loaderId) return
    bound = { frameId, loaderId }
    dom = false
    loaded = false
    loadAt = 0
    postLoadIdle = false
    clearTimeout(stable)
    stable = null
    clearInterval(idlePoll)
    idlePoll = null
  }
  const entry = { finish, observe, rebind }
  entries.add(entry)
  S.loadWaiters.set(id, entries)
  timer = setTimeout(() => finish(phase === 'dom' && dom), Math.max(0, deadline - Date.now()))
  return { finish, promise, bind(frame) {
    bound = latestRebind && latestRebind.frameId === frame.frameId ? latestRebind : frame
    latestRebind = null
    for (const args of buffered) observe(...args)
    buffered.length = 0
  } }
}

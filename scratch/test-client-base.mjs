#!/usr/bin/env node
/**
 * 设置页前端（plugin/client.js）子路径基址回归测试（无浏览器依赖）：
 *   node scratch/test-client-base.mjs
 *
 * 覆盖：
 *   1. 子路径反代 document.baseURI = http://nas.test:5666/app/Harness/dsh/ 时，
 *      GET 与 POST 请求均以 /app/Harness/dsh/dsh-chrome-bridge/panel 开头（非完整 URL）；
 *   2. index.html 结尾推导出所在目录路径；
 *   3. 根路径 http://nas.test:5666/ 下与改造前逐字一致（/dsh-chrome-bridge/panel）；
 *   4. 双斜杠开头（//evil.example/dsh/、///）折叠为单斜杠，绝不变成协议相对 URL；
 *   5. about:blank、无 document、桌面版 dsh-app://app/ 均退回 '/'；
 *   6. 每次用例结束后清理定时器并还原全局变量。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientSrc = fs.readFileSync(path.join(ROOT, 'plugin/client.js'), 'utf8')

const GLOBAL_KEYS = ['window', 'document', 'fetch']
function saveGlobals() {
  return GLOBAL_KEYS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])
}
function restoreGlobals(saved) {
  for (const [k, desc] of saved) {
    if (desc) Object.defineProperty(globalThis, k, desc)
    else delete globalThis[k]
  }
}
function setGlobal(k, v) {
  Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
}

/** 极简 React：只支撑 client.js 挂载 Summary / Page 并按 deps 触发 useEffect + 点击按钮 */
function createFakeReact() {
  const slots = []
  let idx = 0
  let dirty = false
  let effects = []
  let mountedTree = null
  let renderFn = null
  const depsChanged = (a, b) => !a || !b || a.length !== b.length || a.some((x, i) => !Object.is(x, b[i]))
  const slot = (init) => {
    const i = idx++
    if (!(i in slots)) slots[i] = init()
    return slots[i]
  }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(init) {
      const s = slot(() => ({ v: typeof init === 'function' ? init() : init }))
      if (!s.set) {
        s.set = (v) => {
          const next = typeof v === 'function' ? v(s.v) : v
          if (!Object.is(next, s.v)) {
            s.v = next
            dirty = true
          }
        }
      }
      return [s.v, s.set]
    },
    useEffect(fn, deps) {
      const s = slot(() => ({ ran: false, deps: undefined, cleanup: null }))
      if (!s.ran || !deps || depsChanged(s.deps, deps)) {
        s.ran = true
        s.deps = deps
        effects.push(() => {
          if (s.cleanup) s.cleanup()
          const c = fn()
          s.cleanup = typeof c === 'function' ? c : null
        })
      }
    },
  }
  const renderTree = (el) => {
    if (!el || typeof el !== 'object') return el
    if (Array.isArray(el)) return el.map(renderTree)
    if (typeof el.type === 'function') return renderTree(el.type({ ...el.props, children: el.children }))
    return { ...el, children: el.children.map(renderTree) }
  }
  const commit = () => {
    for (let n = 0; n < 20; n++) {
      dirty = false
      idx = 0
      mountedTree = renderTree(renderFn())
      for (const fx of effects.splice(0)) fx()
      if (!dirty) return mountedTree
    }
    throw new Error('render loop')
  }
  return {
    React,
    mount(Comp, props) {
      renderFn = () => Comp(props)
      commit()
      return {
        get tree() { return mountedTree },
        async flush(n = 6) {
          for (let i = 0; i < n; i++) {
            await new Promise((r) => setImmediate(r))
            if (dirty) commit()
          }
          return mountedTree
        },
        unmount() {
          for (const s of slots) {
            if (s && s.cleanup) {
              s.cleanup()
              s.cleanup = null
            }
          }
        },
      }
    },
  }
}

const textOf = (n) => (typeof n === 'string' ? n : Array.isArray(n) ? n.map(textOf).join('') : n && typeof n === 'object' ? textOf(n.children) : '')

function findNode(n, pred) {
  if (!n || typeof n !== 'object') return null
  if (Array.isArray(n)) {
    for (const c of n) {
      const r = findNode(c, pred)
      if (r) return r
    }
    return null
  }
  if (pred(n)) return n
  return findNode(n.children, pred)
}

async function runWithBase({ baseURI, noDocument = false, state = null, triggerPost = false }) {
  const saved = saveGlobals()
  const requests = []
  let mounted = null
  try {
    const fake = createFakeReact()
    let loaded = null
    setGlobal('window', {
      __ModuleLoader__: {
        load({ factory }) {
          loaded = factory((id) => (id === 'react' ? fake.React : null))
        },
      },
    })
    if (noDocument) {
      delete globalThis.document
    } else {
      setGlobal('document', {
        baseURI,
        visibilityState: 'visible',
        querySelector: () => ({}),
        createElement: () => ({ dataset: {} }),
        head: { appendChild() {} },
        addEventListener() {},
        removeEventListener() {},
      })
    }
    const payload = state || {
      plugin: '2.2.0',
      platform: 'darwin',
      connected: true,
      paused: false,
      showCursor: true,
      ownWindow: true,
      attachedCount: 1,
      tabs: [],
    }
    setGlobal('fetch', (url, init = {}) => {
      requests.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) })
    })

    new Function(clientSrc)()
    assert.ok(loaded && typeof loaded.apply === 'function', 'client.js 应通过 __ModuleLoader__ 导出 apply')

    const slots = []
    loaded.apply({
      slots: { register: (opts, C) => { slots.push({ opts, C }); return () => {} } },
      effect: (fn) => fn(),
    })
    const bundle = slots.find((s) => s.opts.name === 'plugins.bundle.config')
    assert.ok(bundle, '应注册 plugins.bundle.config')

    mounted = fake.mount(bundle.C, { view: 'page' })
    await mounted.flush()

    if (triggerPost) {
      const btn = findNode(mounted.tree, (n) => n.type === 'button' && textOf(n) === '全部放开')
      assert.ok(btn, '应渲染「全部放开」按钮以触发 POST 请求')
      btn.props.onClick()
      await mounted.flush()
    }
    return requests
  } finally {
    if (mounted) mounted.unmount()
    restoreGlobals(saved)
  }
}

let passed = 0
async function testCase(name, fn) {
  await fn()
  passed++
  console.log(`✓ ${name}`)
}

const beforeDesc = saveGlobals()

await testCase('子路径反代：GET 与 POST 均以 /app/Harness/dsh/dsh-chrome-bridge/panel 开头且非完整 URL', async () => {
  const reqs = await runWithBase({ baseURI: 'http://nas.test:5666/app/Harness/dsh/', triggerPost: true })
  assert.ok(reqs.length >= 2, `期望至少发出 GET 和 POST，实际 ${reqs.length}`)
  assert.equal(reqs[0].method, 'GET')
  assert.equal(reqs[0].url, '/app/Harness/dsh/dsh-chrome-bridge/panel')
  assert.ok(reqs[0].url.startsWith('/app/Harness/dsh/dsh-chrome-bridge/panel'))
  assert.doesNotMatch(reqs[0].url, /^https?:\/\//)
  const post = reqs.find((r) => r.method === 'POST')
  assert.ok(post, '应发出 POST 请求')
  assert.equal(post.url, '/app/Harness/dsh/dsh-chrome-bridge/panel')
  assert.deepEqual(post.body, { action: 'releaseAll' })
})

await testCase('index.html 结尾：推导所在子路径目录', async () => {
  const reqs = await runWithBase({ baseURI: 'http://nas.test:5666/app/Harness/dsh/index.html' })
  assert.equal(reqs[0].url, '/app/Harness/dsh/dsh-chrome-bridge/panel')
})

await testCase('根路径：与改之前逐字一致（/dsh-chrome-bridge/panel）', async () => {
  const reqs = await runWithBase({ baseURI: 'http://nas.test:5666/' })
  assert.equal(reqs[0].url, '/dsh-chrome-bridge/panel')
})

await testCase('双斜杠开头：折叠为单斜杠，绝不变协议相对 URL', async () => {
  const r1 = await runWithBase({ baseURI: 'http://nas.test:5666//evil.example/dsh/' })
  assert.equal(r1[0].url, '/evil.example/dsh/dsh-chrome-bridge/panel')
  assert.ok(!r1[0].url.startsWith('//'))

  const r2 = await runWithBase({ baseURI: 'http://nas.test:5666///' })
  assert.equal(r2[0].url, '/dsh-chrome-bridge/panel')
  assert.ok(!r2[0].url.startsWith('//'))
})

await testCase('about:blank：退回根路径 /dsh-chrome-bridge/panel', async () => {
  const reqs = await runWithBase({ baseURI: 'about:blank' })
  assert.equal(reqs[0].url, '/dsh-chrome-bridge/panel')
})

await testCase('无 document：退回根路径 /dsh-chrome-bridge/panel', async () => {
  const reqs = await runWithBase({ noDocument: true })
  assert.equal(reqs[0].url, '/dsh-chrome-bridge/panel')
})

await testCase('桌面版 dsh-app://app/：退回根路径 /dsh-chrome-bridge/panel', async () => {
  const reqs = await runWithBase({ baseURI: 'dsh-app://app/' })
  assert.equal(reqs[0].url, '/dsh-chrome-bridge/panel')
})

// 确认全局变量完整还原
for (const [k, desc] of beforeDesc) {
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, k), desc, `全局变量 ${k} 应还原`)
}

console.log(`\n全部 ${passed} 项 client 子路径基址单测通过`)

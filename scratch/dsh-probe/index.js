// Test-only companion in a temporary web profile. No route, credential or LLM.
// The runner hands over only the ephemeral loopback port, never the page nonce.
import fs from 'node:fs'
import path from 'node:path'

export const name = 'chrome-bridge-ci-probe'
export const inject = ['tools']

export function apply(ctx) {
  const dir = process.env.BRIDGE_CI_PROBE_DIR
  if (!dir) throw new Error('No isolated probe directory')
  const start = path.join(dir, 'start')
  ctx.effect(() => {
    const timer = setInterval(async () => {
      if (!fs.existsSync(start)) return
      clearInterval(timer)
      let phase = 'setup'
      let result
      try {
        const port = Number(fs.readFileSync(start, 'utf8'))
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid fixture port')
        const exec = { sessionId: 'dsh-bridge-ci' }
        phase = 'registry'
        const tabs = ctx.tools.get('browser_tabs')
        const read = ctx.tools.get('browser_read')
        if (!tabs || !read) throw new Error('Missing tools')
        phase = 'cancel'
        const controller = new AbortController()
        const pending = tabs.execute({ action: 'open', url: `http://127.0.0.1:${port}/cancel-fixture`, wait: 'load', observe: 'none' },
          { ...exec, signal: controller.signal }).then(() => 'completed', e => e.name)
        const marker = path.join(dir, 'pending-navigation')
        for (let i = 0; i < 800 && !fs.existsSync(marker); i++) await new Promise(resolve => setTimeout(resolve, 25))
        if (!fs.existsSync(marker)) throw new Error('Chrome did not request the local delayed navigation')
        controller.abort()
        let cancelTimer
        try {
          const stopped = await Promise.race([pending, new Promise(resolve => { cancelTimer = setTimeout(() => resolve('still pending'), 2_000) })])
          if (stopped !== 'AbortError') throw new Error('Expected a cancelled navigation, got ' + stopped)
        } finally { clearTimeout(cancelTimer) }
        phase = 'browser_tabs'
        await tabs.execute({ action: 'open', url: `http://127.0.0.1:${port}/fixture`, wait: 'load', observe: 'none' }, exec)
        phase = 'browser_read'
        const { text } = await read.execute({ what: 'text', selector: '#proof' }, exec)
        result = { phase, cancelled: true, proof: text.match(/BRIDGE-[a-f0-9]{32}/)?.[0] }
      } catch (error) {
        result = { phase, error: `${error.name}: ${String(error.message).slice(0, 500)}` }
      }
      fs.writeFileSync(path.join(dir, 'proof.tmp'), JSON.stringify(result))
      fs.renameSync(path.join(dir, 'proof.tmp'), path.join(dir, 'proof.json'))
    }, 200)
    return () => clearInterval(timer)
  }, 'local Chrome CI probe')
}

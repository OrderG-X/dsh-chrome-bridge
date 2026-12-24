// Branch-only release rehearsal. Use an empty HOME, an ephemeral loopback page,
// and the existing DSH registry probe; never expose the web session in Actions.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const version = process.env.DSH_TEST_VERSION
if (!['0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-alpha.1'].includes(version)) throw Error('unexpected host version')
const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-probe-npm-'))
try {
  const r = spawnSync(process.execPath, ['scratch/e2e-dsh.mjs', '--dsh', version], {
    encoding: 'utf8', maxBuffer: 16 << 20, timeout: 27 * 60_000,
    env: { ...process.env, CI: '', GITHUB_STEP_SUMMARY: '', DSH_E2E_LOOPBACK_ONLY: '1', npm_config_cache: cache }
  })
  const output = String(r.stdout)
  // Only stable test labels go into public logs. The stock runner's diagnostics
  // can include a temporary web token; never print or upload them.
  const labels = ['打包插件', 'DSH 装上插件', '装入独立 DSH 测试探针', 'DSH 网页版起来了',
    'DSH 里的插件装好了宿主和注册', '找到 Chrome', '扩展加载进 Chrome',
    'DSH 里的插件 → 宿主 → 扩展 连上了', '设置页报的插件版本对', '设置页认出的是本地解压版扩展',
    'DSH 注册表 browser_tabs 打开本地页面 → browser_read 读回随机文本']
  console.log('Requested host:', version, 'Actual:', output.match(/^  DSH ([0-9.a-z-]+)$/m)?.[1] || 'not reported')
  console.log('Runner:', process.platform, 'Chrome:', output.match(/^  (?:Headless)?Chrome\/([0-9.]+)$/m)?.[1] || 'not reported')
  for (const label of labels) console.log((output.includes('✓ ' + label) ? 'PASS: ' : 'NOT VERIFIED: ') + label)
  const passed = r.status === 0 && output.includes('  DSH ' + version + '\n') && labels.every(label => output.includes('✓ ' + label))
  if (!passed) process.exitCode=1
} finally { fs.rmSync(cache, {recursive:true,force:true,maxRetries:3}) }

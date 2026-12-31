#!/usr/bin/env node
/**
 * 全部无浏览器依赖单测的唯一清单：CI、`npm test`、本地都跑这一份。
 * 新加一个单测就加到这里，别在 .github/plugin.env 里再抄一遍命令。
 *
 *   node scratch/run-unit-tests.mjs        （仓库根目录或任意目录都行）
 *
 * 文件不存在就跳过并记一笔（其他分支 / 精简检出里可能没有），跑完汇报通过数；
 * 任何一个失败，整体退出 1。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 顺序有意义：先跑便宜、覆盖面广的，早失败早知道
const TESTS = [
  ['scratch/test-i18n.mjs', '工具文案字典（zh / en / ru 键与占位符一致）'],
  ['scratch/test-ui-i18n.mjs', '扩展面板 / 设置卡片文案'],
  ['scratch/test-panel-passive.mjs', '设置卡只读握手、不访问浏览器私有目录'],
  ['scratch/test-setup.mjs', '安装落盘、native messaging 注册'],
  ['scratch/test-groups.mjs', '标签组进出'],
  ['scratch/test-window.mjs', '干活窗口 / 新页开在哪'],
  ['scratch/test-host-heal.mjs', '宿主自愈与残留清理'],
  ['scratch/test-image-guard.mjs', '截图图片守卫'],
  ['scratch/test-win.mjs', 'Windows 命名管道 / 注册表路径'],
  ['scratch/test-download.mjs', '下载落盘与命名'],
  ['scratch/test-tabs-cancel.mjs', '标签页停止、整次超时与恢复'],
  ['scratch/test-host-protocol.mjs', '宿主协议、日志轮转与升级排空'],
  ['scratch/test-security-tools.mjs', '工具参数校验与越权拦截'],
  ['scratch/test-panel-auth.mjs', '设置页 HTTP 路由双代宿主鉴权与跨站围栏'],
  ['scratch/test-client-base.mjs', '设置页前端子路径基址推导（反代子路径 / 根路径 / 桌面壳）'],
  ['scratch/test-cb.mjs', 'cb 命令行：doctor、上传 / 截图守卫、eval --file'],
  ['scratch/test-ext-core.mjs', '扩展核心引擎：写队列、白名单、黄条暂停、handoff 与下载'],
  ['scratch/test-cursor-perf.mjs', '光标不自杀、人工接管恢复、屏外 clickText、过期点击拦截与性能瘦身'],
  ['scratch/test-oopif.mjs', '跨站 iframe（OOPIF）穿透与隔离 Ref'],
  ['scratch/test-mock-har.mjs', 'Fetch 中枢、网络 Mock 与脱敏 HAR 导出'],
  ['scratch/test-gif-record.mjs', 'Set-of-Mark 截图与零依赖 GIF 录屏'],
  ['scratch/test-multi-profile.mjs', '多 Profile 宿主注册表、路由与 cb --host'],
  ['scratch/test-confirm-welcome.mjs', '受保护网站确认闸门与首次安装欢迎页'],
  ['scratch/test-v21-speed.mjs', 'v2.1.0 极速架构：act / batch / observe=diff / 生命周期 / 光标三档与降级'],
  ['scratch/check-ext-version.mjs', '扩展升版防呆（改了源码必须升 manifest 版本）'],
]

const started = Date.now()
const failed = []
const missing = []
let passed = 0

TESTS.forEach(([rel, what], i) => {
  const file = path.join(root, rel)
  const label = `[${i + 1}/${TESTS.length}] ${rel}`
  if (!existsSync(file)) {
    missing.push(rel)
    console.log(`⏭  ${label} —— 文件不存在，跳过（${what}）`)
    return
  }
  console.log(`\n▶  ${label} —— ${what}`)
  const t0 = Date.now()
  const r = spawnSync(process.execPath, [file], {
    cwd: root,
    stdio: 'inherit',
    timeout: 90_000,
    env: { ...process.env, DSH_BRIDGE_NO_FIRST_AID: '1' },
  })
  const ms = Date.now() - t0
  if (r.error) {
    failed.push({ rel, why: r.error.message })
    console.error(`✗  ${rel} 起不来：${r.error.message}`)
  } else if (r.status !== 0) {
    failed.push({ rel, why: `退出码 ${r.status ?? r.signal}` })
    console.error(`✗  ${rel} 失败（${ms}ms，退出码 ${r.status ?? r.signal}）`)
  } else {
    passed++
    console.log(`✓  ${rel} 通过（${ms}ms）`)
  }
})

const secs = ((Date.now() - started) / 1000).toFixed(1)
console.log('\n──────── 单测汇总 ────────')
console.log(`通过 ${passed} 个，失败 ${failed.length} 个，跳过 ${missing.length} 个（共 ${TESTS.length} 个，${secs}s）`)
if (missing.length) console.log(`跳过的文件：${missing.join('、')}`)
if (failed.length) {
  console.log('失败：')
  for (const f of failed) console.log(`  · ${f.rel} —— ${f.why}`)
}
process.exit(failed.length ? 1 : 0)

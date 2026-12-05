#!/usr/bin/env node
/**
 * 扩展升版防呆：plugin/vendor/extension/ 改过代码，manifest.json 的 version 就必须跟着升。
 *
 * 为什么：Chrome 只在扩展版本号变大时才重载已安装的扩展。代码改了、版本没升，
 * 老用户机器上跑的还是旧代码，问题会以「我这儿没变化」的形式被报回来。
 *
 *   node scratch/check-ext-version.mjs
 *
 * 做法：拿最近的 v* 标签当基线，看扩展目录相对它有没有改动（含未提交、未跟踪的文件）；
 * 有改动但 manifest 版本和标签时一字不差 → 报错退出 1。浅克隆 / 没有标签时安全跳过。
 * dist/dsh-bridge-store-<版本号>.zip（或旧版 dist/dsh-bridge-store.zip）存在时，顺带核对包内 manifest 版本和源码是否一致。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const EXT_DIR = 'plugin/vendor/extension'
const MANIFEST_REL = `${EXT_DIR}/manifest.json`
const MANIFEST = path.join(root, MANIFEST_REL)

let failures = 0
const ok = (msg) => console.log(`✅ ${msg}`)
const skip = (msg) => console.log(`⏭  ${msg}`)
const bad = (msg) => { failures++; console.error(`❌ ${msg}`) }

function git(args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}
function tryGit(args) {
  try { return git(args) } catch { return null }
}
function lines(out) {
  return (out || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
}
const VERSION_RE = /^\d+(?:\.\d+){1,3}$/
function compareVersions(a, b) {
  if (!VERSION_RE.test(String(a)) || !VERSION_RE.test(String(b))) return Number.NaN
  const pa = String(a).split('.').map(Number)
  const pb = String(b).split('.').map(Number)
  const n = Math.max(pa.length, pb.length)
  for (let i = 0; i < n; i++) {
    const da = pa[i] || 0
    const db = pb[i] || 0
    if (da !== db) return da - db
  }
  return 0
}
function readVersion(file) {
  return JSON.parse(readFileSync(file, 'utf8')).version
}

if (!tryGit(['rev-parse', '--git-dir'])) {
  skip('当前目录不是 git 仓库，跳过扩展版本检查')
  process.exit(failures ? 1 : 0)
}
if (!existsSync(MANIFEST)) {
  bad(`找不到 ${MANIFEST_REL}`)
  process.exit(1)
}
const currentVersion = readVersion(MANIFEST)
console.log(`源码扩展版本：v${currentVersion}`)

// ── 1. 相对最近的 v* 标签，扩展源码有没有改 ────────────────────────────────
const shallow = tryGit(['rev-parse', '--is-shallow-repository'])?.trim() === 'true'
const tag = shallow ? null : tryGit(['describe', '--tags', '--abbrev=0', '--match', 'v*'])?.trim()

if (!tag) {
  skip(shallow
    ? '浅克隆里没有可用的历史标签，跳过扩展版本检查（发版 CI 的 checkout 就是这种）'
    : '找不到 v* 标签，跳过扩展版本检查')
} else {
  console.log(`对比基线：${tag}`)
  const changed = [...new Set([
    ...lines(git(['diff', '--name-only', tag, '--', EXT_DIR])),
    ...lines(tryGit(['ls-files', '--others', '--exclude-standard', '--', EXT_DIR])),
  ])]
  const taggedRaw = tryGit(['show', `${tag}:${MANIFEST_REL}`])
  if (taggedRaw === null) {
    skip(`${tag} 里没有 ${MANIFEST_REL}，跳过扩展版本检查`)
  } else if (!changed.length) {
    ok('扩展源码自基线标签以来没有改动')
  } else {
    const taggedVersion = JSON.parse(taggedRaw).version
    const cmp = compareVersions(currentVersion, taggedVersion)
    if (!Number.isFinite(cmp) || cmp <= 0) {
      bad(
        `扩展源码已改，请升级 \`${MANIFEST_REL}\` 版本号（必须严格高于基线），否则已安装用户的扩展不会自动重载\n` +
        `   基线 ${tag} 为 v${taggedVersion}，当前源码为 v${currentVersion}，改动了 ${changed.length} 个文件：\n` +
        changed.map(f => `     · ${f}`).join('\n'),
      )
    } else {
      ok(`扩展源码有改动，版本已从 v${taggedVersion} 升到 v${currentVersion}`)
    }
  }
}

// ── 2. 有商店包时，包里和源码必须是同一个版本 ──────────────────────────────
const zipCandidates = [
  path.join(root, `dist/dsh-bridge-store-${currentVersion}.zip`),
  path.join(root, 'dist/dsh-bridge-store.zip'),
].filter(existsSync)

if (!zipCandidates.length) {
  skip(`没有 dist/dsh-bridge-store-${currentVersion}.zip，跳过商店包版本检查`)
} else {
  for (const zipPath of zipCandidates) {
    const label = path.relative(root, zipPath)
    let raw = ''
    try {
      raw = execFileSync('unzip', ['-p', zipPath, 'manifest.json'], { encoding: 'utf8', maxBuffer: 1 << 20 })
    } catch (e) {
      if (e.code === 'ENOENT') { skip('系统没有 unzip 命令，跳过商店包版本检查'); break }
      bad(`读不出 ${label} 里的 manifest.json：${String(e.message).split('\n')[0]}`)
      continue
    }
    let zipVersion
    try { zipVersion = JSON.parse(raw).version } catch { bad(`${label} 里的 manifest.json 不是合法 JSON`); continue }
    if (zipVersion === currentVersion) ok(`${label} 里的扩展版本与源码一致（v${zipVersion}）`)
    else bad(`${label} 里的扩展是 v${zipVersion}，源码是 v${currentVersion}；重新打包商店包再发布`)
  }
}

console.log(failures ? `\n❌ 扩展版本检查未通过（${failures} 项）` : '\n✅ 扩展版本检查通过')
process.exit(failures ? 1 : 0)

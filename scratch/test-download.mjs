/**
 * browser_download 的起名规则（不用浏览器）：Content-Disposition 解析、非法字符、补扩展名、重名加 (1)。
 *   node scratch/test-download.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setLocale } from '../plugin/i18n/index.js'
import { dispositionName, safeName, pickName, uniquePath, humanSize, isBlockedDownloadUrl, download } from '../plugin/download.js'

let n = 0
const t = (name, fn) => { fn(); n++; console.log(`✓ ${name}`) }

t('filename* 优先（UTF-8 中文）', () => {
  assert.equal(dispositionName(`attachment; filename="a.pdf"; filename*=UTF-8''%E5%8F%91%E7%A5%A8%202026.pdf`), '发票 2026.pdf')
})
t('只有 filename=，带引号和转义', () => {
  assert.equal(dispositionName('attachment; filename="say \\"hi\\".txt"'), 'say "hi".txt')
  assert.equal(dispositionName('attachment; filename=plain.csv'), 'plain.csv')
  assert.equal(dispositionName('inline'), '')
  assert.equal(dispositionName(''), '')
})
t('裸 UTF-8 filename 还原，保留真正的 Latin-1 和已解码名称', () => {
  for (const filename of ['发票 2026.pdf', '你']) {
    const encoded = Buffer.from(filename, 'utf8').toString('latin1')
    assert.equal(dispositionName(`attachment; filename=${encoded}`), filename)
    assert.equal(dispositionName(`attachment; filename="${encoded}"`), filename)
  }
  assert.equal(dispositionName('attachment; filename=café.txt'), 'café.txt')
  assert.equal(dispositionName('attachment; filename=发票.pdf'), '发票.pdf')
})
t('坏的 filename* 退回 filename', () => {
  assert.equal(dispositionName(`attachment; filename*=UTF-8''%E5%ZZ; filename="ok.txt"`), 'ok.txt')
})
t('非法字符、路径分隔符、开头的点、Windows 保留名都处理', () => {
  assert.equal(safeName('../../etc/passwd'), '_.._etc_passwd')
  assert.equal(safeName('..\\win\\x?.txt'), '_win_x_.txt')
  assert.equal(safeName('.bashrc'), 'bashrc')
  assert.equal(safeName('a\u0000b:c*d.txt'), 'a_b_c_d.txt')
  assert.equal(safeName('CON.txt'), '_CON.txt')
  assert.equal(safeName('nul '), '_nul')
  assert.equal(safeName('report. '), 'report')
  assert.equal(safeName('   '), '')
})
t('太长截断但保住扩展名', () => {
  const s = safeName('长'.repeat(300) + '.xlsx')
  assert.equal(s.length, 180)
  assert.ok(s.endsWith('.xlsx'))
})
t('起名顺序：给的 > 服务器 > download 属性 > 网址', () => {
  const base = { disposition: 'attachment; filename="srv.pdf"', suggested: 'attr.pdf', url: 'https://x.com/p/url.pdf', type: 'application/pdf' }
  assert.equal(pickName({ ...base, filename: 'mine.pdf' }), 'mine.pdf')
  assert.equal(pickName(base), 'srv.pdf')
  assert.equal(pickName({ ...base, disposition: '' }), 'attr.pdf')
  assert.equal(pickName({ ...base, disposition: '', suggested: '' }), 'url.pdf')
  assert.equal(pickName({ url: 'https://x.com/%E6%8A%A5%E8%A1%A8.csv' }), '报表.csv')
})
t('没扩展名按类型补；blob/data 网址不拿来当名字', () => {
  assert.equal(pickName({ url: 'https://x.com/export', type: 'text/csv; charset=utf-8' }), 'export.csv')
  assert.equal(pickName({ url: 'https://x.com/', type: 'application/pdf' }), 'download.pdf')
  assert.equal(pickName({ url: 'blob:https://x.com/1234-5678', type: 'image/png' }), 'download.png')
  assert.equal(pickName({ url: 'data:text/plain,hi', type: 'text/plain' }), 'download.txt')
  assert.equal(pickName({ url: 'https://x.com/a.tar.gz', type: 'application/gzip' }), 'a.tar.gz')
})
t('重名加 (1)、(2)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dl-test-'))
  try {
    assert.equal(uniquePath(dir, 'a.csv'), path.join(dir, 'a.csv'))
    fs.writeFileSync(path.join(dir, 'a.csv'), '')
    assert.equal(uniquePath(dir, 'a.csv'), path.join(dir, 'a (1).csv'))
    fs.writeFileSync(path.join(dir, 'a (1).csv'), '')
    assert.equal(uniquePath(dir, 'a.csv'), path.join(dir, 'a (2).csv'))
    assert.equal(uniquePath(dir, 'noext'), path.join(dir, 'noext'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
t('大小好读', () => {
  assert.equal(humanSize(512), '512 B')
  assert.equal(humanSize(2048), '2.0 KB')
  assert.equal(humanSize(5 * 1024 * 1024), '5.0 MB')
})
t('只接受公网 HTTP(S)；标准化非常规 IP 与 Teredo 写法', () => {
  for (const url of ['file:///etc/passwd', 'http://127.1', 'https://0x7f000001', 'https://localhost.',
    'http://[::ffff:192.168.1.2]', 'http://[::ffff:a9fe:a9fe]', 'http://10.0.0.1', 'http://[fe80::1]',
    'http://[fd00::beef]', 'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/']) {
    assert.equal(isBlockedDownloadUrl(url), true, url)
  }
  for (const url of ['https://example.org', 'https://127.0.0.1.example.org', 'http://[2606:4700::1111]']) {
    assert.equal(isBlockedDownloadUrl(url), false, url)
  }
})
setLocale('en')
const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-click-download-'))
try {
  const dir = path.join(stageRoot, 'download')
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'Report.xlsx'), 'existing')
  const url = 'https://app.example.org/export'
  for (const namedByGuid of [true, false]) {
    const stages = []
    const call = async (op, args, deadline) => {
      if (op === 'eval') {
        assert.equal(namedByGuid, false, 'explicit click should not resolve URL')
        return { value: { error: 'nohref', tag: 'button' } }
      }
      assert.equal(op, 'clickAndDownload')
      assert.equal(args.selector, 'button#export')
      assert.equal(args.timeoutMs, 10000)
      assert.equal(deadline, 25000)
      stages.push(args.downloadDir)
      assert.equal(path.dirname(args.downloadDir), dir)
      assert.match(path.basename(args.downloadDir), /^\.dsh-dl-/)
      fs.writeFileSync(path.join(args.downloadDir, namedByGuid ? 'file-guid' : 'Report.xlsx'), 'new report')
      return { namedByGuid, guid: 'file-guid', url, suggestedFilename: 'Report.xlsx', totalBytes: 10,
        filePath: path.join(stageRoot, 'untrusted-path') }
    }
    const options = { selector: 'button#export', click: namedByGuid, dir, timeoutMs: 10000 }
    const results = await Promise.all([download(call, 7, options), download(call, 7, options)])
    assert.equal(new Set(stages).size, 2)
    assert.equal(new Set(results.map(r => r.file)).size, 2)
    for (const r of results) {
      assert.deepEqual({ size: r.size, type: r.type, url: r.url }, { size: 10, type: '', url })
      assert.match(path.basename(r.file), /^Report \(\d+\)\.xlsx$/)
      assert.equal(fs.readFileSync(r.file, 'utf8'), 'new report')
    }
    assert.ok(stages.every(stage => !fs.existsSync(stage)))
  }
  assert.equal(fs.readFileSync(path.join(dir, 'Report.xlsx'), 'utf8'), 'existing')
  for (const [failure, message] of [
    [() => { throw new Error('未知操作: clickAndDownload') }, /v1\.16/],
    [stage => { fs.writeFileSync(path.join(stage, 'unfinished.crdownload'), 'partial') }, /completed/],
    [stage => { fs.mkdirSync(path.join(stage, 'subdir')) }, /completed/],
    [stage => { fs.writeFileSync(path.join(stage, 'a'), 'a'); fs.writeFileSync(path.join(stage, 'b'), 'b') }, /completed/],
  ]) {
    let stage
    await assert.rejects(download(async (_op, args) => {
      stage = args.downloadDir
      failure(stage)
      return { namedByGuid: false, url }
    }, 7, { selector: 'button#export', click: true, dir }), message)
    assert.ok(stage && !fs.existsSync(stage))
  }
  // Real-Chrome Fetch & Page-blob clickAndDownload paths
  const fetchRes = await download(async (op) => {
    assert.equal(op, 'clickAndDownload')
    return {
      source: 'fetch',
      url: 'https://example.test/export',
      type: 'text/csv; charset=utf-8',
      disposition: 'attachment; filename="q4.csv"',
      body: Buffer.from('a,b\n1,2\n').toString('base64'),
      base64Encoded: true,
    }
  }, 7, { selector: 'button#export', click: true, dir })
  assert.equal(path.basename(fetchRes.file), 'q4.csv')
  assert.equal(fs.readFileSync(fetchRes.file, 'utf8'), 'a,b\n1,2\n')

  const originalLink = fs.linkSync
  let copied
  try {
    fs.linkSync = () => { throw Object.assign(new Error('Hard-link limit reached'), { code: 'EMLINK' }) }
    copied = await download(async () => ({
      source: 'fetch', url, disposition: 'attachment; filename="Report.xlsx"', body: 'copy fallback',
    }), 7, { selector: 'button#export', click: true, dir })
  } finally {
    fs.linkSync = originalLink
  }
  t('硬链接返回 EMLINK 时独占复制，已有文件照常保留', () => {
    assert.match(path.basename(copied.file), /^Report \(\d+\)\.xlsx$/)
    assert.equal(fs.readFileSync(copied.file, 'utf8'), 'copy fallback')
    assert.equal(fs.readFileSync(path.join(dir, 'Report.xlsx'), 'utf8'), 'existing')
  })

  let dropped = false
  const blobRes = await download(async (op, args) => {
    if (op === 'clickAndDownload') {
      return { source: 'page', dlId: 'dl-blob-1', url: 'blob:https://example.test/1', type: 'text/plain', suggestedFilename: 'blob.txt', size: 7 }
    }
    if (op === 'eval' && args.expression.includes('subarray')) return { value: Buffer.from('blob-ok').toString('base64') }
    if (op === 'eval' && args.expression.includes('delete window.__dshDl')) { dropped = true; return { value: true } }
    throw new Error('unexpected op: ' + op)
  }, 7, { selector: 'button#blob', click: true, dir })
  assert.equal(path.basename(blobRes.file), 'blob.txt')
  assert.equal(fs.readFileSync(blobRes.file, 'utf8'), 'blob-ok')
  assert.equal(dropped, true)

  // Public-page Fetch clickAndDownload blocks DNS rebinding / private DNS aliases (e.g. nip.io / custom alias)
  await assert.rejects(
    download(async () => ({
      source: 'fetch',
      url: 'https://internal-alias.example/secret.pdf',
      pageUrl: 'https://public.example/app',
      type: 'application/pdf',
      body: Buffer.from('secret').toString('base64'),
      base64Encoded: true,
    }), 7, { selector: 'button#export', click: true, dir }, {
      lookup: (_host, _opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]),
    }),
    /local|private|本机|内网|blocked/i,
  )

  n++
  console.log('✓ 点击下载、自动识别导出按钮、Fetch/Blob 直抓、DNS 防私网、并发重名保护与暂存目录清理')
} finally {
  fs.rmSync(stageRoot, { recursive: true, force: true })
}

console.log(`\n✅ ${n} 项通过`)

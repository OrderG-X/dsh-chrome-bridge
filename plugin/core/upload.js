import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CHOOSER_TTL, chooserIds, chooserKey, remember } from './session.js'
import { t } from './locale.js'
import { nativeDialogHint } from './companion.js'

/** 点击 / 按键回话后面补的那句。老扩展不回 fileChooser，就什么也不加 */
export function chooserNote(r, tabId, companion) {
  const c = r && r.fileChooser
  if (!c) return ''
  if (c.unsupported) return '\n' + t('note.fileChooserUnsupported') + nativeDialogHint(companion)
  if (c.folder) return '\n' + t('note.fileChooserFolder') + nativeDialogHint(companion)
  remember(chooserIds, chooserKey(tabId), c.id, CHOOSER_TTL)
  return '\n' + t('note.fileChooser', { multi: c.mode === 'selectMultiple' ? t('note.fileChooserMulti') : '' })
}

/**
 * upload 的报错换成说得清的话：
 *   没开「允许访问文件网址」：新扩展报 FILE_ACCESS_OFF（带详情页地址），老扩展只回 CDP 的一句 Not allowed（issue #7）
 *   单选框给了多个文件 / 页面没在等选文件 / 用户自己已经选好 / 选文件夹的框（新扩展的记号）
 *   不给目标时老扩展的参数错（它不认这种用法）→ 还是「要 ref 或 selector」
 * 别的错原样抛。
 */
export function uploadError(e, noTarget, companion) {
  const msg = String(e && e.message || e)
  if (/FILE_ACCESS_OFF|Not allowed/.test(msg)) {
    const url = (/chrome:\/\/extensions\/\?id=[a-p]{32}/.exec(msg) || [])[0] || 'chrome://extensions'
    return new Error(t('err.fileAccessOff', { url }) + nativeDialogHint(companion))
  }
  if (msg.includes('MULTI_NOT_ALLOWED')) return new Error(t('err.uploadSingle'))
  if (msg.includes('NO_FILE_CHOOSER')) return new Error(t('err.uploadNoChooser'))
  if (msg.includes('USER_PICKED')) return new Error(t('err.uploadUserPicked'))
  if (msg.includes('FOLDER_INPUT')) return new Error(t('err.uploadFolder') + nativeDialogHint(companion))
  if (noTarget && /params\.selector|mandatory field|Invalid parameters|没找到文件输入框/.test(msg)) return new Error(t('err.uploadNeedsTarget'))
  return e
}

/**
 * upload 能塞进网页的文件：只限会话工作目录、系统临时目录下的普通文件，路径里任何一段以 . 开头
 * （~/.ssh、.env 这类隐藏目录/文件）都不行。按 realpath 判断，软链接绕不过去；交给扩展的也是 realpath。
 */
export function uploadable(files, cwd) {
  const roots = [cwd, os.tmpdir(), '/tmp'].filter(Boolean)
    .map((d) => { try { return fs.realpathSync(d) } catch { return null } }).filter(Boolean)
  const hidden = (p) => p.split(path.sep).some((seg) => seg.startsWith('.'))
  return files.map((f) => {
    const raw = String(f)
    if (!path.isAbsolute(raw) && !cwd) throw new Error(t('err.uploadAbs', { path: raw }))
    const abs = path.resolve(cwd || '/', raw)
    let real
    try { real = fs.realpathSync(abs) } catch { throw new Error(t('err.uploadMissing', { path: raw })) }
    if (hidden(abs) || hidden(real)) throw new Error(t('err.uploadHidden', { path: raw }))
    if (!roots.some((r) => real.startsWith(r + path.sep))) {
      throw new Error(cwd ? t('err.uploadOutsideCwd', { cwd, path: raw }) : t('err.uploadOutside', { path: raw }))
    }
    if (!fs.statSync(real).isFile()) throw new Error(t('err.uploadNotFile', { path: raw }))
    return real
  })
}

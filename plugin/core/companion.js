import { t } from './locale.js'

export function hasDesktopCompanion(ctx, scope, platform = process.platform) {
  if (platform !== 'darwin') return false
  try {
    return Boolean(ctx?.tools?.get?.('desktop_observe', scope))
  } catch {
    return false
  }
}

export const nativeDialogHint = available => (typeof available === 'function' ? available() : available)
  ? '\n' + t('note.companionNativeDialog') : ''
export const downloadHint = available => available ? '\n' + t('note.companionDownload') : ''

import { createT, setLocale, DEFAULT_LOCALE } from '../i18n/index.js'

// 工具继续使用最近一次 apply() 选择的语言，其他插件模块仍走 i18n 的 tt。
export let t = createT(DEFAULT_LOCALE)

export function setPluginLocale(locale) {
  t = setLocale(locale)
}

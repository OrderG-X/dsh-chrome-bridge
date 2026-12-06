import { t } from '../core/locale.js'
import { buildBatch } from './batch.js'
import { buildTabs } from './tabs.js'
import { buildRead } from './read.js'
import { buildClick } from './click.js'
import { buildInput } from './input.js'
import { buildFill } from './fill.js'
import { buildNav } from './nav.js'
import { buildScreenshot } from './screenshot.js'
import { buildEval } from './eval.js'
import { buildWait } from './wait.js'
import { buildDialog } from './dialog.js'
import { buildDrag } from './drag.js'
import { buildDownload } from './download.js'
import { buildHandoff } from './handoff.js'
import { buildDevtools } from './devtools.js'
import { buildRecord } from './record.js'

export function buildTools(deps) {
  // 好几处参数说明共用这两段，按当前语言取一次。
  const toolDeps = { ...deps, TAB: t('param.tab'), REF: t('param.ref') }
  const tools = [
    buildTabs(toolDeps),
    buildRead(toolDeps),
    buildClick(toolDeps),
    buildInput(toolDeps),
    buildFill(toolDeps),
    buildNav(toolDeps),
    buildScreenshot(toolDeps),
    buildEval(toolDeps),
    buildWait(toolDeps),
    buildDialog(toolDeps),
    buildDrag(toolDeps),
    buildDownload(toolDeps),
    buildHandoff(toolDeps),
    buildDevtools(toolDeps),
    buildRecord(toolDeps),
  ]
  return [...tools, buildBatch(toolDeps, tools)]
}

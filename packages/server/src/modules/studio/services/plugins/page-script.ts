import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import type { PageScriptInfo, PluginPage, PluginRecord } from '../../contracts/plugins'
import { PluginError } from './errors'
import { pluginFile } from './installer'

export function pageName(value: unknown): PluginPage {
  if (value !== 'chat' && value !== 'history') throw new PluginError('Unknown plugin page')
  return value
}

/** Pin the installed source to this runtime instance, including across same-version reloads. */
export async function loadPageScript(record: PluginRecord, signal: AbortSignal) {
  const path = await pluginFile(record.directory, record.manifest.client!)
  if ((await stat(path)).size > 256 * 1024) throw new PluginError('Page script exceeds 256 KiB')
  const buffer = await readFile(path)
  if (buffer.length > 256 * 1024) throw new PluginError('Page script exceeds 256 KiB')
  return new PageScriptPackage(record, buffer.toString('utf8'), signal)
}
export class PageScriptPackage {
  readonly instance = randomUUID()
  constructor(private record: PluginRecord, private source: string, private signal: AbortSignal) {}

  describe(page: PluginPage): PageScriptInfo | undefined {
    const { id, version, pageScript } = this.record.manifest
    if (pageScript?.pages.includes(page)) return { id, version, instance: this.instance, page, targets: pageScript.targets }
  }

  read(page: PluginPage, instance: unknown) {
    const description = this.describe(page)
    if (!description) throw new PluginError('Page not declared by this plugin', 'PLUGIN_SCOPE', 403)
    if (this.signal.aborted || this.instance !== instance) throw new PluginError('Page script instance changed', 'PLUGIN_REVISION', 409)
    return { ...description, source: this.source }
  }
}

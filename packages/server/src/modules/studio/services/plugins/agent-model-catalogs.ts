import type { AgentModelCatalog, PluginIdentity } from '../../contracts/plugins'
import { catalogForPreset, confirmsPreset, type NativeModelSelection } from '../../public/native-preset-models'

interface Entry {
  recent?: { catalog: AgentModelCatalog; checkedAt: number }
  pending?: { work: Promise<AgentModelCatalog>; startedAt: number }
}

/** Owned by one plugin registration. Only the settings picker and preset saves share probes. */
export class PluginModelCatalogs {
  private readonly entries = new Map<string, Entry>()

  invalidate(identity?: PluginIdentity) {
    if (identity) this.entries.delete(JSON.stringify([identity.userId, identity.profile]))
    else this.entries.clear()
  }

  async read(identity: PluginIdentity, collect: () => Promise<AgentModelCatalog>, selection?: NativeModelSelection) {
    const key = JSON.stringify([identity.userId, identity.profile])
    const entry: Entry = this.entries.get(key) || {}
    if (!this.entries.has(key) && this.entries.size >= 64) this.entries.delete(this.entries.keys().next().value!)
    this.entries.set(key, entry)

    // Keep manual refresh and the picker's answer authoritative. A newer probe supersedes an older one.
    if (!entry.pending || !selection) {
      const work = collect().catch((error): AgentModelCatalog => {
        // Some plugins surface transport timeouts as exceptions. Never convert an
        // authorization error or infer timeouts from untrusted message text.
        if (!error?.status && (error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT')) {
          return { status: 'timeout', source: 'plugin', scope: 'available', models: [] }
        }
        throw error
      }).then(result => {
        if (entry.pending?.work === work && result.status !== 'timeout') {
          entry.recent = result.status === 'ready' ? { catalog: structuredClone(result), checkedAt: Date.now() } : undefined
        }
        return result
      }, error => {
        if (entry.pending?.work === work) entry.recent = undefined
        throw error
      }).finally(() => {
        if (entry.pending?.work === work) entry.pending = undefined
      })
      entry.pending = { work, startedAt: Date.now() }
    }
    const recent = entry.recent
    if (!selection || !recent || !confirmsPreset(recent.catalog, recent.checkedAt, selection)) return entry.pending.work
    return structuredClone(await catalogForPreset(entry.pending, recent.catalog, () =>
      this.entries.get(key) === entry && entry.recent === recent && confirmsPreset(recent.catalog, recent.checkedAt, selection)))
  }
}

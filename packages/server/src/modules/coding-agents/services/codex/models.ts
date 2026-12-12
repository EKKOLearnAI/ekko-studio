import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { CodingAgentModelCatalog } from '../../contracts/models'
import { ModelDiscoveryError, record, text, type ModelDiscoveryAdapter } from '../models/types'

const RECENT_CATALOG_MS = 15 * 60_000
const VALIDATION_WAIT_MS = 1000

export interface NativeModelSelection {
  model: string
  reasoningEffort?: string
}

// The global CLI can switch accounts or providers without changing the server environment.
export async function codexCatalogIdentity(home: string) {
  const files = await Promise.all(['auth.json', 'config.toml'].map(async file => {
    try {
      const info = await stat(join(home, file))
      return [info.ino, info.ctimeMs, info.size]
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  })).catch(() => undefined)
  return files && JSON.stringify(files)
}

function isRecent(catalog: CodingAgentModelCatalog) {
  const age = Date.now() - Date.parse(catalog.checkedAt)
  return age >= 0 && age < RECENT_CATALOG_MS
}

// A previous directory can confirm a specific choice, never disprove a newer one.
export function recentCodexCatalog(catalog?: CodingAgentModelCatalog, selection?: NativeModelSelection) {
  if (!selection?.model || catalog?.status !== 'ready' || !isRecent(catalog)) return
  const entry = catalog.models.find(model => !model.hidden && model.id === selection.model)
  if (entry && (!selection.reasoningEffort || entry.reasoningEfforts?.includes(selection.reasoningEffort))) return catalog
}

// Give an authoritative response (including logout, removal or an empty list) priority.
// A slow refresh continues under its original deadline for the picker and later requests.
export async function codexCatalogForValidation(
  live: Promise<CodingAgentModelCatalog>, startedAt: number, recent: CodingAgentModelCatalog,
  home: string, identity: string,
) {
  const waitMs = Math.max(0, startedAt + VALIDATION_WAIT_MS - Date.now())
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race([
      live,
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), waitMs) }),
    ])
    if (result && result.status !== 'timeout') return result
    // An account change or expiry during the wait invalidates the fallback as well.
    if (await codexCatalogIdentity(home) !== identity || !isRecent(recent)) return live
    return { ...recent, cached: true }
  } finally { clearTimeout(timer) }
}

export const codexModels: ModelDiscoveryAdapter = {
  source: 'app-server', scope: 'available',
  discover: context => context.rpc(['app-server', '--stdio'], async rpc => {
    await rpc.request('initialize', { clientInfo: { name: 'ekko-studio-models', version: '1.0.0' }, capabilities: {} })
    rpc.notify('initialized')
    const models = []
    let cursor: string | undefined
    const cursors = new Set<string>()
    do {
      const result = record(await rpc.request('model/list', { limit: 100, includeHidden: true, ...(cursor ? { cursor } : {}) }))
      if (!Array.isArray(result.data)) throw new ModelDiscoveryError('error')
      for (const raw of result.data) {
        const item = record(raw), id = text(item.model) || text(item.id)
        if (id) models.push({ id, name: text(item.displayName) || id, isDefault: item.isDefault, hidden: item.hidden,
          reasoningEfforts: Array.isArray(item.supportedReasoningEfforts) ? item.supportedReasoningEfforts.map((effort: any) => effort?.reasoningEffort) : undefined,
          inputModalities: item.inputModalities })
      }
      cursor = text(result.nextCursor)
      if (cursor && (cursors.has(cursor) || models.length >= 5000)) throw new ModelDiscoveryError('error')
      if (cursor) cursors.add(cursor)
    } while (cursor)
    return { models }
  }),
}

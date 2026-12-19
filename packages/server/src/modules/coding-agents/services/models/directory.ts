import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { logger } from '../../../studio/public/logging'
import { safeFileStore } from '../../../studio/public/safe-file-store'
import type { CodingAgentDefinition } from '../../contracts/definition'
import type { CodingAgentModelCatalog } from '../../contracts/models'
import { catalogFiles } from './identity'
import { normalizeModels } from './types'

// Only the picker uses this file. A restart or a token renewal in the same CLI
// home must not expire it. Runtime checks have a separate, stricter identity.
function directoryPath(dataHome: string, agent: CodingAgentDefinition['id'], env: NodeJS.ProcessEnv) {
  const paths = agent === 'zcode'
    ? [env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE]
    : catalogFiles(agent, env)
  const home = createHash('sha256').update(JSON.stringify([env.HOME, paths])).digest('hex')
  return join(dataHome, 'coding-agent', 'model-catalog', home, `${agent}.json`)
}

async function readDirectory(path: string, definition: CodingAgentDefinition): Promise<CodingAgentModelCatalog | undefined> {
  try {
    const entry = JSON.parse(await safeFileStore.readText(path))
    if (entry?.version !== 1 || entry.agentId !== definition.id || !Array.isArray(entry.models)
      || !['available', 'configured', 'builtin'].includes(entry.scope)
      || !['cli', 'app-server', 'control-protocol', 'sdk', 'acp', 'config'].includes(entry.source)
      || typeof entry.checkedAt !== 'string' || !Number.isFinite(Date.parse(entry.checkedAt))) return
    const models = normalizeModels(entry.models)
    if (!models.length || models.length !== entry.models.length) return
    return {
      agentId: definition.id, name: definition.name, status: 'ready', cached: true,
      source: entry.source, scope: entry.scope, checkedAt: entry.checkedAt, models,
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn('[coding-agent] unable to read model directory for %s', definition.id)
    }
    return
  }
}

async function updateDirectory(path: string, saved: CodingAgentModelCatalog | undefined, discover: () => Promise<CodingAgentModelCatalog>) {
  const result = await discover()
  if (result.status !== 'ready') return saved ? { ...saved, refreshStatus: result.status } : result
  if (saved && saved.scope === result.scope && saved.source === result.source && isDeepStrictEqual(saved.models, result.models)) {
    return saved
  }
  const { agentId, scope, source, models, checkedAt } = result
  try {
    await safeFileStore.writeText(path, JSON.stringify({ version: 1, agentId, scope, source, models, checkedAt }))
  } catch {
    logger.warn('[coding-agent] unable to persist model directory for %s', agentId)
    if (saved) return { ...saved, refreshStatus: 'error' as const }
  }
  return result
}

export function createModelDirectory() {
  const pending = new Map<string, Promise<CodingAgentModelCatalog>>()
  return async function directory(dataHome: string, definition: CodingAgentDefinition, env: NodeJS.ProcessEnv,
    refresh: boolean, discover: () => Promise<CodingAgentModelCatalog>): Promise<CodingAgentModelCatalog> {
    const path = directoryPath(dataHome, definition.id, env)
    const saved = await readDirectory(path, definition)
    if (saved && !refresh) return saved
    let work = pending.get(path)
    if (!work) {
      work = updateDirectory(path, saved, discover).finally(() => pending.delete(path))
      pending.set(path, work)
    }
    return structuredClone(await work)
  }
}

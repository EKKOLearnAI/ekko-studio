import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { logger } from '../../../studio/public/logging'
import { safeFileStore } from '../../../studio/public/safe-file-store'
import type { CodingAgentDefinition } from '../../contracts/definition'
import type { CodingAgentModelCatalog, CodingAgentModelScope, CodingAgentModelSource } from '../../contracts/models'
import { catalogFiles } from './identity'
import { normalizeModels } from './types'

const CACHE_VERSION = 1
const PRIVATE_CACHE_MODE = 0o600
const MODEL_SCOPES: ReadonlySet<CodingAgentModelScope> = new Set(['available', 'configured', 'builtin'])
const MODEL_SOURCES: ReadonlySet<CodingAgentModelSource> = new Set(['cli', 'app-server', 'control-protocol', 'sdk', 'acp', 'config'])

interface StoredDirectory {
  version: 1
  agentId: string
  scope: CodingAgentModelScope
  source: CodingAgentModelSource
  models: CodingAgentModelCatalog['models']
  checkedAt: string
}

// Only the picker uses this file. A restart or a token renewal in the same CLI
// home must not expire it. Runtime checks have a separate, stricter identity.
function directoryPath(dataHome: string, agent: CodingAgentDefinition['id'], env: NodeJS.ProcessEnv) {
  const paths = agent === 'zcode'
    ? [env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE]
    : catalogFiles(agent, env)
  const home = createHash('sha256').update(JSON.stringify([env.HOME, paths])).digest('hex')
  return join(dataHome, 'coding-agent', 'model-catalog', home, `${agent}.json`)
}

function isStoredDirectory(value: unknown, definition: CodingAgentDefinition): value is StoredDirectory {
  if (!value || typeof value !== 'object') return false
  const entry = value as Record<string, unknown>
  return entry.version === CACHE_VERSION
    && entry.agentId === definition.id
    && typeof entry.scope === 'string' && MODEL_SCOPES.has(entry.scope as CodingAgentModelScope)
    && typeof entry.source === 'string' && MODEL_SOURCES.has(entry.source as CodingAgentModelSource)
    && typeof entry.checkedAt === 'string' && Number.isFinite(Date.parse(entry.checkedAt))
    && Array.isArray(entry.models)
    && entry.models.every(model => model !== null && typeof model === 'object')
}

async function discardCorruptDirectory(
  path: string, raw: string, definition: CodingAgentDefinition, reason: string,
): Promise<undefined> {
  logger.debug('[coding-agent] ignoring corrupt model directory cache for %s (%s)', definition.id, reason)
  // The cache is disposable. Remove only the exact corrupt snapshot we read;
  // another concurrent refresh may already have replaced it atomically.
  await safeFileStore.removeTextIf(path, current => current === raw).catch(() => undefined)
  return
}

async function readDirectory(path: string, definition: CodingAgentDefinition): Promise<CodingAgentModelCatalog | undefined> {
  let raw: string
  try {
    raw = await safeFileStore.readText(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') {
      logger.debug('[coding-agent] unable to read model directory cache for %s (%s); treating as cache miss', definition.id, code || 'unknown')
    }
    return
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return discardCorruptDirectory(path, raw, definition, 'invalid JSON')
  }
  if (!isStoredDirectory(parsed, definition)) {
    return discardCorruptDirectory(path, raw, definition, 'invalid shape')
  }

  let models: CodingAgentModelCatalog['models']
  try {
    models = normalizeModels(parsed.models)
  } catch {
    return discardCorruptDirectory(path, raw, definition, 'invalid models')
  }
  if (!models.length || models.length !== parsed.models.length) {
    return discardCorruptDirectory(path, raw, definition, 'invalid models')
  }
  return {
    agentId: definition.id, name: definition.name, status: 'ready', cached: true,
    source: parsed.source, scope: parsed.scope, checkedAt: parsed.checkedAt, models,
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
    await safeFileStore.writeText(
      path,
      JSON.stringify({ version: CACHE_VERSION, agentId, scope, source, models, checkedAt }),
      { mode: PRIVATE_CACHE_MODE },
    )
  } catch {
    logger.warn('[coding-agent] unable to persist model directory for %s', agentId)
    if (saved) return { ...saved, refreshStatus: 'error' as const }
  }
  return result
}

type UpdateMode = 'refresh' | 'miss'
const pendingDirectories = new Map<string, Promise<CodingAgentModelCatalog>>()

// Concurrent callers for the same cache path share one directory update. The
// map lives at module scope so separately constructed discovery instances in
// one server process cannot race to overwrite the same cache file.
function startDirectoryUpdate(
  path: string,
  definition: CodingAgentDefinition,
  discover: () => Promise<CodingAgentModelCatalog>,
  mode: UpdateMode,
): Promise<CodingAgentModelCatalog> {
  const existing = pendingDirectories.get(path)
  if (existing) return existing
  const work = (async () => {
    const saved = await readDirectory(path, definition)
    // A cold miss may have raced with a refresh that already populated the
    // cache between the caller's read and this update starting.
    if (mode === 'miss' && saved) return saved
    return updateDirectory(path, saved, discover)
  })().finally(() => {
    if (pendingDirectories.get(path) === work) pendingDirectories.delete(path)
  })
  pendingDirectories.set(path, work)
  return work
}

export function createModelDirectory() {
  return async function directory(dataHome: string, definition: CodingAgentDefinition, env: NodeJS.ProcessEnv,
    refresh: boolean, discover: () => Promise<CodingAgentModelCatalog>): Promise<CodingAgentModelCatalog> {
    const path = directoryPath(dataHome, definition.id, env)
    if (refresh) return structuredClone(await startDirectoryUpdate(path, definition, discover, 'refresh'))
    const saved = await readDirectory(path, definition)
    if (saved) return saved
    return structuredClone(await startDirectoryUpdate(path, definition, discover, 'miss'))
  }
}

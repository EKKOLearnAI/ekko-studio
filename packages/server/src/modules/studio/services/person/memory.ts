import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { EkkoDatabaseManager } from '../../../../../../ekko-agent/src/database'
import { MemoryService } from '../../../../../../ekko-agent/src/memory/service'
import { SqliteMemoryStore } from '../../../../../../ekko-agent/src/memory/store'
import { createMemoryTools } from '../../../../../../ekko-agent/src/memory/tools'
import type { MemoryRuntimeIdentity } from '../../../../../../ekko-agent/src/memory/types'
import { getWebUiHome } from '../../public/config'
import { requirePersonSession } from '../../repositories/person-session-store'
import { personError } from '../../contracts/person'
import { personUser } from './catalog'
import { personUpdated } from '../../repositories/person-updates'

const stores = new Map<string, { service: MemoryService; store: SqliteMemoryStore }>()

/** Unclassified Bots retain the existing account store. Project stores have independent recall and write scopes. */
export function personMemory(userId: number, sessionId?: string) {
  if (!Number.isSafeInteger(userId) || userId < 1) throw personError('Invalid account', 403)
  personUser(userId)
  const projectId = sessionId ? requirePersonSession(userId, sessionId).project_id : null
  const root = join(getWebUiHome(), 'person', String(userId))
  const path = projectId ? join(root, 'projects', projectId, 'memory.db') : join(root, 'memory.db')
  const contextId = projectId ? `${userId}:project:${projectId}` : String(userId)
  let memory = stores.get(path)
  if (!memory) {
    const store = new SqliteMemoryStore(new EkkoDatabaseManager({ databasePath: path }))
    memory = { store, service: new MemoryService({ store, automaticRecallTokenBudget: 1000 }) }
    stores.set(path, memory)
  }
  const identity: MemoryRuntimeIdentity = {
    sessionId: sessionId || `person-memory-${userId}`, profileId: `person:${contextId}`,
    origin: { host: 'ekko-studio', namespace: 'person', contextId },
    recallScopes: [{ type: 'profile' }], writeScopes: [{ type: 'profile' }], defaultWriteScope: { type: 'profile' },
  }
  return { service: memory.service, identity }
}

export async function personMemories(userId: number, sessionId?: string) {
  const { service, identity } = personMemory(userId, sessionId)
  return service.list({ profileId: identity.profileId, scopes: identity.recallScopes, limit: 500 })
}

export async function forgetPersonMemory(userId: number, id: string, revision: number, sessionId?: string) {
  const { service, identity } = personMemory(userId, sessionId)
  const result = await service.forget({ id, expectedRevision: revision, identity, mode: 'hard', actor: 'user', reason: 'User deleted this Person memory.' })
  if (!result.deletedIds.length) throw personError(result.reason || 'Memory not found or changed', 409)
  personUpdated(userId)
  return result
}

/** Background coordinators receive read-only access to their Bot’s memory scope. */
export function personMemoryReadTools(userId: number, sessionId?: string) {
  const { service, identity } = personMemory(userId, sessionId)
  return createMemoryTools(service, { writable: false }).map(tool => ({ ...tool.definition,
    async execute(args: Record<string, unknown>) {
      personUser(userId)
      const result = await tool.execute(args, { sessionId: identity.sessionId, profileId: identity.profileId, memoryRecallScopes: identity.recallScopes })
      if (!result.ok) throw personError(result.error || result.content)
      return result.data ?? result.content
    },
  }))
}

export function deletePersonProjectMemory(userId: number, projectId: string) {
  if (!Number.isSafeInteger(userId) || userId < 1) throw personError('Invalid account', 403)
  if (!projectId || /[/\\]/.test(projectId) || projectId === '.' || projectId === '..') throw personError('Invalid project_id')
  const dir = join(getWebUiHome(), 'person', String(userId), 'projects', projectId)
  const path = join(dir, 'memory.db')
  const cached = stores.get(path)
  if (cached) {
    cached.store.close()
    stores.delete(path)
  }
  rmSync(dir, { recursive: true, force: true })
}

export function closePersonMemoryStores() {
  for (const { store } of stores.values()) store.close()
  stores.clear()
}

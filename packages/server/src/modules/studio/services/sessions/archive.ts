import { setImmediate } from 'node:timers/promises'
import { archiveTargetKey, type ArchiveResult, type ArchiveTarget } from '../../../../../../shared/session-archive'
import { getSession, setSessionArchived, type HermesSessionRow } from '../../public/sessions'
import { logger } from '../../public/logging'
import { publishSessionRemoval } from '../notifications/session-removal'

type AccessCheck = (session: HermesSessionRow) => { status: number; error: string } | undefined

// Both entry points archive metadata only. Running sessions keep their existing runtime.
export function archiveSession(id: string, checkAccess: AccessCheck, expectedProfile?: string) {
  const session = getSession(id)
  if (!session || (expectedProfile !== undefined && expectedProfile !== (session.profile || 'default'))) {
    return { code: 'not_found', status: 404, error: 'Session not found' } as const
  }
  const denial = checkAccess(session)
  if (denial) return { code: denial.status === 404 ? 'not_found' : 'forbidden', ...denial } as const
  if (session.source === 'global_agent') {
    return { code: 'global_agent', status: 400, error: 'Global agent sessions cannot be archived' } as const
  }
  // A batch can be retried after losing its response. Do not send duplicate removal events.
  if (expectedProfile !== undefined && session.is_archived) return { code: 'already_archived' } as const
  if (!setSessionArchived(id, true)) {
    return { code: 'failed', status: 500, error: 'Failed to archive session' } as const
  }
  publishSessionRemoval(session, 'archived')
  return { code: 'archived' } as const
}

export async function archiveSessions(targets: ArchiveTarget[], checkAccess: AccessCheck): Promise<ArchiveResult[]> {
  const results: ArchiveResult[] = []
  const seen = new Set<string>()
  for (const { id, profile } of targets) {
    const key = archiveTargetKey({ id, profile })
    if (seen.has(key)) continue
    seen.add(key)
    // App subscriptions queue up to 100 pending events. Let subscribers drain
    // between groups of synchronous SQLite writes, without limiting selection size.
    if (results.length && results.length % 50 === 0) await setImmediate()
    try {
      const { code } = archiveSession(id, checkAccess, profile)
      // Echo only the caller's identifiers, never another Profile's metadata.
      results.push({ id, profile, status: code })
    } catch (err) {
      logger.warn({ err, id }, '[sessions] failed to archive batch item')
      results.push({ id, profile, status: 'failed' })
    }
  }
  return results
}

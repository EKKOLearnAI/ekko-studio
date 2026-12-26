import type { HermesSessionRow } from '../../repositories/session-store'
import { setSessionTitleFromAgent } from '../../repositories/session-store'
import { listHermesSessionTitles } from '../../public/session-agent-runtime'
import { logger } from '../../public/logging'

// Hermes owns the title of the sessions it runs; the Studio snapshot only mirrors it.
const AGENT_TITLE_SOURCES = new Set(['cli', 'desktop'])
const SYNC_WARNING_INTERVAL_MS = 5 * 60 * 1000
const lastWarningAt = new Map<string, number>()

function warnSyncFailure(err: unknown, profile: string, step: 'read' | 'update'): void {
  const now = Date.now()
  if (now - (lastWarningAt.get(profile) || 0) < SYNC_WARNING_INTERVAL_MS) return
  lastWarningAt.set(profile, now)
  logger.warn(err, '[sessions] %s of Hermes session titles failed for profile %s', step, profile)
}

/**
 * Copy Agent-owned titles into Studio's local snapshot rows that still carry a
 * derived title. Returns once every candidate row was considered; rows without
 * an Agent title, user-renamed rows and other session sources stay untouched.
 */
export async function syncHermesSessionTitles(sessions: HermesSessionRow[]): Promise<void> {
  const byProfile = new Map<string, HermesSessionRow[]>()
  for (const session of sessions) {
    if (!session?.id || session.title_manually_set || !AGENT_TITLE_SOURCES.has(session.source)) continue
    const profile = session.profile || 'default'
    const group = byProfile.get(profile) || []
    group.push(session)
    byProfile.set(profile, group)
  }

  for (const [profile, group] of byProfile) {
    let titles: Record<string, string>
    try {
      titles = await listHermesSessionTitles(group.map(session => session.id), profile)
    } catch (err) {
      // The session list must keep working when the Agent state database is unreadable.
      warnSyncFailure(err, profile, 'read')
      continue
    }
    try {
      for (const session of group) {
        const title = titles[session.id]
        if (!title || title === session.title) continue
        if (setSessionTitleFromAgent(session.id, title)) session.title = title
      }
    } catch (err) {
      // A failed snapshot write must not turn the list endpoint into an error.
      warnSyncFailure(err, profile, 'update')
    }
  }
}
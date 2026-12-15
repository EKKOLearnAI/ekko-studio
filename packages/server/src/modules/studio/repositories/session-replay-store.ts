import { getDb } from '../infrastructure/database'
import { initSessionReplayTables } from '../infrastructure/database/session-replay-schema'
import { logger } from '../public/logging'

const REPLAY_EVENTS = new Set([
  'run.started',
  'message.delta',
  'message.interim',
  'reasoning.delta',
  'thinking.delta',
  'reasoning.available',
  'tool.started',
  'tool.completed',
  'tool.failed',
  'workspace.diff.completed',
  'approval.requested',
  'approval.resolved',
  'clarify.requested',
  'clarify.resolved',
  'subagent.start',
  'subagent.tool',
  'subagent.progress',
  'subagent.text',
  'subagent.thinking',
  'subagent.complete',
  'delegation.updated',
  'moa.reference',
  'moa.aggregating',
  'plan.updated',
  'run.completed',
  'run.failed',
])

export interface SessionReplayEvent {
  t: number
  event: string
  data: Record<string, unknown>
}

export interface SessionReplay {
  session_id: string
  run_marker: string
  user_role: string | null
  user_content: string | null
  started_at: number
  completed_at: number | null
  events: SessionReplayEvent[]
}

function database() {
  const db = getDb()
  if (!db) return null
  initSessionReplayTables(db)
  return db
}

function payloadForReplay(event: string, payload: unknown): Record<string, unknown> | null {
  if (/secret|sudo/i.test(event)) return null
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { event }
  const source = payload as Record<string, unknown>
  if (event !== 'message.delta' || !Object.prototype.hasOwnProperty.call(source, 'output')) {
    return source
  }
  const copy = { ...source }
  delete copy.output
  return copy
}

export function beginSessionReplay(
  sessionId: string,
  runMarker: string,
  user?: { role?: string | null; content?: string | null },
): void {
  const db = database()
  if (!db || !sessionId || !runMarker) return
  try {
    const stale = db.prepare(
      `SELECT run_marker FROM session_replay_runs
       WHERE session_id = ? AND status != 'ready' AND run_marker != ?`,
    ).all(sessionId, runMarker) as Array<{ run_marker: string }>
    const removeEvents = db.prepare(
      `DELETE FROM session_replay_events WHERE session_id = ? AND run_marker = ?`,
    )
    const removeRun = db.prepare(
      `DELETE FROM session_replay_runs WHERE session_id = ? AND run_marker = ?`,
    )
    for (const row of stale) {
      removeEvents.run(sessionId, row.run_marker)
      removeRun.run(sessionId, row.run_marker)
    }
    const existing = db.prepare(
      `SELECT user_content FROM session_replay_runs WHERE session_id = ? AND run_marker = ?`,
    ).get(sessionId, runMarker) as { user_content: string | null } | undefined
    const content = user?.content ?? null
    const role = user?.role ?? null
    if (!existing) {
      db.prepare(
        `INSERT INTO session_replay_runs
         (session_id, run_marker, status, user_role, user_content, started_at, completed_at)
         VALUES (?, ?, 'recording', ?, ?, ?, NULL)`,
      ).run(sessionId, runMarker, role, content, Date.now())
      return
    }
    if (content && !existing.user_content) {
      db.prepare(
        `UPDATE session_replay_runs SET user_role = COALESCE(user_role, ?), user_content = ?
         WHERE session_id = ? AND run_marker = ?`,
      ).run(role, content, sessionId, runMarker)
    }
  } catch (err) {
    logger.warn({ err, sessionId, runMarker }, '[session-replay] failed to open replay run')
  }
}

export function recordSessionReplayEmit(
  sessionId: string,
  runMarker: string,
  event: string,
  payload: unknown,
): void {
  if (!REPLAY_EVENTS.has(event)) return
  const db = database()
  if (!db || !sessionId || !runMarker) return
  const data = payloadForReplay(event, payload)
  if (!data) return
  let encoded: string
  try {
    encoded = JSON.stringify(data)
  } catch (err) {
    logger.warn({ err, sessionId, event }, '[session-replay] skipped event with non-serializable payload')
    return
  }
  if (encoded.length > 1_500_000) {
    logger.warn({ sessionId, event, bytes: encoded.length }, '[session-replay] skipped oversized event')
    return
  }
  try {
    const existing = db.prepare(
      `SELECT started_at, status FROM session_replay_runs WHERE session_id = ? AND run_marker = ?`,
    ).get(sessionId, runMarker) as { started_at: number; status: string } | undefined
    const startedAt = existing?.started_at || Date.now()
    if (!existing) {
      db.prepare(
        `INSERT INTO session_replay_runs
         (session_id, run_marker, status, user_role, user_content, started_at, completed_at)
         VALUES (?, ?, 'recording', NULL, NULL, ?, NULL)`,
      ).run(sessionId, runMarker, startedAt)
    }
    const seqRow = db.prepare(
      `SELECT COALESCE(MAX(seq), 0) AS seq FROM session_replay_events
       WHERE session_id = ? AND run_marker = ?`,
    ).get(sessionId, runMarker) as { seq: number }
    db.prepare(
      `INSERT INTO session_replay_events
       (session_id, run_marker, seq, t_offset_ms, event, payload_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(sessionId, runMarker, Number(seqRow?.seq || 0) + 1, Math.max(0, Date.now() - startedAt), event, encoded)
    if (event === 'run.completed' || event === 'run.failed') {
      const completedAt = Date.now()
      db.exec('BEGIN')
      try {
        db.prepare(
          `UPDATE session_replay_runs SET status = 'ready', completed_at = ?
           WHERE session_id = ? AND run_marker = ?`,
        ).run(completedAt, sessionId, runMarker)
        db.prepare(
          `DELETE FROM session_replay_events
           WHERE session_id = ? AND run_marker != ?`,
        ).run(sessionId, runMarker)
        db.prepare(
          `DELETE FROM session_replay_runs
           WHERE session_id = ? AND run_marker != ?`,
        ).run(sessionId, runMarker)
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    }
  } catch (err) {
    logger.warn({ err, sessionId, runMarker, event }, '[session-replay] failed to record event')
  }
}

export function getLatestSessionReplay(sessionId: string): SessionReplay | null {
  const db = database()
  if (!db || !sessionId) return null
  const run = db.prepare(
    `SELECT session_id, run_marker, user_role, user_content, started_at, completed_at
     FROM session_replay_runs
     WHERE session_id = ? AND status = 'ready'
     ORDER BY completed_at DESC
     LIMIT 1`,
  ).get(sessionId) as Omit<SessionReplay, 'events'> | undefined
  if (!run) return null
  const rows = db.prepare(
    `SELECT t_offset_ms, event, payload_json
     FROM session_replay_events
     WHERE session_id = ? AND run_marker = ?
     ORDER BY seq ASC`,
  ).all(run.session_id, run.run_marker) as Array<{ t_offset_ms: number; event: string; payload_json: string }>
  const events: SessionReplayEvent[] = []
  for (const row of rows) {
    try {
      const data = JSON.parse(row.payload_json) as Record<string, unknown>
      events.push({ t: Number(row.t_offset_ms) || 0, event: row.event, data })
    } catch {
      logger.warn({ sessionId, event: row.event }, '[session-replay] skipped corrupt event')
    }
  }
  return { ...run, events }
}

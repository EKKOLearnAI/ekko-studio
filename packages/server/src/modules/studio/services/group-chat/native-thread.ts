import { createHash, randomUUID } from 'node:crypto'
import { createSession, getSession } from '../../repositories/session-store'
import { getDb } from '../../infrastructure/database'
import { groupTaskId } from '../../repositories/group-tasks'

export interface ThreadTarget {
  agentId: string
  profile: string
  agent: string
  agentMode: string
  provider?: string
  model?: string
  apiMode?: string
  agentPreset?: string
  reasoningEffort?: string
  description?: string
}

export function nativeScope(
  roomId: string,
  taskId: string,
  member: number,
  target: ThreadTarget,
  workspace: string,
  seed: string,
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'task-only-v2', // Never resume a thread previously seeded with the mixed room summary.
        roomId,
        taskId,
        member,
        target.agentId,
        target.profile,
        target.agent,
        target.agentMode,
        target.provider,
        target.model,
        target.apiMode,
        target.agentPreset,
        target.reasoningEffort,
        target.description,
        workspace,
        seed,
      ]),
    )
    .digest('hex')
}

// Native conversation IDs stay on the host. Approval routes, capabilities and Studio session
// IDs remain per invocation. Only a locally authenticated member can re-enter their own thread.
export function openNativeThread(
  roomId: string,
  taskId: string,
  member: number,
  target: ThreadTarget,
  workspace: string,
  seed: string,
  sessionId: string,
) {
  if (!['codex', 'claude'].includes(target.agent)) return
  const db = getDb()
  if (!db || groupTaskId(db, roomId, taskId) !== taskId) return
  const scope = nativeScope(roomId, taskId, member, target, workspace, seed)
  const old = db
    .prepare('SELECT agentSession,nativeSession FROM gc_task_sessions WHERE roomId=? AND taskId=? AND scope=?')
    .get(roomId, taskId, scope)
  createSession({
    id: sessionId,
    source: 'group_chat',
    profile: target.profile,
    user_id: member,
    studio_user_id: member,
    agent: target.agent,
    agent_mode: target.agentMode,
    workspace,
    model: target.model,
    provider: target.provider,
    api_mode: target.apiMode,
    agent_session_id: old?.agentSession ? String(old.agentSession) : 'coding_agent_gc_' + randomUUID(),
    agent_native_session_id: String(old?.nativeSession || ''),
  })
  return (ok: boolean) => {
    const run = getSession(sessionId)
    if (!ok || !run?.agent_native_session_id) {
      // A vanished provider thread must not permanently block the task or trigger an automatic retry.
      db.prepare('DELETE FROM gc_task_sessions WHERE scope=?').run(scope)
      return
    }
    if (run.source !== 'group_chat' || groupTaskId(db, roomId, taskId) !== taskId) return
    db.prepare(
      `INSERT INTO gc_task_sessions(scope,roomId,taskId,agentSession,nativeSession) VALUES(?,?,?,?,?)
      ON CONFLICT(scope) DO UPDATE SET agentSession=excluded.agentSession,nativeSession=excluded.nativeSession`,
    ).run(scope, roomId, taskId, run.agent_session_id || '', run.agent_native_session_id)
  }
}

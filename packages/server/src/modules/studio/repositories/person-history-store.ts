import { personError } from '../contracts/person'
import { ownsPersonSession } from '../contracts/person-session'
import { COMPRESSION_SNAPSHOT_TABLE, TASK_PLANS_TABLE, RUN_USAGE_TABLE, SESSION_UPLOADS_TABLE,
  WORKSPACE_RUN_CHANGES_TABLE, WORKSPACE_RUN_CHANGE_FILES_TABLE } from '../infrastructure/database/schemas'
import { personDb, personTransaction } from './person-store'
import { getSession } from './session-store'
import { PERSON_STAGE_PENDING_WORK_SQL } from './person-stage-store'
import { PERSON_TASK_RUNNING_SQL } from './person-presence-store'
import { projectPersonSessions, requirePersonSession } from './person-session-store'
import { hasProjectCollaboration } from './person-projects'

export function personHasPendingWork(userId: number, sessionId = ''): boolean {
  if (personDb().prepare(`SELECT 1 FROM person_flows f JOIN person_stages member ON member.flow_id=f.id
    WHERE f.owner_user_id=? AND f.state IN ('active','failed') AND (?='' OR member.session_id=? OR f.creator_session_id=?)
    AND (f.state='active' OR EXISTS(SELECT 1 FROM person_stages s WHERE s.flow_id=f.id AND s.group_position=f.current_position
      AND (?='' OR s.session_id=? OR (member.session_id=? AND member.group_position<f.current_position AND member.result_message_id IS NOT NULL))
      AND ${PERSON_STAGE_PENDING_WORK_SQL})) LIMIT 1`)
    .get(userId,sessionId,sessionId,sessionId,sessionId,sessionId,sessionId)) return true
  return !!personDb().prepare(`SELECT 1 FROM session_tasks t WHERE t.owner_user_id=? AND t.bot_id=? AND (?='' OR t.session_id=?) AND (${PERSON_TASK_RUNNING_SQL}) LIMIT 1`)
    .get(userId, `person:${userId}`, sessionId, sessionId)
}

export function personHistorySessions(userId: number, sessionId: string) {
  return personDb().prepare(`SELECT id FROM sessions WHERE CAST(studio_user_id AS TEXT)=? AND
    (id=? OR id IN (SELECT e.session_id FROM person_executions e JOIN session_tasks t ON t.id=e.task_id WHERE t.owner_user_id=? AND t.session_id=?) OR id IN (SELECT a.session_id FROM person_acceptance_attempts a JOIN person_executions e ON e.id=a.execution_id JOIN session_tasks t ON t.id=e.task_id WHERE t.owner_user_id=? AND t.session_id=?))`)
    .all(String(userId), sessionId, userId, sessionId, userId, sessionId) as { id: string }[]
}

/** Remove one conversation's task graph atomically; account resources and other conversations remain. */
export function clearPersonHistory(userId: number, mainId: string, historyRevision: number, remove = false) {
  return personTransaction(() => {
    const main = getSession(mainId)
    if (!ownsPersonSession(userId, main)) throw personError('Session not found', 404)
    if (main!.history_revision !== historyRevision) throw personError('Conversation changed; reload and retry', 409)
    if (personHasPendingWork(userId, mainId)) throw personError('Wait for Person tasks and result delivery to finish', 409)
    return clearPersonSessionRows(userId, mainId, remove)
  })
}

/** Called inside the project deletion transaction. Check every Bot before removing any data. */
export function deletePersonProjectHistory(userId: number, projectId: string, isBusy: (sessionId: string) => boolean) {
  const db = personDb()
  const botIds = projectPersonSessions(userId, projectId).map(row => row.id)
  for (const id of botIds) {
    requirePersonSession(userId, id)
    if (isBusy(id) || personHasPendingWork(userId, id) || hasProjectCollaboration(userId, id)) {
      throw personError('Finish or stop active Bot work before deleting this project', 409)
    }
  }
  // A flow belongs to its creator. A former participant may have moved to another project.
  const ids = JSON.stringify(botIds)
  const flows = 'SELECT id FROM person_flows WHERE owner_user_id=? AND creator_session_id IN (SELECT value FROM json_each(?))'
  const stages = `SELECT id FROM person_stages WHERE flow_id IN (${flows})`
  db.prepare(`DELETE FROM person_operations WHERE owner_user_id=? AND (
    json_extract(result_json,'$.creator_session_id') IN (SELECT value FROM json_each(?)) OR
    json_extract(result_json,'$.session_id') IN (SELECT value FROM json_each(?)))`).run(userId, ids, ids)
  for (const table of ['person_stage_tasks', 'person_stage_results', 'person_stage_confirmations'])
    db.prepare(`DELETE FROM ${table} WHERE stage_id IN (${stages})`).run(userId, ids)
  for (const table of ['person_stage_deliveries', 'person_flow_runs', 'person_stages'])
    db.prepare(`DELETE FROM ${table} WHERE flow_id IN (${flows})`).run(userId, ids)
  db.prepare(`DELETE FROM person_flows WHERE id IN (${flows})`).run(userId, ids)
  const removed = botIds.map(id => clearPersonSessionRows(userId, id, true))
  return { botIds, sessionIds: removed.flatMap(row => row.sessionIds),
    deletedTasks: removed.reduce((total, row) => total + row.deletedTasks, 0) }
}

/** Caller has checked ownership and pending work under the same write lock. */
function clearPersonSessionRows(userId: number, mainId: string, remove: boolean) {
  const db = personDb()
  const rows = personHistorySessions(userId, mainId)
  db.prepare('DELETE FROM person_occurrences WHERE schedule_id IN (SELECT id FROM person_schedules WHERE owner_user_id=? AND session_id=?)').run(userId, mainId)
  db.prepare('DELETE FROM person_schedules WHERE owner_user_id=? AND session_id=?').run(userId, mainId)
  const tasks = db.prepare('SELECT id FROM session_tasks WHERE owner_user_id=? AND session_id=?').all(userId, mainId)
  db.prepare('DELETE FROM person_acceptance_tasks WHERE development_task_id IN (SELECT id FROM session_tasks WHERE owner_user_id=? AND session_id=?) OR verification_task_id IN (SELECT id FROM session_tasks WHERE owner_user_id=? AND session_id=?)').run(userId,mainId,userId,mainId)
  for (const task of tasks) {
    db.prepare('DELETE FROM person_occurrences WHERE schedule_id IN (SELECT id FROM person_schedules WHERE task_id=?)').run(task.id)
    for (const table of ['person_acceptance_attempts', 'person_acceptance', 'person_task_returns', 'person_deliveries', 'person_events'])
      db.prepare(`DELETE FROM ${table} WHERE execution_id IN (SELECT id FROM person_executions WHERE task_id=?)`).run(task.id)
    db.prepare("DELETE FROM person_operations WHERE owner_user_id=? AND (json_extract(result_json,'$.task.id')=? OR json_extract(result_json,'$.task_id')=?)").run(userId, task.id, task.id)
    for (const table of ['person_interactions', 'person_schedules', 'person_task_origins', 'person_task_redirects', 'person_executions', 'person_stage_tasks'])
      db.prepare(`DELETE FROM ${table} WHERE task_id=?`).run(task.id)
  }
  for (const { id } of rows) {
    db.prepare('DELETE FROM person_flow_runs WHERE session_id=?').run(id)
    for (const table of ['messages', TASK_PLANS_TABLE, 'session_tasks', COMPRESSION_SNAPSHOT_TABLE, RUN_USAGE_TABLE,
      SESSION_UPLOADS_TABLE, WORKSPACE_RUN_CHANGE_FILES_TABLE, WORKSPACE_RUN_CHANGES_TABLE,
      'person_context_chunks', 'person_context_summaries', 'person_context_progress']) {
      db.prepare(`DELETE FROM ${table} WHERE session_id=?`).run(id)
    }
    if (remove || id !== mainId) {
      db.prepare('DELETE FROM person_conversation_settings WHERE session_id=?').run(id)
      db.prepare('DELETE FROM sessions WHERE id=?').run(id)
    }
  }
  if (!remove) db.prepare(`UPDATE sessions SET history_revision=history_revision+1,history_cleared_at=?,
    task_summary_revision=task_summary_revision+1,task_summary_updated_at=0,
    message_count=0,tool_call_count=0,preview='',last_active=started_at WHERE id=?`).run(Date.now(), mainId)
  return { sessionIds: rows.map(row => row.id), deletedTasks: tasks.length }
}

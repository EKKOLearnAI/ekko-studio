import { personError, type PersonTask, type PersonTaskOrigin } from '../../contracts/person'
import { personRequirements } from '../../contracts/person-flow'
import { personDb } from '../../repositories/person-store'
import { abortCancelledPersonReturns } from './delivery'

// A linked verifier and developer share one acceptance cycle. Neither may
// restart the other while the user is directing that cycle.
function controlGroup(task: PersonTask) {
  const root = personRequirements(task).verification_for?.task_id || task.id
  const link = personDb().prepare('SELECT verification_task_id FROM person_acceptance_tasks WHERE development_task_id=?').get(root)
  return link ? [root, String(link.verification_task_id)] : [root]
}

/** In the admission transaction. A rejected send must not change ownership. */
export function takeManualControl(task: PersonTask) {
  const db = personDb()
  for (const id of controlGroup(task)) {
    db.prepare(`UPDATE session_tasks SET manual_control=1, revision=revision+?,updated_at=?
      WHERE id=? AND owner_user_id=? AND manual_control=0`).run(id === task.id ? 0 : 1, Date.now(), id, task.owner_user_id)
    db.prepare(`UPDATE person_deliveries SET state='cancelled',updated_at=?
      WHERE owner_user_id=? AND state IN ('waiting','pending','queued')
      AND execution_id IN (SELECT id FROM person_executions WHERE task_id=?)`).run(Date.now(),task.owner_user_id,id)
  }
}

export function abortManualReports(task: PersonTask) {
  for (const id of controlGroup(task)) abortCancelledPersonReturns(task.owner_user_id, id)
}

/** A result callback, saved origin or main turn already running at takeover
 * cannot take back control. The user can request new work from the owning Bot. */
export function canResumeManualTask(task: Pick<PersonTask, 'session_id' | 'updated_at'>, origin?: PersonTaskOrigin) {
  return !!origin?.userTurnStartedAt && !origin.returnExecutionId && !origin.stage && !origin.turnSignal?.aborted
    && origin.sessionId === task.session_id && origin.userTurnStartedAt >= task.updated_at
}

/** Called within the requested action's transaction. A failed admission rolls
 * back the switch and no historical delivery is ever requeued. */
export function resumeForUserRequest(task: PersonTask, origin?: PersonTaskOrigin) {
  if (!task.manual_control) return
  if (!canResumeManualTask(task, origin)) throw personError('This task requires a new request in its Bot conversation', 403)
  for (const id of controlGroup(task)) {
    personDb().prepare(`UPDATE session_tasks SET manual_control=0,revision=revision+?,updated_at=?
      WHERE id=? AND owner_user_id=? AND manual_control=1`).run(id === task.id ? 0 : 1, Date.now(), id, task.owner_user_id)
  }
}

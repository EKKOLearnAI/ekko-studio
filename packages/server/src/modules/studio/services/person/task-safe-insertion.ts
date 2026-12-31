import type { PersonExecution, PersonTask } from '../../contracts/person'
import { personRequirements } from '../../contracts/person-flow'
import type { SteeringOutcome } from '../../contracts/runs/session'
import { personRuntime, type PersonSafeInsertion } from '../../public/person-runtime'
import { getPersonExecution, getPersonTask, personDb, personEvent, personTransaction } from '../../repositories/person-store'
import { personUpdated } from '../../repositories/person-updates'
import { assertPersonStageTask } from '../../repositories/person-stage-store'
import { logger } from '../../public/logging'

export function personRunIdentity(run: PersonExecution) {
  const started = personDb().prepare("SELECT payload FROM person_events WHERE execution_id=? AND kind='run.started' ORDER BY id DESC LIMIT 1").get(run.id)
  const identity = started ? JSON.parse(String(started.payload)) : {}
  return { expectedRunId: String(identity.run_id || ''), expectedRunMarker: String(identity.run_marker || '') || undefined }
}

/** Only offer an insertion into the worker that owns this exact conversation and brief. */
export function safeInsertionFor(task: PersonTask, run: PersonExecution) {
  const offer = personRuntime().safeInsertion
  const requirements = personRequirements(task)
  if (!offer || task.execution_id !== run.id || task.status !== 'open' || task.requirements_revision !== run.requirements_revision
    || !['running','waiting_person','waiting_user','waiting_approval'].includes(run.state)
    || (run.insertion_queue_id && run.insertion_phase !== 'failed') || requirements.acceptance?.enabled || requirements.verification_for
    || requirements.flow?.stopped || ['waiting','cancelling'].includes(task.redirect_state || '')) return
  const identity = personRunIdentity(run)
  if (!identity.expectedRunId) return
  const selection = JSON.parse(run.selection_json)
  return (target: PersonExecution) => {
    if (target.state !== 'pending' || !target.input_json || target.task_id !== task.id || target.owner_user_id !== run.owner_user_id
      || target.session_id !== run.session_id || target.requirements_revision !== run.requirements_revision
      || target.selection_json !== run.selection_json || target.workspace !== run.workspace) return
    return offer({ ...identity, sessionId: run.session_id, queueId: target.id, input: JSON.parse(target.input_json), selection })
  }
}

const unconfirmed = 'Safe insertion delivery unconfirmed. Check the conversation before resending.'

/** An adapter may announce its capability after startup. Only this worker may claim its Bot additions. */
export async function offerPendingBotInput(run: PersonExecution) {
  try {
    const db = personDb()
    const pending = db.prepare(`SELECT id FROM person_executions WHERE task_id=? AND state='pending' AND auto_insert_for=?
      ORDER BY created_at,rowid LIMIT 1`).get(run.task_id, run.id)
    if (!pending) return
    const dispatch = personTransaction(() => {
      const active = getPersonExecution(run.owner_user_id, run.id)
      if (active.generation !== run.generation) return
      assertPersonStageTask(run.owner_user_id, run.task_id)
      const task = getPersonTask(run.owner_user_id, run.task_id)
      const target = getPersonExecution(run.owner_user_id, String(pending.id))
      if (target.auto_insert_for !== active.id) return
      const offer = safeInsertionFor(task, active)?.(target)
      if (offer) return reserveSafeInsertion(active, target, offer)
    })
    if (dispatch) {
      personUpdated(run.owner_user_id)
      await dispatch()
    }
  } catch (error) { logger.warn(error, 'Bot safe insertion unavailable') }
}

/** A steering receipt consumes the durable follow-up only once. The original worker keeps its lease. */
export function settlePersonSteering(run: PersonExecution, outcome: SteeringOutcome) {
  const db = personDb()
  return personTransaction(() => {
    const actual = getPersonExecution(run.owner_user_id, run.id)
    if (actual.generation !== run.generation || !actual.insertion_queue_id || actual.insertion_queue_id !== run.insertion_queue_id || actual.insertion_phase !== 'steering') return false
    const target = getPersonExecution(run.owner_user_id, actual.insertion_queue_id)
    if (target.state !== 'pending' || target.task_id !== run.task_id || target.session_id !== run.session_id) return false
    const now = Date.now()
    db.prepare("UPDATE person_executions SET insertion_queue_id='',insertion_phase='',insertion_error=? WHERE id=?")
      .run(outcome === 'unknown' ? 'delivery_unconfirmed' : outcome === 'rejected' ? 'boundary_unavailable' : '', run.id)
    if (outcome === 'injected') {
      // Keep the idempotency receipt, but never select it as a separate completed turn.
      db.prepare("UPDATE person_executions SET state='finished',insertion_phase='injected',updated_at=? WHERE id=?").run(now, target.id)
      // The only result will come from the active worker. Carry the new Bot context
      // or the trusted manual adjustment with that result, just as a new turn would.
      db.prepare(`UPDATE person_deliveries SET origin_json=(SELECT origin_json FROM person_deliveries WHERE execution_id=?),updated_at=?
        WHERE execution_id=? AND state IN ('waiting','cancelled') AND EXISTS(SELECT 1 FROM person_deliveries WHERE execution_id=? AND state IN ('waiting','cancelled'))`)
        .run(target.id, now, run.id, target.id)
      const manual = db.prepare("SELECT payload FROM person_events WHERE owner_user_id=? AND execution_id=? AND kind='user.followup'").get(run.owner_user_id, target.id)
      if (manual) personEvent(actual, 'user.followup', JSON.parse(String(manual.payload)))
      db.prepare("UPDATE person_deliveries SET state='cancelled',updated_at=? WHERE execution_id=? AND state='waiting'").run(now, target.id)
    } else if (outcome === 'unknown') {
      db.prepare("UPDATE person_executions SET state='failed',error=?,updated_at=? WHERE id=?").run(unconfirmed, now, target.id)
      db.prepare("UPDATE person_deliveries SET state='pending',updated_at=? WHERE execution_id=? AND state='waiting'").run(now, target.id)
    }
    personEvent(actual, 'queue.steering', { queue_id: target.id, outcome })
    db.prepare('UPDATE session_tasks SET revision=revision+1,updated_at=? WHERE id=?').run(now, run.task_id)
    personUpdated(run.owner_user_id)
    if (outcome === 'injected') queueMicrotask(() => void offerPendingBotInput(actual))
    return true
  })
}

/** Reserve inside the admission transaction. No native IO until the commit succeeds. */
export function reserveSafeInsertion(run: PersonExecution, target: PersonExecution, offer: PersonSafeInsertion) {
  const db = personDb()
  const phase = offer.kind === 'steering' ? 'steering' : 'safe_requesting'
  db.prepare("UPDATE person_executions SET auto_insert_for='' WHERE id=?").run(target.id)
  db.prepare("UPDATE person_executions SET insertion_queue_id=?,insertion_phase=?,insertion_error='' WHERE id=?")
    .run(target.id, phase, run.id)
  if (offer.kind === 'boundary') {
    // A native terminal event may beat its acknowledgement.
    db.prepare('UPDATE person_executions SET queue_priority=(SELECT COALESCE(MAX(queue_priority),0)+1 FROM person_executions WHERE task_id=?) WHERE id=?')
      .run(run.task_id, target.id)
  }
  return async () => {
    if (offer.kind === 'steering') {
      const reserved = { ...run, insertion_queue_id: target.id }
      const settle = (outcome: SteeringOutcome) => settlePersonSteering(reserved, outcome)
      try { offer.send(settle) } catch { settle('unknown') }
      return
    }
    const result = await offer.request().catch(() => ({ status: 'unavailable', phase: undefined }))
    const accepted = ['accepted','already_pending'].includes(result.status)
    personTransaction(() => {
      const next = result.phase === 'tool_batch' ? 'safe_waiting_for_tool_batch' : 'safe_stopping_current_turn'
      const changed = db.prepare(`UPDATE person_executions SET insertion_queue_id=?,insertion_phase=?,insertion_error=?
        WHERE id=? AND generation=? AND insertion_queue_id=? AND insertion_phase='safe_requesting'`)
        .run(accepted ? target.id : '', accepted ? next : '', accepted ? '' : 'boundary_unavailable', run.id, run.generation, target.id)
      if (!changed.changes) return
      if (!accepted) db.prepare("UPDATE person_executions SET queue_priority=? WHERE id=? AND state='pending'").run(target.queue_priority || 0, target.id)
      personUpdated(run.owner_user_id)
    })
  }
}

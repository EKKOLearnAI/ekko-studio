import { takeManualControl, abortManualReports, resumeForUserRequest } from './manual-control'
import { initialPersonAcceptanceRequest, parsePersonAcceptance } from './acceptance-config'
import { validateBotVerifier, queueBotVerification, cancelBotAcceptance, interruptBotVerification, botAcceptance, prepareBotAcceptanceDecision, recordBotAcceptanceDecision } from './bot-acceptance'
import { interruptPersonAcceptance, personAcceptanceSessions } from '../../repositories/person-acceptance-store'
import { randomUUID } from 'node:crypto'
import { personError, personRevision, personText } from '../../contracts/person'
import type { PersonExecution, PersonTask, PersonTaskOrigin } from '../../contracts/person'
import { personDb, personTransaction, personSettings, getPersonExecution, replayPersonOperation, adoptPersonGoal, personOperation, getPersonTask, personTaskRunning, createPersonTask, updatePersonTask, enqueuePersonExecution, personEvent } from '../../repositories/person-store'
import { personRuntime } from '../../public/person-runtime'
import { personUpdated } from '../../repositories/person-updates'
import { logger } from '../../public/logging'
import { personTurnWorkspace } from './workspace'
import { validatePersonSelection } from './catalog'
import { selectPersonExecutionAgent } from './agents'
import { savePersonTaskOrigin, assertPersonDeliveryOrigin, stopPersonTaskReturns, readyPersonDelivery, abortCancelledPersonReturns } from './delivery'
import { requirePersonSession, requireProjectPeer } from '../../repositories/person-session-store'
import { personRequirements } from '../../contracts/person-flow'
import { advancePersonFlow, assertPersonTaskActor, plannedPersonFlow, stopPersonFlow } from './task-flow'
import { getPersonFlow, assertPersonStage, assertPersonStageTask, linkPersonStageTask, personTaskStage } from '../../repositories/person-stage-store'

const running = new Map<string, AbortController>()
const stopping = new Map<string, Promise<void>>()
export function personRunSignal(run: PersonExecution) { const controller = new AbortController(); running.set(run.id, controller); return controller }
export function releasePersonRun(id: string) { running.delete(id) }

/** Called inside the operation transaction, before any native stop side effects. */
function requestStop(userId: number, taskId: string, executionId: string, source: 'task' | 'chat' = 'task') {
  const run = getPersonExecution(userId, executionId)
  const task = getPersonTask(userId, taskId)
  if (run.task_id !== taskId || task.execution_id !== run.id) throw personError('Execution changed; query the task again', 409)
  const db = personDb()
  // Task Stop keeps one final notice. Composer Stop also silences the current
  // report and its worker, even if native acknowledgement arrives after restart.
  const now = Date.now()
  const retired = db.prepare(`UPDATE person_deliveries SET state='cancelled',updated_at=?
    WHERE owner_user_id=? AND state IN ('waiting','pending','queued') AND execution_id IN (
      SELECT id FROM person_executions WHERE task_id=? AND (
        ?='chat' OR state IN ('failed','interrupted') OR (state='pending' AND id!=?)
      )
    )`).run(now, userId, taskId, source, run.id)
  if (['failed','interrupted','finished'].includes(run.state)) {
    if (!retired.changes || (source === 'task' && run.state === 'finished')) throw personError('Execution is no longer running', 409)
    // Only reporting remains. Keep the actual worker outcome in history.
    if (run.state === 'finished') {
      cancelBotAcceptance(task, 'Acceptance stopped by user')
      interruptBotVerification(run, 'Verification stopped by user')
    }
    db.prepare('UPDATE person_executions SET stop_requested=1 WHERE id=?').run(run.id)
    db.prepare('UPDATE session_tasks SET revision=revision+1,updated_at=? WHERE id=?').run(now,taskId)
    return { task: getPersonTask(userId, taskId), execution: getPersonExecution(userId, executionId) }
  }
  // Record intent before aborting. Runtime recovery also uses "stopping", but
  // only an explicit stop fences subsequent work from background callbacks.
  db.prepare("UPDATE person_executions SET stop_requested=1 WHERE task_id=? AND (id=? OR state='pending')").run(taskId, run.id)
  if (run.state !== 'stopping' || !run.stop_requested) {
    const stopBeforeStart = ['pending','queued'].includes(run.state)
    db.prepare("UPDATE person_task_redirects SET state='cancelling',updated_at=? WHERE task_id=? AND state='waiting'").run(now,taskId)
    // An explicit stop can arrive while lease recovery is already stopping the
    // worker. Keep its in-flight acknowledgement valid and still drain the queue.
    if (run.state !== 'stopping') {
      db.prepare('UPDATE person_executions SET state=?,generation=generation+1,updated_at=? WHERE id=?')
        .run(stopBeforeStart ? 'interrupted' : 'stopping', now, run.id)
    }
    db.prepare("UPDATE person_executions SET state='interrupted',generation=generation+1,updated_at=? WHERE task_id=? AND state='pending'").run(now, taskId)
    if (stopBeforeStart) {
      db.prepare("UPDATE person_executions SET error=? WHERE id=? AND state='interrupted' AND error=''")
        .run('Task stopped before execution', run.id)
      db.prepare("UPDATE person_deliveries SET state='pending',error='',updated_at=? WHERE execution_id=? AND state IN ('waiting','pending','queued')")
        .run(now, run.id)
      personEvent(getPersonExecution(userId, run.id), 'run.interrupted', {
        execution_id: run.id,
        error: 'Task stopped before execution',
      })
    }
    const cancelled = db.prepare("SELECT e.* FROM person_executions e JOIN person_acceptance a ON a.execution_id=e.id WHERE e.task_id=? AND e.state='interrupted' AND a.state='pending'").all(taskId) as unknown as PersonExecution[]
    for (const cancelledRun of cancelled) interruptPersonAcceptance(cancelledRun,'Queued task input stopped before execution')
    db.prepare('UPDATE session_tasks SET revision=revision+1,updated_at=? WHERE id=?').run(now, taskId)
    db.prepare("UPDATE person_interactions SET state='expired',revision=revision+1 WHERE execution_id=? AND state='pending'").run(run.id)
    if (!stopBeforeStart) {
      db.prepare("UPDATE person_deliveries SET state='waiting',error='',updated_at=? WHERE execution_id=? AND state IN ('waiting','pending','queued')").run(now, run.id)
    }
    if (run.occurrence_id) db.prepare('UPDATE person_occurrences SET state=? WHERE id=?').run(run.state === 'queued' ? 'interrupted' : 'stopping', run.occurrence_id)
  }
  return { task: getPersonTask(userId, taskId), execution: getPersonExecution(userId, executionId) }
}

/** A durable stopping intent blocks new work until the native runtime acknowledges it. */
export function acknowledgePersonStop(run: PersonExecution): Promise<void> {
  const pending = stopping.get(run.id)
  if (pending) return pending
  const actual = getPersonExecution(run.owner_user_id, run.id)
  if (actual.state !== 'stopping' || actual.generation !== run.generation) return Promise.resolve()
  const result = Promise.resolve().then(async () => {
    running.get(run.id)?.abort(new Error('Person task stopped'))
    for (const session of personAcceptanceSessions(run)) await personRuntime().stop(session)
    interruptPersonAcceptance(run, 'Task stopped; acceptance is incomplete')
    interruptBotVerification(run,'Verification task stopped; acceptance is incomplete')
    personTransaction(() => {
      const changed = personDb().prepare("UPDATE person_executions SET state='interrupted',lease_until=0,updated_at=? WHERE id=? AND generation=? AND state='stopping'")
        .run(Date.now(), run.id, run.generation)
      if (changed.changes) {
        personDb().prepare("UPDATE person_executions SET error=? WHERE id=? AND state='interrupted' AND error=''")
          .run('Task stopped before completion', run.id)
        personEvent(getPersonExecution(run.owner_user_id, run.id), 'run.interrupted', {
          execution_id: run.id,
          error: 'Task stopped before completion',
        })
        if (run.occurrence_id) personDb().prepare("UPDATE person_occurrences SET state='interrupted' WHERE id=?").run(run.occurrence_id)
        readyPersonDelivery(getPersonExecution(run.owner_user_id, run.id))
      }
    })
    personUpdated(run.owner_user_id)
  }).finally(() => stopping.delete(run.id))
  stopping.set(run.id, result)
  return result
}
export interface PersonTaskResult { task: PersonTask; execution?: PersonExecution }
export async function applyPersonTask(userId: number, input: Record<string, unknown>, boundTask?: string, origin?: PersonTaskOrigin): Promise<PersonTaskResult> {
  const action = personText(input.action, 'action', 30)
  if (!['create','adopt','update','start','stop','close','reopen','advance','configure_acceptance','verify','record_acceptance'].includes(action)) throw personError('Unsupported task action')
  if (Object.hasOwn(input, 'creator_session_id')) throw personError('Creator is assigned by the host')
  if (!['create','adopt'].includes(action) && (Object.hasOwn(input, 'next_steps') || Object.hasOwn(input, 'return_expectation'))) throw personError('Flow is fixed at creation')
  if (action === 'advance' && ['session_id','goal','agent_id','start'].some(key => Object.hasOwn(input, key))) throw personError('Advance uses the saved next step')
  const key = personText(input.idempotency_key, 'idempotency_key', 200)
  if (boundTask && (input.task_id !== boundTask || action === 'create' || action === 'adopt')) throw personError('Task is outside this coordinator scope', 403)
  const targetSession = ['create', 'adopt'].includes(action) ? String(input.session_id || origin?.sessionId || '') : getPersonTask(userId, String(input.task_id)).session_id
  if (origin && action === 'record_acceptance') {
    const assigned = personRequirements(getPersonTask(userId, String(input.task_id))).acceptance?.reviewer_session_id || targetSession
    if (origin.sessionId !== assigned) throw personError('Only the owning Bot assigned to review may record acceptance', 403)
  }
  if (origin) requireProjectPeer(userId, origin.sessionId, targetSession)
  if (action !== 'stop') requirePersonSession(userId, targetSession)
  if (action === 'adopt' && requirePersonSession(userId, targetSession).project_id) throw personError('This goal has no project', 403)
  if (origin && ['create','adopt'].includes(action) && targetSession !== origin.sessionId) {
    throw Object.assign(personError('Background work must belong to the current role. Use bot_flow_create to hand off to another conversation.',403), { code:'ROLE_HANDOFF_REQUIRED' })
  }
  const operationInput = ['create', 'adopt'].includes(action) ? { ...input, session_id: targetSession } : input
  const replay = replayPersonOperation<PersonTaskResult>(userId, `task:${key}`, operationInput)
  if (replay !== undefined) return replay
  if (Object.hasOwn(input,'acceptance') && !['create','adopt','configure_acceptance'].includes(action)) throw personError('Acceptance is configured before the first execution and cannot be removed later')
  if (action === 'configure_acceptance' && !Object.hasOwn(input,'acceptance')) throw personError('acceptance is required')
  const boundAgentId = ['create', 'adopt', 'configure_acceptance'].includes(action)
    ? (() => {
        const current = personSettings(userId, targetSession).settings
        return current.defaultAgentId && current.agents.some(agent => agent.id === current.defaultAgentId)
          ? current.defaultAgentId : null
      })()
    : null
  const acceptance = await parsePersonAcceptance(userId, input.acceptance, ['create','adopt'].includes(action) ? personText(input.goal,'goal',8000) : getPersonTask(userId,String(input.task_id)).summary, boundAgentId)
  if (acceptance && (input.next_steps !== undefined || input.return_expectation !== undefined)) throw personError('Acceptance is unavailable for legacy task routes; use standalone background tasks')
  const selection = ['create','adopt'].includes(action)
    ? await selectPersonExecutionAgent(userId, origin && boundAgentId ? boundAgentId : input.agent_id, boundAgentId)
    : null
  if (selection) await validatePersonSelection(userId, selection)
  if (action === 'start') await validatePersonSelection(userId, JSON.parse(getPersonTask(userId, String(input.task_id)).selection_json))
  if (action === 'verify') await validateBotVerifier(userId,getPersonTask(userId,String(input.task_id)))
  if (action === 'advance') {
    const task = getPersonTask(userId, String(input.task_id)), flow = personRequirements(task).flow
    if (flow?.steps[flow.index]) await validatePersonSelection(userId, JSON.parse(task.selection_json))
  }
  const taskWorkspace = ['create','adopt'].includes(action) ? personTurnWorkspace(userId, targetSession, origin) : getPersonTask(userId, String(input.task_id)).workspace
  if (input.workspace && input.workspace !== taskWorkspace) throw personError('Task workspace is managed by Person settings')
  if(action==='record_acceptance' && boundTask) throw personError('Only the user-facing Bot can record acceptance',403)
  const decision=action==='record_acceptance' ? await prepareBotAcceptanceDecision(userId,getPersonTask(userId,String(input.task_id)),input,origin) : undefined
  const result = personOperation(userId, `task:${key}`, operationInput, () => {
    assertPersonDeliveryOrigin(userId, origin, typeof input.task_id === 'string' ? input.task_id : undefined)
    if (origin) requireProjectPeer(userId, origin.sessionId, targetSession)
    if (acceptance?.reviewer_session_id) requireProjectPeer(userId, targetSession, acceptance.reviewer_session_id)
    if (action === 'adopt' && requirePersonSession(userId, targetSession).project_id) throw personError('This goal has no project', 403)
    if (origin?.stage) {
      const { stage } = assertPersonStage(userId,origin.stage,origin.sessionId)
      if (targetSession !== stage.session_id || ['adopt','advance'].includes(action)) throw personError('Stage workers must belong to the receiving role',403)
      if (stage.completion_run_id) throw personError('Finish the prepared stage reply first',409)
    }
    if (!['create','adopt','stop'].includes(action)) assertPersonStageTask(userId,String(input.task_id))
    if (action !== 'stop') requirePersonSession(userId, targetSession)
    const plan = ['create','adopt'].includes(action) ? plannedPersonFlow(userId, input, targetSession) : undefined
    if (acceptance && ['create','adopt'].includes(action)) acceptance.initial_request = initialPersonAcceptanceRequest(origin?.stage ? getPersonFlow(userId,origin.stage.flowId).creator_session_id : targetSession)
    if (action === 'adopt') {
      const task = adoptPersonGoal(userId, personText(input.task_id,'task_id',100),personRevision(input.expected_revision),selection!,taskWorkspace,personText(input.goal,'goal',8000),targetSession)
      personDb().prepare('UPDATE session_tasks SET requirements_json=? WHERE id=?').run(JSON.stringify({ ...personRequirements(task), ...plan, ...(acceptance ? { acceptance } : {}),
        creator_session_id: requirePersonSession(userId, origin?.sessionId || targetSession).id }), task.id)
      savePersonTaskOrigin(userId, task.id, origin)
      const execution = input.start === false ? undefined : enqueuePersonExecution(getPersonTask(userId, task.id))
      return { task: getPersonTask(userId, task.id), execution }
    }
    if (action === 'create') {
      const task = createPersonTask(userId, personText(input.title, 'title', 200), personText(input.goal, 'goal', 8000), selection!, taskWorkspace, targetSession)
      if (origin?.stage) {
        if (input.next_steps !== undefined || input.return_expectation !== undefined) throw personError('Use the current stage; nested worker flows are unavailable')
        linkPersonStageTask(userId,task.id,origin.stage,targetSession)
      }
      personDb().prepare('UPDATE session_tasks SET requirements_json=? WHERE id=?').run(JSON.stringify({ ...personRequirements(task), ...plan, ...(acceptance ? { acceptance } : {}),
        creator_session_id: requirePersonSession(userId, origin?.sessionId || targetSession).id }), task.id)
      savePersonTaskOrigin(userId, task.id, origin)
      const execution = input.start === false ? undefined : enqueuePersonExecution(getPersonTask(userId, task.id))
      return { task: getPersonTask(userId, task.id), execution }
    }
    const task = getPersonTask(userId, personText(input.task_id, 'task_id', 100))
    if (task.revision !== personRevision(input.expected_revision)) throw personError('Task changed; query it again', 409)
    // Schedules can enqueue a new execution without changing the task revision.
    // Check the observed execution in the same transaction as the mutation.
    if (input.expected_execution_id !== undefined && input.expected_execution_id !== (task.execution_id || null)) throw personError('Execution changed; query the task again', 409)
    if (task.manual_control && (origin || boundTask || !['stop','close','reopen'].includes(action))) {
      if (boundTask || !['verify','record_acceptance','advance'].includes(action)) throw personError('The user controls this task',409)
      resumeForUserRequest(task, origin)
    }
    if (action === 'stop' && input.manual_control === true && !origin && !boundTask) takeManualControl(task)
    const requirements = personRequirements(task)
    if (requirements.verification_for && !['stop','close','reopen'].includes(action)) throw personError('Continue the linked acceptance task for rechecks; its scope and Agent are fixed',409)
    const currentAcceptance=botAcceptance(task)
    if(action==='update'&&currentAcceptance?.orchestration==='bot_tasks'&&!['passed','failed','blocked','interrupted'].includes(currentAcceptance.state))throw personError('Finish or stop acceptance before revising development requirements',409)
    if (action === 'verify') return queueBotVerification(userId,task,origin)
    if (action === 'record_acceptance') return recordBotAcceptanceDecision(userId,task,decision!)
    if (requirements.flow) {
      assertPersonTaskActor(task, origin, ['stop','reopen'].includes(action))
      if (action === 'stop') {
        stopPersonFlow(task, origin)
        const active = personDb().prepare("SELECT id FROM person_executions WHERE task_id=? AND id=? AND state IN ('pending','queued','starting','running','stopping','waiting_person','waiting_user','waiting_approval')").get(task.id, task.execution_id || '')
        return active ? requestStop(userId, task.id, String(active.id)) : { task: getPersonTask(userId, task.id) }
      }
      if (requirements.flow.stopped && action !== 'reopen') throw personError('Flow is stopped; reopen it before continuing', 409)
    }
    if (action === 'advance') return advancePersonFlow(task, input.message, origin)
    if (action === 'stop') {
      if (task.execution_state==='finished' && cancelBotAcceptance(task,'Acceptance stopped by user')) {
        // The development worker finished, but its current verifier may still return.
        personDb().prepare(`UPDATE person_executions SET stop_requested=1 WHERE id=? OR id IN (
          SELECT verification_execution_id FROM person_acceptance_attempts WHERE execution_id=? ORDER BY ordinal DESC LIMIT 1
        )`).run(task.execution_id!,task.execution_id!)
        return {task:getPersonTask(userId,task.id)}
      }
      return requestStop(userId, task.id, personText(input.execution_id, 'execution_id', 100))
    }
    const closingReturnedStageChild = action === 'close' && personTaskStage(userId,task.id)
      && ['finished','failed','interrupted'].includes(task.execution_state || '') && !task.pending_count
      && !personDb().prepare("SELECT 1 FROM person_executions WHERE task_id=? AND state IN ('pending','queued','starting','running','stopping','waiting_person','waiting_user','waiting_approval')").get(task.id)
    if (personTaskRunning(task.id) && !closingReturnedStageChild) throw personError('Task is running; wait for it to finish', 409)
    const db = personDb()
    if (action === 'reopen') {
      if (!requirements.flow?.stopped && task.status === 'open') throw personError('Task is already open',409)
      if (requirements.flow) {
        requirements.flow.stopped = false
        requirements.flow.completed = false
        db.prepare('UPDATE session_tasks SET requirements_json=? WHERE id=?').run(JSON.stringify(requirements), task.id)
      }
      db.prepare("UPDATE session_tasks SET status='open',completion_evidence='',completed_at=NULL,revision=revision+1,updated_at=? WHERE id=?").run(Date.now(),task.id)
    } else if (action === 'configure_acceptance') {
      if (personDb().prepare('SELECT 1 FROM person_executions WHERE task_id=?').get(task.id) || task.status !== 'open' || requirements.flow) throw personError('Configure acceptance on an open task before its first execution',409)
      const configured = acceptance ? { ...acceptance, initial_goal: requirements.goal, initial_request: requirements.acceptance?.initial_request } : undefined
      db.prepare('UPDATE session_tasks SET requirements_json=?,revision=revision+1,requirements_revision=requirements_revision+1,updated_at=? WHERE id=?').run(JSON.stringify({ ...requirements, acceptance: configured }),Date.now(),task.id)
    } else if (action === 'update') {
      savePersonTaskOrigin(userId, task.id, origin)
      return { task: updatePersonTask(userId, task.id, task.revision, personText(input.goal, 'goal', 8000)) }
    } else if (action === 'start') {
      savePersonTaskOrigin(userId, task.id, origin)
      const execution = enqueuePersonExecution(task)
      db.prepare('UPDATE session_tasks SET revision=revision+1,updated_at=? WHERE id=?').run(Date.now(), task.id)
      return { task: getPersonTask(userId, task.id), execution }
    } else if (action === 'close') {
      cancelBotAcceptance(task,'Task closed before acceptance completed')
      if(requirements.verification_for&&task.execution_id)interruptBotVerification(getPersonExecution(userId,task.execution_id),'Acceptance task closed by user')
      if (boundTask) throw personError('Only the user-facing controller can close a goal', 403)
      db.prepare("UPDATE session_tasks SET status='closed',revision=revision+1,updated_at=? WHERE id=?").run(Date.now(),task.id)
      db.prepare("UPDATE person_schedules SET state='cancelled',revision=revision+1 WHERE task_id=? AND state IN ('active','paused')").run(task.id)
    }
    return { task: getPersonTask(userId, task.id) }
  })
  if (action === 'stop') {
    if (input.manual_control === true) abortManualReports(result.task)
    else abortCancelledPersonReturns(userId, result.task.id)
    if (result.execution?.state === 'stopping') dispatchStop(result.execution)
  }
  return result
}
export function personOperationKey() { return randomUUID() }

function dispatchStop(run: PersonExecution) {
  void acknowledgePersonStop(run).catch(error => logger.warn(error, 'Person stop acknowledgement failed; intent retained'))
}

/** An explicit composer Stop also silences results for the work being stopped.
 * Resolve the claim and this turn's dispatches before releasing the chat queue.
 * Scheduled occurrences reuse saved origins. Match them only by active claim. */
export function stopPersonChatWork(userId: number, sessionId: string, runId?: string, claimId?: string) {
  if (!runId && !claimId) return false
  requirePersonSession(userId, sessionId)
  const stopping: PersonExecution[] = []
  const affected = personTransaction(() => {
    const db = personDb()
    const tasks = db.prepare(`SELECT DISTINCT t.id FROM session_tasks t
      JOIN person_executions e ON e.task_id=t.id AND e.owner_user_id=t.owner_user_id AND e.requirements_revision=t.requirements_revision
      JOIN person_deliveries d ON d.execution_id=e.id AND d.owner_user_id=e.owner_user_id
      WHERE t.owner_user_id=? AND t.session_id=? AND t.bot_id=? AND d.state IN ('waiting','pending','queued')
        AND CASE WHEN json_valid(d.origin_json) THEN json_extract(d.origin_json,'$.sessionId') END=?
        AND json_extract(d.origin_json,'$.stage') IS NULL
        AND ((d.claim_id=? AND d.state='queued') OR (e.occurrence_id IS NULL AND json_extract(d.origin_json,'$.runId')=?))`)
      .all(userId, sessionId, `person:${userId}`, sessionId, claimId || null, runId || null)
    for (const row of tasks) {
      const task = getPersonTask(userId, String(row.id))
      if (!task.execution_id) continue
      const { execution } = requestStop(userId, task.id, task.execution_id, 'chat')
      if (execution.state === 'stopping') stopping.push(execution)
    }
    return tasks.length > 0
  })
  if (affected) {
    for (const run of stopping) dispatchStop(run)
    personUpdated(userId)
  }
  return affected
}

/** Deletion cancels every occurrence and follow-up, and waits for native exit before removing records. */
export async function stopPersonSessionTasks(userId: number, sessionId: string) {
  const runs = personTransaction(() => {
    personDb().prepare("UPDATE person_task_redirects SET state='cancelling' WHERE task_id IN (SELECT id FROM session_tasks WHERE owner_user_id=? AND session_id=?) AND state='waiting'").run(userId,sessionId)
    personDb().prepare("UPDATE person_schedules SET state='cancelled',revision=revision+1 WHERE task_id IN (SELECT id FROM session_tasks WHERE owner_user_id=? AND session_id=?)").run(userId, sessionId)
    personDb().prepare("UPDATE person_deliveries SET state='cancelled' WHERE execution_id IN (SELECT e.id FROM person_executions e JOIN session_tasks t ON t.id=e.task_id WHERE t.owner_user_id=? AND t.session_id=?)").run(userId, sessionId)
    const tasks = personDb().prepare('SELECT id FROM session_tasks WHERE owner_user_id=? AND session_id=?').all(userId, sessionId)
    const stopping: PersonExecution[] = []
    for (const task of tasks) {
      const current = getPersonTask(userId, String(task.id))
      if (current.execution_id && ['pending','queued','starting','running','stopping','waiting_person','waiting_user','waiting_approval'].includes(current.execution_state || '')) {
        const result = requestStop(userId, current.id, current.execution_id)
        if (result.execution.state === 'stopping') stopping.push(result.execution)
      }
    }
    // A pending correction can hide an older stopping worker from execution selection.
    for (const run of personDb().prepare(`SELECT e.* FROM person_executions e WHERE e.owner_user_id=? AND e.state='stopping'
      AND (e.task_id IN (SELECT id FROM session_tasks WHERE owner_user_id=? AND session_id=?) OR
        e.task_id IN (SELECT l.verification_task_id FROM person_acceptance_tasks l JOIN session_tasks t ON t.id=l.development_task_id WHERE t.owner_user_id=? AND t.session_id=?))`)
      .all(userId,userId,sessionId,userId,sessionId) as unknown as PersonExecution[]) {
      if (!stopping.some(item => item.id === run.id)) stopping.push(run)
    }
    return stopping
  })
  await Promise.all(runs.map(acknowledgePersonStop))
  for (const task of personDb().prepare('SELECT id FROM session_tasks WHERE owner_user_id=? AND session_id=?').all(userId,sessionId)) await Promise.all(stopPersonTaskReturns(userId,String(task.id)))
  personDb().prepare("UPDATE person_task_redirects SET state='cancelled' WHERE state='cancelling' AND task_id IN (SELECT id FROM session_tasks WHERE owner_user_id=? AND session_id=?)").run(userId,sessionId)
}

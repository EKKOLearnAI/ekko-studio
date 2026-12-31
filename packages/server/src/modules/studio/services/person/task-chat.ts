import { takeManualControl, abortManualReports, resumeForUserRequest } from './manual-control'
import { personAcceptanceDetail, getPersonAcceptance, interruptPersonAcceptance } from '../../repositories/person-acceptance-store'
import { queueBotVerification, automaticAcceptance, consumeAcceptanceDelivery } from './bot-acceptance'
import { acceptanceFindings } from './acceptance-prompt'
import { acceptanceDeadlineExpired } from './acceptance-timeout'
import { personError, personRevision, personText } from '../../contracts/person'
import type { ContentBlock } from '../../contracts/runs/session'
import type { PersonExecution, PersonTask, PersonTaskOrigin } from '../../contracts/person'
import { getPersonTask, getPersonExecution, taskPersonConversations, personDb, personOperation, enqueuePersonExecution, replayPersonOperation, pendingPersonInputs } from '../../repositories/person-store'
import { getSession } from '../../repositories/session-store'
import { personUpdated } from '../../repositories/person-updates'
import { personUser, validatePersonSelection } from './catalog'
import { savePersonTaskOrigin, savePersonManualFollowup, assertPersonDeliveryOrigin } from './delivery'
import { requirePersonSession } from '../../repositories/person-session-store'
import { personRequirements } from '../../contracts/person-flow'
import { assertPersonTaskActor } from './task-flow'
import { assertPersonStage, assertPersonStageTask } from '../../repositories/person-stage-store'
import { personTaskQueue } from './task-queue'
import { offerPendingBotInput } from './task-safe-insertion'
import { resolve } from 'node:path'

/** Hidden task conversations are account-owned, never shared by Profile. */
export function ownedPersonTaskSession(userId: number | undefined, sessionId: string) {
  if (userId === undefined || !sessionId.startsWith('person-task-')) throw personError('Session not found', 404)
  const execution = personDb().prepare('SELECT task_id FROM person_executions WHERE owner_user_id=? AND session_id=? UNION ALL SELECT e.task_id FROM person_acceptance_attempts a JOIN person_executions e ON e.id=a.execution_id WHERE e.owner_user_id=? AND a.session_id=? LIMIT 1').get(userId, sessionId, userId, sessionId)
  if (!execution) throw personError('Session not found', 404)
  const task = getPersonTask(userId, String(execution.task_id))
  const user = personUser(userId)
  const session = getSession(sessionId)
  if (!session || String(session.studio_user_id) !== String(userId)) throw personError('Session not found', 404)
  if (user.role !== 'super_admin' && !user.profiles.includes(session.profile || 'default')) throw personError('Resource permission revoked', 403)
  return { task, session }
}

export async function personTaskChat(userId: number, taskId: string, executionId = '') {
  const task = getPersonTask(userId, taskId)
  const selection = JSON.parse(task.selection_json)
  const user = personUser(userId)
  if (user.role !== 'super_admin' && !user.profiles.includes(selection.profile || 'default')) throw personError('Resource permission revoked', 403)
  const selectedId = executionId || task.execution_id
  const read = (id: string) => personDb().prepare('SELECT id,session_id,state,created_at,occurrence_id,selection_json FROM person_executions WHERE owner_user_id=? AND task_id=? AND id=?')
    .get(userId,taskId,id) as unknown as Pick<PersonExecution,'id'|'session_id'|'state'|'created_at'|'occurrence_id'|'selection_json'> | undefined
  const execution = selectedId ? read(selectedId) : null
  if (selectedId && !execution) throw personError('Execution not found', 404)
  const current = task.execution_id ? read(task.execution_id) : undefined
  const session = execution ? ownedPersonTaskSession(userId, execution.session_id).session : null
  const executions = taskPersonConversations(userId, taskId)
  if (current && !executions.some(run => run.id === current.id)) executions.unshift(current)
  // Include a selected older conversation even when it falls outside the recent page.
  if (execution && !executions.some(run => run.session_id === execution.session_id)) executions.push(execution)
  return { task: { ...task, execution_selection_json: execution?.selection_json || null, running: !!task.running }, session, execution: execution || null, executions, acceptance: personAcceptanceDetail(userId,taskId,execution?.id), pending: pendingPersonInputs(userId, taskId, session?.id), ...personTaskQueue(userId, taskId, session?.id || '') }
}

export function personTaskInput(value: unknown): ContentBlock[] {
  if (!Array.isArray(value) || !value.length || value.length > 50 || JSON.stringify(value).length > 100_000) throw personError('Invalid input')
  return value.map(block => {
    if (!block || typeof block !== 'object') throw personError('Invalid input block')
    if (block.type === 'text') return { type: 'text', text: personText(block.text, 'text', 32000) }
    if (block.type !== 'file' && block.type !== 'image') throw personError('Invalid input block')
    return { type: block.type, name: personText(block.name, 'name', 1000), path: personText(block.path, 'path', 4000),
      ...(block.type === 'image' || block.media_type ? { media_type: personText(block.media_type, 'media_type', 200) } : {}),
      ...(block.context ? { context: personText(block.context, 'context', 32000) } : {}), ...(block.video_frame === true ? { video_frame: true } : {}) } as ContentBlock
  })
}

/** Manual and Bot turns share the durable runner. Only an admitted manual turn takes control. */
export async function continuePersonTask(userId: number, taskId: string, body: Record<string, unknown>, origin?: PersonTaskOrigin, manualInput?: ContentBlock[]) {
  const request = { ...body, task_id: taskId }
  const key = `task-chat:${personText(body.idempotency_key, 'idempotency_key', 200)}`
  const task = getPersonTask(userId, taskId)
  await validatePersonSelection(userId, JSON.parse(task.selection_json))
  const receipt = (accepted: { task: PersonTask; execution: PersonExecution }) => {
    // A confirmed steer belongs to the worker that owns the result, including on a retry.
    const input = getPersonExecution(userId, accepted.execution.id)
    const execution = input.insertion_phase === 'injected' && accepted.task.execution_id
      ? getPersonExecution(userId, accepted.task.execution_id) : input
    const current = getPersonTask(userId, taskId)
    return { task: { ...current, running: !!current.running }, execution, pending: pendingPersonInputs(userId, taskId, execution.session_id) }
  }
  const replay = replayPersonOperation<{ task: PersonTask; execution: PersonExecution }>(userId, key, request)
  if (replay !== undefined) return receipt(replay)
  const input = manualInput ? manualInput.map(block => ({ ...block })) : personTaskInput(body.input)
  let worker: PersonExecution | undefined
  const result = personOperation(userId, key, request, () => {
    assertPersonDeliveryOrigin(userId, origin, taskId)
    const stage = assertPersonStageTask(userId,taskId)
    if (origin?.stage) {
      assertPersonStage(userId,origin.stage,origin.sessionId)
      if (stage?.stageId !== origin.stage.stageId) throw personError('This stage may only continue its own subtasks',403)
    }
    const current = getPersonTask(userId, taskId)
    if (current.revision !== personRevision(body.expected_revision)) throw personError('Task changed; query it again', 409)
    if (Object.hasOwn(body, 'expected_execution_id') && body.expected_execution_id !== (current.execution_id || null)) throw personError('Execution changed; query the task again', 409)
    if (!manualInput) resumeForUserRequest(current, origin)
    const requirements = personRequirements(current)
    if (requirements.verification_for) {
      const result=queueBotVerification(userId,getPersonTask(userId,requirements.verification_for.task_id),origin,manualInput)
      if (manualInput) {
        savePersonManualFollowup(result.execution, manualInput)
        takeManualControl(result.task)
      }
      return {...result,task:getPersonTask(userId,result.task.id),pending:pendingPersonInputs(userId,result.task.id,result.execution.session_id)}
    }
    const acceptance=current.execution_id?getPersonAcceptance(current.execution_id):undefined
    // Subsequent user edits replace the unreviewed result. Keep the original
    // criteria for the next execution and never mark a skipped review as passed.
    if ((manualInput || current.manual_control) && acceptance?.orchestration === 'bot_tasks' && ['awaiting_dispatch','awaiting_review'].includes(acceptance.state)) {
      interruptPersonAcceptance(getPersonExecution(userId,acceptance.execution_id), 'Superseded by manual follow-up')
    }
    if(acceptance?.orchestration==='bot_tasks'&&acceptance.state==='repair_required') {
      const report=JSON.parse(acceptance.reason)
      const config=JSON.parse(acceptance.snapshot_json).requirements.acceptance
      if (automaticAcceptance(acceptance) && (acceptanceDeadlineExpired(acceptance.deadline) || acceptance.attempt>=config.max_attempts)) throw personError('Acceptance budget exhausted; inspect and explicitly continue',409)
      const directory=resolve(getPersonExecution(userId,acceptance.execution_id).workspace,'.studio-acceptance',acceptance.execution_id,String(acceptance.attempt))
      input.unshift({type:'text',text:`## Independent review feedback\n\nContinue this same development task and fix the specific defects below. Deliver updated artifacts, paths and development checks. Independent re-verification follows your result.\n\n${acceptanceFindings(report,config,true,directory)}`})
    }
    if (requirements.flow) {
      assertPersonTaskActor(current, origin)
      if (requirements.flow.stopped) throw personError('Flow is stopped; reopen it before continuing', 409)
      requirements.flow.completed = false
    }
    requirePersonSession(userId, current.session_id)
    if (current.execution_state === 'stopping' || current.redirect_state === 'cancelling') throw personError('Task is stopping; wait for acknowledgement', 409)
    if (current.status === 'closed') throw personError('Reopen the task before continuing', 409)
    if (requirements.flow) personDb().prepare('UPDATE session_tasks SET requirements_json=? WHERE id=?').run(JSON.stringify(requirements), taskId)
    personDb().prepare("UPDATE session_tasks SET status='open',completion_evidence='',completed_at=NULL,revision=revision+1,updated_at=? WHERE id=?")
      .run(Date.now(), taskId)
    savePersonTaskOrigin(userId, taskId, origin)
    const next = getPersonTask(userId, taskId)
    const target = body.execution_id ? getPersonExecution(userId, personText(body.execution_id, 'execution_id', 100)) : undefined
    if (target && target.task_id !== taskId) throw personError('Execution not found', 404)
    if (target && target.requirements_revision !== current.requirements_revision && target.session_id !== (current.execution_id ? getPersonExecution(userId,current.execution_id).session_id : undefined)) throw personError('This conversation was superseded; open the current task', 409)
    const automaticRepair=automaticAcceptance(acceptance) && acceptance?.state==='repair_required'
    const execution = enqueuePersonExecution(next, automaticRepair ? getPersonExecution(userId,acceptance.execution_id).occurrence_id : null, input, true, target?.session_id)
    if (manualInput) {
      savePersonManualFollowup(execution, manualInput)
      takeManualControl(next)
    }
    // A manual worker has no callback. Queue a fresh Bot request behind it so
    // the new result gets its own delivery and the manual run stays silent.
    if (origin && !manualInput && !current.manual_control && execution.state === 'pending' && next.execution_id && !requirements.acceptance?.enabled
      && !['waiting','cancelling'].includes(next.redirect_state || '')) {
      worker = getPersonExecution(userId, next.execution_id)
      personDb().prepare('UPDATE person_executions SET auto_insert_for=? WHERE id=?').run(worker.id, execution.id)
    }
    if (automaticRepair) {
      consumeAcceptanceDelivery(acceptance.execution_id)
      const verification=personDb().prepare('SELECT verification_execution_id FROM person_acceptance_attempts WHERE execution_id=? AND ordinal=?').get(acceptance.execution_id,acceptance.attempt)
      if (verification) consumeAcceptanceDelivery(String(verification.verification_execution_id))
    }
    return { task: { ...getPersonTask(userId, taskId), running: true }, execution, pending: pendingPersonInputs(userId, taskId, execution.session_id) }
  })
  if (manualInput) abortManualReports(result.task)
  personUpdated(userId)
  if (worker) {
    await offerPendingBotInput(worker)
    return receipt(result)
  }
  return result
}

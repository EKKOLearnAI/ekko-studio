import { createHash, randomUUID } from 'node:crypto'
import { personError, personRevision, personText } from '../../contracts/person'
import type { ContentBlock } from '../../contracts/runs/session'
import { getPersonTask, getPersonExecution, personOperation, personSettings, createPersonTask, enqueuePersonExecution, replayPersonOperation } from '../../repositories/person-store'
import { personTimelineTaskItem } from '../../repositories/person-timeline'
import { requirePersonSession } from '../../repositories/person-session-store'
import { transformMessageBeforeSend } from '../plugins/integration'
import { titleManualTask } from './task-title'
import { takeManualControl } from './manual-control'
import { savePersonManualFollowup, savePersonTaskOrigin } from './delivery'
import { selectPersonExecutionAgent } from './agents'
import { personTurnWorkspace } from './workspace'
import { startQueuedPersonInput } from './runner'
import { continuePersonTask, personTaskInput } from './task-chat'

/** Manual task-detail messages append directly. Bot task controls retain their own routing. */
export async function submitPersonTaskInput(userId: number, taskId: string, body: Record<string, unknown>, signal?: AbortSignal) {
  const input = personTaskInput(body.input)
  const key = personText(body.idempotency_key, 'idempotency_key', 200)
  // Preserve the existing append receipt key so retries across upgrades stay idempotent.
  const dispatchKey = `input:${createHash('sha256').update(key).digest('hex')}`
  const dispatch = { ...body, input, idempotency_key: dispatchKey }
  const task = getPersonTask(userId, taskId)
  requirePersonSession(userId, task.session_id)
  let effectiveInput: ContentBlock[] = input
  if (replayPersonOperation(userId, `task-chat:${dispatchKey}`, { ...dispatch, task_id: taskId }) === undefined) {
    // Keep the manual endpoint's admission checks, including for linked verifier tasks.
    if (task.revision !== personRevision(body.expected_revision) || (Object.hasOwn(body, 'expected_execution_id') && body.expected_execution_id !== (task.execution_id || null))) throw personError('Task changed; query it again', 409)
    if (task.status === 'closed' || task.redirect_state === 'cancelling' || task.execution_state === 'stopping') throw personError('Task is unavailable; refresh it before sending', 409)
    effectiveInput = await transformInput(userId, taskId, task, input, signal)
  }
  const result = await continuePersonTask(userId, taskId, dispatch, undefined, effectiveInput)
  if (result.execution.state !== 'queued') return result
  const started = startQueuedPersonInput(result.execution.id)
  if (!started) return result
  return {
    task: { ...result.task, execution_state: started.state },
    execution: started,
    pending: result.pending.filter(item => item.id !== started.id),
  }
}

async function transformInput(userId: number, taskId: string, task: { session_id: string; workspace: string; selection_json: string }, input: ContentBlock[], signal?: AbortSignal) {
  const selection = JSON.parse(task.selection_json || '{}') as { profile?: string; agent?: string; runtime?: string; mode?: 'scoped' | 'global' }
  const profile = String(selection.profile || 'default').trim() || 'default'
  const agent = typeof selection.agent === 'string' && selection.agent.trim() ? selection.agent.trim() : selection.runtime
  const mode = selection.mode === 'global' || selection.mode === 'scoped' ? selection.mode : undefined
  const transformed = await transformMessageBeforeSend(
    {
      userId,
      profile,
      sessionId: task.session_id,
      ...(agent ? { runtime: agent } : {}),
      ...(task.workspace ? { workspace: task.workspace } : {}),
      surface: 'bot-task',
    },
    {
      channel: 'bot-task',
      content: input,
      sessionId: task.session_id,
      taskId,
      ...(agent ? { agent } : {}),
      ...(mode ? { mode } : {}),
    },
    signal,
  )
  const rawNext = typeof transformed.content === 'string'
    ? [{ type: 'text', text: transformed.content }]
    : transformed.content
  return personTaskInput(rawNext)
}

// Nothing is persisted for an empty drawer. The task and first turn share one receipt.
export async function createManualTask(userId: number, body: Record<string, unknown>) {
  const sessionId = personText(body.session_id, 'session_id', 100)
  const key = `manual-create:${personText(body.idempotency_key, 'idempotency_key', 200)}`
  const session = requirePersonSession(userId,sessionId)
  let firstMessage: string | undefined
  let receipt = replayPersonOperation<{ taskId: string; executionId: string }>(userId,key,body)
  if (!receipt) {
    const taskId = randomUUID()
    const input = personTaskInput(body.input)
    const selection = await selectPersonExecutionAgent(userId, body.agent_id, personSettings(userId,sessionId).settings.defaultAgentId)
    const workspace = personTurnWorkspace(userId,sessionId)
    const blocks = await transformInput(userId, taskId, { session_id: sessionId, workspace, selection_json: JSON.stringify(selection) }, input)
    const goal = blocks.map(block => block.type === 'text' ? block.text : block.name).join('\n').trim()
    const brief = input.map(block => block.type === 'text' ? block.text : block.name.split(/[\\/]/).pop()).join('\n').trim()
    const title = Array.from(brief.split(/[\r\n]/)[0].trim()).slice(0,60).join('')
    if (!title) throw personError('Invalid task input')
    receipt = personOperation(userId,key,body,() => {
      if (workspace !== personTurnWorkspace(userId,sessionId)) throw personError('Workspace changed; refresh before sending',409)
      const task = createPersonTask(userId,title,goal.slice(0,8000),selection,workspace,sessionId,{ manualTaskId: taskId })
      savePersonTaskOrigin(userId,task.id,{ sessionId,runId:'',messages:[] })
      const run = enqueuePersonExecution(task,null,blocks)
      savePersonManualFollowup(run, blocks)
      takeManualControl(task)
      // A concurrent replay can pass the initial read, but only the winning
      // transaction runs this callback. Start the model only after commit.
      firstMessage = brief
      return { taskId, executionId: run.id }
    })
  }
  const execution = getPersonExecution(userId,receipt.executionId)
  if (execution.state === 'queued') startQueuedPersonInput(execution.id)
  const task = getPersonTask(userId,receipt.taskId)
  if (firstMessage) void titleManualTask(task, firstMessage)
  return { task, card: personTimelineTaskItem(task, session.history_revision || 0) }
}

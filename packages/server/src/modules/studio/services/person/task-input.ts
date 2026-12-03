import { createHash } from 'node:crypto'
import { personError, personRevision, personText } from '../../contracts/person'
import type { ContentBlock } from '../../contracts/runs/session'
import { getPersonTask, replayPersonOperation } from '../../repositories/person-store'
import { requirePersonSession } from '../../repositories/person-session-store'
import { transformMessageBeforeSend } from '../plugins/integration'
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
    const selection = JSON.parse(task.selection_json || '{}') as { profile?: string; agent?: string; mode?: 'scoped' | 'global' }
    const profile = String(selection.profile || 'default').trim() || 'default'
    const agent = typeof selection.agent === 'string' && selection.agent.trim() ? selection.agent.trim() : undefined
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
    effectiveInput = personTaskInput(rawNext)
  }
  return continuePersonTask(userId, taskId, dispatch, undefined, effectiveInput)
}

import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SteeringOutcome } from '../../packages/server/src/modules/studio/contracts/runs/session'
import { acceptanceFixture, type AcceptanceFixture } from './fixtures/person-acceptance'

let f: AcceptanceFixture
beforeEach(async () => { f = await acceptanceFixture() })
afterEach(async context => { await f.close(context.task.name) })

const origin = { sessionId: 'person-main-1', runId: 'bot-turn', messages: [] }
function request(taskId: string, text: string) {
  const task = f.get(taskId)
  return { expected_revision: task.revision, expected_execution_id: task.execution_id, idempotency_key: randomUUID(), input: [{ type: 'text' as const, text }] }
}

async function worker() {
  const { task, execution } = await f.create()
  const result = Promise.withResolvers<{ ok: boolean; output?: string; interrupted?: boolean }>()
  f.execute.mockImplementationOnce(async input => {
    input.onEvent('run.started', { run_id: 'native-run', run_marker: 'marker' })
    return result.promise
  })
  f.runtime.interruptForInsertion = vi.fn()
  await f.runner.tickPersonWork()
  await vi.waitFor(() => expect(f.get(task.id).execution_state).toBe('running'))
  const queue = await import('../../packages/server/src/modules/studio/services/person/task-queue')
  const finish = async (interrupted = false) => {
    result.resolve({ ok: true, output: 'combined result', interrupted })
    await vi.waitFor(() => expect(f.store.getPersonExecution(1, execution.id).state).toBe(interrupted ? 'interrupted' : 'finished'))
  }
  return { task, execution, queue, finish, snapshot: () => queue.personTaskQueue(1, task.id, execution.session_id) }
}

it('automatically steers a Bot continue once and returns the combined result from the original worker', async () => {
  const { task, execution, finish, snapshot } = await worker()
  let settle!: (outcome: SteeringOutcome) => void
  const send = vi.fn(callback => { settle = callback })
  f.runtime.safeInsertion = vi.fn(() => ({ kind: 'steering' as const, runId: 'turn-1', send }))
  const tools = f.personTaskTools(1, task.session_id)
  const query: any = await tools.find(t => t.name === 'bot_tasks_query')!.execute({ task_id: task.id })
  const control = tools.find(t => t.name === 'bot_task_control')!
  const args = { task_ref: query.task.task_ref, action: 'continue', message: 'Include references' }
  const receipt: any = await control.execute(args, origin)
  await control.execute(args, origin)
  expect(receipt.ok).toBe(true)
  expect(f.runtime.safeInsertion).toHaveBeenCalledWith(expect.objectContaining({
    expectedRunId: 'native-run', expectedRunMarker: 'marker', sessionId: execution.session_id,
    queueId: receipt.execution.id, input: [{ type: 'text', text: args.message }],
  }))
  expect(snapshot().insertion).toMatchObject({ queueId: receipt.execution.id, safe: true, phase: 'waiting_for_tool_batch' })
  await f.runner.tickPersonWork()
  expect(send).toHaveBeenCalledOnce()
  settle('injected')
  settle('unknown')
  expect(snapshot().insertion).toBeNull()
  expect(f.get(task.id)).toMatchObject({ pending_count: 0, execution_id: execution.id, execution_state: 'running' })
  await finish()
  await f.runner.tickPersonWork()
  expect(f.get(task.id)).toMatchObject({ status: 'completed', execution_id: execution.id, completion_evidence: 'combined result' })
  expect(f.execute).toHaveBeenCalledOnce()
  expect(f.runtime.deliver).toHaveBeenCalledOnce()
  expect(f.runtime.deliver).toHaveBeenCalledWith(expect.objectContaining({ executionId: execution.id, origin: expect.objectContaining({ runId: origin.runId }) }))
  expect(f.runtime.interruptForInsertion).not.toHaveBeenCalled()
  expect(f.runtime.stop).not.toHaveBeenCalled()
})

it('uses a native boundary, waits for termination, then runs the durable follow-up once', async () => {
  const { task, execution, finish, snapshot } = await worker()
  const boundary = vi.fn(async () => ({ status: 'accepted', phase: 'tool_batch' }))
  f.runtime.safeInsertion = () => ({ kind: 'boundary', runId: 'native-run', request: boundary })
  const body = request(task.id, 'Keep all current tools running')
  const result = await f.chat.continuePersonTask(1, task.id, body, origin)
  await f.chat.continuePersonTask(1, task.id, body, origin)
  expect(snapshot().insertion).toMatchObject({ queueId: result.execution.id, safe: true, phase: 'waiting_for_tool_batch' })
  await f.runner.tickPersonWork()
  expect(f.execute).toHaveBeenCalledOnce()
  expect(boundary).toHaveBeenCalledOnce()
  expect(f.runtime.interruptForInsertion).not.toHaveBeenCalled()
  await finish(true)
  await f.run(task.id)
  await f.runner.tickPersonWork()
  expect(f.execute).toHaveBeenCalledTimes(2)
  expect(f.execute.mock.calls[1][0]).toMatchObject({ sessionId: execution.session_id, prompt: body.input })
  expect(f.runtime.deliver).toHaveBeenCalledOnce()
  expect(f.runtime.deliver).toHaveBeenCalledWith(expect.objectContaining({ executionId: result.execution.id }))
})

it('offers safe insertion per manual input and rejects stale turns without falling through to an interrupt', async () => {
  const { task, execution, queue, snapshot, finish } = await worker()
  const send = vi.fn(callback => callback('injected'))
  f.runtime.safeInsertion = ({ input }) => input[0].type === 'text' ? { kind: 'steering', runId: 'live', send } : undefined
  const { submitPersonTaskInput } = await import('../../packages/server/src/modules/studio/services/person/task-input')
  const input = request(task.id, 'Recheck the file')
  const manual = await submitPersonTaskInput(1, task.id, input)
  expect(send).not.toHaveBeenCalled()
  expect(snapshot().safeInsertRunIds).toEqual({ [manual.execution.id]: 'live' })
  const body = { ...request(task.id, 'ignored'), safe_queue_id: manual.execution.id, expected_run_id: 'live' }
  await expect(queue.insertPersonTaskMessage(1, task.id, { ...body, expected_run_id: 'stale' })).rejects.toMatchObject({ status: 409 })
  expect(f.get(task.id).pending_count).toBe(1)
  expect(f.runtime.interruptForInsertion).not.toHaveBeenCalled()
  await queue.insertPersonTaskMessage(1, task.id, body)
  await queue.insertPersonTaskMessage(1, task.id, body)
  expect(send).toHaveBeenCalledOnce()
  await finish()
  await f.runner.tickPersonWork()
  expect(f.runtime.deliver).not.toHaveBeenCalled()
  const { executionDigest } = await import('../../packages/server/src/modules/studio/services/person/evidence')
  expect(executionDigest(1,execution.id)).toMatchObject({ manual_input: 'Recheck the file' })
  expect(f.get(task.id).manual_control).toBe(1)
})

it.each(['rejected', 'unknown'] as const)('handles %s native steering without duplicate delivery', async outcome => {
  const { task, finish, snapshot } = await worker()
  const send = vi.fn(settle => settle(outcome))
  f.runtime.safeInsertion = () => ({ kind: 'steering', runId: 'turn', send })
  const body = request(task.id, 'Add details')
  const result = await f.chat.continuePersonTask(1, task.id, body, origin)
  await f.chat.continuePersonTask(1, task.id, body, origin)
  expect(snapshot().insertion).toBeNull()
  expect(result.execution.state).toBe(outcome === 'rejected' ? 'pending' : 'failed')
  expect(result.pending).toHaveLength(outcome === 'rejected' ? 1 : 0)
  await finish()
  if (outcome === 'rejected') await f.run(task.id)
  await f.runner.tickPersonWork()
  expect(send).toHaveBeenCalledOnce()
  expect(f.execute).toHaveBeenCalledTimes(outcome === 'rejected' ? 2 : 1)
  expect(f.runtime.interruptForInsertion).not.toHaveBeenCalled()
})

it('picks up Bot additions in order when the native turn advertises steering late', async () => {
  const { task, finish, snapshot } = await worker()
  const sent: string[] = []
  let ready = false, settle!: (outcome: SteeringOutcome) => void
  f.runtime.safeInsertion = ({ queueId }) => ready ? {
    runId: 'late', kind: 'steering', send(callback) { sent.push(queueId); settle = callback },
  } : undefined
  const first = await f.chat.continuePersonTask(1, task.id, request(task.id, 'Add a date'), origin)
  const second = await f.chat.continuePersonTask(1, task.id, request(task.id, 'And a source'), origin)
  expect(sent).toEqual([])
  ready = true
  const announce = () => f.execute.mock.calls[0][0].onEvent('queue.boundary.ready', {})
  announce()
  announce()
  await vi.waitFor(() => expect(sent).toEqual([first.execution.id]))
  settle('injected')
  await vi.waitFor(() => expect(sent).toEqual([first.execution.id, second.execution.id]))
  settle('rejected')
  announce()
  await Promise.resolve()
  expect(sent).toHaveLength(2)
  expect(snapshot().insertion).toBeNull()
  expect(f.store.pendingPersonInputs(1, task.id).map(item => item.id)).toEqual([second.execution.id])
  await finish()
  await f.run(task.id)
  expect(f.execute).toHaveBeenCalledTimes(2)
})

it('restores the original order when a boundary is no longer available', async () => {
  const { task, finish, snapshot } = await worker()
  const manual = await f.chat.continuePersonTask(1, task.id, request(task.id, 'Older input'))
  f.runtime.safeInsertion = () => ({ kind: 'boundary', runId: 'native-run', request: async () => ({ status: 'unsupported' }) })
  const result = await f.chat.continuePersonTask(1, task.id, request(task.id, 'Newer input'), origin)
  expect(result.pending.map(item => item.id)).toEqual([manual.execution.id, result.execution.id])
  expect(snapshot().insertion).toBeNull()
  expect(f.runtime.interruptForInsertion).not.toHaveBeenCalled()
  await finish()
})

it('does not replay an in-flight message after losing the native receipt on restart', async () => {
  const { task } = await worker()
  f.runtime.safeInsertion = () => ({ kind: 'steering', runId: 'turn', send: vi.fn() })
  const input = await f.chat.continuePersonTask(1, task.id, request(task.id, 'Do this once'), origin)
  await f.reopen()
  f.runner.startPersonWork()
  expect(f.store.getPersonExecution(1, input.execution.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('unconfirmed') })
  expect(f.store.pendingPersonInputs(1, task.id)).toHaveLength(0)
  f.store.promotePersonFollowups()
  expect(f.execute).toHaveBeenCalledOnce()
})

it('ignores late native acknowledgements after Stop revokes the worker', async () => {
  const { task, execution, finish } = await worker()
  let settle!: (outcome: SteeringOutcome) => boolean
  f.runtime.safeInsertion = () => ({ kind: 'steering', runId: 'turn', send(callback) { settle = callback } })
  const input = await f.chat.continuePersonTask(1, task.id, request(task.id, 'Additional feedback'), origin)
  await f.tasks.applyPersonTask(1, { action: 'stop', task_id: task.id, execution_id: execution.id,
    expected_revision: f.get(task.id).revision, idempotency_key: randomUUID() })
  expect(settle('injected')).toBe(false)
  expect(f.store.getPersonExecution(1, input.execution.id).state).toBe('interrupted')
  await finish(true)
  await f.runner.tickPersonWork()
  expect(f.execute).toHaveBeenCalledOnce()
  expect(f.runtime.deliver).not.toHaveBeenCalledWith(expect.objectContaining({ executionId: input.execution.id }))
})

import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { acceptanceFixture, type AcceptanceFixture } from './fixtures/person-acceptance'

let f: AcceptanceFixture
const sessionId = 'person-main-1'
beforeEach(async () => {
  f = await acceptanceFixture()
  f.execute.mockResolvedValue({ ok: false, error: 'Worker lost its session' })
})
afterEach(async context => { await f.close(context.task.name) })

async function chat() {
  const { ChatRunSocket } = await import('../../packages/server/src/modules/studio/sockets/chat-run')
  const { handleAbort } = await import('../../packages/server/src/modules/studio/services/chat-run/abort')
  const { configureChatAgentRuntime } = await import('../../packages/server/src/modules/studio/public/chat-agent-runtime')
  configureChatAgentRuntime({
    codingAgentRunManager: { hasSession: () => false, stop: vi.fn() },
    hasEkkoBackgroundTasks: () => false,
  } as unknown as Parameters<typeof configureChatAgentRuntime>[0])
  const server: any = Object.create(ChatRunSocket.prototype)
  const state: any = { isWorking: false, queue: [], events: [], messages: [], source: 'builtin_agent' }
  server.sessionMap = new Map([[sessionId, state]])
  server.nsp = { adapter: { rooms: new Map() }, sockets: new Map(), to: () => ({ emit: vi.fn() }) }
  const begin = () => {
    state.isWorking = true
    state.runId = randomUUID()
    state.abortController = new AbortController()
    return state.runId
  }
  server.executeRun = vi.fn(async () => {
    begin()
    await new Promise(resolve => state.abortController.signal.addEventListener('abort', resolve, { once: true }))
  })
  vi.mocked(f.runtime.deliver).mockImplementation(result => server.deliverPersonResult(result))
  const socket = { connected: false, data: { user: { id: 1 } } } as unknown as Parameters<typeof handleAbort>[1]
  const stop = () => handleAbort(server.nsp, socket, sessionId, server.sessionMap, {}, server.runQueuedItem.bind(server))
  return { state, stop, begin, server }
}

function deliveries(taskId: string) {
  return f.db.prepare(`SELECT e.state,d.state AS delivery,e.stop_requested FROM person_executions e
    JOIN person_deliveries d ON d.execution_id=e.id WHERE e.task_id=? ORDER BY e.rowid`).all(taskId)
}

it.each([false, true])('cancels active, queued and pending failures across restart, live follow-up=%s', async live => {
  const { state, stop, server } = await chat()
  const { task, execution } = await f.create()
  await f.run(task.id)
  for (let i = 0; i < 2; i++) {
    await f.repair(task.id)
    await f.run(task.id)
  }
  expect(server.executeRun).toHaveBeenCalledTimes(1)
  expect(state.queue).toHaveLength(1)
  expect(deliveries(task.id).map(row => row.delivery)).toEqual(['queued', 'queued', 'pending'])
  if (live) {
    const { execution: worker } = await f.repair(task.id)
    f.db.prepare("UPDATE person_executions SET state='running' WHERE id=?").run(worker.id)
    await f.repair(task.id)
  }
  const other = await f.create({ title: task.title })
  const delivery = await import('../../packages/server/src/modules/studio/services/person/delivery')
  const stale = { userId: 1, executionId: execution.id, claimId: state.activePersonDeliveryClaimId }
  await stop()
  if (live) {
    await vi.waitFor(() => expect(f.get(task.id).execution_state).toBe('interrupted'))
    expect(f.runtime.stop).toHaveBeenCalledWith(execution.session_id)
  } else {
    expect(f.get(task.id).execution_state).toBe('failed')
    expect(f.runtime.stop).not.toHaveBeenCalled()
  }
  expect(state.queue).toHaveLength(0)
  expect(deliveries(task.id).every(row => row.delivery === 'cancelled')).toBe(true)
  expect(f.get(task.id)).toMatchObject({ running: 0, pending_count: 0 })
  expect(f.get(other.task.id).execution_state).toBe('queued')
  delivery.retryPersonDelivery(stale, 'late failure')
  const write = vi.fn()
  expect(() => delivery.persistPersonDeliveryReply(stale, sessionId, write)).toThrow(/no longer current/)
  expect(write).not.toHaveBeenCalled()
  await f.reopen()
  f.runner.startPersonWork()
  await delivery.deliverPersonResults()
  expect(server.executeRun).toHaveBeenCalledTimes(1)
  expect(deliveries(task.id).every(row => row.delivery === 'cancelled')).toBe(true)
  expect((await f.repair(task.id)).execution).toMatchObject({ state: 'queued', stop_requested: 0 })
})

it('stops only work dispatched in the interrupted Bot turn', async () => {
  const { begin, stop } = await chat()
  const previous = await f.create()
  const runId = begin()
  const { task } = await f.tasks.applyPersonTask(1, {
    action: 'create', title: 'Check', goal: 'Run the check', idempotency_key: randomUUID(),
  }, undefined, { sessionId, runId, messages: [] })
  await stop()
  expect(deliveries(task.id)).toEqual([{ state: 'interrupted', stop_requested: 1, delivery: 'cancelled' }])
  expect(f.get(previous.task.id).execution_state).toBe('queued')
})

it('task Stop retires older failures while retaining a committed receipt and one final stop notice', async () => {
  const { task, execution } = await f.create()
  const delivery = await import('../../packages/server/src/modules/studio/services/person/delivery')
  await f.run(task.id)
  await delivery.deliverPersonResults()
  await f.reportDelivery(execution.id)
  for (let i = 0; i < 2; i++) {
    await f.repair(task.id)
    await f.run(task.id)
  }
  const current = await f.repair(task.id)
  await f.tasks.applyPersonTask(1, { action: 'stop', task_id: task.id, execution_id: current.execution.id,
    expected_revision: current.task.revision, idempotency_key: randomUUID() })
  await delivery.deliverPersonResults()
  expect(deliveries(task.id).map(row => row.delivery)).toEqual(['delivered', 'cancelled', 'cancelled', 'queued'])
  expect(vi.mocked(f.runtime.deliver).mock.lastCall![0]).toMatchObject({ executionId: current.execution.id, stopRequested: true })
  expect(f.db.prepare('SELECT execution_id FROM person_task_returns').all()).toEqual([{ execution_id: execution.id }])
})

it('can stop a failed task through Bot tools while its report is running without changing the failure', async () => {
  const { task, execution } = await f.create()
  await f.run(task.id)
  const delivery = await import('../../packages/server/src/modules/studio/services/person/delivery')
  await delivery.deliverPersonResults()
  const callback = delivery.registerPersonReturnTurn(1, execution.id)
  const origin = { sessionId, runId: randomUUID(), messages: [] }
  const tools = f.personTaskTools(1, sessionId)
  try {
    const query: any = await tools.find(tool => tool.name === 'bot_tasks_query')!.execute({ task_id: task.id }, origin)
    expect(query.task.allowed_actions).toContain('stop')
    const result = await tools.find(tool => tool.name === 'bot_task_control')!
      .execute({ action: 'stop', task_ref: query.task.task_ref }, origin)
    expect(result).toMatchObject({ ok: true, task: { allowed_actions: [] } })
    expect(f.get(task.id).running).toBe(0)
    expect(callback.signal.aborted).toBe(true)
    expect(deliveries(task.id)).toEqual([{ state: 'failed', delivery: 'cancelled', stop_requested: 1 }])
    expect(f.runtime.stop).not.toHaveBeenCalled()
  } finally { callback.release() }
})

it('rejects dispatches that were still validating at the time of Stop', async () => {
  const { begin, stop, state } = await chat()
  const runId = begin()
  const creating = f.tasks.applyPersonTask(1, {
    action: 'create', title: 'Check', goal: 'Run the check', idempotency_key: randomUUID(),
  }, undefined, { sessionId, runId, messages: [], turnSignal: state.abortController.signal })
  const rejected = expect(creating).rejects.toMatchObject({ name: 'AbortError' })
  await stop()
  await rejected
  expect(f.store.listPersonTasks(1)).toHaveLength(0)
})

it('leaves another queued result deliverable even if both tasks share a title', async () => {
  const { state, stop, server } = await chat()
  const { task } = await f.create()
  await f.run(task.id)
  const other = await f.create({ title: task.title })
  await f.run(other.task.id)
  const delivery = await import('../../packages/server/src/modules/studio/services/person/delivery')
  await delivery.deliverPersonResults()
  expect(state.queue).toHaveLength(1)
  server.executeRun.mockImplementationOnce(async () => {
    await f.reportDelivery(other.execution.id)
    server.markExternalRunCompleted(sessionId, 'run.completed')
  })
  await Promise.all([stop(), stop()])
  await vi.waitFor(() => expect(deliveries(other.task.id)[0].delivery).toBe('delivered'))
  expect(deliveries(task.id)).toEqual([{ state: 'failed', delivery: 'cancelled', stop_requested: 1 }])
  expect(f.db.prepare('SELECT execution_id FROM person_task_returns').all()).toEqual([{ execution_id: other.execution.id }])
})

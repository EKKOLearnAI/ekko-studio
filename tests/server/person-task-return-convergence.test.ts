import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { acceptanceFixture, type AcceptanceFixture } from './fixtures/person-acceptance'

let f: AcceptanceFixture

beforeEach(async () => { f = await acceptanceFixture() })
afterEach(async context => { await f.close(context.task.name) })

async function terminalDelivery(state: 'finished' | 'failed' | 'interrupted') {
  const { task, execution } = await f.create()
  f.db.prepare('UPDATE person_executions SET state=?,error=? WHERE id=?')
    .run(state, state === 'interrupted' ? 'Task stopped before completion' : '', execution.id)
  f.store.personEvent(execution, state === 'interrupted' ? 'run.interrupted' : `run.${state}`, {
    execution_id: execution.id,
    state,
  })
  const delivery = await import('../../packages/server/src/modules/studio/services/person/delivery')
  delivery.readyPersonDelivery(f.store.getPersonExecution(1, execution.id))
  await delivery.deliverPersonResults()
  return { task, execution, delivery }
}

it.each(['finished', 'failed', 'interrupted'] as const)(
  'publishes one consumable callback for the %s terminal state',
  async state => {
    const { task, execution } = await terminalDelivery(state)
    expect(f.runtime.deliver).toHaveBeenCalledTimes(1)
    expect(f.runtime.deliver).toHaveBeenCalledWith(expect.objectContaining({
      executionId: execution.id,
      taskId: task.id,
      status: state,
    }))
  },
)

it('makes an interrupted result visible to incremental event readers', async () => {
  const { task, execution } = await terminalDelivery('interrupted')
  const { personTools } = await import('../../packages/server/src/modules/studio/services/person/tools')
  const tools = personTools(1, 'main', undefined, task.session_id)
  const events = tools.find(tool => tool.name === 'bot_execution_events')!
  const first: any = await events.execute({ execution_id: execution.id, after: 0 })
  expect(first).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'run.interrupted' }),
  ]))

  const lastId = Math.max(...first.map((event: any) => Number(event.id)))
  const emptyReads = await Promise.all([
    events.execute({ execution_id: execution.id, after: lastId }),
    events.execute({ execution_id: execution.id, after: lastId }),
    events.execute({ execution_id: execution.id, after: lastId }),
  ])
  expect(emptyReads).toEqual([[], [], []])

  const query = tools.find(tool => tool.name === 'bot_tasks_query')!
  const snapshots = await Promise.all([
    query.execute({ task_id: task.id }),
    query.execute({ task_id: task.id }),
    query.execute({ task_id: task.id }),
  ]) as any[]
  expect(snapshots.map(snapshot => snapshot.task.execution_state)).toEqual(['interrupted', 'interrupted', 'interrupted'])
  expect(new Set(snapshots.map(snapshot => snapshot.task.revision)).size).toBe(1)
})

it('deduplicates repeated delivery polling while a callback is queued', async () => {
  const { execution, delivery } = await terminalDelivery('failed')
  await delivery.deliverPersonResults()
  await delivery.deliverPersonResults()
  expect(f.runtime.deliver).toHaveBeenCalledTimes(1)
  expect(f.db.prepare('SELECT state FROM person_deliveries WHERE execution_id=?').get(execution.id)!.state).toBe('queued')
})

it('turns a stop-before-start into one terminal callback instead of a silent cancellation', async () => {
  const { task, execution } = await f.create()
  const current = f.get(task.id)
  await f.tasks.applyPersonTask(1, {
    action: 'stop',
    task_id: task.id,
    execution_id: execution.id,
    expected_revision: current.revision,
    expected_execution_id: current.execution_id,
    idempotency_key: 'stop-before-start',
  })
  await f.runner.tickPersonWork()
  expect(f.runtime.deliver).toHaveBeenCalledTimes(1)
  expect(f.runtime.deliver).toHaveBeenCalledWith(expect.objectContaining({
    executionId: execution.id,
    status: 'interrupted',
    error: 'Task stopped before execution',
    stopRequested: true,
  }))
})

function turn(returnExecutionId?: string) {
  return { sessionId: 'person-main-1', runId: randomUUID(), messages: [], returnExecutionId }
}

async function control(task_id: string, action: 'stop' | 'continue', origin = turn(), tools = f.personTaskTools(1, origin.sessionId)) {
  const query: any = await tools.find(t => t.name === 'bot_tasks_query')!.execute({ task_id }, origin)
  return tools.find(t => t.name === 'bot_task_control')!.execute({ task_ref: query.task.task_ref, action,
    ...(action === 'continue' ? { message: 'Resume the same review' } : {}) }, origin)
}

it('keeps a stopped review report-only across restart, then accepts a new user turn', async () => {
  const { task, execution } = await f.create({ title: 'Review #4046' })
  const tools = f.personTaskTools(1, task.session_id), stopTurn = turn()
  f.db.prepare("UPDATE person_executions SET state='running' WHERE id=?").run(execution.id)
  expect(await control(task.id, 'stop', stopTurn, tools)).toMatchObject({ ok: true })
  await f.tasks.acknowledgePersonStop(f.store.getPersonExecution(1, execution.id))
  expect(await control(task.id, 'continue', stopTurn, tools)).toMatchObject({ ok: false })
  await f.reopen()
  const delivery = await import('../../packages/server/src/modules/studio/services/person/delivery')
  await delivery.deliverPersonResults()
  const callback = vi.mocked(f.runtime.deliver).mock.lastCall![0]
  expect(callback).toMatchObject({ executionId: execution.id, stopRequested: true, status: 'interrupted' })
  const origin = turn(execution.id)
  expect(await control(task.id, 'continue', origin)).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } })
  const replacement = await f.personTaskTools(1, task.session_id).find(t => t.name === 'bot_task_create')!
    .execute({ title: 'Replacement', goal: 'Retry the same review' }, origin)
  expect(replacement).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } })
  expect(f.store.listPersonTasks(1)).toHaveLength(1)
  expect(f.store.taskPersonExecutions(1, task.id)).toHaveLength(1)
  const { addMessage } = await import('../../packages/server/src/modules/studio/repositories/session-store')
  const reply = delivery.persistPersonDeliveryReply({ userId: 1, executionId: execution.id, claimId: callback.claimId },
    task.session_id, () => ({ messageId: addMessage({ session_id: task.session_id, role: 'assistant', content: '已停止' }) }), [])
  expect(reply.receipt?.state).toBe('interrupted')
  await delivery.deliverPersonResults()
  expect(f.runtime.deliver).toHaveBeenCalledTimes(1)
  expect(await control(task.id, 'continue')).toMatchObject({ ok: true, execution: { state: 'queued' } })
  expect(f.store.taskPersonExecutions(1, task.id)[0]).toMatchObject({ session_id: execution.session_id, stop_requested: 0 })
})

it('blocks a different callback from restarting a stopped task, without disabling runtime recovery', async () => {
  const { task: stopped } = await f.create()
  expect(await control(stopped.id, 'stop')).toMatchObject({ ok: true })
  // Even an identical error string from a runtime is not a Stop control.
  const { task, execution } = await terminalDelivery('interrupted')
  const callback = turn(execution.id)
  expect(await control(stopped.id, 'continue', callback)).toMatchObject({ ok: false })
  expect(await control(task.id, 'continue', callback)).toMatchObject({ ok: true })
  expect(f.store.taskPersonExecutions(1, stopped.id)).toHaveLength(1)
})

it.each([false, true])('reports only the newest of three undelivered stops, upgrading old data=%s', async upgrade => {
  const { task } = await f.create()
  const ids: string[] = []
  for (let i = 0; i < 3; i++) {
    if (i) expect(await control(task.id, 'continue')).toMatchObject({ ok: true })
    ids.push(f.get(task.id).execution_id!)
    expect(await control(task.id, 'stop')).toMatchObject({ ok: true })
  }
  if (upgrade) {
    // Old callbacks were parked while waiting for the next execution.
    f.db.exec('ALTER TABLE person_executions DROP COLUMN stop_requested')
    for (let i = 0; i < 2; i++) f.db.prepare("UPDATE person_deliveries SET state='pending',wait_for_json=? WHERE execution_id=?")
      .run(JSON.stringify([ids[i + 1]]), ids[i])
  }
  await f.reopen()
  const { deliverPersonResults } = await import('../../packages/server/src/modules/studio/services/person/delivery')
  await deliverPersonResults()
  expect(vi.mocked(f.runtime.deliver).mock.calls.map(([r]) => r.executionId)).toEqual([ids[2]])
  await f.reportDelivery(ids[2])
  await deliverPersonResults()
  expect(f.runtime.deliver).toHaveBeenCalledTimes(1)
  expect(f.get(task.id)).toMatchObject({ status: 'open', running: 0, pending_count: 0 })
  expect(f.store.taskPersonExecutions(1, task.id)).toHaveLength(3)
})

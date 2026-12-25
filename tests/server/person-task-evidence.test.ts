import { beforeEach, afterEach, it, expect } from 'vitest'
import { acceptanceFixture, type AcceptanceFixture } from './fixtures/person-acceptance'

let f: AcceptanceFixture
beforeEach(async () => {
  f = await acceptanceFixture()
})
afterEach(async () => {
  await f.close('task-evidence')
})

async function tools(owner = 1) {
  const { personTools } = await import('../../packages/server/src/modules/studio/services/person/tools')
  const list = personTools(owner, 'main', undefined, 'person-main-' + owner)
  return (name: string, args: Record<string, unknown>) =>
    list.find((tool) => tool.name === name)!.execute(args) as Promise<any>
}

it('finds evidence beyond both old limits without re-running, including after reopening', async () => {
  const { task, execution } = await f.create({ title: '登录检查', goal: '检查验证码' })
  const mark = 'invalid-code-test-37'
  f.execute.mockImplementation(async (input) => {
    input.onEvent('tool.completed', { api_key: 'never-return', out: '🍊'.repeat(34000) + mark })
    return { ok: true, output: 'a'.repeat(12400) + 'Conclusion-at-end' }
  })
  await f.run(task.id)
  await f.reopen()
  const read = await tools()
  const query = { execution_id: execution.id }
  const detail = await read('bot_tasks_query', { task_id: task.id })
  expect(detail.latest_record.ending).toContain('Conclusion-at-end')
  const hits = await read('bot_execution_events', { ...query, search: mark })
  expect(hits[0].payload).toContain(mark)
  let payload = '',
    offset: number | null = 0
  do {
    const [part] = await read('bot_execution_events', { ...query, event_id: hits[0].id, offset })
    payload += part.payload
    offset = part.next_offset
  } while (offset !== null)
  expect(JSON.parse(payload)).toEqual({ api_key: '[redacted]', out: '🍊'.repeat(34000) + mark })
  const { createPersonContext } = await import('../../packages/server/src/modules/studio/services/person/context')
  const ctx = createPersonContext(1, 'person-main-1', 16000)
  expect(JSON.stringify(ctx.loadHistory('登录检查具体做了什么？'))).toContain(mark)
  expect(JSON.stringify(ctx.loadHistory('你具体干了什么？'))).toContain(mark)
  expect(JSON.stringify(ctx.loadHistory('巴黎天气'))).not.toContain(mark)
  expect(f.execute).toHaveBeenCalledTimes(1)
  expect(f.store.listPersonTasks(1)).toHaveLength(1)
})

it('binds event reads to both the owner and the execution', async () => {
  const a = await f.create(),
    b = await f.create()
  f.store.personEvent(a.execution, 'tool.completed', { result: 'private' })
  const event_id = Number(f.store.personEvents(1, a.execution.id).at(-1)!.id)
  const mine = await tools(),
    other = await tools(2)
  expect(await mine('bot_execution_events', { execution_id: b.execution.id, event_id })).toEqual([])
  await expect(other('bot_execution_events', { execution_id: a.execution.id, event_id })).rejects.toThrow()
})

it('pages through older runs and distinguishes outcomes without dispatching work', async () => {
  const { task, execution } = await f.create()
  const ids = [execution.id]
  f.store.setPersonExecution(execution, 'finished', { output: 'first attempt' })
  for (let i = 0; i < 6; i++) {
    const next = f.store.enqueuePersonExecution(f.store.getPersonTask(1, task.id))
    f.store.personEvent(next, 'tool.failed', { tool_name: 'build', error: 'missing input' })
    f.store.setPersonExecution(next, 'failed', { error: 'build failed' })
    ids.push(next.id)
  }
  const read = await tools()
  const first = await read('bot_tasks_query', { task_id: task.id })
  expect(first.latest_record.actions).toContainEqual({ tool: 'build', kind: 'tool.failed', count: 1 })
  expect(first.next_execution_offset).toBe(5)
  const more = await read('bot_tasks_query', { task_id: task.id, execution_offset: first.next_execution_offset })
  expect(more.next_execution_offset).toBeNull()
  expect([...first.executions, ...more.executions].map((item) => item.id)).toEqual(ids.reverse())
  expect(more.executions.at(-1).output_preview).toBe('first attempt')
  expect(f.execute).not.toHaveBeenCalled()
})

it('reports files recorded by the actual workspace diff event without requiring a worker', async () => {
  const { task, execution } = await f.create()
  f.store.personEvent(execution, 'workspace.diff.completed', {
    change: { files: [{ path: 'audit.txt', change_type: 'added', patch: 'not in the summary' }] },
  })
  const detail = await (await tools())('bot_tasks_query', { task_id: task.id })
  expect(detail.latest_record.files).toEqual([
    { event_id: expect.any(Number), path: 'audit.txt', change_type: 'added' },
  ])
  expect(f.execute).not.toHaveBeenCalled()
})

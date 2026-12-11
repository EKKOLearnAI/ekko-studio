import { expect, it, vi } from 'vitest'
import { ChatRunSocket } from '../../packages/server/src/modules/studio/sockets/chat-run'
import { TaskPlanRuns } from '../../packages/server/src/modules/studio/services/task-plan-runs'
import type { QueuedRun } from '../../packages/server/src/modules/studio/services/chat-run/types'

vi.mock('../../packages/server/src/modules/studio/repositories/session-store', async original => ({
  ...await original<object>(),
  getSession: () => ({ id: 'session', profile: 'work', source: 'coding_agent' }),
  addMessage: () => 11,
}))

function fixture(authorize?: QueuedRun['authorize']) {
  const row = (queue_id: string): QueuedRun => ({ queue_id, profile: 'work', input: queue_id })
  const selected = { ...row('selected'), requestedTurnId: 'run', authorize }
  const state = { profile: 'work', source: 'coding_agent', isWorking: true, runId: 'run', messages: [],
    queue: [row('earlier'), selected, row('later')] }
  const plans = new TaskPlanRuns(vi.fn(), vi.fn())
  const context = plans.begin('session', 'work', () => state, undefined, true)
  const emit = vi.fn()
  const server: ChatRunSocket = Object.assign(Object.create(ChatRunSocket.prototype), {
    taskPlanRuns: plans, sessionMap: new Map([['session', state]]), nsp: { to: () => ({ emit }) },
  })
  return { server, state, selected, context, emit }
}

it('replays acknowledged messages by cursor without another transcript write or queue move', async () => {
  const { server, state, context, emit } = fixture()
  await expect(server.readTurnInput(context, 'other', '')).rejects.toThrow()
  expect(state.queue).toHaveLength(3)
  const expected = [{ id: 'selected', text: 'selected' }]
  expect(await server.readTurnInput(context, 'work', '')).toEqual(expected)
  expect(await server.readTurnInput(context, 'work', '')).toEqual(expected)
  expect(await server.readTurnInput(context, 'work', 'selected')).toEqual([])
  expect(state.queue.map(row => row.queue_id)).toEqual(['earlier', 'later'])
  expect(state.messages).toHaveLength(1)
  expect(emit.mock.calls.map(([event]) => event)).toEqual(['run.queued'])
  state.runId = 'next'
  await expect(server.readTurnInput(context, 'work', '')).rejects.toThrow()
})

it('honors cancellation during the share permission check', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const { server, state, selected, context, emit } = fixture(() => gate)
  const read = server.readTurnInput(context, 'work', '')
  state.queue.splice(state.queue.indexOf(selected), 1)
  release()
  expect(await read).toEqual([])
  expect(state.messages).toHaveLength(0)
  expect(emit).not.toHaveBeenCalled()
})

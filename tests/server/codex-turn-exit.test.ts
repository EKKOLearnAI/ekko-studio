import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { CodingAgentRunManager } from '../../packages/server/src/modules/coding-agents/services/runtime/run-manager'
import { configureRunState } from '../../packages/server/src/modules/studio/public/run-state'
import { initAllHermesTables } from '../../packages/server/src/modules/studio/infrastructure/database/schemas'
import { getSessionContextMessages } from '../../packages/server/src/modules/studio/public/sessions'
import { applyResponseStreamEvent, flushResponseRunToDb } from '../../packages/server/src/modules/studio/services/chat-run/response-stream'
import { extractResponseText } from '../../packages/server/src/modules/studio/services/chat-run/response-utils'

const spawn = vi.hoisted(() => vi.fn())
const state = vi.hoisted(() => ({ db: null as DatabaseSync | null }))
vi.mock('../../packages/server/src/modules/studio/infrastructure/database/index', () => ({
  getDb: () => state.db, isSqliteAvailable: () => true,
}))
vi.mock('child_process', async importOriginal => ({ ...await importOriginal<typeof import('child_process')>(), spawn }))
vi.mock('../../packages/server/src/modules/coding-agents/services/codex/usage', () => ({
  readCodexTurnAccounting: async () => [null, []],
}))
vi.mock('../../packages/server/src/modules/studio/public/process-tree', () => ({ killOwnedProcessTree: vi.fn() }))

beforeAll(() => {
  state.db = new DatabaseSync(':memory:')
  initAllHermesTables()
})
afterAll(() => state.db?.close())
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function start(mode: 'scoped' | 'global' = 'scoped') {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
  const child = Object.assign(new EventEmitter(), {
    pid: 2147483001, stdin: new PassThrough(), stdout: new PassThrough(),
    exitCode: null as number | null, signalCode: null as NodeJS.Signals | null,
  })
  // A successful turn also launches a separate memory export.
  spawn.mockImplementation((command: string) => command === 'codex' ? child : new EventEmitter())
  const terminal: Array<{ event: string; output?: string; error?: string }> = []
  configureRunState({
    applyResponseStreamEvent, flushResponseRunToDb, extractResponseText,
    getChatRunServer: () => ({
      emitExternalEvent: (_, event, payload) => {
        if (event === 'run.completed' || event === 'run.failed') terminal.push(payload)
      },
    }),
    getOrCreateSession: () => ({ messages: [], isWorking: false, events: [], queue: [] }),
    calcAndUpdateUsage: async () => ({}), updateContextTokenUsage: vi.fn(),
    startWorkspaceRunCheckpoint: vi.fn(), completeWorkspaceRunCheckpoint: vi.fn(),
  })
  const manager = new CodingAgentRunManager()
  const sessionId = randomUUID()
  manager.start({
    agentId: 'codex', mode, sessionId, agentSessionId: sessionId, workspaceDir: process.cwd(),
    command: 'codex', args: [], shellCommand: '', profile: 'default', provider: '', model: '',
    permissionMode: mode === 'global' ? 'full_access' : 'ask', codexSteering: mode === 'global',
  })
  manager.send(sessionId, 'hello')
  const feed = (frame: object) => child.stdout.write(JSON.stringify(frame) + '\n')
  feed({ id: 1, result: {} })
  feed({ id: 2, result: { thread: { id: 'thread' } } })
  feed({ id: 3, result: { turn: { id: 'turn' } } })
  feed({ method: 'item/agentMessage/delta', params: { threadId: 'thread', turnId: 'turn', delta: 'OK' } })
  const complete = (status = 'completed', id = 'turn') =>
    feed({ method: 'turn/completed', params: { threadId: 'thread', turn: { id, status } } })
  const close = async (code: number | null, signal: NodeJS.Signals | null = null) => {
    child.exitCode = code
    child.signalCode = signal
    child.emit('close', code, signal)
    await vi.advanceTimersByTimeAsync(0)
    return terminal
  }
  return { sessionId, manager, child, kill, complete, close }
}

it.skipIf(process.platform === 'win32').each(['scoped', 'global'] as const)(
  'completes a successful %s turn when Studio interrupts the lingering app-server', async mode => {
    const { child, sessionId, kill, complete, close } = start(mode)
    complete()
    expect(child.stdin.writableEnded).toBe(true)
    vi.advanceTimersByTime(1499)
    expect(kill).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(kill).toHaveBeenCalledWith(-child.pid, 'SIGINT')
    expect(await close(null, 'SIGINT')).toMatchObject([{ event: 'run.completed', output: 'OK' }])
    expect(getSessionContextMessages(sessionId).filter(m => m.role === 'assistant')).toMatchObject([{ content: 'OK' }])
  },
)

it('completes once on normal exit and cancels pending cleanup', async () => {
  const { kill, complete, close } = start()
  complete()
  const events = await close(0)
  vi.advanceTimersByTime(1600)
  expect(kill).not.toHaveBeenCalled()
  expect(events).toMatchObject([{ event: 'run.completed', output: 'OK' }])
})

it.each(['failed', 'interrupted'])('respects protocol status %s even on exit zero', async status => {
  const { complete, close } = start()
  complete(status)
  expect(await close(0)).toMatchObject([{ event: 'run.failed', error: 'Codex turn ' + status }])
})

it('rejects a different turn and reports the signal on early close', async () => {
  const { child, complete, close } = start()
  complete('completed', 'other')
  expect(child.stdin.writableEnded).toBe(false)
  expect(await close(null, 'SIGTERM')).toMatchObject([{ event: 'run.failed', error: expect.stringContaining('SIGTERM') }])
})

it('reports an external SIGINT even after protocol success', async () => {
  const { complete, close } = start()
  complete()
  expect(await close(null, 'SIGINT')).toMatchObject([{ event: 'run.failed', error: expect.stringContaining('SIGINT') }])
})

it.each([[null, 'SIGTERM', 'SIGTERM'], [null, null, 'unknown'], [7, null, 'code 7']] as const)(
  'does not mask exit %s / %s after cleanup', async (code, signal, detail) => {
    const { complete, close } = start()
    complete()
    vi.advanceTimersByTime(1500)
    expect(await close(code, signal)).toMatchObject([{ event: 'run.failed', error: expect.stringContaining(detail) }])
  },
)

it('keeps a protocol failure when cleanup also interrupts the child', async () => {
  const { complete, close } = start('global')
  complete('failed')
  vi.advanceTimersByTime(1500)
  expect(await close(null, 'SIGINT')).toMatchObject([{ event: 'run.failed', error: 'Codex turn failed' }])
})

it('does not claim an external interrupt if sending cleanup failed', async () => {
  const { kill, complete, close } = start()
  kill.mockImplementation(() => { throw new Error('ESRCH') })
  complete()
  vi.advanceTimersByTime(1500)
  expect(await close(null, 'SIGINT')).toMatchObject([{ event: 'run.failed', error: expect.stringContaining('SIGINT') }])
})

it.each([false, true])('does not complete a cancelled turn on SIGINT (protocol completed: %s)', async completed => {
  const { manager, sessionId, complete, close } = start()
  if (completed) complete()
  manager.stop(sessionId, { reportClosed: false })
  expect(await close(null, 'SIGINT')).toEqual([])
})

it('ends an observed Claude Code turn whose reply was cut off at the output limit', async () => {
  const { manager } = start()
  const terminal: any[] = []
  const session = { messages: [], isWorking: false, events: [], queue: [] }
  configureRunState({
    applyResponseStreamEvent, flushResponseRunToDb, extractResponseText,
    getChatRunServer: () => ({ emitExternalEvent: (_: string, event: string, payload: any) => { if (event.startsWith('run.')) terminal.push({ ...payload, event }) } }),
    getOrCreateSession: () => session,
    calcAndUpdateUsage: async () => ({}), updateContextTokenUsage: vi.fn(),
    startWorkspaceRunCheckpoint: vi.fn(), completeWorkspaceRunCheckpoint: vi.fn(),
  } as any)
  const sessionId = randomUUID()
  manager.start({
    agentId: 'claude-code', mode: 'scoped', sessionId, agentSessionId: sessionId, workspaceDir: process.cwd(),
    command: 'claude', args: [], shellCommand: '', profile: 'default', provider: '', model: '', permissionMode: 'ask',
  } as any)
  manager.handleResponseEvent(sessionId, { type: 'response.output_text.delta', data: { delta: 'cut off' } })
  manager.handleResponseEvent(sessionId, { type: 'response.incomplete', data: { response: { id: 'r1', status: 'incomplete',
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'cut off' }] }] } } })
  await vi.advanceTimersByTimeAsync(0)
  expect(terminal).toMatchObject([{ event: 'run.completed', output: 'cut off' }])
})

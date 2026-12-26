import { tmpdir } from 'node:os'
import { beforeEach, expect, it, vi } from 'vitest'

const fixtures = vi.hoisted(() => ({
  runAndWait: vi.fn(),
  waitForRunTermination: vi.fn(),
  abortSession: vi.fn(),
  getRunInfo: vi.fn(),
  stopCodingAgent: vi.fn(),
}))

vi.mock('../../packages/server/src/modules/studio/public/chat-run', () => ({
  getChatRunServer: () => ({
    runAndWait: fixtures.runAndWait,
    waitForRunTermination: fixtures.waitForRunTermination,
    abortSession: fixtures.abortSession,
  }),
}))
vi.mock('../../packages/server/src/modules/coding-agents/services/runtime/run-manager', () => ({
  codingAgentRunManager: {
    getRunInfo: fixtures.getRunInfo,
    stop: fixtures.stopCodingAgent,
  },
}))
vi.mock('../../packages/server/src/modules/studio/public/workspace-manager', () => ({
  requireExistingWorkspaceDirectory: (dir: string) => dir,
}))
vi.mock('../../packages/server/src/modules/studio/public/provider-account', () => ({
  withSocketProviderAccount: (run: unknown) => run,
}))
vi.mock('../../packages/server/src/modules/studio/services/chat-run/workspace', () => ({
  ensureHermesRunWorkspace: async (_sid: string, _profile: string, workspace?: string | null) => workspace || '/tmp/workspace',
}))
vi.mock('../../packages/server/src/modules/studio/services/chat-run/model-run-prompt', () => ({
  writeModelRunProfileToken: vi.fn(),
}))
vi.mock('../../packages/server/src/modules/studio/services/chat-run/studio-mcp', () => ({
  hermesStudioMcpCapabilities: async () => ({}),
}))
vi.mock('../../packages/server/src/modules/studio/public/runs/prompt', () => ({
  getSystemPrompt: () => '',
}))
vi.mock('../../packages/server/src/modules/studio/services/chat-run/model-config', () => ({
  resolveBridgeRunModelConfig: async () => ({ provider: 'fixture', model: 'fixture/model' }),
}))
vi.mock('../../packages/server/src/modules/studio/repositories/session-store', () => ({
  createSession: vi.fn(),
  addMessage: vi.fn(),
  getSession: (id: string) => ({ id, source: 'cli', agent: 'hermes', profile: 'default', studio_user_id: '1' }),
  getFirstSessionMessageByRole: () => undefined,
  getSessionMessageCountByRole: () => 1,
  updateSession: vi.fn(),
  updateSessionStats: vi.fn(),
}))
vi.mock('../../packages/server/src/modules/studio/services/chat-run/compression', async importOriginal => ({
  ...await importOriginal<typeof import('../../packages/server/src/modules/studio/services/chat-run/compression')>(),
  buildCompressedHistory: async (...args: any[]) => {
    await args[7]?.([], 0)
    return []
  },
}))
vi.mock('../../packages/server/src/modules/studio/services/chat-run/workspace-diff-tracker', () => ({
  startWorkspaceRunCheckpoint: vi.fn(),
  completeWorkspaceRunCheckpoint: vi.fn(() => null),
}))
vi.mock('../../packages/server/src/modules/studio/services/usage/bridge-model-usage', () => ({
  recordBridgeModelUsage: vi.fn(),
}))
vi.mock('../../packages/server/src/modules/studio/repositories/run-usage-store', () => ({
  completeRunUsage: vi.fn(),
}))
vi.mock('../../packages/server/src/modules/studio/public/pet-events', () => ({
  observeRunChatPetEvent: vi.fn(),
}))
vi.mock('../../packages/server/src/modules/studio/public/logging', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  bridgeLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

import { executePersonTask } from '../../packages/server/src/bootstrap/person-task-runtime'
import { handleBridgeRun } from '../../packages/server/src/modules/studio/services/chat-run/handle-bridge-run'

beforeEach(() => {
  fixtures.runAndWait.mockReset().mockResolvedValue({ ok: true, output: 'done' })
  fixtures.waitForRunTermination.mockReset().mockResolvedValue(undefined)
  fixtures.abortSession.mockReset().mockResolvedValue(undefined)
  fixtures.getRunInfo.mockReset().mockReturnValue(undefined)
  fixtures.stopCodingAgent.mockReset()
})

it('disables background delegation when executePersonTask dispatches Hermes or Ekko workers', async () => {
  const baseInput = {
    sessionId: 'person-task-exec-1',
    prompt: 'Run backend and frontend tests',
    workspace: '/tmp/person-workspace',
    user: { id: 1, username: 'owner', role: 'admin' as const },
    signal: new AbortController().signal,
    taskTimeoutMinutes: 10,
    onEvent: vi.fn(),
  }

  await executePersonTask({
    ...baseInput,
    selection: { runtime: 'hermes', profile: 'default', model: 'm1', provider: 'p1' } as any,
  })
  expect(fixtures.runAndWait).toHaveBeenLastCalledWith(
    expect.objectContaining({
      session_id: 'person-task-exec-1',
      source: 'api_server',
      background_delegation_enabled: false,
    }),
    expect.any(Object),
  )

  await executePersonTask({
    ...baseInput,
    selection: { runtime: 'ekko', profile: 'default', model: 'm1', provider: 'p1' } as any,
  })
  expect(fixtures.runAndWait).toHaveBeenLastCalledWith(
    expect.objectContaining({
      session_id: 'person-task-exec-1',
      source: 'builtin_agent',
      coding_agent_id: 'ekko-agent',
      background_delegation_enabled: false,
    }),
    expect.any(Object),
  )

  await executePersonTask({
    ...baseInput,
    selection: { runtime: 'codex', profile: 'default', model: 'm1', provider: 'p1' } as any,
  })
  const codexCall = fixtures.runAndWait.mock.calls.at(-1)?.[0]
  expect(codexCall?.source).toBe('coding_agent')
  expect(codexCall).not.toHaveProperty('background_delegation_enabled')
})

it('forces background_delegation_enabled=false for person-task bridge sessions while keeping single-chat enabled', async () => {
  const runBridge = async (sessionId: string) => {
    const contextEstimateCalls: any[] = []
    const chatCalls: any[] = []
    const bridge: any = {
      async contextEstimate(...args: any[]) {
        contextEstimateCalls.push(args[4])
        return { fixed_context_tokens: 10 }
      },
      async chat(...args: any[]) {
        chatCalls.push(args[5])
        return { run_id: `run-${sessionId}` }
      },
      async *streamOutput() {
        yield { session_id: sessionId, run_id: `run-${sessionId}`, done: true, events: [], output: 'ok', delta: 'ok', status: 'complete' }
      },
      async goalEvaluate() { return { should_continue: false } },
      async pollTitle() { return { title: null } },
    }
    const socket: any = {
      id: 'sock-1',
      data: { user: { id: 1, username: 'owner', role: 'admin' } },
      join: () => {},
      to: () => ({ emit: () => {} }),
      emit: () => {},
    }
    const nsp: any = { to: () => ({ emit: () => {} }), emit: () => {}, adapter: { rooms: new Map() } }
    const sessionMap = new Map()
    await handleBridgeRun(
      nsp,
      socket,
      { session_id: sessionId, input: 'delegate work', source: 'api_server', workspace: tmpdir() },
      'default',
      sessionMap,
      bridge,
      false,
      async () => ({ messages: [], events: [], isWorking: false, queue: [] } as any),
      () => {},
    )
    return { contextEstimateCalls, chatCalls }
  }

  const personTaskRun = await runBridge('person-task-abc')
  expect(personTaskRun.contextEstimateCalls).toEqual([expect.objectContaining({ background_delegation_enabled: false })])
  expect(personTaskRun.chatCalls).toEqual([expect.objectContaining({ background_delegation_enabled: false })])

  const singleChatRun = await runBridge('chat-session-1')
  expect(singleChatRun.contextEstimateCalls).toEqual([expect.objectContaining({ background_delegation_enabled: true })])
  expect(singleChatRun.chatCalls).toEqual([expect.objectContaining({ background_delegation_enabled: true })])
})

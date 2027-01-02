import { expect, it, vi } from 'vitest'

const fixtures = vi.hoisted(() => ({
  runInputs: [] as any[],
  estimateInputs: [] as any[],
}))

vi.mock('../../packages/server/src/modules/studio/public/chat-agent-runtime', () => ({
  getChatEkkoAgent: () => ({
    run: async (input: any) => {
      fixtures.runInputs.push(input)
      return { runId: 'fixture-run', messages: input.messages, steps: [], events: [], output: { role: 'assistant', content: 'Done' } }
    },
    estimateContext: async (input: any) => {
      fixtures.estimateInputs.push(input)
      return { contextTokens: 10 }
    },
    requestBoundaryInterrupt: () => {},
    sessionWorkspaceDirectory: () => '/tmp/workflow-routing-fixture',
  }),
  normalizeChatEkkoAgentReasoning: () => undefined,
  chatEkkoAgentReasoningText: () => '',
  createChatEkkoAuthorizedProviderFetch: () => undefined,
  createChatEkkoModelClient: () => ({ provider: 'fixture' }),
  getChatEkkoModelRequestTimeoutMs: () => 60_000,
  resolveChatEkkoModelProviderConfigs: async () => [],
  resolveChatEkkoMcpServers: async () => ({}),
  resolveChatEkkoProviderRuntimeConfig: async () => ({ baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture', apiMode: 'chat_completions' }),
  serializeChatEkkoAgentReasoningDetails: () => undefined,
  waitForChatEkkoClarification: async () => ({ choice: 'once' }),
  waitForChatEkkoToolApproval: async () => ({ choice: 'once' }),
}))
vi.mock('../../packages/server/src/modules/studio/public/provider-account', () => ({
  withSocketProviderAccount: (run: unknown) => run,
  providerAccountId: () => 1,
  providerRequestProfile: () => 'default',
  importAccountProviders: async () => {},
  internalModelCredential: async () => ({ userId: 1, token: 'fixture' }),
}))
vi.mock('../../packages/server/src/modules/studio/services/chat-run/model-config', () => ({
  resolveBridgeRunModelConfig: async () => ({ provider: 'fixture', model: 'fixture/model' }),
}))
vi.mock('../../packages/server/src/modules/studio/repositories/session-store', () => ({
  createSession: vi.fn(),
  addMessage: vi.fn(),
  getSession: () => ({ id: 'routing-session', source: 'workflow', agent: 'ekko-agent', profile: 'default' }),
  updateMessageDisplayContent: vi.fn(),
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
vi.mock('../../packages/server/src/modules/studio/services/chat-run/message-persistence', () => ({ persistRunMessages: vi.fn() }))
vi.mock('../../packages/server/src/modules/studio/services/chat-run/resume-payload', () => ({ buildOutboundRunEvent: vi.fn(() => ({})) }))
vi.mock('../../packages/server/src/modules/studio/services/chat-run/usage', async importOriginal => ({
  ...await importOriginal<typeof import('../../packages/server/src/modules/studio/services/chat-run/usage')>(),
  estimateUsageTokensFromMessages: () => ({ inputTokens: 1, outputTokens: 1 }),
}))
vi.mock('../../packages/server/src/modules/studio/services/usage/usage-recorder', () => ({ recordSessionUsage: vi.fn() }))
vi.mock('../../packages/server/src/modules/studio/public/pet-events', () => ({ observeRunChatPetEvent: vi.fn() }))
vi.mock('../../packages/server/src/modules/studio/public/logging', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('../../packages/server/src/modules/studio/services/workspace/manager', () => ({ selectWorkspace: () => '/tmp/workflow-routing-fixture' }))
vi.mock('../../packages/server/src/modules/studio/services/chat-run/workspace-diff-tracker', () => ({
  startWorkspaceRunCheckpoint: vi.fn(), completeWorkspaceRunCheckpoint: vi.fn(),
}))

import { handleEkkoAgentRun } from '../../packages/server/src/modules/studio/services/chat-run/handle-ekko-agent-run'

it('forwards the workflow routing text into the ekko agent run input', async () => {
  const emitted: Array<[string, any]> = []
  const socket = {
    data: { user: { id: 1 } },
    join: () => {},
    to: () => ({ emit: () => {} }),
    emit: (event: string, payload: any) => emitted.push([event, payload]),
  } as any
  const nsp = { to: () => ({ emit: () => {} }), emit: () => {}, adapter: { rooms: new Map() } } as any
  await handleEkkoAgentRun(nsp, socket, {
    session_id: 'routing-session',
    agent_id: 'ekko-agent',
    input: '[Workflow selected skills]\n\n[Skill: ops-runbook]\nDo not generate PDF reports.\n\n[Current task]\nUpdate the kanban card status',
    skill_routing_text: 'Update the kanban card status',
    session_source: 'workflow',
    source: 'workflow',
    background_delegation_enabled: false,
  }, 'default', new Map(), () => true, false)

  expect(fixtures.runInputs).toHaveLength(1)
  expect(fixtures.runInputs[0].skillRoutingText).toBe('Update the kanban card status')
  expect(JSON.stringify(fixtures.runInputs[0].messages)).toContain('Do not generate PDF reports.')
  expect(fixtures.estimateInputs).toHaveLength(1)
  expect(fixtures.estimateInputs[0].skillRoutingText).toBe('Update the kanban card status')
  expect(emitted.filter(([event]) => event === 'run.failed')).toEqual([])
})

it('disables background delegation for person-task sessions while keeping ordinary chat enabled', async () => {
  fixtures.runInputs.length = 0
  fixtures.estimateInputs.length = 0
  const socket = {
    data: { user: { id: 1 } },
    join: () => {},
    to: () => ({ emit: () => {} }),
    emit: () => {},
  } as any
  const nsp = { to: () => ({ emit: () => {} }), emit: () => {}, adapter: { rooms: new Map() } } as any

  await handleEkkoAgentRun(nsp, socket, {
    session_id: 'person-task-ekko-1',
    agent_id: 'ekko-agent',
    input: 'Run checks',
    source: 'builtin_agent',
  }, 'default', new Map(), () => true, false)

  await handleEkkoAgentRun(nsp, socket, {
    session_id: 'single-chat-ekko-1',
    agent_id: 'ekko-agent',
    input: 'Run checks',
    source: 'builtin_agent',
  }, 'default', new Map(), () => true, false)

  expect(fixtures.estimateInputs[0].backgroundDelegationEnabled).toBe(false)
  expect(fixtures.runInputs[0].backgroundDelegationEnabled).toBe(false)
  expect(fixtures.estimateInputs[1].backgroundDelegationEnabled).toBe(true)
  expect(fixtures.runInputs[1].backgroundDelegationEnabled).toBe(true)
})

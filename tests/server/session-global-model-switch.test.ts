import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { setModel, setReasoningEffort } from '../../packages/server/src/modules/studio/controllers/sessions'
import { initAllHermesTables } from '../../packages/server/src/modules/studio/infrastructure/database/schemas'
import { createSession, getSession, updateSession } from '../../packages/server/src/modules/studio/repositories/session-store'
import { setChatRunServer } from '../../packages/server/src/modules/studio/services/chat-run/server-registry'
import { agentSupportsSessionModelSwitching, configurePluginAgents } from '../../packages/server/src/modules/studio/services/agents/registry'
import { validateAgent } from '../../packages/server/src/modules/studio/services/plugins/agent-runtime'
import { configureSessionAgentRuntime } from '../../packages/server/src/modules/studio/public/session-agent-runtime'

const state = vi.hoisted(() => ({ db: null as DatabaseSync | null }))
vi.mock('../../packages/server/src/modules/studio/infrastructure/database/index', () => ({
  getDb: () => state.db, isSqliteAvailable: () => true,
}))
vi.mock('../../packages/server/src/modules/studio/public/users', () => ({
  listUserProfiles: () => [{ profile_name: 'default' }],
}))

const emitSessionSettingsUpdated = vi.fn()
const invalidateCodingAgentSessionRuntime = vi.fn()
const user = { id: 1, role: 'super_admin' }

function baseAgentDef(overrides: Record<string, any> = {}): any {
  return {
    id: 'assistant',
    name: 'Assistant',
    vendor: 'Acme',
    agentApiVersion: 1,
    getStatus: async () => ({ installed: true, version: '1.0.0' }),
    management: {},
    modes: { global: { listModels: async () => ({ status: 'ready', source: 'cli', scope: 'available', models: [] }) } },
    features: { surfaces: ['chat'], streaming: true, resume: true },
    runtime: { createSession: () => ({ run: async () => ({ content: [], finishReason: 'stop' }), checkpoint: async () => ({ schemaVersion: 1, data: null }), dispose() {} }) },
    ...overrides,
  }
}

beforeAll(() => {
  state.db = new DatabaseSync(':memory:')
  initAllHermesTables()
  setChatRunServer({ emitSessionSettingsUpdated })
  configureSessionAgentRuntime({
    deleteHermesSessionForProfile: vi.fn(),
    getHermesCliSession: vi.fn(),
    getHermesModelContextLength: vi.fn(),
    getHermesSessionDetail: vi.fn(),
    getHermesSessionDetailForProfile: vi.fn(),
    getHermesSessionDetailPaginatedForProfile: vi.fn(),
    getExactHermesSessionDetailForProfile: vi.fn(),
    listHermesSessionSummaries: vi.fn(),
    listHermesSessionSummaryGroups: vi.fn(),
    listHermesSessionTitles: vi.fn(async () => ({})),
    notifyHermesSessionModelChanged: vi.fn(),
    stopCodingAgentSessionRun: vi.fn(),
    invalidateCodingAgentSessionRuntime,
    validateCodingAgentModelEffort: vi.fn(async () => {}),
  })
})

beforeEach(() => {
  emitSessionSettingsUpdated.mockClear()
  invalidateCodingAgentSessionRuntime.mockClear()
  configurePluginAgents(() => [
    {
      id: 'plugin:acme/switchable',
      descriptor: () => ({
        id: 'plugin:acme/switchable', name: 'Switchable', vendor: 'Acme', description: '', icon: '',
        origin: 'plugin', pluginId: 'acme', modes: ['global'], permissionModes: ['full_access'],
        modelSwitching: true, surfaces: ['chat'], actions: { settings: false, checkUpdate: false, upgrade: false },
      }),
    } as any,
    {
      id: 'plugin:acme/locked',
      descriptor: () => ({
        id: 'plugin:acme/locked', name: 'Locked', vendor: 'Acme', description: '', icon: '',
        origin: 'plugin', pluginId: 'acme', modes: ['global'], permissionModes: ['full_access'],
        modelSwitching: false, surfaces: ['chat'], actions: { settings: false, checkUpdate: false, upgrade: false },
      }),
    } as any,
  ])
})

afterAll(() => {
  configurePluginAgents(() => [])
  setChatRunServer(null)
  state.db?.close()
})

it('validates optional features.modelSwitching on plugin AgentDefinition', () => {
  expect(() => validateAgent(baseAgentDef())).not.toThrow()
  expect(() => validateAgent(baseAgentDef({ features: { surfaces: ['chat'], streaming: true, resume: true, modelSwitching: false } }))).not.toThrow()
  expect(() => validateAgent(baseAgentDef({ features: { surfaces: ['chat'], streaming: true, resume: true, modelSwitching: 'yes' } }))).toThrow(/modelSwitching/)
  expect(agentSupportsSessionModelSwitching('codex')).toBe(true)
  expect(agentSupportsSessionModelSwitching('plugin:acme/switchable')).toBe(true)
  expect(agentSupportsSessionModelSwitching('plugin:acme/locked')).toBe(false)
})

it('switches global coding agent model and effort while preserving agent_native_session_id', async () => {
  createSession({
    id: 'global-codex',
    source: 'coding_agent',
    agent: 'codex',
    agent_mode: 'global',
    provider: 'global',
    model: 'gpt-5.3-codex',
    reasoning_effort: 'medium',
  })
  updateSession('global-codex', { agent_native_session_id: 'native-thread-1' })

  const ctx = {
    method: 'POST', state: { user }, params: { id: 'global-codex' },
    request: { body: { model: 'gpt-5.4', provider: 'native:codex', reasoningEffort: 'high' } },
    status: 200, body: {},
  }
  await setModel(ctx)
  expect(ctx.status).toBe(200)
  expect(ctx.body).toEqual({ ok: true })
  expect(getSession('global-codex')).toMatchObject({
    model: 'gpt-5.4',
    provider: 'global',
    reasoning_effort: 'high',
    agent_native_session_id: 'native-thread-1',
  })
  expect(emitSessionSettingsUpdated).toHaveBeenLastCalledWith('global-codex', {
    model: 'gpt-5.4',
    provider: 'global',
    api_mode: '',
    reasoning_effort: 'high',
  })

  // Switching back to Agent default (empty string) is allowed in global mode.
  const resetCtx = {
    method: 'POST', state: { user }, params: { id: 'global-codex' },
    request: { body: { model: '', provider: '' } },
    status: 200, body: {},
  }
  await setModel(resetCtx)
  expect(resetCtx.status).toBe(200)
  expect(getSession('global-codex')).toMatchObject({
    model: '',
    reasoning_effort: '',
    agent_native_session_id: 'native-thread-1',
  })
})

it('still clears agent_native_session_id and requires non-empty model in scoped mode', async () => {
  createSession({
    id: 'scoped-codex',
    source: 'coding_agent',
    agent: 'codex',
    agent_mode: 'scoped',
    provider: 'openai',
    model: 'gpt-5.3-codex',
  })
  updateSession('scoped-codex', { agent_native_session_id: 'scoped-native-1' })

  const emptyCtx = {
    method: 'POST', state: { user }, params: { id: 'scoped-codex' },
    request: { body: { model: '', provider: 'openai' } },
    status: 200, body: {},
  }
  await setModel(emptyCtx)
  expect(emptyCtx.status).toBe(400)

  const switchCtx = {
    method: 'POST', state: { user }, params: { id: 'scoped-codex' },
    request: { body: { model: 'gpt-5.4', provider: 'openai' } },
    status: 200, body: {},
  }
  await setModel(switchCtx)
  expect(switchCtx.status).toBe(200)
  expect(getSession('scoped-codex')).toMatchObject({
    model: 'gpt-5.4',
    agent_native_session_id: '',
  })
})

it('enforces plugin modelSwitching=false on both setModel and setReasoningEffort', async () => {
  createSession({
    id: 'global-plugin-locked',
    source: 'coding_agent',
    agent: 'plugin:acme/locked',
    agent_mode: 'global',
    model: 'm1',
  })
  createSession({
    id: 'global-plugin-open',
    source: 'coding_agent',
    agent: 'plugin:acme/switchable',
    agent_mode: 'global',
    model: 'm1',
  })

  const lockedModelCtx = {
    method: 'POST', state: { user }, params: { id: 'global-plugin-locked' },
    request: { body: { model: 'm2', provider: '' } },
    status: 200, body: {},
  }
  await setModel(lockedModelCtx)
  expect(lockedModelCtx.status).toBe(400)
  expect(getSession('global-plugin-locked')?.model).toBe('m1')

  const lockedEffortCtx = {
    method: 'POST', state: { user }, params: { id: 'global-plugin-locked' },
    request: { body: { reasoningEffort: 'high' } },
    status: 200, body: {},
  }
  await setReasoningEffort(lockedEffortCtx)
  expect(lockedEffortCtx.status).toBe(400)

  const openModelCtx = {
    method: 'POST', state: { user }, params: { id: 'global-plugin-open' },
    request: { body: { model: 'm2', provider: '', reasoningEffort: 'high' } },
    status: 200, body: {},
  }
  await setModel(openModelCtx)
  expect(openModelCtx.status).toBe(200)
  expect(getSession('global-plugin-open')).toMatchObject({ model: 'm2', reasoning_effort: 'high' })
})

it('invalidates grok runtime on global model switch', async () => {
  createSession({
    id: 'global-grok',
    source: 'coding_agent',
    agent: 'grok',
    agent_mode: 'global',
    model: 'grok-4.5',
  })
  updateSession('global-grok', { agent_native_session_id: 'grok-sess-1' })

  const ctx = {
    method: 'POST', state: { user }, params: { id: 'global-grok' },
    request: { body: { model: 'grok-4.6', provider: '' } },
    status: 200, body: {},
  }
  await setModel(ctx)
  expect(ctx.status).toBe(200)
  expect(invalidateCodingAgentSessionRuntime).toHaveBeenCalledWith('global-grok')
  expect(getSession('global-grok')?.agent_native_session_id).toBe('grok-sess-1')
})

it('treats legacy provider=global sessions with empty agent_mode as global on setModel', async () => {
  createSession({
    id: 'legacy-global-codex',
    source: 'coding_agent',
    agent: 'codex',
    provider: 'global',
    model: 'gpt-5.3-codex',
  })
  updateSession('legacy-global-codex', { agent_native_session_id: 'legacy-thread-1' })

  const ctx = {
    method: 'POST', state: { user }, params: { id: 'legacy-global-codex' },
    request: { body: { model: 'gpt-5.4', provider: 'global', reasoningEffort: 'high' } },
    status: 200, body: {},
  }
  await setModel(ctx)
  expect(ctx.status).toBe(200)
  expect(getSession('legacy-global-codex')).toMatchObject({
    model: 'gpt-5.4',
    provider: 'global',
    reasoning_effort: 'high',
    agent_native_session_id: 'legacy-thread-1',
  })
})

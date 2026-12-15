import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PersonRuntimePort } from '../../packages/server/src/modules/studio/public/person-runtime'
import type { PersonAgentPreset } from '../../packages/server/src/modules/studio/contracts/person'

let root: string, db: DatabaseSync, runtime: PersonRuntimePort
let conversations: typeof import('../../packages/server/src/modules/studio/services/person/conversations')
let service: typeof import('../../packages/server/src/modules/studio/services/person/service')
let store: typeof import('../../packages/server/src/modules/studio/repositories/person-store')
let chatAgent: typeof import('../../packages/server/src/modules/studio/services/person/chat-agent')
let tasks: typeof import('../../packages/server/src/modules/studio/services/person/tasks')

const preset = (id: string, name: string, description: string): PersonAgentPreset => ({
  id, name, description,
  selection: {
    runtime: 'ekko', mode: 'scoped', profile: 'default', provider: 'fixture', model: 'test-model',
    apiMode: 'chat_completions', reasoningEffort: '',
  },
})

const AGENT_CODE = preset('agent-code', '代码助手', '负责编写和修改代码')
const AGENT_DOCS = preset('agent-docs', '文档助手', '负责整理文档与总结')

beforeEach(async () => {
  vi.resetModules()
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bot-default-agent-')))
  db = new DatabaseSync(join(root, 'state.db'))
  vi.doMock('../../packages/server/src/modules/studio/infrastructure/database/index', () => ({ getDb: () => db, isSqliteAvailable: () => true }))
  vi.doMock('../../packages/server/src/modules/studio/public/config', () => ({ config: { appHome: root }, getWebUiHome: () => root }))
  vi.doMock('../../packages/server/src/modules/studio/public/provider-runtime', () => ({ getModelContextLength: () => 16000 }))
  vi.doMock('../../packages/server/src/modules/studio/public/chat-run', () => ({ getChatRunServer: () => ({ isSessionRunning: () => false, disposeSession: vi.fn(async () => {}), clearSessionHistory: vi.fn() }) }))
  vi.doMock('../../packages/server/src/modules/studio/repositories/users-store', () => ({ findUserById: (id: number) => ({ id, status: 'active', role: 'super_admin', username: `user-${id}` }), listUserProfiles: () => [{ profile_name: 'default' }], userCanAccessProfile: () => true }))
  vi.doMock('../../packages/server/src/modules/studio/public/profile-config', () => ({ listProfileNamesFromDisk: () => ['default'], getActiveProfileName: () => 'default', readConfigYamlForProfile: async () => ({}) }))
  vi.doMock('../../packages/server/src/modules/studio/public/agent-status-registry', () => ({ getAgentAvailabilitySnapshot: () => ({ agents: [{ id: 'ekko-agent', installed: true }, { id: 'codex', installed: true }, { id: 'pi', installed: true }] }) }))
  vi.doMock('../../packages/server/src/modules/studio/public/session-agent-runtime', () => ({ getSessionAvailableModelGroups: async () => [{ provider: 'fixture', models: ['test-model'], api_mode: 'chat_completions' }], validateCodingAgentModelEffort: vi.fn(async () => {}) }))
  vi.doMock('../../packages/server/src/modules/studio/services/usage/usage-recorder', () => ({ recordSessionUsage: vi.fn() }))
  const schema = await import('../../packages/server/src/modules/studio/infrastructure/database/schemas')
  schema.initAllHermesTables()
  const { createPersonDefaultWorkspace } = await import('../../packages/server/src/bootstrap/person-workspace')
  runtime = {
    createDefaultWorkspace: vi.fn(createPersonDefaultWorkspace),
    modelConfig: vi.fn(async () => ({ default: 'test-model', default_provider: 'fixture', groups: [{ provider: 'fixture', models: ['test-model'], api_mode: 'chat_completions' }] })),
    chatAgent: vi.fn((options: any) => ({ options, sessionWorkspaceDirectory: () => options.workspace, requestBoundaryInterrupt: vi.fn(), estimateContext: vi.fn(), run: vi.fn() })),
    model: vi.fn(async () => 'unused'),
    nativeModels: vi.fn(async () => ({ status: 'ready', models: [] })),
    deliver: vi.fn(async () => {}),
    execute: vi.fn(async () => ({ ok: true })),
    answer: vi.fn(async () => true),
    stop: vi.fn(async () => {}),
  }
  const { configurePersonRuntime } = await import('../../packages/server/src/modules/studio/public/person-runtime')
  configurePersonRuntime(runtime)
  conversations = await import('../../packages/server/src/modules/studio/services/person/conversations')
  service = await import('../../packages/server/src/modules/studio/services/person/service')
  store = await import('../../packages/server/src/modules/studio/repositories/person-store')
  chatAgent = await import('../../packages/server/src/modules/studio/services/person/chat-agent')
  tasks = await import('../../packages/server/src/modules/studio/services/person/tasks')
  const before = store.personSettings(1)
  store.savePersonSettings(1, { ...before.settings, agents: [AGENT_CODE, AGENT_DOCS] }, before.revision)
})

afterEach(async () => {
  const { closePersonMemoryStores } = await import('../../packages/server/src/modules/studio/services/person/memory')
  closePersonMemoryStores()
  db.close()
  rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

it('passes the exact global Codex choice for validation and saves it alongside scoped presets', async () => {
  const selection = { runtime: 'codex', mode: 'global' as const, profile: 'default', provider: '', model: 'gpt-6.1-sol', reasoningEffort: 'ultra' }
  const agents = [AGENT_CODE, { ...AGENT_DOCS, selection }]
  vi.mocked(runtime.nativeModels).mockResolvedValue({ status: 'ready', models: [
    { id: selection.model, name: 'GPT-6.1-Sol', reasoningEfforts: ['high', 'ultra'] },
  ] })
  const saved = await service.configurePerson(1, { agents, expected_revision: store.personSettings(1).revision })
  const identity = { userId: 1, profile: 'default' }
  expect(runtime.nativeModels).toHaveBeenCalledWith('codex', identity, { model: selection.model, reasoningEffort: 'ultra' })
  expect(store.personSettings(1).settings.agents).toEqual(agents)
  const invalid = [{ ...AGENT_DOCS, selection: { ...selection, reasoningEffort: 'invented' } }]
  await expect(service.configurePerson(1, { agents: invalid, expected_revision: saved.revision })).rejects.toMatchObject({ status: 400 })
  vi.mocked(runtime.nativeModels).mockResolvedValue({ status: 'timeout', models: [] })
  const { selectPersonExecutionAgent } = await import('../../packages/server/src/modules/studio/services/person/agents')
  await expect(selectPersonExecutionAgent(1, AGENT_DOCS.id)).rejects.toMatchObject({ status: 409 })
  expect(runtime.nativeModels).toHaveBeenLastCalledWith('codex', identity)
  vi.mocked(runtime.nativeModels).mockClear()
  const renamed = [{ ...AGENT_DOCS, name: 'Renamed', selection }, AGENT_CODE, { ...AGENT_CODE, id: 'new' }]
  const updated = await service.configurePerson(1, { agents: renamed, expected_revision: saved.revision })
  expect(runtime.nativeModels).not.toHaveBeenCalled()
  expect(store.personSettings(1).settings.agents).toEqual(renamed)
  await expect(service.configurePerson(1, { agents: renamed, expected_revision: saved.revision })).rejects.toMatchObject({ status: 409 })
  for (const change of [{ id: 'copy', selection }, ...[{ model: 'unknown' }, { runtime: 'pi' }, { reasoningEffort: 'high' }, { provider: 'changed' }]
    .map(patch => ({ selection: { ...selection, ...patch } }))]) {
    const changed = [{ ...renamed[0], ...change }]
    await expect(service.configurePerson(1, { agents: changed, expected_revision: updated.revision })).rejects.toThrow('timeout')
  }
  expect(store.personSettings(1).revision).toBe(updated.revision)
  expect(store.personSettings(1).settings.agents).toEqual(renamed)
})

it('persists default_agent_id per BOT conversation, validates input, and resets when switched back or deleted', async () => {
  const botA = await conversations.createPersonConversation(1, 'Bot A', { default_agent_id: AGENT_CODE.id })
  const botB = await conversations.createPersonConversation(1, 'Bot B')

  expect((await service.personSnapshot(1, botA.id)).settings.defaultAgentId).toBe(AGENT_CODE.id)
  expect((await service.personSnapshot(1, botB.id)).settings.defaultAgentId).toBeNull()

  const rev0 = store.personSettings(1).revision
  await expect(service.configurePerson(1, { default_agent_id: AGENT_DOCS.id, expected_revision: rev0 }))
    .rejects.toMatchObject({ status: 400 })
  await expect(service.configurePerson(1, { session_id: botB.id, default_agent_id: 'missing-agent', expected_revision: rev0 }))
    .rejects.toMatchObject({ status: 404 })

  const boundB = await service.configurePerson(1, { session_id: botB.id, default_agent_id: AGENT_DOCS.id, expected_revision: rev0 })
  expect(boundB.settings.defaultAgentId).toBe(AGENT_DOCS.id)
  expect((await service.personSnapshot(1, botA.id)).settings.defaultAgentId).toBe(AGENT_CODE.id)

  // Switch Bot A back to Smart Match.
  const resetA = await service.configurePerson(1, { session_id: botA.id, default_agent_id: null, expected_revision: boundB.revision })
  expect(resetA.settings.defaultAgentId).toBeNull()
  expect((await service.personSnapshot(1, botB.id)).settings.defaultAgentId).toBe(AGENT_DOCS.id)

  // Deleting AGENT_DOCS from account agents automatically resets Bot B to Smart Match.
  const afterRemove = await service.configurePerson(1, { agents: [AGENT_CODE], expected_revision: resetA.revision })
  expect(afterRemove.settings.agents.map(agent => agent.id)).toEqual([AGENT_CODE.id])
  expect((await service.personSnapshot(1, botB.id)).settings.defaultAgentId).toBeNull()
  expect(store.personSettings(1, botB.id).settings.defaultAgentId).toBeNull()
})

it('hides bot_agents_list and injects bound-agent instructions when bound, and restores smart matching when unbound', async () => {
  const boundBot = await conversations.createPersonConversation(1, 'Bound Bot', { default_agent_id: AGENT_CODE.id })
  const smartBot = await conversations.createPersonConversation(1, 'Smart Bot')

  await chatAgent.createPersonChatAgent(1, boundBot.id)
  const boundCall = vi.mocked(runtime.chatAgent).mock.calls.at(-1)![0]
  const boundToolNames = boundCall.tools.map((tool: any) => tool.name)
  expect(boundToolNames).not.toContain('bot_agents_list')
  expect(boundCall.systemPrompt).toContain('Bound execution Agent for this conversation')
  expect(boundCall.systemPrompt).toContain(AGENT_CODE.id)
  expect(boundCall.systemPrompt).toContain(AGENT_CODE.name)

  await chatAgent.createPersonChatAgent(1, smartBot.id)
  const smartCall = vi.mocked(runtime.chatAgent).mock.calls.at(-1)![0]
  const smartToolNames = smartCall.tools.map((tool: any) => tool.name)
  expect(smartToolNames).toContain('bot_agents_list')
  expect(smartCall.systemPrompt).not.toContain('Bound execution Agent for this conversation')
})

it('routes tasks directly to the bound execution Agent without smart matching and enforces binding during Bot turns', async () => {
  const boundBot = await conversations.createPersonConversation(1, 'Direct Bot', { default_agent_id: AGENT_CODE.id })
  const smartBot = await conversations.createPersonConversation(1, 'Auto Bot')

  // Omitting agent_id on a bound conversation dispatches directly to AGENT_CODE.
  const created = await tasks.applyPersonTask(1, {
    action: 'create', session_id: boundBot.id, title: '写代码', goal: '实现功能', start: false, idempotency_key: 'k-bound-omit',
  })
  expect(JSON.parse(created.task.selection_json)).toMatchObject({ agentId: AGENT_CODE.id, agentName: AGENT_CODE.name })

  // During a Bot turn, host enforces the bound Agent even if another agent_id is supplied.
  const enforced = await tasks.applyPersonTask(1, {
    action: 'create', session_id: boundBot.id, title: '强制绑定', goal: '按关联智能体执行', agent_id: AGENT_DOCS.id,
    start: false, idempotency_key: 'k-bound-enforce',
  }, undefined, { sessionId: boundBot.id, runId: 'run-1', messages: [] })
  expect(JSON.parse(enforced.task.selection_json)).toMatchObject({ agentId: AGENT_CODE.id, agentName: AGENT_CODE.name })

  // Acceptance enabled without explicit verifier_agent_id also falls back to the bound Agent.
  const accepted = await tasks.applyPersonTask(1, {
    action: 'create', session_id: boundBot.id, title: '带验收', goal: '生成页面',
    acceptance: { enabled: true, criteria: ['页面渲染正常'] },
    start: false, idempotency_key: 'k-bound-accept',
  }, undefined, { sessionId: boundBot.id, runId: 'run-2', messages: [] })
  const reqs = JSON.parse(accepted.task.requirements_json)
  expect(reqs.acceptance.verifier_agent_id).toBe(AGENT_CODE.id)

  // Smart Match conversation with multiple agents still requires explicit agent_id.
  await expect(tasks.applyPersonTask(1, {
    action: 'create', session_id: smartBot.id, title: '未指定', goal: '需要智能匹配', start: false, idempotency_key: 'k-smart-omit',
  })).rejects.toMatchObject({ status: 400 })
})

it('retries one transient Pi timeout, checks fixed efforts and keeps mixed saves atomic', async () => {
  const selection = { runtime: 'pi', mode: 'global' as const, profile: 'default', provider: '', model: 'fixture/pi', reasoningEffort: 'high' }
  const native = { ...AGENT_DOCS, selection }
  const models = vi.mocked(runtime.nativeModels).mockResolvedValueOnce({ status: 'timeout', models: [] })
    .mockResolvedValue({ status: 'ready', models: [{ id: selection.model, name: 'Pi', reasoningEffort: 'high' }] })
  const saved = await service.configurePerson(1, { agents: [native], expected_revision: store.personSettings(1).revision })
  expect(models).toHaveBeenCalledTimes(2)
  expect(models).toHaveBeenCalledWith('pi', { userId: 1, profile: 'default' }, { model: 'fixture/pi', reasoningEffort: 'high' })
  const bad = { ...native, id: 'other', selection: { ...selection, reasoningEffort: 'low' } }
  await expect(service.configurePerson(1, { agents: [native, AGENT_CODE, bad], expected_revision: saved.revision })).rejects.toMatchObject({ status: 400 })
  expect(store.personSettings(1).settings.agents).toEqual([native])
  const defaults = { ...bad, selection: { ...selection, model: '', reasoningEffort: '' } }
  models.mockClear()
  await service.configurePerson(1, { agents: [native, defaults], expected_revision: saved.revision })
  expect(models).not.toHaveBeenCalled()
})

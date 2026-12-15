import { beforeEach, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ id: 'plugin:omp/omp', modes: ['global', 'scoped'], surfaces: ['chat'], status: vi.fn(), models: vi.fn() }))
vi.mock('../../packages/server/src/modules/studio/repositories/users-store', () => ({
  findUserById: (id: number) => ({ id, status: 'active', role: 'admin', profiles: ['work', 'other'] }),
  listUserProfiles: () => [{ profile_name: 'work' }, { profile_name: 'other' }], userCanAccessProfile: () => true, getDefaultProfileForUser: () => 'work',
}))
vi.mock('../../packages/server/src/modules/studio/public/profile-config', () => ({ getActiveProfileName: () => 'work', listProfileNamesFromDisk: () => ['work', 'other'] }))
vi.mock('../../packages/server/src/modules/studio/public/agent-status-registry', () => ({ getAgentAvailabilitySnapshot: () => ({ agents: [{ id: 'ekko-agent', installed: true }, { id: 'codex', installed: true }] }) }))
vi.mock('../../packages/server/src/modules/studio/public/session-agent-runtime', () => ({ getSessionAvailableModelGroups: async () => [{ provider: 'custom:fixture', models: ['fixture'], api_mode: 'chat_completions' }] }))
vi.mock('../../packages/server/src/modules/studio/public/person-runtime', () => ({ personRuntime: () => ({
  nativeModels: state.models,
  modelConfig: async () => ({ groups: [{ provider: 'openai-codex', models: ['family/model'], api_mode: 'codex_responses' }] }),
}) }))
vi.mock('../../packages/server/src/modules/studio/repositories/person-store', () => ({ personSettings: () => ({ settings: {} }) }))
vi.mock('../../packages/server/src/modules/studio/services/compression-policy', () => ({ readCompressionPolicy: () => ({}) }))
vi.mock('../../packages/server/src/modules/studio/public/provider-runtime', () => ({ getModelContextLength: () => 64000 }))
vi.mock('../../packages/server/src/modules/studio/services/agents/registry', () => {
  const descriptor = () => ({ id: state.id, name: 'OMP', origin: 'plugin', modes: state.modes, surfaces: state.surfaces })
  return { agentDescriptors: () => [descriptor()], agentDescriptor: (id: string) => id === state.id ? descriptor() : undefined,
    agentStatus: state.status, isPluginAgentId: (id: string) => id.startsWith('plugin:') }
})
import { personCapabilities, personModelCatalog, validatePersonSelection } from '../../packages/server/src/modules/studio/services/person/catalog'
import { validatePersonAgents } from '../../packages/server/src/modules/studio/services/person/agents'
const selection = () => ({ runtime: state.id, mode: 'global' as const, profile: 'work', provider: '', model: 'custom/fixture', reasoningEffort: '' })
beforeEach(() => {
  vi.clearAllMocks(); state.id = 'plugin:omp/omp'; state.modes = ['global', 'scoped']; state.surfaces = ['chat']
  state.status.mockImplementation(async (_id, identity) => ({ installed: identity.profile === 'work' }))
  state.models.mockResolvedValue({ status: 'ready', models: [{ id: 'custom/fixture', name: 'Fixture' }] })
})
it('exposes plugin Bot executors with metadata and installation status in the actual Profile', async () => {
  expect(await personCapabilities(2)).toContainEqual(expect.objectContaining({ runtime: state.id, installed: true, descriptor: expect.objectContaining({ id: state.id }) }))
  expect(await personCapabilities(2, 'other')).toContainEqual(expect.objectContaining({ runtime: state.id, installed: false }))
  expect(state.status).toHaveBeenCalledWith(state.id, { userId: 2, profile: 'other', surface: 'ui' })
})
it('validates native plugin models using the selected user and Profile without granting native CLI credentials', async () => {
  await validatePersonSelection(2, selection())
  expect(state.models).toHaveBeenCalledWith(state.id, { userId: 2, profile: 'work' })
  await expect(validatePersonSelection(2, { ...selection(), runtime: 'codex' })).rejects.toThrow('Native machine credentials')
})
it('rejects unsupported modes, surfaces, unavailable installations and changed models', async () => {
  state.modes = ['scoped']
  await expect(validatePersonSelection(2, selection())).rejects.toThrow('does not support this mode')
  state.modes = ['global']; state.surfaces = ['workflow']
  await expect(validatePersonSelection(2, selection())).rejects.toThrow('not installed')
  state.surfaces = ['chat']
  await expect(validatePersonSelection(2, { ...selection(), profile: 'other' })).rejects.toThrow('not installed')
  await expect(validatePersonSelection(2, { ...selection(), model: 'missing' })).rejects.toThrow('Native model unavailable')
})
it('accepts full plugin IDs when saving a Bot execution preset', async () => {
  state.id = `plugin:${'p'.repeat(40)}/assistant`
  expect(await validatePersonAgents(2, [{ id: 'developer', name: '开发者', description: '开发任务', selection: selection() }])).toMatchObject([{ selection: { runtime: state.id } }])
})
it('advertises gateway auth for Bot model choices without changing logical identities', async () => {
  const result = await personModelCatalog(2)
  expect(result.groups).toHaveLength(2)
  for (const group of result.groups) {
    expect(group).toMatchObject({ provider: 'openai-codex', models: ['family/model'], supports_gateway_auth: true })
    expect(group).not.toHaveProperty('api_key')
  }
})

it('checks current permissions, chat installation and mode even for an unchanged stored choice', async () => {
  const agents = [{ id: 'saved', name: 'Saved', description: 'Existing', selection: selection() }]
  const saved = { ...agents[0], name: 'Renamed' }
  await validatePersonAgents(2, [saved], agents)
  expect(state.models).not.toHaveBeenCalled()
  state.modes = ['scoped']
  await expect(validatePersonAgents(2, [saved], agents)).rejects.toThrow('does not support')
  state.modes = ['global']
  state.status.mockResolvedValue({ installed: false })
  await expect(validatePersonAgents(2, [saved], agents)).rejects.toThrow('not installed')
  const codex = [{ ...saved, selection: { ...selection(), runtime: 'codex' } }]
  state.status.mockClear()
  await expect(validatePersonAgents(2, codex, codex)).rejects.toMatchObject({ status: 403 })
  expect(state.status).not.toHaveBeenCalled()
  expect(state.models).not.toHaveBeenCalled()
})

it('checks a changed Profile, hidden models and the effort on an implicit native default', async () => {
  const agents = [{ id: 'saved', name: 'Saved', description: 'Existing', selection: selection() }]
  state.status.mockResolvedValue({ installed: true })
  state.models.mockResolvedValue({ status: 'ready', models: [{ id: 'custom/fixture', name: 'Secret', hidden: true }] })
  const changed = [{ ...agents[0], selection: { ...selection(), profile: 'other' } }]
  await expect(validatePersonAgents(2, changed, agents)).rejects.toMatchObject({ status: 409 })
  expect(state.models).toHaveBeenCalledWith(state.id, { userId: 2, profile: 'other' }, { model: 'custom/fixture', reasoningEffort: '' })
  const implicit = [{ ...agents[0], selection: { ...selection(), model: '', reasoningEffort: 'high' } }]
  state.models.mockResolvedValue({ status: 'ready', models: [{ id: 'a', name: 'A', isDefault: true, reasoningEfforts: ['low'] }] })
  await expect(validatePersonAgents(2, implicit, agents)).rejects.toMatchObject({ status: 400 })
})

it('bounds a cold hung probe, with no retry storm or acceptance of an unconfirmed choice', async () => {
  vi.useFakeTimers()
  try {
    const probe = Promise.withResolvers<unknown>()
    state.models.mockReturnValue(probe.promise)
    const agents = [{ id: 'new', name: 'New', description: 'New', selection: selection() }]
    const checked = expect(validatePersonAgents(2, agents)).rejects.toThrow('timeout (plugin:omp/omp)')
    await vi.advanceTimersByTimeAsync(5000)
    await checked
    expect(state.models).toHaveBeenCalledTimes(1)
    probe.reject(new Error('late failure'))
  } finally { vi.useRealTimers() }
})

import { afterEach, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
const mocks = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock('../../packages/client/src/api/coding-agents', () => ({ fetchCodingAgentModels: mocks.fetch }))
vi.mock('../../packages/client/src/api/client', () => ({ getBaseUrl: () => 'fixture', getStoredUserId: () => 1, getActiveProfileName: () => 'default' }))
vi.mock('../../packages/client/src/api/auth-invalidation', () => ({ onAuthInvalidated() {} }))
import { useCodingAgentModels } from '../../packages/client/src/composables/useCodingAgentModels'

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })
it('keeps plugin model catalogs separated by Profile even when the earlier request finishes last', async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {} })
  let finishFirst!: () => void
  const first = new Promise<void>(resolve => { finishFirst = resolve })
  mocks.fetch.mockImplementation(async ({ agent, profile }) => {
    if (profile === 'first') await first
    return { agents: [{ agentId: agent, status: 'ready', models: [{ id: profile, name: profile }] }] }
  })
  const profile = ref('first'), scope = effectScope()
  try {
    const models = scope.run(() => useCodingAgentModels(() => 'plugin:omp/omp', () => true, () => profile.value))!
    profile.value = 'second'; await nextTick()
    await vi.waitFor(() => expect(models.catalog.value?.models[0].id).toBe('second'))
    finishFirst()
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith({ agent: 'plugin:omp/omp', refresh: false, profile: 'first' }))
    await nextTick()
    expect(models.catalog.value?.models[0].id).toBe('second')
    expect(mocks.fetch).toHaveBeenCalledWith({ agent: 'plugin:omp/omp', refresh: false, profile: 'second' })
  } finally { finishFirst(); scope.stop() }
})

it('shares active native controls, reads Studio on reopen and shows server fallback without browser storage', async () => {
  const storage = { getItem: vi.fn(), setItem: vi.fn() }
  vi.stubGlobal('localStorage', storage)
  const directory = (id: string, refreshStatus?: string) => ({ agents: [
    { agentId: 'codex', status: 'ready', models: [{ id, name: id }], refreshStatus },
  ] })
  mocks.fetch.mockResolvedValueOnce(directory('first'))
    .mockResolvedValueOnce(directory('second', 'empty'))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(directory('another-client'))
  const enabled = ref(true), scope = effectScope()
  try {
    const [model, effort] = scope.run(() => ['one', 'two'].map(profile =>
      useCodingAgentModels(() => 'codex', () => enabled.value, () => profile)))!
    await nextTick()
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(model.catalog.value?.models[0].id).toBe('first')
    await model.reload(true)
    expect(mocks.fetch).toHaveBeenLastCalledWith({ agent: 'codex', refresh: true, profile: undefined })
    expect(effort.catalog.value?.models[0].id).toBe('second')
    expect(model.refreshFailed.value).toBe(true)
    await model.reload(true)
    expect(model.catalog.value?.models[0].id).toBe('second')
    enabled.value = false
    await nextTick()
    enabled.value = true
    await nextTick()
    await nextTick()
    expect(mocks.fetch).toHaveBeenLastCalledWith({ agent: 'codex', refresh: false, profile: undefined })
    expect(model.catalog.value?.models[0].id).toBe('another-client')
    expect(storage.getItem).not.toHaveBeenCalled()
    expect(storage.setItem).not.toHaveBeenCalled()
  } finally { scope.stop() }
})

it('does not lose a manual refresh while an ordinary server read is pending', async () => {
  const scope = effectScope()
  const first = Promise.withResolvers<{ agents: unknown[] }>()
  mocks.fetch.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ agents: [
    { agentId: 'pi', status: 'ready', models: [{ id: 'updated', name: 'Updated' }] },
  ] })
  try {
    const models = scope.run(() => useCodingAgentModels(() => 'pi', () => true))!
    const refresh = models.reload(true)
    first.resolve({ agents: [] })
    await refresh
    expect(mocks.fetch).toHaveBeenLastCalledWith({ agent: 'pi', refresh: true, profile: undefined })
    expect(models.catalog.value?.models[0].id).toBe('updated')
  } finally { scope.stop() }
})

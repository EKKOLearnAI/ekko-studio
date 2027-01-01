// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const api = vi.hoisted(() => {
  Object.assign(globalThis, { __APP_VERSION__: 'test' })
  return {
    fetchProfiles: vi.fn(),
    fetchAvailableModelsForProfile: vi.fn(),
    fetchProviderModelCatalog: vi.fn(),
    modelsPageProfile: null as string | null,
  }
})

vi.mock('@/api/client', async importOriginal => ({
  ...await importOriginal<typeof import('@/api/client')>(),
  hasApiKey: () => true,
  getModelsPageProfile: () => api.modelsPageProfile,
}))
vi.mock('@/api/hermes/profiles', async importOriginal => ({
  ...await importOriginal<typeof import('@/api/hermes/profiles')>(),
  fetchProfiles: api.fetchProfiles,
}))
vi.mock('@/api/hermes/system', async importOriginal => ({
  ...await importOriginal<typeof import('@/api/hermes/system')>(),
  fetchAvailableModelsForProfile: api.fetchAvailableModelsForProfile,
  fetchProviderModelCatalog: api.fetchProviderModelCatalog,
}))

import { useModelsStore } from '@/stores/hermes/models'

describe('models store profile', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
    api.modelsPageProfile = null
    // The server lists only the profiles this user may open.
    api.fetchProfiles.mockResolvedValue([{ name: 'research', active: false }])
    api.fetchAvailableModelsForProfile.mockResolvedValue({
      default: 'model-a',
      default_provider: 'deepseek',
      groups: [{ provider: 'deepseek', label: 'DeepSeek', base_url: '', models: ['model-a'] }],
      allProviders: [],
    })
    api.fetchProviderModelCatalog.mockResolvedValue({ provider: 'deepseek', models: [], visible_models: [], model_aliases: {} })
    setActivePinia(createPinia())
  })

  it('loads providers for an allowed profile in a new browser', async () => {
    const store = useModelsStore()
    await store.fetchProviders()

    expect(api.fetchAvailableModelsForProfile.mock.calls.map(call => call[0])).toEqual(['research'])
    expect(store.providers.map(group => group.provider)).toEqual(['deepseek'])
  })

  it('replaces a stored profile that this user may not open', async () => {
    localStorage.setItem('hermes_active_profile_name', 'default')
    setActivePinia(createPinia())
    await useModelsStore().fetchProviders()

    expect(api.fetchAvailableModelsForProfile.mock.calls.map(call => call[0])).toEqual(['research'])
  })

  it('loads the provider catalog for an allowed profile in a new browser', async () => {
    await useModelsStore().fetchProviderCatalog('deepseek')

    expect(api.fetchProviderModelCatalog).toHaveBeenCalledWith('deepseek', 'research')
  })

  it('uses the profile picked on the models page without loading the list', async () => {
    api.modelsPageProfile = 'picked'
    await useModelsStore().fetchProviders()

    expect(api.fetchAvailableModelsForProfile).toHaveBeenCalledWith('picked')
    expect(api.fetchProfiles).not.toHaveBeenCalled()
  })

  it('still asks for default when the profile list cannot be loaded', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    api.fetchProfiles.mockRejectedValue(new Error('offline'))
    await useModelsStore().fetchProviders()

    expect(api.fetchAvailableModelsForProfile).toHaveBeenCalledWith('default')
  })
})

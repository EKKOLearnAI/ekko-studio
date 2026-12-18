// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'
import ProfileCard from '../../packages/client/src/components/hermes/profiles/ProfileCard.vue'
import { useProfilesStore } from '../../packages/client/src/stores/hermes/profiles'

const setSessionProfileFilter = vi.fn()
const switchHermesProfileApi = vi.fn<(name: string) => Promise<boolean>>()
const switchProfileApi = vi.fn<(name: string) => Promise<boolean>>()
const fetchProfilesApi = vi.fn<() => Promise<unknown>>()
let hermesActive = 'default'
let positiveClick: (() => Promise<void>) | undefined

vi.mock('@/api/hermes/profiles', () => ({
  fetchProfiles: () => fetchProfilesApi(),
  fetchProfileDetail: vi.fn().mockResolvedValue(null),
  switchHermesProfile: (name: string) => switchHermesProfileApi(name),
  switchProfile: (name: string) => switchProfileApi(name),
  updateProfileAvatar: vi.fn(),
  deleteProfileAvatar: vi.fn(),
}))
vi.mock('@/api/agent-status', () => ({ fetchAgentStatusSnapshot: vi.fn().mockResolvedValue({ agents: [] }) }))
vi.mock('@/stores/hermes/chat', () => ({ useChatStore: () => ({ setSessionProfileFilter }) }))
vi.mock('@/stores/hermes/app', () => ({ useAppStore: () => ({ reloadModels: vi.fn().mockResolvedValue(undefined) }) }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('naive-ui', () => ({
  NSpin: defineComponent({ setup: (_, { slots }) => () => h('div', slots.default?.()) }),
  NTag: defineComponent({ setup: (_, { slots }) => () => h('span', slots.default?.()) }),
  NButton: defineComponent({ setup: (_, { slots }) => () => h('button', slots.default?.()) }),
  useMessage: () => ({ success: vi.fn(), error: vi.fn() }),
  useDialog: () => ({ warning: (options: { onPositiveClick: () => Promise<void> }) => { positiveClick = options.onPositiveClick } }),
}))

const slotComponent = defineComponent({ setup: (_, { slots }) => () => h('div', slots.default?.()) })

function memoryStorage() {
  const items = new Map<string, string>()
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value) },
    removeItem: (key: string) => { items.delete(key) },
  }
}

async function switchFromConfigPage() {
  const pinia = createPinia()
  setActivePinia(pinia)
  localStorage.setItem('hermes_active_profile_name', 'default')
  hermesActive = 'default'
  const store = useProfilesStore(pinia)
  store.hermesAvailable = true
  const wrapper = mount(ProfileCard, {
    props: { profile: { name: 'security-auditor', alias: 'security-auditor', model: '', active: false } },
    global: { plugins: [pinia], stubs: { ProfileAvatar: slotComponent } },
  })
  await wrapper.get('[data-testid="switch-hermes-profile"]').trigger('click')
  expect(positiveClick).toBeTypeOf('function')
  await positiveClick!()
  await flushPromises()
  return store
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage())
  setSessionProfileFilter.mockClear()
  positiveClick = undefined
  hermesActive = 'default'
  switchHermesProfileApi.mockReset().mockImplementation(async name => { hermesActive = name; return true })
  switchProfileApi.mockReset().mockResolvedValue(true)
  fetchProfilesApi.mockReset().mockImplementation(async () => [
    { name: 'default', alias: 'default', model: '', active: hermesActive === 'default' },
    { name: 'security-auditor', alias: 'security-auditor', model: '', active: hermesActive === 'security-auditor' },
  ])
})

describe('config page Hermes profile switch', () => {
  it('keeps the sidebar filter when the frontend switch fails', async () => {
    switchProfileApi.mockResolvedValueOnce(false)
    await switchFromConfigPage()
    expect(setSessionProfileFilter).not.toHaveBeenCalled()
  })

  it('updates the frontend profile context together with the backend switch', async () => {
    const store = await switchFromConfigPage()

    expect(switchHermesProfileApi).toHaveBeenCalledWith('security-auditor')
    expect(setSessionProfileFilter).toHaveBeenCalledWith('security-auditor')
    expect(store.activeProfileName).toBe('security-auditor')
    expect(localStorage.getItem('hermes_active_profile_name')).toBe('security-auditor')
    expect(store.profiles.find(profile => profile.name === 'security-auditor')?.active).toBe(true)
  })
})

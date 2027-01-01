// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'

const state = vi.hoisted(() => ({ superAdmin: false }))
vi.mock('@/api/client', () => ({ getStoredUserId: () => 1, isStoredSuperAdmin: () => state.superAdmin }))
vi.mock('@/stores/hermes/app', () => ({ useAppStore: () => ({
  isDocker: false, connected: true, clientOutdated: false, updateAvailable: true, updating: false,
  serverVersion: '1.0.0', latestVersion: '1.0.1',
}) }))
vi.mock('@/stores/remote-control', () => ({ useRemoteControlStore: () => ({ reset: vi.fn() }) }))
vi.mock('@/api/studio/website-account', () => ({ cloudViewerPrefix: 'viewer:', viewerStorageKey: 'viewer' }))
vi.mock('@/api/studio/theme', () => ({ clearThemeBackgroundCache: vi.fn() }))
vi.mock('@/components/layout/ModelSelector.vue', () => ({ default: { render: () => null } }))
vi.mock('@/components/layout/ProfileSelector.vue', () => ({ default: { render: () => null } }))
vi.mock('@/components/layout/LanguageSwitch.vue', () => ({ default: { render: () => null } }))
vi.mock('@/components/layout/ThemeSwitch.vue', () => ({ default: { render: () => null } }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('naive-ui', () => ({
  NButton: defineComponent({ setup: (_, { slots }) => () => h('button', slots.default?.()) }),
  NModal: defineComponent({ setup: () => () => null }),
  NTag: defineComponent({ setup: () => () => null }),
  useMessage: () => ({ success: vi.fn(), error: vi.fn() }),
}))
import SidebarAccountControls from '../../packages/client/src/components/layout/SidebarAccountControls.vue'

const updateButton = () => mount(SidebarAccountControls).find('.update-btn')
beforeEach(() => { state.superAdmin = false })

it('offers the Studio update to super admins only', () => {
  expect(updateButton().exists()).toBe(false)
  state.superAdmin = true
  expect(updateButton().text()).toBe('sidebar.updateVersion')
})

// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

const mocks = vi.hoisted(() => ({
  route: { name: 'hermes.chat' as string, meta: {} as Record<string, unknown>, params: {} as Record<string, string> },
  items: ['chat'] as string[],
  load: vi.fn(),
}))

vi.mock('vue-router', async importOriginal => ({ ...(await importOriginal<typeof import('vue-router')>()), useRoute: () => mocks.route }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('naive-ui', async () => {
  const { h: createElement } = await import('vue')
  return {
    NTooltip: {
      setup: (_props: unknown, { slots }: any) => () => createElement('div', [slots.trigger?.(), slots.default?.()]),
    },
  }
})
vi.mock('../../packages/client/src/composables/usePageSidebar', () => ({ useMobileNavigation: () => null }))
vi.mock('../../packages/client/src/composables/usePluginCatalog', async () => {
  const { ref } = await import('vue')
  return {
    usePluginCatalog: () => ({ snapshot: ref({ plugins: [] }) }),
    pluginPages: () => [],
    pluginNavigation: () => [],
  }
})
vi.mock('../../packages/client/src/stores/navigation', () => ({
  useNavigationStore: () => ({ items: mocks.items, load: mocks.load }),
}))
vi.mock('../../packages/client/src/components/layout/PageSidebarFooter.vue', () => ({ default: { render: () => null } }))
vi.mock('../../packages/client/src/components/layout/NavigationEntryIcon.vue', () => ({ default: { render: () => null } }))
vi.mock('../../packages/client/src/components/common/RouteLinkItem.vue', async () => {
  const { defineComponent: component, h: createElement } = await import('vue')
  return {
    default: component({
      props: { to: { type: [Object, String], required: true }, active: Boolean },
      setup(props: any, { slots, attrs }: any) {
        return () => createElement('a', {
          href: typeof props.to === 'string' ? props.to : `#${props.to.name}`,
          'aria-label': attrs['aria-label'],
          'data-navigation-id': attrs['data-navigation-id'],
          'data-active': props.active ? 'true' : 'false',
        }, slots.default?.())
      },
    }),
  }
})

import StudioNavigationRail from '../../packages/client/src/components/layout/StudioNavigationRail.vue'

function mountRail() {
  return mount(StudioNavigationRail)
}

beforeEach(() => {
  mocks.route.name = 'hermes.chat'
  mocks.route.meta = {}
  mocks.route.params = {}
  mocks.items = ['chat']
  mocks.load.mockClear()
})

it('exposes a desktop-width rail entry to the hermesConfig pages without admin gating', async () => {
  const wrapper = mountRail()
  await flushPromises()
  const entry = wrapper.find('a[data-navigation-id="hermesConfig"]')
  expect(entry.exists()).toBe(true)
  expect(entry.attributes('href')).toBe('#hermes.jobs')
  expect(entry.attributes('aria-label')).toBe('sidebar.jobs')
  expect(wrapper.find('a[aria-label="sidebar.settings"]').exists()).toBe(true)
  wrapper.unmount()
})

it('marks the entry active on a hermesConfig route and keeps other rail entries selectable', async () => {
  mocks.route.name = 'hermes.configSettings'
  mocks.route.meta = { hermesConfig: true }
  mocks.items = ['agents', 'chat']
  const wrapper = mountRail()
  await flushPromises()
  expect(wrapper.find('a[data-navigation-id="hermesConfig"]').attributes('data-active')).toBe('true')
  expect(wrapper.find('a[data-navigation-id="agents"]').attributes('data-active')).toBe('false')
  expect(wrapper.find('a[data-navigation-id="chat"]').exists()).toBe(true)
  wrapper.unmount()
})

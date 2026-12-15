import { createApp, defineComponent, h } from 'vue'
import { createPinia } from 'pinia'
import { RouterView, useRoute } from 'vue-router'
import { NConfigProvider, NDialogProvider, NMessageProvider } from 'naive-ui'
import router from '../../../packages/client/src/router'
import SessionSearchModal from '../../../packages/client/src/components/hermes/chat/SessionSearchModal.vue'
import { useKeyboard } from '../../../packages/client/src/composables/useKeyboard'
import { useSessionSearch } from '../../../packages/client/src/composables/useSessionSearch'
import { i18nReady } from '../../../packages/client/src/i18n'
import '../../../packages/client/src/styles/global.scss'

const SearchPage = defineComponent({
  setup() {
    useKeyboard()
    const route = useRoute()
    const { sessionSearchOpen } = useSessionSearch()
    return () => [
      route.name === 'hermes.history' || route.name === 'hermes.historySession' ? h(RouterView) : null,
      sessionSearchOpen.value ? h(SessionSearchModal) : null,
    ]
  },
})
const app = createApp({ render: () => h(NConfigProvider, {}, { default: () =>
  h(NMessageProvider, {}, { default: () => h(NDialogProvider, {}, { default: () => h(SearchPage) }) }),
}) })
app.use(createPinia())
app.use(await i18nReady)
app.use(router)
await router.isReady()
app.mount('#app')

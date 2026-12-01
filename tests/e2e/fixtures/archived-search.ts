import { createApp, h } from 'vue'
import { createPinia } from 'pinia'
import { NConfigProvider, NMessageProvider } from 'naive-ui'
import router from '../../../packages/client/src/router'
import SessionSearchModal from '../../../packages/client/src/components/hermes/chat/SessionSearchModal.vue'
import { useSessionSearch } from '../../../packages/client/src/composables/useSessionSearch'
import { i18nReady } from '../../../packages/client/src/i18n'
import '../../../packages/client/src/styles/global.scss'

const app = createApp({ render: () => h(NConfigProvider, {}, { default: () => h(NMessageProvider, {}, { default: () => h(SessionSearchModal) }) }) })
app.use(createPinia())
app.use(await i18nReady)
app.use(router)
await router.isReady()
app.mount('#app')
useSessionSearch().sessionSearchOpen.value = true

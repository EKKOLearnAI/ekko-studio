import { createApp, h } from 'vue'
import { createPinia } from 'pinia'
import { RouterView } from 'vue-router'
import { NConfigProvider, NDialogProvider, NMessageProvider, NNotificationProvider } from 'naive-ui'
import router from '../../../packages/client/src/router'
import { i18nReady } from '../../../packages/client/src/i18n'
import '../../../packages/client/src/styles/global.scss'

const pinia = createPinia()
const app = createApp({ render: () => h(NConfigProvider, {}, { default: () => h(NMessageProvider, {}, {
  default: () => h(NDialogProvider, {}, { default: () => h(NNotificationProvider, {}, { default: () => h('main', { style: 'height:100dvh; min-height:0; display:flex; flex-direction:column' }, [h(RouterView)]) }) }),
}) }) })
async function mount() {
  app.use(pinia).use(await i18nReady).use(router)
  await router.isReady()
  app.mount('#app')
}
void mount()

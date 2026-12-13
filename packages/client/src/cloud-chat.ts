import { createApp } from 'vue'
import { i18nReady } from './i18n'
import CloudChat from './components/hermes/connections/CloudChat.vue'
import type { CloudChatView } from './api/studio/cloud-chat'
import { bindServices } from './api/studio/cloud-service-client'
import './styles/global.scss'

// Separate entry: no local app bootstrap, router, login, plugins or chat stores.
const bridge = (window as Window & { cloudChat?: CloudChatView }).cloudChat
if (bridge) {
  bindServices()
  void i18nReady.then(i18n => createApp(CloudChat, { bridge }).use(i18n).mount('#app'))
}

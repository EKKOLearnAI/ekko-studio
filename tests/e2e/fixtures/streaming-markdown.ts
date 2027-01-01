import { createApp, h, reactive } from 'vue'
import { createPinia } from 'pinia'
import { NMessageProvider } from 'naive-ui'
import { i18nReady } from '../../../packages/client/src/i18n'
import MessageItem from '../../../packages/client/src/components/hermes/chat/MessageItem.vue'
import type { Message } from '../../../packages/client/src/stores/hermes/chat'

const message = reactive<Message>({
  id: 'stream', role: 'assistant', content: '', timestamp: Date.now(), isStreaming: true,
})
createApp({
  render: () => h(NMessageProvider, null, () => h(MessageItem, { message })),
}).use(createPinia()).use(await i18nReady).mount('#app')

window.addEventListener('answer', event => Object.assign(message, (event as CustomEvent).detail))

import { createApp, h } from 'vue'
import { createPinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import { NConfigProvider, NMessageProvider } from 'naive-ui'
import MessageList from '@/components/hermes/chat/MessageList.vue'
import { useChatStore } from '@/stores/hermes/chat'
import { connectChatRun } from '@/api/studio/chat'
import en from '@/i18n/locales/en'
import '@/styles/global.scss'

const pinia = createPinia()
const store = useChatStore(pinia)
connectChatRun('default')
Object.assign(window, {
  transcript: () => store.activeSession?.messages.map(message => [message.role, message.content, !!message.isStreaming]),
  showQueue(agent: string, source: string, safeInsertRunId?: string) {
    const id = 'session-' + agent
    store.sessions = [{ id, title: agent, profile: 'default', agent, source, messages: [], createdAt: 1, updatedAt: 1 }]
    store.activeSession = store.sessions[0]!
    store.activeSessionId = id
    store.queuedUserMessages.set(id, ['first', 'selected'].map(key => ({
      id: key, role: 'user', content: agent + ' ' + key, queued: true, safeInsertRunId, timestamp: Date.now(),
    })))
  },
})
createApp({ render: () => h(NConfigProvider, null, () => h(NMessageProvider, null, () => h(MessageList))) })
  .use(pinia).use(createI18n({ legacy: false, locale: 'en', messages: { en } })).mount('#app')

import { createApp, h } from 'vue'
import { createPinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import { NMessageProvider } from 'naive-ui'
import GroupMessageItem from '../../../packages/client/src/components/hermes/group-chat/GroupMessageItem.vue'
import zh from '../../../packages/client/src/i18n/locales/zh'

const messages = [
  'Error: [PROFILE_FORBIDDEN] fallback',
  'Error: [PROFILE_NOT_FOUND] fallback',
  'Error: [PROFILE_DIRECTORY_UNREADABLE] fallback',
  'Error: unrelated',
  'Error: [PROFILE_NOT_FOUND] ordinary reply',
]
createApp({
  render: () => h(NMessageProvider, {}, () => messages.map((content, i) =>
    h(GroupMessageItem, {
      agents: [], allowSpeech: false,
      message: {
        id: String(i), roomId: 'room', senderId: 'pm', senderName: 'PM', senderType: 'agent',
        role: 'assistant', finish_reason: i === 4 ? 'stop' : 'error', timestamp: 1, content,
      },
    }),
  )),
}).use(createPinia()).use(createI18n({ legacy: false, locale: 'zh', messages: { zh } })).mount('#app')

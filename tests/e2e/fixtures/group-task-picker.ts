import { createApp, h } from 'vue'
import { createPinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import GroupTaskPicker from '../../../packages/client/src/components/hermes/group-chat/GroupTaskPicker.vue'
import { useGroupChatStore } from '../../../packages/client/src/stores/hermes/group-chat'
import zh from '../../../packages/client/src/i18n/locales/zh'

createApp({
  setup() {
    const store = useGroupChatStore()
    store.currentRoomId = 'room'
    store.refreshRoomTasks = () => {
      store.roomTasks = [{ id: 'task1', title: '修复验证码', lastAgent: 'QA' }]
    }
    return () => [
      h(GroupTaskPicker),
      h('output', { 'data-testid': 'selected' }, store.taskFocus),
      h('button', { onClick: () => { store.currentRoomId = 'other' } }, '切换群聊'),
    ]
  },
}).use(createPinia()).use(createI18n({ legacy: false, locale: 'zh', messages: { zh } })).mount('#app')

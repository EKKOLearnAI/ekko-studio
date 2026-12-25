import { createApp, h } from 'vue'
import { createPinia } from 'pinia'
import { createRouter, createMemoryHistory } from 'vue-router'
import { NConfigProvider, NMessageProvider, NDialogProvider } from 'naive-ui'
import ChatPanel from '../../../packages/client/src/components/hermes/chat/ChatPanel.vue'
import GroupChatPanel from '../../../packages/client/src/components/hermes/group-chat/GroupChatPanel.vue'
import { useChatStore, type Session } from '../../../packages/client/src/stores/hermes/chat'
import { useGroupChatStore } from '../../../packages/client/src/stores/hermes/group-chat'
import { useProfilesStore } from '../../../packages/client/src/stores/hermes/profiles'
import { i18nReady } from '../../../packages/client/src/i18n'
import '../../../packages/client/src/styles/global.scss'

localStorage.setItem('hermes_api_key', `test.${btoa(JSON.stringify({ sub: '1', role: 'super_admin' }))}.fixture`)
localStorage.setItem('hermes_locale', 'en')
const group = new URLSearchParams(location.search).has('group')
const pinia = createPinia()
const profiles = useProfilesStore(pinia)
profiles.activeProfileName = 'default'
profiles.profiles = [{ name: 'default', active: true }] as any
if (group) {
  const store = useGroupChatStore(pinia)
  store.rooms = [{ id: 'room-a', name: 'Fixture' }] as any
  store.currentRoomId = 'room-a'
} else {
  const chat = useChatStore(pinia)
  chat.sessions.push({ id: 'session-a', title: 'Fixture', source: 'cli', agent: 'hermes', profile: 'default',
    model: 'model-a', provider: 'fixture', messages: [], isLocalOnly: true, createdAt: Date.now(), updatedAt: Date.now(),
  } as Session)
  chat.activeSessionId = 'session-a'; chat.activeSession = chat.sessions[0]!
}
const empty = { render: () => null }
const router = createRouter({ history: createMemoryHistory(), routes: [
  { name: 'hermes.session', path: '/session/:sessionId', component: empty },
  { name: 'hermes.groupChat', path: '/group-chat', component: empty },
] })
await router.push(group ? '/group-chat' : '/session/session-a')
createApp({ render: () => h(NConfigProvider, {}, { default: () => h(NMessageProvider, {}, { default: () => h(NDialogProvider, {}, { default: () => h('main', { style: 'display:flex;height:100vh' }, [h(group ? GroupChatPanel : ChatPanel)]) }) }) }) })
  .use(pinia).use(await i18nReady).use(router).mount('#app')

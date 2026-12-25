import { createApp, h } from 'vue'
import { createPinia } from 'pinia'
import { createRouter, createMemoryHistory, RouterView } from 'vue-router'
import { NConfigProvider, NMessageProvider, NDialogProvider } from 'naive-ui'
import ChatPanel from '../../../packages/client/src/components/hermes/chat/ChatPanel.vue'
import { useKeyboard } from '../../../packages/client/src/composables/useKeyboard'
import { useChatStore } from '../../../packages/client/src/stores/hermes/chat'
import { useAppStore } from '../../../packages/client/src/stores/hermes/app'
import { useProfilesStore } from '../../../packages/client/src/stores/hermes/profiles'
import { i18nReady } from '../../../packages/client/src/i18n'
import '../../../packages/client/src/styles/global.scss'

localStorage.setItem('hermes_api_key', `test.${btoa(JSON.stringify({ sub: '1', role: 'super_admin' }))}.fixture`)
localStorage.setItem('hermes_locale', 'en')
const pinia = createPinia()
const profiles = useProfilesStore(pinia)
profiles.activeProfileName = 'default'
profiles.profiles = [{ name: 'default', active: true }] as any
const group = { provider: 'custom:fixture', label: 'Fixture', models: ['model-a'], base_url: 'https://fixture.invalid/v1', api_key: '', api_mode: 'chat_completions' as const, credential_configured: true }
const app = useAppStore(pinia)
app.modelGroups = [group]
app.profileModelGroups = [{ profile: 'default', groups: [group], default: 'model-a', default_provider: group.provider }]
app.selectedProvider = group.provider; app.selectedModel = 'model-a'
const chat = useChatStore(pinia)
await chat.refreshSessionListOnly()
chat.activeSessionId = 'existing'
chat.activeSession = chat.sessions.find(session => session.id === 'existing') || null
chat.loadSessions = async () => {}
const created: unknown[] = []
chat.newChat = ((options: any) => { created.push(options ?? null); return { id: 'created' } }) as any
chat.sendMessage = async () => {}
;(window as any).shortcutFixture = { created }

const router = createRouter({ history: createMemoryHistory(), routes: [
  { name: 'hermes.chat', path: '/', component: ChatPanel },
  { name: 'hermes.session', path: '/session/:sessionId', component: ChatPanel },
  { name: 'hermes.jobs', path: '/jobs', component: { render: () => h('h1', 'Jobs') } },
] })
await router.push(new URLSearchParams(location.search).get('at') || '/session/existing')
const Shell = { setup() { useKeyboard(); return () => h('main', { style: 'display:flex;height:100vh' }, [h(RouterView)]) } }
createApp({ render: () => h(NConfigProvider, {}, { default: () => h(NMessageProvider, {}, { default: () => h(NDialogProvider, {}, { default: () => h(Shell) }) }) }) })
  .use(pinia).use(await i18nReady).use(router).mount('#app')

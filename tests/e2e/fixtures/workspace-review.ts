import { createApp, h } from 'vue'
import { createPinia } from 'pinia'
import { createRouter, createMemoryHistory } from 'vue-router'
import { getThemeOverrides } from '@/styles/theme'
import { darkTheme, NConfigProvider, NMessageProvider, NDialogProvider } from 'naive-ui'
import ChatPanel from '@/components/hermes/chat/ChatPanel.vue'
import { useChatStore, type Session } from '@/stores/hermes/chat'
import { useProfilesStore } from '@/stores/hermes/profiles'
import { i18nReady } from '@/i18n'
import '@/styles/global.scss'

localStorage.setItem('hermes_api_key', `test.${btoa(JSON.stringify({ sub: '1', role: 'super_admin' }))}.fixture`)
const pinia = createPinia()
const profiles = useProfilesStore(pinia)
profiles.activeProfileName = 'default'
profiles.profiles = [{ name: 'default', active: true }] as any
const chat = useChatStore(pinia)
const change = { session_id: 'review-session', change_id: 'run:demo', workspace: '/workspace', run_id: 'demo' }
const files = ['src/session.ts', 'tests/session.ts', 'assets/logo.png', 'docs/usage.md'].map((path, i) => ({
  ...change, path, id: i + 1, binary: i === 2, truncated: i === 3, additions: i === 2 ? 0 : 2, deletions: i === 2 ? 0 : 1,
}))
chat.sessions = [{
  id: change.session_id, title: 'Session expiry', source: 'coding_agent', agent: 'codex', profile: 'default',
  model: 'model-a', provider: 'fixture', createdAt: 1, updatedAt: 1,
  messages: [{ id: 'm1', role: 'assistant', timestamp: Date.now(), content: 'Updated session expiry handling and tests.',
    workspaceChanges: [{ ...change, files, files_changed: 4, additions: 6, deletions: 3 }] }],
} as Session]
chat.activeSession = chat.sessions[0]!
chat.activeSessionId = change.session_id
chat.loadSessions = async () => {}
const sent: string[] = []
chat.sendMessage = async text => { sent.push(text) }
Object.assign(window, { sent, chat })
const router = createRouter({ history: createMemoryHistory(), routes: [
  { name: 'hermes.session', path: '/session/:sessionId', component: { render: () => null } },
] })
await router.push('/session/review-session')
const dark = window.matchMedia('(prefers-color-scheme: dark)').matches
document.documentElement.classList.toggle('dark', dark)
createApp({ render: () => h(NConfigProvider, { theme: dark ? darkTheme : null, themeOverrides: getThemeOverrides(dark) }, () => h(NMessageProvider, null, () =>
  h(NDialogProvider, null, () => h('main', { style: 'display:flex;height:100vh' }, [h(ChatPanel)])))) })
  .use(pinia).use(await i18nReady).use(router).mount('#app')

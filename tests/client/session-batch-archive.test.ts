// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { useChatStore, type Session } from '../../packages/client/src/stores/hermes/chat'
import { archiveSession } from '../../packages/client/src/api/studio/sessions'

vi.mock('@/stores/hermes/app', () => ({ useAppStore: () => ({ modelGroups: [], profileModelGroups: [] }) }))
vi.mock('@/stores/hermes/profiles', () => ({ useProfilesStore: () => ({ activeProfileName: 'default' }) }))
vi.mock('@/stores/hermes/settings', () => ({ useSettingsStore: () => ({ display: {} }) }))
vi.mock('@/api/studio/sessions', async importOriginal => ({
  ...await importOriginal<typeof import('../../packages/client/src/api/studio/sessions')>(),
  archiveSession: vi.fn(),
}))
let pinia: ReturnType<typeof createPinia>
beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
})
afterEach(() => {
  disposePinia(pinia)
  localStorage.clear()
})

function startChat() {
  const store = useChatStore()
  store.sessions = ['open', 'other', 'draft'].map(id => ({
    id, profile: 'default', title: id, source: 'cli', messages: [], createdAt: 1, updatedAt: 1, isLocalOnly: true,
  } as Session))
  store.activeSessionId = 'open'
  store.activeSession = store.sessions[0]!
  return store
}

it('switches to a remaining draft only after removing all archived sessions and clears the last active session', async () => {
  const store = startChat()
  const draft = store.sessions[2]
  await store.removeArchivedSessions(['open', 'other'])
  expect(store.sessions).toEqual([draft])
  expect(store.activeSession).toBe(draft)
  expect(store.activeSessionId).toBe('draft')
  await store.removeArchivedSessions(['draft'])
  expect(store.activeSessionId).toBeNull()
  expect(store.activeSession).toBeNull()
  expect(store.sessions).toEqual([])
})

it('preserves the active object and its messages when only a background session succeeded', async () => {
  const store = startChat()
  const active = store.activeSession
  const messages = active!.messages
  await store.removeArchivedSessions(['other'])
  expect(store.activeSession).toBe(active)
  expect(store.activeSession?.messages).toBe(messages)
  expect(store.sessions.map(s => s.id)).toEqual(['open', 'draft'])
})

it('keeps single archive failure and active-session fallback behavior', async () => {
  const store = startChat()
  vi.mocked(archiveSession).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  expect(await store.archiveSession('open')).toBe(false)
  expect(store.activeSessionId).toBe('open')
  expect(store.sessions).toHaveLength(3)
  expect(await store.archiveSession('open')).toBe(true)
  expect(store.activeSessionId).toBe('other')
  expect(store.sessions.map(s => s.id)).toEqual(['other', 'draft'])
})

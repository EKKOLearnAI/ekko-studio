// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { useChatStore, type Session } from '../../packages/client/src/stores/hermes/chat'
import { disconnectChatRun } from '../../packages/client/src/api/studio/chat'

const socket = vi.hoisted(() => {
  const listeners = new Map<string, Set<(...args: any[]) => void>>()
  return {
    connected: true, active: true, sent: [] as Array<[string, any]>,
    on(event: string, handler: (...args: any[]) => void) {
      listeners.set(event, (listeners.get(event) || new Set()).add(handler)); return this
    },
    off(event: string, handler: (...args: any[]) => void) { listeners.get(event)?.delete(handler); return this },
    emit(event: string, data: any) { this.sent.push([event, data]); return this },
    removeAllListeners() { listeners.clear(); return this },
    disconnect() { return this },
    receive(event: string, data?: any) { for (const handler of [...(listeners.get(event) || [])]) handler(data) },
    resumes() { return this.sent.filter(([event]) => event === 'resume').map(([, data]) => data.session_id) },
  }
})
vi.mock('socket.io-client', () => ({ io: () => socket }))
vi.mock('@/stores/hermes/app', () => ({ useAppStore: () => ({ profileModelGroups: [], modelGroups: [] }) }))
vi.mock('@/stores/hermes/profiles', () => ({ useProfilesStore: () => ({ activeProfileName: 'default' }) }))
vi.mock('@/stores/hermes/settings', () => ({ useSettingsStore: () => ({ display: {} }) }))

let pinia: ReturnType<typeof createPinia>
beforeEach(() => {
  localStorage.clear()
  socket.sent.length = 0
  pinia = createPinia()
  setActivePinia(pinia)
})
afterEach(() => { disposePinia(pinia); disconnectChatRun() })

const user = { id: 1, role: 'user', content: 'hello', timestamp: 1 }
const partial = { id: 2, role: 'assistant', content: 'Working', timestamp: 2 }
const answer = { id: 2, role: 'assistant', content: 'All done.', timestamp: 2 }
const resumed = (id: string, isWorking: boolean, messages: any[] = []) =>
  socket.receive('resumed', { session_id: id, isWorking, messages, events: [], queueLength: 0 })

function reconnect(reason = 'transport close') {
  socket.sent.length = 0
  socket.receive('disconnect', reason)
  socket.receive('connect')
}

async function openRunningSession() {
  const store = useChatStore()
  for (const id of ['session-a', 'session-b']) {
    store.sessions.push({ id, title: id, messages: [], source: 'cli', agent: 'hermes', profile: 'default',
      messageCount: 1, createdAt: 1, updatedAt: 1 } as unknown as Session)
  }
  const opened = store.switchSession('session-a')
  resumed('session-a', true, [user, partial])
  await opened
  expect(store.isStreaming).toBe(true)
  return store
}

it('settles a restored run that finished while the socket was down', async () => {
  const store = await openRunningSession()
  reconnect()
  expect(socket.resumes()).toEqual(['session-a'])
  resumed('session-a', false, [user, answer])
  expect(store.isStreaming).toBe(false)
  expect(store.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'All done.' })

  reconnect()
  expect(socket.resumes()).toEqual([])
})

it('keeps following a restored run that is still active after a reconnect', async () => {
  const store = await openRunningSession()
  for (let i = 0; i < 2; i++) {
    reconnect('ping timeout')
    expect(socket.resumes()).toEqual(['session-a'])
    resumed('session-a', true, [user, partial])
    expect(store.isStreaming).toBe(true)
  }
  socket.receive('run.completed', { event: 'run.completed', session_id: 'session-a', output: 'All done.' })
  expect(store.isStreaming).toBe(false)
})

it('settles a restored run in the background without changing the open session', async () => {
  const store = await openRunningSession()
  const opened = store.switchSession('session-b')
  resumed('session-b', false, [user])
  await opened
  expect(store.isSessionLive('session-a')).toBe(true)

  reconnect()
  expect(socket.resumes()).toContain('session-a')
  resumed('session-a', false, [user, answer])
  expect(store.isSessionLive('session-a')).toBe(false)
  expect(store.activeSessionId).toBe('session-b')
  expect(store.messages).toHaveLength(1)
})

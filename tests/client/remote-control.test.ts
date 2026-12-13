import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { invalidateAuth } from '../../packages/client/src/api/auth-invalidation'
import { readCloudPairing } from '../../packages/client/src/api/studio/remote-control'
import { cloudViewerKey, getCloudAccess, viewerStorageKey } from '../../packages/client/src/api/studio/website-account'
import { useRemoteControlStore } from '../../packages/client/src/stores/remote-control'
import type { ChatCommand } from '../../packages/client/src/api/studio/cloud-chat'

vi.mock('@/api/client', () => ({ getBaseUrl: () => '', getStoredUserId: () => 1 }))

const { io } = vi.hoisted(() => ({ io: vi.fn() }))
vi.mock('socket.io-client', () => ({ io }))

const machineId = 'hwui_machine_1234567890'
const pairing = (seconds = 90) => JSON.stringify({
  t: 'hsac', v: 1, c: 'cloud', m: machineId, p: '1709c565-7d14-4e4b-9314-ce99cbc67d3d',
  k: 'K'.repeat(43), e: Math.floor(Date.now() / 1000) + seconds,
})
vi.mock('@/api/studio/cloud-key', () => ({ signCloudChallenge: vi.fn(async () => 'proof') }))
const viewer = 'a'.repeat(64), nonce = 'b'.repeat(64), ticket = 'c'.repeat(64), accessToken = 'd'.repeat(64)
const device = { machineId, connectionId: '1709c565-7d14-4e4b-9314-ce99cbc67d3d', name: 'Laptop', online: true }
const renewed = 'e'.repeat(64)
const open = vi.fn()
const api = vi.fn()
let pinia: ReturnType<typeof createPinia>
const events = new Map<string, Function>()
const socket = {
  connected: true,
  on(event: string, handler: Function) { events.set(event, handler); return this },
  once(event: string, handler: Function) { events.set(event, handler); return this },
  connect: vi.fn(), disconnect: vi.fn(), removeAllListeners: vi.fn(), timeout() { return this },
  emitWithAck: vi.fn(), emit: vi.fn(), off: vi.fn(),
}
function reply(body: object) { return { ok: true, json: async () => ({ ok: true, ...body }) } }
const actions = () => api.mock.calls.map(([url]) => url.split('/').pop())

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  pinia = createPinia()
  setActivePinia(pinia)
  vi.stubGlobal('window', Object.assign(new EventTarget(), { hermesDesktop: { isDesktop: true, openExternalUrl: open } }))
  vi.stubGlobal('localStorage', { getItem: (key: string) => key === cloudViewerKey() ? viewer : 'local-secret' })
  vi.stubGlobal('fetch', api)
  io.mockReturnValue(socket)
  socket.emitWithAck.mockImplementation(async event => event === 'studio.renew'
    ? { ok: true, expiresAt: Date.now() + 3600000 }
    : { status: 200, body: JSON.stringify({ profiles: [{ name: 'remote' }] }) })
  api.mockImplementation(async (url: string) => {
    if (url.endsWith('/status')) return reply({ cloud: true, nonce })
    if (url.endsWith('/token')) return reply({ accessToken: actions().filter(x => x === 'token').length === 1 ? accessToken : renewed, expiresAt: Date.now() + 3600000 })
    if (url.endsWith('/pair')) return reply(device)
    if (url.endsWith('/devices')) return reply({ devices: [device] })
    if (url.endsWith('/connect')) return reply({ machineId, ticket, expiresAt: Date.now() + 3600000 })
    return reply({})
  })
})
afterEach(() => {
  disposePinia(pinia)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('rejects LAN and expired pairing data before sending anything to the cloud', async () => {
  expect(readCloudPairing(pairing().replace('cloud', 'lan'))).toBeNull()
  const store = useRemoteControlStore()
  await store.start(pairing(-1))
  expect(store.error).toBe('sidebar.remoteInvalid')
  expect(api).not.toHaveBeenCalled()
  expect(open).not.toHaveBeenCalled()
})

it('pairs once, sends only a ticket to the relay, renews and reconnects without re-pairing', async () => {
  const store = useRemoteControlStore()
  await store.start(pairing())
  expect(actions()).toEqual(['status', 'token', 'pair', 'devices', 'connect'])
  expect(open).not.toHaveBeenCalled()
  expect(io).toHaveBeenCalledWith('https://api.ekkostudio.xyz/app-relay', expect.objectContaining({
    auth: { role: 'studio-remote', machineId, token: ticket },
  }))
  await events.get('relay.ready')!({ machineId, hostConnected: true })
  expect(store.profiles).toEqual(['remote'])
  expect(JSON.stringify(store.$state)).not.toContain(accessToken)
  expect(JSON.stringify(store.$state)).not.toContain(ticket)
  expect(JSON.stringify(api.mock.calls)).not.toContain('local-secret')
  expect(JSON.stringify(socket.emitWithAck.mock.calls)).not.toContain(accessToken)
  await expect(store.request('other', '/api/app/profiles')).rejects.toThrow()
  await vi.advanceTimersByTimeAsync(3510000)
  expect(socket.emitWithAck).toHaveBeenCalledWith('studio.renew', { token: renewed })
  await vi.advanceTimersByTimeAsync(120000)
  await expect(store.request(machineId, '/api/app/profiles')).resolves.toHaveProperty('profiles')
  events.get('disconnect')!()
  expect(store.state).toBe('reconnecting')
  await vi.advanceTimersByTimeAsync(1000)
  expect(io).toHaveBeenCalledTimes(2)
  expect(actions()).toEqual(['status', 'token', 'pair', 'devices', 'connect', 'status', 'token', 'connect'])
  await events.get('relay.ready')!({ machineId, hostConnected: true })
  invalidateAuth()
  expect(store.state).toBe('idle')
  expect(store.devices).toEqual([])
  expect(socket.disconnect).toHaveBeenCalled()
  await expect(store.request(machineId, '/api/app/profiles')).rejects.toThrow()
})

it('does not upgrade a display-only login', async () => {
  const store = useRemoteControlStore()
  vi.stubGlobal('localStorage', { getItem: (key: string) => key === viewerStorageKey ? viewer : null })
  await store.refresh()
  expect(store.error).toBe('sidebar.remoteLogin')
  expect(api).not.toHaveBeenCalled()
})

it('shares a renewal, retries one rejected request and only removes when explicitly requested', async () => {
  const store = useRemoteControlStore()
  await Promise.all([getCloudAccess(), getCloudAccess()])
  expect(actions()).toEqual(['status', 'token'])
  api.mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({}) })
  await store.refresh()
  expect(actions()).toEqual(['status', 'token', 'devices', 'status', 'token', 'devices'])
  expect(JSON.parse(api.mock.calls.at(-1)![1].body).accessToken).toBe(renewed)
  await store.connect(device)
  store.stop()
  expect(store.devices).toEqual([device])
  expect(actions()).not.toContain('remove')
  await store.remove(device)
  expect(actions().slice(-2)).toEqual(['remove', 'devices'])
})

it('discards an in-flight grant after the user cancels the pending request', async () => {
  const store = useRemoteControlStore()
  await getCloudAccess()
  let finish!: (value: object) => void
  api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const pending = store.connect(device)
  await vi.advanceTimersByTimeAsync(1)
  store.stop()
  finish(reply({ ticket, machineId, expiresAt: Date.now() + 30000 }))
  await pending
  expect(io).not.toHaveBeenCalled()
  expect(store.state).toBe('idle')
})

it('stops on wrong targets and revoked sessions without retrying', async () => {
  const store = useRemoteControlStore()
  await store.connect(device)
  await events.get('relay.ready')!({ machineId: 'other', hostConnected: true })
  expect(store.state).toBe('idle')
  expect(socket.emitWithAck).not.toHaveBeenCalled()
  await store.connect(device)
  events.get('relay.access.revoked')!({ reason: 'session_revoked' })
  await vi.advanceTimersByTimeAsync(5000)
  expect(io).toHaveBeenCalledTimes(2)
  expect(store.state).toBe('idle')
})

function workspaceFixture() {
  const update = vi.fn()
  const open = vi.fn()
  const focus = vi.fn()
  let send!: (id: string, command: ChatCommand) => void
  Object.assign((window as any).hermesDesktop, { cloudWorkspace: {
    update, open, focus, onCommand(callback: typeof send) { send = callback; return () => {} },
  } })
  vi.stubGlobal('document', { documentElement: { classList: { contains: () => false } } })
  const store = useRemoteControlStore()
  const session = { id: 'same', profile: 'remote', source: 'builtin_agent', agent: 'ekko-agent' }
  const ready = async (userId = 2, version = 1, files = false) => {
    socket.emitWithAck.mockImplementation(async (event, request) => {
      if (event !== 'http.request') return { id: request.id, ok: true }
      const body = request.path.startsWith('/api/app/profiles')
        ? { profiles: [{ name: 'remote' }], workspace: { version, userId, username: 'demo', files } }
        : { sessions: [session, { ...session, id: 'other', profile: 'private' }] }
      return { status: 200, body: JSON.stringify(body) }
    })
    await events.get('relay.ready')!({ ...device, hostConnected: true, capabilities: ['socket.chat-run'] })
  }
  const command = (input: ChatCommand) => send(open.mock.calls[0]![0], input)
  const generation = () => update.mock.calls.findLast(([, data]) => data?.type === 'connected')![1].generation
  return { store, ready, command, update, open, generation, focus }
}

it('keeps a window live during device selection, reuses its grant and releases it on close', async () => {
  const { store, ready, command, generation, update, open, focus } = workspaceFixture()
  await store.connect(device)
  await ready()
  await store.enter('remote')
  command({ type: 'ready' })
  const first = generation()
  command({ type: 'devices' })
  expect(store.picker).toBe(true)
  expect(store.windowProfile(device.connectionId)).toBe('remote')
  events.get('disconnect')!()
  expect(store.windowState(device.connectionId)).toBe('reconnecting')
  await vi.advanceTimersByTimeAsync(1000)
  await ready()
  expect(generation()).not.toBe(first)
  expect(store.windowState(device.connectionId)).toBe('connected')
  await store.connect(device)
  expect(store.picker).toBe(false)
  expect(focus).toHaveBeenCalledWith(open.mock.calls[0]![0])
  expect(io).toHaveBeenCalledTimes(2)
  command({ type: 'closed' })
  expect(update).toHaveBeenLastCalledWith(open.mock.calls[0]![0], null)
  expect(store.windowState(device.connectionId)).toBeUndefined()
  await expect(store.request(machineId, '/api/app/profiles')).rejects.toThrow()
})

it('retains a takeover error on the affected device through refresh until explicitly reconnecting', async () => {
  const { store, ready } = workspaceFixture()
  await store.connect(device)
  await ready()
  await store.enter('remote')
  events.get('relay.replaced')!()
  await store.refresh()
  expect(store.windowError(device.connectionId)).toBe('remoteDevices.replaced')
  expect(store.windowState(device.connectionId)).toBeUndefined()
  expect(store.error).toBe('')
  await store.connect(device)
  expect(store.windowError(device.connectionId)).toBeUndefined()
})

it('disposes mounted workspaces when the local account is invalidated', async () => {
  const { store, ready, command, open, update } = workspaceFixture()
  await store.connect(device)
  await ready()
  await store.enter('remote')
  command({ type: 'ready' })
  invalidateAuth()
  expect(update).toHaveBeenLastCalledWith(open.mock.calls[0]![0], null)
  expect(store.windowProfile(device.connectionId)).toBeUndefined()
  expect(socket.disconnect).toHaveBeenCalled()
})

it('does not send a stopped attachment or abort an unrelated run when the staging reply arrives late', async () => {
  const { store, ready, command, generation, update } = workspaceFixture()
  await store.connect(device)
  await ready(2, 1, true)
  await store.enter('remote')
  command({ type: 'ready' })
  const id = generation()
  const target = { generation: id, sessionId: 'same' }
  command({ type: 'resume', ...target })
  events.get('socket.event')!({ id, namespace: '/chat-run', event: 'resumed',
    payload: { session_id: 'same', isWorking: false, messages: [] } })
  let finish!: () => void
  socket.emitWithAck.mockImplementationOnce((_, request) => new Promise(resolve => {
    finish = () => resolve({ status: 200, body: { id: request.body.id, maxChunkBytes: 8, nextOffset: 0 } })
  }))
  command({ type: 'run', ...target, input: 'cancel me', attachment: {
    name: 'memo', mediaType: 'text/plain', bytes: new ArrayBuffer(2),
  } })
  command({ type: 'abort', ...target })
  finish()
  await vi.advanceTimersByTimeAsync(0)
  expect(update.mock.calls.at(-1)?.[1]).toMatchObject({ type: 'uploadStopped' })
  expect(socket.emitWithAck.mock.calls.filter(([, r]) => r.event === 'run' || r.event === 'abort')).toEqual([])
  expect(socket.emitWithAck.mock.calls.at(-1)?.[1].method).toBe('DELETE')
  command({ type: 'run', ...target, input: 'next' })
  expect(socket.emitWithAck.mock.calls.at(-1)?.[1].event).toBe('run')
})

it('discards old file results and stale file selections after a workspace change', async () => {
  const { store, ready, command, update, generation } = workspaceFixture()
  await store.connect(device)
  await ready(2, 1, true)
  await store.enter('remote')
  command({ type: 'ready' })
  const id = generation()
  command({ type: 'resume', generation: id, sessionId: 'same' })
  const event = events.get('socket.event')!
  event({ id, namespace: '/chat-run', event: 'resumed', payload: { session_id: 'same', workspace: '/A', messages: [] } })
  let finish!: (payload: unknown) => void
  socket.emitWithAck.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const request = { type: 'files', generation: id, sessionId: 'same', workspace: '/A', requestId: 'read' } as const
  command({ ...request, action: { op: 'list', path: '' } })
  event({ id, namespace: '/chat-run', event: 'session.workspace.updated', payload: { session_id: 'same', workspace: '/B' } })
  const count = update.mock.calls.length
  finish({ status: 200, body: { path: '', entries: [] } })
  await vi.advanceTimersByTimeAsync(0)
  expect(update).toHaveBeenCalledTimes(count)
  const calls = socket.emitWithAck.mock.calls.length
  command({ ...request, requestId: 'write', action: { op: 'upload', path: 'data.bin', bytes: new ArrayBuffer(1) } })
  expect(socket.emitWithAck).toHaveBeenCalledTimes(calls)
  expect(update.mock.calls.at(-1)![1]).toMatchObject({
    requestId: 'write', result: { op: 'error', message: 'remoteDevices.fileChanged' },
  })
})

it('rebinds a view only to the same paired user and discards delayed events and writes across reconnects', async () => {
  const { store, ready, command, update, open, generation } = workspaceFixture()
  await store.connect(device)
  await ready()
  await store.enter('remote')
  command({ type: 'ready' })
  const first = generation()
  expect(update.mock.calls.at(-1)![1].sessions.map((s: any) => s.id)).toEqual(['same'])
  const resumed = (id: string) => ({ id, namespace: '/chat-run', event: 'resumed',
    payload: { session_id: 'same', isWorking: false, messages: [] } })
  command({ type: 'resume', generation: first, sessionId: 'same' })
  const oldEvent = events.get('socket.event')!
  oldEvent(resumed(first))
  const write = { type: 'run', generation: first, sessionId: 'same', input: 'one' } as const
  command(write)
  events.get('disconnect')!()
  expect(update.mock.calls.at(-1)![1].type).toBe('offline')
  command(write)
  await vi.advanceTimersByTimeAsync(1000)
  await ready()
  const second = generation()
  expect(second).not.toBe(first)
  command({ type: 'resume', generation: second, sessionId: 'same' })
  events.get('socket.event')!(resumed(second))
  const count = update.mock.calls.length
  oldEvent(resumed(first))
  events.get('socket.event')!(resumed(first))
  command(write)
  expect(update).toHaveBeenCalledTimes(count)
  expect(socket.emitWithAck.mock.calls.filter(([, request]) => request.event === 'run')).toHaveLength(1)
  expect(JSON.stringify(socket.emitWithAck.mock.calls)).not.toContain('local-secret')
  expect(JSON.stringify(update.mock.calls)).not.toContain(ticket)
  events.get('disconnect')!()
  await vi.advanceTimersByTimeAsync(1000)
  await ready(3)
  expect(update).toHaveBeenLastCalledWith(open.mock.calls[0]![0], null)
  expect(store.state).toBe('idle')
})

it('keeps unsupported workspaces closed and stops reconnecting when another controller takes over', async () => {
  const { store, ready, open } = workspaceFixture()
  await store.connect(device)
  await ready(2, 0)
  await store.enter('remote')
  expect(open).not.toHaveBeenCalled()
  expect(store.error).toBe('remoteDevices.incompatible')
  events.get('relay.replaced')!()
  await vi.advanceTimersByTimeAsync(60000)
  expect(store.error).toBe('remoteDevices.replaced')
  expect(store.state).toBe('idle')
  expect(io).toHaveBeenCalledTimes(1)
})

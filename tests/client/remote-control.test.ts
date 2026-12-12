import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { invalidateAuth } from '../../packages/client/src/api/auth-invalidation'
import { readCloudPairing } from '../../packages/client/src/api/studio/remote-control'
import { cloudViewerKey, getCloudAccess, viewerStorageKey } from '../../packages/client/src/api/studio/website-account'
import { useRemoteControlStore } from '../../packages/client/src/stores/remote-control'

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
  emitWithAck: vi.fn(),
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

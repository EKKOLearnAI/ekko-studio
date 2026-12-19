import { mkdtempSync, readFileSync, readdirSync, rmSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { DeviceLogins } from '../../packages/desktop/src/main/device-login'
import { prepareDeviceLogin, takeDeviceLogin } from '../../packages/desktop/src/main/device-login-handoff'
import { DesktopRemoteDevices } from '../../packages/desktop/src/main/remote-devices'

vi.mock('../../packages/desktop/src/main/paths', () => ({ webUiHome: vi.fn() }))
afterEach(() => vi.unstubAllGlobals())

function fixture(cleanup: (fn: () => void) => void) {
  const home = mkdtempSync(join(tmpdir(), 'studio-device-login-'))
  cleanup(() => rmSync(home, { recursive: true, force: true }))
  const open = () => new DeviceLogins(home, join(home, 'test-user-data'))
  const logins = open()
  const openInstance = vi.fn()
  const manager = new DesktopRemoteDevices({
    home, logins, activeServerUrl: null, checkReady: vi.fn(), focusInstance: vi.fn(), openInstance,
  })
  const request = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', request)
  return { home, logins, open, manager, openInstance, request }
}

const input = { username: 'test-account', password: '  test-password  ' }
const address = { name: 'Office', serverUrl: 'https://office.example' }

it('stores opt-in credentials separately, survives restart, and only copies address fields to child instances', async ({ onTestFinished }) => {
  const { home, manager, openInstance, open, request } = fixture(onTestFinished)
  const device = manager.add({ ...address, login: input }).devices[0]
  const target = { id: device.id, ...address }
  expect(device).toEqual({ ...target, hasLogin: true })
  await manager.openInNewInstance(device.id)
  expect(openInstance).toHaveBeenCalledWith(address.serverUrl, [target])
  const directory = join(home, 'desktop-device-logins')
  const ciphertext = readFileSync(join(directory, readdirSync(directory)[0]))
  for (const text of Object.values(input)) {
    expect(ciphertext.includes(text)).toBe(false)
    expect(readFileSync(join(home, 'desktop-remote-server.json'), 'utf8')).not.toContain(text)
  }
  const restored = open()
  request.mockResolvedValueOnce(Response.json({ token: 'session' }))
  expect(await restored.prelogin(device)).toBe('session')
  expect(request).toHaveBeenCalledWith(address.serverUrl + '/api/auth/login', expect.objectContaining({
    method: 'POST', redirect: 'error', body: JSON.stringify(input),
  }))
  expect(await restored.prelogin({ ...device, serverUrl: 'https://other.example' })).toBeUndefined()
  manager.remove(device.id)
  expect(restored.has(device)).toBe(false)
})

it('checks cached logins on the new bridge and authenticates once again on expiry', async ({ onTestFinished }) => {
  const { logins, request } = fixture(onTestFinished)
  const peer = { peerId: 'peer' }
  const bridge = { url: 'http://127.0.0.1:2222', key: 'new-key' }
  logins.save(peer, input)
  request.mockResolvedValueOnce(Response.json({ token: 'first' }))
    .mockResolvedValueOnce(Response.json({ user: { id: 1 } }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ token: 'second' }))
  expect(await logins.prelogin(peer, { url: 'http://127.0.0.1:1111', key: 'old-key' })).toBe('first')
  expect(await logins.prelogin(peer, bridge)).toBe('first')
  expect(request).toHaveBeenLastCalledWith(bridge.url + '/api/auth/me', expect.objectContaining({
    headers: { Authorization: 'Bearer first', 'X-Ekko-Window': 'new-key' },
  }))
  expect(await logins.prelogin(peer, bridge)).toBe('second')
  expect(request).toHaveBeenLastCalledWith(bridge.url + '/api/auth/login', expect.objectContaining({
    headers: { 'Content-Type': 'application/json', 'X-Ekko-Window': 'new-key' },
  }))
  expect(await logins.prelogin({ peerId: 'different' }, bridge)).toBeUndefined()
  logins.save(peer, null)
  expect(await logins.prelogin(peer, bridge)).toBeUndefined()
  expect(request).toHaveBeenCalledTimes(4)
})

it('fails closed on swapped data, invalid credentials, and login responses arriving after forget', async ({ onTestFinished }) => {
  const { home, logins, manager, request } = fixture(onTestFinished)
  const first = manager.add({ ...address, login: input }).devices[0]
  const directory = join(home, 'desktop-device-logins')
  const source = readdirSync(directory)[0]
  const second = manager.add({ ...address, serverUrl: 'https://home.example', login: input }).devices[1]
  const destination = readdirSync(directory).find(name => name !== source)!
  copyFileSync(join(directory, source), join(directory, destination))
  expect(await logins.prelogin(second)).toBe('')
  expect(request).not.toHaveBeenCalled()
  expect(() => manager.saveLogin(first.id, { ...input, password: '' })).toThrow('INVALID_LOGIN')
  request.mockResolvedValueOnce(new Response(null, { status: 401 }))
  expect(await logins.prelogin(first)).toBe('')
  request.mockResolvedValueOnce(Response.json({ token: 'stale' }))
  const pending = logins.prelogin(first)
  manager.saveLogin(first.id, null)
  expect(await pending).toBe('')
  expect(await logins.prelogin(first)).toBeUndefined()
})

it('stops before resending credentials if a peer bridge closes during a token check', async ({ onTestFinished }) => {
  const { logins, request } = fixture(onTestFinished)
  const peer = { peerId: 'office' }
  const lifetime = new AbortController()
  const bridge = { url: 'http://127.0.0.1:3333', key: 'demo', signal: lifetime.signal }
  logins.save(peer, input)
  request.mockResolvedValueOnce(Response.json({ token: 'old' }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
  expect(await logins.prelogin(peer, bridge)).toBe('old')
  const checking = logins.prelogin(peer, bridge)
  lifetime.abort()
  expect(await checking).toBe('')
  expect(request).toHaveBeenCalledTimes(2)
})

it('hands the token to the intended top-level origin once, never to a subframe or redirect', () => {
  const mainFrame = { url: address.serverUrl + '/#/home' }
  const sender = { mainFrame } as any
  function take(senderFrame = mainFrame) {
    const replies: unknown[] = []
    takeDeviceLogin({ sender, senderFrame, set returnValue(value: unknown) { replies.push(value) } } as any)
    return replies
  }
  prepareDeviceLogin(sender, address.serverUrl, 'session')
  expect(take({ ...mainFrame })).toEqual([null])
  expect(take()).toEqual([{ token: 'session' }])
  expect(take()).toEqual([null])
  prepareDeviceLogin(sender, address.serverUrl, 'session')
  mainFrame.url = 'https://other.example'
  expect(take()).toEqual([null])
  mainFrame.url = address.serverUrl
  expect(take()).toEqual([null])
})

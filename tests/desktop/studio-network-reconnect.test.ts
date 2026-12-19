import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { DeviceLogins } from '../../packages/desktop/src/main/device-login'

const handle = vi.fn()
const openExternal = vi.fn()
const requireFromDesktop = createRequire(new URL('../../packages/desktop/package.json', import.meta.url))
let electronModule = 'electron'
try { electronModule = requireFromDesktop.resolve('electron') } catch { /* Desktop dependencies are optional. */ }
vi.doMock(electronModule, () => ({
  app: { getAppPath: () => '/desktop' }, ipcMain: { handle }, shell: { openExternal },
}))
vi.mock('node:child_process', () => ({ spawn: vi.fn() }))
const { DesktopRemoteDevices } = await import('../../packages/desktop/src/main/remote-devices')
const { registerStudioNetwork } = await import('../../packages/desktop/src/main/studio-network-ipc')

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function fixture(onTestFinished: (fn: () => void) => void) {
  const home = mkdtempSync(join(tmpdir(), 'studio-network-reconnect-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const auth = { user: { id: 1, role: 'super_admin' }, ready: true }
  const request = vi.fn(async () => Response.json(auth))
  vi.stubGlobal('fetch', request)
  const resolveProxy = vi.fn(async () => 'DIRECT')
  let phase = 'online'
  const peers: { id: string; name: string; ip: string; online: boolean }[] = []
  const helper = () => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, kill: vi.fn(),
    })
    proc.stdin.on('data', chunk => {
      const { id } = JSON.parse(chunk.toString())
      const result = { phase, peers, authURL: 'https://login.tailscale.com/a/fixture' }
      proc.stdout.write(JSON.stringify({ id, result }) + '\n')
    })
    return proc
  }
  vi.mocked(spawn).mockImplementation(helper as any)
  function boot(port = 8748, logins?: DeviceLogins) {
    const devices = new DesktopRemoteDevices({
      home, logins, activeServerUrl: null, checkReady: vi.fn(), focusInstance: vi.fn(), openInstance: vi.fn(),
    })
    const localURL = 'http://127.0.0.1:' + port
    const contents = { mainFrame: { url: localURL + '/#/home' }, session: { resolveProxy } }
    const desktop = registerStudioNetwork(home, () => ({ localURL, contents: contents as any }), () => devices, logins)
    const invoke = handle.mock.lastCall![1]
    const call = (op: string, token = 'fixture', ...args: unknown[]) => invoke({ sender: contents, senderFrame: contents.mainFrame }, op, token, ...args)
    return { ...desktop, call, devices }
  }
  return { home, boot, request, resolveProxy, auth, peers, report: (next: string) => { phase = next } }
}

it('checks the local admin and drops terminal grants on logout or when a manual device merges into a peer', async ({ onTestFinished }) => {
  const { boot, home, auth, peers } = fixture(onTestFinished)
  const logins = new DeviceLogins(home, home)
  const { call, devices, stop } = boot(8748, logins)
  onTestFinished(stop)
  const login = { username: 'tester', password: 'fixture' }
  const [device] = devices.add({ name: 'remote', serverUrl: 'http://100.86.32.19:8748', login }).devices
  const id = 'manual:' + device.id
  const allow = () => call('terminal', 'fixture', id, true)
  auth.user.role = 'admin'
  await expect(allow()).rejects.toThrow('NETWORK_FORBIDDEN')
  auth.user.role = 'super_admin'
  expect((await allow()).terminalDevices).toEqual([id])
  await call('reset-terminals')
  expect((await call('state')).terminalDevices).toEqual([])
  await allow()
  peers.push({ id: 'peer', ip: '100.86.32.19', name: 'laptop', online: true })
  logins.save({ peerId: 'peer' }, login)
  expect((await call('start')).terminalDevices).toEqual([])
  await expect(allow()).rejects.toThrow('REMOTE_DEVICE_NOT_FOUND')
  expect((await call('terminal', 'fixture', 'peer:peer', true)).terminalDevices).toEqual(['peer:peer'])
  expect((await call('stop')).terminalDevices).toEqual([])
})

it('restores a successful join on the new port, but never infers consent from a node directory or a manual stop', async ({ onTestFinished }) => {
  vi.useFakeTimers()
  const { boot, home, report, request } = fixture(onTestFinished)
  mkdirSync(join(home, 'tsnet'))
  const first = boot()
  await first.call('resume')
  expect(request).not.toHaveBeenCalled()
  expect(spawn).not.toHaveBeenCalled()
  expect(await first.call('start')).toMatchObject({ phase: 'online', reconnect: true })
  first.stop()

  const updated = boot(9876)
  report('starting')
  await updated.call('resume')
  await updated.call('resume')
  expect(request).toHaveBeenLastCalledWith('http://127.0.0.1:9876/api/auth/private-network', expect.anything())
  expect(spawn).toHaveBeenCalledTimes(2)
  expect(vi.mocked(spawn).mock.lastCall![1]).toEqual([join(home, 'tsnet'), '9876'])
  vi.advanceTimersByTime(90_000)
  expect(await updated.call('state')).toMatchObject({ phase: 'starting' })
  report('online')
  expect(await updated.call('state')).toMatchObject({ phase: 'online', reconnect: true })
  report('login')
  expect(await updated.call('state')).toMatchObject({ phase: 'login' })
  expect(openExternal).not.toHaveBeenCalled()
  expect(await updated.call('stop')).toMatchObject({ phase: 'off', reconnect: false })
  await boot().call('resume')
  expect(spawn).toHaveBeenCalledTimes(2)
})

it('waits for the first online status even when the panel closes, and cancels the check on disconnect', async ({ onTestFinished }) => {
  vi.useFakeTimers()
  const { boot, report } = fixture(onTestFinished)
  const desktop = boot()
  report('login')
  await desktop.call('start')
  expect(desktop.devices.networkUserId).toBeUndefined()
  await desktop.call('stop')
  report('online')
  await vi.advanceTimersByTimeAsync(5000)
  expect(desktop.devices.networkUserId).toBeUndefined()
  report('approval')
  await desktop.call('start')
  report('online')
  await vi.advanceTimersByTimeAsync(5000)
  desktop.stop()
  expect(boot().devices.networkUserId).toBe(1)
})

it('requires the same signed-in super admin and current password checks, and keeps the preference on failure', async ({ onTestFinished }) => {
  const { boot, auth, request } = fixture(onTestFinished)
  const desktop = boot()
  desktop.devices.networkUserId = 1
  await expect(desktop.call('resume', '')).rejects.toThrow('NETWORK_FORBIDDEN')
  request.mockResolvedValueOnce(new Response(null, { status: 401 }))
  await expect(desktop.call('resume')).rejects.toThrow('NETWORK_FORBIDDEN')
  auth.user.role = 'admin'
  await expect(desktop.call('resume')).rejects.toThrow('NETWORK_FORBIDDEN')
  auth.user = { role: 'super_admin', id: 2 }
  await desktop.call('resume')
  auth.user.id = 1
  auth.ready = false
  await expect(desktop.call('resume')).rejects.toThrow('NETWORK_PASSWORD')
  expect(spawn).not.toHaveBeenCalled()
  auth.ready = true
  await desktop.call('resume')
  expect(spawn).toHaveBeenCalledOnce()
  vi.mocked(spawn).mock.results[0].value.emit('exit', 1)
  expect(await desktop.call('state')).toMatchObject({ phase: 'failed', reconnect: true })
  await desktop.call('stop')
  expect(boot().devices.networkUserId).toBeUndefined()
})

it('honors disconnect even if the helper exits while the request is being authorized', async ({ onTestFinished }) => {
  const { boot } = fixture(onTestFinished)
  const desktop = boot()
  await desktop.call('start')
  const pending = desktop.call('stop')
  vi.mocked(spawn).mock.results[0].value.emit('exit', 1)
  expect(await pending).toMatchObject({ phase: 'off', reconnect: false })
  await boot().call('resume')
  expect(spawn).toHaveBeenCalledOnce()
})

it('a manual disconnect invalidates a restore still waiting on proxy resolution', async ({ onTestFinished }) => {
  const { boot, resolveProxy } = fixture(onTestFinished)
  const desktop = boot()
  desktop.devices.networkUserId = 1
  const proxy = Promise.withResolvers<string>()
  resolveProxy.mockReturnValue(proxy.promise)
  const pending = desktop.call('resume')
  await vi.waitFor(() => expect(resolveProxy).toHaveBeenCalled())
  await desktop.call('stop')
  proxy.resolve('DIRECT')
  await expect(pending).rejects.toThrow('NETWORK_FORBIDDEN')
  await boot().call('resume')
  expect(spawn).not.toHaveBeenCalled()
})

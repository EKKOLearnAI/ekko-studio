import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'

const handle = vi.fn()
const openExternal = vi.fn()
const available = vi.fn(async () => true)
const install = vi.fn()
vi.doMock('../../packages/desktop/src/main/vnc-service', () => ({
  vncServiceAvailable: available, installVncService: install, macSharingSettings: 'test-sharing-settings',
}))
const requireFromDesktop = createRequire(new URL('../../packages/desktop/package.json', import.meta.url))
let electronModule = 'electron'
try { electronModule = requireFromDesktop.resolve('electron') } catch { /* Desktop dependencies are optional. */ }
vi.doMock(electronModule, () => ({
  safeStorage: {}, app: { getAppPath: () => '/desktop' }, ipcMain: { handle }, shell: { openExternal },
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
  const helper = () => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, kill: vi.fn(),
    })
    proc.stdin.on('data', chunk => {
      const { id } = JSON.parse(chunk.toString())
      const result = { phase, peers: [], authURL: 'https://login.tailscale.com/a/fixture' }
      proc.stdout.write(JSON.stringify({ id, result }) + '\n')
    })
    return proc
  }
  vi.mocked(spawn).mockImplementation(helper as any)
  function boot(port = 8748) {
    const devices = new DesktopRemoteDevices({
      home, activeServerUrl: null, checkReady: vi.fn(), focusInstance: vi.fn(), openInstance: vi.fn(),
    })
    const localURL = 'http://127.0.0.1:' + port
    const contents = { mainFrame: { url: localURL + '/#/home' }, session: { resolveProxy } }
    const desktop = registerStudioNetwork(home, () => ({ localURL, contents: contents as any }), () => devices)
    const invoke = handle.mock.lastCall![1]
    const call = (op: string, token = 'fixture') => invoke({ sender: contents, senderFrame: contents.mainFrame }, op, token)
    return { ...desktop, call, devices }
  }
  return { home, boot, request, resolveProxy, auth, report: (next: string) => { phase = next } }
}

it('enables VNC only for a local authorized admin with a configured service and never installs on detection', async ({ onTestFinished }) => {
  const { boot, auth, request } = fixture(onTestFinished)
  const desktop = boot()
  expect(await desktop.call('vnc-state')).toMatchObject({ enabled: false, available: true })
  expect(install).not.toHaveBeenCalled()
  auth.user.role = 'admin'
  await expect(desktop.call('vnc-enable')).rejects.toThrow('NETWORK_FORBIDDEN')
  auth.user.role = 'super_admin'
  auth.ready = false
  await expect(desktop.call('vnc-install')).rejects.toThrow('NETWORK_PASSWORD')
  await expect(desktop.call('vnc-install-local')).rejects.toThrow('NETWORK_PASSWORD')
  await expect(desktop.call('vnc-enable')).rejects.toThrow('NETWORK_PASSWORD')
  expect(install).not.toHaveBeenCalled()
  auth.ready = true
  available.mockResolvedValueOnce(false)
  await expect(desktop.call('vnc-enable')).rejects.toThrow('VNC_UNAVAILABLE')
  expect(desktop.devices.vncUserId).toBeUndefined()
  expect(await desktop.call('vnc-enable')).toMatchObject({ enabled: true })
  expect(request).toHaveBeenLastCalledWith('http://127.0.0.1:8748/api/auth/private-network', expect.anything())
  auth.user.id = 2
  expect(await desktop.call('vnc-state')).toMatchObject({ enabled: false })
  auth.user.id = 1
  auth.ready = false
  expect(await desktop.call('vnc-disable')).toMatchObject({ enabled: false })
  expect(boot().devices.vncUserId).toBeUndefined()
  expect(spawn).not.toHaveBeenCalled()
})

it('rejects a late VNC enable after app shutdown and rejects unknown operations', async ({ onTestFinished }) => {
  const { boot } = fixture(onTestFinished)
  const desktop = boot()
  await expect(desktop.call('vnc-other')).rejects.toThrow('NETWORK_FORBIDDEN')
  available.mockImplementationOnce(async () => { desktop.stop(); return true })
  await expect(desktop.call('vnc-enable')).rejects.toThrow('NETWORK_FORBIDDEN')
  expect(desktop.devices.vncUserId).toBeUndefined()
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

it('ends active connections on local logout and prevents another admin reusing the node', async ({ onTestFinished }) => {
  const { boot, auth } = fixture(onTestFinished)
  const desktop = boot()
  await desktop.call('start')
  const proc = vi.mocked(spawn).mock.results[0].value
  await desktop.call('session-ended', '')
  expect(proc.kill).toHaveBeenCalledOnce()
  expect(desktop.devices.networkUserId).toBe(1)
  await desktop.call('resume')
  const resumed = vi.mocked(spawn).mock.results[1].value
  auth.user.id = 2
  await expect(desktop.call('desktop')).rejects.toThrow('NETWORK_FORBIDDEN')
  expect(resumed.kill).toHaveBeenCalledOnce()
  await desktop.call('resume')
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

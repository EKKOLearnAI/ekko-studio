import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { labelDeviceWindow } from '../../packages/desktop/src/main/device-window-activation'
import { DesktopRemoteDevices } from '../../packages/desktop/src/main/remote-devices'

vi.mock('../../packages/desktop/src/main/paths', () => ({ webUiHome: vi.fn() }))

function fixture(onTestFinished: (fn: () => void) => void, activeServerUrl: string | null = null) {
  const home = mkdtempSync(join(tmpdir(), 'studio-window-test-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const file = join(home, 'desktop-remote-server.json')
  const devices = [
    { id: 'slow', name: 'Office', serverUrl: 'https://office.example' },
    { id: 'fast', name: 'Home', serverUrl: 'https://home.example' },
  ]
  const settings = JSON.stringify({ serverUrl: activeServerUrl, devices })
  writeFileSync(file, settings)
  const checkReady = vi.fn(async (_url: string) => {})
  const focusInstance = vi.fn(async (_url: string | null) => false)
  const openInstance = vi.fn(async (_url: string | null) => {})
  const reload = () => new DesktopRemoteDevices({ home, activeServerUrl, checkReady, focusInstance, openInstance })
  const manager = reload()
  return { manager, reload, home, devices, file, settings, checkReady, focusInstance, openInstance }
}

it('opens different devices concurrently, deduplicating only the pending target', async ({ onTestFinished }) => {
  const { manager, devices, file, settings, checkReady, openInstance } = fixture(onTestFinished)
  let finish!: () => void
  const slow = new Promise<void>(resolve => { finish = resolve })
  checkReady.mockImplementationOnce(() => slow)
  const first = manager.openInNewInstance('slow')
  const same = manager.openInNewInstance('slow')
  await manager.openInNewInstance('fast')
  expect(manager.openingIds).toEqual(['slow'])
  expect(() => manager.remove('slow')).toThrow('REMOTE_DEVICE_BUSY')
  expect(openInstance).toHaveBeenCalledWith(devices[1].serverUrl, devices)
  finish()
  await Promise.all([first, same])
  expect(checkReady).toHaveBeenCalledTimes(2)
  expect(openInstance.mock.calls.map(call => call[0])).toEqual([devices[1].serverUrl, devices[0].serverUrl])
  expect(manager.openingIds).toEqual([])
  expect(manager.state().activeServerUrl).toBeNull()
  expect(readFileSync(file, 'utf8')).toBe(settings)
})

it('focuses running devices and opens the local Studio without rewriting legacy startup settings', async ({ onTestFinished }) => {
  const { manager, devices, file, settings, checkReady, focusInstance, openInstance } = fixture(onTestFinished, 'https://legacy.example')
  const start = manager.state()
  expect(start.devices.at(-1)?.serverUrl).toBe('https://legacy.example')
  focusInstance.mockResolvedValueOnce(true)
  await manager.openInNewInstance('fast')
  expect(focusInstance).toHaveBeenCalledWith(devices[1].serverUrl)
  await manager.openInNewInstance(null)
  await manager.openInNewInstance(start.activeDeviceId)
  expect(checkReady).not.toHaveBeenCalled()
  expect(openInstance).toHaveBeenCalledExactlyOnceWith(null, start.devices)
  expect(manager.state()).toEqual(start)
  expect(readFileSync(file, 'utf8')).toBe(settings)
})

it('rejects unsaved targets and releases only the failed request for retry', async ({ onTestFinished }) => {
  const { manager, checkReady, openInstance } = fixture(onTestFinished)
  await expect(manager.openInNewInstance('https://unknown.example')).rejects.toThrow('REMOTE_DEVICE_NOT_FOUND')
  checkReady.mockRejectedValueOnce(Error('offline'))
  await expect(manager.openInNewInstance('fast')).rejects.toThrow('REMOTE_DEVICE_UNREACHABLE')
  expect(manager.openingIds).toEqual([])
  expect(openInstance).not.toHaveBeenCalled()
  await manager.openInNewInstance('fast')
  expect(openInstance).toHaveBeenCalledTimes(1)
})

it('keeps the device name visible when a page changes its title', () => {
  const window = Object.assign(new EventEmitter(), { setTitle: vi.fn() })
  labelDeviceWindow(window as never, 'Office')
  expect(window.setTitle).toHaveBeenCalledWith('Office · Ekko Studio')
  const event = { preventDefault: vi.fn() }
  window.emit('page-title-updated', event, 'Session')
  expect(event.preventDefault).toHaveBeenCalledOnce()
  expect(window.setTitle).toHaveBeenLastCalledWith('Office · Session')
  labelDeviceWindow(window as never, '新名字')
  expect(window.listenerCount('page-title-updated')).toBe(1)
  expect(window.setTitle).toHaveBeenLastCalledWith('新名字 · Session')
  window.emit('page-title-updated', event, 'Chat')
  expect(window.setTitle).toHaveBeenLastCalledWith('新名字 · Chat')
})

it('persists manual and local names without changing the active URL or identity', ({ onTestFinished }) => {
  const { manager, devices, reload, file } = fixture(onTestFinished, 'https://office.example')
  manager.rename('slow', '  工作室  ')
  manager.rename(null, '小主机')
  expect(reload().state()).toEqual({
    devices: [{ ...devices[0], name: '工作室' }, devices[1]],
    localName: '小主机', activeServerUrl: devices[0].serverUrl, activeDeviceId: 'slow',
  })
  const before = readFileSync(file, 'utf8')
  for (const name of ['  ', 'X'.repeat(81), 'a\nb', null, 1]) {
    expect(() => manager.rename('slow', name)).toThrow('REMOTE_DEVICE_INVALID_NAME')
  }
  expect(() => manager.rename('missing', 'Office')).toThrow('REMOTE_DEVICE_NOT_FOUND')
  expect(readFileSync(file, 'utf8')).toBe(before)
})

it('keeps aliases by stable node ID across address changes, removal of a merged entry and restart', ({ onTestFinished }) => {
  const { manager, reload } = fixture(onTestFinished)
  const peer = { id: 'peer1', ip: '100.70.80.90', name: 'Laptop' }
  const saved = manager.add({ name: 'Notebook', serverUrl: 'http://100.70.80.90:8748' }).devices.at(-1)!
  expect(manager.peerName(peer)).toBe('Notebook')
  expect(() => manager.renamePeer(peer, 'Wrong', 'fast')).toThrow('REMOTE_DEVICE_NOT_FOUND')
  expect(() => manager.renamePeer(peer, ' ', saved.id)).toThrow('REMOTE_DEVICE_INVALID_NAME')
  manager.renamePeer(peer, '  出差电脑 ', saved.id)
  expect(reload().state().devices.at(-1)).toEqual({ ...saved, name: '出差电脑' })
  manager.remove(saved.id)
  const again = reload()
  expect(again.peerName({ ...peer, ip: '100.70.80.91' })).toBe('出差电脑')
  expect(again.peerName({ ...peer, id: 'peer2' })).toBe('Laptop')
  again.renamePeer(peer, 'Office')
  expect(reload().peerName(peer)).toBe('Office')
  expect(reload().state().devices).toHaveLength(2)
})

it('updates a running manual instance from its owner without sharing child edits with the owner', async ({ onTestFinished }) => {
  const owner = fixture(onTestFinished)
  const child = fixture(onTestFinished, 'https://office.example')
  owner.manager.rename('slow', 'Mac')
  const stop = child.manager.followActiveName(owner.home)
  onTestFinished(stop)
  expect(child.manager.state().devices[0].name).toBe('Mac')
  owner.manager.rename('slow', 'Mac Pro')
  await vi.waitFor(() => expect(child.manager.state().devices[0].name).toBe('Mac Pro'), { timeout: 4000 })
  child.manager.rename('slow', 'Local')
  expect(owner.reload().state().devices[0].name).toBe('Mac Pro')
})

it('does not infer VNC permission from a saved network user and clears it independently', ({ onTestFinished }) => {
  const { manager, reload, file } = fixture(onTestFinished)
  manager.networkUserId = 1
  expect(reload().vncUserId).toBeUndefined()
  manager.vncUserId = 1
  expect(reload().vncUserId).toBe(1)
  expect(manager.state()).not.toHaveProperty('vncUserId')
  manager.vncUserId = undefined
  expect(reload().networkUserId).toBe(1)
  expect(reload().vncUserId).toBeUndefined()
  expect(readFileSync(file, 'utf8')).not.toContain('vncUserId')
})

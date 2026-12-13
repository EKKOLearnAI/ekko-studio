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
  const manager = new DesktopRemoteDevices({ home, activeServerUrl, checkReady, focusInstance, openInstance })
  return { manager, devices, file, settings, checkReady, focusInstance, openInstance }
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
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { DesktopRemoteDevices } from '../../packages/desktop/src/main/remote-devices'
import { remoteServerUrlFromSettings } from '../../packages/desktop/src/main/remote-server'
import { deviceInstanceLaunch } from '../../packages/desktop/src/main/device-instance'

vi.mock('../../packages/desktop/src/main/paths', () => ({ webUiHome: vi.fn() }))

it('opens URL devices concurrently, reuses a live owner and never repoints the source on success or failure', async () => {
  const home = mkdtempSync(join(tmpdir(), 'device-windows-'))
  try {
    const first = 'https://a.example.test'
    const second = 'https://b.example.test'
    let ready!: () => void
    const pending = new Promise<void>(resolve => { ready = resolve })
    const checkReady = vi.fn(async (url: string) => { if (url === first) await pending })
    const openInstance = vi.fn(async () => {})
    const focusInstance = vi.fn(async () => false)
    const controller = new DesktopRemoteDevices({ home, activeServerUrl: null, checkReady, openInstance, focusInstance })
    controller.add({ name: 'A', serverUrl: first })
    const initial = controller.add({ name: 'B', serverUrl: second })
    const [a, b] = initial.devices
    const opening = controller.openInNewInstance(a!.id)
    await controller.openInNewInstance(a!.id)
    await controller.openInNewInstance(b!.id)
    expect(openInstance).toHaveBeenCalledWith(second, initial.devices)
    expect(() => controller.remove(a!.id)).toThrow('REMOTE_DEVICE_BUSY')
    ready()
    await opening
    expect(openInstance).toHaveBeenCalledWith(first, initial.devices)
    focusInstance.mockResolvedValueOnce(true)
    await controller.openInNewInstance(a!.id)
    expect(checkReady).toHaveBeenCalledTimes(2)
    expect(openInstance).toHaveBeenCalledTimes(2)
    checkReady.mockRejectedValueOnce(new Error('offline'))
    await expect(controller.openInNewInstance(b!.id)).rejects.toThrow('REMOTE_DEVICE_UNREACHABLE')
    expect(controller.state()).toEqual(initial)
    expect(remoteServerUrlFromSettings(home)).toBeNull()
    const launch = (serverUrl: string) => deviceInstanceLaunch({
      home, userData: home, serverUrl, devices: initial.devices, env: {}, argv: [], packaged: true,
    })
    expect(launch(first).userData).not.toBe(launch(second).userData)
    expect(launch(first).env.EKKO_STUDIO_DESKTOP_SERVER_URL).toBe(first)
    expect(launch(second).env.EKKO_STUDIO_DESKTOP_SERVER_URL).toBe(second)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

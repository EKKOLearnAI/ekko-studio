import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NativeDeviceSwitcher as NativeDeviceSwitcherInstance } from '../../packages/desktop/src/main/native-device-switcher'
import type { DesktopRemoteDevices } from '../../packages/desktop/src/main/remote-devices'

const { handlers, windows } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  windows: [] as Array<{ webContents: unknown; isDestroyed(): boolean }>,
}))

function mockElectron() {

  class Contents extends EventEmitter {
    mainFrame = { url: '' }
    session = { setPermissionRequestHandler: vi.fn() }
    send = vi.fn()
    setWindowOpenHandler = vi.fn()
    isDestroyed() { return false }
    async loadURL(url: string) { this.mainFrame.url = url }
    close() {}
  }

  class Window extends EventEmitter {
    webContents = new Contents()
    destroyed = false
    show = vi.fn()
    hide = vi.fn()
    focus = vi.fn()
    setTitle() {}
    isDestroyed() { return this.destroyed }
    close() { this.destroy() }
    isVisible() { return !this.destroyed }
    destroy() {
      this.destroyed = true
      this.emit('closed')
    }
    constructor() {
      super()
      windows.push(this)
    }
  }

  return {
    BrowserWindow: Window,
    app: { getLocale: () => 'en' },
    WebContentsView: class {
      webContents = new Contents()
      setBackgroundColor() {}
      setVisible() {}
      setBounds() {}
    },
    ipcMain: {
      handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, handler),
      removeHandler: (channel: string) => handlers.delete(channel),
    },
  }
}

const requireFromDesktop = createRequire(new URL('../../packages/desktop/package.json', import.meta.url))
let electronModule = 'electron'
try { electronModule = requireFromDesktop.resolve('electron') } catch { /* Desktop dependencies are optional for unit tests. */ }
vi.doMock(electronModule, mockElectron)
const { NativeDeviceSwitcher } = await import('../../packages/desktop/src/main/native-device-switcher')

let switcher: NativeDeviceSwitcherInstance | undefined
afterEach(() => { switcher?.dispose(); windows.length = 0 })

function invoke(name: string, sender: unknown, ...args: unknown[]) {
  return handlers.get('studio-native-devices:' + name)!({
    sender,
    senderFrame: (sender as { mainFrame: unknown }).mainFrame,
  }, ...args)
}

function setup(devices: Partial<DesktopRemoteDevices>) {
  const host = Object.assign(new EventEmitter(), {
    webContents: new EventEmitter(),
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    getContentSize: () => [960, 800],
    isDestroyed: () => false,
  })
  const backend = {
    state: () => ({ devices: [{ id: 'remote', name: 'Example', serverUrl: 'https://example.invalid' }], activeDeviceId: null, activeServerUrl: null }),
    openingIds: [],
    ...devices,
  } as unknown as DesktopRemoteDevices
  const ui = switcher = new NativeDeviceSwitcher(host as never, () => backend, 'darwin')
  const toolbar = ui.view.webContents
  const state = () => invoke('state', toolbar) as { opening: string[]; operation: { token: string; error: string | null } | null }
  return { toolbar, state }
}

describe('native Studio windows', () => {
  it('opens directly from the toolbar or manager and keeps the other devices available', async () => {
    let finish!: () => void
    const slow = new Promise<void>(resolve => { finish = resolve })
    const openInNewInstance = vi.fn((id: unknown) => id === 'remote' ? slow : Promise.resolve())
    const { toolbar, state } = setup({ openInNewInstance })
    const pending = invoke('open', toolbar, 'remote')
    expect(windows).toHaveLength(0)
    expect(state().operation).toBeNull()
    invoke('manage', toolbar)
    await invoke('open', windows[0].webContents, null)
    expect(openInNewInstance.mock.calls).toEqual([['remote'], [null]])
    expect(windows).toHaveLength(1)
    finish()
    await pending
    expect(state().operation).toBeNull()
  })

  it('keeps a failed open retryable without spawning a confirmation window', async () => {
    const openInNewInstance = vi.fn().mockRejectedValueOnce(Error('REMOTE_DEVICE_UNREACHABLE')).mockResolvedValue(undefined)
    const { toolbar, state } = setup({ openInNewInstance })
    invoke('manage', toolbar)
    const manager = windows[0].webContents
    await expect(invoke('open', manager, 'remote')).rejects.toThrow('REMOTE_DEVICE_UNREACHABLE')
    await invoke('open', manager, 'remote')
    expect(openInNewInstance).toHaveBeenCalledTimes(2)
    expect(state().operation).toBeNull()
    expect(windows).toHaveLength(1)
  })

  it('still requires the correct local confirmation window and token for deletion', async () => {
    const remove = vi.fn()
    const { toolbar, state } = setup({ remove })
    invoke('manage', toolbar)
    const manager = windows[0].webContents
    invoke('remove', manager, 'remote')
    const action = windows[1]
    const token = state().operation!.token
    expect(() => invoke('confirm', manager, token)).toThrow()
    expect(() => invoke('confirm', action.webContents, 'wrong')).toThrow()
    await expect(invoke('open', action.webContents, 'remote')).rejects.toThrow()
    expect(remove).not.toHaveBeenCalled()
    invoke('confirm', action.webContents, token)
    expect(remove).toHaveBeenCalledWith('remote')
    expect(action.isDestroyed()).toBe(true)
    expect(state().operation).toBeNull()
  })
})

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
    close() { /* Simulate a hidden modal whose close request emits no event. */ }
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
    setProgressBar: vi.fn(),
    isDestroyed: () => false,
  })
  const backend = {
    state: () => ({ devices: [{ id: 'remote', name: 'Example', serverUrl: 'https://example.invalid' }], activeDeviceId: null, activeServerUrl: null }),
    ...devices,
  } as unknown as DesktopRemoteDevices
  const ui = switcher = new NativeDeviceSwitcher(host as never, () => backend, 'darwin')
  const toolbar = ui.view.webContents
  invoke('switch', toolbar, 'remote')
  const action = windows[0]
  const state = () => invoke('state', toolbar) as { busy: boolean; operation: { token: string; stage: string } | null }
  const confirm = (mode: 'new' | 'current') => invoke('confirm', action.webContents, state().operation!.token, mode)
  return { host, toolbar, action, state, confirm }
}

describe('native device switching', () => {
  it.each(['new', 'current'] as const)('restores the source toolbar after a successful %s window handoff', async (mode) => {
    const openInNewInstance = vi.fn(async () => {})
    const switchTo = vi.fn(async () => 'focused' as const)
    const { host, toolbar, state, confirm, action } = setup({ openInNewInstance, switchTo })
    let published: { busy: boolean; stage: string | null } | undefined
    vi.mocked(toolbar.send).mockImplementation(() => {
      const snapshot = state()
      published = { busy: snapshot.busy, stage: snapshot.operation?.stage ?? null }
    })

    const completion = confirm(mode)
    expect(state().busy).toBe(true)
    await completion

    expect(mode === 'new' ? openInNewInstance : switchTo).toHaveBeenCalledWith('remote')
    expect(published).toEqual({ busy: false, stage: null })
    expect(state().operation).toBeNull()
    expect(host.setProgressBar).toHaveBeenLastCalledWith(-1)
    expect(action.isDestroyed()).toBe(true)
    invoke('switch', toolbar, 'remote')
    expect(windows).toHaveLength(2)
  })

  it('keeps the switch pending when the source window is restarting', async () => {
    const { confirm, state, action } = setup({ switchTo: vi.fn(async () => {}) })
    await confirm('current')
    expect(state()).toMatchObject({ busy: true, operation: { stage: 'restarting' } })
    expect(action.isDestroyed()).toBe(false)
  })

  it('keeps the modal and error available for a retry when opening fails', async () => {
    const { confirm, state, action } = setup({
      openInNewInstance: vi.fn(async () => { throw new Error('REMOTE_DEVICE_FAILED') }),
    })
    await confirm('new')
    expect(state()).toMatchObject({ busy: false, operation: { stage: 'error' } })
    expect(action.isDestroyed()).toBe(false)
  })
})

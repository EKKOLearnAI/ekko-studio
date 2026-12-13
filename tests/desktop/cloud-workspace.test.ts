import { expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { getStaticCacheControl } from '../../packages/server/src/modules/studio/middleware/static-cache'

const notifications: EventEmitter[] = []
const requireFromDesktop = createRequire(new URL('../../packages/desktop/package.json', import.meta.url))
let electronModule = 'electron'
try { electronModule = requireFromDesktop.resolve('electron') } catch { /* Optional in CI. */ }
vi.doMock(electronModule, () => {
  return { app: {}, session: {}, Notification: class extends EventEmitter {
    static isSupported() { return true }
    show() { notifications.push(this) }
    close() {}
  } }
})
const { workspaceWindows } = await import('../../packages/desktop/src/main/cloud-workspace-windows')
const { cloudSessionPath } = await import('../../packages/desktop/src/main/desktop-device-storage')
const { workspaceAsset } = await import('../../packages/desktop/src/main/cloud-workspace')

it('opens notifications only in the original live view and never reuses a stale jump after a switch', () => {
  const child = { send: vi.fn(), isDestroyed: () => false, focus: vi.fn() }
  const parent = { webContents: child, isDestroyed: () => false, isFocused: () => false, isMinimized: () => false,
    show: vi.fn(), focus: vi.fn() }
  const windows = workspaceWindows(parent as unknown as Electron.BrowserWindow,
    { machineId: 'A', connectionId: 'pair', localUserId: 1, userId: 2, profile: 'main' }, () => true)
  const command = { kind: 'notify', generation: 'a', sessionId: 'same', text: 'ready' } as Parameters<typeof windows.action>[0]
  windows.update({ type: 'connected', generation: 'a' })
  expect(windows.action(command)).toBe(true)
  notifications[0]!.emit('click')
  expect(child.send).toHaveBeenCalledWith('cloud-workspace:update', { type: 'jump', generation: 'a', sessionId: 'same' })
  windows.action(command)
  windows.update({ type: 'connected', generation: 'b' })
  expect(windows.action(command)).toBe(false)
  notifications[1]!.emit('click')
  windows.action({ ...command, generation: 'b' })
  windows.dispose()
  notifications[2]!.emit('click')
  expect(child.send).toHaveBeenCalledTimes(1)
  expect(parent.focus).toHaveBeenCalledTimes(1)
})

it('partitions storage by device, pairing, both users and Profile, independently of the label and port', () => {
  const identity = { machineId: 'A', connectionId: 'pair', localUserId: 1, userId: 2, profile: 'main' }
  const path = cloudSessionPath('root', identity)
  const renamed = { ...identity, name: 'New name', port: 9090 }
  expect(cloudSessionPath('root', renamed)).toBe(path)
  for (const other of [{ machineId: 'B' }, { connectionId: 'new' }, { localUserId: 4 }, { userId: 5 }, { profile: 'other' }]) {
    expect(cloudSessionPath('root', { ...identity, ...other })).not.toBe(path)
  }
  expect(() => cloudSessionPath('root', { ...identity, localUserId: 0 })).toThrow()
})

it('revalidates the local entry, caches versioned resources and rejects local APIs, sockets and remote content', () => {
  for (const path of ['/cloud-chat.html', '/assets/js/app-hash.js', '/fonts/font.ttf']) {
    expect(workspaceAsset('https://workspace.invalid' + path)).toBe(path)
  }
  for (const url of ['https://other.invalid/cloud-chat.html', 'https://workspace.invalid/api/studio/sessions',
    'https://workspace.invalid/assets/%2e%2e/api/studio/sessions', 'https://workspace.invalid/index.html',
    'wss://workspace.invalid/socket.io/', 'http://localhost:8748/api/auth/me']) {
    expect(workspaceAsset(url)).toBeNull()
  }
  expect(getStaticCacheControl('cloud-chat.html')).toBe('no-cache')
  expect(getStaticCacheControl('assets/js/app-hash.js')).toContain('immutable')
})

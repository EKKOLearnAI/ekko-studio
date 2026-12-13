import { app, BrowserWindow, ipcMain, shell, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { activateDeviceWindow, labelDeviceWindow } from './device-window-activation'
import { StudioNetwork } from './studio-network'
import { isTrustedDesktopAppUrl } from './window-open-policy'

interface Context {
  contents: WebContents | null
  localURL: string | null
}

// A private Studio is a web origin, never a privileged desktop renderer.
// No preload, local login storage, shared cookies, or desktop IPC capabilities.
function createPeerWindow(url: string, key: string): BrowserWindow {
  const window = new BrowserWindow({
    width: 1200, height: 840, show: false, title: 'Ekko Studio',
    webPreferences: {
      partition: 'studio-network-' + randomUUID(), sandbox: true,
      contextIsolation: true, nodeIntegration: false, webSecurity: true,
    },
  })
  const contents = window.webContents
  const session = contents.session
  session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  session.setPermissionCheckHandler(() => false)
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const restrictNavigation = (event: { url: string; preventDefault(): void }) => {
    if (!isTrustedDesktopAppUrl(event.url, url)) event.preventDefault()
  }
  contents.on('will-navigate', restrictNavigation)
  contents.on('will-redirect', restrictNavigation)
  const expected = new URL(url)
  session.webRequest.onBeforeSendHeaders((details, callback) => {
    const target = new URL(details.url)
    // Redirects and subresources must never carry the bridge capability off-origin.
    for (const name of Object.keys(details.requestHeaders)) {
      if (name.toLowerCase() === 'x-ekko-window') delete details.requestHeaders[name]
    }
    if ((target.protocol === 'http:' || target.protocol === 'ws:') && target.host === expected.host) {
      details.requestHeaders['X-Ekko-Window'] = key
    }
    callback({ requestHeaders: details.requestHeaders })
  })
  window.once('closed', () => session.webRequest.onBeforeSendHeaders(null))
  return window
}

export function registerStudioNetwork(home: string, context: () => Context) {
  const windows = new Map<string, BrowserWindow>()
  const opening = new Set<string>()
  const binary = join(app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources'),
    process.platform === 'win32' ? 'studio-network.exe' : 'studio-network')
  let generation = 0
  const network = new StudioNetwork(binary, home, () => {
    generation++
    for (const window of windows.values()) if (!window.isDestroyed()) window.destroy()
    windows.clear()
  })

  function localOrigin(event: IpcMainInvokeEvent) {
    const { contents, localURL } = context()
    if (!contents || !localURL || event.sender !== contents || event.senderFrame !== contents.mainFrame
      || !isTrustedDesktopAppUrl(event.senderFrame.url, localURL)
      || !/^http:\/\/127\.0\.0\.1:\d+$/.test(localURL)) throw new Error('NETWORK_FORBIDDEN')
    return localURL
  }

  ipcMain.handle('hermes-desktop:studio-network', async (event, op: unknown, token: unknown, peer: unknown) => {
    const origin = localOrigin(event)
    const current = generation
    if (typeof token !== 'string' || !token || token.length > 8192) throw new Error('NETWORK_FORBIDDEN')
    const response = await fetch(origin + (op === 'start' ? '/api/auth/private-network' : '/api/auth/me'), {
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000),
      headers: { Authorization: 'Bearer ' + token },
    })
    if (!response.ok) throw new Error('NETWORK_FORBIDDEN')
    const auth = await response.json() as { user?: {role?: string}; ready?: boolean }
    if (current !== generation || origin !== localOrigin(event) || auth.user?.role !== 'super_admin') {
      throw new Error('NETWORK_FORBIDDEN')
    }
    if (op === 'stop') network.stop()
    if (op === 'start') {
      if (!auth.ready) throw new Error('NETWORK_PASSWORD')
      network.start(Number(new URL(origin).port))
    }
    if (op === 'login') return network.state(url => shell.openExternal(url))
    if (op !== 'open') return network.state()

    if (typeof peer !== 'string' || !peer || peer.length > 128) throw new Error('NETWORK_UNAVAILABLE')
    const existing = windows.get(peer)
    if (existing && !existing.isDestroyed()) {
      activateDeviceWindow(existing)
      return
    }
    if (opening.has(peer)) return
    opening.add(peer)
    try {
      const device = (await network.state()).peers.find(item => item.id === peer)
      if (!device?.online || current !== generation) throw new Error('NETWORK_UNAVAILABLE')
      const { url, key } = await network.open(peer)
      const ready = await fetch(url + '/health/ready', {
        headers: { 'X-Ekko-Window': key }, redirect: 'error', signal: AbortSignal.timeout(15_000),
      })
      if (!ready.ok || (await ready.json() as { status?: string }).status !== 'ready'
        || current !== generation || origin !== localOrigin(event)) throw new Error('NETWORK_UNAVAILABLE')
      const window = createPeerWindow(url, key)
      labelDeviceWindow(window, device.name || device.ip)
      windows.set(peer, window)
      window.once('closed', () => {
        if (windows.get(peer) !== window) return
        windows.delete(peer)
        if (current === generation) network.release(peer)
      })
      try {
        await window.loadURL(url)
        if (!window.isDestroyed()) window.show()
      } catch (error) {
        if (!window.isDestroyed()) window.destroy()
        throw error
      }
    } catch {
      if (current === generation && !windows.has(peer)) network.release(peer)
      throw new Error('NETWORK_UNAVAILABLE')
    } finally {
      opening.delete(peer)
    }
  })
  return network
}

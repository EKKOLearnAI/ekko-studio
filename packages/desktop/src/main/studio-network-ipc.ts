import { app, BrowserWindow, ipcMain, MessageChannelMain, powerMonitor, shell, safeStorage, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { activateDeviceWindow, labelDeviceWindow } from './device-window-activation'
import type { DesktopRemoteDevices } from './remote-devices'
import { controlProxies, StudioNetwork, type StudioNetworkState } from './studio-network'
import { isTrustedDesktopAppUrl } from './window-open-policy'
import { bindPeerLogin, peerIdentity, PeerLogins } from './peer-login'
import { connectViewer, DesktopHost, type DesktopPeer } from './desktop-link'
import { desktopWindow } from './desktop-window'
import { installVncService, macSharingSettings, vncServiceAvailable } from './vnc-service'
import { defaultWebuiDir } from './paths'
import type { WebSocket } from 'ws'

interface Context {
  contents: WebContents | null
  localURL: string | null
}

// A private Studio is a web origin, never a privileged desktop renderer.
// Its isolated storage preload has no exposed API and can only sync this peer's session.
function createPeerWindow(url: string, key: string): BrowserWindow {
  const window = new BrowserWindow({
    width: 1200, height: 840, show: false, title: 'Ekko Studio',
    webPreferences: {
      preload: join(__dirname, '../preload/peer-login.js'),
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

export function registerStudioNetwork(home: string, context: () => Context, devices: () => DesktopRemoteDevices) {
  const windows = new Map<string, { window: BrowserWindow; peer: DesktopPeer; reset: () => void }>()
  const opening = new Map<string, AbortController>()
  const logins = new PeerLogins(home, safeStorage)
  let host: DesktopHost | undefined
  let viewer: { id: string; ws?: WebSocket; window?: BrowserWindow } | undefined
  const waiting = new Map<string, (token: string) => void>()
  const binary = join(app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources'),
    process.platform === 'win32' ? 'studio-network.exe' : 'studio-network')
  let owner: number | undefined
  let generation = 0
  const network = new StudioNetwork(binary, home, () => {
    generation++
    owner = undefined
    host?.stop()
    host = undefined
    viewer?.ws?.terminate()
    viewer = undefined
    for (const request of opening.values()) request.abort()
    for (const finish of waiting.values()) finish('')
    for (const { window } of windows.values()) if (!window.isDestroyed()) window.destroy()
    windows.clear()
  })

  const vncEnabled = () => !!owner && devices().vncUserId === owner
  function publish(origin: string) {
    if (host || !context().contents?.ipc) return
    const ready = () => {
      const current = context()
      // An opted-in system VNC service owns the desktop across lock changes.
      return (vncEnabled() || process.platform === 'win32' || powerMonitor.getSystemIdleState(1) !== 'locked')
        && current.localURL === origin && !!current.contents && !current.contents.isDestroyed()
        && isTrustedDesktopAppUrl(current.contents.getURL(), origin)
    }
    const instance = host = new DesktopHost(network, origin, ready, (ws, peer, revalidate) => {
      desktopWindow(ws, devices().peerName(peer), peer.ip, true, undefined, revalidate,
        vncEnabled() ? async (port, signal) => vncEnabled() && await vncServiceAvailable(port, signal) && vncEnabled() : undefined)
    })
    void instance.start(defaultWebuiDir()).catch(() => {
      instance.stop()
      if (host === instance) host = undefined
    })
  }

  async function view(peer: DesktopPeer, token: string) {
    if (viewer) {
      if (viewer.id === peer.id && viewer.window) return activateDeviceWindow(viewer.window)
      throw new Error('DESKTOP_BUSY')
    }
    const active: { id: string; ws?: WebSocket; window?: BrowserWindow } = { id: peer.id }
    viewer = active
    const done = () => {
      if (viewer !== active) return
      viewer = undefined
      network.endView()
    }
    try {
      const link = await network.open(peer.id, 'view')
      if (viewer !== active) throw new Error('NETWORK_OFF')
      const ws = await connectViewer(defaultWebuiDir(), link, token)
      if (viewer !== active || ws.readyState !== ws.OPEN) {
        ws.terminate()
        throw new Error('NETWORK_OFF')
      }
      active.ws = ws
      ws.once('close', done)
      active.window = desktopWindow(ws, devices().peerName(peer), peer.ip, false)
    } catch {
      active.ws?.terminate()
      done()
      throw new Error('DESKTOP_UNAVAILABLE')
    }
  }

  function cancelPeer(id: string) {
    opening.get(id)?.abort()
    waiting.get(id)?.('')
    if (viewer?.id !== id) return
    const active = viewer
    viewer = undefined
    active.ws?.terminate()
    network.endView()
  }

  function disconnect() {
    network.stop()
    devices().networkUserId = undefined
  }

  function localOrigin(event: IpcMainInvokeEvent) {
    const { contents, localURL } = context()
    if (!contents || !localURL || event.sender !== contents || event.senderFrame !== contents.mainFrame
      || !isTrustedDesktopAppUrl(event.senderFrame.url, localURL)
      || !/^http:\/\/127\.0\.0\.1:\d+$/.test(localURL)) throw new Error('NETWORK_FORBIDDEN')
    return localURL
  }

  ipcMain.handle('hermes-desktop:studio-network', async (event, op: unknown, token: unknown, peer: unknown, name: unknown, savedId: unknown) => {
    const origin = localOrigin(event)
    // Only the trusted local main frame can end its own session. Keep the
    // auto-reconnect preference so the same admin can resume after signing in.
    if (op === 'session-ended') return network.stop()
    const current = generation
    if (typeof token !== 'string' || !token || token.length > 8192) throw new Error('NETWORK_FORBIDDEN')
    if (op === 'resume' && (network.running || !devices().networkUserId)) return
    const starting = op === 'start' || op === 'resume'
    const installingVnc = op === 'vnc-install' || op === 'vnc-install-local'
    const privateAccess = starting || op === 'desktop' || op === 'forget' || op === 'vnc-enable' || installingVnc
    const response = await fetch(origin + (privateAccess ? '/api/auth/private-network' : '/api/auth/me'), {
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000),
      headers: { Authorization: 'Bearer ' + token },
    })
    if (!response.ok) throw new Error('NETWORK_FORBIDDEN')
    const auth = await response.json() as { user?: { id?: number; role?: string }; ready?: boolean }
    // If the helper died during authorization, a pending disconnect must
    // still erase the preference, but must never stop a replacement node.
    const stale = current !== generation && (op !== 'stop' || network.running)
    if (stale || origin !== localOrigin(event) || auth.user?.role !== 'super_admin') {
      throw new Error('NETWORK_FORBIDDEN')
    }
    if (owner !== undefined && owner !== auth.user.id) {
      network.stop()
      throw new Error('NETWORK_FORBIDDEN')
    }
    if (op === 'desktop' && !auth.ready) throw new Error('NETWORK_PASSWORD')
    if (typeof op === 'string' && op.startsWith('vnc-')) {
      if (!installingVnc && !['vnc-state', 'vnc-enable', 'vnc-disable', 'vnc-settings'].includes(op)) throw new Error('NETWORK_FORBIDDEN')
      const userId = auth.user.id
      if (!userId || !Number.isSafeInteger(userId)) throw new Error('NETWORK_FORBIDDEN')
      if (privateAccess && !auth.ready) throw new Error('NETWORK_PASSWORD')
      const valid = () => current === generation && origin === localOrigin(event) && (owner === undefined || owner === userId)
      if (op === 'vnc-settings') {
        if (process.platform !== 'darwin') throw new Error('VNC_UNAVAILABLE')
        await shell.openExternal(macSharingSettings)
        return
      }
      if (installingVnc) await installVncService(valid, op === 'vnc-install-local')
      if (op === 'vnc-disable' && devices().vncUserId === userId) {
        devices().vncUserId = undefined
        host?.disconnectDesktop()
      }
      const available = await vncServiceAvailable()
      if (!valid()) throw new Error('NETWORK_FORBIDDEN')
      if (op === 'vnc-enable') {
        if (!available) throw new Error('VNC_UNAVAILABLE')
        if (devices().vncUserId !== userId) {
          devices().vncUserId = userId
          host?.disconnectDesktop()
        }
      }
      return { enabled: devices().vncUserId === userId, available, canInstall: process.platform === 'win32' && process.arch === 'x64' }
    }
    if (op === 'stop') disconnect()
    if (starting) {
      const userId = auth.user.id
      if (op === 'resume' && userId !== devices().networkUserId) return
      if (!auth.ready) throw new Error('NETWORK_PASSWORD')
      const proxies = await controlProxies(url => event.sender.session.resolveProxy(url))
      if (current !== generation || origin !== localOrigin(event)) throw new Error('NETWORK_FORBIDDEN')
      const remember = op === 'start' && userId ? () => {
        try { devices().networkUserId = userId }
        catch { console.warn('[desktop] could not save the private network reconnect preference') }
      } : undefined
      network.start(Number(new URL(origin).port), proxies, { resume: op === 'resume', onOnline: remember })
      owner = userId
      publish(origin)
      if (op === 'resume') return
    }
    if (op !== 'open' && op !== 'desktop' && op !== 'forget') {
      const state = await network.state(op === 'login' ? url => shell.openExternal(url) : undefined)
      if (op === 'rename') {
        const device = state.peers.find(item => item.id === peer)
        if (!device || generation !== current || origin !== localOrigin(event)) throw new Error('REMOTE_DEVICE_NOT_FOUND')
        devices().renamePeer(device, name, savedId)
      }
      const reconnect = !!auth.user.id && auth.user.id === devices().networkUserId
      return { ...state, reconnect, peers: state.peers.map(item => ({ ...item, name: devices().peerAlias(item) })) }
    }

    if (typeof peer !== 'string' || !peer || peer.length > 128) throw new Error('NETWORK_UNAVAILABLE')
    const snapshot = await network.state(undefined, peer)
    const device = snapshot.peers.find(item => item.id === peer)
    if (!device || !snapshot.self || !auth.user.id || current !== generation || origin !== localOrigin(event)) throw new Error('NETWORK_UNAVAILABLE')
    const identity = peerIdentity(auth.user.id, snapshot.self.id, peer)
    if (op === 'forget') {
      cancelPeer(peer)
      windows.get(peer)?.window.destroy()
      logins.write(identity, '')
      return
    }
    if (!device.online) throw new Error('NETWORK_UNAVAILABLE')
    const existing = windows.get(peer)?.window
    if (existing && !existing.isDestroyed() && op === 'open') {
      activateDeviceWindow(existing)
      return
    }
    if (op === 'desktop' && viewer?.id === peer && viewer.window) return activateDeviceWindow(viewer.window)
    if (opening.has(peer)) throw new Error('DESKTOP_BUSY')
    const request = new AbortController()
    const { signal } = request
    opening.set(peer, request)
    try {
      let token = await logins.read(identity)
      signal.throwIfAborted()
      if (current !== generation || origin !== localOrigin(event)) throw new Error('NETWORK_UNAVAILABLE')
      const { url, key } = await network.open(peer)
      const ready = await fetch(url + '/health/ready', {
        headers: { 'X-Ekko-Window': key }, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      })
      if (!ready.ok || (await ready.json() as { status?: string }).status !== 'ready'
        || current !== generation || origin !== localOrigin(event)) throw new Error('NETWORK_UNAVAILABLE')
      if (token) {
        const check = await fetch(url + '/api/auth/me', {
          headers: { 'X-Ekko-Window': key, Authorization: 'Bearer ' + token },
          redirect: 'error', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        })
        if ([401, 403, 404].includes(check.status)) {
          logins.write(identity, '')
          token = ''
        } else if (!check.ok) throw new Error('NETWORK_UNAVAILABLE')
        await check.body?.cancel()
      }
      if (current !== generation || origin !== localOrigin(event)) throw new Error('NETWORK_UNAVAILABLE')
      signal.throwIfAborted()
      if (op === 'desktop' && token) {
        if (!windows.has(peer)) network.release(peer)
        await view(device, token)
        return
      }
      if (existing?.isDestroyed()) throw new Error('DESKTOP_LOGIN')
      const window = existing || createPeerWindow(url, key)
      if (!existing) {
        const reset = bindPeerLogin(window.webContents, url, token, next => {
          if (current !== generation || windows.get(peer)?.window !== window) return
          void logins.write(identity, next)
          if (next) waiting.get(peer)?.(next)
          else cancelPeer(peer)
        })
        labelDeviceWindow(window, devices().peerName(device))
        windows.set(peer, { window, peer: device, reset })
        window.once('closed', () => {
          if (windows.get(peer)?.window !== window) return
          waiting.get(peer)?.('')
          windows.delete(peer)
          if (current === generation) network.release(peer)
        })
      } else if (!token) {
        windows.get(peer)?.reset()
      }
      const login = op === 'desktop' ? new Promise<string>(resolve => {
        const timer = setTimeout(() => waiting.get(peer)?.(''), 120_000)
        waiting.set(peer, value => { clearTimeout(timer); waiting.delete(peer); resolve(value) })
      }) : undefined
      try {
        if (!existing) await window.loadURL(url)
        if (!window.isDestroyed()) activateDeviceWindow(window)
      } catch (error) {
        if (!window.isDestroyed()) window.destroy()
        throw error
      }
      if (login) {
        const next = await login
        signal.throwIfAborted()
        if (!next || current !== generation || origin !== localOrigin(event)) throw new Error('DESKTOP_LOGIN')
        await view(device, next)
      }
    } catch (error) {
      waiting.get(peer)?.('')
      if (current === generation && !windows.has(peer)) network.release(peer)
      if (op === 'desktop' && error instanceof Error && error.message.startsWith('DESKTOP_')) throw error
      throw new Error('NETWORK_UNAVAILABLE')
    } finally {
      opening.delete(peer)
    }
  })
  // The toolbar has an isolated session. Ask the trusted local preload to use
  // the same authenticated IPC as the Studio panel, without sharing its token.
  async function menuRequest(op: 'state' | 'open', peer?: string): Promise<StudioNetworkState | undefined> {
    const { contents, localURL } = context()
    if (!network.running || !contents || contents.isDestroyed() || !isTrustedDesktopAppUrl(contents.getURL(), localURL)) {
      if (op === 'state') return { phase: 'off', peers: [] }
      throw new Error('NETWORK_UNAVAILABLE')
    }
    const current = generation
    const { port1, port2 } = new MessageChannelMain()
    let timer: ReturnType<typeof setTimeout>
    return new Promise<StudioNetworkState | undefined>((resolve, reject) => {
      const fail = () => reject(new Error('NETWORK_UNAVAILABLE'))
      timer = setTimeout(fail, op === 'state' ? 8000 : 45000)
      port1.once('message', ({ data }) => {
        const active = context()
        if (!data?.ok || current !== generation || active.contents !== contents || active.localURL !== localURL
          || contents.isDestroyed() || !isTrustedDesktopAppUrl(contents.getURL(), localURL)) return fail()
        resolve(data.state)
      })
      port1.once('close', fail)
      port1.start()
      contents.postMessage('hermes-desktop:studio-network-menu', { op, peer }, [port2])
    }).finally(() => {
      clearTimeout(timer)
      port1.close()
    })
  }

  return {
    menu: {
      state: () => menuRequest('state'),
      open: async (peer: string) => { await menuRequest('open', peer) },
    },
    stop: () => network.stop(),
    disconnect,
    refreshNames() {
      for (const { window, peer } of windows.values()) {
        if (!window.isDestroyed()) labelDeviceWindow(window, devices().peerName(peer))
      }
    },
  }
}

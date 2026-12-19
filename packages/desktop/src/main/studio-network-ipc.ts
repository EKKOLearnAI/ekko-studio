import { app, BrowserWindow, ipcMain, MessageChannelMain, shell, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { activateDeviceWindow, labelDeviceWindow } from './device-window-activation'
import { DeviceTerminals, type TerminalQuery } from './device-terminals'
import { readDeviceSessions, type DeviceQuery } from './device-sessions'
import type { DeviceLogins } from './device-login'
import { prepareDeviceLogin } from './device-login-handoff'
import type { DesktopRemoteDevices } from './remote-devices'
import { controlProxies, peerServerUrl, StudioNetwork, type StudioNetworkState } from './studio-network'
import { isTrustedDesktopAppUrl } from './window-open-policy'

interface Context {
  contents: WebContents | null
  localURL: string | null
}

// A private Studio is a web origin, never a privileged desktop renderer.
// Its only preload consumes a window-scoped login. No desktop bridge or shared cookies.
function createPeerWindow(url: string, key: string): BrowserWindow {
  const window = new BrowserWindow({
    width: 1200, height: 840, show: false, title: 'Ekko Studio',
    webPreferences: {
      preload: join(__dirname, '..', 'preload', 'device-login.js'),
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

export function registerStudioNetwork(home: string, context: () => Context, devices: () => DesktopRemoteDevices, logins?: DeviceLogins) {
  const windows = new Map<string, { window: BrowserWindow; peer: { id: string; ip: string; name: string } }>()
  const opening = new Set<string>()
  const binary = join(app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources'),
    process.platform === 'win32' ? 'studio-network.exe' : 'studio-network')
  let generation = 0
  let lifetime = new AbortController()
  const network = new StudioNetwork(binary, home, () => {
    generation++
    lifetime.abort()
    lifetime = new AbortController()
    for (const { window } of windows.values()) if (!window.isDestroyed()) window.destroy()
    windows.clear()
  })

  const terminals = logins && new DeviceTerminals(logins, network)
  let permissionVersion = 0
  function resetTerminals() {
    permissionVersion++
    terminals?.reset()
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

  ipcMain.handle('hermes-desktop:studio-network', async (event, op: unknown, token: unknown, peer: unknown, value: unknown, savedId: unknown) => {
    const origin = localOrigin(event)
    const current = generation
    if (op === 'reset-terminals') return resetTerminals()
    const version = permissionVersion
    if (op === 'terminal' && value === false && typeof peer === 'string') {
      permissionVersion++
      terminals?.revoke(peer)
    }
    if (typeof token !== 'string' || !token || token.length > 8192) throw new Error('NETWORK_FORBIDDEN')
    if (op === 'resume' && (network.running || !devices().networkUserId)) return
    const starting = op === 'start' || op === 'resume'
    const response = await fetch(origin + (starting ? '/api/auth/private-network' : '/api/auth/me'), {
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
      if (op === 'resume') return
    }
    if (op !== 'open') {
      const state = await network.state(op === 'login' ? url => shell.openExternal(url) : undefined)
      // A discovered peer replaces its manual alias in the device list. Never
      // leave a hidden grant in effect or transfer it to a different identity.
      const peerUrls = new Set(state.peers.map(device => peerServerUrl(device.ip)))
      if (peerUrls.size && terminals && current === generation) {
        for (const device of devices().state().devices) {
          if (peerUrls.has(device.serverUrl)) terminals.revoke('manual:' + device.id)
        }
      }
      if (op === 'rename' || op === 'save-login') {
        const device = state.peers.find(item => item.id === peer)
        if (!device || generation !== current || origin !== localOrigin(event)) throw new Error('REMOTE_DEVICE_NOT_FOUND')
        if (op === 'rename') devices().renamePeer(device, value, savedId)
        else {
          if (!logins || opening.has(device.id)) throw new Error('REMOTE_DEVICE_BUSY')
          logins.save({ peerId: device.id }, value)
        }
      }
      if (op === 'terminal' && value === true) {
        if (!auth.user.id || !terminals || version !== permissionVersion || generation !== current
          || typeof peer !== 'string' || origin !== localOrigin(event)) throw new Error('NETWORK_FORBIDDEN')
        const saved = devices().state().devices.find(d => 'manual:' + d.id === peer)
        const node = state.peers.find(d => 'peer:' + d.id === peer && d.online && !d.unreachable)
        if (saved?.hasLogin && !peerUrls.has(saved.serverUrl) && saved.serverUrl !== origin && new URL(saved.serverUrl).origin === saved.serverUrl) {
          terminals.allow(peer, auth.user.id, saved)
        } else if (node) {
          terminals.allow(peer, auth.user.id, { peerId: node.id }, lifetime.signal)
        } else throw new Error('REMOTE_DEVICE_NOT_FOUND')
      }
      const reconnect = !!auth.user.id && auth.user.id === devices().networkUserId
      return { ...state, reconnect, terminalDevices: auth.user.id ? terminals?.enabled(auth.user.id) : [], peers: state.peers.map(item => ({
        ...item, name: devices().peerAlias(item), hasLogin: logins?.has({ peerId: item.id }),
      })) }
    }

    if (typeof peer !== 'string' || !peer || peer.length > 128) throw new Error('NETWORK_UNAVAILABLE')
    const existing = windows.get(peer)?.window
    if (existing && !existing.isDestroyed()) {
      activateDeviceWindow(existing)
      return
    }
    if (opening.has(peer)) return
    opening.add(peer)
    let release: (() => void) | undefined
    try {
      const device = (await network.state(undefined, peer)).peers.find(item => item.id === peer)
      if (!device?.online || current !== generation) throw new Error('NETWORK_UNAVAILABLE')
      const bridge = await network.acquire(peer)
      release = bridge.release
      const { url, key } = bridge
      const ready = await fetch(url + '/health/ready', {
        headers: { 'X-Ekko-Window': key }, redirect: 'error', signal: AbortSignal.timeout(15_000),
      })
      if (!ready.ok || (await ready.json() as { status?: string }).status !== 'ready'
        || current !== generation || origin !== localOrigin(event)) throw new Error('NETWORK_UNAVAILABLE')
      // A released loopback port can be reused while an auth check is in flight.
      const remoteToken = await logins?.prelogin({ peerId: peer }, { url, key, signal: lifetime.signal })
      if (current !== generation || origin !== localOrigin(event)) throw new Error('NETWORK_UNAVAILABLE')
      const window = createPeerWindow(url, key)
      prepareDeviceLogin(window.webContents, url, remoteToken)
      labelDeviceWindow(window, devices().peerName(device))
      windows.set(peer, { window, peer: device })
      window.once('closed', () => {
        if (windows.get(peer)?.window !== window) return
        windows.delete(peer)
        bridge.release()
      })
      try {
        await window.loadURL(url)
        if (!window.isDestroyed()) window.show()
      } catch (error) {
        if (!window.isDestroyed()) window.destroy()
        throw error
      }
    } catch {
      release?.()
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
    resetTerminals,
    async queryDevices(query: DeviceQuery | TerminalQuery, signal: AbortSignal) {
      const { localURL } = context()
      if (!localURL || !logins) throw new Error('DEVICE_UNAVAILABLE')
      if ('scope' in query) return terminals?.request(query, signal)
      const enabled = query.action === 'list' && query.userId ? terminals?.enabled(query.userId) : undefined
      const result = await readDeviceSessions(query, devices(), logins, network, lifetime.signal, localURL, enabled)
      if (context().localURL !== localURL) throw new Error('DEVICE_UNAVAILABLE')
      return result
    },
    menu: {
      state: () => menuRequest('state'),
      open: async (peer: string) => { await menuRequest('open', peer) },
    },
    stop: () => { resetTerminals(); network.stop() },
    disconnect,
    refreshNames() {
      for (const { window, peer } of windows.values()) {
        if (!window.isDestroyed()) labelDeviceWindow(window, devices().peerName(peer))
      }
    },
  }
}

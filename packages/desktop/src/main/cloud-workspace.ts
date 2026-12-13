import { ipcMain, net, session, BrowserWindow, type WebContents } from 'electron'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { cloudSessionPath, type CloudWorkspaceIdentity } from './desktop-device-storage'
import { isTrustedDesktopAppUrl } from './window-open-policy'
import { workspaceWindows } from './cloud-workspace-windows'

// Stable origin across local server port changes. Only bundled static files can
// load here. In particular, a relative /api or Socket.IO URL must fail closed.
const origin = 'https://workspace.invalid'
const entry = origin + '/cloud-chat.html'

export function workspaceAsset(url: string): string | null {
  const parsed = new URL(url)
  if (parsed.origin !== origin || parsed.search || parsed.username || parsed.password) return null
  const path = parsed.pathname
  if (path === '/cloud-chat.html' || /^\/(assets|fonts)\/[\w./-]+$/.test(path)) return path
  return null
}

function workspaceSession(path: string, serverUrl: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const isolated = session.fromPath(path, { cache: true })
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  isolated.setPermissionCheckHandler(() => false)
  isolated.webRequest.onBeforeRequest((details, done) => {
    done({ cancel: details.method !== 'GET' || !workspaceAsset(details.url) })
  })
  if (isolated.protocol.isProtocolHandled('https')) isolated.protocol.unhandle('https')
  isolated.protocol.handle('https', async request => {
    const asset = workspaceAsset(request.url)
    if (!asset || request.method !== 'GET') return new Response(null, { status: 403 })
    return net.fetch(new URL(asset, serverUrl).href, {
      credentials: 'omit', redirect: 'error', cache: asset === '/cloud-chat.html' ? 'no-cache' : 'default',
    })
  })
  return isolated
}

type Owner = { window: BrowserWindow; serverUrl: string; home: string }
type Workspace = {
  id: string
  window: BrowserWindow
  controls: ReturnType<typeof workspaceWindows>
  ready: () => void
  dispose: () => void
}

export function registerCloudWorkspace(getLocalOwner: () => Owner | null) {
  const views = new Map<string, Workspace>()
  const bySender = new Map<WebContents, Workspace>()
  let controller: WebContents | undefined

  function authorized(sender: WebContents) {
    const owner = getLocalOwner()
    return owner && !sender.isDestroyed() && owner.window.webContents === sender
      && isTrustedDesktopAppUrl(sender.getURL(), owner.serverUrl) ? owner : null
  }

  // The controller holds the grants. Invalidate all its windows together only
  // when that renderer goes away, never when another device opens or closes.
  function watchController(sender: WebContents) {
    if (controller === sender) return
    controller = sender
    function navigation(details: Electron.WebContentsDidStartNavigationEventParams) {
      if (details.isMainFrame && !details.isSameDocument) cleanup()
    }
    function cleanup() {
      sender.removeListener('did-start-navigation', navigation)
      sender.removeListener('render-process-gone', cleanup)
      sender.removeListener('destroyed', cleanup)
      if (controller !== sender) return
      controller = undefined
      for (const view of views.values()) view.dispose()
    }
    sender.on('did-start-navigation', navigation)
    sender.once('render-process-gone', cleanup)
    sender.once('destroyed', cleanup)
  }

  ipcMain.handle('cloud-workspace:open', async (event, id: string, identity: CloudWorkspaceIdentity) => {
    const sender = event.sender
    const owner = authorized(sender)
    if (!owner || event.senderFrame !== sender.mainFrame || typeof id !== 'string' || !id || views.has(id)) {
      throw new Error('Workspace unavailable')
    }
    watchController(sender)
    const isolated = workspaceSession(cloudSessionPath(owner.home, identity), owner.serverUrl)
    const window = new BrowserWindow({
      show: false, width: 1080, height: 760, minWidth: 780, minHeight: 530,
      title: 'Ekko Studio · ' + identity.machineId.slice(-6) + ' · ' + identity.profile,
      titleBarStyle: 'hidden', autoHideMenuBar: true,
      webPreferences: {
        session: isolated, preload: join(__dirname, '..', 'preload', 'cloud-workspace.js'),
        contextIsolation: true, sandbox: true, nodeIntegration: false,
      },
    })
    const child = window.webContents
    let ready!: () => void
    const mounted = new Promise<void>(resolve => { ready = resolve })
    let opened = false
    const active = () => views.get(id)?.window === window && !!authorized(sender)
    const controls = workspaceWindows(window, identity, active)
    function dispose() {
      if (views.get(id)?.window !== window) return
      views.delete(id)
      bySender.delete(child)
      clearTimeout(timeout)
      ready()
      controls.dispose()
      if (!window.isDestroyed()) window.destroy()
      if (opened && controller === sender && authorized(sender)) {
        sender.send('cloud-workspace:command', id, { type: 'closed' })
      }
    }
    const timeout = setTimeout(dispose, 30000)
    const workspace = { id, window, controls, ready, dispose }
    views.set(id, workspace)
    bySender.set(child, workspace)
    child.setWindowOpenHandler(() => ({ action: 'deny' }))
    child.on('will-navigate', e => e.preventDefault())
    child.on('page-title-updated', e => e.preventDefault())
    child.once('render-process-gone', dispose)
    window.once('closed', dispose)
    try {
      // A successful navigation alone doesn't guarantee the chat mounted.
      await Promise.all([child.loadURL(entry), mounted])
      if (!active() || child.getURL() !== entry) throw new Error('Workspace unavailable')
      clearTimeout(timeout)
      opened = true
      controls.focus()
    } catch (err) {
      dispose()
      throw err
    }
  })

  ipcMain.on('cloud-workspace:focus', (event, id) => {
    if (authorized(event.sender) && event.senderFrame === event.sender.mainFrame) views.get(id)?.controls.focus()
  })

  ipcMain.on('cloud-workspace:update', (event, id, update) => {
    const active = views.get(id)
    if (!active || !authorized(event.sender) || event.senderFrame !== event.sender.mainFrame) return
    if (!update) active.dispose()
    else {
      active.controls.update(update)
      active.window.webContents.send('cloud-workspace:update', update)
    }
  })

  function fromWorkspace(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) {
    if (event.senderFrame !== event.sender.mainFrame || event.sender.getURL() !== entry) return
    return bySender.get(event.sender)
  }

  ipcMain.handle('cloud-workspace:desktop', (event, command) => {
    return fromWorkspace(event)?.controls.action(command) ?? false
  })

  ipcMain.on('cloud-pet:focus', event => {
    for (const view of views.values()) view.controls.focusPet(event.sender)
  })

  ipcMain.on('cloud-workspace:command', (event, command) => {
    const active = fromWorkspace(event)
    if (!active) return
    const owner = controller && authorized(controller)
    if (!owner) return active.dispose()
    if (command?.type === 'ready') active.ready()
    if (command?.type === 'devices' || command?.type === 'local') {
      if (owner.window.isMinimized()) owner.window.restore()
      owner.window.show()
      owner.window.focus()
      if (command.type === 'local') return
    }
    owner.window.webContents.send('cloud-workspace:command', active.id, command)
  })
}

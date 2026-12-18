import { BrowserWindow, desktopCapturer, powerMonitor, screen, systemPreferences } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { WebSocket } from 'ws'
import { DesktopLogin, windowsLoginAvailable, type LoginState } from './desktop-rdp'
import { DesktopVnc } from './desktop-vnc'
import { DesktopInput } from './desktop-input'
import { maxFrame } from './desktop-link'
import { shareLabels } from './desktop-share-messages'
import { defaultNativeDeviceLocale, type NativeDeviceLocale } from './native-device-messages'
import { defaultWebuiDir } from './paths'
import { screenshotEnvironment } from './screenshot-platform'

// Both sides load only our packaged document. No web page, including a peer's
// Studio window, gets a desktop IPC bridge or the underlying socket.
export function desktopWindow(ws: WebSocket, name: string, ip: string, host: boolean, locale: NativeDeviceLocale = defaultNativeDeviceLocale(),
  revalidate: () => Promise<boolean> = async () => false,
  vncAccess?: (localPort: number | undefined, signal: AbortSignal) => Promise<boolean>) {
  const labels = shareLabels(locale)
  const window = new BrowserWindow({
    title: labels.title + ' · ' + name, show: false, autoHideMenuBar: true,
    ...(host ? { width: 500, height: 76, useContentSize: true, alwaysOnTop: true, resizable: false, minimizable: false, maximizable: false }
      : { width: 1152, height: 770, minWidth: 540, minHeight: 320 }),
    webPreferences: {
      partition: 'remote-desktop-' + randomUUID(), sandbox: true, contextIsolation: true,
      nodeIntegration: false, webSecurity: true, backgroundThrottling: false,
      preload: join(__dirname, '../preload/desktop-share.js'),
    },
  })
  window.setMenu(null)
  const wc = window.webContents
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('will-navigate', e => e.preventDefault())
  wc.on('will-attach-webview', e => e.preventDefault())
  let closed = false
  let canControl = false
  let started = false
  let loaded = false
  let remoteReady = false
  let inFlight = 0
  let frameReceived = false
  let alive = true
  const windowsHost = host && process.platform === 'win32'
  let vncAware = false
  let vnc: DesktopVnc | undefined
  let lockAware = false
  let locked = false
  let generation = 0
  let input: DesktopInput | undefined
  let login: DesktopLogin | undefined
  const isLocked = () => windowsHost && powerMonitor.getSystemIdleState(1) === 'locked'
  let timeout: NodeJS.Timeout
  function armTimeout() {
    clearTimeout(timeout)
    timeout = setTimeout(() => end(true), 60_000)
  }
  armTimeout()
  const heartbeat = setInterval(() => {
    if (!alive || ws.readyState !== ws.OPEN) return end()
    alive = false
    ws.ping()
    // Windows can deliver the unlock event before the input desktop changes.
    // Reconcile missed notifications without resetting an active native login.
    if (!vncAccess && windowsHost && loaded && remoteReady && !login?.active) {
      if (isLocked()) enterLock()
      else if (locked) void onUnlock()
    }
  }, 10_000)
  ws.on('pong', () => { alive = true })

  function send(channel: string, value?: unknown) {
    if (!closed && !wc.isDestroyed()) wc.send(channel, value)
  }
  function mode(enabled: boolean) {
    if (closed || ws.readyState !== ws.OPEN) return
    canControl = enabled
    if (host) ws.send(enabled ? 'control' : 'view')
    send('share:mode', enabled)
  }
  function end(denied = false) {
    if (closed) return
    closed = true
    clearTimeout(timeout)
    clearInterval(heartbeat)
    generation++
    input?.stop()
    login?.close()
    vnc?.close()
    screen.removeListener('display-removed', displayChanged)
    screen.removeListener('display-metrics-changed', displayChanged)
    powerMonitor.removeListener('lock-screen', onLock)
    powerMonitor.removeListener('unlock-screen', onUnlock)
    powerMonitor.removeListener('suspend', stop)
    if (denied && host && ws.readyState === ws.OPEN) ws.close(4003)
    else ws.terminate()
    if (window.isDestroyed()) return
    if (host || !loaded) window.destroy()
    else {
      wc.send('share:ended', denied)
      window.setFullScreen(false)
    }
  }
  function stop() { end() }
  window.once('closed', stop)
  wc.once('render-process-gone', stop)
  ws.once('close', code => end(code === 4003))
  ws.once('error', stop)
  powerMonitor.on('suspend', stop)
  powerMonitor.on('lock-screen', onLock)
  if (windowsHost) powerMonitor.on('unlock-screen', onUnlock)

  function enterLock() {
    if (closed || locked || ws.readyState !== ws.OPEN) return
    if (host && !lockAware) return end()
    locked = true
    generation++
    clearTimeout(timeout)
    started = frameReceived = canControl = false
    inFlight = 0
    input?.stop()
    input = undefined
    const show = (state: LoginState) => send('share:login', state)
    login = new DesktopLogin(ws, host, show, stop, async () =>
      isLocked() && await revalidate() && await windowsLoginAvailable() && isLocked())
    if (host) {
      send('share:pause')
      ws.send('locked')
    }
    show('locked')
  }
  function onLock() {
    if (host && vncAccess) return
    if (!windowsHost) return stop()
    if (loaded && remoteReady) enterLock()
  }
  function displayChanged() {
    if (locked || vncAccess) return
    if (isLocked()) return onLock()
    stop()
  }
  function leaveLock() {
    login?.close()
    login = undefined
    locked = false
    generation++
    armTimeout()
    send('share:resume')
  }
  async function onUnlock() {
    if (!locked || closed || login?.active || isLocked()) return
    const attempt = generation
    if (!await revalidate().catch(() => false)) return end()
    if (closed || attempt !== generation || login?.active || isLocked()) return
    leaveLock()
    ws.send('resume')
    void startCapture()
  }

  // Select a single transport before starting capture. A configured VNC host
  // never downgrades on an old peer or a failed password challenge.
  function startVnc(windows: boolean) {
    // Keep the offer bounded if the viewer module fails to load. Once the
    // viewer requests a session, DesktopVnc owns the handshake timeout.
    armTimeout()
    vnc = new DesktopVnc(ws, host, send, state => {
      clearTimeout(timeout)
      send('share:vnc-state', state)
    }, stop,
      async (port, signal) => !!vncAccess && await revalidate() && !signal.aborted
        && await vncAccess(port, signal) && !signal.aborted && await revalidate())
    vnc.offer(windows)
  }
  async function startCapture() {
    if (closed || started || !host || !loaded || !remoteReady) return
    if (vncAccess) {
      if (!vncAware) return end(true)
      started = true
      return startVnc(windowsHost)
    }
    if (isLocked()) return enterLock()
    if (locked) return
    started = true
    const attempt = ++generation
    const current = () => !closed && generation === attempt
    try {
      const env = screenshotEnvironment()
      if (env.capture === 'unavailable') throw new Error('No display')
      const portal = env.capture === 'portal-screenshot'
      const primary = screen.getPrimaryDisplay()
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
      const source = sources.find(s => s.display_id === String(primary.id)) ||
        (sources.length === 1 && (portal || screen.getAllDisplays().length === 1) ? sources[0] : null)
      if (!current()) return
      if (isLocked()) return enterLock()
      if (!source || (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') !== 'granted')) {
        throw new Error('No screen permission')
      }
      mode(false)
      send('share:source', { id: source.id, generation: attempt })
      if (!portal && (process.platform !== 'darwin' || systemPreferences.isTrustedAccessibilityClient(false))) {
        const driver = input = new DesktopInput(() => { if (current()) mode(false) })
        try {
          await driver.start(defaultWebuiDir())
          if (current() && !isLocked()) mode(true)
        } catch { driver.stop() }
      }
    } catch { if (current()) captureFailed() }
  }

  function captureFailed() {
    if (isLocked()) enterLock()
    else end(true)
  }

  if (host) {
    screen.on('display-removed', displayChanged)
    screen.on('display-metrics-changed', displayChanged)
    wc.ipc.handle('share:frame', async (e, bytes: Uint8Array, attempt: number) => {
      if (closed || vncAccess || locked || attempt !== generation || !started || e.senderFrame !== wc.mainFrame || ws.readyState !== ws.OPEN) return false
      if (isLocked()) { enterLock(); return false }
      if (!(bytes instanceof Uint8Array) || bytes.length > maxFrame || inFlight >= 2 || ws.bufferedAmount > maxFrame) return false
      inFlight++
      frameReceived = true
      clearTimeout(timeout)
      ws.send(bytes, { binary: true })
      return true
    })
    wc.ipc.on('share:failed', (e, attempt) => {
      if (!closed && attempt === generation && e.senderFrame === wc.mainFrame) captureFailed()
    })
    ws.on('message', (data, binary) => {
      if (closed) return
      if (vnc) {
        if (binary) vnc.receive(data as Buffer)
        else void vnc.control(data.toString()).catch(stop)
        return
      }
      if (binary) return login?.active ? login.receive(data as Buffer) : end()
      const msg = data.toString()
      if (locked) {
        if (msg.startsWith('rdp-')) void login?.control(msg).catch(stop)
        return
      }
      if (msg === 'vnc-aware' && !remoteReady) {
        vncAware = true
      } else if (msg === 'lock-aware' && !remoteReady) {
        lockAware = true
      } else if (msg === 'ready') {
        remoteReady = true
        void startCapture()
      } else if (msg === 'ack') {
        inFlight = Math.max(0, inFlight - 1)
      } else if (frameReceived && canControl && window.isVisible()) {
        if (isLocked()) return enterLock()
        try { input?.enqueue(JSON.parse(msg)) } catch { end() }
      }
    })
  } else {
    wc.ipc.on('share:vnc-start', e => {
      if (!closed && e.senderFrame === wc.mainFrame) vnc?.request()
    })
    wc.ipc.on('share:vnc-reply', (e, id, bytes) => {
      if (!closed && e.senderFrame === wc.mainFrame) vnc?.reply(id, bytes)
    })
    wc.ipc.on('share:login', e => {
      if (!closed && locked && e.senderFrame === wc.mainFrame) login?.request()
    })
    wc.ipc.on('share:full', () => window.setFullScreen(!window.isFullScreen()))
    wc.ipc.on('share:ack', (_, attempt) => {
      if (locked || generation !== attempt) return
      inFlight = Math.max(0, inFlight - 1)
      if (!closed && ws.readyState === ws.OPEN) ws.send('ack')
    })
    wc.ipc.on('share:input', (e, event, attempt) => {
      if (!closed && !locked && generation === attempt && canControl && frameReceived && e.senderFrame === wc.mainFrame && ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(event))
      }
    })
    ws.on('message', (data, binary) => {
      if (closed) return
      if (vnc) {
        if (binary) vnc.receive(data as Buffer)
        else void vnc.control(data.toString()).catch(stop)
        return
      }
      if (!binary && !frameReceived && !locked && generation === 0 && ['vnc-ready', 'vnc-windows'].includes(data.toString())) {
        return startVnc(data.toString() === 'vnc-windows')
      }
      if (locked) {
        if (binary) return login?.active ? login.receive(data as Buffer) : end()
        const msg = data.toString()
        if (msg === 'resume' && !login?.active) leaveLock()
        else if (msg.startsWith('rdp-')) void login?.control(msg).catch(stop)
        return
      }
      if (binary) {
        if (++inFlight > 2) return end()
        clearTimeout(timeout)
        frameReceived = true
        send('share:image', { data, generation })
      } else if (data.toString() === 'locked') enterLock()
      else mode(data.toString() === 'control')
    })
  }
  wc.ipc.on('share:stop', () => window.destroy())
  void window.loadFile(join(__dirname, '../../remote-desktop.html')).then(() => {
    if (closed) return
    loaded = true
    send('share:init', { host, labels, name, ip, locale })
    if (host) {
      const { x, y, width } = screen.getPrimaryDisplay().workArea
      window.setPosition(x + Math.max(0, width - window.getBounds().width - 16), y + 12)
      window.showInactive()
      void startCapture()
    } else {
      window.show()
      if (ws.readyState === ws.OPEN) {
        // Legacy hosts ignore unknown messages before 'ready'.
        ws.send('vnc-aware')
        ws.send('lock-aware')
        ws.send('ready')
      }
    }
  }).catch(() => end(true))
  return window
}

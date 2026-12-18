import { BrowserWindow, desktopCapturer, powerMonitor, screen, systemPreferences } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { WebSocket } from 'ws'
import { DesktopInput } from './desktop-input'
import { maxFrame } from './desktop-link'
import { shareLabels } from './desktop-share-messages'
import { defaultNativeDeviceLocale, type NativeDeviceLocale } from './native-device-messages'
import { defaultWebuiDir } from './paths'
import { screenshotEnvironment } from './screenshot-platform'

// Both sides load only our packaged document. No web page, including a peer's
// Studio window, gets a desktop IPC bridge or the underlying socket.
export function desktopWindow(ws: WebSocket, name: string, ip: string, host: boolean, locale: NativeDeviceLocale = defaultNativeDeviceLocale()) {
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
  const input = new DesktopInput(() => mode(false))
  const heartbeat = setInterval(() => {
    if (!alive || ws.readyState !== ws.OPEN) return end()
    alive = false
    ws.ping()
  }, 10_000)
  const timeout = setTimeout(() => end(true), 60_000)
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
    input.stop()
    screen.removeListener('display-removed', stop)
    screen.removeListener('display-metrics-changed', stop)
    powerMonitor.removeListener('lock-screen', stop)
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
  powerMonitor.on('lock-screen', stop)

  async function startCapture() {
    if (closed || started || !host || !loaded || !remoteReady) return
    started = true
    try {
      const env = screenshotEnvironment()
      if (env.capture === 'unavailable') throw new Error('No display')
      const portal = env.capture === 'portal-screenshot'
      const primary = screen.getPrimaryDisplay()
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
      const source = sources.find(s => s.display_id === String(primary.id)) ||
        (sources.length === 1 && (portal || screen.getAllDisplays().length === 1) ? sources[0] : null)
      if (closed) return
      if (!source || (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') !== 'granted')) {
        throw new Error('No screen permission')
      }
      mode(false)
      send('share:source', source.id)
      if (!portal && (process.platform !== 'darwin' || systemPreferences.isTrustedAccessibilityClient(false))) {
        try {
          await input.start(defaultWebuiDir())
          mode(true)
        } catch { input.stop() }
      }
    } catch { end(true) }
  }

  if (host) {
    screen.on('display-removed', stop)
    screen.on('display-metrics-changed', stop)
    wc.ipc.handle('share:frame', async (e, bytes: Uint8Array) => {
      if (closed || !started || e.senderFrame !== wc.mainFrame || ws.readyState !== ws.OPEN) return false
      if (!(bytes instanceof Uint8Array) || bytes.length > maxFrame || inFlight >= 2 || ws.bufferedAmount > maxFrame) return false
      inFlight++
      frameReceived = true
      clearTimeout(timeout)
      ws.send(bytes, { binary: true })
      return true
    })
    wc.ipc.on('share:failed', () => end(true))
    ws.on('message', (data, binary) => {
      if (closed || binary) return end()
      const msg = data.toString()
      if (msg === 'ready') {
        remoteReady = true
        void startCapture()
      } else if (msg === 'ack') {
        inFlight = Math.max(0, inFlight - 1)
      } else if (frameReceived && canControl && window.isVisible()) {
        try { input.enqueue(JSON.parse(msg)) } catch { end() }
      }
    })
  } else {
    wc.ipc.on('share:full', () => window.setFullScreen(!window.isFullScreen()))
    wc.ipc.on('share:ack', () => {
      inFlight = Math.max(0, inFlight - 1)
      if (!closed && ws.readyState === ws.OPEN) ws.send('ack')
    })
    wc.ipc.on('share:input', (e, event) => {
      if (!closed && canControl && frameReceived && e.senderFrame === wc.mainFrame && ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(event))
      }
    })
    ws.on('message', (data, binary) => {
      if (closed) return
      if (binary) {
        if (++inFlight > 2) return end()
        clearTimeout(timeout)
        frameReceived = true
        send('share:image', data)
      } else mode(data.toString() === 'control')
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
      if (ws.readyState === ws.OPEN) ws.send('ready')
    }
  }).catch(() => end(true))
  return window
}

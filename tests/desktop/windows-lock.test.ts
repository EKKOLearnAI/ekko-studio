import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { afterEach, expect, it, vi } from 'vitest'

const power = Object.assign(new EventEmitter(), { getSystemIdleState: vi.fn() })
const screen = Object.assign(new EventEmitter(), {
  getPrimaryDisplay: () => ({ id: 1, workArea: { width: 1000, x: 0, y: 0 } }),
  getAllDisplays: () => [{}],
})
const sources = vi.fn(async () => [{ display_id: '1', id: 'primary' }])
const start = vi.fn(), stop = vi.fn(), enqueue = vi.fn()
const electron = createRequire(new URL('../../packages/desktop/package.json', import.meta.url))
let moduleId = 'electron'
try { moduleId = electron.resolve('electron') } catch { /* optional desktop package */ }
class Window extends EventEmitter {
  destroyed = false
  handlers = new Map<string, (...args: any[]) => any>()
  webContents = Object.assign(new EventEmitter(), {
    ipc: Object.assign(new EventEmitter(), {
      handle: (key: string, handler: (...args: any[]) => any) => this.handlers.set(key, handler),
    }),
    mainFrame: {}, send: vi.fn(), isDestroyed: () => this.destroyed, setWindowOpenHandler: vi.fn(),
  })
  loadFile = async () => {}
  isVisible = () => true
  isDestroyed = () => this.destroyed
  getBounds = () => ({ width: 500 })
  destroy = () => { this.destroyed = true }
  setPosition = vi.fn()
  setMenu = vi.fn()
  showInactive = vi.fn()
  show = vi.fn()
  setFullScreen = vi.fn()
}
vi.doMock(moduleId, () => ({
  app: {}, BrowserWindow: Window, screen, powerMonitor: power, desktopCapturer: { getSources: sources },
}))
vi.doMock('../../packages/desktop/src/main/desktop-input', () => ({
  DesktopInput: class { start = start; stop = stop; enqueue = enqueue },
}))
vi.doMock('../../packages/desktop/src/main/paths', () => ({ defaultWebuiDir: () => '/test' }))
const { desktopWindow } = await import('../../packages/desktop/src/main/desktop-window')
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  vi.clearAllMocks()
  vi.useRealTimers()
  power.removeAllListeners()
  screen.removeAllListeners()
})

async function open(host = true, locked = true, aware = true, access?: () => Promise<boolean>, os = 'win32') {
  Object.defineProperty(process, 'platform', { value: os, configurable: true })
  vi.useFakeTimers()
  power.getSystemIdleState.mockReturnValue(locked ? 'locked' : 'active')
  const validate = vi.fn(async () => true)
  const ws = Object.assign(new EventEmitter(), {
    send: vi.fn(), ping: () => ws.emit('pong'), terminate: vi.fn(), close: vi.fn(), readyState: 1, OPEN: 1, bufferedAmount: 0,
  })
  const window = desktopWindow(ws as any, 'peer', '100.88.0.1', host, 'en', validate, access) as unknown as Window
  const wc = window.webContents
  const message = (text: string) => ws.emit('message', Buffer.from(text), false)
  await vi.advanceTimersByTimeAsync(1)
  if (host) {
    if (aware && access) message('vnc-aware')
    if (aware) message('lock-aware')
    message('ready')
    await vi.advanceTimersByTimeAsync(1)
  }
  const frame = (generation: number) => window.handlers.get('share:frame')!({ senderFrame: wc.mainFrame }, new Uint8Array(5), generation)
  return { window, wc, ws, validate, message, frame }
}

it('waits on a locked Windows host past the capture timeout and resumes only after authorization', async () => {
  const { ws, validate, frame, wc } = await open()
  expect(ws.send).toHaveBeenCalledWith('locked')
  expect(await frame(1)).toBe(false)
  expect(sources).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(75_000)
  expect(ws.terminate).not.toHaveBeenCalled()
  expect(ws.close).not.toHaveBeenCalled()
  power.getSystemIdleState.mockReturnValue('active')
  power.emit('unlock-screen')
  await vi.advanceTimersByTimeAsync(5)
  expect(validate).toHaveBeenCalledOnce()
  expect(ws.send).toHaveBeenCalledWith('resume')
  expect(wc.send).toHaveBeenCalledWith('share:source', { id: 'primary', generation: 3 })
  expect(await frame(3)).toBe(true)
  expect(start).toHaveBeenCalledOnce()
  ws.emit('close')
  expect(power.listenerCount('unlock-screen')).toBe(0)
})

it('discards queued frames, old capture errors and input across lock cycles', async () => {
  const { ws, frame, message, wc } = await open(true, false)
  const click = JSON.stringify({ kind: 'click', x: 0, y: 0 })
  expect(await frame(1)).toBe(true)
  message(click)
  expect(enqueue).toHaveBeenCalledOnce()
  power.getSystemIdleState.mockReturnValue('locked')
  power.emit('lock-screen')
  expect(stop).toHaveBeenCalledOnce()
  expect(wc.send).toHaveBeenCalledWith('share:pause', undefined)
  screen.emit('display-metrics-changed')
  message(click)
  expect(enqueue).toHaveBeenCalledOnce()
  expect(await frame(1)).toBe(false)
  power.getSystemIdleState.mockReturnValue('active')
  power.emit('unlock-screen')
  await vi.advanceTimersByTimeAsync(50)
  wc.ipc.emit('share:failed', { senderFrame: wc.mainFrame }, 1)
  expect(ws.terminate).not.toHaveBeenCalled()
  expect(await frame(1)).toBe(false)
  expect(await frame(4)).toBe(true)
  expect(start).toHaveBeenCalledTimes(2)
  ws.emit('close')
})

it('ends on revoked authorization or a legacy viewer that cannot clear its last frame', async () => {
  const { ws, validate } = await open()
  validate.mockResolvedValue(false)
  power.getSystemIdleState.mockReturnValue('active')
  power.emit('unlock-screen')
  await vi.advanceTimersByTimeAsync(1)
  expect(ws.terminate).toHaveBeenCalledOnce()
  expect(sources).not.toHaveBeenCalled()
  const legacy = await open(true, true, false)
  expect(legacy.ws.terminate).toHaveBeenCalledOnce()
})

it('clears the viewer on lock, rejects stale input and never starts a native client from a peer offer', async () => {
  const { wc, ws, message } = await open(false, false)
  const event = { senderFrame: wc.mainFrame }
  message('control')
  ws.emit('message', Buffer.from('frame'), true)
  message('locked')
  message('rdp-offer')
  expect(wc.send).toHaveBeenCalledWith('share:login', 'locked')
  wc.ipc.emit('share:input', event, { kind: 'click' }, 0)
  wc.ipc.emit('share:login', { senderFrame: {} })
  expect(ws.send.mock.calls).toEqual([['vnc-aware'], ['lock-aware'], ['ready']])
  wc.ipc.emit('share:login', event)
  expect(ws.send).toHaveBeenLastCalledWith('rdp-request')
  message('resume')
  expect(wc.send).toHaveBeenCalledWith('share:resume', undefined)
  message('control')
  ws.emit('message', Buffer.from('frame'), true)
  wc.ipc.emit('share:input', event, { kind: 'click' }, 0)
  expect(ws.send).toHaveBeenLastCalledWith('rdp-request')
  power.emit('lock-screen')
  expect(ws.terminate).toHaveBeenCalledOnce()
})

it('reconciles a delayed Windows unlock and closes a waiting session on suspend', async () => {
  const { ws, validate } = await open()
  power.emit('unlock-screen')
  await vi.advanceTimersByTimeAsync(5)
  expect(sources).not.toHaveBeenCalled()
  power.getSystemIdleState.mockReturnValue('active')
  await vi.advanceTimersByTimeAsync(10_000)
  expect(validate).toHaveBeenCalledOnce()
  expect(sources).toHaveBeenCalledOnce()
  power.getSystemIdleState.mockReturnValue('locked')
  power.emit('lock-screen')
  power.emit('suspend')
  expect(ws.terminate).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['win32', 'darwin', 'linux'])('uses one VNC session across lock changes on %s and never downgrades', async os => {
  const access = vi.fn(async () => false)
  const { ws, message, frame, wc } = await open(true, true, true, access, os)
  expect(ws.send).toHaveBeenCalledWith(os === 'win32' ? 'vnc-windows' : 'vnc-ready')
  expect(ws.send).not.toHaveBeenCalledWith('locked')
  expect(await frame(0)).toBe(false)
  message('rdp-request')
  expect(access).not.toHaveBeenCalled()
  message('vnc-request')
  await vi.advanceTimersByTimeAsync(1)
  expect(access).toHaveBeenCalledOnce()
  expect(ws.send).toHaveBeenCalledWith('vnc-cancel')
  expect(wc.send).toHaveBeenCalledWith('share:vnc-state', 'vncFailed')
  power.getSystemIdleState.mockReturnValue('active')
  power.emit('unlock-screen')
  power.emit('lock-screen')
  await vi.advanceTimersByTimeAsync(15_000)
  expect(sources).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
  expect(ws.terminate).not.toHaveBeenCalled()
  ws.emit('close')
  expect(vi.getTimerCount()).toBe(0)
  const legacy = await open(true, false, false, access, os)
  expect(legacy.ws.close).toHaveBeenCalledWith(4003)
  expect(sources).not.toHaveBeenCalled()
})

it('closes the connection if the viewer never starts after a VNC offer', async () => {
  const { message, ws, wc } = await open(false, false)
  message('vnc-ready')
  await vi.advanceTimersByTimeAsync(60_001)
  expect(ws.terminate).toHaveBeenCalledOnce()
  expect(wc.send).toHaveBeenCalledWith('share:ended', true)
  expect(ws.send).not.toHaveBeenCalledWith('vnc-request')
})

it('only accepts VNC IPC from the local main frame during an offer', async () => {
  const { wc, ws, message } = await open(false, false)
  const event = { senderFrame: wc.mainFrame }
  wc.ipc.emit('share:vnc-start', event)
  message('vnc-ready')
  wc.ipc.emit('share:vnc-start', { senderFrame: {} })
  expect(ws.send).not.toHaveBeenCalledWith('vnc-request')
  wc.ipc.emit('share:vnc-start', event)
  expect(ws.send).toHaveBeenCalledWith('vnc-request')
  message('vnc-open')
  expect(wc.send).toHaveBeenCalledWith('share:vnc-open', expect.any(String))
  ws.emit('close')
  expect(vi.getTimerCount()).toBe(0)
})

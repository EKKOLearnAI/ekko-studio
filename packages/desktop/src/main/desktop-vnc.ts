import { randomUUID } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'
import type { WebSocket } from 'ws'

export const vncPort = 5900
export type VncState = 'vncChecking' | 'vncFailed' | 'vncActive'

// RFB 3.8 and Apple's 3.889 both advertise a list of security types.
// Require a dedicated VNC password. Never offer None or an OS account prompt.
export class VncHandshake {
  private pending = Buffer.alloc(0)
  private phase: 'version' | 'methods' | 'stream' = 'version'
  private expectedReply?: Buffer

  get complete() { return this.phase === 'stream' && !this.expectedReply }

  acceptReply(data: Buffer) {
    if (this.complete) return true
    if (!this.expectedReply?.equals(data)) return false
    this.expectedReply = undefined
    return true
  }

  filter(chunk: Buffer): Buffer | undefined {
    if (this.expectedReply) throw new Error('Unexpected VNC response')
    if (this.phase === 'stream') return chunk
    this.pending = Buffer.concat([this.pending, chunk])
    const expected = this.phase === 'version' ? 12 : 1 + this.pending[0]
    if (this.pending.length < expected) return
    const data = this.pending
    this.pending = Buffer.alloc(0)
    if (data.length !== expected) throw new Error('Unexpected VNC handshake')
    if (this.phase === 'version') {
      if (!/^RFB 003\.(008|889)\n$/.test(data.toString('latin1'))) throw new Error('Unsupported RFB version')
      this.phase = 'methods'
      this.expectedReply = Buffer.from('RFB 003.008\n')
      return data
    }
    if (!data.includes(2, 1) || data.includes(1, 1)) throw new Error('Require VNC authentication')
    this.phase = 'stream'
    this.expectedReply = Buffer.from([2])
    return Buffer.from([1, 2])
  }
}

// One authenticated Studio socket, one local desktop. Never open a viewer
// listener or accept a destination from the peer or a renderer.
export class DesktopVnc {
  private id = ''
  private active = false
  private timer?: NodeJS.Timeout
  private attempt?: AbortController
  private socket?: Socket
  private handshake = new VncHandshake()
  private unacked = 0
  private paused = false

  constructor(private readonly ws: WebSocket, private readonly host: boolean,
    private readonly send: (channel: string, value: unknown) => void,
    private readonly show: (state: VncState) => void, private readonly end: () => void,
    private readonly allowed: (port: number | undefined, signal: AbortSignal) => Promise<boolean>,
    private readonly dial = () => createConnection({ host: '127.0.0.1', port: vncPort })) {}

  offer(windows: boolean) {
    if (this.host) this.ws.send(windows ? 'vnc-windows' : 'vnc-ready')
    else this.send('share:vnc-ready', windows)
  }

  private begin() {
    this.id = randomUUID()
    this.timer = setTimeout(() => this.fail(), 30_000)
    this.show('vncChecking')
  }

  request() {
    if (this.host || this.id) return
    this.begin()
    this.ws.send('vnc-request')
  }

  close() {
    clearTimeout(this.timer)
    this.attempt?.abort()
    this.attempt = undefined
    this.id = ''
    this.active = false
    this.socket?.destroy()
    this.socket = undefined
    this.handshake = new VncHandshake()
    if (this.paused && this.ws.isPaused) this.ws.resume()
    this.paused = false
    this.unacked = 0
  }

  private fail(notify = true) {
    if (!this.id) return
    this.close()
    if (notify && this.ws.readyState === this.ws.OPEN) this.ws.send('vnc-cancel')
    this.show('vncFailed')
  }

  async control(message: string) {
    if (message === 'vnc-cancel') return this.fail(false)
    if (!this.host) {
      if (message === 'vnc-open' && this.id && !this.active) {
        this.active = true
        this.show('vncActive')
        this.send('share:vnc-open', this.id)
      }
      return
    }
    if (message !== 'vnc-request' || this.id) return
    this.begin()
    const { signal } = this.attempt = new AbortController()
    const ok = await this.allowed(undefined, signal).catch(() => false)
    if (signal.aborted) return
    if (!ok) return this.fail()
    const socket = this.socket = this.dial()
    socket.once('error', () => { if (socket === this.socket) this.fail() })
    socket.once('close', () => { if (socket === this.socket) this.fail() })
    socket.once('connect', async () => {
      if (socket !== this.socket) return
      const port = socket.localPort
      const verified = port && await this.allowed(port, signal).catch(() => false)
      if (socket !== this.socket) return
      if (!verified || this.ws.readyState !== this.ws.OPEN) return this.fail()
      this.active = true
      this.show('vncActive')
      this.ws.send('vnc-open')
      socket.setNoDelay(true)
      socket.on('data', chunk => {
        if (socket !== this.socket || this.ws.readyState !== this.ws.OPEN) return
        let data
        try { data = this.handshake.filter(chunk) } catch { return this.fail() }
        if (!data) return
        socket.pause()
        this.ws.send(data, { binary: true }, error => {
          if (socket !== this.socket) return
          if (error) this.end()
          else socket.resume()
        })
      })
    })
  }

  receive(bytes: Buffer) {
    if (!this.active) return
    const socket = this.socket
    if (this.host) {
      if (!socket) return this.end()
      if (!this.handshake.acceptReply(bytes)) return this.fail()
      if (this.handshake.complete) clearTimeout(this.timer)
      if (!socket.write(bytes) && !this.paused) {
        this.paused = true
        this.ws.pause()
        socket.once('drain', () => {
          if (socket === this.socket) { this.paused = false; this.ws.resume() }
        })
      }
      return
    }
    let data
    try { data = this.handshake.filter(bytes) } catch { return this.fail() }
    if (!data) return
    if (++this.unacked === 8) { this.paused = true; this.ws.pause() }
    this.send('share:vnc-data', { id: this.id, data })
  }

  reply(id: string, data: unknown) {
    if (this.host || !this.active || this.id !== id || this.ws.readyState !== this.ws.OPEN) return
    if (data === 'ack') {
      if (this.unacked && --this.unacked < 8 && this.paused) { this.paused = false; this.ws.resume() }
    } else if (data === 'close') {
      this.fail()
    } else if (data instanceof Uint8Array && data.byteLength <= 64 * 1024) {
      const bytes = Buffer.from(data)
      if (!this.handshake.acceptReply(bytes)) return this.fail()
      if (this.handshake.complete) clearTimeout(this.timer)
      // Keep the existing host's 2 KiB limit even for large RFB messages.
      for (let i = 0; i < bytes.length; i += 2048) this.ws.send(bytes.subarray(i, i + 2048), { binary: true })
    }
  }
}

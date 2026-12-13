import { randomUUID } from 'node:crypto'
import { connect, type Socket } from 'node:net'

const CHUNK = 96 * 1024
const MAX_STREAMS = 16
const expired = { error: 'port_expired' }
const invalid = { error: 'port_invalid' }
export type BrowserFrame = {
  action: 'open' | 'renew' | 'close' | 'connect' | 'read' | 'write' | 'fin' | 'reset'
  port?: number
  session?: string
  stream?: string
  data?: string
}

type Stream = { tcp: Socket; reading?: boolean; writing?: boolean }
type Page = { id: string; port: number; streams: Map<string, Stream>; timer: NodeJS.Timeout }

// The App and native Socket.IO bridge share a JSON wire format. The payload
// is opaque TCP data. Only the authenticated connection supplies the owner.
export class StudioBrowserStreams {
  private pages = new Map<string, Page>()
  private pending = new Map<string, symbol>()
  private readonly services: Set<number>

  constructor(localBaseUrl: string) {
    const base = new URL(localBaseUrl)
    this.services = new Set([Number(base.port || (base.protocol === 'https:' ? 443 : 80)),
      Number(process.env.HERMES_WEB_UI_FRONTEND_PORT || 8649)])
  }

  close(owner: string) {
    this.pending.delete(owner)
    const page = this.pages.get(owner)
    if (!page) return
    this.pages.delete(owner)
    clearTimeout(page.timer)
    for (const stream of page.streams.values()) stream.tcp.destroy()
    page.streams.clear()
  }

  closeAll() {
    this.pending.clear()
    for (const owner of this.pages.keys()) this.close(owner)
  }

  // A peer can only move data for a live page authorized over WebSocket.
  // Neither the owner nor the destination is taken from the peer payload.
  async handlePeer(owner: string, frame: BrowserFrame) {
    if (!frame || !['connect', 'read', 'write', 'fin', 'reset'].includes(frame.action)
      || typeof frame.session !== 'string' || frame.session.length > 64
      || (frame.stream !== undefined && (typeof frame.stream !== 'string' || frame.stream.length > 64))) return invalid
    return this.handle(owner, frame, async () => false)
  }

  async handle(owner: string, frame: BrowserFrame, authorize: () => Promise<boolean>) {
    if (!owner || !frame || typeof frame !== 'object') return invalid
    if (frame.action === 'open') {
      const port = frame.port
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 || !this.services.has(port)) {
        return { error: 'port_not_published' }
      }
      if (this.pages.size + this.pending.size >= 64) return { error: 'port_busy' }
      const attempt = Symbol()
      this.pending.set(owner, attempt)
      try {
        if (!await authorize()) return { error: 'port_unauthorized' }
        if (this.pending.get(owner) !== attempt) return expired
        this.close(owner)
        const id = randomUUID()
        const timer = setTimeout(() => this.close(owner), 45_000).unref()
        this.pages.set(owner, { id, port, streams: new Map(), timer })
        return { ok: true, session: id }
      } finally {
        if (this.pending.get(owner) === attempt) this.pending.delete(owner)
      }
    }
    const page = this.pages.get(owner)
    if (!page || page.id !== frame.session) return expired
    if (frame.action === 'close') {
      this.close(owner)
      return { ok: true }
    }
    if (frame.action === 'renew') {
      const ok = await authorize()
      if (this.pages.get(owner) !== page) return expired
      if (!ok) { this.close(owner); return { error: 'port_unauthorized' } }
      page.timer.refresh()
      return { ok: true }
    }
    if (frame.action === 'connect') {
      if (page.streams.size >= MAX_STREAMS) return { error: 'port_busy' }
      const stream = randomUUID()
      const tcp = connect({ host: '127.0.0.1', port: page.port, allowHalfOpen: true })
      page.streams.set(stream, { tcp })
      tcp.setNoDelay(true)
      tcp.once('error', () => tcp.destroy())
      tcp.once('close', () => page.streams.delete(stream))
      const connected = await new Promise<boolean>(resolve => {
        const timeout = setTimeout(() => tcp.destroy(), 6000)
        tcp.once('close', () => { clearTimeout(timeout); resolve(false) })
        tcp.once('connect', () => { clearTimeout(timeout); resolve(true) })
      })
      return connected && !tcp.destroyed ? { ok: true, stream } : { error: 'port_unavailable' }
    }
    const item = page.streams.get(frame.stream || '')
    if (!item) return expired
    const { tcp } = item
    if (frame.action === 'reset') {
      tcp.destroy()
      return { ok: true }
    }
    if (frame.action === 'fin' && !item.writing) {
      tcp.end()
      return { ok: true }
    }
    if (frame.action === 'write' && !item.writing && tcp.writable) {
      const data = frame.data
      if (typeof data !== 'string' || !data.length || data.length > CHUNK * 4 / 3) return invalid
      const bytes = Buffer.from(data, 'base64')
      if (bytes.toString('base64') !== data) return invalid
      item.writing = true
      try {
        const ok = await new Promise<boolean>(resolve => tcp.write(bytes, error => resolve(!error)))
        return ok ? { ok: true } : expired
      } finally { item.writing = false }
    }
    if (frame.action !== 'read' || item.reading) return invalid
    item.reading = true
    try {
      // Pull one bounded block at a time. A slow WebView stops TCP reads,
      // including when the relay is waiting on the account bandwidth budget.
      if (!tcp.readableLength && !tcp.readableEnded && !tcp.destroyed) {
        await new Promise<void>(resolve => {
          const timeout = setTimeout(done, 10_000)
          function done() {
            clearTimeout(timeout)
            tcp.off('readable', done).off('end', done).off('close', done)
            resolve()
          }
          tcp.once('readable', done).once('end', done).once('close', done)
          tcp.read(0)
        })
      }
      if (this.pages.get(owner) !== page) return expired
      const bytes: Buffer | null = tcp.read(Math.min(CHUNK, tcp.readableLength))
      if (bytes) return { ok: true, data: bytes.toString('base64') }
      if (tcp.readableEnded) return { ok: true, fin: true }
      return tcp.destroyed ? expired : { ok: true }
    } finally { item.reading = false }
  }
}

import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import type { DeviceLogins, LoginTarget } from './device-login'
import type { StudioNetwork } from './studio-network'

export interface TerminalQuery {
  action: 'terminal_open' | 'terminal_exec' | 'terminal_close'
  device_id: string
  userId: number
  scope: string
  terminal_id?: string
  command?: string
  timeout_ms?: number
}

interface Grant {
  userId: number
  login: LoginTarget
  sessions: Map<string, Terminal>
  detach: () => void
}

type Result = { output: string; exit_code: number; truncated: boolean }
type Failure = 'disabled' | 'busy' | 'limit' | 'unavailable' | 'closed' | 'timeout' | 'cancelled' | 'forbidden' | 'stale'
class TerminalError extends Error {
  constructor(readonly code: Failure) { super(code) }
}

// One socket per verified chat on a device. A slot is reserved before any
// network I/O so concurrent opens share the same handshake and quota.
class Terminal {
  readonly id = randomUUID()
  readonly lifetime = new AbortController()
  readonly ready: Promise<string>
  private socket?: WebSocket
  private release?: () => void
  private timer?: NodeJS.Timeout
  private rejectOpen?: (reason: Error) => void
  private pending?: { resolve: (value: Result) => void; reject: (reason: Error) => void }

  constructor(login: LoginTarget, logins: DeviceLogins, network: Pick<StudioNetwork, 'acquire'>, private remove: () => void) {
    this.timer = setTimeout(() => this.close('unavailable'), 25_000)
    this.ready = this.connect(login, logins, network).catch(error => {
      this.close()
      throw error instanceof TerminalError ? error : new TerminalError('unavailable')
    })
  }

  private async connect(login: LoginTarget, logins: DeviceLogins, network: Pick<StudioNetwork, 'acquire'>) {
    const { signal } = this.lifetime
    const bridge = 'peerId' in login ? await network.acquire(login.peerId) : undefined
    if (signal.aborted) { bridge?.release(); throw new TerminalError('closed') }
    this.release = bridge?.release
    const token = await logins.prelogin(login, bridge, signal)
    signal.throwIfAborted()
    if (!token) throw new TerminalError('forbidden')
    const url = new URL('/api/hermes/terminal', 'serverUrl' in login ? login.serverUrl : bridge!.url)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = this.socket = new WebSocket(url, 'ekko-device-terminal-v1', {
      headers: { Authorization: 'Bearer ' + token, ...(bridge ? { 'X-Ekko-Window': bridge.key } : {}) },
      followRedirects: false, handshakeTimeout: 8000, maxPayload: 512 * 1024, perMessageDeflate: false,
    })
    return new Promise<string>((resolve, reject) => {
      this.rejectOpen = reject
      ws.on('error', () => this.close('unavailable'))
      ws.on('close', (_, raw) => {
        const reason = raw.toString()
        this.close(reason === 'timeout' || reason === 'limit' || reason === 'forbidden' ? reason : 'closed')
      })
      ws.on('message', data => {
        if (signal.aborted) return
        let reply
        try { reply = JSON.parse(data.toString()) } catch { return this.close('unavailable') }
        if (this.rejectOpen && reply?.type === 'ready' && typeof reply.shell === 'string') {
          this.rejectOpen = undefined
          this.idle()
          resolve(reply.shell.slice(0, 128))
        } else if (this.pending && reply?.type === 'result' && typeof reply.output === 'string'
          && reply.output.length <= 65536 && Number.isInteger(reply.exit_code)) {
          this.pending.resolve({ output: reply.output, exit_code: reply.exit_code, truncated: reply.truncated === true })
          this.pending = undefined
          this.idle()
        } else this.close('unavailable')
      })
    })
  }

  private idle() {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.close(), 300_000)
  }

  execute(command: string, timeout_ms: number) {
    if (this.pending) throw new TerminalError('busy')
    const ws = this.socket
    if (!ws || ws.readyState !== WebSocket.OPEN) throw new TerminalError('closed')
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.close('timeout'), timeout_ms + 2000)
    return new Promise<Result>((resolve, reject) => {
      this.pending = { resolve, reject }
      ws.send(JSON.stringify({ command, timeout_ms }), error => { if (error) this.close('closed') })
    })
  }

  close(reason: Failure = 'closed') {
    if (this.lifetime.signal.aborted) return
    this.lifetime.abort()
    clearTimeout(this.timer)
    this.remove()
    this.rejectOpen?.(new TerminalError(reason))
    this.pending?.reject(new TerminalError(reason))
    this.socket?.terminate()
    this.release?.()
  }
}

export class DeviceTerminals {
  private readonly grants = new Map<string, Grant>()

  constructor(private logins: DeviceLogins, private network: Pick<StudioNetwork, 'acquire'>) {}

  enabled(userId: number) {
    return [...this.grants].filter(([, grant]) => grant.userId === userId).map(([device]) => device)
  }

  // Only the trusted desktop settings IPC can issue a grant. It is never
  // persisted or inferred from saved credentials or a model-supplied argument.
  allow(device: string, userId: number, login: LoginTarget, lifetime?: AbortSignal) {
    if (!this.logins.has(login) || lifetime?.aborted) throw new Error('DEVICE_UNAVAILABLE')
    this.revoke(device)
    const loginSignal = this.logins.lifetime(login)
    const signal = lifetime ? AbortSignal.any([lifetime, loginSignal]) : loginSignal
    const revoke = () => this.revoke(device)
    signal.addEventListener('abort', revoke, { once: true })
    this.grants.set(device, { userId, login, sessions: new Map(), detach: () => signal.removeEventListener('abort', revoke) })
  }

  revoke(device: string) {
    const grant = this.grants.get(device)
    if (!grant) return
    this.grants.delete(device)
    grant.detach()
    for (const session of grant.sessions.values()) session.close('disabled')
  }

  reset() {
    for (const device of this.grants.keys()) this.revoke(device)
  }

  async request(query: TerminalQuery, signal: AbortSignal) {
    const { action, device_id, scope, userId, terminal_id } = query
    const grant = this.grants.get(device_id)
    if (!scope || !grant || grant.userId !== userId) return { terminal_error: 'disabled' }
    let entry = grant.sessions.get(scope)
    if (terminal_id && entry?.id !== terminal_id) return { terminal_error: 'stale' }
    if (action === 'terminal_close') {
      entry?.close()
      return { device_id, closed: !!entry }
    }
    if (signal.aborted) return { terminal_error: 'cancelled' }
    const reused = !!entry
    if (!entry) {
      if (grant.sessions.size >= 4) return { terminal_error: 'limit' }
      entry = new Terminal(grant.login, this.logins, this.network, () => grant.sessions.delete(scope))
      grant.sessions.set(scope, entry)
    }
    // A caller joining an existing handshake does not own its socket.
    let ownsRequest = !reused
    const cancel = () => { if (ownsRequest) entry.close('cancelled') }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const shell = await entry.ready
      if (signal.aborted) throw new TerminalError('cancelled')
      if (entry.lifetime.signal.aborted) throw new TerminalError('closed')
      const result = { device_id, terminal_id: entry.id, reused, shell }
      if (action === 'terminal_open') return result
      const execution = entry.execute(query.command!, query.timeout_ms!)
      ownsRequest = true
      return { ...result, ...await execution }
    } catch (error) {
      return { terminal_error: error instanceof TerminalError ? error.code : 'unavailable' }
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
}

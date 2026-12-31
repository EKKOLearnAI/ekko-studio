import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

export function peerServerUrl(ip: string) {
  const host = ip.includes(':') ? `[${ip}]` : ip
  return `http://${host}:8748`
}

interface NetworkDevice {
  id: string
  name: string
  ip: string
  online: boolean
  unreachable?: boolean
}
export interface StudioNetworkState {
  phase: 'off' | 'starting' | 'login' | 'approval' | 'online' | 'failed' | 'timeout'
  reconnect?: boolean
  network?: string
  self?: NetworkDevice
  peers: NetworkDevice[]
}
interface WindowBridge { url: string; key: string }

export function loginURL(value?: string): string | undefined {
  if (!value) return
  try {
    const url = new URL(value)
    if (url.origin === 'https://login.tailscale.com' && !url.username && !url.password) return url.href
  } catch { /* Ignore malformed control-plane responses. */ }
}

type ControlProxies = { http?: string; https?: string }

export function firstPacProxy(rules: string): string | undefined {
  const match = /^(PROXY|HTTPS) +([a-z0-9._-]+|\[[0-9a-f:]+\]):(\d{1,5})$/i.exec(rules.split(';')[0].trim())
  if (!match || Number(match[3]) < 1 || Number(match[3]) > 65535) return
  return (match[1].toUpperCase() === 'HTTPS' ? 'https://' : 'http://') + match[2] + ':' + match[3]
}

// Resolve each scheme separately. Honour DIRECT and never pass credentials,
// unsupported proxy types or a different fallback from the PAC list to Go.
export async function controlProxies(resolve: (url: string) => Promise<string>): Promise<ControlProxies> {
  async function proxyFor(scheme: string) {
    return firstPacProxy(await resolve(scheme + '://controlplane.tailscale.com').catch(() => ''))
  }
  // PAC discovery must not block the start button indefinitely.
  let timer: NodeJS.Timeout | undefined
  try {
    const [http, https] = await Promise.race([
      Promise.all([proxyFor('http'), proxyFor('https')]),
      new Promise<[]>(done => { timer = setTimeout(() => done([]), 3000) }),
    ])
    return { http, https }
  } finally {
    clearTimeout(timer)
  }
}

export function networkEnvironment(proxies: ControlProxies = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { TS_NO_LOGS_NO_SUPPORT: 'true' }
  // In particular, do not inherit TS_AUTHKEY, TS_CONTROL_URL or Studio secrets.
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  if (proxies.http) env.STUDIO_CONTROL_HTTP_PROXY = proxies.http
  if (proxies.https) env.STUDIO_CONTROL_HTTPS_PROXY = proxies.https
  return env
}

type Pending = { resolve: (result: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }

// One node per local desktop. No daemon, control HTTP port or login URL in logs.
export class StudioNetwork {
  private child?: ChildProcessWithoutNullStreams
  private sequence = 0
  private pending = new Map<number, Pending>()
  private inactive: 'off' | 'failed' | 'timeout' = 'off'
  private startingSince?: number
  private awaitingFirstConnection = false
  private onOnline?: () => void
  private onlineCheck?: NodeJS.Timeout

  constructor(private binary: string, private home: string, private onStop: () => void) {}

  get running() { return !!this.child }

  start(port: number, proxies?: ControlProxies, options: { resume?: boolean; onOnline?: () => void } = {}) {
    if (this.child) return
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('NETWORK_PORT')
    this.startingSince = Date.now()
    // A previously joined node may start before the OS is back online.
    // Let tsnet reconnect just as it does after an in-session network loss.
    this.awaitingFirstConnection = !options.resume
    const proc = spawn(this.binary, [join(this.home, 'tsnet'), String(port)], {
      windowsHide: true, env: networkEnvironment(proxies), stdio: 'pipe',
    })
    this.child = proc
    this.onOnline = options.onOnline
    const failed = () => { if (this.child === proc) this.stop('failed') }
    proc.once('error', failed)
    proc.once('exit', failed)
    proc.stdin.on('error', failed)
    proc.stderr.resume()
    createInterface({ input: proc.stdout }).on('line', line => {
      if (this.child !== proc) return
      try {
        const { id, result } = JSON.parse(line)
        const pending = this.pending.get(id)
        if (!pending) return
        this.pending.delete(id)
        clearTimeout(pending.timer)
        if (result == null) pending.reject(new Error('NETWORK_UNAVAILABLE'))
        else pending.resolve(result)
      } catch { failed() }
    })
  }

  private send<T>(op: 'status' | 'open' | 'close', peer?: string): Promise<T> {
    const proc = this.child
    if (!proc) throw new Error('NETWORK_OFF')
    return new Promise((resolve, reject) => {
      const id = ++this.sequence
      const timer = setTimeout(() => { if (this.child === proc) this.stop('failed') }, 15_000)
      this.pending.set(id, { resolve, reject, timer })
      proc.stdin.write(JSON.stringify({ id, op, peer }) + '\n')
    })
  }

  async state(launchLogin?: (url: string) => Promise<void>, onlyPeer?: string): Promise<StudioNetworkState> {
    if (!this.child) return { phase: this.inactive, peers: [] }
    const proc = this.child
    clearTimeout(this.onlineCheck)
    const { authURL, ...state } = await this.send<StudioNetworkState & { authURL?: string }>('status', onlyPeer).catch(error => {
      if (this.child === proc) this.stop('failed')
      throw error
    })
    if (this.child !== proc) throw new Error('NETWORK_OFF')
    const url = state.phase === 'login' ? loginURL(authURL) : undefined
    if (state.phase === 'login' && !url) state.phase = 'starting'
    if (state.phase === 'starting' && this.awaitingFirstConnection) {
      this.startingSince ??= Date.now()
      if (Date.now() - this.startingSince >= 30_000) {
        this.stop('timeout')
        return { phase: 'timeout', peers: [] }
      }
    } else {
      // Signing in and waiting for admin approval have no deadline. Never
      // tear down an established session because tsnet is reconnecting.
      this.startingSince = undefined
    }
    clearTimeout(this.onlineCheck)
    if (state.phase === 'online') {
      this.awaitingFirstConnection = false
      this.onOnline?.()
      this.onOnline = undefined
    }
    if (state.phase === 'failed') this.stop('failed')
    // Login or approval may finish after the devices panel stops polling.
    // Only check in the background until the first successful connection.
    if (this.onOnline) {
      this.onlineCheck = setTimeout(() => { void this.state().catch(() => {}) }, 5000)
    }
    if (url && launchLogin) await launchLogin(url)
    return state
  }

  // tsnet owns one bridge per peer. A short-lived read and a window can
  // overlap, including while the first open request is still in flight.
  private readonly bridges = new Map<string, { opening: Promise<WindowBridge>; users: number }>()

  async acquire(peer: string) {
    const entry = this.bridges.get(peer) ?? { opening: this.open(peer), users: 0 }
    this.bridges.set(peer, entry)
    entry.users++
    let released = false
    const release = () => {
      if (released || this.bridges.get(peer) !== entry) return
      released = true
      if (--entry.users === 0) {
        this.bridges.delete(peer)
        this.release(peer)
      }
    }
    try {
      const bridge = await entry.opening
      if (this.bridges.get(peer) !== entry) throw new Error('NETWORK_OFF')
      return { ...bridge, release }
    } catch (error) {
      release()
      throw error
    }
  }

  async open(peer: string): Promise<WindowBridge> {
    const bridge = await this.send<WindowBridge>('open', peer)
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(bridge.url) || !/^[a-f0-9]{64}$/.test(bridge.key)) {
      throw new Error('NETWORK_BRIDGE')
    }
    return bridge
  }

  release(peer: string) {
    if (this.child) void this.send('close', peer).catch(() => {})
  }

  stop(reason: 'off' | 'failed' | 'timeout' = 'off') {
    clearTimeout(this.onlineCheck)
    this.onOnline = undefined
    this.inactive = reason
    const proc = this.child
    this.child = undefined
    this.bridges.clear()
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer)
      reject(new Error('NETWORK_OFF'))
    }
    this.pending.clear()
    this.onStop()
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      proc.stdin.end()
      proc.kill()
    }
  }
}

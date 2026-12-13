import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

interface NetworkDevice {
  id: string
  name: string
  ip: string
  online: boolean
}
export interface StudioNetworkState {
  phase: 'off' | 'starting' | 'login' | 'approval' | 'online' | 'failed'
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

export function networkEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { TS_NO_LOGS_NO_SUPPORT: 'true' }
  // In particular, do not inherit TS_AUTHKEY, TS_CONTROL_URL or Studio secrets.
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return env
}

type Pending = { resolve: (result: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }

// One node per local desktop. No daemon, control HTTP port or login URL in logs.
export class StudioNetwork {
  private child?: ChildProcessWithoutNullStreams
  private sequence = 0
  private pending = new Map<number, Pending>()
  private failed = false

  constructor(private binary: string, private home: string, private onStop: () => void) {}

  start(port: number) {
    if (this.child) return
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('NETWORK_PORT')
    this.failed = false
    const proc = spawn(this.binary, [join(this.home, 'tsnet'), String(port)], {
      windowsHide: true, env: networkEnvironment(), stdio: 'pipe',
    })
    this.child = proc
    const failed = () => { if (this.child === proc) this.stop(true) }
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
      const timer = setTimeout(() => { if (this.child === proc) this.stop(true) }, 15_000)
      this.pending.set(id, { resolve, reject, timer })
      proc.stdin.write(JSON.stringify({ id, op, peer }) + '\n')
    })
  }

  async state(launchLogin?: (url: string) => Promise<void>): Promise<StudioNetworkState> {
    if (!this.child) return { phase: this.failed ? 'failed' : 'off', peers: [] }
    const proc = this.child
    const { authURL, ...state } = await this.send<StudioNetworkState & { authURL?: string }>('status').catch(error => {
      if (this.child === proc) this.stop(true)
      throw error
    })
    if (state.phase === 'failed' && this.child === proc) this.stop(true)
    if (state.phase === 'login') {
      const url = loginURL(authURL)
      if (!url) return { ...state, phase: 'starting' }
      if (launchLogin) await launchLogin(url)
    }
    return state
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

  stop(failed = false) {
    this.failed = failed
    const proc = this.child
    this.child = undefined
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

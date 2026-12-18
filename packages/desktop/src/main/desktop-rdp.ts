import { execFile, spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { WebSocket } from 'ws'

const loopback = '127.0.0.1'
const system32 = () => join(process.env.SystemRoot || 'C:\\Windows', 'System32')

// Query effective policy and the listener owner locally. No address, command,
// port or credentials are supplied by the other Studio or by a renderer.
export async function windowsLoginAvailable() {
  if (process.platform !== 'win32') return false
  const check = [
    "$ErrorActionPreference = 'Stop'",
    "$service = Get-CimInstance Win32_Service -Filter \"Name='TermService'\"",
    "if ($service.State -ne 'Running') { exit 1 }",
    "$listener = Get-NetTCPConnection -State Listen -LocalPort 3389 -OwningProcess $service.ProcessId",
    "if (-not ($listener | Where-Object { $_.LocalAddress -in '0.0.0.0','127.0.0.1' })) { exit 1 }",
    "$ts = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server'",
    "$policy = Get-ItemProperty 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services' -ErrorAction SilentlyContinue",
    "$deny = $policy.fDenyTSConnections",
    "if ($null -eq $deny) { $deny = (Get-ItemProperty $ts).fDenyTSConnections }",
    "$nla = $policy.UserAuthentication",
    "if ($null -eq $nla) { $nla = (Get-ItemProperty ($ts + '\\WinStations\\RDP-Tcp')).UserAuthentication }",
    "$layer = $policy.SecurityLayer",
    "if ($null -eq $layer) { $layer = (Get-ItemProperty ($ts + '\\WinStations\\RDP-Tcp')).SecurityLayer }",
    "if ($deny -ne 0 -or ($nla -ne 1 -and $layer -ne 2)) { exit 1 }",
    "Write-Output 'ready'",
  ].join('; ')
  const { stdout } = await promisify(execFile)(join(system32(), 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', check], { windowsHide: true, timeout: 12_000, maxBuffer: 4096 })
  return stdout.trim() === 'ready'
}

export function connectionFile(port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid loopback port')
  return [
    'full address:s:' + loopback + ':' + port,
    'prompt for credentials:i:1', 'enablecredsspsupport:i:1', 'authentication level:i:2',
    'gatewayusagemethod:i:0', 'autoreconnection enabled:i:0',
    'redirectclipboard:i:0', 'redirectprinters:i:0', 'redirectsmartcards:i:0',
    'redirectcomports:i:0', 'drivestoredirect:s:', 'devicestoredirect:s:', 'audiocapturemode:i:0',
    '',
  ].join('\r\n')
}

export async function launchClient(port: number, signal: AbortSignal) {
  const dir = await mkdtemp(join(tmpdir(), 'ekko-rdp-'))
  const cleanup = () => { void rm(dir, { recursive: true, force: true }).catch(() => {}) }
  try {
    const file = join(dir, 'Studio.rdp')
    await writeFile(file, connectionFile(port), { flag: 'wx', mode: 0o600 })
    signal.throwIfAborted()
    signal.addEventListener('abort', cleanup, { once: true })
    if (process.platform === 'darwin') {
      await promisify(execFile)('/usr/bin/open', ['-b', 'com.microsoft.rdc.macos', file], { timeout: 10_000 })
    } else {
      const executable = process.platform === 'win32' ? join(system32(), 'mstsc.exe') : 'xfreerdp'
      await new Promise<void>((resolve, reject) => {
        const child = spawn(executable, [file], { stdio: 'ignore' })
        child.once('error', reject)
        child.once('spawn', resolve)
      })
    }
  } catch (error) {
    cleanup()
    throw error
  }
}

export type LoginState = 'locked' | 'connecting' | 'unavailable' | 'noClient' | 'rdp'

// Only a locked Windows host and an explicit action in the packaged viewer
// can transition this authenticated desktop socket to a single native login.
export class DesktopLogin {
  private phase: 'idle' | 'checking' | 'offered' | 'opening' | 'active' | 'closed' = 'idle'
  private listener?: Server
  private socket?: Socket
  private attempt?: AbortController
  private timer?: NodeJS.Timeout

  constructor(private readonly ws: WebSocket, private readonly host: boolean,
    private readonly show: (state: LoginState) => void, private readonly end: () => void,
    private readonly available = windowsLoginAvailable, private readonly launch = launchClient,
    private readonly dial = () => createConnection({ host: loopback, port: 3389 })) {}

  get active() { return this.phase === 'active' }

  request() {
    if (this.host || this.phase !== 'idle') return
    this.wait()
    this.ws.send('rdp-request')
  }

  private wait() {
    this.attempt = new AbortController()
    this.phase = 'checking'
    this.show('connecting')
    this.timer = setTimeout(() => this.fail(), 120_000)
  }

  private reset() {
    clearTimeout(this.timer)
    this.attempt?.abort()
    this.attempt = undefined
    this.listener?.close()
    this.listener = undefined
    this.socket?.destroy()
    this.socket = undefined
    this.phase = 'idle'
  }

  close() {
    this.reset()
    this.phase = 'closed'
  }

  private fail(reason: LoginState = 'unavailable', notify = true) {
    if (this.phase === 'idle' || this.phase === 'closed') return
    if (this.active) return this.end()
    this.reset()
    if (notify && this.ws.readyState === this.ws.OPEN) this.ws.send('rdp-cancel')
    this.show(reason)
  }

  async control(message: string) {
    if (this.phase === 'closed') return
    if (message === 'rdp-cancel') return this.fail('unavailable', false)
    if (this.host && message === 'rdp-request' && this.phase === 'idle') {
      this.wait()
      const attempt = this.attempt
      const allowed = await this.available().catch(() => false)
      if (attempt !== this.attempt) return
      if (!allowed) return this.fail()
      this.phase = 'offered'
      this.ws.send('rdp-offer')
    } else if (!this.host && message === 'rdp-offer' && this.phase === 'checking') {
      this.phase = 'offered'
      this.listen()
    } else if (this.host && message === 'rdp-accept' && this.phase === 'offered') {
      this.phase = 'opening'
      // The user may spend time in the native login dialog. Recheck both
      // Studio authorization and TermService immediately before connecting.
      const attempt = this.attempt
      const allowed = await this.available().catch(() => false)
      if (attempt !== this.attempt) return
      if (!allowed) return this.fail()
      const socket = this.socket = this.dial()
      socket.once('error', () => { if (socket === this.socket) this.fail() })
      socket.once('connect', () => {
        if (socket !== this.socket) return
        this.ws.send('rdp-open')
        this.attach(socket)
      })
    } else if (!this.host && message === 'rdp-open' && this.phase === 'opening' && this.socket) {
      this.attach(this.socket)
    }
  }

  private listen() {
    const signal = this.attempt!.signal
    const listener = this.listener = createServer({ pauseOnConnect: true }, socket => {
      if (listener !== this.listener || this.socket) return socket.destroy()
      this.socket = socket
      socket.once('close', () => { if (socket === this.socket && !this.active) this.fail() })
      socket.once('error', () => { if (socket === this.socket) this.fail() })
      listener.close()
      this.listener = undefined
      this.phase = 'opening'
      this.ws.send('rdp-accept')
    })
    listener.once('error', () => { if (listener === this.listener) this.fail('noClient') })
    listener.listen(0, loopback, () => {
      if (listener !== this.listener) { listener.close(); return }
      const addr = listener.address()
      if (!addr || typeof addr === 'string') return this.fail('noClient')
      void this.launch(addr.port, signal).catch(() => {
        if (listener === this.listener) this.fail('noClient')
      })
    })
  }

  private attach(socket: Socket) {
    this.phase = 'active'
    clearTimeout(this.timer)
    this.show('rdp')
    socket.setNoDelay(true)
    socket.once('close', () => { if (socket === this.socket) this.end() })
    socket.on('data', chunk => {
      if (socket !== this.socket || this.ws.readyState !== this.ws.OPEN) return
      // Respect the original host's 2 KiB input limit even for large RDP records.
      socket.pause()
      const max = this.host ? 64 * 1024 : 2048
      for (let i = 0; i < chunk.length; i += max) {
        const last = i + max >= chunk.length
        this.ws.send(chunk.subarray(i, i + max), { binary: true }, error => {
          if (socket !== this.socket) return
          if (error) return this.end()
          if (last) socket.resume()
        })
      }
    })
    socket.resume()
  }

  receive(bytes: Buffer) {
    if (!this.active || !this.socket) return this.end()
    if (!this.socket.write(bytes) && !this.ws.isPaused) {
      this.ws.pause()
      this.socket.once('drain', () => { if (this.active) this.ws.resume() })
    }
  }
}

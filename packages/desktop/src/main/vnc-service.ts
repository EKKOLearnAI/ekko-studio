import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { vncPort } from './desktop-vnc'

const system32 = () => join(process.env.SystemRoot || 'C:\\Windows', 'System32')
export const macSharingSettings = 'x-apple.systempreferences:com.apple.Sharing-Settings.extension'

export function linuxLocalListener(tables: string[]) {
  const listeners = tables.flatMap(table => table.split('\n').map(row => row.trim().split(/\s+/)))
    .filter(row => row[3] === '0A' && row[1]?.endsWith(':' + vncPort.toString(16).toUpperCase()))
    .map(row => row[1].split(':')[0])
  return listeners.includes('0100007F') && listeners.every(ip => ip === '0100007F' || ip === '00000000000000000000000001000000')
}

async function windowsService(clientPort?: number, signal?: AbortSignal) {
  // Only the numeric local port assigned to our own socket can enter this check.
  if (clientPort !== undefined && (!Number.isInteger(clientPort) || clientPort < 1 || clientPort > 65535)) return false
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$service = Get-CimInstance Win32_Service -Filter \"Name='tvnserver'\"",
    "if ($service.State -ne 'Running') { exit 1 }",
    "$settings = Get-ItemProperty 'HKLM:\\SOFTWARE\\TightVNC\\Server' -Name LoopbackOnly,UseVncAuthentication",
    "if ($settings.LoopbackOnly -ne 1 -or $settings.UseVncAuthentication -ne 1) { exit 1 }",
    "$listeners = Get-NetTCPConnection -State Listen -LocalPort 5900",
    "if ($listeners | Where-Object { $_.OwningProcess -ne $service.ProcessId -or $_.LocalAddress -notin '127.0.0.1','::1' }) { exit 1 }",
    "if (-not ($listeners | Where-Object { $_.LocalAddress -eq '127.0.0.1' })) { exit 1 }",
    ...(clientPort ? [
      "if (-not (Get-NetTCPConnection -State Established -OwningProcess $service.ProcessId -LocalAddress 127.0.0.1 -LocalPort 5900 -RemoteAddress 127.0.0.1 -RemotePort " + clientPort + ")) { exit 1 }",
    ] : []),
    "Write-Output 'ready'",
  ].join('; ')
  const { stdout } = await promisify(execFile)(join(system32(), 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script], { signal, cwd: system32(), windowsHide: true, timeout: 9000, maxBuffer: 4096 })
  return stdout.trim() === 'ready'
}

// A local configuration check, never a password attempt or a probe of a peer.
// macOS launchd owns the sharing socket even when screensharingd is idle.
export async function vncServiceAvailable(clientPort?: number, signal?: AbortSignal): Promise<boolean> {
  try {
    if (process.platform === 'darwin') {
      const { stdout } = await promisify(execFile)('/bin/launchctl', ['print', 'system/com.apple.screensharing'],
        { signal, timeout: 3000, maxBuffer: 65536 })
      return stdout.includes('screensharingd') && /listener/i.test(stdout)
    }
    if (process.platform === 'win32') return await windowsService(clientPort, signal)
    if (process.platform === 'linux') {
      const ipv6 = await readFile('/proc/net/tcp6', 'utf8').catch(error => {
        if (error.code === 'ENOENT') return ''
        throw error
      })
      return linuxLocalListener([await readFile('/proc/net/tcp', 'utf8'), ipv6])
    }
  } catch { /* Missing, disabled, or not verifiable. */ }
  return false
}

// Separate, interactive vendor installation, never run from an update, app
// launch or a peer. No credentials in process arguments or settings files.
const installerUrl = 'https://www.tightvnc.com/download/2.8.91/tightvnc-2.8.91-gpl-setup-64bit.msi'
const installerSize = 2465792
const sha256 = '1e62d0c6a61ea0cbe8427c1ed4a926e84c53b0da85bf97056bd2261a88ac8bf8'
export function setupArguments(path: string) {
  return ['/i', path, '/norestart', 'ADDLOCAL=Server', 'REGISTER_AS_SERVICE=1',
    'ADD_FIREWALL_EXCEPTION=0', 'ALLOW_SAS=0',
    'SET_ALLOWLOOPBACK=1', 'VALUE_OF_ALLOWLOOPBACK=1', 'SET_LOOPBACKONLY=1', 'VALUE_OF_LOOPBACKONLY=1',
    'SET_USEVNCAUTHENTICATION=1', 'VALUE_OF_USEVNCAUTHENTICATION=1',
    'SET_ENABLEFILETRANSFERS=1', 'VALUE_OF_ENABLEFILETRANSFERS=0',
    'SET_ACCEPTHTTPCONNECTIONS=1', 'VALUE_OF_ACCEPTHTTPCONNECTIONS=0']
}

// The picker stays in the main process. Neither a path nor a URL can be
// supplied by a renderer. Always install a private copy of the checked bytes.
async function installerSource(local: boolean) {
  const { dialog, net } = await import('electron')
  if (local) {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'], filters: [{ name: 'TightVNC 2.8.91 x64', extensions: ['msi'] }],
    })
    if (result.canceled || !result.filePaths.length) return
    return createReadStream(result.filePaths[0], { end: installerSize })
  }
  const response = await net.fetch(installerUrl, {
    credentials: 'omit', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(60_000),
  })
  if (!response.ok || !response.body) throw new Error('VNC_DOWNLOAD')
  return response.body
}

export async function checkedInstaller(source: AsyncIterable<Uint8Array>) {
  const bytes = Buffer.alloc(installerSize)
  let offset = 0
  for await (const value of source) {
    if (offset + value.byteLength > bytes.length) throw new Error('VNC_SIZE')
    bytes.set(value, offset)
    offset += value.byteLength
  }
  if (offset !== bytes.length || createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('VNC_INTEGRITY')
  return bytes
}

let installing = false
export async function installVncService(stillAuthorized: () => boolean, local: boolean) {
  if (installing || process.platform !== 'win32' || process.arch !== 'x64') throw new Error('VNC_INSTALL_UNAVAILABLE')
  installing = true
  let dir: string | undefined
  try {
    const source = await installerSource(local)
    if (!source) return
    const bytes = await checkedInstaller(source)
    dir = await mkdtemp(join(tmpdir(), 'studio-vnc-'))
    const path = join(dir, 'TightVNC-2.8.91-x64.msi')
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
    if (!stillAuthorized()) throw new Error('NETWORK_FORBIDDEN')
    await promisify(execFile)(join(system32(), 'msiexec.exe'), setupArguments(path), { cwd: dir })
  } finally {
    installing = false
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

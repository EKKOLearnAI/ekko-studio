import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { WebSocket } from 'ws'
import { killOwnedProcessTree } from '../../../studio/public/process-tree'
import { resolveTerminalCwd } from './runtime'

export const DEVICE_TERMINAL_PROTOCOL = 'ekko-device-terminal-v1'
export const DEVICE_TERMINAL_LIMIT = 4
const IDLE_MS = 5 * 60_000
const OUTPUT_LIMIT = 64 * 1024
// Do not pass the Studio server's own tokens or runtime options to the shell.
const SHELL_ENV = /^(PATH|HOME|USER|USERPROFILE|LOGNAME|SHELL|TERM|LANG|LC_\w+|TMPDIR|TMP|TEMP|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|APPDATA|LOCALAPPDATA|PROGRAMFILES(\(X86\))?|PROGRAMDATA|PSMODULEPATH|HOMEDRIVE|HOMEPATH|USERNAME)$/i

// Non-interactive commands share the terminal WebSocket's authentication and
// workspace. Pipes avoid PTY prompts, line editing and command echo. Each
// connection owns exactly one shell, including across cd and export commands.
export function attachDeviceTerminal(ws: WebSocket, authorized: () => Promise<boolean>) {
  const windows = process.platform === 'win32'
  const shell = windows ? 'powershell.exe' : '/bin/sh'
  const child = spawn(shell, windows ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '-'] : ['-s'], {
    cwd: resolveTerminalCwd(), windowsHide: true, detached: !windows, stdio: 'pipe',
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => SHELL_ENV.test(name))),
  })
  let closed = false
  let alive = true
  let busy = false
  let checking = false
  let marker = ''
  let output = ''
  let tail = ''
  let truncated = false
  let timer: NodeJS.Timeout
  const heartbeat = setInterval(async () => {
    if (!alive || checking) return stop('disconnected')
    alive = false
    checking = true
    ws.ping()
    if (!await authorized().catch(() => false)) stop('forbidden')
    checking = false
  }, 15_000)
  ws.on('pong', () => { alive = true })

  function send(message: object) {
    if (!closed && ws.readyState === ws.OPEN) ws.send(JSON.stringify(message))
  }
  function stop(reason: string) {
    if (closed) return
    closed = true
    clearTimeout(timer)
    clearInterval(heartbeat)
    const running = child.exitCode === null && child.signalCode === null
    if (child.pid && !windows) {
      // Background children may outlive their group leader on shell exit.
      try { process.kill(-child.pid, 'SIGKILL') } catch { if (running) child.kill('SIGKILL') }
    } else if (child.pid && running) {
      killOwnedProcessTree(child.pid, () => child.kill('SIGKILL'))
    }
    if (ws.readyState === ws.OPEN) ws.close(1000, reason)
  }
  function idle() {
    clearTimeout(timer)
    timer = setTimeout(() => stop('idle'), IDLE_MS)
  }
  function append(data: string) {
    if (output.length + data.length > OUTPUT_LIMIT) truncated = true
    output += data.slice(0, OUTPUT_LIMIT - output.length)
  }

  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (data: string) => { if (marker) append(data) })
  child.stdout.on('data', (data: string) => {
    if (!marker || closed) return
    // A completion record can span chunks. Keep just enough suffix to find
    // it even when the visible output has already reached its limit.
    const chunk = tail + data
    const end = chunk.indexOf(marker)
    const newline = end < 0 ? -1 : chunk.indexOf('\n', end)
    if (newline < 0) {
      const boundary = Math.max(0, chunk.length - marker.length - 16)
      append(chunk.slice(0, boundary))
      tail = chunk.slice(boundary)
      return
    }
    const status = chunk.slice(end + marker.length, newline).trim()
    if (!/^-?\d+$/.test(status)) return stop('invalid_response')
    append(chunk.slice(0, end))
    send({ type: 'result', output, exit_code: Number(status), truncated })
    busy = truncated = false
    marker = output = tail = ''
    idle()
  })
  child.once('error', () => stop('unavailable'))
  child.stdin.on('error', () => stop('exited'))
  child.once('exit', () => stop('exited'))
  ws.once('close', () => stop('closed'))
  ws.once('error', () => stop('disconnected'))
  ws.on('message', async raw => {
    if (closed || busy || !Buffer.isBuffer(raw) || raw.length > 64 * 1024) return stop('invalid_request')
    let request
    try { request = JSON.parse(raw.toString()) } catch { return stop('invalid_request') }
    const { command, timeout_ms } = request ?? {}
    if (typeof command !== 'string' || !command.trim() || command.length > 8192 || command.includes('\0')
      || !Number.isInteger(timeout_ms) || timeout_ms < 1000 || timeout_ms > 600_000) return stop('invalid_request')
    busy = true
    clearTimeout(timer)
    timer = setTimeout(() => stop('timeout'), timeout_ms)
    if (!await authorized().catch(() => false)) return stop('forbidden')
    if (closed) return
    marker = 'studio-' + randomUUID() + ':'
    // Keep the command and its completion record in one shell input. A command
    // that tries to read from stdin cannot consume the next MCP request.
    const quoted = command.replace(/'/g, windows ? "''" : "'\\''")
    if (windows) {
      const script = quoted.replace(/\r?\n/g, "' + [char]10 + '")
      child.stdin.write(`$global:LASTEXITCODE=0; try { . ([scriptblock]::Create('${script}')) *>&1 | Out-Default; $rc=if ($LASTEXITCODE) {$LASTEXITCODE} elseif ($?) {0} else {1} } catch { $rc=1; Write-Output $_ }; [Console]::WriteLine('${marker}'+$rc)\r\n`)
    } else {
      child.stdin.write(`eval '${quoted}' </dev/null 2>&1; printf '${marker}%s\\n' "$?"\n`)
    }
  })
  child.once('spawn', () => {
    if (closed) return
    if (windows) child.stdin.write('[Console]::InputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\r\n')
    idle()
    send({ type: 'ready', shell, idle_ms: IDLE_MS })
  })
}

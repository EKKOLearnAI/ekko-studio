import { randomUUID } from 'node:crypto'
import type { AuthenticatedUser } from '../../public/auth'
import type { TranscriptMessage } from '../../repositories/session-store'
import { importTranscript } from './control'

export class DeviceSessionError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

interface Transcript {
  device_id: string
  session_id: string
  title: string
  profile: string
  messages: TranscriptMessage[]
  message_count: number
}

const pending = new Map<string, (result: unknown) => void>()
function receive(message: unknown) {
  const reply = message as { type?: string; id?: string; result?: unknown }
  if (reply?.type === 'studio-device-result' && reply.id) pending.get(reply.id)?.(reply.result)
}
function disconnected() {
  for (const finish of pending.values()) finish(undefined)
}

// The server never receives passwords, tokens, bridge keys or a caller-supplied URL.
function queryDesktop(query: Record<string, unknown>, signal?: AbortSignal, timeout = 55_000): Promise<unknown> {
  if (process.env.HERMES_DESKTOP !== 'true' || !process.send || !process.connected) {
    throw new DeviceSessionError(503, 'Open the local Ekko Studio Desktop app to use connected devices')
  }
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    function cancel() {
      try { process.send?.({ type: 'studio-device-cancel', id }, () => {}) } catch { /* already disconnected */ }
      finish(undefined)
    }
    const timer = setTimeout(cancel, timeout)
    function finish(result: unknown) {
      if (!pending.delete(id)) return
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      if (!pending.size) {
        process.off('message', receive)
        process.off('disconnect', disconnected)
      }
      if (result === undefined) reject(new DeviceSessionError(503, 'Desktop device service unavailable'))
      else if (result === null) reject(new DeviceSessionError(502, 'Could not read the device or session. Check connectivity, automatic login and session access.'))
      else resolve(result)
    }
    if (!pending.size) {
      process.on('message', receive)
      process.on('disconnect', disconnected)
    }
    pending.set(id, finish)
    if (signal?.aborted) return finish(undefined)
    signal?.addEventListener('abort', cancel, { once: true })
    try { process.send!({ type: 'studio-device-query', id, query }, error => { if (error) finish(undefined) }) }
    catch { finish(undefined) }
  })
}

function invalid(): never { throw new DeviceSessionError(400, 'Invalid device session arguments') }
function integer(value: unknown, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) invalid()
  return value
}

const terminalErrors: Record<string, [number, string]> = {
  disabled: [403, 'Remote terminal access is off. The user can enable it in Desktop device settings.'],
  forbidden: [403, 'Remote terminal requires an active administrator login on the destination.'],
  stale: [409, 'That terminal is no longer active in this chat.'],
  busy: [409, 'A command is already running in this terminal.'],
  limit: [409, 'This device already has four MCP terminals. Close an unused terminal or wait for idle cleanup.'],
  cancelled: [409, 'Terminal operation cancelled.'],
  closed: [502, 'The remote shell closed. Command outcome may be unknown. Do not retry automatically.'],
  timeout: [504, 'Command timed out and the terminal was closed. Do not retry automatically.'],
  unavailable: [502, 'Cannot connect to the remote terminal. Check the device, login and Studio version.'],
}

export async function deviceSessions(user: AuthenticatedUser, profile: string, input: unknown, signal: AbortSignal,
  resolveChat: (context: unknown) => string) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid()
  const args = input as Record<string, unknown>
  const { action, device_id, remote_session_id, remote_profile } = args
  if (action === 'list') return queryDesktop({ action, userId: user.id })
  if (typeof device_id !== 'string' || !/^(?:peer|manual):[^\s/?#]{1,128}$/.test(device_id)) invalid()
  if (action === 'terminal_open' || action === 'terminal_close' || action === 'terminal_exec') {
    const allowed = ['action', 'device_id', 'context_id']
    if (action !== 'terminal_open') allowed.push('terminal_id')
    if (action === 'terminal_exec') allowed.push('command', 'timeout_ms')
    if (Object.keys(args).some(key => !allowed.includes(key))) invalid()
    const { command, terminal_id, context_id } = args
    if (terminal_id !== undefined && (typeof terminal_id !== 'string' || !/^[a-f0-9-]{36}$/.test(terminal_id))) invalid()
    if (action === 'terminal_exec' && (typeof command !== 'string' || !command.trim() || command.length > 8192 || command.includes('\0'))) invalid()
    const timeout_ms = integer(args.timeout_ms ?? 30_000, 1000, 600_000)
    const scope = JSON.stringify([user.id, profile, resolveChat(context_id)])
    const result = await queryDesktop({ action, device_id, userId: user.id, scope, terminal_id, command, timeout_ms },
      signal, timeout_ms + 35_000) as { terminal_error?: string }
    if (result.terminal_error) {
      const [status, message] = terminalErrors[result.terminal_error] || terminalErrors.unavailable
      throw new DeviceSessionError(status, message)
    }
    return result
  }
  if (action === 'sessions') {
    if (remote_profile !== undefined && (typeof remote_profile !== 'string' || !remote_profile.trim() || remote_profile.length > 256)) invalid()
    return queryDesktop({ action, device_id, remote_profile,
      offset: integer(args.offset ?? 0, 0, 1_000_000), limit: integer(args.limit ?? 50, 1, 100) })
  }
  if ((action !== 'context' && action !== 'import') || typeof remote_session_id !== 'string'
    || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,255}$/.test(remote_session_id)) invalid()
  if (action === 'import' && args.turns !== undefined) invalid()
  const turns = args.turns === undefined ? undefined : integer(args.turns, 1, 1000)
  // Both operations fetch the full cleaned context. Preview limits only apply
  // to the response, never to the persisted copy.
  const transcript = await queryDesktop({ action: 'context', device_id, remote_session_id }) as Transcript
  if (transcript.device_id !== device_id || transcript.session_id !== remote_session_id
    || !Array.isArray(transcript.messages) || transcript.message_count !== transcript.messages.length) {
    throw new DeviceSessionError(502, 'Incomplete device transcript')
  }
  const { messages, title } = transcript
  if (action === 'import') {
    if (signal.aborted) throw new DeviceSessionError(409, 'Request cancelled before import')
    if (!messages.length) throw new DeviceSessionError(422, 'No visible conversation to import')
    const { session } = importTranscript(user, profile, title, messages)
    return { device_id, remote_session_id, session_id: session.id, profile, title: session.title, message_count: session.message_count }
  }
  if (!turns) return transcript
  let start = messages.length
  let remaining = turns
  while (start && remaining) if (messages[--start].role === 'user') remaining--
  return { ...transcript, messages: messages.slice(start), message_count: messages.length - start, total: messages.length }
}

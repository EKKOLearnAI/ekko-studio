import type { DeviceLogins, LoginTarget } from './device-login'
import type { DesktopRemoteDevices } from './remote-devices'
import { peerServerUrl, type StudioNetwork } from './studio-network'

export type DeviceQuery =
  | { action: 'list'; userId?: number }
  | { action: 'sessions'; device_id: string; offset: number; limit: number; remote_profile?: string }
  | { action: 'context'; device_id: string; remote_session_id: string }

interface Target {
  device_id: string
  name: string
  login: LoginTarget
  address: string
}

const maxBytes = 16 * 1024 * 1024

async function json(response: Response) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel()
    throw new Error('DEVICE_READ_FAILED')
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if ((size += value.length) > maxBytes) {
      await reader.cancel()
      throw new Error('DEVICE_READ_FAILED')
    }
    chunks.push(value)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function label(value: unknown) {
  return typeof value === 'string' ? value.slice(0, 500) : ''
}

// A transcript is plain text. Never reinterpret a remote attachment path as
// a local file or persist tool blocks embedded in structured message content.
function visibleText(content: string) {
  if (!/^\s*[\[{]/.test(content)) return content
  let parsed
  try { parsed = JSON.parse(content) } catch { return content }
  const parts = Array.isArray(parsed) ? parsed : parsed.content
  if (!Array.isArray(parts) || !parts.some(p => ['text', 'file', 'image', 'image_url', 'input_image',
    'tool_call', 'tool_use', 'tool_result', 'function_call', 'function_call_output', 'thinking', 'reasoning'].includes(p?.type))) return content
  return parts.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n')
}

function context(data: any, id: string) {
  if (data?.session_id !== id || !Array.isArray(data.messages)
    || (data.message_count != null && data.message_count !== data.messages.length)) throw new Error('DEVICE_INVALID_SESSION')
  const messages = []
  for (const row of data.messages) {
    if (row?.role !== 'user' && row?.role !== 'assistant') continue
    if (typeof row.content !== 'string') throw new Error('DEVICE_INVALID_SESSION')
    const content = visibleText(row.content)
    if (!content.trim()) continue
    messages.push({ role: row.role, content, timestamp: Number.isFinite(row.timestamp) ? row.timestamp : 0 })
  }
  return { session_id: id, title: label(data.title), profile: label(data.profile), source: label(data.source), messages, message_count: messages.length }
}

async function read(target: Target, query: DeviceQuery, logins: DeviceLogins, network: Pick<StudioNetwork, 'acquire'>, lifetime: AbortSignal) {
  const { login, device_id, name } = target
  const peer = 'peerId' in login
  const signal = AbortSignal.any([logins.lifetime(login), AbortSignal.timeout(query.action === 'list' ? 8000 : 25_000),
    ...(peer ? [lifetime] : [])])
  signal.throwIfAborted()
  const bridge = peer ? await network.acquire(login.peerId) : undefined
  try {
    const url = bridge?.url ?? target.address
    const headers: Record<string, string> = {}
    if (bridge) headers['X-Ekko-Window'] = bridge.key
    const get = async (path: string) => {
      const body = await json(await fetch(url + path, { headers, redirect: 'error', cache: 'no-store', signal }))
      signal.throwIfAborted()
      return body
    }
    if ((await get('/health/ready'))?.status !== 'ready') throw new Error('DEVICE_UNAVAILABLE')
    const token = await logins.prelogin(login, bridge, signal)
    if (!token) throw new Error('DEVICE_UNAVAILABLE')
    headers.Authorization = 'Bearer ' + token
    if (query.action === 'context') {
      const id = query.remote_session_id
      const data = await get('/api/studio/sessions/' + encodeURIComponent(id) + '/context')
      return { device_id, ...context(data, id) }
    }
    // Check the actual session permission before advertising an online device.
    const { limit, offset, remote_profile } = query.action === 'list' ? { limit: 1, offset: 0, remote_profile: '' } : query
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) })
    if (remote_profile) params.set('profile', remote_profile)
    const data = await get('/api/studio/sessions?' + params)
    if (!Array.isArray(data?.sessions)) throw new Error('DEVICE_READ_FAILED')
    if (query.action === 'list') return { device_id, name, connection: peer ? 'tailscale' : 'manual' }
    const sessions = data.sessions.slice(0, limit).map((s: any) => ({
      session_id: label(s.id), title: label(s.title), profile: label(s.profile), source: label(s.source),
      message_count: Number(s.message_count) || 0, last_active: Number(s.last_active) || 0,
    }))
    return { device_id, sessions, offset, limit, total: Number(data.total) || sessions.length, hasMore: !!data.hasMore }
  } finally {
    bridge?.release()
  }
}

export async function readDeviceSessions(query: DeviceQuery, devices: Pick<DesktopRemoteDevices, 'state' | 'peerName'>,
  logins: DeviceLogins, network: Pick<StudioNetwork, 'state' | 'acquire'>, lifetime: AbortSignal, localURL: string, terminalDevices?: string[]) {
  const id = query.action === 'list' ? undefined : query.device_id
  const targets: Target[] = []
  const peerId = id?.startsWith('peer:') ? id.slice('peer:'.length) : undefined
  const state = id && !peerId ? undefined : await network.state(undefined, peerId).catch(() => undefined)
  for (const peer of state?.peers ?? []) {
    const login = { peerId: peer.id }
    const device_id = 'peer:' + peer.id
    if ((id && id !== device_id) || !peer.online || peer.unreachable || !logins.has(login)) continue
    targets.push({ device_id, name: devices.peerName(peer), address: peerServerUrl(peer.ip), login })
  }
  for (const device of devices.state().devices) {
    const device_id = 'manual:' + device.id
    const address = device.serverUrl
    if ((id && id !== device_id) || !logins.has(device) || new URL(address).origin !== address
      || address === new URL(localURL).origin || targets.some(t => t.address === address)) continue
    targets.push({ device_id, name: device.name, address, login: device })
  }
  if (query.action !== 'list') {
    if (!targets.length) throw new Error('DEVICE_UNAVAILABLE')
    return read(targets[0], query, logins, network, lifetime)
  }
  const results = new Map<string, Awaited<ReturnType<typeof read>>>()
  let index = 0
  const worker = async () => {
    while (index < targets.length) {
      const target = targets[index++]
      try { results.set(target.device_id, await read(target, query, logins, network, lifetime)) }
      catch { /* A single unreachable device or expired password does not fail discovery. */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, targets.length) }, worker))
  const visible = targets.map(t => results.get(t.device_id)).filter(Boolean)
  return { count: results.size, devices: terminalDevices ? visible.map(device => ({
    ...device, terminal_enabled: terminalDevices.includes(device!.device_id),
  })) : visible }
}

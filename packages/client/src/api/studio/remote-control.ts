import { io, type Socket } from 'socket.io-client'
import { cloudPost, validDisplayKey } from './website-account'

const cloud = 'https://api.ekkostudio.xyz'
type Pairing = { machineId: string; preconnectId: string; matchingCode: string }

export function readCloudPairing(text: string): Pairing | null {
  if (!text || text.length > 1024) return null
  try {
    const code = JSON.parse(text)
    if (code?.t !== 'hsac' || code.v !== 1 || code.c !== 'cloud' || !Number.isSafeInteger(code.e)
      || code.e * 1000 <= Date.now() || typeof code.m !== 'string' || !/^hwui_[A-Za-z0-9_-]{16,64}$/.test(code.m)
      || typeof code.p !== 'string' || !/^[a-f0-9-]{36}$/i.test(code.p)
      || typeof code.k !== 'string' || !/^[a-zA-Z0-9_-]{32,128}$/.test(code.k)) return null
    return { machineId: code.m, preconnectId: code.p, matchingCode: code.k }
  } catch { return null }
}

export type CloudDevice = { machineId: string; connectionId: string; name: string; online: boolean }

export async function listDevices(): Promise<CloudDevice[]> {
  const { devices } = await cloudPost('remote/devices')
  if (!Array.isArray(devices)) throw new Error('remote_unavailable')
  return devices
}

export async function pairDevice(pairing: Pairing): Promise<string> {
  const { connectionId, machineId } = await cloudPost('remote/pair', { pairing })
  if (!connectionId || machineId !== pairing.machineId) throw new Error('remote_unavailable')
  return connectionId
}

export async function removeDevice(connectionId: string) {
  await cloudPost('remote/remove', { connectionId })
}

export async function connectDevice(device: CloudDevice) {
  const { ticket, machineId, expiresAt } = await cloudPost('remote/connect', { connectionId: device.connectionId })
  if (!validDisplayKey(ticket) || machineId !== device.machineId || !Number.isFinite(expiresAt)
    || expiresAt <= Date.now()) throw new Error('remote_unavailable')
  return { ticket, expiresAt: Number(expiresAt) }
}

export function createRemoteSocket(machineId: string, token: string) {
  return io(cloud + '/app-relay', {
    autoConnect: false, forceNew: true, transports: ['websocket'], reconnection: false, timeout: 10000,
    auth: { role: 'studio-remote', machineId, token },
  })
}

export type RemoteRequest = { method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH'; body?: unknown; profile?: string }
let sequence = 0

// This transport is deliberately separate from the authenticated local request client.
export async function relayRequest<T>(socket: Socket, path: string, options: RemoteRequest = {}): Promise<T> {
  if (!socket.connected || !path.startsWith('/api/')) throw new Error('remote_unavailable')
  const response = await socket.timeout(30000).emitWithAck('http.request', {
    id: 'studio-' + (++sequence), method: options.method || 'GET', path,
    headers: { accept: 'application/json', ...(options.profile ? { 'x-hermes-profile': options.profile } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: options.body,
  })
  if (!socket.connected || response?.error || !(response?.status >= 200 && response.status < 300)) {
    throw new Error(response?.error?.code || 'remote_request_failed')
  }
  return (typeof response.body === 'string' && response.body ? JSON.parse(response.body) : response.body) as T
}

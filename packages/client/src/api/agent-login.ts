import { getApiKey, request } from './client'
import { desktopBridge } from '@/utils/desktop-bridge'

async function localSessionProof(token: string): Promise<string | undefined> {
  const desktop = desktopBridge()
  if (!desktop?.isDesktop || desktop.remoteMode || !['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname)) return
  try {
    const body = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    const claims = JSON.parse(atob(body))
    if (claims.type !== 'access' || claims.purpose !== undefined) return
    const secret = await desktop.getToken()
    if (!secret) return
    const bytes = new TextEncoder()
    const key = await crypto.subtle.importKey('raw', bytes.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    const minute = Math.floor(Date.now() / 60_000)
    const signature = await crypto.subtle.sign('HMAC', key, bytes.encode(`studio-agent-login:${minute}:${token}`))
    const digest = btoa(String.fromCharCode(...new Uint8Array(signature))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return `${minute}.${digest}`
  } catch {
    return undefined
  }
}

export async function agentLoginRequest<T>(path: string, options: Pick<RequestInit, 'method' | 'body'> = {}): Promise<T> {
  const proof = await localSessionProof(getApiKey())
  return proof
    ? request<T>(path, { ...options, redirect: 'error', headers: { 'X-Studio-Agent-Login': proof } })
    : request<T>(path, options)
}

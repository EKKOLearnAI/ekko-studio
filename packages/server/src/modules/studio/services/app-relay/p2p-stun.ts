import { randomBytes } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

const fakeIPv4 = (address: string) => /^198\.(?:18|19)\./.test(address)
const usableIPv4 = (address: string) => isIP(address) === 4 && !fakeIPv4(address)
  && !/^(?:0\.|127\.|169\.254\.)/.test(address) && Number(address.split('.')[0]) < 224

const STUN_MAGIC_COOKIE = 0x2112a442
const STUN_BINDING_REQUEST = 0x0001
const STUN_BINDING_SUCCESS = 0x0101
const CACHE_TTL_MS = 60_000

const DOH_ENDPOINTS = [
  (host: string) => `https://223.5.5.5/resolve?name=${encodeURIComponent(host)}&type=A`,
  (host: string) => `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`,
]

export interface ResolveP2PSTUNOptions {
  timeoutMs?: number
  bindAddress?: string
  probe?: boolean
}

export interface P2PSTUNDiagnostics {
  configured: number
  resolved: number
  probed: number
  reachable: number
  fakeIPHosts: number
  encryptedDNSHosts: number
}

interface CacheEntry {
  expiresAt: number
  result: { urls: string[]; diagnostics: P2PSTUNDiagnostics }
}

const stunCache = new Map<string, CacheEntry>()

export function clearP2PSTUNCache(): void {
  stunCache.clear()
}

async function resolveViaDoH(host: string, signal: AbortSignal): Promise<string | undefined> {
  const attempts = DOH_ENDPOINTS.map(async buildUrl => {
    const response = await fetch(buildUrl(host), {
      headers: { accept: 'application/dns-json' },
      signal,
    })
    if (!response.ok) throw new Error(`doh_http_${response.status}`)
    const data = await response.json() as { Status?: number; Answer?: { type: number; data: string }[] }
    if (data.Status === 0 && Array.isArray(data.Answer)) {
      const address = data.Answer.find(item => item.type === 1 && usableIPv4(item.data))?.data
      if (address) return address
    }
    throw new Error('doh_no_answer')
  })
  try {
    return await Promise.any(attempts)
  } catch {
    return undefined
  }
}

function parseIPv4StunEndpoint(url: string): { host: string; port: number } | null {
  const match = /^stun:(\d+\.\d+\.\d+\.\d+)(?::(\d+))?$/.exec(url)
  if (!match || !usableIPv4(match[1])) return null
  const port = Number(match[2] || 3478)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host: match[1], port }
}

async function probeStunEndpoint(url: string, bindAddress: string | undefined, timeoutMs: number): Promise<boolean> {
  const endpoint = parseIPv4StunEndpoint(url)
  if (!endpoint || timeoutMs <= 0) return false
  return new Promise<boolean>(resolve => {
    const socket = createSocket('udp4')
    const txId = randomBytes(12)
    const packet = Buffer.alloc(20)
    packet.writeUInt16BE(STUN_BINDING_REQUEST, 0)
    packet.writeUInt16BE(0, 2)
    packet.writeUInt32BE(STUN_MAGIC_COOKIE, 4)
    txId.copy(packet, 8)
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { socket.close() } catch { /* ignore */ }
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    socket.on('message', msg => {
      if (msg.length >= 20
        && msg.readUInt16BE(0) === STUN_BINDING_SUCCESS
        && msg.readUInt32BE(4) === STUN_MAGIC_COOKIE
        && msg.subarray(8, 20).equals(txId)) {
        finish(true)
      }
    })
    socket.on('error', () => finish(false))
    const send = () => {
      try { socket.send(packet, endpoint.port, endpoint.host, err => { if (err) finish(false) }) }
      catch { finish(false) }
    }
    try {
      if (bindAddress && isIP(bindAddress) === 4) {
        socket.bind({ address: bindAddress, port: 0 }, send)
      } else {
        socket.bind(0, send)
      }
    } catch {
      finish(false)
    }
  })
}

async function probeStunEndpoints(urls: string[], bindAddress: string | undefined, timeoutMs: number): Promise<string[]> {
  const candidates = urls.filter(url => parseIPv4StunEndpoint(url) !== null)
  if (!candidates.length || timeoutMs <= 0) return []
  return new Promise<string[]>(resolve => {
    const reachable: string[] = []
    let remaining = candidates.length
    let settleTimer: NodeJS.Timeout | undefined
    let finished = false
    const done = () => {
      if (finished) return
      finished = true
      if (settleTimer) clearTimeout(settleTimer)
      resolve(reachable)
    }
    for (const url of candidates) {
      void probeStunEndpoint(url, bindAddress, timeoutMs).then(ok => {
        if (ok) {
          reachable.push(url)
          if (!settleTimer) settleTimer = setTimeout(done, 120)
        }
        remaining--
        if (remaining === 0) done()
      })
    }
  })
}

// Bound UDP sockets cannot use a TUN's synthetic DNS addresses, and werift only
// uses the first STUN server in iceServers. Resolve real IPv4 endpoints (using
// DoH fallback under Fake-IP DNS) and probe reachability in parallel so werift
// always receives a working STUN server first while keeping LAN fallback intact.
export async function resolveP2PSTUN(
  urls: string[],
  timeoutOrOptions: number | ResolveP2PSTUNOptions = 1800,
): Promise<{
  urls: string[]
  diagnostics: P2PSTUNDiagnostics
}> {
  if (!urls.length) {
    return {
      urls: [],
      diagnostics: { configured: 0, resolved: 0, probed: 0, reachable: 0, fakeIPHosts: 0, encryptedDNSHosts: 0 },
    }
  }
  const options: ResolveP2PSTUNOptions = typeof timeoutOrOptions === 'number'
    ? { timeoutMs: timeoutOrOptions, probe: false }
    : timeoutOrOptions
  const timeoutMs = options.timeoutMs ?? 1800
  const shouldProbe = options.probe !== false
  const cacheKey = shouldProbe ? `${options.bindAddress || ''}|${urls.join(',')}` : ''
  if (cacheKey) {
    const cached = stunCache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) {
      return { urls: [...cached.result.urls], diagnostics: { ...cached.result.diagnostics } }
    }
  }

  const startedAt = Date.now()
  const dnsBudgetMs = shouldProbe ? Math.min(1200, timeoutMs) : timeoutMs
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), dnsBudgetMs)
  const results = await Promise.all(urls.map(async url => {
    const unchanged = { url, fakeIP: false, encryptedDNS: false, resolved: false }
    const match = /^stun:([^:[\]?]+)(?::(\d+))?$/.exec(url)
    if (!match || isIP(match[1])) return unchanged
    const host = match[1].toLowerCase(), port = match[2] || '3478'
    const resolve = async () => {
      let fakeIP = false
      let address: string | undefined
      try {
        const addresses = await lookup(host, { all: true, family: 4 })
        if (controller.signal.aborted) return unchanged
        fakeIP = addresses.some(item => fakeIPv4(item.address))
        unchanged.fakeIP = fakeIP
        address = addresses.find(item => usableIPv4(item.address))?.address
      } catch {
        // Fall through to DoH when local DNS fails or rejects the query.
      }
      let encryptedDNS = false
      if (!address && !controller.signal.aborted) {
        address = await resolveViaDoH(host, controller.signal)
        encryptedDNS = Boolean(address)
      }
      return { url: address ? `stun:${address}:${port}` : url, fakeIP, encryptedDNS, resolved: Boolean(address) }
    }
    let stop!: () => void
    const timeout = new Promise<typeof unchanged>(resolve => {
      stop = () => resolve(unchanged)
      controller.signal.addEventListener('abort', stop, { once: true })
    })
    try { return await Promise.race([resolve(), timeout]) }
    catch { return unchanged }
    finally { controller.signal.removeEventListener('abort', stop) }
  }))
  clearTimeout(timer)

  const resolvedLiterals = [...new Set(
    results.filter(result => result.resolved || /^stun:(?:\d+\.|\[)/.test(result.url)).map(result => result.url),
  )]
  const probeCandidates = resolvedLiterals.filter(url => parseIPv4StunEndpoint(url) !== null)
  let reachable: string[] = []
  if (shouldProbe && probeCandidates.length > 0) {
    const remainingMs = Math.max(400, Math.min(1200, timeoutMs - (Date.now() - startedAt) + 600))
    reachable = await probeStunEndpoints(probeCandidates, options.bindAddress, remainingMs)
  }

  const orderedUrls = [...new Set([...reachable, ...resolvedLiterals, ...urls])]
  const diagnostics: P2PSTUNDiagnostics = {
    configured: urls.length,
    resolved: results.filter(result => result.resolved).length,
    probed: shouldProbe ? probeCandidates.length : 0,
    reachable: reachable.length,
    fakeIPHosts: results.filter(result => result.fakeIP).length,
    encryptedDNSHosts: results.filter(result => result.encryptedDNS).length,
  }
  const output = { urls: orderedUrls, diagnostics }
  if (cacheKey && reachable.length > 0) {
    stunCache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, result: output })
  }
  return output
}

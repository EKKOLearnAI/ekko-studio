import { randomUUID } from 'crypto'
import * as http from 'http'
import * as https from 'https'
import type { Socket } from 'net'
import { connect as connectTls } from 'tls'

const SYSTEM_PROXY_TIMEOUT_MS = 3000

interface LoginRequest {
  method: 'POST'
  headers: Record<string, string>
  body: string
  signal: AbortSignal
}

// SOCKS proxies would need an extra dependency.
const supported = (proxy: unknown): proxy is string => typeof proxy === 'string' && /^https?:\/\//i.test(proxy)

function environmentProxy(): string | undefined {
  const { HTTPS_PROXY, https_proxy, ALL_PROXY, all_proxy } = process.env
  return [HTTPS_PROXY, https_proxy, ALL_PROXY, all_proxy].find(supported)
}

function bypassesProxy(host: string): boolean {
  return (process.env.NO_PROXY ?? process.env.no_proxy ?? '').split(/[\s,]+/).filter(Boolean)
    .map(entry => entry.toLowerCase().replace(/^\*?\./, ''))
    .some(entry => entry === '*' || host === entry || host.endsWith(`.${entry}`))
}

// Only Electron can read the system proxy. Ask on every request: people switch
// their proxy on or off while Studio is open.
function systemProxy(url: string): Promise<string | undefined> {
  if (process.env.HERMES_DESKTOP !== 'true' || !process.send || !process.connected) return Promise.resolve(undefined)
  const id = randomUUID()
  return new Promise(resolve => {
    const finish = (proxy?: unknown) => {
      clearTimeout(timer)
      process.off('message', receive)
      resolve(supported(proxy) ? proxy : undefined)
    }
    const receive = (message: unknown) => {
      const reply = message as { type?: string; id?: string; proxy?: unknown } | null
      if (reply?.type === 'system-proxy-result' && reply.id === id) finish(reply.proxy)
    }
    // An older Desktop does not answer; fall back to a direct connection.
    const timer = setTimeout(finish, SYSTEM_PROXY_TIMEOUT_MS)
    process.on('message', receive)
    try { process.send!({ type: 'system-proxy-query', id, url }, (error: Error | null) => { if (error) finish() }) }
    catch { finish() }
  })
}

function openTunnel(proxyUrl: string, host: string, signal: AbortSignal): Promise<Socket> {
  const proxy = new URL(proxyUrl)
  const target = `${host}:443`
  const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
  return new Promise((resolve, reject) => {
    const req = (proxy.protocol === 'https:' ? https : http).request({
      method: 'CONNECT',
      host: proxy.hostname.replace(/^\[|\]$/g, ''),
      port: proxy.port || undefined,
      path: target,
      headers: {
        host: target,
        ...(proxy.username ? { 'proxy-authorization': `Basic ${Buffer.from(credentials).toString('base64')}` } : {}),
      },
      agent: false,
      signal,
    })
    req.on('connect', (res, socket) => {
      if (res.statusCode === 200) return resolve(socket)
      socket.destroy()
      reject(new Error(`Proxy refused the connection: ${res.statusCode}`))
    })
    req.on('error', reject)
    req.end()
  })
}

/** fetch() for the Codex device login that also honours the configured proxy, which Node's fetch ignores. */
export async function codexLoginFetch(url: string, init: LoginRequest): Promise<Response> {
  const host = new URL(url).hostname
  const proxy = bypassesProxy(host) ? undefined : environmentProxy() ?? await systemProxy(url)
  if (!proxy) return fetch(url, init)

  try {
    const socket = await openTunnel(proxy, host, init.signal)
    return await new Promise<Response>((resolve, reject) => {
      const req = https.request(url, {
        method: init.method,
        headers: { ...init.headers, 'Content-Length': String(Buffer.byteLength(init.body)) },
        createConnection: () => connectTls({ socket, servername: host }),
        signal: init.signal,
      }, async res => {
        try {
          const chunks: Buffer[] = []
          for await (const chunk of res) chunks.push(chunk)
          resolve(new Response(Buffer.concat(chunks), { status: res.statusCode }))
        } catch (error) { reject(error) }
      })
      req.on('error', reject)
      req.end(init.body)
    })
  } catch (error) {
    // Report a timeout the same way fetch() does.
    throw init.signal.aborted ? init.signal.reason : error
  }
}

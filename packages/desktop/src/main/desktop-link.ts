import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { isIP } from 'node:net'
import type { WebSocket } from 'ws'
import { accountToken } from './peer-login'
import type { StudioNetwork } from './studio-network'

const path = '/_ekko/desktop/v1'
export const maxFrame = 768 * 1024
export type DesktopPeer = { id: string; name: string; ip: string }

function sockets(root: string): typeof import('ws') {
  return createRequire(join(root, 'package.json'))('ws')
}

// Reuse Studio's interactive super-admin and non-default-password policy.
// This call never goes through a user-supplied URL, renderer, or HTTP redirect.
export async function verifyDesktopLogin(origin: string, token: string) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || !accountToken(token)) return false
  const response = await fetch(origin + '/api/auth/private-network', {
    headers: { Authorization: 'Bearer ' + token, 'X-Studio-Private-Network': '1' },
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) return false
  const body = await response.json() as { user?: { role?: string }; ready?: boolean }
  return body.user?.role === 'super_admin' && body.ready === true
}

export class DesktopHost {
  private server?: Server
  private active?: WebSocket
  private readonly key = randomBytes(32).toString('hex')

  constructor(private readonly network: StudioNetwork, private readonly origin: string,
    private readonly available: () => boolean, private readonly incoming: (ws: WebSocket, peer: DesktopPeer, revalidate: () => Promise<boolean>) => void) {}

  async start(root: string) {
    const { WebSocketServer } = sockets(root)
    const wss = new WebSocketServer({ noServer: true, maxPayload: 2048, perMessageDeflate: false })
    const server = this.server = createServer({ headersTimeout: 5000 }, (_, res) => res.writeHead(403).end())
    server.on('upgrade', async (req, socket, head) => {
      const h = req.headers
      const key = h['x-ekko-host'], id = h['x-ekko-device'], ip = h['x-ekko-source'], name = h['x-ekko-name']
      const token = h.authorization?.startsWith('Bearer ') ? h.authorization.slice(7) : ''
      const deny = () => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      socket.on('error', () => socket.destroy())
      if (this.server !== server || req.url !== path || !this.available() || h.origin !== undefined ||
        typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key) || !timingSafeEqual(Buffer.from(key), Buffer.from(this.key)) ||
        typeof ip !== 'string' || !isIP(ip) || typeof name !== 'string' || typeof id !== 'string' ||
        !await verifyDesktopLogin(this.origin, token).catch(() => false)) return deny()
      if (socket.destroyed || this.server !== server || !this.available() || this.active) return deny()
      wss.handleUpgrade(req, socket, head, ws => {
        this.active = ws
        const revalidate = async () => this.active === ws && this.available()
          && await verifyDesktopLogin(this.origin, token).catch(() => false)
          && this.active === ws && this.available()
        const timer = setInterval(async () => {
          if (!await revalidate()) ws.terminate()
        }, 30_000)
        ws.once('close', () => {
          clearInterval(timer)
          if (this.active === ws) this.active = undefined
        })
        ws.on('error', () => ws.terminate())
        try { this.incoming(ws, { id, ip, name }, revalidate) } catch { ws.terminate() }
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (this.server !== server || !address || typeof address === 'string') return
    await this.network.registerHost(address.port, this.key)
  }

  disconnectDesktop() {
    this.active?.terminate()
  }

  stop() {
    this.disconnectDesktop()
    this.server?.close()
    this.server = undefined
  }
}

export async function connectViewer(root: string, bridge: { url: string; key: string }, token: string) {
  if (!accountToken(token)) throw new Error('DESKTOP_LOGIN')
  const { WebSocket: Socket } = sockets(root)
  const ws = new Socket(bridge.url.replace(/^http:/, 'ws:') + path, {
    headers: { Authorization: 'Bearer ' + token, 'X-Ekko-Window': bridge.key },
    perMessageDeflate: false, maxPayload: maxFrame, followRedirects: false, handshakeTimeout: 10_000,
  })
  return new Promise<WebSocket>((resolve, reject) => {
    ws.on('error', () => { ws.terminate(); reject(new Error('DESKTOP_UNAVAILABLE')) })
    ws.once('open', () => resolve(ws))
  })
}

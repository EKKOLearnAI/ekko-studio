import { createSocket } from 'node:dgram'
import { createServer } from 'node:http'
import type { NetworkInterfaceInfo } from 'node:os'
import { Server } from 'socket.io'
import { RTCPeerConnection } from 'werift'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseDarwinP2PRoutes, selectP2PNetwork } from '../../packages/server/src/modules/studio/services/app-relay/p2p-network'
import { clearP2PSTUNCache, resolveP2PSTUN } from '../../packages/server/src/modules/studio/services/app-relay/p2p-stun'
import { P2PRelaySessions, stripEndOfCandidates } from '../../packages/server/src/modules/studio/services/app-relay/p2p'
import { P2PAssembler } from '../../packages/server/src/modules/studio/services/app-relay/p2p-wire'

vi.mock('../../packages/server/src/modules/studio/public/logging', () => ({
  logger: { info() {}, warn() {}, error() {}, debug() {} },
}))
vi.mock('../../packages/server/src/modules/studio/public/system-info', () => ({
  getDeviceId: async () => 'studio-test-device',
}))
vi.mock('../../packages/server/src/modules/studio/middleware/auth', () => ({
  inspectAppUserToken: async () => ({ status: 'active' }),
}))

const iface = (address: string, family: 'IPv4' | 'IPv6' = 'IPv4'): NetworkInterfaceInfo => ({
  address,
  netmask: family === 'IPv4' ? '255.255.255.0' : 'ffff:ffff:ffff:ffff::',
  family,
  mac: '00:11:22:33:44:55',
  internal: false,
  cidr: `${address}/${family === 'IPv4' ? 24 : 64}`,
} as NetworkInterfaceInfo)

afterEach(() => {
  clearP2PSTUNCache()
  delete process.env.STUDIO_P2P_STUN_URLS
  delete process.env.STUDIO_P2P_USE_TCP
})

describe('p2p-network', () => {
  it('parses darwin netstat default routes and keeps physical uplink ranked under TUN', () => {
    const netstatV4 = [
      'Routing tables',
      'Internet:',
      'Destination        Gateway            Flags               Netif Expire',
      'default            198.18.0.1         UGSc                utun4',
      'default            192.168.1.1        UGScg               en0',
      '192.168.1          link#7             UCS                 en0',
    ].join('\n')
    const routes = parseDarwinP2PRoutes(netstatV4, '')
    expect(routes).toEqual([
      { interface: 'utun4', family: 4, metric: 0 },
      { interface: 'en0', family: 4, metric: 1 },
    ])
    const selected = selectP2PNetwork({
      en5: [iface('10.0.5.2')],
      utun4: [iface('198.18.0.1')],
      en0: [iface('192.168.1.21')],
    }, routes)
    expect(selected.iceInterfaceAddresses).toEqual({ udp4: '192.168.1.21' })
  })

  it('falls back to VPN interfaces when no physical interface has a usable address', () => {
    const selected = selectP2PNetwork({
      lo0: [{ ...iface('127.0.0.1'), internal: true }],
      tailscale0: [iface('100.64.0.12')],
    })
    expect(selected.iceInterfaceAddresses).toEqual({ udp4: '100.64.0.12' })
  })
})

describe('p2p-stun', () => {
  it('ranks a responding STUN endpoint ahead of an unreachable one', async () => {
    // Minimal RFC 5389 Binding Success responder on loopback cannot be used because
    // usableIPv4 excludes 127.0.0.1; bind to the host's first usable IPv4 address.
    const server = createSocket('udp4')
    const network = selectP2PNetwork((await import('node:os')).networkInterfaces())
    const hostIp = network.iceInterfaceAddresses?.udp4
    if (!hostIp) return
    await new Promise<void>(resolve => server.bind(0, hostIp, resolve))
    const port = server.address().port
    server.on('message', (msg, rinfo) => {
      if (msg.length >= 20 && msg.readUInt16BE(0) === 0x0001 && msg.readUInt32BE(4) === 0x2112a442) {
        const res = Buffer.alloc(20)
        res.writeUInt16BE(0x0101, 0)
        res.writeUInt16BE(0, 2)
        res.writeUInt32BE(0x2112a442, 4)
        msg.subarray(8, 20).copy(res, 8)
        server.send(res, rinfo.port, rinfo.address)
      }
    })
    try {
      const deadUrl = 'stun:203.0.113.254:3478'
      const liveUrl = `stun:${hostIp}:${port}`
      const resolved = await resolveP2PSTUN([deadUrl, liveUrl], {
        timeoutMs: 1200,
        bindAddress: hostIp,
        probe: true,
      })
      expect(resolved.urls[0]).toBe(liveUrl)
      expect(resolved.diagnostics.reachable).toBe(1)
    } finally {
      server.close()
    }
  })
})

describe('p2p negotiation', () => {
  it('strips end-of-candidates markers cleanly', () => {
    const sdp = 'v=0\r\na=candidate:1 1 udp 1 192.168.1.2 5000 typ host\r\na=end-of-candidates\r\na=mid:0\r\n'
    expect(stripEndOfCandidates(sdp)).not.toContain('a=end-of-candidates')
    expect(stripEndOfCandidates(sdp)).toContain('a=candidate:1')
  })

  it('establishes direct data channel even when answer delivery is delayed past werift initial 1.55s check timeout', async () => {
    process.env.STUDIO_P2P_STUN_URLS = ''
    const http = createServer()
    const io = new Server(http)
    io.of('/app-relay').on('connection', socket => {
      socket.emit('relay.ready', { role: 'app' })
    })
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
    const baseUrl = `http://127.0.0.1:${(http.address() as { port: number }).port}`
    const sessions = new P2PRelaySessions(baseUrl)
    const clientPc = new RTCPeerConnection({ iceServers: [] })
    try {
      const dc = clientPc.createDataChannel('ekko-relay-v1', { ordered: true })
      const assembler = new P2PAssembler()
      const ready = new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('ready_timeout')), 10_000)
        dc.onMessage.subscribe(raw => {
          const msg = assembler.receive(typeof raw === 'string' ? raw : raw.toString('utf8'))
          if (msg?.kind === 'ready') {
            clearTimeout(timer)
            resolve(msg)
          }
        })
      })
      await clientPc.setLocalDescription(await clientPc.createOffer())
      const offerSdp = clientPc.localDescription!.sdp
      const answer = await sessions.offer('owner-delayed', {
        type: 'offer',
        sdp: offerSdp,
        auth: { token: 'local-token' },
      })
      expect(answer.ok).toBe(true)
      // Simulate slow cloud signaling + mobile network latency (> werift's 1.55s initial check timeout).
      await new Promise(resolve => setTimeout(resolve, 2200))
      await clientPc.setRemoteDescription({ type: 'answer', sdp: String(answer.sdp) })
      const readyMsg = await ready
      expect(readyMsg).toEqual({ kind: 'ready', transport: 'p2p-direct', cloudSpeedLimited: false })
    } finally {
      sessions.closeAll()
      await clientPc.close().catch(() => undefined)
      await new Promise<void>(resolve => io.close(() => resolve()))
    }
  }, 15_000)
})

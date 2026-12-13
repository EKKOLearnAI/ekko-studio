import { createSocket } from 'node:dgram'
import { createServer } from 'node:http'
import type { NetworkInterfaceInfo } from 'node:os'
import { Server } from 'socket.io'
import { RTCPeerConnection, StunProtocol } from 'werift'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { getP2PNetworkConfig, parseDarwinP2PRoutes, selectP2PNetwork } from '../../packages/server/src/modules/studio/services/app-relay/p2p-network'
import { clearP2PSTUNCache, resolveP2PSTUN } from '../../packages/server/src/modules/studio/services/app-relay/p2p-stun'
import { P2PRelaySessions, stripEndOfCandidates } from '../../packages/server/src/modules/studio/services/app-relay/p2p'
import { P2PAssembler, encodeP2P, p2pFrames } from '../../packages/server/src/modules/studio/services/app-relay/p2p-wire'
import { StudioBrowserStreams } from '../../packages/server/src/modules/studio/services/app-relay/browser-tcp'

const logInfo = vi.hoisted(() => vi.fn())
vi.mock('../../packages/server/src/modules/studio/public/logging', () => ({
  logger: { info: logInfo, warn() {}, error() {}, debug() {} },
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
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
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

  it('keeps ICE-TCP opt-in so WAN hole punching prioritizes UDP candidates', async () => {
    const defaultCfg = await getP2PNetworkConfig(process.platform, {})
    expect(defaultCfg.peer.iceUseTcp).toBeUndefined()
    const optInCfg = await getP2PNetworkConfig(process.platform, { STUDIO_P2P_USE_TCP: '1' })
    expect(optInCfg.peer.iceUseTcp).toBe(true)
  })
})

describe('p2p-stun', () => {
  it('ranks a responding STUN endpoint ahead of an unreachable one', async () => {
    // Minimal RFC 5389 Binding Success responder on loopback cannot be used because
    // usableIPv4 excludes 127.0.0.1; bind to the host's first usable IPv4 address.
    const network = selectP2PNetwork((await import('node:os')).networkInterfaces())
    const hostIp = network.iceInterfaceAddresses?.udp4
    if (!hostIp) return
    const server = createSocket('udp4')
    const silent = createSocket('udp4')
    await new Promise<void>(resolve => server.bind(0, hostIp, resolve))
    await new Promise<void>(resolve => silent.bind(0, hostIp, resolve))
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
      const deadUrl = `stun:${hostIp}:${silent.address().port}`
      const liveUrl = `stun:${hostIp}:${port}`
      const resolved = await resolveP2PSTUN([deadUrl, liveUrl], {
        timeoutMs: 1200,
        bindAddress: hostIp,
        probe: true,
      })
      expect(resolved.urls[0]).toBe(liveUrl)
      expect(resolved.diagnostics.reachable).toBe(1)
    } finally {
      silent.close()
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

  async function createNegotiation() {
    logInfo.mockClear()
    vi.stubEnv('STUDIO_P2P_STUN_URLS', '')
    vi.stubEnv('STUDIO_P2P_USE_TCP', undefined)
    const http = createServer((_req, res) => res.end('Studio via peer'))
    const io = new Server(http)
    io.of('/app-relay').on('connection', socket => {
      socket.emit('relay.ready', { role: 'app' })
    })
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
    const baseUrl = `http://127.0.0.1:${(http.address() as { port: number }).port}`
    const browser = new StudioBrowserStreams(baseUrl)
    const sessions = new P2PRelaySessions(baseUrl, browser)
    const clientPc = new RTCPeerConnection({ iceServers: [] })
    onTestFinished(async () => {
      browser.closeAll()
      sessions.closeAll()
      await clientPc.close()
      await io.close()
    })
    const dc = clientPc.createDataChannel('ekko-relay-v1', { ordered: true })
    // werift falls back to Google STUN even with iceServers: [].
    for (const transport of clientPc.iceTransports) transport.connection.stunServer = undefined
    return { clientPc, dc, sessions, browser, port: Number(new URL(baseUrl).port) }
  }

  it('establishes direct data channel even when answer delivery is delayed past werift initial 1.55s check timeout', async () => {
    const { clientPc, dc, sessions } = await createNegotiation()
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
    expect(String(answer.sdp)).not.toMatch(/^a=candidate:\S+ \d+ tcp\b/im)
    // Simulate slow cloud signaling + mobile network latency (> werift's 1.55s initial check timeout).
    await new Promise(resolve => setTimeout(resolve, 2200))
    await clientPc.setRemoteDescription({ type: 'answer', sdp: String(answer.sdp) })
    const readyMsg = await ready
    expect(readyMsg).toEqual({ kind: 'ready', transport: 'p2p-direct', cloudSpeedLimited: false, browserTcpV1: true })
  }, 15_000)

  it('carries page bytes on a real peer only after the signaling owner authorized the page', async () => {
    const { clientPc, dc, sessions, browser, port } = await createNegotiation()
    const owner = 'p2p:app1'
    const assembler = new P2PAssembler()
    const messages = new Map<string, any>()
    dc.onMessage.subscribe(raw => {
      const message = assembler.receive(raw.toString())
      if (message) messages.set(message.id || message.kind, message)
    })
    await clientPc.setLocalDescription(await clientPc.createOffer())
    const answer = await sessions.offer(owner, {
      type: 'offer', sdp: clientPc.localDescription!.sdp, auth: { token: 'local-token' },
    })
    await clientPc.setRemoteDescription({ type: 'answer', sdp: String(answer.sdp) })
    await expect.poll(() => messages.get('ready')?.browserTcpV1, { timeout: 6000 }).toBe(true)
    let sequence = 0
    async function peer(frame: object) {
      const id = String(++sequence)
      const request = encodeP2P({ kind: 'request', event: 'browser.tcp', args: [frame], id })
      for (const part of p2pFrames(request, id)) dc.send(part)
      await expect.poll(() => messages.has(id), { timeout: 2000 }).toBe(true)
      return messages.get(id).args[0]
    }
    expect(await peer({ action: 'open', port })).toHaveProperty('error')
    const open = async (key: string) => {
      const result = await browser.handle(key, { action: 'open', port }, async () => true)
      if (!('session' in result) || !result.session) throw new Error('open failed')
      return result
    }
    const other = await open('p2p:other')
    expect(await peer({ action: 'connect', session: other.session })).toEqual({ error: 'port_expired' })
    const { session } = await open(owner)
    expect(await peer({ action: 'renew', session })).toHaveProperty('error')
    const { stream } = await peer({ action: 'connect', session })
    const data = Buffer.from('GET / HTTP/1.0\r\n\r\n').toString('base64')
    expect(await peer({ action: 'write', session, stream, data })).toEqual({ ok: true })
    const response = await peer({ action: 'read', session, stream })
    expect(Buffer.from(response.data, 'base64').toString()).toContain('Studio via peer')
    browser.close(owner)
    expect(await peer({ action: 'connect', session })).toEqual({ error: 'port_expired' })
  }, 18_000)

  it('re-triggers failed UDP ICE checks even after werift marks local gathering completed', async () => {
    // Drop datagrams locally so werift still runs the real ICE checks and retransmission timers.
    vi.spyOn(StunProtocol.prototype, 'sendStun').mockResolvedValue(undefined)
    const { clientPc, sessions } = await createNegotiation()
    await clientPc.setLocalDescription(await clientPc.createOffer())
    const answer = await sessions.offer('owner-repunch', {
      type: 'offer',
      sdp: clientPc.localDescription!.sdp,
      auth: { token: 'local-token' },
    })
    expect(answer.ok).toBe(true)
    const session = (sessions as unknown as { sessions: Map<string, { pc: RTCPeerConnection }> }).sessions.get('owner-repunch')
    expect(session).toBeDefined()
    const conn = session!.pc.iceTransports[0].connection
    expect(conn.stunServer).toBeUndefined()
    await expect.poll(() => conn.checkList.some(pair => pair.requestsSent > 1), { timeout: 5000 }).toBe(true)
  }, 10_000)

  it.each([
    ['redacted origins', 'raddr 0.0.0.0 rport 9', 'raddr 0.0.0.0 rport 9', false],
    ['missing origins', '', '', false],
    ['missing ports', 'raddr 10.0.0.1', 'raddr 10.0.0.1', false],
    ['different sockets', 'raddr 10.0.0.1 rport 4000', 'raddr 10.0.0.1 rport 4001', false],
    ['one known socket', 'raddr 10.0.0.1 rport 4000', 'raddr 10.0.0.1 rport 4000', true],
  ] as const)('reports remote NAT mappings for %s', async (_, first, second, symmetric) => {
    vi.spyOn(StunProtocol.prototype, 'request').mockRejectedValue(new Error('offline'))
    const { clientPc, sessions } = await createNegotiation()
    const offer = await clientPc.createOffer()
    const candidates = [first, second].map((origin, i) =>
      `a=candidate:${i + 1} 1 udp 1694498815 203.0.113.10 ${5000 + i} typ srflx ${origin}`.trimEnd(),
    )
    const answer = await sessions.offer('owner-nat', {
      type: 'offer',
      sdp: [offer.sdp.trimEnd(), ...candidates, ''].join('\r\n'),
      auth: { token: 'local-token' },
    })
    expect(answer.ok).toBe(true)
    sessions.close('owner-nat')
    const summary = logInfo.mock.calls.find(([entry]) => entry.stage === 'closed_unready')?.[0].ice
    expect(summary).toMatchObject({ remoteSrflxV4Count: 2, remoteSrflxV4Ips: 1, remoteSymmetricV4: symmetric })
  })
})

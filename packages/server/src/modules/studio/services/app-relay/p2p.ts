import { randomUUID } from 'crypto'
import { isIPv4 } from 'node:net'
import { io, type Socket } from 'socket.io-client'
import type { RTCPeerConnection, RTCDataChannel } from 'werift'
import { inspectAppUserToken } from '../../middleware/auth'
import { getDeviceId } from '../../public/system-info'
import { logger } from '../../public/logging'
import { P2PAssembler, P2P_EVENTS, encodeP2P, p2pFrames } from './p2p-wire'
import { addP2PAdvertiseCandidates, getP2PNetworkConfig } from './p2p-network'
import { resolveP2PSTUN } from './p2p-stun'
import type { StudioBrowserStreams } from './browser-tcp'

export const P2P_STUN_URLS = [
  'stun:stun.cloudflare.com:3478',
  'stun:stun.chat.bilibili.com:3478',
  'stun:stun.l.google.com:19302',
]

// werift's initial ICE checks start inside setLocalDescription(answer) before
// the answer reaches the App over signaling, and each check times out after
// ~1.55s (50+100+200+400+800ms). Re-trigger failed checks across the punch
// window so NAT hole punching overlaps with the App's checks.
const PUNCH_RETRY_DELAYS_MS = [1700, 3500, 5500, 7500, 10000, 13000]
const NEGOTIATION_CONNECT_TIMEOUT_MS = 18_000
const DISCONNECT_GRACE_MS = 5_000
const CANDIDATE_PAIR_FAILED = 4

type Session = {
  attemptId: string
  pc: RTCPeerConnection
  socket: Socket
  timer: NodeJS.Timeout
  expires: number
  channel?: RTCDataChannel
  readySent: boolean
  browserDataSeen?: boolean
  unreadyLogged?: boolean
  queue: string[]
  queued: number
  serial: number
  assembler: P2PAssembler
  inflight: number
  drain?: NodeJS.Timeout
  connectTimer?: NodeJS.Timeout
  disconnectTimer?: NodeJS.Timeout
  punchTimers: NodeJS.Timeout[]
}

function summarizeIce(pc: RTCPeerConnection) {
  let pairs = 0
  let requestsSent = 0
  let responsesReceived = 0
  let requestsReceived = 0
  let prflxRemote = 0
  const states: Record<string, number> = {}
  const stateNames = ['frozen', 'waiting', 'in_progress', 'succeeded', 'failed']
  const localSrflxV4 = new Set<string>()
  const localHostV4Subnets = new Set<string>()
  const remoteSrflxV4 = new Set<string>()
  const remoteSrflxEndpointsByOrigin = new Map<string, Set<string>>()
  let remoteSrflxV4Count = 0
  let sameLanSubnet = false
  const validPort = (port: number | undefined) => port !== undefined && Number.isInteger(port) && port > 0 && port <= 65535
  const subnet24 = (ip: string) => ip.split('.').slice(0, 3).join('.')
  for (const transport of pc.iceTransports) {
    const conn = transport.connection
    if (!conn) continue
    if (Array.isArray(conn.localCandidates)) {
      for (const c of conn.localCandidates) {
        if (!isIPv4(c?.host)) continue
        if (c.type === 'srflx') localSrflxV4.add(c.host)
        if (c.type === 'host') localHostV4Subnets.add(subnet24(c.host))
      }
    }
    if (Array.isArray(conn.remoteCandidates)) {
      for (const c of conn.remoteCandidates) {
        if (c?.type === 'prflx') prflxRemote++
        if (!isIPv4(c?.host)) continue
        if (c.type === 'host' && localHostV4Subnets.has(subnet24(c.host))) sameLanSubnet = true
        if (c.type === 'srflx') {
          remoteSrflxV4Count++
          remoteSrflxV4.add(c.host)
          // RFC 8839 §9.1 allows unrelated sockets to share the redacted origin 0.0.0.0:9.
          if (!c.relatedAddress || !isIPv4(c.relatedAddress) || c.relatedAddress === '0.0.0.0'
            || !validPort(c.relatedPort) || !validPort(c.port)) continue
          const originKey = `${c.relatedAddress}:${c.relatedPort}`
          const endpoints = remoteSrflxEndpointsByOrigin.get(originKey) || new Set<string>()
          endpoints.add(`${c.host}:${c.port}`)
          remoteSrflxEndpointsByOrigin.set(originKey, endpoints)
        }
      }
    }
    if (Array.isArray(conn.checkList)) {
      for (const pair of conn.checkList) {
        pairs++
        requestsSent += Number(pair?.requestsSent || 0)
        responsesReceived += Number(pair?.responsesReceived || 0)
        requestsReceived += Number(pair?.requestsReceived || 0)
        const key = stateNames[Number(pair?.state)] || String(pair?.state)
        states[key] = (states[key] || 0) + 1
      }
    }
  }
  const samePublicV4 = [...localSrflxV4].some(ip => remoteSrflxV4.has(ip))
  const remoteSymmetricV4 = [...remoteSrflxEndpointsByOrigin.values()].some(endpoints => endpoints.size > 1)
  return {
    connState: pc.connectionState,
    iceState: pc.iceConnectionState,
    pairs,
    requestsSent,
    responsesReceived,
    requestsReceived,
    prflxRemote,
    remoteSrflxV4Count,
    remoteSrflxV4Ips: remoteSrflxV4.size,
    remoteSymmetricV4,
    samePublicV4,
    sameLanSubnet,
    states,
  }
}

function candidateCounts(sdp: string) {
  const candidates = sdp.split(/\r?\n/).filter(line => line.startsWith('a=candidate:'))
  return {
    total: candidates.length,
    host: candidates.filter(line => /\btyp host\b/.test(line)).length,
    srflx: candidates.filter(line => /\btyp srflx\b/.test(line)).length,
    relay: candidates.filter(line => /\btyp relay\b/.test(line)).length,
    udp: candidates.filter(line => /\budp\b/i.test(line)).length,
    tcp: candidates.filter(line => /\btcp\b/i.test(line)).length,
    ipv6: candidates.filter(line => {
      const ip = line.split(/\s+/)[4] || ''
      return ip.includes(':')
    }).length,
  }
}

export function stripEndOfCandidates(sdp: string): string {
  return sdp.replace(/\r?\na=end-of-candidates(?=\r?\n|$)/g, '')
}

// The existing local relay performs every API/namespace authorization check.
// P2P replaces the network hop; it does not introduce a second API dispatcher.
export class P2PRelaySessions {
  private sessions = new Map<string, Session>()
  private offers = new Map<string, symbol>()
  constructor(private readonly localBaseUrl: string, private readonly browser?: StudioBrowserStreams) {}

  async offer(owner: string, input: Record<string, any>): Promise<Record<string, unknown>> {
    this.close(owner)
    if (process.env.STUDIO_P2P_ENABLED === '0') return { ok: false, error: 'p2p_disabled' }
    if (!owner || this.sessions.size + this.offers.size >= 32 || input.type !== 'offer' || typeof input.sdp !== 'string' || input.sdp.length > 128 * 1024
      || /\btyp relay\b/.test(input.sdp) || !input.auth?.token) return { ok: false, error: 'p2p_invalid_offer' }
    const attempt = Symbol(owner)
    this.offers.set(owner, attempt)
    try { return await this.negotiate(owner, input, attempt) }
    finally { if (this.offers.get(owner) === attempt) this.offers.delete(owner) }
  }

  private async negotiate(owner: string, input: Record<string, any>, attempt: symbol): Promise<Record<string, unknown>> {
    const localAuth = { ...input.auth, role: 'app' }
    if (input.studioUserId) {
      const token = await inspectAppUserToken(String(input.auth.token))
      if (token?.status !== 'active' || token.deviceCode !== input.auth.deviceCode || token.user?.id !== input.studioUserId || token.connectionType !== 'cloud') return { ok: false, error: 'p2p_unauthorized' }
      // Development uses a separate cloud relay identity. The authenticated
      // loopback dispatcher still expects this Studio's local device identity.
      localAuth.machineId = await getDeviceId()
    }
    if (this.offers.get(owner) !== attempt) return { ok: false, error: 'p2p_cancelled' }
    const { RTCPeerConnection: PeerConnection } = await import('werift')
    if (this.offers.get(owner) !== attempt) return { ok: false, error: 'p2p_cancelled' }
    const stun = process.env.STUDIO_P2P_STUN_URLS === undefined ? P2P_STUN_URLS : process.env.STUDIO_P2P_STUN_URLS.split(',').map(url => url.trim()).filter(Boolean)
    if (stun.some(url => !url.startsWith('stun:'))) return { ok: false, error: 'p2p_invalid_stun_config' }
    let network: Awaited<ReturnType<typeof getP2PNetworkConfig>>
    try { network = await getP2PNetworkConfig() }
    catch { return { ok: false, error: 'p2p_invalid_network_config' } }
    if (this.offers.get(owner) !== attempt) return { ok: false, error: 'p2p_cancelled' }
    const endpoints = await resolveP2PSTUN(stun, {
      timeoutMs: 1800,
      bindAddress: network.peer.iceInterfaceAddresses?.udp4,
      probe: true,
    })
    if (this.offers.get(owner) !== attempt) return { ok: false, error: 'p2p_cancelled' }
    const attemptId = randomUUID()
    logger.info({ attemptId, stage: 'offer', candidates: candidateCounts(input.sdp), stun: endpoints.diagnostics }, '[app-p2p] negotiation')
    const pc = new PeerConnection({ iceServers: endpoints.urls.map(url => ({ urls: url })), ...network.peer })
    const socket = io(`${this.localBaseUrl}/app-relay`, { auth: localAuth, transports: ['websocket'], forceNew: true, autoConnect: false, reconnection: false, timeout: 8000 })
    const session: Session = {
      attemptId,
      pc, socket,
      timer: setInterval(() => { if (this.sessions.get(owner) === session && Date.now() > session.expires) this.close(owner) }, 5000),
      expires: Date.now() + 45_000, readySent: false, queue: [], queued: 0, serial: 0, assembler: new P2PAssembler(), inflight: 0, punchTimers: [],
    }
    session.timer.unref()
    this.sessions.set(owner, session)
    this.offers.delete(owner)
    const current = () => this.sessions.get(owner) === session
    const close = () => { if (current()) this.close(owner) }
    const clearPunchTimers = () => {
      for (const timer of session.punchTimers) clearTimeout(timer)
      session.punchTimers.length = 0
      if (session.connectTimer) { clearTimeout(session.connectTimer); session.connectTimer = undefined }
    }
    socket.on('disconnect', close)
    socket.onAny((event: string, ...args: unknown[]) => {
      if (!current()) return
      if (event === 'socket.event') this.send(owner, { kind: 'event', event, args })
      if (event === 'relay.connection.deleted' || event === 'relay.access.revoked') close()
    })
    pc.connectionStateChange.subscribe(state => {
      if (!current()) return
      logger.info({ attemptId, stage: 'connection', state }, '[app-p2p] negotiation')
      if (state === 'connected') {
        clearPunchTimers()
        if (session.disconnectTimer) { clearTimeout(session.disconnectTimer); session.disconnectTimer = undefined }
      } else if (state === 'disconnected') {
        if (!session.disconnectTimer) {
          session.disconnectTimer = setTimeout(() => {
            session.disconnectTimer = undefined
            if (current() && pc.connectionState === 'disconnected') close()
          }, DISCONNECT_GRACE_MS)
          session.disconnectTimer.unref()
        }
      } else if (state === 'failed' || state === 'closed') {
        close()
      }
    })
    pc.onDataChannel.subscribe(channel => {
      if (!current() || channel.label !== 'ekko-relay-v1' || session.channel) { channel.close(); return }
      session.channel = channel
      channel.bufferedAmountLowThreshold = 256 * 1024
      channel.bufferedAmountLow.subscribe(() => { if (current()) this.drain(owner) })
      channel.stateChange.subscribe(state => {
        if (!current()) return
        if (state === 'open') {
          clearPunchTimers()
          if (!this.direct(pc)) { close(); return }
          const selected = pc.iceTransports.map(t => t.getSelectedCandidatePair()).find(Boolean)
          logger.info({
            attemptId,
            stage: 'ready',
            selected: selected ? {
              localType: /\btyp (\S+)/.exec(selected.local.candidate)?.[1],
              remoteType: /\btyp (\S+)/.exec(selected.remote.candidate)?.[1],
              protocol: /^\S+ \d+ (\S+)/.exec(selected.local.candidate)?.[1]?.toLowerCase(),
            } : undefined,
          }, '[app-p2p] negotiation')
          session.readySent = true
          this.send(owner, { kind: 'ready', transport: 'p2p-direct', cloudSpeedLimited: false, browserTcpV1: Boolean(this.browser) })
        }
        if (state === 'closed') close()
      })
      channel.onMessage.subscribe(data => { if (current()) void this.receive(owner, data) })
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('p2p_auth_timeout')), 8000)
        socket.once('relay.ready', () => { clearTimeout(timer); resolve() })
        socket.once('connect_error', error => { clearTimeout(timer); reject(error) })
        socket.connect()
      })
      if (this.sessions.get(owner) !== session) throw new Error('p2p_cancelled')
      // Hold remoteCandidatesEnd open during the punch window so werift does
      // not fail ICE after its initial 1.55s check before the App receives the answer.
      await pc.setRemoteDescription({ type: 'offer', sdp: stripEndOfCandidates(input.sdp) })
      // werift creates transports from the offer and defaults to Google STUN even
      // with iceServers: []. Honor an explicitly empty STUN list before gathering.
      if (!stun.length) {
        for (const transport of pc.iceTransports) transport.connection.stunServer = undefined
      }
      await pc.setLocalDescription(await pc.createAnswer())
      if (this.sessions.get(owner) !== session) throw new Error('p2p_cancelled')
      const sdp = addP2PAdvertiseCandidates(pc.localDescription!.sdp, network.advertiseAddresses)
      this.schedulePunchRetries(owner, session, attemptId)
      logger.info({ attemptId, stage: 'answer', candidates: candidateCounts(sdp) }, '[app-p2p] negotiation')
      return { ok: true, type: 'answer', sdp }
    } catch (error) {
      logger.warn({ attemptId, stage: 'failed', error: error instanceof Error ? error.message : String(error) }, '[app-p2p] negotiation')
      if (this.sessions.get(owner) === session) this.close(owner)
      return { ok: false, error: 'p2p_unavailable' }
    }
  }

  private schedulePunchRetries(owner: string, session: Session, attemptId: string): void {
    const current = () => this.sessions.get(owner) === session
    const repunch = () => {
      if (!current() || session.channel?.readyState === 'open' || session.pc.connectionState === 'connected') return
      let triggered = 0
      for (const transport of session.pc.iceTransports) {
        const conn = (transport as unknown as { connection?: any }).connection
        // Note: werift's internal conn.state becomes 'completed' as soon as local
        // candidate gathering finishes, before ICE connects. Check transport.state
        // and conn.nominated instead so retries actually fire while checking.
        if (
          !conn
          || conn.nominated
          || conn.state === 'connected'
          || conn.state === 'closed'
          || transport.state === 'connected'
          || transport.state === 'completed'
          || transport.state === 'closed'
        ) continue
        const failedPairs = Array.isArray(conn.checkList)
          ? conn.checkList.filter((pair: any) => pair?.state === CANDIDATE_PAIR_FAILED && pair?.localCandidate?.transport?.toLowerCase() !== 'tcp')
          : []
        failedPairs.forEach((pair: any, index: number) => {
          const paceTimer = setTimeout(() => {
            if (!current() || conn.nominated || conn.state === 'closed' || pair.state !== CANDIDATE_PAIR_FAILED) return
            try { pair.handle = conn.checkStart(pair) } catch { /* ignore */ }
          }, index * 20)
          paceTimer.unref()
          session.punchTimers.push(paceTimer)
          triggered++
        })
      }
      if (triggered > 0) {
        logger.debug({ attemptId, stage: 'repunch', triggered }, '[app-p2p] negotiation')
      }
    }
    for (const delayMs of PUNCH_RETRY_DELAYS_MS) {
      const timer = setTimeout(repunch, delayMs)
      timer.unref()
      session.punchTimers.push(timer)
    }
    session.connectTimer = setTimeout(() => {
      session.connectTimer = undefined
      if (current() && session.channel?.readyState !== 'open') {
        session.unreadyLogged = true
        logger.info({ attemptId, stage: 'connect_timeout', ice: summarizeIce(session.pc) }, '[app-p2p] negotiation')
        this.close(owner)
      }
    }, NEGOTIATION_CONNECT_TIMEOUT_MS)
    session.connectTimer.unref()
  }

  keepalive(owner: string): { ok: boolean } {
    const session = this.sessions.get(owner)
    if (session) session.expires = Date.now() + 45_000
    return { ok: Boolean(session) }
  }
  close(owner: string): { ok: true } {
    this.offers.delete(owner)
    const session = this.sessions.get(owner)
    if (session) {
      if (!session.readySent && !session.unreadyLogged) {
        session.unreadyLogged = true
        logger.info({ attemptId: session.attemptId, stage: 'closed_unready', ice: summarizeIce(session.pc) }, '[app-p2p] negotiation')
      }
      this.sessions.delete(owner)
      clearInterval(session.timer)
      clearTimeout(session.drain)
      clearTimeout(session.connectTimer)
      clearTimeout(session.disconnectTimer)
      for (const timer of session.punchTimers) clearTimeout(timer)
      session.punchTimers.length = 0
      session.assembler.clear(); session.queue.length = 0
      session.socket.disconnect(); void session.pc.close().catch(() => undefined)
    }
    return { ok: true }
  }
  closeAll(): void { for (const owner of new Set([...this.sessions.keys(), ...this.offers.keys()])) this.close(owner) }

  private direct(pc: RTCPeerConnection): boolean {
    const pairs = pc.iceTransports.map(transport => transport.getSelectedCandidatePair())
    return pairs.length > 0 && pairs.every(pair => pair && /\btyp (host|srflx|prflx)\b/.test(pair.local.candidate) && /\btyp (host|srflx|prflx)\b/.test(pair.remote.candidate))
  }
  private async receive(owner: string, raw: string | Buffer): Promise<void> {
    const session = this.sessions.get(owner)
    if (!session || !this.direct(session.pc)) { this.close(owner); return }
    try {
      const message = session.assembler.receive(typeof raw === 'string' ? raw : raw.toString('utf8'))
      if (!message) return
      if (message.kind !== 'request' || typeof message.id !== 'string' || message.id.length > 128 || !P2P_EVENTS.has(message.event) || !Array.isArray(message.args) || message.args.length > 1 || session.inflight >= 32) throw new Error('p2p_invalid_request')
      session.inflight++
      if (message.event === 'browser.tcp') {
        // Use the signaling socket's existing page, not the internal
        // dispatcher socket (which has a different identity).
        try {
          const result = await this.browser?.handlePeer(owner, message.args[0]) ?? { error: 'port_unavailable' }
          if (this.sessions.get(owner) !== session) return
          if (!session.browserDataSeen && 'data' in result && result.data) {
            session.browserDataSeen = true
            logger.info({ attemptId: session.attemptId, stage: 'browser-data' }, '[app-p2p] first browser payload')
          }
          this.send(owner, { kind: 'ack', id: message.id, args: [result] })
        } finally { session.inflight-- }
        return
      }
      const timeout = Math.max(1000, Math.min(Number(message.timeout) || 30_000, 330_000))
      session.socket.timeout(timeout).emit(message.event, ...message.args, (error: Error | null, ...args: unknown[]) => {
        session.inflight--
        if (this.sessions.get(owner) !== session) return
        this.send(owner, { kind: 'ack', id: message.id, ...(error ? { error: 'p2p_request_timeout' } : { args }) })
      })
    } catch { this.close(owner) }
  }
  private send(owner: string, message: unknown): void {
    const session = this.sessions.get(owner)
    if (!session?.channel || session.channel.readyState !== 'open') return
    try {
      const frames = p2pFrames(encodeP2P(message), `${++session.serial}-${randomUUID()}`)
      const size = frames.reduce((n, frame) => n + frame.length, 0)
      if (session.queued + size > 48 * 1024 * 1024) throw new Error('p2p_backpressure')
      session.queue.push(...frames); session.queued += size; this.drain(owner)
    } catch { this.close(owner) }
  }
  private drain(owner: string): void {
    const session = this.sessions.get(owner)
    if (!session?.channel || session.channel.readyState !== 'open') return
    clearTimeout(session.drain)
    try {
      while (session.queue.length && session.channel.bufferedAmount < 512 * 1024) {
        const frame = session.queue.shift()!; session.queued -= frame.length; session.channel.send(frame)
      }
      if (session.queue.length) session.drain = setTimeout(() => this.drain(owner), 10)
    } catch { this.close(owner) }
  }
}

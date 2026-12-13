import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { createServer as createEcho, type AddressInfo } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { Server } from 'socket.io'
import { io } from 'socket.io-client'
import { LocalAppRelayServer } from '../../packages/server/src/modules/studio/services/app-relay/server'
import { AppRelayClient } from '../../packages/server/src/modules/studio/services/app-relay/client'
import type { StudioBrowserStreams } from '../../packages/server/src/modules/studio/services/app-relay/browser-tcp'

// Exercise both signaling owner formats against the exact stream store
// supplied to the peer. The real DataChannel is covered in app-p2p.test.ts.
const peer = vi.hoisted(() => ({} as { browser: StudioBrowserStreams }))
vi.mock('../../packages/server/src/modules/studio/services/app-relay/p2p', () => ({
  P2PRelaySessions: class {
    constructor(_url: string, browser: StudioBrowserStreams) { peer.browser = browser }
    close() {}
    closeAll() {}
  },
}))
vi.mock('../../packages/server/src/modules/studio/public/config', () => ({ config: { port: 0, appRelay: { entitlementRequired: false } } }))
vi.mock('../../packages/server/src/modules/studio/public/logging', () => ({ logger: { info() {}, warn() {}, error() {} } }))
vi.mock('../../packages/server/src/modules/studio/public/system-info', () => ({ getDeviceId: async () => 'fixture', createDeviceSignature() {} }))
vi.mock('../../packages/server/src/modules/studio/middleware/auth', () => ({
  authenticateUserToken() {},
  inspectAppUserToken: async (token: string) => ({
    status: 'active', connectionType: token === 'cloud' ? 'cloud' : 'lan', deviceCode: 'paired',
    user: { role: token === 'guest' ? 'admin' : 'super_admin', id: 42 },
  }),
}))
vi.mock('../../packages/server/src/modules/studio/repositories/app-connections-store', () => ({}))

const cleanup: Array<() => void> = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })

// CI can also exercise both real TLS legs with a local trusted certificate.
const cert = process.env.STUDIO_TEST_TLS_CERT
const key = process.env.STUDIO_TEST_TLS_KEY

it.each(['lan', 'cloud'])('%s browser streams are bound to an owner and a WebSocket', async mode => {
  const echo = createEcho(tcp => { tcp.on('error', () => tcp.destroy()); tcp.pipe(tcp) })
  await new Promise<void>(resolve => echo.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => { echo.close() })
  const port = (echo.address() as AddressInfo).port
  const localBaseUrl = 'http://127.0.0.1:' + port
  const http = cert && key ? createTlsServer({ cert: readFileSync(cert), key: readFileSync(key) }) : createServer()
  const server = new Server(http)
  cleanup.push(() => { void server.close() })
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  const relayUrl = (cert && key ? 'https' : 'http') + '://127.0.0.1:' + (http.address() as AddressInfo).port
  const ns = server.of('/app-relay')
  const makeClient = (token: string) => {
    const client = io(relayUrl + '/app-relay', {
      forceNew: true, transports: ['websocket'], reconnection: false,
      auth: { role: 'app', machineId: 'fixture', token, deviceCode: 'paired' },
    })
    cleanup.push(() => { client.disconnect() })
    return client
  }
  if (mode === 'lan') {
    new LocalAppRelayServer(server, { localBaseUrl }).init()
    expect(await makeClient('guest').timeout(2000).emitWithAck('browser.tcp', { action: 'open', port }))
      .toMatchObject({ error: 'port_unauthorized' })
  } else {
    // The cloud server's identity selection and bandwidth accounting are
    // covered in its own relay suite. Here both WS legs carry real frames.
    const host = new AppRelayClient({
      localBaseUrl, relayUrl, machineId: 'fixture', publicKey: 'key', replaceExistingHost: true,
      signChallenge: async () => 'signature', fetchImpl: fetch,
    })
    cleanup.push(() => host.stop())
    host.start()
    await vi.waitFor(() => expect(host.isConnected()).toBe(true))
    const studio = [...ns.sockets.values()][0]
    expect(studio.conn.transport.name).toBe('websocket')
    expect(studio.handshake.secure).toBe(Boolean(cert && key))
    ns.on('connection', socket => {
      socket.on('browser.tcp', (frame, ack) => {
        studio.emit('app.browser.tcp', {
          owner: socket.id, frame, studioUserId: 42, token: 'cloud',
          deviceCode: socket.handshake.auth.token, entitlementToken: '',
        }, ack)
      })
    })
    expect(await makeClient('other').timeout(2000).emitWithAck('browser.tcp', { action: 'open', port }))
      .toMatchObject({ error: 'port_unauthorized' })
  }
  const app = makeClient('paired')
  const request = (frame: object) => app.timeout(3000).emitWithAck('browser.tcp', frame)
  const opened = await request({ action: 'open', port })
  expect(opened.ok).toBe(true)
  expect(ns.sockets.get(app.id!)?.handshake.secure).toBe(Boolean(cert && key))
  expect(app.io.engine.transport.name).toBe('websocket')
  const { session } = opened
  const { stream } = await request({ session, action: 'connect' })
  const data = Buffer.from([0, 255, 1, 2, 0, 127, 254]).toString('base64')
  const reading = request({ action: 'read', session, stream })
  expect(await request({ action: 'write', session, stream, data })).toEqual({ ok: true })
  expect(await reading).toEqual({ ok: true, data })
  const owner = mode === 'cloud' ? `p2p:${app.id}` : app.id!
  const frame = { session, stream, action: 'write' as const, data }
  expect(await peer.browser.handlePeer('other', frame)).toEqual({ error: 'port_expired' })
  expect(await peer.browser.handlePeer(owner, frame)).toEqual({ ok: true })
  expect(await request({ action: 'read', session, stream })).toEqual({ ok: true, data })
  expect(await request(frame)).toEqual({ ok: true })
  expect(await peer.browser.handlePeer(owner, { action: 'read', session, stream })).toEqual({ ok: true, data })
  expect(await request({ action: 'close', session })).toEqual({ ok: true })
  expect(await peer.browser.handlePeer(owner, frame)).toEqual({ error: 'port_expired' })
  expect(await request({ action: 'read', session, stream })).toHaveProperty('error')
})

import { createServer } from 'node:http'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { Server } from 'socket.io'
import { io, type Socket } from 'socket.io-client'
import { afterEach, expect, it, vi } from 'vitest'
import { setupMobileTerminal } from '../../packages/server/src/modules/hermes/sockets/mobile-terminal'
import { AppRelayClient } from '../../packages/server/src/modules/studio/services/app-relay/client'
import { pty } from '../../packages/server/src/modules/hermes/services/terminal/runtime'

vi.mock('../../packages/server/src/modules/studio/services/app-relay/p2p', () => ({ P2PRelaySessions: class {} }))
vi.mock('../../packages/server/src/modules/studio/public/config', () => ({ config: { port: 0 } }))
vi.mock('../../packages/server/src/modules/studio/public/system-info', () => ({ createDeviceSignature() {} }))
vi.mock('../../packages/server/src/modules/studio/repositories/app-connections-store', () => ({}))

const fixture = vi.hoisted(() => ({ enabled: true }))
vi.mock('../../packages/server/src/modules/studio/public/auth', () => ({
  authenticateUserToken: async (token: string, interactiveOnly: boolean) =>
    fixture.enabled && (!interactiveOnly || token === 'interactive' || token === 'member')
      ? { id: 1, role: token === 'member' ? 'user' : 'super_admin' } : null,
}))
vi.mock('../../packages/server/src/modules/studio/public/session-shares', () => ({
  socketShareToken: (auth: {share?: string}) => auth.share,
  authenticateSessionShare: async () => ({ share: { session_id: 'chat-1' } }),
}))
vi.mock('../../packages/server/src/modules/hermes/services/profiles/profile', () => ({ listProfileNamesFromDisk: () => ['work'] }))
vi.mock('../../packages/server/src/modules/studio/public/workspace-files', () => ({ getTerminalConfig: () => ({}) }))
vi.mock('../../packages/server/src/modules/studio/public/process-tree', () => ({ killOwnedProcessTree: (_pid: number, stop: () => void) => stop() }))
vi.mock('../../packages/server/src/modules/studio/public/logging', () => ({ logger: { warn: vi.fn(), debug: vi.fn() } }))

const cleanup: (() => void)[] = []
afterEach(() => { cleanup.splice(0).reverse().forEach(close => close()); fixture.enabled = true })

it('checks an interactive super-admin login before opening and while using an agent terminal', async () => {
  const http = createServer()
  const server = new Server(http)
  const terminal = setupMobileTerminal(server, ctx => ({ profile: ctx.profile, workspace: '' }))
  cleanup.push(() => { terminal.close(); void server.close() })
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  const endpoint = 'http://127.0.0.1:' + (http.address() as AddressInfo).port + '/terminal'
  function connect(token: string, source = 'agent', share?: string) {
    const socket = io(endpoint, { auth: { token, share }, query: { source, sourceId: source === 'agent' ? 'agent-management' : 'chat-1', profile: 'work' },
      transports: ['websocket'], reconnection: false, forceNew: true, autoConnect: false })
    cleanup.push(() => socket.disconnect())
    return new Promise<Socket>((resolve, reject) => {
      socket.once('connect', () => resolve(socket))
      socket.once('connect_error', reject)
      socket.connect()
    })
  }
  await expect(connect('model-run')).rejects.toThrow('terminal_forbidden')
  await expect(connect('member')).rejects.toThrow('terminal_forbidden')
  await expect(connect('interactive', 'agent', 'session-share')).rejects.toThrow('terminal_forbidden')
  const chat = await connect('model-run', 'single')
  expect(chat.connected).toBe(true)
  const managed = await connect('interactive')
  expect(await managed.emitWithAck('terminal.list', {})).toEqual({ ok: true, data: { terminals: [] } })
  fixture.enabled = false
  expect(await managed.emitWithAck('terminal.list', {})).toEqual({ ok: false, error: 'terminal_forbidden' })
})

it.runIf(pty && process.platform !== 'win32')('keeps the relay terminal in the chosen chat directory across a detach and reattach', async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'relay-terminal-')))
  const http = createServer()
  const ioServer = new Server(http)
  const terminal = setupMobileTerminal(ioServer, ctx =>
    ctx.source === 'single' && ctx.sourceId === 'same' && ctx.profile === 'work' ? { profile: 'work', workspace } : null)
  const emit = vi.fn()
  const relay = Object.assign(Object.create(AppRelayClient.prototype), { bridges: new Map(), socket: { emit } })
  try {
    vi.stubEnv('SHELL', '/bin/sh')
    vi.stubEnv('HOME', workspace)
    vi.stubEnv('ENV', '')
    vi.stubEnv('BASH_ENV', '')
    ioServer.of('/chat-run')
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
    relay.localBaseUrl = 'http://127.0.0.1:' + (http.address() as AddressInfo).port
    relay.openLocalSocket({ id: 'chat', namespace: '/chat-run', query: { profile: 'other' } })
    const open = () => relay.openLocalSocket({ id: 'shell', namespace: '/terminal', auth: { token: 'interactive' },
      query: { profile: 'work', source: 'single', sourceId: 'same' } })
    async function call(event: string, payload: object) {
      const response = await relay.emitLocalSocketEvent({ id: 'shell', event: 'terminal.' + event, ack: true, timeoutMs: 2000, payload })
      expect(response).toMatchObject({ ok: true, payload: { ok: true } })
      return response.payload.data
    }
    open()
    const created = await call('create', { cols: 80, rows: 24, requestId: 'test-terminal' })
    expect(created.terminal.cwd).toBe(workspace)
    const terminalId = created.terminal.id
    const { lease } = await call('attach', { terminalId })
    await call('read', { terminalId, lease, cursor: 0, stream: true })
    await call('input', { terminalId, lease, seq: 1, data: 'pwd -P\r' })
    await vi.waitFor(() => {
      const output = emit.mock.calls.flatMap(([, packet]) => packet.payload?.chunks || []).map(c => c.data).join('')
      expect(output).toContain(workspace)
    }, { timeout: 2500 })
    relay.closeLocalSocket({ id: 'shell' })
    open()
    expect((await call('list', {})).terminals).toMatchObject([{ id: terminalId }])
    expect((await call('attach', { terminalId })).lease).not.toBe(lease)
    await call('close', { terminalId })
    expect((await call('list', {})).terminals).toEqual([])
  } finally {
    for (const bridge of relay.bridges.values()) bridge.socket.disconnect()
    terminal.close()
    await new Promise<void>(resolve => ioServer.close(() => resolve()))
    vi.unstubAllEnvs()
    rmSync(workspace, { recursive: true, force: true })
  }
})

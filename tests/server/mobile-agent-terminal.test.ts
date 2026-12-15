import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Server } from 'socket.io'
import { io, type Socket } from 'socket.io-client'
import { afterEach, expect, it, vi } from 'vitest'
import { setupMobileTerminal } from '../../packages/server/src/modules/hermes/sockets/mobile-terminal'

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
vi.mock('../../packages/server/src/modules/studio/public/process-tree', () => ({ killOwnedProcessTree: vi.fn() }))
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

import { once } from 'node:events'
import { createServer } from 'node:http'
import { Server, type Socket } from 'socket.io'
import { io as connect } from 'socket.io-client'
import { expect, it, vi } from 'vitest'
import { GlobalAgentServer } from '../../packages/server/src/modules/studio/sockets/global-agent'

vi.mock('../../packages/server/src/modules/studio/public/config', () => ({ config: { port: 0, appHome: '/unused-test-home' } }))
vi.mock('../../packages/server/src/modules/studio/services/global-agent/mcu-agent-runtime', () => ({}))
vi.mock('../../packages/server/src/modules/studio/public/logging', () => ({ logger: { info() {}, warn() {}, error() {} } }))
vi.mock('../../packages/server/src/modules/studio/public/auth', () => ({ authenticateUserToken() {} }))
vi.mock('../../packages/server/src/modules/studio/public/users', () => ({ userCanAccessProfile() {} }))
vi.mock('../../packages/server/src/modules/studio/public/chat-run', () => ({ getChatRunServer() {} }))

it('reports a chat bridge open error to the originating session and can retry', async () => {
  const http = createServer()
  const io = new Server(http)
  const agent = new GlobalAgentServer(io)
  const namespace = io.of('/fixture')
  const connection = once(namespace, 'connection')
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  const client = connect(`http://127.0.0.1:${(http.address() as { port: number }).port}/fixture`, {
    reconnection: false,
  })
  try {
    const [socket] = await connection as [Socket]
    const open = vi.spyOn(agent, 'openSocket')
      .mockResolvedValueOnce({ ok: false, error: { code: 'unavailable', message: 'Bridge unavailable' } })
      .mockResolvedValue({ ok: true })
    const send = vi.spyOn(agent, 'emitSocketEvent').mockResolvedValue({ ok: true })
    const relay = agent as unknown as {
      emitFrontendChatEvent(socket: Socket, event: string, payload: unknown): Promise<void>
    }
    const payload = { session_id: 'fixture-session' }
    const failures = vi.fn()
    client.on('run.failed', failures)

    await expect(relay.emitFrontendChatEvent(socket, 'run', payload)).resolves.toBeUndefined()
    await vi.waitFor(() => expect(failures).toHaveBeenCalledExactlyOnceWith({
      event: 'run.failed', session_id: 'fixture-session', error: 'Bridge unavailable',
    }))
    expect(send).not.toHaveBeenCalled()

    await relay.emitFrontendChatEvent(socket, 'run', payload)
    expect(open).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'run', payload }))
  } finally {
    client.disconnect()
    await io.close()
  }
})

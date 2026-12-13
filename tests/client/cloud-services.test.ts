import { it, vi, expect } from 'vitest'
import { EventEmitter } from 'node:events'
import { CloudChatChannel, type ChatUpdate } from '../../packages/client/src/api/studio/cloud-chat'
import type { Socket } from 'socket.io-client'
import { allowedWorkspaceRequest, CloudServices } from '../../packages/client/src/api/studio/cloud-services'
import { bindServices, serviceUpdate, workspaceRequest } from '../../packages/client/src/api/studio/cloud-service-client'

vi.mock('@/api/studio/website-account', () => ({}))

it('releases every chat, unread and workflow bridge and listener after repeated device switches', async () => {
  const events = new EventEmitter()
  const bridges = new Set<string>()
  events.on('socket.close', ({ id }) => expect(bridges.delete(id)).toBe(true))
  const socket = Object.assign(events, {
    connected: true, timeout() { return this },
    async emitWithAck(event: string, { id }: { id: string }) {
      if (event === 'http.request') return { status: 200, body: { sessions: [] } }
      if (event === 'socket.open') bridges.add(id)
      return { id, ok: true }
    },
  }) as unknown as Socket
  for (let index = 0; index < 12; index++) {
    const name = index % 2 ? 'A' : 'B'
    const messages: ChatUpdate[] = []
    const chat = new CloudChatChannel(socket, {
      machineId: name, name, connectionId: 'pair-' + name, userId: 1, localUserId: 1, username: 'test',
      profile: 'same', dark: false, locale: 'en', files: true, terminal: true, globalAgent: false, mediaLimit: 1000,
    }, () => true, data => messages.push(data), vi.fn())
    await chat.open()
    chat.sync()
    const connected = messages[0]
    if (connected?.type !== 'connected') throw new Error('missing connection')
    for (const service of ['state', 'workflow'] as const) {
      await chat.command({ generation: connected.generation, id: service, type: 'service', operation: { op: 'open', service } })
    }
    expect(bridges.size).toBe(3)
    expect(events.listenerCount('socket.event')).toBe(1)
    chat.close()
    chat.close()
    expect(bridges.size).toBe(0)
    expect(events.listenerCount('socket.event')).toBe(0)
  }
})

it('limits the common transport to the selected Profile and specific operations', async () => {
  for (const path of ['/api/auth/users', '/api/studio/sessions', 'https://other/api/navigation',
    '/api/studio/workflows?profile=other', '/api/navigation?token=x', '/api/hermes/kanban/../config']) {
    expect(allowedWorkspaceRequest(path, 'GET', 'work', null)).toBe(false)
  }
  expect(allowedWorkspaceRequest('/api/studio/plugins/test', 'PATCH', 'work', { enabled: true, revision: 1, config: {} })).toBe(false)
  expect(allowedWorkspaceRequest('/api/studio/workflows?profile=work', 'GET', 'work', null)).toBe(true)
  const send = vi.fn()
  bindServices(send)
  const pending = workspaceRequest('/api/navigation', {})
  const { id } = send.mock.calls[0]![0]
  bindServices()
  await expect(pending).rejects.toThrow('remote_unavailable')
  serviceUpdate({ type: 'reply', id, data: 'late' })
  await expect(workspaceRequest('/api/navigation', {})).rejects.toThrow('remote_unavailable')
})

it('binds terminal traffic to the resumed target and discards foreign, late and revoked input', async () => {
  const emitWithAck = vi.fn(async (_event, data) => ({ id: data.id, ok: true, payload: { ok: true } }))
  const socket = { timeout() { return this }, emitWithAck, emit: vi.fn(), connected: true }
  let selected = 'same'
  const send = vi.fn()
  const service = new CloudServices(socket as unknown as Socket, 'work', () => selected, () => true, send)
  const open = { type: 'service', id: 'test', operation: { op: 'open', service: 'terminal', sessionId: 'other' } } as const
  await service.command(open)
  expect(emitWithAck).not.toHaveBeenCalled()
  await service.command({ ...open, operation: { ...open.operation, sessionId: selected } })
  const bridge = emitWithAck.mock.calls[0]![1]
  expect(bridge.query).toEqual({ profile: 'work', source: 'single', sourceId: 'same' })
  const command = { ...open, operation: { op: 'emit', service: 'terminal', event: 'terminal.input', payload: { seq: 1, data: 'pwd\r' } } } as const
  await service.command(command)
  expect(emitWithAck).toHaveBeenLastCalledWith('socket.event', expect.objectContaining({ id: bridge.id, ack: true }))
  const packet = { id: bridge.id, namespace: '/terminal', event: 'terminal.output', payload: { lease: 'test' } }
  send.mockClear()
  service.receive({ ...packet, namespace: '/group-chat' })
  service.receive(packet)
  expect(send).toHaveBeenCalledTimes(1)
  selected = 'elsewhere'
  await service.command(command)
  service.dispose()
  service.receive(packet)
  expect(emitWithAck).toHaveBeenCalledTimes(2)
  expect(socket.emit).toHaveBeenCalledWith('socket.close', { id: bridge.id })
  expect(send).toHaveBeenCalledTimes(2)
})

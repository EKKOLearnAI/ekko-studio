import { EventEmitter, once } from 'node:events'
import type { Socket } from 'socket.io'
import type { Server } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import Koa from 'koa'
import { bodyParser } from '@koa/bodyparser'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { sessionRoutes } from '../../packages/server/src/modules/studio/routes/sessions'
import { initAllHermesTables, SESSIONS_TABLE } from '../../packages/server/src/modules/studio/infrastructure/database/schemas'
import { addMessage, createSession, getSession, getSessionDetail } from '../../packages/server/src/modules/studio/repositories/session-store'
import { setChatRunServer } from '../../packages/server/src/modules/studio/services/chat-run/server-registry'
import { bindAppEventSubscription } from '../../packages/server/src/modules/studio/services/webhooks/app-events'
import { businessEvents } from '../../packages/server/src/modules/studio/services/webhooks/business-events'

vi.mock('../../packages/server/src/modules/studio/public/auth', () => ({
  authenticateUserToken: async (token: string) => ({ id: Number(token), role: 'super_admin' }),
}))
const state = vi.hoisted(() => ({ db: null as DatabaseSync | null }))
vi.mock('../../packages/server/src/modules/studio/infrastructure/database/index', () => ({
  getDb: () => state.db, isSqliteAvailable: () => true,
}))
vi.mock('../../packages/server/src/modules/studio/public/profile-config', () => ({
  listProfileNamesFromDisk: () => ['default', 'work', 'other'],
}))
vi.mock('../../packages/server/src/modules/studio/public/users', () => ({
  listUserProfiles: () => [{ profile_name: 'default' }, { profile_name: 'work' }],
}))
vi.mock('../../packages/server/src/modules/studio/controllers/group-chat', () => ({
  getGroupChatServer: () => null,
}))

let server: Server
let base: string
const isSessionRunning = vi.fn(() => true)
const abortSession = vi.fn()
const removed = vi.fn()
const unsubscribe = businessEvents.subscribe('archive-test', event => {
  if (event.type === 'chat.session.removed') removed(event)
})
beforeAll(async () => {
  state.db = new DatabaseSync(':memory:')
  initAllHermesTables()
  setChatRunServer({ isSessionRunning, abortSession })
  const app = new Koa()
  app.use(bodyParser())
  app.use(async (ctx, next) => {
    ctx.state.user = { id: 1, username: 'tester', role: 'admin' }
    await next()
  })
  app.use(sessionRoutes.routes())
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing server address')
  base = 'http://127.0.0.1:' + address.port + '/api/studio/sessions'
})
afterAll(() => {
  unsubscribe()
  setChatRunServer(null)
  server?.close()
  state.db?.close()
})

const target = (id: string, profile = 'default') => ({ id, profile })
function post(path: string, body = {}) {
  return fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
}
async function batch(...sessions: ReturnType<typeof target>[]) {
  const response = await post('/batch-archive', { sessions })
  expect(response.status).toBe(200)
  return (await response.json()).results
}

it('applies single-session access checks per target and continues after a storage exception', async () => {
  for (const [id, source, profile] of [
    ['broken', 'cli', 'default'], ['global', 'global_agent', 'default'], ['other', 'cli', 'other'],
    ['person-task-x', 'cli', 'default'], ['person-main-x', 'cli', 'default'], ['workflow', 'workflow', 'default'],
    ['ok', 'coding_agent', 'work'],
  ]) createSession({ id, source, profile, user_id: 7, studio_user_id: 7 })
  state.db!.exec(`CREATE TRIGGER reject_one BEFORE UPDATE OF is_archived ON ${SESSIONS_TABLE}
    WHEN OLD.id = 'broken' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`)
  const targets = [target('broken'), target('global'), target('other', 'other'), target('missing'),
    target('person-task-x'), target('person-main-x'), target('workflow'), target('ok'), target('ok', 'work')]
  removed.mockClear()
  const results = await batch(...targets, target('ok', 'work'))
  const statuses = ['failed', 'global_agent', 'forbidden', 'not_found', 'not_found', 'not_found', 'forbidden', 'not_found', 'archived']
  expect(results).toEqual(targets.map((item, i) => ({ ...item, status: statuses[i] })))
  for (const id of ['broken', 'global', 'other', 'person-task-x', 'person-main-x', 'workflow']) {
    expect(getSession(id)?.is_archived).toBe(0)
  }
  expect(getSession('ok')?.is_archived).toBe(1)
  expect(await batch(target('ok', 'work'))).toEqual([{ ...target('ok', 'work'), status: 'already_archived' }])
  expect(removed).toHaveBeenCalledTimes(1)
  expect(removed).toHaveBeenCalledWith(expect.objectContaining({
    profile: 'work', subject: { session_id: 'ok' }, payload: { owner_user_id: 7, reason: 'archived' },
  }))
  expect((await post('/global/archive')).status).toBe(400)
  expect((await post('/other/archive')).status).toBe(403)
  expect((await post('/person-task-x/archive')).status).toBe(404)
})

it('preserves transcripts and History search, restores in Chat and leaves runs alone', async () => {
  for (const id of ['first', 'second']) {
    createSession({ id, source: 'cli', user_id: 1 })
    addMessage({ session_id: id, role: 'user', content: 'retained content' })
  }
  removed.mockClear()
  const results = await batch(target('first'), target('second'))
  expect(results.map((r: any) => r.status)).toEqual(['archived', 'archived'])
  expect(removed).toHaveBeenCalledTimes(2)
  const visible = async () => (await (await fetch(base)).json()).sessions.map((s: any) => s.id)
  expect(await visible()).not.toContain('first')
  expect(getSessionDetail('first')?.messages[0].content).toBe('retained content')
  const history = await (await fetch(base + '/search?q=retained&includeArchived=true')).json()
  expect(history.results.map((s: any) => s.id).sort()).toEqual(['first', 'second'])
  expect((await post('/first/unarchive')).status).toBe(200)
  expect(await visible()).toContain('first')
  expect(getSession('second')?.is_archived).toBe(1)
  expect((await post('/first/archive')).status).toBe(200)
  expect(removed).toHaveBeenCalledTimes(3)
  expect(isSessionRunning).not.toHaveBeenCalled()
  expect(abortSession).not.toHaveBeenCalled()
})

it('validates the entire request before writing', async () => {
  createSession({ id: 'unchanged', source: 'cli' })
  for (const sessions of [[], [target('unchanged'), { id: 'x' }], [null], [target(' ')], [target('x', '')]]) {
    expect((await post('/batch-archive', { sessions })).status).toBe(400)
  }
  expect(getSession('unchanged')?.is_archived).toBe(0)
})

it('delivers large batches silently to both subscribed owner clients and not another account', async () => {
  // Use the actual subscription queue with local socket doubles and simulated authentication.
  const clients = [7, 7, 8].map((userId, index) => ({
    socket: Object.assign(new EventEmitter(), { id: String(index), data: {}, handshake: { auth: { token: String(userId) } } }),
    receive: vi.fn(),
  }))
  try {
    for (const { socket, receive } of clients) {
      bindAppEventSubscription(socket as unknown as Socket)
      socket.on('app.event', receive)
      const ack = await new Promise(resolve => socket.emit('app.events.subscribe', {
        schema_version: 1, profile: 'work', types: [], include_session_removals: true,
      }, resolve))
      expect(ack).toMatchObject({ ok: true })
    }
    const targets = Array.from({ length: 105 }, (_, i) => target('bulk-' + i, 'work'))
    for (const item of targets) createSession({ ...item, source: 'cli', user_id: 7 })
    const results = await batch(...targets)
    expect(results.every((r: any) => r.status === 'archived')).toBe(true)
    for (const { receive } of clients.slice(0, 2)) {
      await vi.waitFor(() => expect(receive).toHaveBeenCalledTimes(targets.length))
      expect(receive.mock.calls.map(([event]) => event.subject.session_id)).toEqual(targets.map(item => item.id))
      expect(receive.mock.calls[0][0]).toMatchObject({ type: 'chat.session.removed', notify: false })
    }
    expect(clients[2].receive).not.toHaveBeenCalled()
  } finally {
    for (const { socket } of clients) socket.emit('disconnect')
  }
})

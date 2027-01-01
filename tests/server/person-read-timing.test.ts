import { afterEach, expect, it, vi } from 'vitest'
import { once } from 'node:events'
import Koa from 'koa'
import { personReadTiming } from '../../packages/server/src/modules/studio/middleware/person-read-timing'
import { logger } from '../../packages/server/src/modules/studio/public/logging'

vi.mock('../../packages/server/src/modules/studio/public/logging', () => ({ logger: { warn: vi.fn(), debug: vi.fn() } }))
afterEach(() => { vi.clearAllMocks() })

async function withServer(middleware: Koa.Middleware, run: (base: string) => Promise<void>) {
  const server = new Koa().use(personReadTiming).use(middleware).listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    await run(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/studio/person`)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

it('records one correlated, redacted measurement for each failure, including denial before the handler', async () => {
  const requestId = '00112233-4455-4677-8899-aabbccddeeff'
  await withServer(async ctx => {
    if (ctx.path.endsWith('/conversations')) { ctx.status = 401; return }
    ctx.state.personReadTiming.handlerStart = performance.now()
    ctx.status = 404
    ctx.body = { error: 'private-message' }
    ctx.state.personReadTiming.handlerEnd = performance.now()
  }, async base => {
    const detail = await fetch(base + '/tasks/private-task/chat?execution_id=private-run', { headers: { 'x-request-id': requestId } })
    expect(detail.headers.get('x-request-id')).toBe(requestId)
    expect(detail.status).toBe(404)
    const denied = await fetch(base + '/conversations?search=private-term', { headers: { 'x-request-id': 'private-header' } })
    expect(denied.status).toBe(401)
    expect(denied.headers.get('x-request-id')).not.toBe('private-header')
    await fetch(base + '/conversations', { method: 'POST' })
  })
  const logs = vi.mocked(logger.warn).mock.calls
  expect(logs).toHaveLength(2)
  expect(logs[0][0]).toMatchObject({ operation: 'taskChat', requestId, closed: false, status: 404,
    beforeHandlerMs: expect.any(Number), handlerMs: expect.any(Number), afterHandlerMs: expect.any(Number) })
  expect(logs[1][0]).toMatchObject({ operation: 'conversations', status: 401, handlerMs: undefined })
  expect(JSON.stringify(logs)).not.toContain('private-')
})

it('records a disconnected client once, even before the response headers are sent', async () => {
  await withServer(async ctx => { ctx.res.destroy() }, async base => {
    await expect(fetch(base + '/conversations')).rejects.toThrow()
  })
  expect(logger.warn).toHaveBeenCalledTimes(1)
  expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ operation: 'conversations', closed: true }), '[person-read]')
})

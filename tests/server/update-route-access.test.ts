import { afterEach, expect, it, vi } from 'vitest'
import Koa from 'koa'
import { once } from 'node:events'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

const update = vi.hoisted(() => vi.fn(async (ctx: any) => { ctx.body = { success: true } }))
vi.mock('../../packages/server/src/modules/studio/controllers/update', () => ({ handleUpdate: update }))
import { updateRoutes } from '../../packages/server/src/modules/studio/routes/update'

let server: Server | undefined
afterEach(async () => {
  update.mockClear()
  if (server) await new Promise(resolve => server!.close(resolve))
  server = undefined
})

async function requestUpdate(user?: { id: number; role: string }) {
  const app = new Koa()
  app.use(async (ctx, next) => { ctx.state.user = user; await next() })
  app.use(updateRoutes.routes())
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/studio/update`, { method: 'POST' })
}

it.each([['an admin', { id: 2, role: 'admin' }], ['no user', undefined]])('refuses to update Studio for %s', async (_, user) => {
  const response = await requestUpdate(user)
  expect(response.status).toBe(403)
  expect(update).not.toHaveBeenCalled()
})

it('lets a super admin update Studio', async () => {
  const response = await requestUpdate({ id: 1, role: 'super_admin' })
  expect(response.status).toBe(200)
  expect(update).toHaveBeenCalledOnce()
})

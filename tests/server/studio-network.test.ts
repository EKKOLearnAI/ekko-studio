import { expect, it, vi } from 'vitest'
import type { Context } from 'koa'
import { login, privateNetworkAccess } from '../../packages/server/src/modules/studio/controllers/auth'

const users = vi.hoisted(() => [
  { id: 1, status: 'active', password_hash: 'changed' },
  { id: 2, status: 'active', password_hash: 'factory' },
])
vi.mock('../../packages/server/src/modules/studio/public/users', () => ({
  DEFAULT_PASSWORD: 'factory',
  countUsers: () => users.length,
  listUsers: () => users,
  findUserById: (id: number) => users.find(user => user.id === id),
  verifyPassword: (password: string, hash: string) => password === hash,
}))
vi.mock('../../packages/server/src/modules/studio/public/global-agent', () => ({}))
vi.mock('../../packages/server/src/modules/studio/public/profile-config', () => ({}))
vi.mock('../../packages/server/src/modules/studio/public/auth', () => ({}))
vi.mock('../../packages/server/src/modules/studio/public/system-info', () => ({}))
vi.mock('../../packages/server/src/modules/studio/public/config', () => ({}))
vi.mock('../../packages/server/src/modules/studio/services/app-relay/app-connections', () => ({}))
vi.mock('../../packages/server/src/modules/studio/services/network/lan-discovery', () => ({}))
vi.mock('../../packages/server/src/modules/studio/services/theme/user-theme', () => ({}))
vi.mock('../../packages/server/src/modules/studio/services/auth/login-limiter', () => ({ extractIp: () => 'test', checkPassword: () => ({ allowed: true }) }))

it('blocks sharing while any active account uses the factory password, without disclosing credentials', async () => {
  const ctx = { state: { user: { id: 1, role: 'super_admin' }, interactiveLogin: true }, set: vi.fn() } as unknown as Context
  await privateNetworkAccess(ctx)
  expect(ctx.body).toEqual({ user: { id: 1, role: 'super_admin' }, ready: false })
  users[1].status = 'disabled'
  await privateNetworkAccess(ctx)
  expect(ctx.body).toEqual({ user: { id: 1, role: 'super_admin' }, ready: true })
})

it('does not accept a session share or delegated credential in place of a desktop login', async () => {
  for (const state of [{ sessionShare: {}, interactiveLogin: true }, { agentRunCredential: {}, interactiveLogin: true }, {}]) {
    const ctx = { state } as Context
    await privateNetworkAccess(ctx)
    expect(ctx.status).toBe(403)
  }
})

it('rejects factory credentials on a live private connection even after an account reset', async () => {
  const ctx = {
    request: { body: { username: 'test', password: 'factory' } },
    get: (name: string) => name === 'x-studio-private-network' ? '1' : '',
  } as unknown as Context
  await login(ctx)
  expect(ctx.status).toBe(401)
})

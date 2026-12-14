import { expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => ({
  configured: [] as any[],
  users: new Map<number, { id: number; status: string; role: string }>(),
  assigned: new Set<string>(),
}))

vi.mock('../../packages/server/src/modules/studio/public/provider-account', () => ({
  configureProviderSources: (sources: any) => { fixture.configured.push(sources) },
}))
vi.mock('../../packages/server/src/modules/studio/public/provider-projection', () => ({
  configureProviderProjection: vi.fn(),
}))
vi.mock('../../packages/server/src/modules/studio/public/provider-context', () => ({
  importLegacyProviderContexts: vi.fn(),
}))
vi.mock('../../packages/server/src/modules/hermes/controllers/models', () => ({
  getAvailableModelGroupsForProfile: vi.fn(),
}))
vi.mock('../../packages/server/src/modules/hermes/services/profiles/profile', () => ({
  getProfileDir: (profile: string) => profile,
  listProfileNamesFromDisk: () => ['default'],
}))
vi.mock('../../packages/server/src/modules/hermes/services/profiles/config', () => ({
  PROVIDER_ENV_MAP: { deepseek: { api_key_env: 'DEEPSEEK_API_KEY', base_url_env: 'DEEPSEEK_BASE_URL' } },
}))
vi.mock('../../packages/server/src/modules/studio/public/users', () => ({
  findUserById: (id: number) => fixture.users.get(id) ?? null,
  listUserProfiles: () => [],
  userCanAccessProfile: (id: number, profile: string) => fixture.assigned.has(`${id}:${profile}`),
}))

await import('../../packages/server/src/bootstrap/provider-store-adapter')

it('recognizes only active account owners and super admins as assigned to a profile', () => {
  const sources = fixture.configured.at(-1)
  expect(typeof sources.profileAssigned).toBe('function')
  const assigned = sources.profileAssigned

  fixture.users.set(1, { id: 1, status: 'active', role: 'user' })
  fixture.assigned.add('1:project-manager')
  expect(assigned(1, 'project-manager')).toBe(true)
  expect(assigned(1, 'work')).toBe(false)

  fixture.users.set(2, { id: 2, status: 'active', role: 'user' })
  expect(assigned(2, 'project-manager')).toBe(false)

  fixture.users.set(3, { id: 3, status: 'disabled', role: 'user' })
  fixture.assigned.add('3:project-manager')
  expect(assigned(3, 'project-manager')).toBe(false)

  fixture.users.set(4, { id: 4, status: 'active', role: 'super_admin' })
  expect(assigned(4, 'project-manager')).toBe(true)

  expect(assigned(9, 'project-manager')).toBe(false)
})

import { expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const fixture = vi.hoisted(() => ({ home: '' }))
vi.mock('../../packages/server/src/modules/studio/public/config', () => ({
  config: { get appHome() { return fixture.home }, port: 18648 },
}))

import { configureProviderSources, providerProfileDir, withProviderAccount } from '../../packages/server/src/modules/studio/public/provider-account'

it('turns an account-assigned legacy profile into an actionable migration error', async () => {
  fixture.home = await mkdtemp(join(tmpdir(), 'legacy-profile-migration-'))
  try {
    configureProviderSources({
      profileDir: profile => join(fixture.home, 'hermes', 'profiles', profile),
      profiles: () => ['default'],
      profileAssigned: (userId: number, profile: string) => userId === 1 && profile === 'project-manager',
      environmentKeys: [],
    } as any)

    let error: any
    try { withProviderAccount(1, () => providerProfileDir('project-manager'), 'project-manager') }
    catch (caught) { error = caught }
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toMatch(/migrat/i)
    expect(error.message).toContain('project-manager')
    expect(error.message).toContain('top-level Hermes profiles directory')
    expect(error.message).toContain('reassign the agent to an available profile')
    expect(error.status).toBe(403)
    expect(error.code).toBe('PROFILE_MIGRATION_REQUIRED')

    expect(() => withProviderAccount(2, () => providerProfileDir('project-manager'), 'project-manager'))
      .toThrow('Profile is not accessible to this user')
    expect(withProviderAccount(1, () => providerProfileDir('default'), 'default'))
      .toContain(join('users', '1'))
  } finally {
    await rm(fixture.home, { recursive: true, force: true })
  }
})

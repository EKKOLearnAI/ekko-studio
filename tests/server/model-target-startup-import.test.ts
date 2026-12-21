import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { parse } from 'yaml'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const fixture = vi.hoisted(() => ({ home: '', migrate: vi.fn(), codex: vi.fn(), pi: vi.fn(), account: 0 }))
vi.mock('../../packages/server/src/modules/studio/public/config', () => ({ config: { get appHome() { return fixture.home } } }))
vi.mock('../../packages/server/src/modules/studio/public/logging', () => ({ logger: { info() {}, warn() {} } }))
vi.mock('../../packages/server/src/modules/hermes/services/profiles/profile', () => ({
  getHermesBaseDir: () => join(fixture.home, 'hermes'),
  listProfileNamesFromDisk: () => ['default'],
  getProfileDir: () => join(fixture.home, 'hermes'),
}))
vi.mock('../../packages/server/src/bootstrap/coding-agents', () => ({ migratePersistedPiRuntimeMcpConfigs: fixture.migrate, restorePersistedCodexProxyTargets: fixture.codex, restorePersistedPiProxyTargets: fixture.pi }))
vi.mock('../../packages/server/src/modules/studio/public/users', () => ({ listUsers: () => [
  { id: 1, status: 'active', profiles: ['default', 'shared', 'disabled-shared'] }, { id: 2, status: 'active', profiles: ['other', 'shared'] }, { id: 3, status: 'disabled', profiles: ['disabled-shared'] },
] }))
vi.mock('../../packages/server/src/modules/studio/public/provider-account', () => ({
  providerAccountHome: (id: number) => join(fixture.home, 'users', String(id)),
  withProviderAccount: async (id: number, fn: () => Promise<void>) => { fixture.account = id; return fn() },
}))
import { runStartupTasks } from '../../packages/server/src/modules/studio/services/startup-tasks'
import { getStartupTasks, runRegisteredStartupTasks } from '../../packages/server/src/bootstrap/startup-tasks'

beforeEach(async () => {
  fixture.home = await mkdtemp(join(tmpdir(), 'target-import-once-'))
  fixture.migrate.mockReset().mockResolvedValue(0)
  fixture.codex.mockReset().mockImplementation(async ({ acceptProfile, persistOnly }) => {
    expect(persistOnly).toBe(true)
    expect(acceptProfile('shared')).toBe(false)
    expect(acceptProfile('disabled-shared')).toBe(false)
    expect(acceptProfile(fixture.account === 1 ? 'default' : 'other')).toBe(true)
    expect(acceptProfile(fixture.account === 1 ? 'other' : 'default')).toBe(false)
    return 1
  })
  fixture.pi.mockReset().mockResolvedValue(0)
})
afterEach(async () => { await rm(fixture.home, { recursive: true, force: true }) })
it('imports legacy configuration only once and skips its directory scans after a later launch', async () => {
  await runRegisteredStartupTasks()
  expect(fixture.migrate).toHaveBeenCalledOnce()
  expect(fixture.codex).toHaveBeenCalledTimes(2)
  await runRegisteredStartupTasks()
  expect(fixture.migrate).toHaveBeenCalledOnce()
  expect(fixture.codex).toHaveBeenCalledTimes(2)
  const state = JSON.parse(await readFile(join(fixture.home, 'startup-tasks.json'), 'utf8'))
  expect(state.tasks.find((task: any) => task.id === '2026-11-17-legacy-model-target-index-v1').status).toBe('completed')
})
it('retries an interrupted import on the next launch instead of marking it complete', async () => {
  fixture.codex.mockRejectedValueOnce(new Error('storage unavailable'))
  expect((await runRegisteredStartupTasks()).failed).toContain('2026-11-17-legacy-model-target-index-v1')
  expect((await runRegisteredStartupTasks()).completed).toContain('2026-11-17-legacy-model-target-index-v1')
})

it('migrates APIKey URLs in both stores even when the older startup tasks have completed', async () => {
  const task = '2026-12-21-apikey-endpoint-v2'
  await runStartupTasks(getStartupTasks().filter(item => item.id !== task))
  const hermes = join(fixture.home, 'hermes')
  const account = join(fixture.home, 'users', '1')
  const profile = join(account, 'profiles', 'a'.repeat(64))
  await mkdir(hermes)
  await mkdir(profile, { recursive: true })
  const legacy = 'https://api.apikey.fan'
  const next = 'https://ai.api.tm'
  const config = `providers:
  fun-codex: {base_url: ${legacy}/v1, api_key: fixture}
  fun-claude: {base_url: ${legacy}}
  other: {url: ${legacy}.invalid/v1}
`
  await writeFile(join(account, 'config.yaml'), config)
  await writeFile(join(profile, 'config.yaml'), `auxiliary:\n  image_generation: {base_url: ${legacy}/v1}\n`)
  await writeFile(join(hermes, 'config.yaml'), `custom_providers:\n  - name: fun-codex\n    base_url: ${legacy}/v1\n`)
  await writeFile(join(hermes, '.env'), `OPENAI_BASE_URL="${legacy}/v1" # keep\r\nNOTE=${legacy}\r\n`)

  expect((await runRegisteredStartupTasks()).completed).toEqual([task])
  expect(await readFile(join(account, 'config.yaml.bak'), 'utf8')).toBe(config)
  const migrated = parse(await readFile(join(account, 'config.yaml'), 'utf8'))
  expect(migrated.providers).toEqual({
    'fun-codex': { base_url: `${next}/v1`, api_key: 'fixture' },
    'fun-claude': { base_url: next },
    other: { url: `${legacy}.invalid/v1` },
  })
  for (const dir of [profile, hermes]) expect(await readFile(join(dir, 'config.yaml'), 'utf8')).toContain(`${next}/v1`)
  expect(await readFile(join(hermes, '.env'), 'utf8')).toBe(`OPENAI_BASE_URL="${next}/v1" # keep\r\nNOTE=${legacy}\r\n`)
  expect((await runRegisteredStartupTasks()).skipped).toContain(task)
})

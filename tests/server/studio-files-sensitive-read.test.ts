import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureProfileConfig } from '../../packages/server/src/modules/studio/public/profile-config'
import { read as readFileRoute, write as writeFileRoute } from '../../packages/server/src/modules/studio/controllers/files'
import { download as downloadRoute } from '../../packages/server/src/modules/studio/controllers/download'
import { _resetFileProviderCache } from '../../packages/server/src/modules/studio/services/files/file-provider'

const ENV_BODY = 'OPENAI_API_KEY=placeholder-not-a-real-secret'
const AUTH_BODY = '{"token":"placeholder-not-a-real-secret"}'
const PLAIN_BODY = 'ordinary notes'

let root: string

function context(path: string, body?: Record<string, unknown>): any {
  return { query: { path }, state: {}, request: { body }, status: 200, body: null, set() {} }
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'studio-sensitive-read-'))
  await mkdir(join(root, 'nested'))
  await mkdir(join(root, '.config'))
  await writeFile(join(root, '.env'), ENV_BODY)
  await writeFile(join(root, 'auth.json'), AUTH_BODY)
  await writeFile(join(root, 'notes.txt'), PLAIN_BODY)
  await writeFile(join(root, 'download-notes.txt'), PLAIN_BODY)
  await writeFile(join(root, 'nested', '.env'), ENV_BODY)
  await writeFile(join(root, '.config', 'notes.txt'), PLAIN_BODY)
  configureProfileConfig({
    getProfileDir: () => root,
    getProfilesBaseDir: () => root,
    getActiveProfileName: () => 'default',
    listProfileNames: () => ['default'],
    providerEnvironmentMap: {},
    buildModelGroups: () => ({ default: '', groups: [] }),
    readConfigYaml: async () => ({}),
    readConfigYamlForProfile: async () => ({}),
    safeReadFile: async () => null,
    saveEnvValue: async () => {},
    saveEnvValueForProfile: async () => {},
    updateConfigYaml: async () => undefined,
    updateConfigYamlForProfile: async () => undefined,
  } as any)
})

beforeEach(() => _resetFileProviderCache())
afterAll(async () => { await rm(root, { recursive: true, force: true }) })

it('applies the sensitive-file policy to the studio file read route', async () => {
  for (const path of ['.env', '.env/', '.env/.', 'auth.json', 'auth.json/', 'nested/.env', 'nested/.env/']) {
    const ctx = context(path)
    await readFileRoute(ctx)
    expect(ctx.status, `read ${path}`).toBe(403)
    expect(ctx.body, `read ${path}`).toMatchObject({ code: 'permission_denied' })
    expect(JSON.stringify(ctx.body), `read ${path}`).not.toContain('placeholder-not-a-real-secret')
  }
})

it('still reads ordinary files through the studio file read route', async () => {
  for (const path of ['notes.txt', '.config/notes.txt']) {
    const ctx = context(path)
    await readFileRoute(ctx)
    expect(ctx.status, `read ${path}`).toBe(200)
    expect(ctx.body, `read ${path}`).toEqual({ content: PLAIN_BODY, path, size: PLAIN_BODY.length })
  }
})

it('keeps the write route policy unchanged', async () => {
  for (const path of ['.env', '.env/']) {
    const blocked = context(path, { path, content: 'overwritten' })
    await writeFileRoute(blocked)
    expect(blocked.status, `write ${path}`).toBe(403)
  }

  const allowed = context('notes.txt', { path: 'notes.txt', content: 'updated notes' })
  await writeFileRoute(allowed)
  expect(allowed.status).toBe(200)
})

it('applies the sensitive-file policy to the download route', async () => {
  for (const path of ['.env', '.env/', 'auth.json', 'nested/.env/']) {
    const ctx = context(path)
    await downloadRoute(ctx)
    expect(ctx.status, `download ${path}`).toBe(403)
    expect(ctx.body, `download ${path}`).toMatchObject({ code: 'permission_denied' })
    expect(Buffer.isBuffer(ctx.body) && ctx.body.includes(Buffer.from(ENV_BODY)), `download ${path}`).toBe(false)
  }

  const ctx = context('download-notes.txt')
  await downloadRoute(ctx)
  expect(ctx.status).toBe(200)
  expect(Buffer.isBuffer(ctx.body) && ctx.body.toString()).toBe(PLAIN_BODY)
})

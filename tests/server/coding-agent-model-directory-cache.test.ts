import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CodingAgentDefinition } from '../../packages/server/src/modules/coding-agents/contracts/definition'
import type { CodingAgentModelCatalog } from '../../packages/server/src/modules/coding-agents/contracts/models'

const logs = vi.hoisted(() => ({ debug: vi.fn(), warn: vi.fn(), info: vi.fn() }))
vi.mock('../../packages/server/src/modules/studio/public/logging', () => ({ logger: logs }))

import { createModelDirectory } from '../../packages/server/src/modules/coding-agents/services/models/directory'
import { CODEX_DEFINITION } from '../../packages/server/src/modules/coding-agents/services/codex/definition'
import { safeFileStore } from '../../packages/server/src/modules/studio/public/safe-file-store'

const definition: CodingAgentDefinition = CODEX_DEFINITION
const runDirectory = createModelDirectory()
let root: string
let env: NodeJS.ProcessEnv

function catalog(id: string): CodingAgentModelCatalog {
  return {
    agentId: 'codex', name: 'Codex', status: 'ready', source: 'cli', scope: 'available',
    models: [{ id, name: `Model ${id}` }], checkedAt: '2026-12-19T20:40:00.000Z', cached: false,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function seedCache(id = 'seed'): Promise<string> {
  const write = vi.spyOn(safeFileStore, 'writeText')
  await runDirectory(root, definition, env, false, async () => catalog(id))
  const path = write.mock.calls[0]?.[0]
  write.mockRestore()
  expect(typeof path).toBe('string')
  return path!
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'model-directory-cache-'))
  env = { HOME: root, CODEX_HOME: join(root, '.codex') }
  logs.debug.mockClear()
  logs.warn.mockClear()
  logs.info.mockClear()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

const posixOnly = it.skipIf(process.platform === 'win32')

it('writes the cache atomically with mode 0600 and replaces a permissive file', async () => {
  const path = await seedCache('first')
  expect(logs.debug).not.toHaveBeenCalled()
  expect(logs.warn).not.toHaveBeenCalled()
  expect((await stat(path)).mode & 0o777).toBe(0o600)
  expect(await readdir(dirname(path))).toEqual(['codex.json'])
  expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({
    version: 1, agentId: 'codex', scope: 'available', source: 'cli',
  })

  await chmod(path, 0o644)
  const write = vi.spyOn(safeFileStore, 'writeText')
  const refreshed = await runDirectory(root, definition, env, true, async () => catalog('second'))

  expect(write).toHaveBeenCalledTimes(1)
  expect(write).toHaveBeenCalledWith(path, expect.any(String), { mode: 0o600 })
  expect((await stat(path)).mode & 0o777).toBe(0o600)
  expect(JSON.parse(await readFile(path, 'utf8')).models).toEqual(refreshed.models)
  expect(await readdir(dirname(path))).toEqual(['codex.json'])
})

it('keeps the previous cache and reports an error when persistence fails', async () => {
  const path = await seedCache('first')
  const previous = await readFile(path, 'utf8')
  const write = vi.spyOn(safeFileStore, 'writeText').mockRejectedValueOnce(new Error('disk full'))

  const result = await runDirectory(root, definition, env, true, async () => catalog('second'))

  expect(write).toHaveBeenCalledTimes(1)
  expect(result).toMatchObject({ status: 'ready', refreshStatus: 'error' })
  expect(await readFile(path, 'utf8')).toBe(previous)
  expect(await readdir(dirname(path))).toEqual(['codex.json'])
  expect(logs.warn).toHaveBeenCalledWith('[coding-agent] unable to persist model directory for %s', 'codex')
})

posixOnly('cleans up its temp file when the atomic rename itself fails', async () => {
  const path = await seedCache('first')
  await rm(path)
  await mkdir(path)

  const result = await runDirectory(root, definition, env, false, async () => catalog('second'))

  expect(result.models.map(model => model.id)).toEqual(['second'])
  expect(await readdir(dirname(path))).toEqual(['codex.json'])
  expect(logs.debug).toHaveBeenCalled()
  expect(logs.warn).toHaveBeenCalledTimes(1)
})

it.each([
  ['truncated JSON', '{'],
  ['wrong version', JSON.stringify({
    version: 2, agentId: 'codex', scope: 'available', source: 'cli',
    models: [{ id: 'stale', name: 'Stale' }], checkedAt: '2026-12-19T20:40:00.000Z',
  })],
  ['invalid model entries', JSON.stringify({
    version: 1, agentId: 'codex', scope: 'available', source: 'cli',
    models: [null], checkedAt: '2026-12-19T20:40:00.000Z',
  })],
])('treats %s cache as a miss, removes it and logs debug without warnings', async (_name, raw) => {
  const path = await seedCache('old')
  await writeFile(path, raw)
  const discover = vi.fn(async (): Promise<CodingAgentModelCatalog> => ({ ...catalog('new'), status: 'empty', models: [] }))

  const result = await createModelDirectory()(root, definition, env, false, discover)

  expect(result.status).toBe('empty')
  expect(discover).toHaveBeenCalledTimes(1)
  expect(logs.warn).not.toHaveBeenCalled()
  expect(logs.debug).toHaveBeenCalledWith(
    expect.stringContaining('corrupt model directory cache'), 'codex', expect.any(String),
  )
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('treats non-ENOENT cache read failures as a miss with debug logging', async () => {
  vi.spyOn(safeFileStore, 'readText').mockRejectedValue(
    Object.assign(new Error('permission denied'), { code: 'EACCES' }),
  )
  const discover = vi.fn(async () => catalog('fresh'))

  const result = await createModelDirectory()(root, definition, env, false, discover)

  expect(result.models.map(model => model.id)).toEqual(['fresh'])
  expect(discover).toHaveBeenCalledTimes(1)
  expect(logs.warn).not.toHaveBeenCalled()
  expect(logs.debug).toHaveBeenCalledWith(
    expect.stringContaining('unable to read model directory cache'), 'codex', 'EACCES',
  )
})

it('deduplicates concurrent refreshes for the same cache path across directory instances', async () => {
  const pending = deferred<CodingAgentModelCatalog>()
  const discover = vi.fn(() => pending.promise)
  const write = vi.spyOn(safeFileStore, 'writeText')
  const first = createModelDirectory()
  const second = createModelDirectory()

  const calls = [
    first(root, definition, env, true, discover),
    second(root, definition, env, true, discover),
    first(root, definition, env, true, discover),
  ]
  await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(1))
  pending.resolve(catalog('shared'))
  const [a, b, c] = await Promise.all(calls)

  expect(discover).toHaveBeenCalledTimes(1)
  expect(write).toHaveBeenCalledTimes(1)
  for (const result of [a, b, c]) expect(result.models.map(model => model.id)).toEqual(['shared'])
  a.models.length = 0
  expect(b.models.map(model => model.id)).toEqual(['shared'])
  expect(c.models.map(model => model.id)).toEqual(['shared'])
})

it('deduplicates concurrent cold misses and persists the directory once', async () => {
  const pending = deferred<CodingAgentModelCatalog>()
  const discover = vi.fn(() => pending.promise)
  const write = vi.spyOn(safeFileStore, 'writeText')
  const first = createModelDirectory()
  const second = createModelDirectory()

  const calls = [
    first(root, definition, env, false, discover),
    second(root, definition, env, false, discover),
  ]
  await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(1))
  pending.resolve(catalog('cold'))
  const [a, b] = await Promise.all(calls)

  expect(discover).toHaveBeenCalledTimes(1)
  expect(write).toHaveBeenCalledTimes(1)
  expect(a.models).toEqual(b.models)
  const cached = await first(root, definition, env, false, async () => {
    throw new Error('cache should have been populated')
  })
  expect(cached.cached).toBe(true)
  expect(cached.models.map(model => model.id)).toEqual(['cold'])
})

it('serves complete snapshots while refreshes atomically replace the cache file', async () => {
  const path = await seedCache('initial')
  const directory = createModelDirectory()
  const write = vi.spyOn(safeFileStore, 'writeText')

  for (let round = 0; round < 12; round++) {
    const next = catalog(`round-${round}-0`)
    next.models = Array.from({ length: 200 }, (_, index) => ({
      id: `round-${round}-${index}`, name: `Model ${index}`,
    }))
    const refresh = directory(root, definition, env, true, async () => next)
    const readers = Array.from({ length: 6 }, () => directory(
      root, definition, env, false, async () => { throw new Error('readers must not trigger discovery') },
    ))

    const [refreshed, ...snapshots] = await Promise.all([refresh, ...readers])

    expect(refreshed.models).toHaveLength(200)
    for (const snapshot of snapshots) {
      expect(snapshot.status).toBe('ready')
      expect([1, 200]).toContain(snapshot.models.length)
    }
  }

  expect(write).toHaveBeenCalledTimes(12)
  for (const call of write.mock.calls) expect(call[2]).toEqual({ mode: 0o600 })
  expect(logs.debug).not.toHaveBeenCalled()
  expect(logs.warn).not.toHaveBeenCalled()
  expect((await stat(path)).mode & 0o777).toBe(0o600)
  expect(await readdir(dirname(path))).toEqual(['codex.json'])
  expect(JSON.parse(await readFile(path, 'utf8')).models).toHaveLength(200)
})

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCodingAgentModelDiscovery } from '../../packages/server/src/modules/coding-agents/services/models'
import { ModelDiscoveryError } from '../../packages/server/src/modules/coding-agents/services/models/types'
import { CODEX_DEFINITION } from '../../packages/server/src/modules/coding-agents/services/codex/definition'
import { codexModels } from '../../packages/server/src/modules/coding-agents/services/codex/models'
import { safeFileStore } from '../../packages/server/src/modules/studio/public/safe-file-store'

let root: string, env: NodeJS.ProcessEnv
const picker = { agent: 'codex', forPicker: true }
const refresh = { ...picker, refresh: true }
const first = { id: 'literal', name: 'Original', reasoningEfforts: ['high'] }
const next = { ...first, reasoningEfforts: ['low', 'high'] }

function startServer() {
  const getModels = createCodingAgentModelDiscovery({
    definitions: [CODEX_DEFINITION], home: () => root, dataHome: () => root,
    commandEnv: async () => env, resolveCommand: async () => ({ command: 'fixture' }),
    commandExecution: (command, args) => ({ command, args }),
  })
  return async (options: Parameters<typeof getModels>[0]) => (await getModels(options)).agents[0]
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'native-directory-'))
  env = { CODEX_HOME: root, OPENAI_API_KEY: 'private-test-key' }
  vi.spyOn(codexModels, 'discover').mockResolvedValue({ models: [first] })
  vi.useFakeTimers({ toFake: ['Date'] })
})
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

it('shares a durable picker directory across restarts and only writes changed public metadata', async () => {
  const write = vi.spyOn(safeFileStore, 'writeText')
  const server = startServer()
  const [a, b] = await Promise.all([server(picker), server(picker)])
  expect(a.models).toEqual([first])
  a.models.length = 0
  expect(b.models).toEqual([first])
  expect(write).toHaveBeenCalledTimes(1)
  expect(await readFile(write.mock.calls[0][0], 'utf8')).not.toContain('private-test-key')
  vi.setSystemTime(Date.now() + 90 * 86400_000)
  env.PATH = '/different-launch'
  const restarted = startServer()
  expect(await restarted({ forPicker: true })).toMatchObject({ ...b, cached: true })
  expect(codexModels.discover).toHaveBeenCalledTimes(1)
  await restarted(refresh)
  expect(write).toHaveBeenCalledTimes(1)
  vi.mocked(codexModels.discover).mockResolvedValue({ models: [next] })
  await Promise.all([restarted(refresh), restarted(refresh)])
  expect(codexModels.discover).toHaveBeenCalledTimes(3)
  expect(write).toHaveBeenCalledTimes(2)
  expect((await server(picker)).models).toEqual([next])
})

it.each(['empty', 'timeout', 'auth_required', 'error'] as const)('keeps the stored list when a refresh returns %s', async status => {
  const server = startServer()
  const saved = await server(picker)
  if (status === 'empty') vi.mocked(codexModels.discover).mockResolvedValueOnce({ models: [] })
  else vi.mocked(codexModels.discover).mockRejectedValueOnce(new ModelDiscoveryError(status))
  expect(await server(refresh)).toEqual({ ...saved, cached: true, refreshStatus: status })
  expect(await startServer()(picker)).toEqual({ ...saved, cached: true })
  expect(codexModels.discover).toHaveBeenCalledTimes(2)
})

it('retries cold empty results, repairs malformed snapshots and separates CLI homes', async () => {
  const server = startServer()
  const write = vi.spyOn(safeFileStore, 'writeText')
  vi.mocked(codexModels.discover).mockResolvedValueOnce({ models: [] })
  expect((await server(picker)).status).toBe('empty')
  expect(write).not.toHaveBeenCalled()
  expect((await server(picker)).models).toEqual([first])
  await writeFile(write.mock.calls[0][0], '{')
  vi.mocked(codexModels.discover).mockResolvedValueOnce({ models: [next] })
  expect((await server(picker)).models).toEqual([next])
  env.CODEX_HOME = join(root, 'other')
  expect((await server(picker)).models).toEqual([first])
  env.CODEX_HOME = root
  expect((await server(picker)).models).toEqual([next])
})

it('never uses the disk snapshot to confirm a preset or run, or replaces it during validation', async () => {
  await startServer()(picker)
  const restarted = startServer()
  await restarted(picker)
  vi.mocked(codexModels.discover).mockRejectedValueOnce(new ModelDiscoveryError('timeout'))
  expect((await restarted({ agent: 'codex', selection: { model: first.id } })).status).toBe('timeout')
  vi.setSystemTime(Date.now() + 61_000)
  vi.mocked(codexModels.discover).mockResolvedValueOnce({ models: [next] })
  expect((await restarted({ agent: 'codex' })).models).toEqual([next])
  expect((await restarted(picker)).models).toEqual([first])
})

it('keeps the previous directory when a changed list cannot be written', async () => {
  const server = startServer()
  const saved = await server(picker)
  vi.mocked(codexModels.discover).mockResolvedValueOnce({ models: [next] })
  vi.spyOn(safeFileStore, 'writeText').mockRejectedValueOnce(new Error('disk full'))
  expect(await server(refresh)).toEqual({ ...saved, cached: true, refreshStatus: 'error' })
  expect(await startServer()(picker)).toEqual({ ...saved, cached: true })
})

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCodingAgentModelDiscovery } from '../../packages/server/src/modules/coding-agents/services/models'
import { ModelDiscoveryError, type DiscoveredModels } from '../../packages/server/src/modules/coding-agents/services/models/types'
import { CODEX_DEFINITION } from '../../packages/server/src/modules/coding-agents/services/codex/definition'
import { codexModels } from '../../packages/server/src/modules/coding-agents/services/codex/models'
import { PI_DEFINITION } from '../../packages/server/src/modules/coding-agents/services/pi/definition'
import { piModels } from '../../packages/server/src/modules/coding-agents/services/pi/models'

const selection = { model: 'gpt-6.1-sol', reasoningEffort: 'high' }
const ready = { models: [
  { id: selection.model, name: 'GPT-6.1-Sol', reasoningEfforts: ['high', 'ultra'] },
  { id: 'another-model', name: 'Another', reasoningEfforts: ['low'] },
  { id: 'hidden', name: 'Hidden', hidden: true },
] }
const validate = { agent: 'codex', selection }
const timeout = new ModelDiscoveryError('timeout')
let root: string, env: NodeJS.ProcessEnv
let discover: ReturnType<typeof createCodingAgentModelDiscovery>
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'codex-bot-models-'))
  env = { CODEX_HOME: root }
  discover = createCodingAgentModelDiscovery({
    definitions: [CODEX_DEFINITION, PI_DEFINITION], home: () => root, dataHome: () => root,
    commandEnv: async () => env, resolveCommand: async () => ({ command: 'fixture' }),
    commandExecution: (command, args) => ({ command, args }),
  })
  vi.spyOn(codexModels, 'discover').mockResolvedValue(ready)
  vi.useFakeTimers({ toFake: ['Date'] })
})
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

it('validates against a recent directory while the shared Codex refresh is still blocked, then adopts its result', async () => {
  const [first] = (await discover({ agent: 'codex' })).agents
  vi.setSystemTime(Date.now() + 61_000)
  const next = Promise.withResolvers<DiscoveredModels>()
  vi.mocked(codexModels.discover).mockReturnValueOnce(next.promise)
  const picker = discover({ agent: 'codex' })
  await vi.waitFor(() => expect(codexModels.discover).toHaveBeenCalledTimes(2))
  const [saved] = (await discover(validate)).agents
  expect(saved).toEqual({ ...first, cached: true })
  saved.models.length = 0
  next.resolve({ models: [ready.models[1]] })
  expect((await picker).agents[0].models).toEqual([ready.models[1]])
  expect((await discover(validate)).agents[0].models).toEqual([ready.models[1]])
  expect(codexModels.discover).toHaveBeenCalledTimes(2)
})

it('keeps a confirmed visible choice on timeout without hiding the failure from the picker or extending its lifetime', async () => {
  const [first] = (await discover({ agent: 'codex' })).agents
  vi.mocked(codexModels.discover).mockRejectedValue(timeout)
  vi.setSystemTime(Date.now() + 61_000)
  expect((await discover(validate)).agents[0]).toEqual({ ...first, cached: true })
  expect((await discover({ agent: 'codex' })).agents[0].status).toBe('timeout')
  expect((await discover({ ...validate, refresh: true })).agents[0].status).toBe('timeout')
  expect((await discover({ agent: 'codex', selection: { model: 'another-model' } })).agents[0].status).toBe('ready')
  for (const choice of [{ model: 'missing' }, { model: 'hidden' }, { model: '' }, { ...selection, reasoningEffort: 'invented' }]) {
    expect((await discover({ agent: 'codex', selection: choice })).agents[0].status).toBe('timeout')
  }
  vi.setSystemTime(Date.parse(first.checkedAt) + 15 * 60_000)
  expect((await discover(validate)).agents[0].status).toBe('timeout')
})

it.each(['auth_required', 'not_installed', 'error', 'unsupported', 'empty'] as const)('discards the last directory on %s', async status => {
  await discover(validate)
  vi.setSystemTime(Date.now() + 61_000)
  if (status === 'empty') vi.mocked(codexModels.discover).mockResolvedValueOnce({ models: [] })
  else vi.mocked(codexModels.discover).mockRejectedValueOnce(new ModelDiscoveryError(status))
  expect((await discover(validate)).agents[0].status).toBe(status)
  vi.mocked(codexModels.discover).mockRejectedValueOnce(timeout)
  vi.setSystemTime(Date.now() + 61_000)
  expect((await discover(validate)).agents[0].status).toBe('timeout')
})

it.each(['auth.json', 'config.toml', 'environment', 'home'])('never reuses another Codex identity after changing %s', async change => {
  await discover(validate)
  if (change === 'environment') env.OTHER = 'different'
  else if (change === 'home') env.CODEX_HOME = join(root, 'other')
  else await writeFile(join(root, change), 'fixture')
  vi.mocked(codexModels.discover).mockRejectedValueOnce(timeout)
  expect((await discover(validate)).agents[0].status).toBe('timeout')
})

it.each(['logout', 'expiry'])('rechecks a Codex snapshot on %s during a pending validation', async change => {
  const [first] = (await discover(validate)).agents
  vi.setSystemTime(Date.now() + 61_000)
  vi.mocked(codexModels.discover).mockImplementationOnce(async () => {
    if (change === 'logout') await writeFile(join(root, 'auth.json'), '{}')
    else vi.setSystemTime(Date.parse(first.checkedAt) + 15 * 60_000)
    throw timeout
  })
  expect((await discover(validate)).agents[0].status).toBe('timeout')
})

it('preserves cold timeouts and never applies Codex recovery to another runtime', async () => {
  vi.mocked(codexModels.discover).mockRejectedValueOnce(timeout)
  expect((await discover(validate)).agents[0].status).toBe('timeout')
  vi.spyOn(piModels, 'discover').mockResolvedValueOnce(ready).mockRejectedValueOnce(timeout)
  expect((await discover({ agent: 'pi', selection })).agents[0].status).toBe('ready')
  vi.setSystemTime(Date.now() + 61_000)
  expect((await discover({ agent: 'pi', selection })).agents[0].status).toBe('timeout')
})

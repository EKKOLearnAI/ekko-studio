import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCodingAgentModelDiscovery } from '../../packages/server/src/modules/coding-agents/services/models'
import { ModelDiscoveryError, type DiscoveredModels } from '../../packages/server/src/modules/coding-agents/services/models/types'
import { CODEX_DEFINITION } from '../../packages/server/src/modules/coding-agents/services/codex/definition'
import { codexModels } from '../../packages/server/src/modules/coding-agents/services/codex/models'
import { CLAUDE_CODE_DEFINITION } from '../../packages/server/src/modules/coding-agents/services/claude-code/definition'
import { claudeCodeModels } from '../../packages/server/src/modules/coding-agents/services/claude-code/models'
import { QWEN_DEFINITION } from '../../packages/server/src/modules/coding-agents/services/qwen/definition'
import { qwenModels } from '../../packages/server/src/modules/coding-agents/services/qwen/models'
import { COPILOT_DEFINITION } from '../../packages/server/src/modules/coding-agents/services/copilot/definition'
import { copilotModels } from '../../packages/server/src/modules/coding-agents/services/copilot/models'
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
    definitions: [CODEX_DEFINITION, PI_DEFINITION, CLAUDE_CODE_DEFINITION, QWEN_DEFINITION, COPILOT_DEFINITION], home: () => root, dataHome: () => root,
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

it('does not validate a cold selection using a different CLI, and permits immediate retry after timeout', async () => {
  await discover(validate)
  const probe = vi.spyOn(piModels, 'discover').mockRejectedValueOnce(timeout).mockResolvedValueOnce(ready)
  const pi = { agent: 'pi', selection }
  expect((await discover(pi)).agents[0].status).toBe('timeout')
  expect((await discover({ agent: 'pi' })).agents[0].status).toBe('timeout')
  expect((await discover(pi)).agents[0].status).toBe('ready')
  expect(probe).toHaveBeenCalledTimes(2)
})

it.each([
  ['pi', piModels], ['claude-code', claudeCodeModels], ['qwen', qwenModels], ['copilot', copilotModels],
] as const)('recovers a confirmed %s choice without covering up manual refresh or execution timeouts', async (agent, adapter) => {
  const probe = vi.spyOn(adapter, 'discover').mockResolvedValueOnce(ready).mockRejectedValue(timeout)
  const first = (await discover({ agent })).agents[0]
  vi.setSystemTime(Date.now() + 61_000)
  expect((await discover({ agent, selection })).agents[0]).toEqual({ ...first, cached: true })
  expect((await discover({ agent })).agents[0].status).toBe('timeout')
  expect((await discover({ agent, selection, refresh: true })).agents[0].status).toBe('timeout')
  expect((await discover({ agent, selection: { ...selection, reasoningEffort: 'bad' } })).agents[0].status).toBe('timeout')
  probe.mockRejectedValueOnce(new ModelDiscoveryError('auth_required'))
  expect((await discover({ agent, refresh: true })).agents[0].status).toBe('auth_required')
  vi.setSystemTime(Date.now() + 10_000)
  expect((await discover({ agent, selection })).agents[0].status).toBe('timeout')
})

it('confirms a default with a fixed effort only when that exact effort is supported', async () => {
  vi.spyOn(claudeCodeModels, 'discover').mockResolvedValueOnce({ models: [
    { id: 'alias', name: 'Default', isDefault: true, reasoningEffort: 'high', reasoningEfforts: ['low'] },
  ] }).mockRejectedValue(timeout)
  const agent = 'claude-code'
  await discover({ agent })
  vi.setSystemTime(Date.now() + 61_000)
  const byEffort = (effort: string) => discover({ agent, selection: { model: '', reasoningEffort: effort } })
  expect((await byEffort('high')).agents[0].status).toBe('ready')
  expect((await byEffort('low')).agents[0].status).toBe('timeout')
})

it.each(['auth.json', 'models.json'])('isolates Pi catalogs after %s changes under a custom agent directory', async file => {
  env.PI_CODING_AGENT_DIR = root
  vi.spyOn(piModels, 'discover').mockResolvedValueOnce(ready).mockRejectedValue(timeout)
  await discover({ agent: 'pi' })
  await writeFile(join(root, file), '{}')
  expect((await discover({ agent: 'pi', selection })).agents[0].status).toBe('timeout')
})

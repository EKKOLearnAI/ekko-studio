import { afterAll, expect, it, vi } from 'vitest'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

const state = vi.hoisted(() => {
  const fs = require('node:fs')
  const path = require('node:path')
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'coding-agent-launch-credentials-'))
  const hermes = path.join(root, 'hermes')
  const entry = (name: string, keyEnv?: string) => [
    `  ${name}:`,
    `    name: ${name}`,
    `    base_url: https://api.${name}.invalid/v1`,
    ...(keyEnv ? [`    key_env: ${keyEnv}`] : []),
    '    api_mode: chat_completions',
    '    models:',
    '      - model-a',
  ].join('\n')
  vi.stubEnv('HERMES_WEB_UI_HOME', path.join(root, 'webui'))
  vi.stubEnv('HERMES_HOME', hermes)
  vi.stubEnv('HERMES_WEB_UI_TEST_DB_DIR', path.join(root, 'db'))
  vi.stubEnv('HERMES_DESKTOP', 'false')
  fs.mkdirSync(hermes, { recursive: true })
  fs.writeFileSync(path.join(hermes, 'config.yaml'), [
    'providers:',
    entry('acme', 'ACME_API_KEY'),
    entry('nokey'),
    '',
  ].join('\n'))
  fs.writeFileSync(path.join(hermes, '.env'), 'ACME_API_KEY=sk-acme\n')
  return { root }
})

// The launch path is exercised through the real profile, provider-account and
// provider-runtime adapters, so the generated config comes from production code.
import '../../packages/server/src/bootstrap/agent-profile-adapter'
import '../../packages/server/src/bootstrap/provider-store-adapter'
import { initAllHermesTables } from '../../packages/server/src/modules/studio/infrastructure/database/schemas'
import { createUser } from '../../packages/server/src/modules/studio/repositories/users-store'
import { config } from '../../packages/server/src/modules/studio/public/config'
import { configureProviderRuntime } from '../../packages/server/src/modules/studio/public/provider-runtime'
import { getModelContextLength, getModelRuntimeCapabilities } from '../../packages/server/src/modules/hermes/services/models/context'
import { withProviderAccount } from '../../packages/server/src/modules/studio/services/providers/account-store'
import { prepareCodingAgentLaunch, type CodingAgentLaunchInput } from '../../packages/server/src/modules/coding-agents/services'

configureProviderRuntime({
  getModelContextLength,
  getModelRuntimeCapabilities,
  invalidateProviderRuntime: () => ({ invalidatedRuns: 0, deferredRuns: 0 }),
})
initAllHermesTables()
const userId = createUser({
  username: 'launch-owner',
  password: 'fixture',
  role: 'super_admin',
  profiles: ['default'],
})!.id

const gatewayBaseUrl = `http://127.0.0.1:${config.port}/api/ekko-studio/models/v1`
const scopedInput: CodingAgentLaunchInput = { mode: 'scoped', provider: 'custom:acme', model: 'model-a' }

const prepare = (input: CodingAgentLaunchInput) => withProviderAccount(userId, () => prepareCodingAgentLaunch('opencode', input))

afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(state.root, { recursive: true, force: true })
})

it('resolves the stored provider credentials for a scoped launch that only carries provider and model', async () => {
  const launch = await prepare(scopedInput)
  const runtime = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT || '{}')
  const options = runtime.provider['hermes-studio'].options

  // The key is bound through the Studio gateway, so the CLI always receives a
  // resolvable base URL and a token instead of `baseURL: ""` plus an unset env.
  expect(options.baseURL).toBe(gatewayBaseUrl)
  expect(options.apiKey).toBe('{env:HERMES_OPENCODE_API_KEY}')
  expect(launch.env.HERMES_OPENCODE_API_KEY).toMatch(/^hwui_/)
  expect(launch.args).toEqual(['--model', 'hermes-studio/model-a'])
})

it('keeps explicit launch credentials working without a stored profile provider', async () => {
  const launch = await prepare({
    ...scopedInput,
    provider: 'custom:inline',
    baseUrl: 'https://inline.invalid/v1',
    apiKey: 'sk-inline',
  })
  const runtime = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT || '{}')

  expect(runtime.provider['hermes-studio'].options.baseURL).toBe(gatewayBaseUrl)
  expect(launch.env.HERMES_OPENCODE_API_KEY).toMatch(/^hwui_/)
  expect(launch.args).toEqual(['--model', 'hermes-studio/model-a'])
})

it('fails fast with the actionable error when the selected provider has no credential', async () => {
  await expect(prepare({ ...scopedInput, provider: 'custom:nokey' })).rejects.toThrow(/Coding agent provider credentials are missing/)
})
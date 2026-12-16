import { afterAll, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse } from 'smol-toml'

const state = vi.hoisted(() => {
  const { join } = require('node:path')
  const root = require('node:fs').mkdtempSync(join(require('node:os').tmpdir(), 'cursor-cli-'))
  vi.stubEnv('HERMES_WEB_UI_HOME', root)
  vi.stubEnv('HERMES_HOME', join(root, 'hermes'))
  vi.stubEnv('HERMES_CODING_AGENT_GLOBAL_HOME', root)
  vi.stubEnv('GROK_HOME', join(root, '.grok'))
  vi.stubEnv('GROK_AUTH_PATH', '')
  return { root, banner: '' }
})

vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const execute = async (command: string, args: string[]) => {
    if (args.includes('--version')) return { stdout: state.banner, stderr: '' }
    if (command === 'which' || command === 'where') return { stdout: join(state.root, 'agent'), stderr: '' }
    return { stdout: '', stderr: '' }
  }
  return { ...actual, execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: execute }) }
})

import { withProviderAccount } from '../../packages/server/src/modules/studio/services/providers/account-store'
import { prepareCodingAgentLaunch, type CodingAgentLaunchInput } from '../../packages/server/src/modules/coding-agents/services'
import { CURSOR_DEFINITION, isGrokBuildCli } from '../../packages/server/src/modules/coding-agents/services/cursor/definition'
import { acpApprovalArgs } from '../../packages/server/src/modules/coding-agents/services/runtime/acp-chat-turn'
import { createCodingAgentModelDiscovery } from '../../packages/server/src/modules/coding-agents/services/models'
import { mergeGrokConfigWithManagedMcp } from '../../packages/server/src/modules/coding-agents/services/grok/config'
import { readCodingAgentCredential } from '../../packages/server/src/modules/coding-agents/services/runtime/account-discovery'
import { setManagedMcpServerEnabled } from '../../packages/server/src/modules/coding-agents/services/mcp-overrides'

const legacy = '2026.09.28-64d2043'
const unified = 'grok 2.0.7 (11c359439e88, public 1.0.98) [unified]'
const input = { mode: 'global' as const, workspace: state.root, sessionId: 'chat', agentSessionId: 'native',
  model: 'composer', reasoningEffort: 'high', permissionMode: 'ask' as const }

const prepare = (options: CodingAgentLaunchInput) => withProviderAccount(1, () => prepareCodingAgentLaunch('cursor', options))

afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(state.root, { recursive: true, force: true })
})

it('keeps dated Cursor and the public Grok 1.x binary distinct from the unified runtime', async () => {
  for (const banner of [legacy, 'grok 1.0.98', '2.0.7', '']) expect(isGrokBuildCli(banner)).toBe(false)
  state.banner = legacy
  const launch = await prepare(input)
  expect(launch.cursorCli).toBeUndefined()
  expect(launch.args).toContain('--plugin-dir')
  expect(launch.env.GROK_HOME).toBeUndefined()
  expect(acpApprovalArgs(launch)).toBeUndefined()
})

it('keeps a private MCP configuration and a stable Grok session home across permission and run-token changes', async () => {
  state.banner = unified
  const home = join(state.root, '.grok')
  await mkdir(home, { recursive: true })
  const userConfig = '[models]\ndefault = "custom"\n[mcp_servers.user_tool]\ncommand = "example"\n'
  await writeFile(join(home, 'config.toml'), userConfig)
  await writeFile(join(home, 'auth.json'), '{}')
  setManagedMcpServerEnabled('cursor', 'default', 'ekko-studio-browser', false)
  const groupRuntimeScope = { roomId: 'room', agentId: 'member' }
  const launch = await prepare({ ...input, groupRuntimeScope, studioMcpTokenFile: 'first-token' })
  expect(launch).toMatchObject({ agentId: 'cursor', cursorCli: 'grok-build', command: 'agent' })
  expect(launch.args).not.toContain('--plugin-dir')
  expect(launch.env.GROK_AUTH_PATH).toBe(join(home, 'auth.json'))
  expect(existsSync(join(launch.rootDir, 'auth.json'))).toBe(false)
  expect(launch.env.GROK_HOME).toBe(launch.rootDir)
  const config = await readFile(join(launch.rootDir, 'config.toml'), 'utf8')
  expect(parse(config)).toMatchObject({ models: { default: 'custom' }, mcp_servers: {
    user_tool: { command: 'example' }, 'ekko-studio-browser': { enabled: false }, 'ekko-studio-api': { command: expect.any(String) },
  } })
  expect(acpApprovalArgs(launch)).toEqual(['--no-auto-update', '--permission-mode', 'default', '--reasoning-effort', 'high', '--model', 'composer', 'agent', '--no-leader', 'stdio'])
  const full = await prepare({ ...input, groupRuntimeScope, studioMcpTokenFile: 'next-token', permissionMode: 'full_access' })
  expect(full.rootDir).not.toBe(launch.rootDir)
  expect(await realpath(join(full.rootDir, 'agent-host'))).toBe(await realpath(join(launch.rootDir, 'agent-host')))
  expect(await readFile(join(launch.rootDir, 'config.toml'), 'utf8')).toBe(config)
  expect(config).toContain('first-token')
  expect(await readFile(join(full.rootDir, 'config.toml'), 'utf8')).toContain('next-token')
  expect(acpApprovalArgs(full)).toBeUndefined()
  expect(full.args).toContain('--always-approve')
  const other = await prepare({ ...input, sessionId: 'another-chat', groupRuntimeScope })
  expect(other.rootDir).not.toBe(full.rootDir)
  expect(await readFile(join(home, 'config.toml'), 'utf8')).toBe(userConfig)
})

it('uses the native Grok auth store for new and resumed global sessions without copying tokens', async () => {
  state.banner = 'grok 1.0.112'
  const home = join(state.root, '.grok')
  await mkdir(home, { recursive: true })
  await writeFile(join(home, 'auth.json'), '{}')
  const run = () => withProviderAccount(1, () => prepareCodingAgentLaunch('grok', { ...input, model: 'grok-4.6' }))
  const first = await run()
  expect(first.env.GROK_AUTH_PATH).toBe(join(home, 'auth.json'))
  expect(first.env.GROK_HOME).toBe(first.rootDir)
  expect(existsSync(join(first.rootDir, 'auth.json'))).toBe(false)
  const custom = join(state.root, 'custom.json')
  vi.stubEnv('GROK_AUTH_PATH', custom)
  try {
    const resumed = await run()
    expect(resumed.rootDir).toBe(first.rootDir)
    expect(resumed.env.GROK_AUTH_PATH).toBe(custom)
  } finally {
    vi.stubEnv('GROK_AUTH_PATH', '')
  }
})

it.each([[legacy, 'composer'], [unified, 'default']])('discovers the installed model format for %s', async (banner, expected) => {
  const fixture = join(state.root, 'models.cjs')
  await writeFile(fixture, `
    const args = process.argv.slice(2)
    if (args[0] === '--version') console.log(process.env.TEST_BANNER)
    else if (args[0] === 'models') console.log(process.env.TEST_BANNER.startsWith('grok')
      ? 'Available models:\\n  * default (default)' : 'composer - Composer (default)')
    else process.exit(1)
  `)
  const discover = createCodingAgentModelDiscovery({ definitions: [CURSOR_DEFINITION], home: () => state.root, dataHome: () => state.root,
    commandEnv: async () => ({ PATH: process.env.PATH, TEST_BANNER: banner }),
    resolveCommand: async () => ({ command: process.execPath, args: [fixture] }),
    commandExecution: (command, args) => ({ command, args }), timeoutMs: 3000,
  })
  const { agents } = await discover({ agent: 'cursor' })
  expect(agents[0]).toMatchObject({ agentId: 'cursor', status: 'ready', models: [expect.objectContaining({ id: expected, isDefault: true })] })
})

it('prefers the user MCP when a Studio plugin has the same name', () => {
  const user = '[mcp_servers.search]\ncommand = "user"\n[mcp_servers.search.env]\nLOCAL = "yes"'
  const managed = '[mcp_servers.search]\ncommand = "plugin"\n[mcp_servers.other]\ncommand = "other"'
  expect(parse(mergeGrokConfigWithManagedMcp(user, managed)).mcp_servers).toEqual({
    search: { command: 'user', env: { LOCAL: 'yes' } }, other: { command: 'other' },
  })
})

it('uses the account belonging to the detected binary under the same cursor ID', async () => {
  const options = { home: state.root, env: { XAI_API_KEY: 'fixture-grok', CURSOR_API_KEY: 'fixture-cursor' } }
  expect(await readCodingAgentCredential('cursor', options)).toMatchObject({ apiKey: 'fixture-cursor', account: { loginMode: 'cli' } })
  expect(await readCodingAgentCredential('cursor', { ...options, cursorCli: 'grok-build' }))
    .toMatchObject({ apiKey: 'fixture-grok', account: { loginMode: 'device' } })
})

it('recognizes a native Cursor login on the unified CLI without a Grok key file', async () => {
  const execJson = vi.fn().mockResolvedValue({ isAuthenticated: true, userEmail: 'dev@example.test' })
  const credential = await readCodingAgentCredential('cursor', { home: state.root, env: {}, cursorCli: 'grok-build', command: 'agent', execJson })
  expect(execJson).toHaveBeenCalledWith('agent', ['whoami', '--format', 'json'], {})
  expect(credential.account).toMatchObject({ signedIn: true, label: 'dev@example.test', loginMode: 'device' })
})

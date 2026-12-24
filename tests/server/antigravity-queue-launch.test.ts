import { afterAll, expect, it, vi } from 'vitest'
import { rm } from 'node:fs/promises'
import { withProviderAccount } from '../../packages/server/src/modules/studio/services/providers/account-store'
import { prepareCodingAgentLaunch, type CodingAgentLaunchInput } from '../../packages/server/src/modules/coding-agents/services'

const { root, execute } = vi.hoisted(() => {
  const { join } = require('node:path')
  const root = require('node:fs').mkdtempSync(join(require('node:os').tmpdir(), 'agy-launch-'))
  vi.stubEnv('HERMES_WEB_UI_HOME', root)
  vi.stubEnv('HERMES_WEBUI_STATE_DIR', root)
  vi.stubEnv('HERMES_HOME', join(root, 'hermes'))
  vi.stubEnv('HERMES_CODING_AGENT_GLOBAL_HOME', join(root, 'native'))
  const execute = vi.fn(async (_command: string, _args: string[]) => ({ stdout: '', stderr: '' }))
  return { root, execute }
})
vi.mock('child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: execute }),
}))

afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

it('prepares the AGY queue hook only for isolated chats without probing the CLI version', async () => {
  const hasHook = async (options: CodingAgentLaunchInput) => {
    const launch = await withProviderAccount(1, () => prepareCodingAgentLaunch('antigravity', {
      mode: 'global', workspace: root, model: 'test', reasoningEffort: 'high',
      sessionId: 'chat', agentSessionId: 'native', isolateSettings: true, ...options,
    }))
    return launch.files.some(file => file.key === 'agy-steering')
  }
  expect(await hasHook({})).toBe(true)
  expect(await hasHook({ sessionSource: 'group_chat' })).toBe(false)
  expect(await hasHook({ sessionSource: 'workflow' })).toBe(false)
  expect(await hasHook({ isolateSettings: false })).toBe(false)
  expect(await hasHook({ sessionId: undefined })).toBe(false)
  expect(execute.mock.calls.some(([, args]) => args.includes('--version'))).toBe(false)
})

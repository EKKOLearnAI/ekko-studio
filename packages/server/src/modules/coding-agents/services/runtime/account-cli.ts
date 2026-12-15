import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commandExecution } from '../../../studio/public/windows-command'
import { getCodingAgentGlobalHome } from '../../../studio/public/coding-agent-global-home'
import { createModelDiscoveryContext } from '../models/process'

export type AccountRpcMethod = 'auth.getStatus' | 'account.getQuota' | '_codebuddy.ai/getUserInfo'
type ReadAccountRpc = (method: AccountRpcMethod) => Promise<any>

export interface AccountCliOptions {
  command?: string
  home?: string
  env?: NodeJS.ProcessEnv
  accountRpc?: ReadAccountRpc
}

export async function withCopilotAccountRpc<T>(options: AccountCliOptions, read: (rpc: ReadAccountRpc) => Promise<T>): Promise<T> {
  return withNativeAccountCli(options, context => context.rpc(
    ['--headless', '--no-auto-update', '--stdio'],
    rpc => read(method => rpc.request(method)),
    'content-length',
  ))
}

export async function accountRpc(options: AccountCliOptions, method: AccountRpcMethod): Promise<any> {
  if (options.accountRpc) return options.accountRpc(method)
  if (!options.command) return null
  if (method === '_codebuddy.ai/getUserInfo') {
    return withNativeAccountCli(options, context => context.rpc(['--acp'], async rpc => {
      await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
      return rpc.request(method)
    }))
  }
  return withCopilotAccountRpc(options, rpc => rpc(method))
}

async function withNativeAccountCli<T>(
  options: AccountCliOptions,
  read: (context: ReturnType<typeof createModelDiscoveryContext>) => Promise<T>,
): Promise<T> {
  if (!options.command) throw new Error('Agent CLI is not installed')
  const cwd = await mkdtemp(join(tmpdir(), 'studio-agent-account-'))
  const home = options.home || getCodingAgentGlobalHome()
  try {
    return await read(createModelDiscoveryContext({
      command: { command: options.command }, cwd, home,
      env: { ...(options.env || process.env), HOME: home }, host: { commandExecution, timeoutMs: 10_000 },
    }))
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {})
  }
}

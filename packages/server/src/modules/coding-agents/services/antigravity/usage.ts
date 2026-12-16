import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { commandExecution } from '../../../studio/public/windows-command'

const execFileAsync = promisify(execFile)

export type AntigravityUsage =
  | { state: 'ok'; data: { groups: unknown[] } }
  | { state: 'reauth' | 'failed' | 'unavailable' }

// Only the native CLI can renew its Google session. Never run interactive login
// here, or return CLI diagnostics (which may contain account details).
export async function readAntigravityUsage(
  command: string, env: NodeJS.ProcessEnv, supportsStatus: boolean,
): Promise<AntigravityUsage> {
  async function run(args: string[]) {
    const execution = commandExecution(command, args)
    const { stdout } = await execFileAsync(execution.command, execution.args, {
      env, cwd: tmpdir(), timeout: 12_000, windowsHide: true, maxBuffer: 512 * 1024,
      windowsVerbatimArguments: execution.windowsVerbatimArguments,
    })
    return stdout
  }

  try {
    const result = JSON.parse(await run(['usage', '--json']))
    const data = result?.command?.data
    if (result?.status === 'SUCCESS' && result.command?.name === 'usage' && Array.isArray(data?.groups)) {
      return { state: 'ok', data }
    }
  } catch (error) {
    const { code, stderr } = error as { code?: number; stderr?: string }
    if (code === 1 && /invalid_grant|refresh token (?:has been )?revoked/i.test(stderr || '')) {
      return { state: 'reauth' }
    }
    if (!supportsStatus && code === 1 && /please sign in to view account usage/i.test(stderr || '')) {
      return { state: 'reauth' }
    }
  }

  // A quota outage alone is not proof of logout. agy 1.5.28+ has a read-only
  // status check. Other exit codes, timeouts and malformed output are inconclusive.
  if (supportsStatus) {
    try {
      await run(['login', '--status'])
    } catch (error) {
      const { code, stderr } = error as { code?: number; stderr?: string }
      if (code === 1 && /not signed in/i.test(stderr || '')) return { state: 'reauth' }
    }
  }
  return { state: 'failed' }
}

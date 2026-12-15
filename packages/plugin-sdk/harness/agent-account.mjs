import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

/** Render an argv vector and non-secret environment overrides for Studio's terminal. */
export function terminalCommand(args, env = {}, platform = process.platform) {
  const windows = platform === 'win32'
  const quote = value => {
    if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Invalid terminal argument')
    // PowerShell treats curly apostrophes in profile and executable paths as quote characters.
    const escaped = windows ? value.replace(/['\u2018-\u201b]/g, "$&$&") : value.replaceAll("'", "'\"'\"'")
    return "'" + escaped + "'"
  }
  const vars = Object.entries(env).map(([key, value]) => {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new Error('Invalid terminal environment variable')
    return windows ? '$env:' + key + ' = ' + quote(value) + ';' : key + '=' + quote(value)
  })
  return [...vars, ...(windows ? ['&'] : []), ...args.map(quote)].join(' ')
}

export function terminalAccount(command, signedIn, label) {
  if (!command) return { signedIn: false, canLogin: false }
  return { signedIn, canLogin: true, loginMode: 'terminal', terminalCommand: command, ...(signedIn && label ? { label } : {}) }
}

/** Never propagate raw command output or environment in a telemetry error. */
export async function readCli(executable, args, env, signal, acceptedExitCodes = []) {
  signal.throwIfAborted()
  const cwd = await mkdtemp(join(tmpdir(), 'studio-agent-query-'))
  try {
    const { stdout } = await exec(executable, args, { env, cwd, signal, timeout: 12000, maxBuffer: 512 * 1024, windowsHide: true })
    return stdout.trim()
  } catch (error) {
    signal.throwIfAborted()
    if (acceptedExitCodes.includes(error.code) && typeof error.stdout === 'string') return error.stdout.trim()
    throw new Error('The native CLI could not provide this information.')
  } finally { await rm(cwd, { recursive: true, force: true }).catch(() => {}) }
}

export async function readCliJson(...args) {
  const output = await readCli(...args)
  try { return JSON.parse(output) }
  catch { throw new Error('The native CLI returned an invalid status response.') }
}

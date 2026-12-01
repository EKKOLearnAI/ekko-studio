import { createCursorApprovalHook } from './approval-hook'
import type { RequestToolApproval } from '../../protocol/acp/permission'
import { killOwnedProcessTree } from '../../../studio/public/process-tree'
import { spawn, type ChildProcess } from 'child_process'
import { StringDecoder } from 'node:string_decoder'
import type { CodingAgentImageInput } from '../../protocol/types'
import { normalizeWindowsCommandPath, windowsCmdShimExecution, windowsCommandNeedsShell } from '../../../studio/public/windows-command'
import { parseCursorStreamJsonLine, type CursorStreamEvent } from './stream-json'

export const CURSOR_COMPACT_UNSUPPORTED = 'Native /compact is not supported for cursor'

export interface CursorTurnProcessInput {
  command: string
  baseArgs: string[]
  workspaceDir: string
  env: NodeJS.ProcessEnv
  nativeSessionId: string
  resume: boolean
  input: string
  images: CodingAgentImageInput[]
  onEvent: (event: CursorStreamEvent) => void
  requestApproval?: RequestToolApproval
  onStderr: (chunk: Buffer) => void
  onError: (error: Error) => void
  onClose: (code: number | null) => void
}

export function buildCursorTurnArgs(
  baseArgs: string[],
  nativeSessionId: string,
  resume: boolean,
  images: CodingAgentImageInput[] = [],
  ask = false,
): string[] {
  const resumeArgs = resume && String(nativeSessionId || '').trim()
    ? ['--resume', String(nativeSessionId).trim()]
    : []
  return [
    '-p',
    ...(ask ? [] : ['--force']),
    '--trust',
    '--output-format',
    'stream-json',
    '--stream-partial-output',
    ...resumeArgs,
    ...baseArgs.filter(arg => !ask || !['--force', '--yolo', '--approve-mcps'].includes(arg)),
    ...images.flatMap(image => ['--image', image.path]),
  ]
}

export function createCursorStdoutReader(): { push(chunk: Buffer): string[]; end(): string[] } {
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  const takeLines = (flush: boolean): string[] => {
    const lines = buffer.split(/\r?\n/)
    buffer = flush ? '' : lines.pop() || ''
    return lines.filter(line => line.length > 0)
  }
  return {
    push(chunk: Buffer) {
      buffer += decoder.write(chunk)
      return takeLines(false)
    },
    end() {
      buffer += decoder.end()
      return takeLines(true)
    },
  }
}

function spawnCursor(command: string, args: string[], input: CursorTurnProcessInput): ChildProcess {
  const normalizedCommand = process.platform === 'win32' ? normalizeWindowsCommandPath(command) : command
  if (process.platform === 'win32' && windowsCommandNeedsShell(command)) {
    const execution = windowsCmdShimExecution(normalizedCommand, args)
    return spawn(execution.command, execution.args, {
      cwd: input.workspaceDir,
      env: input.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: execution.windowsVerbatimArguments,
    })
  }
  return spawn(normalizedCommand, args, {
    cwd: input.workspaceDir,
    env: input.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    // The shared stop path signals -pid to terminate the CLI and its tools.
    detached: process.platform !== 'win32',
    windowsHide: true,
  })
}

export function startCursorTurnProcess(input: CursorTurnProcessInput): ChildProcess {
  const gate = input.requestApproval && createCursorApprovalHook(input.requestApproval)
  const args = buildCursorTurnArgs(input.baseArgs, input.nativeSessionId, input.resume, input.images, !!gate)
  if (gate) args.push('--plugin-dir', gate.directory)
  let child: ChildProcess
  try { child = spawnCursor(input.command, args, input) } catch (error) { gate?.close(); throw error }
  let probe: ChildProcess | undefined
  const terminate = (proc?: ChildProcess) => {
    if (!proc?.pid || proc.exitCode != null || proc.signalCode != null) return
    const pid = proc.pid
    killOwnedProcessTree(pid, () => {
      try { process.kill(-pid, 'SIGKILL') } catch { proc.kill('SIGKILL') }
    })
  }
  const stdout = createCursorStdoutReader()
  const forward = (event: CursorStreamEvent) => {
    if (gate && !gate.ready() && !['session', 'error'].includes(event.type)) {
      input.onError(new Error('Cursor did not activate the approval hook for this session'))
      terminate(child)
      return
    }
    input.onEvent(event)
  }
  child.stdout?.on('data', (chunk: Buffer) => {
    for (const line of stdout.push(chunk)) {
      const event = parseCursorStreamJsonLine(line, { streamPartial: true })
      if (event) forward(event)
    }
  })
  child.stderr?.on('data', input.onStderr)
  child.on('error', error => { gate?.close(); terminate(probe); input.onError(error) })
  child.on('close', (code) => {
    gate?.close()
    terminate(probe)
    for (const line of stdout.end()) {
      const event = parseCursorStreamJsonLine(line, { streamPartial: true })
      if (event) forward(event)
    }
    input.onClose(code)
  })
  child.stdin?.on('error', input.onError)
  // Cursor reads stdin when no positional prompt is supplied.
  const submit = () => child.stdin?.end(input.input || (input.images.length ? 'Inspect the attached images.' : ''))
  if (!gate) submit()
  else {
    // Headless Cursor reads stdin before loading hooks. Probe discovery in the
    // same workspace before submitting the real prompt to the waiting process.
    let timer: ReturnType<typeof setTimeout>
    const failed = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Cursor approval hook did not start')), 30_000)
      timer.unref()
      child.once('close', () => reject(new Error('Cursor session closed')))
      void gate.listening.then(() => {
        if (child.exitCode != null || child.signalCode != null) throw new Error('Cursor session closed')
        probe = spawnCursor(input.command, ['-p', '--trust', '--mode', 'ask', '--plugin-dir', gate.directory], input)
        probe.once('error', reject)
        probe.once('close', () => reject(new Error('Cursor did not load its approval hook')))
        probe.stdin?.on('error', reject)
        probe.stdout?.resume()
        probe.stderr?.resume()
        probe.stdin?.end('Reply OK without using tools.')
      }).catch(reject)
    })
    void Promise.race([gate.probeReady, failed]).then(() => {
      terminate(probe)
      gate.activate()
      submit()
    }).catch(error => { input.onError(error); terminate(child) }).finally(() => clearTimeout(timer))
  }
  return child
}

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CodeExecTool } from '../../packages/ekko-agent/src/tools/code-exec'
import { TerminalExecTool } from '../../packages/ekko-agent/src/tools/terminal'

// Prints its port once it accepts connections, and exits by itself if a test fails to stop it.
const SERVER = `
const server = require('node:net').createServer(socket => socket.end())
server.listen(0, '127.0.0.1', () => console.log('port=' + server.address().port))
if (process.argv.includes('--ignore-sigterm')) process.on('SIGTERM', () => {})
setTimeout(() => process.exit(), 15_000)
`

describe.skipIf(process.platform === 'win32')('stopping a command that started other processes', () => {
  const terminal = new TerminalExecTool()
  let workspaceRoot: string

  beforeEach(async () => {
    workspaceRoot = await mkdtemp(join(tmpdir(), 'ekko-process-tree-'))
    await writeFile(join(workspaceRoot, 'server.cjs'), SERVER)
  })
  afterEach(() => rm(workspaceRoot, { recursive: true, force: true }))

  it('stops a background server when terminal_exec times out', async () => {
    const result = await terminal.execute(shell('node server.cjs & echo started', 1_500), { workspaceRoot })

    expect(result).toMatchObject({ ok: false, error: 'Command timed out after 1500ms', data: { timedOut: true } })
    expect(result.content).toContain('started')
    await expect.poll(() => acceptsConnections(result.content)).toBe(false)
  })

  it('stops the whole command when the run is aborted', async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 1_500)
    const result = await terminal.execute(shell('node server.cjs; echo done', 60_000), {
      workspaceRoot,
      signal: controller.signal,
    })

    expect(result).toMatchObject({ ok: false, error: 'Command aborted.', data: { aborted: true } })
    await expect.poll(() => acceptsConnections(result.content)).toBe(false)
  })

  it('kills a process that ignores SIGTERM', async () => {
    const result = await terminal.execute(shell('node server.cjs --ignore-sigterm; echo done', 1_500), { workspaceRoot })

    expect(result.data).toMatchObject({ timedOut: true })
    await expect.poll(() => acceptsConnections(result.content)).toBe(false)
  })

  it('stops processes started by a code_exec script', async () => {
    const codeExec = new CodeExecTool({ dispatch: async () => ({ ok: true, content: '' }), timeoutMs: 1_500 })
    const result = await codeExec.execute({
      language: 'node',
      code: [
        "import { spawn } from 'node:child_process'",
        "spawn(process.execPath, ['server.cjs'], { stdio: 'inherit' })",
      ].join('\n'),
    }, { workspaceRoot })

    expect(result.data).toMatchObject({ timedOut: true })
    await expect.poll(() => acceptsConnections(result.content)).toBe(false)
  })

  it('leaves a background job of a finished command running', async () => {
    const result = await terminal.execute(
      shell('node server.cjs > server.log 2>&1 & until grep port= server.log; do sleep 0.1; done; echo pid=$!', 10_000),
      { workspaceRoot },
    )

    expect(result.ok).toBe(true)
    expect(await acceptsConnections(result.content)).toBe(true)
    process.kill(Number(/pid=(\d+)/.exec(result.content)?.[1]))
  })
}, 10_000)

function shell(script: string, timeoutMs: number) {
  return { command: 'sh', args: ['-c', script], timeoutMs }
}

function acceptsConnections(output: string): Promise<boolean> {
  const port = Number(/port=(\d+)/.exec(output)?.[1])
  expect(port).toBeGreaterThan(0)
  return new Promise(resolve => {
    const socket = connect(port, '127.0.0.1')
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

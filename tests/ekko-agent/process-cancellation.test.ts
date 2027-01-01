import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const terminate = vi.hoisted(() => vi.fn())
vi.mock('../../packages/ekko-agent/src/tools/process-tree', () => ({ terminateProcessTree: terminate }))

import { CodeExecTool } from '../../packages/ekko-agent/src/tools/code-exec'
import { TerminalExecTool } from '../../packages/ekko-agent/src/tools/terminal'

describe('command cancellation', () => {
  let workspaceRoot: string
  beforeEach(async () => {
    workspaceRoot = await mkdtemp(join(tmpdir(), 'ekko-cancel-'))
    terminate.mockReset()
  })
  afterEach(() => rm(workspaceRoot, { recursive: true, force: true }))

  it.each(['terminal', 'code'] as const)('does not launch %s when cancelled during directory preparation', async kind => {
    const marker = join(workspaceRoot, 'executed')
    const controller = new AbortController()
    const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`
    const resultPromise = kind === 'terminal'
      ? new TerminalExecTool().execute({ command: process.execPath, args: ['-e', script] }, { workspaceRoot, signal: controller.signal })
      : new CodeExecTool({ dispatch: async () => ({ ok: true, content: '' }) }).execute({
          language: 'node', code: `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran')`,
        }, { workspaceRoot, signal: controller.signal })
    controller.abort()
    const result = await resultPromise
    expect(result).toMatchObject({ ok: false, data: { aborted: true } })
    await expect(access(marker)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(terminate).not.toHaveBeenCalled()
  })

  it.each(['terminal', 'code'] as const)('starts termination only once when %s is cancelled during timeout cleanup', async kind => {
    const controller = new AbortController()
    terminate.mockImplementation(() => controller.abort())
    const context = { workspaceRoot, signal: controller.signal, timeoutMs: 30 }
    const result = kind === 'terminal'
      ? await new TerminalExecTool().execute({ command: process.execPath, args: ['-e', 'setTimeout(() => {}, 300)'] }, context)
      : await new CodeExecTool({ dispatch: async () => ({ ok: true, content: '' }) }).execute({ language: 'node', code: 'await new Promise(r => setTimeout(r, 300))' }, context)
    expect(result).toMatchObject({ ok: false, data: { timedOut: true, aborted: true } })
    expect(terminate).toHaveBeenCalledOnce()
  })
})

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const startAntigravityTurnProcess = vi.hoisted(() => vi.fn())
const startAntigravityPrintCommandProcess = vi.hoisted(() => vi.fn())
vi.mock('../../packages/server/src/modules/coding-agents/services/antigravity/turn-process', () => ({
  startAntigravityTurnProcess,
  startAntigravityPrintCommandProcess,
}))

import {
  ANTIGRAVITY_COMPACT_FALLBACK_TEXT,
  formatAntigravityPrintOutput,
  resolveAntigravitySlashCommand,
} from '../../packages/server/src/modules/coding-agents/services/antigravity/slash-commands'
import { applyResponseStreamEvent, flushResponseRunToDb } from '../../packages/server/src/modules/studio/services/chat-run/response-stream'
import { extractResponseText } from '../../packages/server/src/modules/studio/services/chat-run/response-utils'
import { initAllHermesTables } from '../../packages/server/src/modules/studio/infrastructure/database/schemas'
import { configureRunState } from '../../packages/server/src/modules/studio/public/run-state'
import { CodingAgentRunManager } from '../../packages/server/src/modules/coding-agents/services/runtime/run-manager'
import { getSessionContextMessages } from '../../packages/server/src/modules/studio/public/sessions'
import type { AntigravityEvent } from '../../packages/server/src/modules/coding-agents/services/antigravity/stream-json'

type MockChild = EventEmitter & { pid: number; killed: boolean; exitCode: number | null; signalCode: null }

function makeChild(): MockChild {
  const child = new EventEmitter() as MockChild
  child.pid = 2147483002
  child.killed = false
  child.exitCode = null
  child.signalCode = null
  return child
}

describe('resolveAntigravitySlashCommand', () => {
  let tmpDir = ''

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'agy-slash-unit-'))
  })

  afterEach(async () => {
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true })
  })

  it('reorders allowlisted workflow commands ahead of the Studio system prompt', () => {
    const prefix = 'Ekko Studio MCP usage: test.'
    const suffix = '\n\n<studio_task_plan_context>ctx</studio_task_plan_context>'
    for (const cmd of ['/plan fix bug', '/goal ship it', '/boost debug race', '/teamwork build', '/swarm split', '/grill-me align', '/learn rule', '/agy-customizations help', '/antigravity-guide plans']) {
      const res = resolveAntigravitySlashCommand(cmd + suffix, prefix, tmpDir, { HOME: tmpDir })
      expect(res.mode).toBe('turn')
      if (res.mode === 'turn') {
        expect(res.turnInput.startsWith(cmd)).toBe(true)
        expect(res.turnInput).toContain(prefix)
      }
    }
  })

  it('sends bare /compact without Studio prefix or trailing XML contexts', () => {
    const res = resolveAntigravitySlashCommand(
      '/compact\n\n<studio_task_plan_context>ctx</studio_task_plan_context>',
      'Ekko Studio MCP usage: test.',
      tmpDir,
      { HOME: tmpDir },
    )
    expect(res).toEqual({ mode: 'turn', turnInput: '/compact' })
  })

  it('reorders installed local skills discovered via SKILL.md', async () => {
    const skillDir = join(tmpDir, '.gemini', 'config', 'skills', 'custom-ops')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), '# Custom Ops\n')

    const res = resolveAntigravitySlashCommand('/custom-ops check', 'Studio prefix', tmpDir, { HOME: tmpDir })
    expect(res).toEqual({ mode: 'turn', turnInput: '/custom-ops check\n\nStudio prefix' })
  })

  it('keeps unsupported or TUI-only slash commands wrapped after the Studio prefix', () => {
    const prefix = 'Studio prefix'
    for (const cmd of ['/schedule every 5m check', '/browser open example.com', '/diff', '/fork', '/model', '/effort high', '/unknown-cmd']) {
      const res = resolveAntigravitySlashCommand(cmd, prefix, tmpDir, { HOME: tmpDir })
      expect(res).toEqual({ mode: 'turn', turnInput: `${prefix}\n\n${cmd}` })
    }
  })

  it('routes verified read-only print commands to standalone --print execution', () => {
    const suffix = '\n\n<studio_session_tasks_context>ctx</studio_session_tasks_context>'
    expect(resolveAntigravitySlashCommand('/quota' + suffix, 'prefix', tmpDir, { HOME: tmpDir }))
      .toEqual({ mode: 'print', printCommand: '/usage' })
    expect(resolveAntigravitySlashCommand('/credits', 'prefix', tmpDir, { HOME: tmpDir }))
      .toEqual({ mode: 'print', printCommand: '/credits' })
    expect(resolveAntigravitySlashCommand('/skills', 'prefix', tmpDir, { HOME: tmpDir }))
      .toEqual({ mode: 'print', printCommand: '/skills' })
    expect(resolveAntigravitySlashCommand('/skills reload', 'prefix', tmpDir, { HOME: tmpDir }))
      .toEqual({ mode: 'print', printCommand: '/skills reload' })
    expect(resolveAntigravitySlashCommand('/plugin', 'prefix', tmpDir, { HOME: tmpDir }))
      .toEqual({ mode: 'print', printCommand: '/plugin list' })
    expect(resolveAntigravitySlashCommand('/plugin list', 'prefix', tmpDir, { HOME: tmpDir }))
      .toEqual({ mode: 'print', printCommand: '/plugin list' })
    expect(resolveAntigravitySlashCommand('/hooks', 'prefix', tmpDir, { HOME: tmpDir }))
      .toEqual({ mode: 'print', printCommand: '/hooks' })
    expect(resolveAntigravitySlashCommand('/permissions', 'prefix', tmpDir, { HOME: tmpDir }))
      .toEqual({ mode: 'print', printCommand: '/permissions' })
    expect(resolveAntigravitySlashCommand('/changelog', 'prefix', tmpDir, { HOME: tmpDir }))
      .toEqual({ mode: 'print', printCommand: '/changelog' })
  })

  it('formats tab-separated print output cleanly', () => {
    expect(formatAntigravityPrintOutput('Gemini Models\tWeekly\t95%\n', '/usage'))
      .toBe('Gemini Models | Weekly | 95%')
    expect(formatAntigravityPrintOutput('   ', '/agents'))
      .toBe('(/agents returned empty output)')
  })
})

describe('CodingAgentRunManager Antigravity slash commands', () => {
  let workspaceDir = ''
  let sessionId = ''
  let manager: CodingAgentRunManager
  const events: Array<{ event: string; payload: unknown }> = []

  beforeAll(() => { initAllHermesTables() })

  beforeEach(async () => {
    events.length = 0
    startAntigravityTurnProcess.mockReset()
    startAntigravityPrintCommandProcess.mockReset()
    workspaceDir = await mkdtemp(join(tmpdir(), 'agy-slash-run-'))
    sessionId = `agy-slash-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    configureRunState({
      applyResponseStreamEvent,
      calcAndUpdateUsage: async () => ({}),
      completeWorkspaceRunCheckpoint: () => undefined,
      extractResponseText,
      flushResponseRunToDb,
      getChatRunServer: () => ({
        emitExternalEvent: (_id: string, event: string, payload: unknown) => { events.push({ event, payload }) },
      }),
      getOrCreateSession: () => ({ messages: [], isWorking: false, events: [], queue: [] }),
      startWorkspaceRunCheckpoint: () => undefined,
      updateContextTokenUsage: () => undefined,
    })
    manager = new CodingAgentRunManager()
    manager.start({
      agentSessionId: sessionId,
      agentId: 'antigravity',
      agentNativeSessionId: 'conv-native-1',
      mode: 'global',
      profile: 'default',
      provider: '',
      model: '',
      sessionId,
      command: 'agy',
      args: [],
      shellCommand: '',
      workspaceDir,
    })
  })

  afterEach(async () => {
    manager?.stop(sessionId)
    if (workspaceDir) await rm(workspaceDir, { recursive: true, force: true })
  })

  async function untilTerminal() {
    await vi.waitFor(() => {
      expect(events.some(entry => entry.event === 'run.completed' || entry.event === 'run.failed')).toBe(true)
    })
    await new Promise(resolve => setImmediate(resolve))
  }

  it('runs native /compact and emits fallback confirmation text when checkpoint returns empty response', async () => {
    let capturedInput = ''
    let onEvent: ((event: AntigravityEvent) => void) | undefined
    let onClose: ((code: number | null) => void) | undefined
    startAntigravityTurnProcess.mockImplementation((opts: any) => {
      capturedInput = opts.input
      onEvent = opts.onEvent
      onClose = opts.onClose
      return makeChild()
    })

    const result = await manager.compact(sessionId)
    expect(result).toEqual({ started: true })
    expect(capturedInput).toBe('/compact')

    onEvent?.({ type: 'complete' })
    onClose?.(0)
    await untilTerminal()

    expect(events.some(entry => entry.event === 'run.completed')).toBe(true)
    const rows = getSessionContextMessages(sessionId)
    expect(rows.some(row => row.role === 'assistant' && row.content.includes(ANTIGRAVITY_COMPACT_FALLBACK_TEXT))).toBe(true)
  })

  it('routes /quota through standalone --print /usage without invoking stream-json turn process', async () => {
    let capturedPrintCmd = ''
    startAntigravityPrintCommandProcess.mockImplementation((opts: any) => {
      capturedPrintCmd = opts.printCommand
      queueMicrotask(() => opts.onComplete('Gemini Models\tWeekly Limit Remaining\t98%\n'))
      return makeChild()
    })

    manager.send(sessionId, '/quota\n\n<studio_task_plan_context>ctx</studio_task_plan_context>', {
      systemPrompt: 'Ekko Studio MCP usage',
    })
    await untilTerminal()

    expect(startAntigravityTurnProcess).not.toHaveBeenCalled()
    expect(capturedPrintCmd).toBe('/usage')
    expect(events.some(entry => entry.event === 'run.completed')).toBe(true)
    const rows = getSessionContextMessages(sessionId)
    expect(rows.some(row => row.role === 'assistant' && row.content.includes('Gemini Models | Weekly Limit Remaining | 98%'))).toBe(true)
  })
})

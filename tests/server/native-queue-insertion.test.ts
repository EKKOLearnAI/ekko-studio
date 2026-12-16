import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { PassThrough, Writable } from 'node:stream'
import { NativeAcpTurn } from '../../packages/server/src/modules/coding-agents/protocol/acp/turn'
import { DshAcpTurn } from '../../packages/server/src/modules/coding-agents/services/dsh/acp-turn'
import type { SendSteering } from '../../packages/server/src/modules/studio/contracts/runs/session'
import { execSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { claudeBoundaryReady, claudeQueueHooks } from '../../packages/server/src/modules/coding-agents/services/claude-code/queue-boundary'
import { CodingAgentRunManager } from '../../packages/server/src/modules/coding-agents/services/runtime/run-manager'
import { piStudioRuntimeExtension } from '../../packages/server/src/modules/coding-agents/services'
import ts from 'typescript'

const dirs: string[] = []
function newMarker() {
  const root = mkdtempSync(join(tmpdir(), 'studio-boundary-'))
  dirs.push(root)
  return join(root, 'request')
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

it('preserves user hooks and accepts only the matching foreground Claude batch', () => {
  const marker = newMarker()
  const original = { hooks: [{ type: 'command', command: 'other' }] }
  const hooks = claudeQueueHooks({ PostToolBatch: [original], Stop: [original] }) as any
  expect(hooks.PostToolBatch[0]).toBe(original)
  expect(hooks.Stop).toEqual([original])
  function call(event: string, fields = {}) {
    return execSync(hooks[event].at(-1).hooks[0].command, {
      env: { ...process.env, EKKO_CLAUDE_QUEUE_BOUNDARY: marker },
      input: JSON.stringify({ hook_event_name: event, session_id: 's', ...fields }), encoding: 'utf8',
    }).trim()
  }
  expect(claudeBoundaryReady(marker, '2.1.348', 's')).toBe(false)
  call('SessionStart')
  expect(claudeBoundaryReady(marker, '2.1.348', 's')).toBe(true)
  expect(claudeBoundaryReady(marker, '2.1.100', 's')).toBe(false)
  expect(claudeBoundaryReady(marker, '2.1.348', 'other')).toBe(false)
  expect(call('PostToolBatch')).toBe('')
  writeFileSync(marker, '')
  expect(call('PostToolBatch', { agent_id: 'child' })).toBe('')
  expect(call('PostToolBatch', { session_id: 'another' })).toBe('')
  expect(JSON.parse(call('PostToolBatch'))).toEqual({ continue: false })
  expect(call('PostToolBatch')).toBe('')
  expect(existsSync(marker + '.reached')).toBe(true)
})

it('checks the Pi marker in native turn_end only and allows cancellation before consumption', async () => {
  const marker = newMarker()
  vi.stubEnv('HERMES_PI_QUEUE_BOUNDARY', marker)
  vi.stubEnv('HERMES_PI_DYNAMIC_PROMPT_FILE', '')
  const hooks: Record<string, Function> = {}
  const ctx = { abort: vi.fn(), ui: { notify: vi.fn() } }
  const source = ts.transpile(piStudioRuntimeExtension(), { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 })
  const extension = { default: null as any }
  new Function('exports', 'require', source)(extension, require)
  extension.default({ on: (name: string, fn: Function) => { hooks[name] = fn } })
  await hooks.before_agent_start({}, ctx)
  expect(ctx.ui.notify).toHaveBeenCalledWith('studio:queue:ready')
  const manager = new CodingAgentRunManager() as any
  manager.emitToChat = vi.fn()
  const state: any = { runId: 'manager' }
  const run = { state, id: 'manager', printResponseId: 'turn', launch: { sessionId: 's' }, currentChild: {}, queueBoundaryPath: marker }
  manager.offerQueueBoundary(run, marker)
  const boundary = state.safeQueueInsertion
  expect(boundary.turnId).toBe('turn')
  expect(boundary.request().status).toBe('accepted')
  expect(ctx.abort).not.toHaveBeenCalled()
  boundary.cancel()
  hooks.turn_end({ toolResults: [{}, {}] }, ctx)
  expect(ctx.abort).not.toHaveBeenCalled()
  expect(boundary.request().status).toBe('accepted')
  hooks.turn_end({ toolResults: [] }, ctx)
  expect(ctx.abort).not.toHaveBeenCalled()
  hooks.turn_end({ toolResults: [{}, {}] }, ctx)
  hooks.turn_end({ toolResults: [{}, {}] }, ctx)
  expect(ctx.abort).toHaveBeenCalledTimes(1)
  expect(ctx.ui.notify).toHaveBeenLastCalledWith('studio:queue:reached')
  run.printResponseId = 'another'
  expect(boundary.request().status).toBe('not_running')
  manager.clearQueueBoundary(run)
  expect(state.safeQueueInsertion).toBeUndefined()
  expect(existsSync(marker)).toBe(false)
})

it.each(['ekko', 'hermes'])('separates immediate, safe and legacy %s requests and recalls a waiting batch', async runtime => {
  const { ChatRunSocket } = await import('../../packages/server/src/modules/studio/sockets/chat-run')
  const { AgentRuntime } = await import('../../packages/ekko-agent/src')
  const activeRun = { runId: 'r', sessionId: 's', phase: 'tool_batch', modelController: new AbortController(), pending: false }
  const agent = Object.assign(Object.create(AgentRuntime.prototype), { activeBoundaryRuns: new Map([['r', activeRun]]) })
  const interrupt = vi.fn(() => ({ status: 'interrupted' }))
  const request = vi.fn(() => agent.requestBoundaryInterrupt({ sessionId: 's', expectedRunId: 'r' }))
  const cancel = vi.fn(() => agent.cancelBoundaryInterrupt('s', 'r'))
  const server = Object.assign(Object.create(ChatRunSocket.prototype), {
    sessionMap: new Map(), hermesQueueInsertionOperations: new Map(), nsp: { to: () => ({ emit() {} }) },
    bridge: { requestBoundaryInterrupt: request, interruptForeground: interrupt, cancelBoundaryInterrupt: cancel },
  })
  for (const mode of [undefined, 'safe', 'immediate']) {
    const state: any = {
      isWorking: true, source: runtime === 'hermes' ? 'cli' : 'builtin_agent', webhookAgent: runtime, runId: 'r',
      abortController: { abort: interrupt, signal: { aborted: false } },
      ...(runtime === 'hermes' ? { bridgeBoundaryRunId: 'r' } : { ekkoBoundaryInterrupt: request, cancelEkkoBoundaryInterrupt: cancel }),
      queue: ['A', 'B'].map(queue_id => ({ queue_id, input: queue_id })),
    }
    server.sessionMap.set('s', state)
    await server.requestQueuedRunInsertion('s', 'B', mode, mode === 'safe' ? 'r' : undefined)
    expect(state.queue[0].queue_id).toBe('B')
    if (mode === 'immediate') {
      expect(interrupt).toHaveBeenCalledTimes(1)
      expect(state.queueInsertion.guarantee).toBe('immediate')
    } else {
      expect(state.queueInsertion.phase).toBe('waiting_for_tool_batch')
      expect(activeRun.pending).toBe(true)
      expect(interrupt).not.toHaveBeenCalled()
      server.clearQueueInsertion('s', state, 'queued_message_removed')
      await server.hermesQueueInsertionOperations.get('s')
      expect(activeRun.pending).toBe(false)
    }
  }
  expect(request).toHaveBeenCalledTimes(2)
  expect(cancel).toHaveBeenCalledTimes(2)
})

it.each(['rejected', 'unknown'])('guards native text-only steering and handles a %s receipt without interrupting', async outcome => {
  const { ChatRunSocket } = await import('../../packages/server/src/modules/studio/sockets/chat-run')
  const emit = vi.fn(), send = vi.fn((_, settle) => { settle(outcome); settle('injected') })
  const state: any = {
    source: 'coding_agent', isWorking: true, runId: 'run', webhookAgent: 'codex',
    queueSteering: { runId: 'run', turnId: 'turn', agent: 'codex', send },
    queue: [{ queue_id: 'A', input: '/compact' }, { queue_id: 'B', input: 'text' },
      { queue_id: 'C', input: [{ type: 'image', path: 'example' }] },
      { queue_id: 'D', input: 'text', codingAgentId: 'another' }],
  }
  const server = Object.assign(Object.create(ChatRunSocket.prototype), {
    sessionMap: new Map([['s', state]]), nsp: { to: () => ({ emit }) },
  })
  expect(server.serializeQueuedMessages(state).map((m: any) => m.safe_insert_run_id)).toEqual([undefined, 'turn', undefined, undefined])
  for (const id of ['A', 'C', 'D']) await server.requestQueuedRunInsertion('s', id, 'safe', 'turn')
  await server.requestQueuedRunInsertion('s', 'B', 'safe', 'stale')
  expect(send).not.toHaveBeenCalled()
  await server.requestQueuedRunInsertion('s', 'B', 'safe', 'turn')
  expect(send).toHaveBeenCalledOnce()
  expect(state.queue.map((q: any) => q.queue_id)).toEqual(outcome === 'unknown' ? ['A', 'C', 'D'] : ['A', 'B', 'C', 'D'])
  expect(state.queueInsertion).toBeUndefined()
  expect(state.isWorking).toBe(true)
  expect(emit.mock.calls.some(([, e]) => e.interrupted || e.steered)).toBe(false)
})

it.each(['acp', 'dsh'])('negotiates one live %s session, handles idle rejection and releases on terminal', async adapter => {
  const stdout = new PassThrough()
  const sent: any[] = []
  const stdin = new Writable({ write(chunk, _, done) { sent.push(JSON.parse(chunk.toString())); done() } })
  const child = Object.assign(new EventEmitter(), { stdin, stdout }) as unknown as ChildProcess
  let send!: SendSteering
  const release = vi.fn(), settle = vi.fn()
  const host = {
    update: vi.fn(), session: vi.fn(), config: vi.fn(),
    offerSteering: (callback: SendSteering) => { send = callback; return release },
  }
  const turn = adapter === 'dsh' ? new DshAcpTurn(child, host) : new NativeAcpTurn(child, host)
  const active = turn.prompt({ cwd: '/work', text: 'hello', images: [], mcpServers: [] })
  const reply = async (method: string, result: unknown) => {
    const frame = sent.at(-1)
    expect(frame.method).toBe(method)
    stdout.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }) + '\n')
    await new Promise(resolve => setImmediate(resolve))
  }
  await reply('initialize', { protocolVersion: 1, _meta: { steering: { supported: true } } })
  expect(send).toBeUndefined()
  await reply('session/new', { sessionId: 'current' })
  const prompt = sent.at(-1)
  expect(prompt.method).toBe('session/prompt')
  const tool = (toolCallId: string, status: string, sessionId = 'current') => {
    const sessionUpdate = status === 'pending' ? 'tool_call' : 'tool_call_update'
    stdout.write(JSON.stringify({ method: 'session/update', params: {
      sessionId, update: { sessionUpdate, toolCallId, status },
    } }) + '\n')
  }
  if (adapter === 'acp') {
    tool('a', 'pending')
    const withdraw = send('withdrawn', settle)
    expect(withdraw?.()).toBe(true)
    expect(sent.at(-1)).toBe(prompt)
  }
  send('extra', settle)
  if (adapter === 'acp') {
    tool('b', 'pending')
    tool('a', 'completed')
    tool('b', 'completed', 'another-session')
    tool('b', 'in_progress')
    expect(sent.at(-1)).toBe(prompt)
    tool('b', 'failed')
  }
  expect(sent.at(-1).params).toEqual({ sessionId: 'current', prompt: [{ type: 'text', text: 'extra' }],
    _meta: { steering: { idleBehavior: 'promptRequired' } } })
  await reply('_session/steering', { outcome: 'promptRequired' })
  expect(settle).toHaveBeenCalledWith('rejected')
  send('another', settle)
  await reply('_session/steering', { outcome: 'injected' })
  expect(settle).toHaveBeenLastCalledWith('injected')
  if (adapter === 'acp') {
    tool('c', 'pending')
    send('never submitted', settle)
  }
  stdout.write(JSON.stringify({ id: prompt.id, result: { stopReason: 'end_turn' } }) + '\n')
  await new Promise(resolve => setImmediate(resolve))
  if (adapter === 'dsh') await reply('session/close', {})
  expect(await active).toBe('end_turn')
  if (adapter === 'acp') expect(settle).toHaveBeenLastCalledWith('rejected')
  expect(sent.filter(frame => frame.method === '_session/steering')).toHaveLength(2)
  expect(release).toHaveBeenCalledOnce()
  expect(sent.filter(frame => frame.method === 'session/prompt')).toHaveLength(1)
  expect(sent.some(frame => frame.method === 'session/cancel')).toBe(false)
  turn.dispose()
})

import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { PassThrough, Writable } from 'node:stream'
import { NativeAcpTurn } from '../../packages/server/src/modules/coding-agents/protocol/acp/turn'
import { DshAcpTurn } from '../../packages/server/src/modules/coding-agents/services/dsh/acp-turn'
import type { SendSteering } from '../../packages/server/src/modules/studio/contracts/runs/session'
import { exec, execSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { claudeBoundaryReady, claudeQueueHooks } from '../../packages/server/src/modules/coding-agents/services/claude-code/queue-boundary'
import { CodingAgentRunManager } from '../../packages/server/src/modules/coding-agents/services/runtime/run-manager'
import { prepareAntigravityHook } from '../../packages/server/src/modules/coding-agents/services/antigravity/queue-hook'
import { startAntigravitySteering } from '../../packages/server/src/modules/coding-agents/services/antigravity/steering'
import { createAntigravityStreamParser } from '../../packages/server/src/modules/coding-agents/services/antigravity/stream-json'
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

async function agyTurn(permissionMode: 'ask' | 'full_access') {
  const home = newMarker()
  const cwd = join(home, '.gemini/config')
  mkdirSync(cwd, { recursive: true })
  await prepareAntigravityHook(join(home, 'native'), home, true)
  const command = JSON.parse(readFileSync(join(cwd, 'hooks.json'), 'utf8'))['ekko-studio-safe-insert'].PreInvocation[0].command
  const logDir = join(home, '.gemini/antigravity-cli/brain/main/.system_generated/logs')
  mkdirSync(logDir, { recursive: true })
  const transcript = join(logDir, 'transcript_full.jsonl')
  writeFileSync(transcript, '')
  const manager = new CodingAgentRunManager() as any
  manager.emitToChat = vi.fn()
  const state: any = { source: 'coding_agent', runId: 'r', isWorking: true }
  const run: any = { state, id: 'r', printResponseId: 'turn', currentChild: {},
    launch: { agentId: 'antigravity', antigravitySteering: true, sessionId: 's', permissionMode, env: { HOME: home } } }
  const turn = startAntigravitySteering(run, send => manager.offerSteering(run, send))!
  turn.session('main')
  const hook = (invocationNum: number, fields = {}) => new Promise<any>((resolve, reject) => {
    const child = exec(command, { cwd, env: { ...process.env, ...turn.env } }, (error, stdout) => {
      if (error) return reject(error)
      resolve(JSON.parse(stdout))
    })
    child.stdin!.end(JSON.stringify({ hookEventName: 'PreInvocation', conversationId: 'main', rootConversationId: 'main',
      initialNumSteps: 2 * invocationNum + 1, invocationNum, ...fields }))
  })
  const text = '同一条内容\n$(echo literal) "test"'
  const enqueue = (queueId: string) => {
    const settle = vi.fn()
    state.queueInsertion = { queueId, generation: queueId }
    const withdraw = state.queueSteering.send(text, settle)
    return { settle, withdraw }
  }
  expect(state.queueSteering).toBeUndefined()
  return { state, turn, transcript, hook, text, enqueue }
}

it('withholds AGY insertion when the main hook handshake or transcript is unavailable', async () => {
  const { state, turn, transcript, hook } = await agyTurn('full_access')
  try {
    expect(await hook(0, { conversationId: 'child' })).toEqual({})
    expect(await hook(0, { initialNumSteps: undefined })).toEqual({})
    expect(await hook(0, { invocationNum: '0' })).toEqual({})
    expect(state.queueSteering).toBeUndefined()
    rmSync(transcript)
    expect(await hook(0)).toEqual({})
    expect(await hook(1)).toEqual({})
    expect(state.queueSteering).toBeUndefined()
  } finally { turn.close() }
})

it('claims at most once after all foreground AGY tools, and waits for the native ACP user echo', async () => {
  const { state, turn, hook, text, enqueue } = await agyTurn('ask')
  try {
    expect(await hook(0)).toEqual({})
    expect(state.queueSteering.turnId).toBe('turn')
    const cancelled = enqueue('withdraw')
    expect(state.queueInsertion.withdrawSteering()).toBe(true)
    expect(cancelled.withdraw()).toBe(false)
    const first = enqueue('q1')
    for (const toolCallId of ['a', 'b', 'c']) turn.acp({ sessionUpdate: 'tool_call', toolCallId, status: 'pending' })
    for (const [i, toolCallId] of ['a', 'b'].entries()) {
      turn.acp({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' })
      expect(await hook(i + 1)).toEqual({})
    }
    turn.acp({ sessionUpdate: 'tool_call_update', toolCallId: 'c', status: 'failed' })
    expect(await hook(3, { conversationId: 'sub' })).toEqual({})
    expect(await hook(3, { conversationId: 'other', rootConversationId: 'other' })).toEqual({})
    const replies = await Promise.all([hook(3), hook(3)])
    expect(replies.filter(result => result.injectSteps)).toEqual([{ injectSteps: [{ userMessage: text }] }])
    expect(state.queueInsertion.withdrawSteering).toBeUndefined()
    expect(first.withdraw()).toBe(false)
    const receipt = { sessionUpdate: 'user_message_chunk', content: { type: 'text', text } }
    turn.acp({ ...receipt, sessionUpdate: 'agent_message_chunk' })
    expect(first.settle).not.toHaveBeenCalled()
    turn.acp(receipt)
    turn.acp(receipt)
    expect(first.settle.mock.calls).toEqual([['injected']])
    expect(enqueue('q1').settle.mock.calls).toEqual([['rejected']])
    const second = enqueue('q2')
    expect(await hook(3)).toEqual({})
    expect(await hook(4)).toEqual({ injectSteps: [{ userMessage: text }] })
    turn.acp(receipt)
    expect(second.settle.mock.calls).toEqual([['injected']])
    const last = enqueue('q3')
    turn.close()
    expect(last.settle.mock.calls).toEqual([['rejected']])
    expect(state.queueSteering).toBeUndefined()
    expect(await hook(5)).toEqual({})
  } finally { turn.close() }
})

it('requires a new indexed native AGY user record and never retries an unconfirmed claim', async () => {
  const { turn, transcript, hook, text, enqueue } = await agyTurn('full_access')
  const parse = createAntigravityStreamParser()
  const record = (step_index: number) => appendFileSync(transcript, JSON.stringify({ type: 'USER_INPUT',
    source: 'SYSTEM_SDK', status: 'DONE', step_index, content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` }) + '\n')
  const receipt = (step_index: number, conversation_id = 'main') => {
    const [event] = parse(JSON.stringify({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE', step_index, conversation_id } }))
    return turn.stream(event)
  }
  try {
    expect(await hook(0)).toEqual({})
    record(3)
    const first = enqueue('a')
    await hook(1)
    await receipt(3, 'another')
    await receipt(2)
    const waiting = receipt(3)
    expect(first.settle).not.toHaveBeenCalled()
    record(3)
    await waiting
    expect(first.settle.mock.calls).toEqual([['injected']])
    const second = enqueue('b')
    await hook(2)
    await receipt(5)
    expect(second.settle.mock.calls).toEqual([['unknown']])
    expect(await hook(3)).toEqual({})
    turn.stream({ type: 'error', message: 'exit' })
    turn.close()
    expect(second.settle.mock.calls).toEqual([['unknown']])
  } finally { turn.close() }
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

it('keeps the Claude boundary usable for the whole turn, across message_start, but not in the next one', () => {
  const marker = newMarker()
  writeFileSync(marker + '.ready', 'native')
  const manager = new CodingAgentRunManager() as any
  manager.emitToChat = vi.fn()
  manager.recordClaudeNativeSessionId = vi.fn()
  const state: any = { runId: 'manager' }
  const run: any = { state, id: 'manager', printResponseId: 'resp_1', currentChild: {}, queueBoundaryPath: marker,
    launch: { sessionId: 's', agentId: 'claude-code', mode: 'scoped' } }
  const line = (event: object) => manager.handleClaudePrintLine(run, JSON.stringify({ session_id: 'native', ...event }))
  line({ type: 'system', subtype: 'init', claude_code_version: '2.1.357' })
  const boundary = state.safeQueueInsertion
  expect(boundary.turnId).toBe('resp_1')
  for (const id of ['msg_a', 'msg_b']) {
    line({ type: 'stream_event', event: { type: 'message_start', message: { id } } })
    expect(run.printResponseId).toBe(id)
    expect(boundary.request()).toEqual({ status: 'accepted', phase: 'tool_batch' })
    expect(existsSync(marker)).toBe(true)
    boundary.cancel()
  }
  run.currentChild = {}
  expect(boundary.request().status).toBe('not_running')
  expect(existsSync(marker)).toBe(false)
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

it('fences safe Bot steering to the live native turn and leaves the socket queue independent', async () => {
  const { ChatRunSocket } = await import('../../packages/server/src/modules/studio/sockets/chat-run')
  const persistence = await import('../../packages/server/src/modules/studio/services/chat-run/message-persistence')
  const saved = vi.spyOn(persistence, 'persistRunMessages').mockReturnValue({
    ids: [9], messages: [{ id: 9, session_id: 'person-task-test', role: 'user', content: 'add references', timestamp: 42 }],
  })
  try {
    const send = vi.fn((_, settle) => { settle('injected'); settle('unknown') })
    const emit = vi.fn(), settle = vi.fn(() => true)
    const state: any = {
      source: 'coding_agent', isWorking: true, runId: 'manager', webhookAgent: 'codex',
      responseRun: { responseId: 'response', runMarker: 'marker' }, messages: [],
      queueSteering: { runId: 'manager', turnId: 'turn', agent: 'codex', send }, queue: [],
    }
    const server = Object.assign(Object.create(ChatRunSocket.prototype), {
      sessionMap: new Map([['person-task-test', state]]), nsp: { to: () => ({ emit }) },
    })
    const input = { sessionId: 'person-task-test', expectedRunId: 'response', expectedRunMarker: 'marker',
      selection: { runtime: 'codex', profile: 'default', mode: 'global' }, queueId: 'bot-input',
      input: [{ type: 'text', text: 'add references' }] }
    for (const override of [{ expectedRunId: 'manager' }, { expectedRunMarker: 'old' },
      { input: [{ type: 'text', text: '/clear' }] }, { input: [{ type: 'file', path: '/tmp/test' }] }]) {
      expect(server.taskSafeInsertion({ ...input, ...override })).toBeUndefined()
    }
    const stale = server.taskSafeInsertion(input)
    expect(stale.runId).toBe('turn')
    state.responseRun.runMarker = 'other'
    stale.send(settle)
    expect(settle).toHaveBeenCalledWith('rejected')
    expect(send).not.toHaveBeenCalled()
    state.responseRun.runMarker = 'marker'
    server.taskSafeInsertion(input).send(settle)
    expect(send).toHaveBeenCalledWith('add references', expect.any(Function))
    expect(settle.mock.calls).toEqual([['rejected'], ['injected']])
    expect(saved).toHaveBeenCalledWith(state, expect.objectContaining({
      sessionId: input.sessionId, runMarker: 'marker', messages: [{ role: 'user', content: JSON.stringify(input.input) }],
    }))
    expect(emit).toHaveBeenCalledWith('run.peer_user_message', expect.objectContaining({ message: expect.objectContaining({ id: 9 }) }))
    expect(state.queue).toEqual([])
    expect(state.queueInsertion).toBeUndefined()
    expect(state.isWorking).toBe(true)
  } finally { saved.mockRestore() }
})

it.each(['hermes', 'ekko', 'pi', 'claude-code', 'plugin:example/test'])('uses only the advertised %s task boundary', async runtime => {
  const { ChatRunSocket } = await import('../../packages/server/src/modules/studio/sockets/chat-run')
  const request = vi.fn(() => ({ status: 'accepted', phase: 'tool_batch' }))
  const state: any = { isWorking: true, runId: 'manager', source: 'coding_agent', webhookAgent: runtime,
    responseRun: { responseId: 'response', runMarker: 'marker' }, queue: [] }
  if (runtime === 'hermes') Object.assign(state, { source: 'api_server', webhookAgent: 'bridge' })
  if (runtime.startsWith('plugin:')) state.pluginAgent = { id: runtime }
  const server = Object.assign(Object.create(ChatRunSocket.prototype), {
    sessionMap: new Map([['person-task-worker', state]]), bridge: { requestBoundaryInterrupt: request },
  })
  const input = { sessionId: 'person-task-worker', expectedRunId: ['pi','claude-code'].includes(runtime) ? 'response' : 'manager',
    selection: { runtime, profile: 'default' }, queueId: 'q', input: [{ type: 'file', path: '/tmp/test' }] }
  expect(server.taskSafeInsertion(input)).toBeUndefined()
  if (runtime === 'ekko') state.ekkoBoundaryInterrupt = request
  else if (runtime === 'hermes') state.bridgeBoundaryRunId = 'manager'
  else state.safeQueueInsertion = { runId: 'manager', turnId: 'native', request }
  const offer = server.taskSafeInsertion(input)
  expect(offer.kind).toBe('boundary')
  expect(await offer.request()).toEqual({ status: 'accepted', phase: 'tool_batch' })
  expect(request).toHaveBeenCalledOnce()
  if (runtime === 'pi') expect(state.queueInsertion.guarantee).toBe('strict')
  state.isAborting = true
  expect(server.taskSafeInsertion(input)).toBeUndefined()
})

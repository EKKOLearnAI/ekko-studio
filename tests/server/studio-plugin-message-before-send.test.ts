import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PluginRuntime } from '../../packages/server/src/modules/studio/services/plugins/runtime'
import { PluginStore } from '../../packages/server/src/modules/studio/services/plugins/store'
import {
  hasMessageBeforeSendHooks,
  transformMessageBeforeSend,
} from '../../packages/server/src/modules/studio/services/plugins/integration'
import { ChatRunSocket } from '../../packages/server/src/modules/studio/sockets/chat-run'
import { GroupChatServer } from '../../packages/server/src/modules/studio/sockets/group-chat'
import { acceptanceFixture, type AcceptanceFixture } from './fixtures/person-acceptance'

const host = vi.hoisted(() => ({ runtimes: [] as PluginRuntime[] }))
vi.mock('../../packages/server/src/modules/studio/services/plugins/host', () => ({
  getPluginManager: () => ({
    hasHooks: (_identity: unknown, hook: string) =>
      host.runtimes.some(runtime => !!runtime.hooks.get(hook as any)?.length),
    transform: async (identity: any, hook: any, value: any, signal?: AbortSignal) => {
      let current = value
      for (const runtime of [...host.runtimes].sort((a, b) => a.record.manifest.id.localeCompare(b.record.manifest.id))) {
        if (!runtime.hooks.get(hook)?.length) continue
        const result = await runtime.transform(hook, current, identity, signal)
        if (result.deny) return result
        if (result.value !== undefined) current = result.value
      }
      return { value: current }
    },
  }),
}))

const homes: string[] = []
afterEach(async () => {
  for (const runtime of host.runtimes.splice(0)) {
    await runtime.close()
  }
  for (const home of homes.splice(0)) {
    rmSync(home, { recursive: true, force: true })
  }
})

async function installBeforeSend(
  id: string,
  register: (ctx: any) => void,
) {
  const home = mkdtempSync(join(tmpdir(), `studio-before-send-${id}-`))
  homes.push(home)
  const runtime = new PluginRuntime(
    {
      directory: home,
      source: home,
      enabled: true,
      config: {},
      installedAt: 0,
      manifest: { id, name: id, version: '1.0.0', apiVersion: 1, server: 'server.mjs', permissions: ['hooks'] },
    },
    { userId: 1, profile: 'default' },
    new PluginStore(home),
    { authorize() {}, api: async () => null, emit() {}, log() {} },
  )
  await runtime.load({ apply(ctx) { register(ctx) } })
  runtime.activate()
  host.runtimes.push(runtime)
  return runtime
}

describe('plugin message.beforeSend hook contract', () => {
  it('exposes message.beforeSend in RunContext.features across non-Ekko runtimes and chains hooks by plugin ID and priority', async () => {
    const seenFeatures: string[][] = []
    await installBeforeSend('plugin-b', ctx => {
      ctx.extensions.hooks.register('message.beforeSend', (msg: any, run: any) => {
        seenFeatures.push([...run.features])
        return { value: { ...msg, content: `${msg.content} [B]` } }
      }, 0)
    })
    await installBeforeSend('plugin-a', ctx => {
      ctx.extensions.hooks.register('message.beforeSend', (msg: any) => {
        return { value: { ...msg, content: `${msg.content} [A2]` } }
      }, 10)
      ctx.extensions.hooks.register('message.beforeSend', (msg: any) => {
        return { value: { ...msg, content: `${msg.content} [A1]` } }
      }, 0)
    })

    const identity = { userId: 7, profile: 'default', sessionId: 'sess-1', runtime: 'codex', surface: 'chat' }
    expect(hasMessageBeforeSendHooks(identity)).toBe(true)
    const result = await transformMessageBeforeSend(identity, {
      channel: 'chat',
      content: 'hello',
      sessionId: 'sess-1',
      agent: 'codex',
      mode: 'global',
    })
    expect(result).toEqual({
      content: 'hello [A1] [A2] [B]',
      hasDisplayContent: false,
      hasMentions: false,
    })
    expect(seenFeatures[0]).toContain('message.beforeSend')
    expect(seenFeatures[0]).not.toContain('input.transform')
  })

  it('supports editing ContentBlock arrays and setting explicit displayContent or null', async () => {
    await installBeforeSend('rewriter', ctx => {
      ctx.extensions.hooks.register('message.beforeSend', (msg: any) => ({
        value: {
          ...msg,
          content: [
            ...msg.content,
            { type: 'text', text: 'Please respond concisely.' },
          ],
          displayContent: msg.content,
        },
      }))
    })
    const original = [
      { type: 'text' as const, text: 'review this screenshot' },
      { type: 'image' as const, path: '/tmp/a.png', media_type: 'image/png' },
    ]
    const result = await transformMessageBeforeSend(
      { userId: 1, profile: 'default', sessionId: 'sess-2', runtime: 'antigravity', surface: 'chat' },
      { channel: 'chat', content: original, sessionId: 'sess-2', agent: 'antigravity', mode: 'global' },
    )
    expect(result.content).toEqual([
      { type: 'text', text: 'review this screenshot' },
      { type: 'image', path: '/tmp/a.png', media_type: 'image/png' },
      { type: 'text', text: 'Please respond concisely.' },
    ])
    expect(result.hasDisplayContent).toBe(true)
    expect(result.displayContent).toEqual(original)
  })

  it('denies sending with status 400 and rejects immutable metadata or malformed content mutations', async () => {
    await installBeforeSend('guard', ctx => {
      ctx.extensions.hooks.register('message.beforeSend', (msg: any) => {
        if (msg.content === 'forbidden') return { deny: 'blocked by policy' }
        if (msg.content === 'bad-channel') return { value: { ...msg, channel: 'group-chat' } }
        if (msg.content === 'bad-session') return { value: { ...msg, sessionId: 'other' } }
        if (msg.content === 'bad-block') return { value: { ...msg, content: [{ type: 'text', text: 123 }] } }
        return { value: msg }
      })
    })
    const identity = { userId: 1, profile: 'default', sessionId: 'sess-1', runtime: 'hermes', surface: 'chat' }
    await expect(transformMessageBeforeSend(identity, { channel: 'chat', content: 'forbidden', sessionId: 'sess-1' }))
      .rejects.toMatchObject({ status: 400, code: 'PLUGIN_MESSAGE_DENIED', message: 'blocked by policy' })
    await expect(transformMessageBeforeSend(identity, { channel: 'chat', content: 'bad-channel', sessionId: 'sess-1' }))
      .rejects.toMatchObject({ status: 400, code: 'PLUGIN_MESSAGE_INVALID' })
    await expect(transformMessageBeforeSend(identity, { channel: 'chat', content: 'bad-session', sessionId: 'sess-1' }))
      .rejects.toMatchObject({ status: 400, code: 'PLUGIN_MESSAGE_INVALID' })
    await expect(transformMessageBeforeSend(identity, { channel: 'chat', content: 'bad-block', sessionId: 'sess-1' }))
      .rejects.toMatchObject({ status: 400, code: 'PLUGIN_MESSAGE_INVALID' })
  })
})

describe('single chat and BOT main conversation integration', () => {
  it('rewrites chat and bot messages via ChatRunSocket.applyBeforeSendHook across Coding Agent and BOT sessions', async () => {
    const received: any[] = []
    await installBeforeSend('chat-editor', ctx => {
      ctx.extensions.hooks.register('message.beforeSend', (msg: any, run: any) => {
        received.push({ msg, identity: run.identity })
        if (msg.channel === 'bot') {
          return { value: { ...msg, content: `[BOT] ${msg.content}`, displayContent: msg.content } }
        }
        return { value: { ...msg, content: `${msg.content} [edited]` } }
      })
    })

    const fakeChatRun = Object.create(ChatRunSocket.prototype) as any
    const socket = new EventEmitter() as any

    const chatData: any = {
      session_id: 'chat-session-1',
      input: 'fix the bug',
      source: 'coding_agent',
      coding_agent_id: 'codex',
      mode: 'global',
      workspace: '/tmp/project',
    }
    await fakeChatRun.applyBeforeSendHook(socket, 1, chatData, 'default', 'coding_agent', undefined)
    expect(chatData.input).toBe('fix the bug [edited]')
    expect(chatData.display_input).toBeUndefined()
    expect(received[0]).toMatchObject({
      msg: { channel: 'chat', content: 'fix the bug', sessionId: 'chat-session-1', agent: 'codex', mode: 'global' },
      identity: { userId: 1, profile: 'default', sessionId: 'chat-session-1', runtime: 'codex', workspace: '/tmp/project', surface: 'chat' },
    })

    const botData: any = {
      session_id: 'person-main-abc',
      input: 'check weather',
      source: 'builtin_agent',
      coding_agent_id: 'ekko-agent',
      mode: 'scoped',
    }
    await fakeChatRun.applyBeforeSendHook(socket, 1, botData, 'default', 'builtin_agent', undefined)
    expect(botData.input).toBe('[BOT] check weather')
    expect(botData.display_input).toBe('check weather')
    expect(received[1]).toMatchObject({
      msg: { channel: 'bot', content: 'check weather', sessionId: 'person-main-abc', agent: 'ekko-agent', mode: 'scoped' },
      identity: { userId: 1, profile: 'default', sessionId: 'person-main-abc', runtime: 'ekko-agent', surface: 'bot' },
    })
  })
})

describe('group chat integration', () => {
  function createGroupHarness(options: { ownerAuthUserId?: number; senderAuthUserId?: number; senderSource?: 'human' | 'agent' } = {}) {
    const saved: any[] = []
    const emitted: Array<{ event: string; payload: any }> = []
    const room = {
      hasOnlineMember: (id: string) => id === 'sock-1',
      getOnlineMemberBySocketId: () => ({
        userId: options.senderSource === 'agent' ? 'agent-1' : 'auth:2',
        name: options.senderSource === 'agent' ? 'Helper' : 'Alice',
        source: options.senderSource || 'human',
      }),
      getAllOnlineMembers: () => [],
    }
    const server = Object.create(GroupChatServer.prototype) as any
    server.rooms = new Map([['room-1', room]])
    server.storage = {
      getRoom: () => ({ id: 'room-1', summaryProfile: 'default', ownerAuthUserId: options.ownerAuthUserId ?? 1, workspace: '/tmp/room-ws' }),
      getRoomAgents: () => [],
      saveMessageAndRefreshRoom: (msg: any) => { saved.push(msg); return { message: msg, totalTokens: 10 } },
    }
    server.canPersistAgentMessageForCurrentSession = () => true
    server.canSocketMentionAll = (socket: any) => socket.data?.authUser?.id === (options.ownerAuthUserId ?? 1)
    server.normalizeStructuredMentions = () => ({})
    server.normalizeClientMessageId = (id?: string) => id || ''
    server.generateId = () => 'msg-1'
    server.normalizeMessageTimestamp = () => 1700000000000
    server.notifyGroupReply = () => {}
    server.routeMessageToAgents = () => {}
    server.recordRoutingDecision = () => {}
    const processMentions = vi.fn().mockResolvedValue(undefined)
    server.agentClients = { processMentions }
    server.nsp = {
      to: () => ({ emit: (event: string, payload: any) => emitted.push({ event, payload }) }),
    }
    const socket = Object.assign(new EventEmitter(), {
      id: 'sock-1',
      data: {
        authUser: options.senderAuthUserId === undefined
          ? { id: 1, role: 'user', defaultProfile: 'default' }
          : { id: options.senderAuthUserId, role: 'user', defaultProfile: 'default' },
      },
    }) as any
    return { server, socket, saved, emitted, processMentions }
  }

  it('rewrites human group messages before persistence and skips agent replies', async () => {
    const calls = vi.fn((msg: any) => ({ value: { ...msg, content: `${msg.content} (from plugin)` } }))
    await installBeforeSend('group-editor', ctx => {
      ctx.extensions.hooks.register('message.beforeSend', calls)
    })

    const human = createGroupHarness({ ownerAuthUserId: 1, senderAuthUserId: 1, senderSource: 'human' })
    const ack = vi.fn()
    await human.server.handleMessage(human.socket, { roomId: 'room-1', content: 'hi team' }, ack)
    expect(ack).toHaveBeenCalledWith({ id: 'msg-1' })
    expect(human.saved).toHaveLength(1)
    expect(human.saved[0].content).toBe('hi team (from plugin)')
    expect(human.emitted.find(item => item.event === 'message')?.payload.content).toBe('hi team (from plugin)')
    expect(human.processMentions).toHaveBeenCalledWith('room-1', expect.objectContaining({ content: 'hi team (from plugin)' }))
    expect(calls).toHaveBeenCalledTimes(1)

    const agent = createGroupHarness({ ownerAuthUserId: 1, senderAuthUserId: 1, senderSource: 'agent' })
    const agentAck = vi.fn()
    await agent.server.handleMessage(agent.socket, { roomId: 'room-1', content: 'agent reply', role: 'assistant' }, agentAck)
    expect(agentAck).toHaveBeenCalledWith({ id: 'msg-1' })
    expect(agent.saved[0].content).toBe('agent reply')
    expect(calls).toHaveBeenCalledTimes(1)
  })

  it('blocks denied group messages and still enforces @all permissions after plugin rewrite', async () => {
    await installBeforeSend('group-guard', ctx => {
      ctx.extensions.hooks.register('message.beforeSend', (msg: any) => {
        if (msg.content === 'deny-me') return { deny: 'group policy denied' }
        if (msg.content === 'escalate') return { value: { ...msg, content: '@all hello' } }
        return { value: msg }
      })
    })

    const denied = createGroupHarness({ ownerAuthUserId: 1, senderAuthUserId: 2, senderSource: 'human' })
    const deniedAck = vi.fn()
    await denied.server.handleMessage(denied.socket, { roomId: 'room-1', content: 'deny-me' }, deniedAck)
    expect(deniedAck).toHaveBeenCalledWith({ error: 'group policy denied' })
    expect(denied.saved).toHaveLength(0)

    const escalated = createGroupHarness({ ownerAuthUserId: 1, senderAuthUserId: 2, senderSource: 'human' })
    const escalatedAck = vi.fn()
    await escalated.server.handleMessage(escalated.socket, { roomId: 'room-1', content: 'escalate' }, escalatedAck)
    expect(escalatedAck).toHaveBeenCalledWith({
      code: 'GROUP_CHAT_ALL_MENTION_FORBIDDEN',
      error: 'Only the room owner can mention @all',
    })
    expect(escalated.saved).toHaveLength(0)
  })
})

describe('BOT task detail chat integration', () => {
  let fixture: AcceptanceFixture | undefined
  afterEach(async context => {
    if (fixture) {
      await fixture.close(context.task.name)
      fixture = undefined
    }
  })

  it('rewrites BOT task follow-up messages once without breaking idempotent retries, and respects deny', async () => {
    const hook = vi.fn((msg: any) => {
      const firstText = Array.isArray(msg.content) ? msg.content[0]?.text : msg.content
      if (firstText === 'block this') return { deny: 'task message denied' }
      return { value: { ...msg, content: `${firstText} [appended]` } }
    })
    await installBeforeSend('bot-task-editor', ctx => {
      ctx.extensions.hooks.register('message.beforeSend', hook)
    })

    fixture = await acceptanceFixture()
    const { submitPersonTaskInput } = await import('../../packages/server/src/modules/studio/services/person/task-input')
    const { task, execution } = await fixture.create({ title: 'Test task', goal: 'Test goal' })
    fixture.db.prepare("UPDATE person_executions SET state='running',lease_until=? WHERE id=?")
      .run(Date.now() + 90_000, execution.id)

    const idempotencyKey = randomUUID()
    const body = {
      input: [{ type: 'text', text: 'add citations' }],
      expected_revision: fixture.get(task.id).revision,
      expected_execution_id: execution.id,
      idempotency_key: idempotencyKey,
    }
    const first = await submitPersonTaskInput(1, task.id, body)
    expect(JSON.parse(first.execution.input_json)).toEqual([{ type: 'text', text: 'add citations [appended]' }])
    expect(hook).toHaveBeenCalledTimes(1)
    expect(hook.mock.calls[0][0]).toMatchObject({
      channel: 'bot-task',
      taskId: task.id,
      sessionId: task.session_id,
    })

    // Duplicate retry with the original body and same idempotency_key replays cleanly without re-running the hook.
    const replay = await submitPersonTaskInput(1, task.id, body)
    expect(replay.execution.id).toBe(first.execution.id)
    expect(hook).toHaveBeenCalledTimes(1)

    // Denied message returns 400 and does not enqueue.
    const deniedBody = {
      input: [{ type: 'text', text: 'block this' }],
      expected_revision: fixture.get(task.id).revision,
      expected_execution_id: execution.id,
      idempotency_key: randomUUID(),
    }
    await expect(submitPersonTaskInput(1, task.id, deniedBody)).rejects.toMatchObject({
      status: 400,
      message: 'task message denied',
    })
    expect(fixture.store.taskPersonExecutions(1, task.id)).toHaveLength(2)
  })
})

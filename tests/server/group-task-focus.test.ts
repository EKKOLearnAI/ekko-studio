import { afterEach, beforeEach, it, expect, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { readdirSync } from 'node:fs'
import { acceptanceFixture, type AcceptanceFixture } from './fixtures/person-acceptance'
import { chooseGroupTask } from '../../packages/server/src/modules/studio/services/group-chat/task-focus'

let f: AcceptanceFixture
let storage: import('../../packages/server/src/modules/studio/sockets/group-chat').ChatStorage
beforeEach(async () => {
  f = await acceptanceFixture()
  const { ChatStorage } = await import('../../packages/server/src/modules/studio/sockets/group-chat')
  storage = new ChatStorage()
  storage.saveRoom('r', 'Example', 'code', { ownerAuthUserId: 1, workspace: f.workspace })
  storage.addRoomAgent('r', 'bot', 'default', 'Bot', '', 0, { agent: 'codex' })
})
afterEach(async () => {
  await f.close('group-task-focus')
})
let now = 500
const save = (id: string, content: string, taskFocus?: string) =>
  storage.saveMessageAndRefreshRoom(
    {
      id,
      roomId: 'r',
      senderId: 'member',
      senderName: 'Alex',
      role: 'user',
      content,
      timestamp: ++now,
      mentions: [{ type: 'agent', participantId: 'bot' }],
    },
    { taskFocus },
  ).message
const reply = (id: string, content: string, activeTask: string, tool = false) =>
  storage.saveMessageAndRefreshRoom(
    {
      id,
      roomId: 'r',
      senderId: 'bot',
      senderName: 'Bot',
      role: tool ? 'tool' : 'assistant',
      content,
      timestamp: ++now,
      reasoning: 'not shared',
      ...(tool ? { tool_name: 'test', tool_call_id: 'call' } : {}),
    },
    { activeTask },
  ).message

it('preserves linked evidence across topic switches and reopen, without contaminating shared context', async () => {
  expect(save('a', '@Bot 登录功能', 'auto').taskId).toBe('a')
  reply('t', 'case 37 failed', 'a', true)
  reply('done', 'fixed login', 'a')
  reply('failed', 'Studio user is required', 'a')
  f.db.prepare("UPDATE gc_messages SET finish_reason='error' WHERE id=?").run('failed')
  save('b', '@Bot 支付功能', 'new')
  reply('other', 'billing details', 'b')
  const back = save('c', '@Bot 登录怎么验证', 'auto')
  expect(back.taskId).toBe('a')
  expect(storage.taskList('r').map((t) => t.id)).toEqual(['a', 'b'])
  await f.reopen()
  const { GroupRoomSummaryService } = await import(
    '../../packages/server/src/modules/studio/services/group-chat/room-summary'
  )
  const base = new GroupRoomSummaryService(storage).buildRuntimeContext('r', 'c')
  const load = (owner: boolean) => JSON.stringify(storage.taskContext('r', 'c', back.content, base, 'bot', owner))
  expect(load(true)).toContain('case 37 failed')
  expect(load(true)).not.toContain('billing details')
  expect(load(true)).not.toContain('Studio user is required')
  expect(load(true)).not.toContain('not shared')
  expect(load(false)).toContain('fixed login')
  expect(load(false)).not.toContain('case 37 failed')
  expect(save('free', '@Bot 普通聊天', 'free').taskId).toBeFalsy()
  expect(save('d', '@Bot 补充', 'ref:b').taskId).toBe('b')
  storage.clearRoomContext('r')
  expect(storage.taskList('r')).toEqual([])
  expect(f.db.prepare('SELECT * FROM gc_task_links').all()).toEqual([])
})

it('uses an explicit old human message without rewriting it, rejects stale or foreign refs and avoids ambiguous matches', () => {
  const old = save('old', 'old login')
  const prior = f.db.prepare('SELECT * FROM gc_messages').all()
  expect(save('next', '@Bot check', 'ref:old').taskId).toBe(old.id)
  expect(f.db.prepare('SELECT * FROM gc_messages WHERE id=?').all('old')).toEqual(prior)
  expect(() => save('miss', 'check', 'ref:bad')).toThrow()
  expect(storage.getMessage('miss')).toBeNull()
  storage.saveRoom('other', 'Other')
  storage.saveMessageAndRefreshRoom({
    id: 'foreign',
    roomId: 'other',
    senderId: 'me',
    senderName: 'Alex',
    content: 'x',
    timestamp: 1,
  })
  expect(() => save('leak', 'check', 'ref:foreign')).toThrow()
  save('new', 'login', 'new')
  expect(chooseGroupTask('login', 'member', storage.taskList('r'))).toBe('')
})

it('takes an upgrade snapshot once, supports fallback and keeps original messages and attachments intact', async () => {
  save('old', '[{"type":"file","name":"notes","path":"x"}]')
  f.db.exec(
    'DROP TRIGGER gc_task_room_forget;DROP TRIGGER gc_task_forget;DROP TABLE gc_task_sessions;DROP TABLE gc_task_links',
  )
  const old = f.db.prepare('SELECT * FROM gc_messages').all()
  f.schema.initAllHermesTables()
  const folders = readdirSync(join(f.workspace, 'backups'))
  expect(folders).toHaveLength(1)
  const backup = new DatabaseSync(join(f.workspace, 'backups', folders[0], 'studio.db'), { readOnly: true })
  try {
    expect(backup.prepare('SELECT * FROM gc_messages').all()).toEqual(old)
  } finally {
    backup.close()
  }
  await f.reopen()
  expect(f.db.prepare('SELECT * FROM gc_messages').all()).toEqual(old)
  expect(readdirSync(join(f.workspace, 'backups'))).toEqual(folders)
  expect(save('legacy', 'message').taskId).toBeFalsy()
})

it('uses a new transport but keeps a native conversation only for the original member, task and agent', async () => {
  const { openNativeThread } = await import(
    '../../packages/server/src/modules/studio/services/group-chat/native-thread'
  )
  const { getSession, updateSession, deleteSession } = await import(
    '../../packages/server/src/modules/studio/repositories/session-store'
  )
  const target = { agent: 'codex', agentId: 'bot', agentMode: 'scoped', profile: 'default' }
  save('a', 'alpha', 'new')
  save('b', 'beta', 'new')
  const start = (id: string, member = 1, task = 'a', agent = target) =>
    openNativeThread('r', task, member, agent, f.workspace, '0', id)
  const finish = start('one')
  const thread = getSession('one')?.agent_session_id
  expect(thread).toMatch(/^coding_agent_gc_/)
  updateSession('one', { agent_native_session_id: 'native' })
  finish?.(true)
  deleteSession('one')
  start('two')
  expect(getSession('two')?.agent_native_session_id).toBe('native')
  expect(getSession('two')?.agent_session_id).toBe(thread)
  start('three', 2)
  start('four', 1, 'b')
  start('five', 1, 'a', { ...target, agentId: 'other' })
  for (const id of ['three', 'four', 'five']) {
    expect(getSession(id)?.agent_native_session_id).toBeFalsy()
    expect(getSession(id)?.agent_session_id).not.toBe(thread)
  }
  storage.clearRoomContext('r')
  expect(f.db.prepare('SELECT * FROM gc_task_sessions').all()).toEqual([])
})

it('coalesces summary checks while a new turn can use the committed history', async () => {
  const { GroupRoomSummaryService } = await import(
    '../../packages/server/src/modules/studio/services/group-chat/room-summary'
  )
  const service = new GroupRoomSummaryService(storage)
  let done!: () => void
  const spy = vi
    .spyOn(service, 'checkAfterMessage')
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          done = resolve
        }),
    )
    .mockResolvedValue(undefined)
  save('a', 'first')
  service.refreshInBackground('r', 'a')
  service.refreshInBackground('r', 'b')
  service.refreshInBackground('r', 'c')
  expect(service.buildRuntimeContext('r').history[0].content).toBe('first')
  expect(spy).toHaveBeenCalledTimes(1)
  done()
  await vi.waitFor(() => expect(spy).toHaveBeenLastCalledWith('r', 'c'))
  expect(spy).toHaveBeenCalledTimes(2)
})

it('keeps the active task bound during dispatch and excludes future queued requests', async () => {
  const { AgentClients } = await import(
    '../../packages/server/src/modules/studio/services/group-chat/agent-clients'
  )
  const { GroupRoomSummaryService, buildGroupSummaryUserPrompt } = await import(
    '../../packages/server/src/modules/studio/services/group-chat/room-summary'
  )
  const summary = new GroupRoomSummaryService(storage)
  const agents = new AgentClients()
  agents.setStorage(storage)
  agents.setRoomSummaryService(summary)
  const contexts: string[] = []
  agents.registerAgentForRoom('r', {
    name: 'Bot',
    agentId: 'bot',
    profile: 'default',
    connected: true,
    async replyToMention(_room: string, msg: { messageId: string }, context: { taskId: string }) {
      const task = agents.activeTask('r', 'bot')
      expect(task).toBe(context.taskId)
      contexts.push(JSON.stringify(context))
      reply('reply-' + msg.messageId, 'answer to ' + msg.messageId, task!)
    },
  } as any)
  const first = save('first', '@Bot 登录检查', 'auto')
  const second = save('second', '@Bot 排查验证码', 'ref:first')
  const dispatch = (message: typeof first) =>
    agents.processMentions('r', {
      messageId: message.id,
      content: message.content,
      senderId: message.senderId,
      senderName: message.senderName,
      timestamp: message.timestamp,
      role: 'user',
      mentions: [{ type: 'agent', participantId: 'bot', displayName: 'Bot' }],
    })
  await dispatch(first)
  expect(agents.activeTask('r', 'bot')).toBeUndefined()
  expect(storage.getMessage('reply-first')?.taskId).toBe('first')
  await dispatch(second)
  expect(contexts).toHaveLength(2)
  expect(contexts[0]).not.toContain('排查验证码')
  expect(contexts[1]).toContain('answer to first')
  const prompt = buildGroupSummaryUserPrompt('', summary.buildRuntimeContext('r').history)
  expect(prompt).toMatch(/"task_id":\s*"first"/)
  f.db.prepare('DELETE FROM gc_messages WHERE id=?').run('first')
  expect(storage.taskList('r')).toHaveLength(0)
  expect(storage.getMessage('reply-first')?.content).toBe('answer to first')
})

it('makes the same Codex transcript available after MCP credential rotation, isolated from other tasks', async () => {
  const { linkGroupCodexSessions } = await import(
    '../../packages/server/src/modules/coding-agents/services/runtime/group-codex-sessions'
  )
  const { writeFile, readFile } = await import('node:fs/promises')
  const directory = (task: string, run: string) => join(f.workspace, 'tasks', task, 'runs', run)
  const first = directory('a', 'one')
  const next = directory('a', 'two')
  const unrelated = directory('b', 'three')
  await linkGroupCodexSessions(first)
  await writeFile(join(first, 'sessions', 'rollout.jsonl'), 'progress')
  await writeFile(join(first, 'auth.json'), 'temporary')
  await linkGroupCodexSessions(next)
  await linkGroupCodexSessions(next)
  await linkGroupCodexSessions(unrelated)
  expect(await readFile(join(next, 'sessions', 'rollout.jsonl'), 'utf8')).toBe('progress')
  await expect(readFile(join(next, 'auth.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(readFile(join(unrelated, 'sessions', 'rollout.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('finds details mentioned only in the prior reply without exposing them in the task list', () => {
  save('one', '@Bot 登录开发', 'auto')
  reply('result', '已处理短信验证码重试', 'one')
  save('two', '@Bot 支付页面', 'new')
  expect(save('three', '@Bot 短信验证码为什么要重试', 'auto').taskId).toBe('one')
  expect(save('four', '@Bot 你具体干了什么', 'auto').taskId).toBe('one')
  expect(JSON.stringify(storage.taskList('r'))).not.toContain('短信验证码')
  expect(save('five', '@Bot 新任务 登录开发', 'auto').taskId).toBe('five')
})

it('keeps the full room summary and unassigned chat out of focused prompts', () => {
  save('a', 'first topic', 'new')
  reply('out-a', 'code-should-not-leak', 'a')
  const b = save('b', 'other topic', 'new')
  const base = {
    summary: 'code-should-not-leak',
    history: [
      { id: 'unassigned', senderName: 'tester', timestamp: 3, role: 'user' as const, content: 'unrelated fact' },
    ],
  }
  const ctx = storage.taskContext('r', 'b', b.content, base, 'bot', true)
  expect(ctx.taskId).toBe('b')
  expect(JSON.stringify(ctx)).not.toContain('code-should-not-leak')
  expect(ctx.history).toEqual([])
  save('free', 'discussion', 'free')
  expect(storage.taskContext('r', 'free', 'discussion', base, 'bot', true)).toEqual(base)
})

it('acknowledges exact retries once, rejects conflicting edits and never recreates deleted requests', async () => {
  const message = {
    id: 'retry',
    roomId: 'r',
    role: 'user',
    senderId: 'member',
    senderName: 'Alex',
    content: 'original',
    timestamp: 1,
  }
  const send = (body = message) => storage.saveMessageAndRefreshRoom(body, { taskFocus: 'new' })
  const first = send()
  expect(send({ ...message, timestamp: 2 })).toMatchObject({
    replayed: true,
    message: { id: 'retry', taskId: 'retry', timestamp: first.message.timestamp },
  })
  expect(() => send({ ...message, content: 'changed' })).toThrow(/Conflicting/)
  expect(() => send({ ...message, senderId: 'different' })).toThrow(/identity/)
  expect(storage.getMessage('retry')?.content).toBe('original')
  expect(storage.taskList('r')[0].turns).toBe(1)
  storage.clearRoomContext('r')
  await f.reopen()
  expect(() => send()).toThrow(/removed/)
  expect(storage.getMessage('retry')).toBeNull()
  expect(storage.taskList('r')).toHaveLength(0)
})

it('avoids grouping independent requests by shared phrasing and still finds an explicit follow-up', () => {
  save('login', '@Bot 请帮我检查登录按钮，不用修改代码。', 'new')
  expect(save('billing', '@Bot 请帮我检查支付回调，不用修改代码。', 'auto').taskId).toBe('billing')
  expect(save('back', '@Bot 给登录按钮补上验证', 'auto').taskId).toBe('login')
  expect(save('next', '@Bot 继续', 'auto').taskId).toBe('login')
  save('invoice', '@Bot Please check the invoice page', 'new')
  expect(save('report', '@Bot Please check the report page', 'auto').taskId).toBe('report')
})

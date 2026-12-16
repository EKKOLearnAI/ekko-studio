import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { expect, it, vi } from 'vitest'
import { startCodexApprovalTurn } from '../../packages/server/src/modules/coding-agents/services/codex/approval-turn'

it('binds app-server approvals to the active thread and turn, and withdraws pending cards', async () => {
  const sent: any[] = []
  const sink = new Writable({ write(data, _, next) { sent.push(JSON.parse(data.toString())); next() } })
  const stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdin: sink, stdout }) as unknown as ChildProcess
  const events = vi.fn(), stopped = vi.fn()
  const approve = vi.fn(async (r: any) => r.title === 'wait'
    ? await new Promise<'deny'>(resolve => r.signal.addEventListener('abort', () => resolve('deny'))) : 'once' as const)
  startCodexApprovalTurn(child, { cwd: '/w', threadId: 'thread', text: 'hello', images: [] }, approve, events, stopped)
  const feed = (v: object) => stdout.write(JSON.stringify(v) + '\n')
  expect(sent[0].method).toBe('initialize')
  feed({ id: 1, result: {} })
  expect(sent[2]).toMatchObject({ method: 'thread/resume', params: { threadId: 'thread', approvalPolicy: 'on-request', sandbox: 'read-only' } })
  feed({ id: 2, result: { thread: { id: 'thread' } } })
  feed({ id: 3, result: { turn: { id: 'turn' } } })
  const frame = (id: number, threadId: string, command: string) => ({ id, method: 'item/commandExecution/requestApproval', params: { threadId, turnId: 'turn', command, cwd: '/w' } })
  feed(frame(21, 'wrong', 'write'))
  expect(sent.at(-1)).toMatchObject({ id: 21, error: { code: -32601 } })
  feed(frame(22, 'thread', 'write'))
  await vi.waitFor(() => expect(sent.at(-1)).toEqual({ id: 22, result: { decision: 'accept' } }))
  feed(frame(23, 'thread', 'wait'))
  const signal = approve.mock.calls.at(-1)?.[0].signal
  feed({ method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: 23 } })
  expect(signal.aborted).toBe(true)
  feed({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } })
  expect(stopped).toHaveBeenCalledOnce()
  expect(sent.some(v => v.id === 23)).toBe(false)
  child.emit('close', 0)
})

it.each([true, false])('confirms a Codex steer only on the matching user item, full access %s', fullAccess => {
  const sent: any[] = []
  const stdin = new Writable({ write(chunk, _, done) { sent.push(JSON.parse(chunk.toString())); done() } })
  const stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdin, stdout }) as unknown as ChildProcess
  const release = vi.fn(), settle = vi.fn()
  let steer!: (text: string, done: (outcome: string) => void) => void
  startCodexApprovalTurn(child, { cwd: '/w', text: 'original', images: [], fullAccess,
    onSteering(send) { steer = send; return release },
  }, vi.fn(), vi.fn(), vi.fn())
  const feed = (message: object) => stdout.write(JSON.stringify(message) + '\n')
  feed({ id: 1, result: {} })
  expect(sent.at(-1).params.sandbox).toBe(fullAccess ? 'danger-full-access' : 'read-only')
  feed({ id: 2, result: { thread: { id: 'thread' } } })
  feed({ id: 3, result: { turn: { id: 'turn' } } })
  steer('extra', settle)
  const request = sent.at(-1)
  expect(request).toMatchObject({ method: 'turn/steer', params: {
    threadId: 'thread', expectedTurnId: 'turn', input: [{ type: 'text', text: 'extra' }],
  } })
  feed({ id: request.id, result: { turnId: 'turn' } })
  const receipt = (clientId: string, turnId = 'turn') => feed({ method: 'item/completed',
    params: { threadId: 'thread', turnId, item: { type: 'userMessage', clientId } } })
  receipt('wrong')
  receipt(request.params.clientUserMessageId, 'other')
  expect(settle).not.toHaveBeenCalled()
  receipt(request.params.clientUserMessageId)
  receipt(request.params.clientUserMessageId)
  expect(settle.mock.calls).toEqual([['injected']])
  steer('declined', settle)
  feed({ id: sent.at(-1).id, error: { message: 'no active turn' } })
  expect(settle).toHaveBeenLastCalledWith('rejected')
  steer('uncertain', settle)
  child.emit('close', 1)
  expect(settle).toHaveBeenLastCalledWith('unknown')
  expect(release).toHaveBeenCalledOnce()
  expect(sent.filter(message => message.method === 'turn/start')).toHaveLength(1)
  expect(sent.some(message => message.method === 'turn/interrupt')).toBe(false)
})

it('holds steering through parallel tools and can withdraw unsent input on stop', () => {
  const sent: any[] = []
  const stdin = new Writable({ write(chunk, _, done) { sent.push(JSON.parse(chunk.toString())); done() } })
  const stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdin, stdout }) as unknown as ChildProcess
  let steer!: import('../../packages/server/src/modules/studio/contracts/runs/session').SendSteering
  const settle = vi.fn()
  startCodexApprovalTurn(child, { cwd: '/w', text: 'original', images: [],
    onSteering(send) { steer = send; return vi.fn() },
  }, vi.fn(), vi.fn(), vi.fn())
  const feed = (message: object) => stdout.write(JSON.stringify(message) + '\n')
  feed({ id: 1, result: {} })
  feed({ id: 2, result: { thread: { id: 'thread' } } })
  feed({ id: 3, result: { turn: { id: 'turn' } } })
  const tool = (phase: string, id: string, turnId = 'turn') => feed({ method: 'item/' + phase,
    params: { threadId: 'thread', turnId, item: { id, type: 'commandExecution' } } })
  const requests = () => sent.filter(frame => frame.method === 'turn/steer')
  tool('started', 'first')
  const cancel = steer('withdrawn', settle)
  expect(cancel?.()).toBe(true)
  const late = steer('send once', settle)
  tool('started', 'second')
  tool('completed', 'second', 'different-turn')
  tool('completed', 'first')
  expect(requests()).toHaveLength(0)
  tool('completed', 'second')
  expect(late?.()).toBe(false)
  expect(requests().map(frame => frame.params.input[0].text)).toEqual(['send once'])
  child.emit('close', 1)
  expect(settle.mock.calls).toEqual([['unknown']])
})

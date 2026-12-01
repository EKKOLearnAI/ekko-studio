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

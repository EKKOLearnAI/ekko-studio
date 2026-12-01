import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { expect, it, vi } from 'vitest'
import { startZcodeApprovalTurn } from '../../packages/server/src/modules/coding-agents/services/zcode/approval-turn'

it('restores build mode before sending input and limits permission responses to the active turn', async () => {
  const frames: any[] = []
  const stdout = new PassThrough(), stdin = new Writable({ write(data, _, done) { frames.push(JSON.parse(String(data))); done() } })
  const child = Object.assign(new EventEmitter(), { stdout, stdin }) as unknown as ChildProcess
  const approve = vi.fn(async (p: any) => p.title === 'wait' ? await new Promise<'deny'>(resolve => {
    p.signal.addEventListener('abort', () => resolve('deny'), { once: true })
  }) : p.title === 'remember' ? 'always' as const : 'session' as const)
  const finish = vi.fn(), session = vi.fn()
  startZcodeApprovalTurn(child, { workspaceDir: '/w', nativeSessionId: 's', text: 'hello', images: [], approve, session, event: () => {}, finish })
  const receive = (frame: object) => stdout.write(JSON.stringify(frame) + '\n')
  const snapshot = (mode: string) => ({ session: { mode, sessionId: 's', workspace: { workspacePath: '/w' } } })
  expect(frames[0]).toMatchObject({ method: 'session/resume' })
  receive({ id: 'session/resume', result: snapshot('yolo') })
  expect(frames.at(-1)).toMatchObject({ method: 'session/setMode', params: { mode: 'build' } })
  receive({ id: 'session/setMode', result: snapshot('build') })
  expect(session).toHaveBeenCalledWith('s')
  receive({ id: 'session/subscribe', result: {} })
  expect(frames.at(-1)).toMatchObject({ method: 'session/send', params: { content: 'hello' } })
  const event = (type: string, payload = {}) => receive({ method: 'session/event', params: { sessionId: 's', turnId: 't', type, payload } })
  event('turn.started')
  const durable = { decision: 'allow', permissionUpdates: [{ type: 'addRules', rules: [{ toolName: 'Write' }], behavior: 'allow' }] }
  const request = (id: string, toolName: string, turnId = 't') => receive({ id, method: 'interaction/requestPermission', params: {
    sessionId: 's', turnId, requestId: id, toolName, input: { path: 'file' },
    options: [{ kind: 'allow_once', response: { decision: 'allow' } }, { kind: 'allow_always', response: durable }],
  } })
  request('foreign', 'write', 'another-turn')
  expect(frames.at(-1)).toMatchObject({ id: 'foreign', result: { decision: 'deny' } })
  expect(approve).not.toHaveBeenCalled()
  request('1', 'write')
  await vi.waitFor(() => expect(frames.at(-1)).toEqual({ id: '1', result: { decision: 'allow' } }))
  request('2', 'remember')
  await vi.waitFor(() => expect(frames.at(-1)).toEqual({ id: '2', result: durable }))
  request('3', 'wait')
  const signal = approve.mock.calls.at(-1)![0].signal
  event('permission.resolved', { requestId: '3' })
  expect(signal.aborted).toBe(true)
  event('turn.completed')
  expect(finish).toHaveBeenCalledOnce()
  expect(frames.some(f => f.id === '3')).toBe(false)
})

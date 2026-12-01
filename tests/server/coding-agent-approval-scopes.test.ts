import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { approvalGrantKey, hasApprovalGrant } from '../../packages/server/src/modules/studio/services/agents/approval-grants'
import { agentRunInteractions, respondAgentInteraction } from '../../packages/server/src/modules/studio/services/agents/interactions'
import { requestAcpPermission } from '../../packages/server/src/modules/coding-agents/protocol/acp/permission'
import { CodingAgentRunManager } from '../../packages/server/src/modules/coding-agents/services/runtime/run-manager'

const scope = { ownerUserId: 7, agentId: 'qwen', sessionId: 'scope-test', workspaceDir: '/tmp/a', mode: 'global', profile: 'work' }
const options = [
  { kind: 'allow_once', optionId: 'one' }, { kind: 'allow_always', optionId: 'persistent' }, { kind: 'reject_once', optionId: 'no' },
]
const tool = { kind: 'execute', title: 'shell', rawInput: { command: 'echo sample' } }

describe('single chat tool approvals', () => {
  it('maps only the explicitly selected native option, including CLIs with permanent-only offers', async () => {
    for (const [choice, id] of [['once', 'one'], ['session', 'one'], ['always', 'persistent'], ['deny', 'no']] as const) {
      expect(await requestAcpPermission('CLI', tool, options, async () => choice)).toBe(id)
    }
    expect(await requestAcpPermission('CLI', tool, options.slice(1), async request => {
      expect(request.allowOnce).toBe(false)
      return 'once'
    })).toBeNull()
    expect(await requestAcpPermission('CLI', tool, [options[0]], async () => 'always')).toBeNull()
    expect(await requestAcpPermission('CLI', tool, options)).toBeNull()
    expect(await requestAcpPermission('CLI', tool, [options[0], { ...options[1], optionId: 'one' }], async () => 'once')).toBeNull()
  })

  it('remembers an exact native action for the owner, agent, workspace and chat that granted it', async () => {
    const manager = new CodingAgentRunManager() as any
    const run = { launch: { ...scope, permissionMode: 'ask' }, currentChild: new EventEmitter() }
    const events: any[] = []
    manager.emitToChat = (_: string, type: string, event: unknown) => events.push({ type, ...event as object })
    manager.getBySession = (id: string) => id === scope.sessionId ? run : undefined
    const request = { title: 'Execute', description: 'echo sample', operation: ['shell', 'echo sample'] }
    const first = manager.requestCodingAgentApproval(run, request)
    const id = events[0].approval_id
    expect(events[0].choices).toEqual(['once', 'session', 'deny'])
    expect(manager.resolveApproval(scope.sessionId, id, 'always').resolved).toBe(false)
    expect(manager.resolveApproval(scope.sessionId, id, 'session').resolved).toBe(true)
    expect(await first).toBe('session')
    expect(await manager.requestCodingAgentApproval(run, request)).toBe('once')
    expect(events).toHaveLength(1)
    for (const changed of [{ profile: 'other' }, { ownerUserId: 8 }, { sessionId: 'b' }, { workspaceDir: '/b' }, { agentId: 'dsh' }, { mode: 'scoped' }]) {
      expect(hasApprovalGrant(approvalGrantKey({ ...scope, ...changed }, request.operation))).toBe(false)
    }
    const later = manager.requestCodingAgentApproval(run, { ...request, operation: ['shell', 'another command'] })
    run.currentChild.emit('close')
    expect(await later).toBe('deny')
    expect(manager.resolveApproval(scope.sessionId, events[1].approval_id, 'session').resolved).toBe(false)
  })

  it('denies timed-out and withdrawn native requests and ignores stale responses', async () => {
    vi.useFakeTimers()
    try {
      const manager = new CodingAgentRunManager() as any
      const run = { launch: { ...scope, permissionMode: 'ask' }, currentChild: new EventEmitter() }
      const events: any[] = []
      manager.emitToChat = (_: string, type: string, event: object) => events.push({ type, ...event })
      manager.getBySession = () => run
      for (const stop of ['timeout', 'late', 'withdraw']) {
        const ctrl = new AbortController()
        const result = manager.requestCodingAgentApproval(run, { title: 'Write', description: stop, operation: stop, signal: ctrl.signal })
        const id = events.at(-1).approval_id
        if (stop === 'timeout') vi.advanceTimersByTime(300_001)
        else if (stop === 'late') {
          vi.setSystemTime(Date.now() + 300_001)
          expect(manager.resolveApproval(scope.sessionId, id, 'session').resolved).toBe(false)
        } else ctrl.abort()
        expect(await result).toBe('deny')
        expect(manager.resolveApproval(scope.sessionId, id, 'once').resolved).toBe(false)
        expect(events.at(-1)).toMatchObject({ approval_id: id, choice: 'deny', resolved: true })
      }
    } finally { vi.useRealTimers() }
  })

  it('reuses plugin approval across turns only for an identified operation and honors run cancellation', async () => {
    const events: any[] = []
    const ctrl = new AbortController()
    const make = (runId: string) => agentRunInteractions({ scope, runId, sessionId: scope.sessionId,
      signal: ctrl.signal, deadlineAt: Date.now() + 5000, emit: (type, event) => events.push({ type, ...event }) })
    const input = { title: 'Edit', details: 'Edit file', scopeKey: 'opaque-fingerprint', operationId: 'one' }
    const first = make('first').approve(input)
    const id = events[0].approval_id
    expect(respondAgentInteraction('wrong', id, 'approval', 'session').resolved).toBe(false)
    expect(respondAgentInteraction(scope.sessionId, id, 'approval', 'always').resolved).toBe(false)
    expect(respondAgentInteraction(scope.sessionId, id, 'approval', 'session').resolved).toBe(true)
    await expect(first).resolves.toEqual({ outcome: 'approved' })
    await expect(make('second').approve({ ...input, operationId: 'two' })).resolves.toEqual({ outcome: 'approved' })
    expect(events.filter(e => e.type === 'approval.requested')).toHaveLength(1)
    const legacy = make('third').approve({ ...input, scopeKey: undefined })
    expect(events.at(-1).choices).toEqual(['once', 'deny'])
    ctrl.abort()
    await expect(legacy).resolves.toEqual({ outcome: 'cancelled' })
  })
})

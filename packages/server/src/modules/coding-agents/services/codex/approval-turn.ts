import { randomUUID } from 'node:crypto'
import type { SendSteering, SteeringOutcome } from '../../../studio/contracts/runs/session'
import type { ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { RequestToolApproval } from '../../protocol/acp/permission'
import type { CodingAgentImageInput } from '../../protocol/types'

interface TurnInput {
  threadId?: string
  fullAccess?: boolean
  onSteering?: (send: SendSteering) => () => void
  cwd: string
  model?: string
  effort?: string
  instructions?: string
  text: string
  images: CodingAgentImageInput[]
}

/** Drive one v2 app-server turn. Keep the normal Codex event/usage pipeline. */
export function startCodexApprovalTurn(child: ChildProcess, input: TurnInput, approve: RequestToolApproval,
  event: (message: any) => void, terminate: () => void) {
  const reader = createInterface({ input: child.stdout! })
  const requests = new Map<string | number, AbortController>()
  const fileChanges = new Map<string, unknown>()
  // A yielded exec cell can accept a steer while its shell command is
  // still running. Fence dispatch on the app-server's actual tool items.
  const activeTools = new Set<string>()
  let waiting: { text: string; settle: (outcome: SteeringOutcome) => void } | undefined
  let threadId = '', turnId = '', finished = false
  let expected = 1
  let sequence = 3
  let release: (() => void) | undefined
  let pending: { id: number; clientId: string; accepted: boolean; recorded: boolean; settle(outcome: SteeringOutcome): void } | undefined
  const settle = (outcome: SteeringOutcome) => {
    const request = pending
    pending = undefined
    request?.settle(outcome)
  }
  const write = (frame: object) => {
    if (!finished && child.stdin?.writable && !child.stdin.writableEnded) child.stdin.write(JSON.stringify(frame) + '\n')
  }
  const finish = (error?: string) => {
    if (finished) return
    finished = true
    waiting?.settle('rejected')
    waiting = undefined
    settle('unknown')
    release?.()
    clearTimeout(startup)
    for (const pending of requests.values()) pending.abort()
    requests.clear()
    if (error) event({ type: 'turn.failed', error: { message: error } })
    child.stdin?.end()
    terminate()
  }
  const startup = setTimeout(() => finish('Codex app-server did not start the turn'), 60_000)
  startup.unref()
  child.once('close', (_code, signal) => {
    if (!finished) finish('Codex app-server closed before turn completion' + (signal ? ` (${signal})` : ''))
    reader.close()
  })
  const policy = input.fullAccess
    ? { approvalPolicy: 'never', sandbox: 'danger-full-access' }
    : { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'read-only' }
  function dispatch() {
    if (!waiting || activeTools.size) return
    const { text, settle: done } = waiting
    waiting = undefined
    if (finished || !child.stdin?.writable || child.stdin.writableEnded) return done('rejected')
    const id = ++sequence, clientId = randomUUID()
    pending = { id, clientId, accepted: false, recorded: false, settle: done }
    write({ id, method: 'turn/steer', params: {
      threadId, expectedTurnId: turnId, clientUserMessageId: clientId,
      input: [{ type: 'text', text, text_elements: [] }],
    } })
  }
  const steer: SendSteering = (text, done) => {
    if (finished || waiting || pending || !turnId) return done('rejected')
    const entry = { text, settle: done }
    waiting = entry
    dispatch()
    return () => {
      if (waiting !== entry) return false
      waiting = undefined
      return true
    }
  }
  async function answer(id: number | string, method: string, p: any) {
    if (requests.has(id)) return
    const error = () => write({ id, error: { code: -32601, message: 'Unsupported or inactive approval request' } })
    if (!threadId || !turnId || p.threadId !== threadId || p.turnId !== turnId) return error()
    const command = method === 'item/commandExecution/requestApproval'
    const file = method === 'item/fileChange/requestApproval'
    const permissions = method === 'item/permissions/requestApproval'
    if (!command && !file && !permissions) return error()
    const controller = new AbortController()
    requests.set(id, controller)
    try {
      const action = command ? { kind: p.kind, command: p.command, cwd: p.cwd, network: p.networkApprovalContext, environment: p.environmentId }
        : file ? { changes: fileChanges.get(p.itemId), grantRoot: p.grantRoot }
        : p.permissions
      const details = JSON.stringify({ ...action, reason: p.reason })
      const identifiable = command ? !!p.command && (!p.kind || p.kind === 'command') : file ? fileChanges.has(p.itemId) && !p.grantRoot : !!p.permissions
      const choice = await approve({ title: command ? String(p.command || 'Codex command') : file ? 'Codex file change' : 'Codex permissions',
        description: details.slice(0, 16000), operation: identifiable && details.length <= 16000 ? [method, action] : undefined, signal: controller.signal })
      if (controller.signal.aborted || finished) return
      const allow = choice === 'once' || choice === 'session'
      write({ id, result: permissions ? { permissions: allow ? p.permissions : {}, scope: 'turn' } : { decision: allow ? 'accept' : 'decline' } })
    } catch { if (!controller.signal.aborted) error() }
    finally { requests.delete(id) }
  }
  reader.on('line', line => {
    if (finished || !line.trim()) return
    try {
      const frame = JSON.parse(line)
      const p = frame.params || {}
      if (frame.method && frame.id != null) { void answer(frame.id, frame.method, p); return }
      if (frame.id != null) {
        if (pending && frame.id === pending.id) {
          if (frame.error) return settle(pending.recorded ? 'unknown' : 'rejected')
          if (frame.result?.turnId !== turnId) return settle('unknown')
          pending.accepted = true
          if (pending.recorded) settle('injected')
          return
        }
        if (!expected || frame.id !== expected) return
        if (frame.error) { finish(String(frame.error.message || 'Codex app-server request failed')); return }
        if (expected === 1) {
          write({ method: 'initialized' })
          write({ id: ++expected, method: input.threadId ? 'thread/resume' : 'thread/start', params: {
            ...policy, cwd: input.cwd, ...(input.threadId ? { threadId: input.threadId } : {}),
            ...(input.model ? { model: input.model } : {}), ...(input.instructions ? { developerInstructions: input.instructions } : {}),
          } })
        } else if (expected === 2) {
          threadId = frame.result?.thread?.id
          if (!threadId || (input.threadId && threadId !== input.threadId)) { finish('Codex returned an unexpected thread'); return }
          event({ type: 'thread.started', thread_id: threadId })
          write({ id: ++expected, method: 'turn/start', params: { threadId, ...(input.effort ? { effort: input.effort } : {}),
            input: [{ type: 'text', text: input.text, text_elements: [] }, ...input.images.map(image => ({ type: 'localImage', path: image.path }))] } })
        } else if (expected === 3) {
          const id = frame.result?.turn?.id
          if (!id || (turnId && turnId !== id)) { finish('Codex returned an unexpected turn'); return }
          turnId = id
          expected = 0
          clearTimeout(startup)
          release = input.onSteering?.(steer)
        }
        return
      }
      if (!threadId || p.threadId !== threadId) return
      if (frame.method === 'serverRequest/resolved') { requests.get(p.requestId)?.abort(); return }
      if (frame.method === 'turn/started' && !turnId) turnId = p.turn?.id
      if (!turnId || (p.turnId && p.turnId !== turnId)) return
      const tool = p.item?.id && ['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall',
        'webSearch', 'collabAgentToolCall', 'imageGeneration'].includes(p.item.type)
      if (tool && frame.method === 'item/started') activeTools.add(p.item.id)
      if (tool && frame.method === 'item/completed') {
        activeTools.delete(p.item.id)
        event(frame)
        dispatch()
        return
      }
      // The RPC acknowledges admission, not consumption. The matching user
      // item is recorded after the native tool batch, before the next step.
      if (pending && frame.method === 'item/completed' && p.item?.type === 'userMessage' &&
        p.turnId === turnId && p.item.clientId === pending.clientId) {
        pending.recorded = true
        if (pending.accepted) settle('injected')
        return
      }
      if (frame.method === 'item/started' && p.item?.type === 'fileChange') fileChanges.set(p.item.id, p.item.changes)
      if (frame.method === 'turn/completed') {
        if (p.turn?.id !== turnId) return
        event(frame)
        finish(p.turn.status === 'completed' ? undefined : p.turn.error?.message || 'Codex turn ' + p.turn.status)
      } else event(frame)
    } catch { finish('Invalid Codex app-server response') }
  })
  write({ id: 1, method: 'initialize', params: { clientInfo: { name: 'ekko-studio', version: '1' }, capabilities: {} } })
}

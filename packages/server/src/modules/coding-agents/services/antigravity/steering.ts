import { randomUUID } from 'node:crypto'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { OfferSteering } from '../../../studio/contracts/agents/acp-steering'
import type { SendSteering, SteeringOutcome } from '../../../studio/contracts/runs/session'
import type { ManagedCodingAgentRun } from '../runtime/run-manager'
import type { AntigravityEvent } from './stream-json'

interface Pending {
  queueId: string
  generation: string
  text: string
  settle(outcome: SteeringOutcome): void
  claim?: { step: number; offset: number }
}

// stream-json user_input carries an index but no text. Match only a newly
// appended SDK user step, never an earlier message, tool output or model echo.
function hasReceipt(path: string, pending: Pending) {
  if (!pending.claim) return false
  const { offset, step } = pending.claim
  const fd = openSync(path, 'r')
  try {
    const bytes = Buffer.alloc(Math.min(1024 * 1024, Buffer.byteLength(JSON.stringify(pending.text)) + 65536))
    const count = readSync(fd, bytes, 0, bytes.length, offset)
    return bytes.toString('utf8', 0, count).split('\n').some(line => {
      if (!line) return false
      const row = JSON.parse(line)
      return row.step_index === step && row.type === 'USER_INPUT' && row.source === 'SYSTEM_SDK'
        && row.status === 'DONE' && row.content?.startsWith(`<USER_REQUEST>\n${pending.text}\n</USER_REQUEST>`)
    })
  } finally { closeSync(fd) }
}

/** One IPC endpoint per child. The synchronous claim runs on the same event
 * loop as queue withdrawal. The hook never reads a shared queue or starts a turn. */
export function startAntigravitySteering(run: ManagedCodingAgentRun, offer?: OfferSteering) {
  const { launch, state } = run
  const home = launch.env?.HOME
  if (!launch.antigravitySteering || launch.agentId !== 'antigravity' || state.source !== 'coding_agent' || !home || !offer) return
  const nonce = randomUUID()
  const path = process.platform === 'win32' ? '\\\\.\\pipe\\ekko-agy-' + randomUUID() : join(tmpdir(), 'agy-' + randomUUID())
  if (process.platform !== 'win32' && Buffer.byteLength(path) > 103) return
  const tools = new Set<string>()
  const consumed = new Set<string>()
  let sessionId = '', transcript = '', turnId = ''
  let invocation = -1
  let pending: Pending | undefined
  let release: (() => void) | undefined
  let closed = false

  const active = () => !closed && !run.stoppedByUser && !run.exited && !run.printCompleted
    && state.runId === run.id && run.printResponseId === turnId && !state.isAborting
  const send: SendSteering = (text, settle) => {
    const control = state.queueInsertion
    if (!active() || pending || !control?.queueId || consumed.has(control.queueId)) return settle('rejected')
    const current: Pending = { queueId: control.queueId, generation: control.generation, text, settle }
    pending = current
    const withdraw = () => {
      if (pending !== current || current.claim) return false
      pending = undefined
      return true
    }
    control.withdrawSteering = withdraw
    state.queueSteering?.refresh?.()
    return withdraw
  }
  function settle(outcome: SteeringOutcome) {
    const current = pending
    pending = undefined
    current?.settle(outcome)
  }
  function close() {
    if (closed) return
    closed = true
    server.close()
    settle(pending?.claim ? 'unknown' : 'rejected')
    release?.()
  }
  // AGY can emit DONE just before its transcript writer flushes. The reader
  // holds subsequent frames in order until this exact step is verified.
  async function confirmUserStep(current: Pending) {
    for (const wait of [0, 5, 15, 40, 80, 120]) {
      if (wait) await delay(wait)
      if (pending !== current || closed) return
      try {
        if (hasReceipt(transcript, current)) return settle('injected')
      } catch { /* retry an incomplete native record */ }
    }
    settle('unknown')
  }
  const session = (id: string) => {
    if (sessionId || closed || !/^[a-zA-Z0-9_-]+$/.test(id)) return
    sessionId = id
    turnId = run.printResponseId || ''
    transcript = join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl')
  }
  const claim = (request: any) => {
    const { invocationNum, initialNumSteps } = request
    if (!sessionId || request.nonce !== nonce || request.conversationId !== sessionId || !turnId || !active()
      || !Number.isSafeInteger(invocationNum) || invocationNum <= invocation
      || !Number.isSafeInteger(initialNumSteps) || initialNumSteps < 1) return {}
    invocation = invocationNum
    if (invocation === 0) {
      if (launch.permissionMode === 'ask' || statSync(transcript).isFile()) release = offer(send)
      return {}
    }
    if (!release || tools.size || !pending || pending.claim || state.queueInsertion?.generation !== pending.generation
      || state.queueInsertion.queueId !== pending.queueId) return {}
    const offset = launch.permissionMode === 'ask' ? 0 : statSync(transcript).size
    pending.claim = { step: initialNumSteps, offset }
    state.queueInsertion.withdrawSteering = undefined
    consumed.add(pending.queueId)
    state.queueSteering?.refresh?.()
    return { injectSteps: [{ userMessage: pending.text }] }
  }
  const server = createServer(socket => {
    socket.setTimeout(3000, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    let data = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      data += chunk
      if (data.length > 2048) return socket.destroy()
      if (!data.endsWith('\n')) return
      if (socket.writableEnded) return
      try { socket.end(JSON.stringify(claim(JSON.parse(data)))) } catch { socket.end('{}') }
    })
  })
  server.on('error', close)
  try { server.listen(path).unref() } catch { close(); return }

  return {
    env: { EKKO_AGY_QUEUE: JSON.stringify({ path, nonce }) },
    session, close,
    acp(update: any) {
      if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
        if (['completed', 'failed'].includes(update.status)) tools.delete(update.toolCallId)
        else if (update.sessionUpdate === 'tool_call' || ['pending', 'in_progress'].includes(update.status)) tools.add(update.toolCallId)
      }
      if (pending?.claim && update?.sessionUpdate === 'user_message_chunk'
        && update.content?.type === 'text' && update.content.text === pending.text) settle('injected')
    },
    stream(event: AntigravityEvent) {
      if (event.type === 'session') session(event.sessionId)
      if (event.type === 'tool_started') tools.add(event.toolCallId)
      if (event.type === 'tool_completed') tools.delete(event.toolCallId)
      if (event.type === 'user_input' && event.sessionId === sessionId && pending?.claim?.step === event.step) {
        return confirmUserStep(pending)
      }
      if (event.type === 'error' || event.type === 'complete') close()
    },
  }
}

import type { ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { CodingAgentImageInput } from '../../protocol/types'
import type { RequestToolApproval } from '../../protocol/acp/permission'

export interface ZcodeModelSelection {
  providerId: string
  modelId: string
  options?: { reasoningLevel?: string }
}

interface ApprovalTurn {
  workspaceDir: string
  nativeSessionId?: string
  mode?: 'build' | 'yolo' | 'plan'
  modelSelection?: ZcodeModelSelection
  thoughtLevel?: string
  text: string
  images: CodingAgentImageInput[]
  approve?: RequestToolApproval
  session(id: string): void
  event(event: any): void
  finish(error?: string): void
}

/** ZCode app-server speaks newline-delimited requests without a jsonrpc envelope. */
export function startZcodeApprovalTurn(child: ChildProcess, host: ApprovalTurn) {
  const reader = createInterface({ input: child.stdout! })
  const pending = new Map<string, AbortController>()
  const targetMode = host.mode || 'build'
  let sessionId = '', turnId = '', closed = false
  let modelApplied = !host.modelSelection
  let thoughtApplied = !host.thoughtLevel || Boolean(host.modelSelection?.options?.reasoningLevel)
  let expected = host.nativeSessionId ? 'session/resume' : 'session/create'
  const workspace = { workspaceKey: host.workspaceDir, workspacePath: host.workspaceDir }
  const write = (frame: object) => {
    if (!closed && child.stdin?.writable && !child.stdin.writableEnded) child.stdin.write(JSON.stringify(frame) + '\n')
  }
  const request = (method: string, params: object) => {
    expected = method
    write({ id: method, method, params })
  }
  const finish = (error?: string) => {
    if (closed) return
    closed = true
    clearTimeout(startup)
    for (const controller of pending.values()) controller.abort()
    pending.clear()
    reader.close()
    child.stdin?.end()
    host.finish(error)
  }
  const startup = setTimeout(() => finish('ZCode app-server did not start the turn'), 60_000)
  startup.unref()
  child.once('close', () => finish('ZCode app-server closed before the turn completed'))

  async function answer(id: string | number, p: any) {
    const deny = { decision: 'deny', reason: 'Tool execution was not approved' }
    if (!turnId || p.turnId !== turnId || p.sessionId !== sessionId || !p.requestId || !p.toolName || !Array.isArray(p.options)) {
      write({ id, result: deny })
      return
    }
    if (pending.has(p.requestId)) { write({ id, result: deny }); return }
    const controller = new AbortController()
    pending.set(p.requestId, controller)
    try {
      // ZCode includes the native response for each displayed option. Never send
      // project rules for a one-time or Studio-session approval.
      const once = p.options.some((o: any) => o?.kind === 'allow_once' && o.response?.decision === 'allow')
      const always = p.options.find((o: any) => o?.kind === 'allow_always' && o.response?.decision === 'allow' && o.response?.permissionUpdates?.length)
      const details = JSON.stringify({ input: p.input, reason: p.reason })
      const choice = await host.approve?.({ title: String(p.toolName), description: details.slice(0, 16000),
        operation: p.input != null && details.length <= 16000 ? [p.toolName, p.input, p.origin] : undefined,
        allowOnce: once, allowAlways: !!always, signal: controller.signal })
      if (!controller.signal.aborted) {
        const result = choice === 'always' && always ? always.response
          : once && (choice === 'once' || choice === 'session') ? { decision: 'allow' } : deny
        write({ id, result })
      }
    } catch { if (!controller.signal.aborted) write({ id, result: deny }) }
    finally { pending.delete(p.requestId) }
  }

  reader.on('line', line => {
    if (closed || !line.trim()) return
    try {
      if (line.length > 16 * 1024 * 1024) throw new Error('ZCode message exceeds 16 MiB')
      const frame = JSON.parse(line)
      const p = frame.params || {}
      if (frame.method && frame.id != null) {
        if (frame.method === 'interaction/requestPermission') void answer(frame.id, p)
        else if (frame.method === 'session/requestRuntimePreferences') {
          write({ id: frame.id, result: { nativeSearchEnhancementsEnabled: false, askUserQuestionAutoResolutionEnabled: false } })
        } else write({ id: frame.id, error: { code: -32601, message: 'Unsupported ZCode client request' } })
        return
      }
      if (frame.id != null) {
        if (!expected || frame.id !== expected) return
        const method = expected
        expected = ''
        if (frame.error) throw new Error(frame.error.message || 'ZCode app-server request failed')
        if (method === 'session/subscribe') {
          request('session/send', { sessionId, content: host.text, attachments: host.images.map(image => ({
            kind: 'image', filename: image.name, localPath: image.path, mimeType: image.mediaType,
          })) })
        } else if (method !== 'session/send') {
          const session = frame.result?.session
          if (!session?.sessionId || session.workspace?.workspacePath !== workspace.workspacePath ||
              (host.nativeSessionId && session.sessionId !== host.nativeSessionId)) throw new Error('ZCode returned an unexpected session')
          sessionId = session.sessionId
          if (method === 'session/setModel') modelApplied = true
          if (method === 'session/setThoughtLevel') thoughtApplied = true
          if (session.mode !== targetMode) {
            if (method !== 'session/resume') throw new Error('ZCode did not activate approval mode')
            request('session/setMode', { sessionId, mode: targetMode })
          } else if (!modelApplied && host.modelSelection) {
            request('session/setModel', { sessionId, model: host.modelSelection, persistAsWorkspaceLastUsed: false })
          } else if (!thoughtApplied && host.thoughtLevel) {
            request('session/setThoughtLevel', { sessionId, thoughtLevel: host.thoughtLevel, persistAsWorkspaceLastUsed: false })
          } else {
            host.session(sessionId)
            request('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous' })
          }
        }
        return
      }
      if (frame.method !== 'session/event' || !sessionId || p.sessionId !== sessionId) return
      if (p.type === 'turn.started' && !turnId && p.turnId) { turnId = p.turnId; clearTimeout(startup) }
      if (!turnId || p.turnId !== turnId) return
      if (p.type === 'permission.resolved') pending.get(p.payload?.requestId)?.abort()
      if (p.type === 'turn.failed') { finish(p.payload?.error?.message || p.payload?.message || 'ZCode turn failed'); return }
      host.event(p)
      if (p.type === 'turn.completed') finish()
    } catch (error) { finish(error instanceof Error ? error.message : String(error)) }
  })
  request(expected, host.nativeSessionId ? { workspace, sessionId: host.nativeSessionId } : { workspace, mode: targetMode })
}

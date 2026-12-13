import type { Socket } from 'socket.io-client'
import type { PaginatedSessionMessages, SessionSummary } from './sessions'
import type { RunEvent, ResumeSessionPayload } from './chat'
import { relayRequest } from './remote-control'
import { fileError, transferFile, uploadAttachment, downloadAttachment, type Attachment } from './cloud-files'
import type { FileCommand, FileResult } from './cloud-file-types'
import { CloudServices } from './cloud-services'
import type { ServiceCommand, ServiceUpdate } from './cloud-service-client'

export interface CloudIdentity {
  machineId: string
  connectionId: string
  localUserId: number
  userId: number
  profile: string
}
export interface WorkspaceInfo extends CloudIdentity {
  name: string
  username: string
  locale: string
  dark: boolean
  files: boolean
  mediaLimit: number
  terminal: boolean
  globalAgent: boolean
}

export type ChatCommand = (
  | FileCommand
  | ServiceCommand
  | { type: 'respond'; sessionId: string; kind: 'approval' | 'clarify'; id: string; answer: string }
  | { type: 'ready' | 'closed' | 'local' | 'devices' }
  | { type: 'list' | 'create'; globalAgent?: boolean }
  | { type: 'resume' | 'abort'; sessionId: string }
  | { type: 'older'; sessionId: string; offset: number }
  | { type: 'run'; sessionId: string; input: string; attachment?: Attachment }
  | { type: 'attachment'; sessionId: string; path: string }
) & { generation?: string }

export type ChatUpdate =
  | { type: 'jump'; generation: string; sessionId: string }
  | { type: 'petClosed' }
  | { type: 'uploadStopped'; sessionId: string; error?: string }
  | ServiceUpdate
  | { type: 'attachment'; sessionId: string; name: string; bytes?: ArrayBuffer; error?: string }
  | { type: 'files'; requestId: string; sessionId: string; result: FileResult }
  | { type: 'connected'; generation: string; info: WorkspaceInfo; sessions: SessionSummary[] }
  | { type: 'offline' }
  | { type: 'error'; sessionId?: string }
  | { type: 'list'; sessions: SessionSummary[]; selected?: string }
  | { type: 'resumed'; snapshot: ResumeSessionPayload }
  | { type: 'older'; page: PaginatedSessionMessages }
  | { type: 'event'; event: string; data: RunEvent }

export interface WorkspaceHost {
  focus(id: string): void
  open(id: string, identity: CloudIdentity): Promise<void>
  update(id: string, update: ChatUpdate | null): void
  onCommand(callback: (id: string, command: ChatCommand) => void): () => void
}

export interface CloudChatView {
  desktop?(command: { kind: string; generation: string; [key: string]: unknown }): Promise<boolean>
  send(command: ChatCommand): void
  listen(callback: (update: ChatUpdate) => void): void
}

const namespace = '/chat-run'
const sessionsPath = '/api/studio/sessions'
const chatEvents = new Set([
  'run.started', 'run.failed', 'run.completed', 'abort.completed', 'message.delta',
  'message.interim', 'session.title.updated', 'run.peer_user_message', 'session.command',
  'approval.requested', 'clarify.requested', 'approval.resolved', 'clarify.resolved', 'session.workspace.updated',
])

// One channel belongs to exactly one socket generation, Profile and view.
// Renderer commands never supply a URL, credential, Profile or arbitrary event.
export class CloudChatChannel {
  private readonly id = crypto.randomUUID()
  private sessions: SessionSummary[] = []
  private selected = ''
  private closed = false
  private listVersion = 0
  private resumed = false
  private pendingResume?: ReturnType<typeof setTimeout>
  private pendingRun = false
  private pendingUpload?: Attachment
  private selection = 0
  private activeFile?: FileCommand
  private readonly services: CloudServices
  private globalId = ''
  private global = false
  private readonly attachments = new Map<string, string>()

  private readonly socket: Socket
  private readonly info: WorkspaceInfo
  private readonly current: () => boolean
  private readonly update: (message: ChatUpdate) => void
  private readonly lost: () => void

  constructor(socket: Socket, info: WorkspaceInfo, current: () => boolean,
    update: (message: ChatUpdate) => void, lost: () => void) {
    this.socket = socket
    this.info = info
    this.current = current
    this.update = update
    this.lost = lost
    this.services = new CloudServices(socket, info.profile, () => this.resumed && info.terminal ? this.selected : '',
      () => this.available(), update)
  }

  private available() {
    return !this.closed && this.socket.connected && this.current()
  }

  private async emit(event: string, data: object, global = this.global) {
    if (!this.available()) throw new Error('remote_unavailable')
    const id = global ? this.globalId : this.id
    const result = await this.socket.timeout(30000).emitWithAck(event, { id, namespace: global ? '/global-agent' : namespace, ...data })
    if (!this.available() || result?.ok !== true || result.error || result.id !== id) {
      throw new Error('remote_unavailable')
    }
  }

  private async list() {
    const version = ++this.listVersion
    const { profile } = this.info
    const result = await relayRequest<{ sessions: SessionSummary[] }>(this.socket,
      sessionsPath + '?profile=' + encodeURIComponent(profile), { profile })
    if (!this.available() || version !== this.listVersion) return false
    if (!Array.isArray(result?.sessions)) throw new Error('remote_unavailable')
    this.sessions = result.sessions.filter(s => typeof s?.id === 'string' && s.id
      && (s.profile || 'default') === profile && !['workflow', 'group_chat'].includes(s.source)
      && (s.source !== 'global_agent' || this.info.globalAgent))
    return true
  }

  async open() {
    this.socket.on('socket.event', this.onEvent)
    await this.emit('socket.open', { query: { profile: this.info.profile }, stream: true })
    if (!await this.list()) throw new Error('remote_unavailable')
  }

  sync() {
    if (this.available()) this.update({ type: 'connected', generation: this.id, info: this.info, sessions: this.sessions })
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.services.dispose()
    this.pendingUpload = undefined
    if (this.globalId && this.socket.connected) this.socket.emit('socket.close', { id: this.globalId })
    this.activeFile = undefined
    clearTimeout(this.pendingResume)
    this.socket.off('socket.event', this.onEvent)
    if (this.socket.connected) this.socket.emit('socket.close', { id: this.id })
  }

  private rememberFiles(rows: { content: unknown; display_content?: unknown }[]) {
    for (const row of rows) {
      const blocks = row.display_content ?? row.content
      if (!Array.isArray(blocks)) continue
      for (const item of blocks) {
        if ((item?.type === 'file' || item?.type === 'image') && typeof item.path === 'string'
          && typeof item.name === 'string') this.attachments.set(item.path, item.name)
      }
    }
  }

  private setWorkspace(workspace: string | null | undefined) {
    const session = this.sessions.find(s => s.id === this.selected)
    if (!session || workspace === undefined || workspace === session.workspace) return
    this.services.close('terminal')
    this.activeFile = undefined
    session.workspace = workspace
  }

  private async fileCommand(command: FileCommand, session: SessionSummary) {
    const { action, requestId, sessionId } = command
    if (action.op === 'cancel') {
      if (this.activeFile?.requestId === requestId) this.activeFile = undefined
      return
    }
    const workspace = session.workspace?.trim()
    const active = () => this.available() && this.resumed && this.activeFile === command
    const send = (result: FileResult) => {
      if (active()) this.update({ type: 'files', requestId, sessionId, result })
    }
    this.activeFile = command
    try {
      if (!this.info.files || !workspace) {
        return send({ op: 'error', message: this.info.files ? 'remoteDevices.noWorkspace' : 'remoteDevices.incompatible' })
      }
      // A file picker can return after the target changes this session's root.
      if (workspace !== command.workspace) return send({ op: 'error', message: 'remoteDevices.fileChanged' })
      send(await transferFile({
        socket: this.socket, sessionId, profile: this.info.profile, workspace, limit: this.info.mediaLimit,
        active, progress: (received, total) => send({ op: 'progress', received, total }),
      }, action))
    } catch (error) {
      send({ op: 'error', message: fileError(error) })
    } finally {
      if (this.activeFile === command) this.activeFile = undefined
    }
  }

  private readonly onEvent = (envelope: { id: string; namespace: string; event: string; payload: unknown }) => {
    if (!this.available() || !envelope) return
    if (envelope.id !== this.id && envelope.id !== this.globalId) return this.services.receive(envelope)
    if (envelope.id !== (this.global ? this.globalId : this.id)
      || envelope.namespace !== (this.global ? '/global-agent' : namespace)) return
    const event = envelope.event
    if (event === 'disconnect' || event === 'connect_error') return this.lost()
    // Socket.IO recovery can append an offset after the event payload.
    const payload = Array.isArray(envelope.payload) ? envelope.payload[0] : envelope.payload
    const data = payload as RunEvent
    if (!this.selected || data?.session_id !== this.selected) return
    if (event === 'resumed') {
      const snapshot = payload as ResumeSessionPayload
      if (!Array.isArray(snapshot.messages)) return
      clearTimeout(this.pendingResume)
      this.resumed = true
      this.setWorkspace(snapshot.workspace)
      this.pendingRun = snapshot.isWorking
      this.attachments.clear()
      this.rememberFiles(snapshot.messages)
      this.update({ type: 'resumed', snapshot })
    } else if (!this.resumed && event === 'run.failed') {
      // A failed read must not unlock the composer for an inaccessible session.
      clearTimeout(this.pendingResume)
      this.update({ type: 'error', sessionId: this.selected })
    } else if (chatEvents.has(event) && this.resumed) {
      if (event === 'session.workspace.updated') this.setWorkspace(data.workspace)
      if (event === 'run.started') this.pendingRun = true
      if (['run.failed', 'abort.completed', 'run.completed', 'session.command'].includes(event)) {
        this.pendingRun = false
        clearTimeout(this.pendingResume)
      }
      this.update({ type: 'event', event, data })
    }
  }

  async command(command: ChatCommand) {
    if (!this.available() || command.generation !== this.id) return
    if (command.type === 'service') return this.services.command(command)
    const { profile } = this.info
    const sessionId = 'sessionId' in command ? command.sessionId : undefined
    const selection = command.type === 'resume' ? ++this.selection : this.selection
    try {
      if (command.type === 'list') {
        if (await this.list()) this.update({ type: 'list', sessions: this.sessions })
        return
      }
      if (command.type === 'create') {
        if (command.globalAgent && !this.info.globalAgent) return
        const { session } = await relayRequest<{ session: SessionSummary }>(this.socket, sessionsPath, {
          method: 'POST', profile, body: { agent: 'ekko-agent', profile, ...(command.globalAgent && { source: 'global_agent' }) },
        })
        if (!this.available()) return
        if (!session?.id || session.profile !== profile) throw new Error('remote_unavailable')
        this.listVersion++
        this.sessions = [session, ...this.sessions.filter(s => s.id !== session.id)]
        this.update({ type: 'list', sessions: this.sessions, selected: session.id })
        return
      }
      const session = this.sessions.find(s => s.id === sessionId)
      if (!session || !sessionId) return
      const target = { session_id: sessionId, profile }
      if (command.type === 'resume') {
        this.pendingUpload = undefined
        this.attachments.clear()
        this.services.close('terminal')
        this.activeFile = undefined
        this.selected = sessionId
        this.resumed = false
        clearTimeout(this.pendingResume)
        this.global = session.source === 'global_agent'
        if (this.global && !this.globalId) {
          this.globalId = crypto.randomUUID()
          try { await this.emit('socket.open', { query: { profile }, stream: true }) }
          catch (error) { this.globalId = ''; throw error }
          if (selection !== this.selection) return
        }
        this.pendingResume = setTimeout(() => {
          if (this.available() && !this.resumed) this.update({ type: 'error', sessionId })
        }, 30000)
        await this.emit('socket.event', { event: 'resume', payload: target })
      } else if (this.resumed && sessionId === this.selected) {
        const active = () => this.available() && this.resumed && this.selection === selection
        const transfer = { socket: this.socket, sessionId, profile, workspace: session.workspace || '',
          limit: this.info.mediaLimit, active, progress: () => {} }
        if (command.type === 'attachment') {
          const name = this.attachments.get(command.path)
          if (!name) return
          try {
            const bytes = await downloadAttachment(transfer, command.path, name)
            if (active()) this.update({ type: 'attachment', sessionId, name, bytes })
          } catch (e) {
            if (active()) this.update({ type: 'attachment', sessionId, name, error: fileError(e) })
          }
          return
        }
        if (command.type === 'files') return this.fileCommand(command, session)
        if (command.type === 'respond' && command.id && typeof command.answer === 'string') {
          const answer = command.kind === 'approval'
            ? { approval_id: command.id, choice: command.answer }
            : { clarify_id: command.id, response: command.answer }
          if (command.kind === 'approval' && !['once', 'deny'].includes(command.answer)) return
          return await this.emit('socket.event', {
            event: command.kind === 'approval' ? 'approval.respond' : 'clarify.respond', payload: { ...target, ...answer },
          })
        }
        if (command.type === 'older' && Number.isSafeInteger(command.offset) && command.offset > 0) {
          const query = new URLSearchParams({ profile, offset: String(command.offset), limit: '150' })
          const page = await relayRequest<PaginatedSessionMessages>(this.socket,
            sessionsPath + '/conversations/' + encodeURIComponent(sessionId) + '/messages/paginated?' + query, { profile })
          if (!this.available() || selection !== this.selection) return
          if (page.session?.id !== sessionId || page.session.profile !== profile || !Array.isArray(page.messages)) {
            throw new Error('remote_unavailable')
          }
          this.rememberFiles(page.messages)
          this.update({ type: 'older', page })
        } else if (command.type === 'abort') {
          if (this.pendingUpload) {
            this.pendingUpload = undefined
            this.pendingRun = false
            return this.update({ type: 'uploadStopped', sessionId })
          }
          await this.emit('socket.event', { event: 'abort', payload: target })
        } else if (command.type === 'run' && !this.pendingRun && typeof command.input === 'string' && (command.input.trim() || command.attachment)) {
          this.pendingRun = true
          let file
          if (command.attachment) {
            const attachment = this.pendingUpload = command.attachment
            const uploading = () => active() && this.pendingUpload === attachment
            try {
              if (!this.info.files) throw new Error('permission_denied')
              file = await uploadAttachment({ ...transfer, active: uploading }, attachment)
              if (!uploading()) return
            } catch (error) {
              if (!uploading()) return
              this.pendingRun = false
              return this.update({ type: 'uploadStopped', sessionId, error: fileError(error) })
            } finally {
              if (this.pendingUpload === attachment) this.pendingUpload = undefined
            }
          }
          if (!active()) return
          const input = file ? [{ type: 'text', text: command.input }, file] : command.input
          const agent = session.agent && session.agent !== 'hermes' ? session.agent : undefined
          await this.emit('socket.event', { event: 'run', payload: {
            ...target, input, source: session.source,
            ...(this.global && { session_source: 'global_agent' }),
            ...(agent && { agent_id: agent, mode: session.agent_mode }),
            ...(session.model && { model: session.model, provider: session.provider, api_mode: session.api_mode }),
            ...(session.workspace && { workspace: session.workspace }),
          } })
        }
      }
    } catch {
      // A lost acknowledgement does not mean a write failed. Never replay it.
      if (this.available() && (!sessionId || (this.selected === sessionId && this.selection === selection))) {
        if (sessionId) this.resumed = false
        this.update({ type: 'error', sessionId })
      }
    }
  }
}

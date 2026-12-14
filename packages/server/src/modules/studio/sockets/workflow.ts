import { canAccessWorkflow, canAccessWorkflowRun } from '../services/workflow/node-profile'
import type { PendingWorkflowApprovals } from '../../../../../shared/pending-interactions'
import { AccountPendingInbox, isAccountPendingInbox } from './account-pending-inbox'
import { registerAppEventState, publishAppState, stateEvent } from '../services/webhooks/app-event-state'
import { bindLegacyAppEvents } from '../services/webhooks/legacy-app-events'
import { publishDomainEvent } from '../services/webhooks/domain-events'
import { publishPluginObservation } from '../services/plugins/event-source'
import type { Server, Socket } from 'socket.io'
import { authenticateUserToken, isAuthEnabled, type AuthenticatedUser } from '../public/auth'
import { listUserProfiles } from '../repositories/users-store'
import { getWorkflowRunWithEvidence, type WorkflowRunWithEvidenceRecord } from '../repositories/workflow-run-store'
import { logger } from '../public/logging'
import {
  getWorkflowManager,
  type WorkflowManager,
  type WorkflowRecord,
  type WorkflowRuntimeStatus,
} from '../services/workflow/manager'

const WORKFLOW_NAMESPACE = '/workflow'

interface WorkflowListRequest {
  profile?: string | null
}

export interface WorkflowSocketRuntimeStatus extends WorkflowRuntimeStatus {
  run: WorkflowRunWithEvidenceRecord | null
}

interface WorkflowStatusRequest {
  workflowId?: string | null
}

interface WorkflowSocketAck<T> {
  ok: boolean
  data?: T
  error?: string
}

type Ack<T> = (response: WorkflowSocketAck<T>) => void

function normalizeProfile(value: unknown): string | null {
  const profile = typeof value === 'string' ? value.trim() : ''
  return profile || null
}

function allowedProfileSet(user?: AuthenticatedUser): Set<string> | null {
  if (!user || user.role === 'super_admin') return null
  return new Set(listUserProfiles(user.id).map(profile => profile.profile_name))
}

function canAccessProfile(user: AuthenticatedUser | undefined, profile: string | null): boolean {
  const allowed = allowedProfileSet(user)
  return !allowed || allowed.has(profile || 'default')
}

function filterAllowedWorkflows(user: AuthenticatedUser | undefined, workflows: WorkflowRecord[]): WorkflowRecord[] {
  const allowed = allowedProfileSet(user)
  return workflows.filter(workflow => (!allowed || allowed.has(workflow.profile || 'default')) && canAccessWorkflow(user, workflow))
}

function safeAck<T>(ack: Ack<T> | undefined, response: WorkflowSocketAck<T>): void {
  if (typeof ack === 'function') ack(response)
}

export class WorkflowSocketServer {
  private readonly nsp: ReturnType<Server['of']>
  private readonly manager: WorkflowManager
  private readonly removeStatusListener: () => void
  private readonly removeAppState: () => void
  private readonly approvalInbox = new AccountPendingInbox<PendingWorkflowApprovals>()
  private readonly workflowsWithApprovals = new Set<string>()
  private readonly notifiedRuns = new Set<string>()
  private readonly observedRunTransitions = new Set<string>()

  constructor(io: Server, manager: WorkflowManager = getWorkflowManager()) {
    this.manager = manager
    this.nsp = io.of(WORKFLOW_NAMESPACE)
    this.removeAppState = registerAppEventState('workflow', (user, profile) => this.manager.listRuntimeStatuses()
      .filter(status => ['queued', 'running', 'pending_approval'].includes(status.status)
        && (this.manager.get(status.workflowId)?.profile || 'default') === profile && this.canReadStatus(user, status))
      .map(status => this.appState(this.statusWithEvidence(status))))
    this.removeStatusListener = this.manager.onRuntimeStatus(status => this.emitRuntimeStatus(status))
  }

  init(): void {
    this.nsp.use(this.authMiddleware.bind(this))
    this.nsp.on('connection', this.onConnection.bind(this))
    logger.info('[workflow-socket] Socket.IO ready at /workflow')
  }

  close(): void {
    this.removeStatusListener()
    this.removeAppState()
  }

  private async authMiddleware(socket: Socket, next: (err?: Error) => void): Promise<void> {
    if (!await isAuthEnabled()) {
      next()
      return
    }

    const token = socket.handshake.auth?.token as string | undefined
    const user = await authenticateUserToken(token || '')
    if (!user) {
      next(new Error('Authentication failed'))
      return
    }

    const profile = normalizeProfile(socket.handshake.query?.profile)
    if (profile && !canAccessProfile(user, profile)) {
      next(new Error('Profile access denied'))
      return
    }

    socket.data.user = user
    next()
  }

  private onConnection(socket: Socket): void {
    if (isAccountPendingInbox(socket)) {
      this.approvalInbox.attach(socket, user => this.manager.listRuntimeStatuses().flatMap(status => {
        if (!status.pendingApprovals.length) return []
        const pending = this.approvalStatus(status)
        if (!pending || !this.canReadStatus(user, status)) return []
        this.workflowsWithApprovals.add(status.workflowId)
        return [pending]
      }))
      return
    }
    bindLegacyAppEvents(socket, 'workflow', event => {
      const user = socket.data.user as AuthenticatedUser | undefined
      return Boolean(user && canAccessProfile(user, event.profile))
    })
    socket.on('workflows.list', (request: WorkflowListRequest | Ack<{ workflows: WorkflowRecord[] }> | undefined, ack?: Ack<{ workflows: WorkflowRecord[] }>) => {
      const callback = typeof request === 'function' ? request : ack
      const payload = typeof request === 'function' ? {} : request || {}
      this.handleList(socket, payload, callback)
    })

    socket.on('workflow.status.subscribe', (request: WorkflowStatusRequest | Ack<{ statuses: WorkflowSocketRuntimeStatus[] }> | undefined, ack?: Ack<{ statuses: WorkflowSocketRuntimeStatus[] }>) => {
      const callback = typeof request === 'function' ? request : ack
      const payload = typeof request === 'function' ? {} : request || {}
      this.handleStatusSubscribe(socket, payload, callback)
    })

    socket.on('workflow.status.unsubscribe', (request: WorkflowStatusRequest | undefined, ack?: Ack<{ ok: true }>) => {
      this.handleStatusUnsubscribe(socket, request || {}, ack)
    })
  }

  private handleList(socket: Socket, request: WorkflowListRequest, ack?: Ack<{ workflows: WorkflowRecord[] }>): void {
    const user = socket.data.user as AuthenticatedUser | undefined
    const profile = normalizeProfile(request.profile)
    if (profile && !canAccessProfile(user, profile)) {
      safeAck(ack, { ok: false, error: `Profile "${profile}" is not available for this user` })
      return
    }

    const workflows = filterAllowedWorkflows(user, this.manager.list(profile))
    safeAck(ack, { ok: true, data: { workflows } })
  }

  private handleStatusSubscribe(socket: Socket, request: WorkflowStatusRequest, ack?: Ack<{ statuses: WorkflowSocketRuntimeStatus[] }>): void {
    const workflowId = typeof request.workflowId === 'string' ? request.workflowId.trim() : ''
    if (workflowId) {
      const workflow = this.manager.get(workflowId)
      const user = socket.data.user as AuthenticatedUser | undefined
      if (!workflow) {
        safeAck(ack, { ok: false, error: 'workflow not found' })
        return
      }
      if (!this.canReadStatus(user, this.manager.getRuntimeStatus(workflowId))) {
        safeAck(ack, { ok: false, error: `Profile "${workflow.profile}" is not available for this user` })
        return
      }

      try {
        const status = this.statusWithEvidence(this.manager.getRuntimeStatus(workflowId))
        void socket.join(this.workflowRoom(workflowId))
        safeAck(ack, { ok: true, data: { statuses: [status] } })
      } catch (err: any) {
        logger.error(err, '[workflow-socket] failed to load persisted execution evidence for workflow %s', workflowId)
        safeAck(ack, { ok: false, error: err?.message || 'workflow evidence read failed' })
      }
      return
    }

    const user = socket.data.user as AuthenticatedUser | undefined
    const workflows = filterAllowedWorkflows(user, this.manager.list())
    const workflowIds = new Set(workflows.map(workflow => workflow.id))
    for (const id of workflowIds) void socket.join(this.workflowRoom(id))
    try {
      const statuses = this.manager.listRuntimeStatuses()
        .filter(status => workflowIds.has(status.workflowId) && this.canReadStatus(user, status))
        .map(status => this.statusWithEvidence(status))
      safeAck(ack, { ok: true, data: { statuses } })
    } catch (err: any) {
      logger.error(err, '[workflow-socket] failed to load persisted execution evidence for workflow status subscription')
      safeAck(ack, { ok: false, error: err?.message || 'workflow evidence read failed' })
    }
  }

  private handleStatusUnsubscribe(socket: Socket, request: WorkflowStatusRequest, ack?: Ack<{ ok: true }>): void {
    const workflowId = typeof request.workflowId === 'string' ? request.workflowId.trim() : ''
    if (workflowId) void socket.leave(this.workflowRoom(workflowId))
    else {
      for (const room of socket.rooms) {
        if (room.startsWith('workflow:') && room.endsWith(':status')) void socket.leave(room)
      }
    }
    safeAck(ack, { ok: true, data: { ok: true } })
  }

  private canReadStatus(user: AuthenticatedUser | undefined, status: WorkflowRuntimeStatus, snapshot?: WorkflowSocketRuntimeStatus): boolean {
    const workflow = this.manager.get(status.workflowId)
    if (!workflow || !canAccessProfile(user, workflow.profile) || !canAccessWorkflow(user, workflow)) return false
    if (!status.runId) return true
    const run = snapshot?.run || getWorkflowRunWithEvidence(status.runId)
    return !!run && run.workflow_id === workflow.id && canAccessProfile(user, run.profile) && canAccessWorkflowRun(user, run)
  }

  private statusWithEvidence(status: WorkflowRuntimeStatus): WorkflowSocketRuntimeStatus {
    if (!status.runId) return { ...status, run: null }
    const run = getWorkflowRunWithEvidence(status.runId)
    if (!run) throw new Error(`workflow run ${status.runId} is unavailable while loading persisted evidence`)
    return { ...status, run }
  }

  private appState(snapshot: WorkflowSocketRuntimeStatus) {
    const profile = this.manager.get(snapshot.workflowId)?.profile || 'default'
    // Never put execution inputs, outputs, errors or credentials onto the notification stream.
    return stateEvent('workflow.run.updated', profile, { workflow_id: snapshot.workflowId, run_id: snapshot.runId || undefined },
      { state: { workflowId: snapshot.workflowId, runId: snapshot.runId, status: snapshot.status,
        startedAt: snapshot.startedAt, updatedAt: snapshot.updatedAt, pendingApprovals: snapshot.pendingApprovals,
        run: snapshot.run ? { id: snapshot.run.id, profile, status: snapshot.run.status,
          node_sessions: snapshot.run.node_sessions.map(node => ({ session_id: node.session_id, profile: node.profile, status: node.status })) } : null } })
  }

  private approvalStatus(status: WorkflowRuntimeStatus): PendingWorkflowApprovals | undefined {
    const workflow = this.manager.get(status.workflowId)
    if (!workflow) return
    return {
      workflowId: workflow.id, title: workflow.name, profile: workflow.profile || 'default',
      runId: status.runId, pendingApprovals: status.pendingApprovals,
    }
  }

  private emitRuntimeStatus(status: WorkflowRuntimeStatus): void {
    // Also follow workflows created after the Studio shell connected.
    if (status.pendingApprovals.length || this.workflowsWithApprovals.delete(status.workflowId)) {
      if (status.pendingApprovals.length) this.workflowsWithApprovals.add(status.workflowId)
      const pending = this.approvalStatus(status)
      if (pending) this.approvalInbox.publish(pending, user => this.canReadStatus(user, status))
    }
    try {
      const snapshot = this.statusWithEvidence(status)
      publishAppState(this.appState(snapshot))
      if (status.runId && snapshot.run?.status === status.status && ['running', 'canceled'].includes(status.status)) {
        const key = `${status.runId}:${status.status}`
        if (!this.observedRunTransitions.has(key)) {
          this.observedRunTransitions.add(key)
          if (this.observedRunTransitions.size > 2000) this.observedRunTransitions.delete(this.observedRunTransitions.values().next().value!)
          const event = this.appState(snapshot)
          publishPluginObservation(status.status === 'running' ? 'workflow.run.started' : 'workflow.run.stopped',
            event.profile, 'workflow', event.subject, event.payload)
        }
      }
      // Grants and the definition can change after room subscription. Check the frozen run too.
      for (const id of this.nsp.adapter?.rooms.get(this.workflowRoom(status.workflowId)) || []) {
        const socket = this.nsp.sockets.get(id)
        if (socket && this.canReadStatus(socket.data.user, status, snapshot)) socket.emit('workflow.status.updated', snapshot)
      }
      if (!status.runId || !snapshot.run || !['completed', 'failed'].includes(status.status)
        || snapshot.run.status !== status.status || this.notifiedRuns.has(status.runId)) return
      const workflow = this.manager.get(status.workflowId)
      if (!workflow) return
      this.notifiedRuns.add(status.runId)
      if (this.notifiedRuns.size > 2000) this.notifiedRuns.delete(this.notifiedRuns.values().next().value!)
      publishDomainEvent(status.status === 'failed' ? 'workflow.run.failed' : 'workflow.run.completed', workflow.profile || 'default', { workflow_id: status.workflowId, run_id: status.runId }, { title: workflow.name.slice(0,120), preview: '' })
    } catch (err: any) {
      logger.error(err, '[workflow-socket] failed to load persisted execution evidence for workflow %s', status.workflowId)
      // Never broadcast evidence errors or identifiers to a stale subscription.
      for (const id of this.nsp.adapter?.rooms.get(this.workflowRoom(status.workflowId)) || []) {
        const socket = this.nsp.sockets.get(id)
        if (!socket) continue
        try {
          if (this.canReadStatus(socket.data.user, status)) socket.emit('workflow.status.error', {
            workflowId: status.workflowId, runId: status.runId, error: 'workflow evidence read failed',
          })
        } catch { /* fail closed if authorization evidence is unavailable */ }
      }
    }
  }

  private workflowRoom(workflowId: string): string {
    return `workflow:${workflowId}:status`
  }
}

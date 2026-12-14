import type { AuthenticatedUser } from '../../public/auth'
import { listProfileNames } from '../../public/profile-config'
import { findUserById, listUserProfiles } from '../../repositories/users-store'
import { getWorkflowRunForSession, type WorkflowRunRecord, type WorkflowRunNodeSessionRecord } from '../../repositories/workflow-run-store'
import type { WorkflowRecord } from '../../repositories/workflow-store'

type Actor = Pick<AuthenticatedUser, 'id'> | undefined
type NodeData = { agent?: unknown; pluginAction?: unknown; hermesProfile?: unknown }
type Run = Pick<WorkflowRunRecord, 'profile' | 'user_id' | 'snapshot_nodes'> & {
  node_sessions?: Pick<WorkflowRunNodeSessionRecord, 'profile'>[]
}

// data.profile used to be an inert, sometimes persisted canvas hint. Never promote it.
export function hermesProfileOverride(data: NodeData): string | undefined {
  const value = data.hermesProfile
  if (value == null) return
  if (typeof value !== 'string') throw new Error('workflow hermesProfile must be a string')
  const name = value.trim()
  if (!name) return
  if (data.pluginAction || (typeof data.agent === 'string' && data.agent.trim() && data.agent.trim() !== 'hermes')) {
    throw new Error('Only Hermes workflow nodes can select a Profile')
  }
  return name
}

export function workflowNodeProfile(node: { data: NodeData }, inherited: string): string {
  return hermesProfileOverride(node.data) || inherited
}

function overrides(nodes: unknown[] = []): Set<string> {
  const names = new Set<string>()
  for (const node of nodes) {
    const data = (node as { data?: NodeData } | null)?.data
    const name = data && hermesProfileOverride(data)
    if (name) names.add(name)
  }
  return names
}

function permitted(actor: Actor, names: Set<string>, ownerId?: number | null): boolean {
  if (!actor || (ownerId != null && ownerId !== actor.id)) return false
  // Re-read the account and grants even for long-lived sockets, jobs and approvals.
  const account = findUserById(actor.id)
  if (account?.status !== 'active') return false
  if (account.role !== 'super_admin') {
    const allowed = new Set(listUserProfiles(account.id).map(item => item.profile_name))
    for (const name of names) if (!allowed.has(name)) return false
  }
  const existing = new Set(listProfileNames())
  for (const name of names) if (!existing.has(name)) return false
  return true
}

function forbidden(): never {
  throw Object.assign(new Error('Workflow Profile access denied or Profile unavailable'), { status: 403 })
}

// Return a server-derived owner only for definitions that opt into node identities.
export function workflowProfileOwner(actor: Actor, profile: string, nodes: unknown[]): number | null {
  const names = overrides(nodes)
  if (!names.size) return null
  if (!actor || !permitted(actor, names.add(profile))) forbidden()
  return actor.id
}

export function canAccessWorkflow(actor: Actor, workflow: WorkflowRecord): boolean {
  const names = overrides(workflow.nodes)
  if (!names.size) return true // standard root Profile guard still applies
  return workflow.profile_owner_id != null && permitted(actor, names.add(workflow.profile), workflow.profile_owner_id)
}

export function assertWorkflowProfiles(actor: Actor, workflow: WorkflowRecord): void {
  if (!canAccessWorkflow(actor, workflow)) forbidden()
}

export function canAccessWorkflowRun(actor: Actor, run: Run): boolean {
  const names = overrides(run.snapshot_nodes)
  for (const node of run.node_sessions || []) if (node.profile !== run.profile) names.add(node.profile)
  if (!names.size) return true
  return run.user_id != null && permitted(actor, names.add(run.profile), run.user_id)
}

export function assertWorkflowRunProfiles(actor: Actor, run: Run): void {
  if (!canAccessWorkflowRun(actor, run)) forbidden()
}

export function canAccessWorkflowSession(actor: Actor, session: { id: string; source?: string | null; profile?: string | null; studio_user_id?: string | null }): boolean {
  if (session.source !== 'workflow') return true
  const run = getWorkflowRunForSession(session.id, session.profile || 'default')
  // Newly attributed sessions must never become public if their run link is missing.
  return run ? canAccessWorkflowRun(actor, run) : session.studio_user_id == null
}

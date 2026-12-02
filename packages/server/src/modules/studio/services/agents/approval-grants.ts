import { createHash } from 'node:crypto'

export type ApprovalChoice = 'once' | 'session' | 'always' | 'deny'

export interface ToolApproval {
  title: string
  description: string
  command?: string
  signal?: AbortSignal
  operation?: unknown
  allowOnce?: boolean
  allowAlways?: boolean
}

interface Scope {
  ownerUserId?: number
  profile: string
  sessionId: string
  agentId: string
  workspaceDir: string
  mode: string
}

// The process keeps only digests. Eviction prompts again on the next request.
const grants = new Set<string>()
const maxGrants = 8192

export function approvalGrantKey(scope: Scope, operation: unknown): string | undefined {
  if (operation == null || !scope.sessionId) return undefined
  const material = JSON.stringify([scope.ownerUserId, scope.profile, scope.sessionId, scope.agentId, scope.workspaceDir, scope.mode, operation])
  return createHash('sha256').update(material).digest('hex')
}

export function hasApprovalGrant(key?: string): boolean {
  return !!key && grants.has(key)
}

export function rememberApprovalGrant(key: string): void {
  grants.add(key)
  if (grants.size > maxGrants) grants.delete(grants.values().next().value!)
}

export function approvalChoices(input: ToolApproval, key?: string): ApprovalChoice[] {
  const choices: ApprovalChoice[] = []
  if (input.allowOnce !== false) {
    choices.push('once')
    if (key) choices.push('session')
  }
  if (input.allowAlways) choices.push('always')
  return [...choices, 'deny']
}

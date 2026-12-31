import type { MemoryService } from '../../../../../ekko-agent/src/memory/service'
import type { MemoryRuntimeIdentity } from '../../../../../ekko-agent/src/memory/types'
import type { AgentRuntimeRunInput, AgentRuntimeRunResult, AgentRuntimeContextEstimate, AgentRuntimeBoundaryInterruptRequest, AgentRuntimeBoundaryInterruptResult } from '../../../../../ekko-agent/src/runtime/types'
import type { AgentMessage, AgentToolDefinition, ModelRequest, ModelResponse } from '../../../../../ekko-agent/src/model/types'
import type { PersonSelection, PersonTaskOrigin } from '../contracts/person'
import type { ContentBlock, SteeringOutcome } from '../contracts/runs/session'
import type { AuthenticatedUser } from '../middleware/auth'

export interface PersonModelCall {
  purpose?: 'task_title'
  workspace?: string
  selection: PersonSelection
  messages: AgentMessage[]
  systemPrompt: string
  tools: Array<AgentToolDefinition & { execute(input: Record<string, unknown>, origin?: PersonTaskOrigin): Promise<unknown> }>
  maxSteps: number
  contextTokens: number
  compression?: { enabled: boolean; threshold: number }
  reasoningEffort?: ModelRequest['reasoningEffort']
  signal: AbortSignal
  beforeRequest?: () => void
  onEvent?: (event: unknown) => void
  onUsage?: (response: ModelResponse) => void
  onSummaryUsage?: (response: ModelResponse) => void
  summaryCache?: { get(key: string): string | undefined; set(key: string, summary: string): void }
  onPrepared?: (request: ModelRequest) => void
}
export interface PersonChatAgentOptions extends Pick<PersonModelCall, 'selection' | 'tools' | 'systemPrompt' | 'maxSteps' | 'contextTokens' | 'compression' | 'beforeRequest' | 'summaryCache' | 'onSummaryUsage'> {
  taskWaitState?: () => Array<{ executionId: string; ready: boolean }>
  returnExecutionId?: string
  acceptanceReturnId?: string
  stage?: import('../contracts/person-stage').PersonStageContext
  workspace: string
  memory?: { service: MemoryService; identity: MemoryRuntimeIdentity }
  loadHistory?: (query: string) => AgentMessage[]
  captureMemoryRequest?: () => PersonTaskOrigin['memoryRequest']
  returnMemoryInput?: () => AgentRuntimeRunInput['memoryInput']
}
export interface PersonResultDelivery {
  user: AuthenticatedUser
  origin: PersonTaskOrigin
  executionId: string
  taskId: string
  title: string
  status: string
  stopRequested?: boolean
  output: string
  error: string
  /** User adjustment bound to one execution, including on its linked review callback. */
  manualFollowup?: { executionId: string; input: import('../contracts/runs/session').ContentBlock[] }
  acceptance?: Record<string, unknown>
  returnExpectation?: string
  flow?: { index: number; total: number; stopped: boolean; completed: boolean; next_session_id: string | null }
}
/** Short-lived offer for one input and one live native turn. Never persisted. */
export type PersonSafeInsertion = { runId: string } & (
  | { kind: 'steering'; send(settle: (outcome: SteeringOutcome) => boolean): void }
  | { kind: 'boundary'; request(): Promise<{ status: string; phase?: string }> }
)
export interface PersonInsertionInput {
  sessionId: string
  expectedRunId: string
  expectedRunMarker?: string
  queueId: string
  input: ContentBlock[]
  selection: PersonSelection
}
export interface PersonRuntimePort {
  createDefaultWorkspace?(profile: string, sessionId: string): string
  deliver(input: PersonResultDelivery & { claimId: string }): Promise<void>
  deliverStage?(input: { user: AuthenticatedUser; context: import('../contracts/person-stage').PersonStageContext; sessionId: string; input: string }): Promise<void>
  chatAgent?(input: PersonChatAgentOptions): {
    sessionWorkspaceDirectory(sessionId: string): string
    requestBoundaryInterrupt(request: AgentRuntimeBoundaryInterruptRequest): AgentRuntimeBoundaryInterruptResult
    estimateContext(input: AgentRuntimeRunInput): Promise<AgentRuntimeContextEstimate>
    run(input: AgentRuntimeRunInput): Promise<AgentRuntimeRunResult>
  }
  modelConfig(profile: string): Promise<{ default: string; default_provider: string; groups: Array<{
    provider: string; label?: string; models: string[]; api_mode?: string; api_mode_by_model?: Record<string, string | null>
    model_meta?: Record<string, { alias?: string; disabled?: boolean; reasoning?: boolean; reasoning_efforts?: string[] }>
  }> }>
  model(input: PersonModelCall): Promise<string>
  nativeModels(runtime: string, identity: { userId: number; profile: string }, selection?: Pick<PersonSelection, 'model' | 'reasoningEffort'>): Promise<{ status: string; models: Array<{ id: string; name: string; isDefault?: boolean; reasoningEffort?: string; reasoningEfforts?: string[] }> }>
  execute(input: { purpose?: 'development' | 'verification'; waitForTermination?: boolean; user: AuthenticatedUser; selection: PersonSelection; sessionId: string; workspace: string; taskTimeoutMinutes: number; prompt: string | import('../contracts/runs/session').ContentBlock[]; displayInput?: string | import('../contracts/runs/session').ContentBlock[]; signal: AbortSignal; onEvent(event: string, payload: Record<string, unknown>): void }): Promise<{ ok: boolean; output?: string; error?: string; interrupted?: boolean; stop_reason?: string }>
  interruptForInsertion?(sessionId: string, expectedRunId: string, expectedRunMarker?: string): Promise<{ status: string; phase?: string }>
  safeInsertion?(input: PersonInsertionInput): PersonSafeInsertion | undefined
  answer(sessionId: string, id: string, response: string, approval: boolean): Promise<boolean>
  stop(sessionId: string): Promise<void>
}
let port: PersonRuntimePort | undefined
export function configurePersonRuntime(value: PersonRuntimePort) { port = value }
export function personRuntime(): PersonRuntimePort {
  if (!port) throw Object.assign(new Error('Person runtime is unavailable'), { status: 503 })
  return port
}

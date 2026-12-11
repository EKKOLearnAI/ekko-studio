import type { QueuedRun } from './types'

/** Commands, attachments and background work retain their original delivery semantics. */
export function currentTurnText(item: QueuedRun, activeAgent?: string): string | undefined {
  if (item.displayInput === null || item.displayRole === 'command' || item.goalContinuation ||
      item.autonomous || item.backgroundDelegationId || item.personDelivery || item.personStageDelivery ||
      item.oneShotModel || item.commandPassthrough) return
  if (item.groupRoomId || item.workflowId || item.instructions || item.groupSystemPrompt) return
  const target = item.codingAgentId || item.agentId
  const aliases: Record<string, string> = { 'ekko-agent': 'ekko', claude: 'claude-code', hermes: 'bridge' }
  if (target && activeAgent && (aliases[target] || target) !== activeAgent) return
  const input = item.input
  const text = typeof input === 'string' ? input
    : Array.isArray(input) && input.every(block => block?.type === 'text') ? input.map(block => block.text).join('\n') : ''
  return text.trim() && !text.trimStart().startsWith('/') ? text : undefined
}

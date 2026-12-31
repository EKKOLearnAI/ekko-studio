import type { PersonFlow, PersonTaskCard } from '@/api/person'
import type { MessageSelectionRow } from '../chat/message-selection'

export type PersonFlowMessageRow = MessageSelectionRow & { flow?: PersonFlow; task?: PersonTaskCard }

/** Cards are display rows; they never enter model context or message deletion groups. */
export function personFlowMessageRows(rows: MessageSelectionRow[], flows: PersonFlow[], hasMoreBefore: boolean, tasks: PersonTaskCard[] = []): PersonFlowMessageRow[] {
  const first = rows.find(row => row.messages.length)?.messages[0]?.timestamp ?? 0
  const byId = new Map<string, { timestamp: number; row: PersonFlowMessageRow }>()
  for (const flow of flows) {
    const id = `person-flow:${flow.id}`
    byId.set(id, { timestamp: flow.timeline_at ?? flow.updated_at ?? flow.created_at ?? 0, row: { id, messages: [], flow } })
  }
  for (const task of tasks) {
    const id = `person-task:${task.id}`
    byId.set(id, { timestamp: task.created_at, row: { id, messages: [], task } })
  }
  const cards = [...byId.values()]
    .filter(card => !hasMoreBefore || card.timestamp >= first)
    .sort((a,b) => a.timestamp - b.timestamp || a.row.id.localeCompare(b.row.id))
  const result: PersonFlowMessageRow[] = []
  let index = 0
  for (const row of rows) {
    while (index < cards.length && cards[index].timestamp < (row.messages[0]?.timestamp ?? 0)) result.push(cards[index++].row)
    result.push(row)
  }
  while (index < cards.length) result.push(cards[index++].row)
  return result
}

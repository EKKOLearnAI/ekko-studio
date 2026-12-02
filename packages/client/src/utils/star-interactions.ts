import { recordStarCompletion } from './star-invitation'
import type { RunEvent } from '@/api/studio/chat'

// Never infer the sender from the selected session. Another window, an API client or a background
// worker can run in the very same session. Only a terminal carrying our submitted queue ID qualifies.
const submitted = new Map<string, number>()
const keyFor = (session: string, queue: string) => JSON.stringify([session, queue])

export function trackStarSubmission(session: string, queue: string) {
  // Lost terminal events need not keep a tab's memory growing forever.
  if (submitted.size >= 256) submitted.delete(submitted.keys().next().value!)
  submitted.set(keyFor(session, queue), Date.now())
}

export function observeStarTerminal(event: RunEvent & {
  replayed?: boolean; restored?: boolean; background_snapshot?: boolean; aborted?: boolean
  waiting_for_tasks?: boolean; boundary_interrupt?: boolean; finish_reason?: string
}) {
  if (!event.session_id || !event.queue_id || event.replayed || event.restored || event.background_snapshot) return
  const key = keyFor(event.session_id, event.queue_id)
  const started = submitted.get(key)
  if (started === undefined) return
  submitted.delete(key)
  if (event.event !== 'run.completed' || event.error || event.autonomous || event.delegation_id || event.aborted
    || event.interrupted || event.boundary_interrupt || event.waiting_for_tasks || event.stop_reason
    || (event.finish_reason && event.finish_reason !== 'stop')
    || typeof event.output !== 'string' || !event.output.trim()) return
  return recordStarCompletion(key, started)
}

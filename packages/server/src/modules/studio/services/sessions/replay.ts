import { getLatestSessionReplay as readLatestSessionReplay } from '../../repositories/session-replay-store'

export function getLatestSessionReplay(sessionId: string) {
  return readLatestSessionReplay(sessionId)
}

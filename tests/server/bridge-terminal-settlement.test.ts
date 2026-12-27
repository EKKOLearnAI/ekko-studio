import { expect, it } from 'vitest'
import { shouldProcessBridgeTerminalChunk } from '../../packages/server/src/modules/studio/services/chat-run/handle-bridge-run'

it('settles a terminal chunk even when the transient working flag was cleared', () => {
  // The run-marker check happens before this predicate. A terminal chunk that
  // belongs to the current run must not be discarded because `isWorking` was
  // cleared by a racing resume or cleanup path.
  expect(shouldProcessBridgeTerminalChunk({ done: true })).toBe(true)
})

it('does not settle a non-terminal chunk', () => {
  expect(shouldProcessBridgeTerminalChunk({ done: false })).toBe(false)
})

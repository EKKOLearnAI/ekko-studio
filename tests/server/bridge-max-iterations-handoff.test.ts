import { describe, expect, it } from 'vitest'
import { bridgeTerminalError } from '../../packages/server/src/modules/studio/services/chat-run/handle-bridge-run'

const answer = 'Here is the report so far: three of the five checks pass.'

describe('bridgeTerminalError on a max-iterations handoff', () => {
  it('keeps a run that hit the iteration budget with a final answer', () => {
    expect(bridgeTerminalError({
      status: 'complete',
      result: {
        completed: false,
        failed: false,
        turn_exit_reason: 'max_iterations_reached(90/90)',
        final_response: answer,
      },
    })).toBeNull()
  })

  it('still fails a run that hit the budget without a final answer', () => {
    expect(bridgeTerminalError({
      status: 'complete',
      result: { completed: false, failed: false, turn_exit_reason: 'max_iterations_reached(90/90)', final_response: '' },
    })).toBe('Agent reported failure')
  })

  it('still fails an incomplete run that stopped for another reason', () => {
    expect(bridgeTerminalError({
      status: 'complete',
      result: { completed: false, failed: false, turn_exit_reason: 'interrupted', final_response: answer },
    })).toBe(answer)
  })

  it('still fails a handoff that also reports an error or failed', () => {
    expect(bridgeTerminalError({
      status: 'complete',
      result: {
        completed: false,
        failed: false,
        turn_exit_reason: 'max_iterations_reached(90/90)',
        final_response: answer,
        error: 'Provider returned 503',
      },
    })).toBe('Provider returned 503')
    expect(bridgeTerminalError({
      status: 'complete',
      result: { completed: false, failed: true, turn_exit_reason: 'max_iterations_reached(90/90)', final_response: answer },
    })).toBe(answer)
  })

  it('still fails a bridge error status', () => {
    expect(bridgeTerminalError({
      status: 'error',
      error: 'bridge crashed',
      result: { completed: false, failed: false, turn_exit_reason: 'max_iterations_reached(90/90)', final_response: answer },
    })).toBe('bridge crashed')
  })
})

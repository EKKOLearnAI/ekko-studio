import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { eligibleOnEntry, recordStarUsage, reminderDelay, showStarInvitation, snoozeStarInvitation } from '../../packages/client/src/utils/star-invitation'
import { observeStarTerminal, trackStarSubmission } from '../../packages/client/src/utils/star-interactions'

const start = Date.UTC(2026, 0, 1)
const cache = new Map<string, string>()
beforeEach(() => {
  cache.clear()
  vi.useFakeTimers()
  vi.setSystemTime(start)
  vi.stubGlobal('localStorage', { getItem: (key: string) => cache.get(key) ?? null,
    setItem: (key: string, value: string) => cache.set(key, value) })
  vi.stubGlobal('navigator', { locks: { request: (_key: string, callback: () => unknown) => callback() } })
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

function terminal(queue: string, extra = {}) {
  return observeStarTerminal({ event: 'run.completed', session_id: 'chat', queue_id: queue, output: 'Done', ...extra })
}
async function success(queue: string) {
  trackStarSubmission('chat', queue)
  await terminal(queue)
}
async function qualify() {
  await recordStarUsage('2026-1-1')
  await recordStarUsage('2026-1-2')
  for (const key of ['1', '2', '3']) await success(key)
}
it('requires distinct usage dates and three distinct matched local successes', async () => {
  await recordStarUsage('2026-1-1')
  await recordStarUsage('2026-1-1')
  await success('1')
  await success('1')
  await success('2')
  for (const flags of [{ event: 'run.failed' }, { event: 'abort.completed' }, { output: '' },
    { interrupted: true }, { stop_reason: 'waiting_for_tasks' }, { stop_reason: 'max_steps' },
    { finish_reason: 'length' }, { autonomous: true }, { delegation_id: 'worker' }, { error: 'failure' },
    { replayed: true }, { restored: true }, { session_id: 'other' }, { queue_id: undefined }]) {
    trackStarSubmission('chat', 'unconfirmed')
    await terminal('unconfirmed', flags)
  }
  await terminal('peer')
  expect(eligibleOnEntry()).toBe(false)
  await recordStarUsage('2026-1-2')
  expect(eligibleOnEntry()).toBe(false)
  await success('3')
  expect(eligibleOnEntry()).toBe(true)
})
it('three completions in one calendar day still require another day of use', async () => {
  await recordStarUsage('2026-1-1')
  for (const key of ['1', '2', '3']) await success(key)
  await recordStarUsage('2026-1-1')
  expect(eligibleOnEntry()).toBe(false)
})
it('rechecks quiet and defaults to permanently closed before rendering', async () => {
  await qualify()
  const show = vi.fn()
  await showStarInvitation(() => false, show)
  expect(show).not.toHaveBeenCalled()
  await showStarInvitation(() => true, show)
  expect(show).toHaveBeenCalledExactlyOnceWith(true)
  vi.setSystemTime(start + 100 * reminderDelay)
  await success('4')
  await showStarInvitation(() => true, show)
  expect(show).toHaveBeenCalledTimes(1)
})
it('requires an explicit snooze, a new task completing after 30 days, and caps the second offer', async () => {
  await qualify()
  const show = vi.fn()
  await showStarInvitation(() => true, show)
  await snoozeStarInvitation()
  vi.setSystemTime(start + reminderDelay - 1)
  await success('early')
  vi.setSystemTime(start + reminderDelay)
  expect(eligibleOnEntry()).toBe(false)
  await success('fresh')
  expect(eligibleOnEntry()).toBe(true)
  await showStarInvitation(() => true, show)
  await snoozeStarInvitation()
  vi.setSystemTime(start + reminderDelay * 2)
  await success('another')
  await showStarInvitation(() => true, show)
  expect(show.mock.calls).toEqual([[true], [false]])
})
it('stays silent with unreadable, unwritable or uncoordinated storage', async () => {
  await qualify()
  const show = vi.fn()
  vi.stubGlobal('navigator', {})
  await showStarInvitation(() => true, show)
  vi.stubGlobal('navigator', { locks: { request: (_: string, run: () => void) => run() } })
  vi.stubGlobal('localStorage', { getItem: () => [...cache.values()][0], setItem: () => { throw Error('quota') } })
  await showStarInvitation(() => true, show)
  vi.stubGlobal('localStorage', { getItem: () => '{' })
  expect(eligibleOnEntry()).toBe(false)
  expect(show).not.toHaveBeenCalled()
})

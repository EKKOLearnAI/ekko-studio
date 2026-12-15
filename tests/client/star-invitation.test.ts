import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { remainingStarInvitationDelay, showStarInvitationOnce } from '../../packages/client/src/utils/star-invitation'

const key = 'studio.star-invitation.v1'
const halfHour = 30 * 60_000
const show = vi.fn()
const yes = () => true

function memoryStorage() {
  const items = new Map<string, string>()
  return { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => items.set(key, value) }
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage())
  vi.stubGlobal('sessionStorage', memoryStorage())
  vi.stubGlobal('navigator', { locks: { request: (_: string, run: () => void) => run() } })
  show.mockClear()
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('counts from launch and keeps the deadline when the window reloads', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(2_000_000)
  const elapsed = vi.spyOn(performance, 'now').mockReturnValue(1_000)
  expect(remainingStarInvitationDelay()).toBe(halfHour - 1_000)
  now.mockReturnValue(2_060_000)
  elapsed.mockReturnValue(0)
  expect(remainingStarInvitationDelay()).toBe(halfHour - 61_000)
  now.mockReturnValue(4_000_000)
  expect(remainingStarInvitationDelay()).toBe(0)
})

it.each([null, { firstDay: '2026-1-1', shown: 0, turns: ['a'] }])('shows a new or previously unseen invitation once', async state => {
  if (state) localStorage.setItem(key, JSON.stringify(state))
  await showStarInvitationOnce(() => false, show)
  expect(show).not.toHaveBeenCalled()
  await showStarInvitationOnce(yes, show)
  await showStarInvitationOnce(yes, show)
  expect(show).toHaveBeenCalledTimes(1)
  expect(JSON.parse(localStorage.getItem(key)!).shown).toBe(1)
})

it.each([{ shown: 1 }, { shown: 1, snoozedAt: 1, newTask: true }, { shown: 2 }])('honors previous displays including snoozes', async state => {
  localStorage.setItem(key, JSON.stringify(state))
  await showStarInvitationOnce(yes, show)
  expect(show).not.toHaveBeenCalled()
})

it('only shows if the one-time marker can be persisted', async () => {
  vi.stubGlobal('localStorage', { ...memoryStorage(), setItem: () => { throw Error('quota') } })
  await showStarInvitationOnce(yes, show)
  expect(show).not.toHaveBeenCalled()
})

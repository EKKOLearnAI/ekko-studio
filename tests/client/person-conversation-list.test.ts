import { afterEach, expect, it, vi } from 'vitest'
import { createConversationList } from '@/components/hermes/person/conversation-list'
import type { SessionSummary } from '@/api/studio/sessions'

function page(ids: string[], next_offset: number | null = null) {
  return { sessions: ids.map(id => ({ id } as SessionSummary)), next_offset }
}
function setup() {
  let current = page(['a', 'b'], 2)
  const calls: Array<{ offset: number; signal: AbortSignal; resolve: (value: typeof current) => void; reject: (error: Error) => void }> = []
  const list = createConversationList({
    current: () => current,
    read: (offset, signal) => new Promise((resolve, reject) => { calls.push({ offset, signal, resolve, reject }) }),
    apply: value => { current = value },
  })
  return { ...list, calls, current: () => current }
}
afterEach(() => { vi.useRealTimers() })

it('publishes a completed read and coalesces each burst into one fresh pass', async () => {
  const { load, calls, current } = setup()
  const first = load()
  const burst = Array.from({ length: 20 }, () => load('update'))
  expect(calls).toHaveLength(1)
  calls[0].resolve(page(['c']))
  await first
  expect(current()).toEqual(page(['c']))
  expect(calls).toHaveLength(2)
  const later = load('update')
  calls[1].resolve(page(['d']))
  await Promise.all(burst)
  expect(current()).toEqual(page(['d']))
  calls[2].resolve(page(['e']))
  await later
  expect(current()).toEqual(page(['e']))
  expect(calls).toHaveLength(3)
})

it('waits for a post-mutation refresh and ignores late replies from an invalidated read', async () => {
  const { load, calls, current } = setup()
  const stale = load('update')
  const changed = load()
  expect(calls[0].signal.aborted).toBe(true)
  await vi.waitFor(() => expect(calls).toHaveLength(2))
  calls[1].resolve(page(['renamed']))
  await Promise.all([stale, changed])
  calls[0].resolve(page(['old']))
  await Promise.resolve()
  expect(current()).toEqual(page(['renamed']))
})

it('shares load-more clicks and preserves all visible pages across a queued refresh', async () => {
  const { load, calls, current } = setup()
  const more = load('more')
  expect(load('more')).toBe(more)
  const refresh = load('update')
  calls[0].resolve(page(['c', 'd'], 4))
  await more
  calls[1].resolve(page(['b', 'a'], 2))
  await Promise.resolve()
  expect(current()).toEqual(page(['a', 'b', 'c', 'd'], 4))
  calls[2].resolve(page(['d', 'e'], 4))
  await refresh
  expect(current()).toEqual(page(['b', 'a', 'd', 'e'], 4))
  expect(calls.map(c => c.offset)).toEqual([2, 0, 2])
})

it('combines a pending page and refresh, keeping the last complete list if a page fails', async () => {
  const { load, calls, current } = setup()
  const first = load()
  const more = load('more')
  const update = load('update')
  calls[0].resolve(page(['b', 'c'], 2))
  await first
  calls[1].resolve(page(['x', 'y'], 2))
  await Promise.resolve()
  calls[2].reject(new Error('page failed'))
  await expect(Promise.all([more, update])).rejects.toThrow('page failed')
  expect(current()).toEqual(page(['b', 'c'], 2))
  const retry = load('more')
  calls[3].resolve(page(['d']))
  await retry
  expect(current()).toEqual(page(['b', 'c', 'd']))
})

it('aborts a stalled request, drains the queued update and discards a late result', async () => {
  vi.useFakeTimers()
  const { load, calls, current } = setup()
  const timeout = expect(load()).rejects.toMatchObject({ name: 'TimeoutError' })
  const next = load('update')
  await vi.advanceTimersByTimeAsync(15_000)
  await timeout
  expect(calls[0].signal.aborted).toBe(true)
  calls[1].resolve(page(['latest']))
  await next
  calls[0].resolve(page(['late']))
  await Promise.resolve()
  expect(current()).toEqual(page(['latest']))
  expect(vi.getTimerCount()).toBe(0)
})

it('does not publish, paginate or restart pending work after unmount', async () => {
  const { load, calls, current, dispose } = setup()
  const reads = [load(), load('update')]
  dispose()
  await Promise.all(reads)
  calls[0].resolve(page(['old'], 1))
  await Promise.resolve()
  expect(calls[0].signal.aborted).toBe(true)
  expect(calls).toHaveLength(1)
  expect(current()).toEqual(page(['a', 'b'], 2))
})

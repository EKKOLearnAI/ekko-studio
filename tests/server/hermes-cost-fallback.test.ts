import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { USAGE_SCHEMA } from '../../packages/server/src/modules/studio/infrastructure/database/schemas'
import { getLocalUsageStats, getUnpricedHermesUsageSessions } from '../../packages/server/src/modules/studio/repositories/usage-store'
import { applyHermesCostFallbacks } from '../../packages/server/src/modules/studio/services/usage/hermes-cost-fallback'

let db: DatabaseSync
vi.mock('../../packages/server/src/modules/studio/infrastructure/database', () => ({
  isSqliteAvailable: () => true, getDb: () => db,
}))
vi.mock('../../packages/server/src/modules/studio/public/logging', () => ({ logger: {} }))

const today = { startMs: 1000, endMs: 2000, date: '1970-01-01' }
const bill = { session_id: 's', date: today.date, cost: 0.02, source: 'reported' as const }
beforeEach(() => {
  db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE session_usage (' + Object.entries(USAGE_SCHEMA).map(([k, v]) => k + ' ' + v).join(',') + ')')
})
afterEach(() => db.close())

function add(cost: number | null, at = 1500, account = '1') {
  db.prepare(`INSERT INTO session_usage (session_id, source, agent, account_id, created_at, cost_usd, cost_source, api_calls)
    VALUES ('s', 'hermes', 'hermes', ?, ?, ?, ?, 1)`).run(account, at, cost, cost == null ? 'unknown' : 'estimated')
}

function totals(cost: number) {
  const local = getLocalUsageStats('default', 1, { today })
  const candidates = getUnpricedHermesUsageSessions('default', 1, { today })
  applyHermesCostFallbacks(local, candidates, [{ ...bill, cost }, { ...bill, cost }])
  return local
}

it('counts only the gap to the session bill once and keeps unpriced calls unknown', () => {
  add(0.003)
  add(null)
  const stats = totals(0.02)
  expect(stats.cost).toBeCloseTo(0.02, 8)
  expect(stats.by_day[0].cost).toBeCloseTo(0.02, 8)
  expect(stats.total_api_calls).toBe(2)
  expect(stats.cost_coverage).toEqual({ estimated: 1, unknown: 1, reported: 0 })
  expect(stats.by_day[0].cost_coverage).toEqual(stats.cost_coverage)
  expect(getLocalUsageStats('default', 1, { today }).cost).toBe(0.003)
})

it('never lowers the known subtotal or supplements a fully priced session', () => {
  add(0.03)
  add(0)
  expect(totals(0.05).cost).toBe(0.03)
  add(null)
  for (const amount of [0, 0.02, 0.03, NaN]) expect(totals(amount).cost).toBe(0.03)
})

it('distinguishes a known zero from a wholly unpriced session', () => {
  add(null)
  expect(totals(0.02).cost_coverage).toEqual({ estimated: 0, unknown: 0, reported: 1 })
  add(0)
  expect(totals(0.02)).toMatchObject({ cost: 0.02, cost_coverage: { estimated: 1, unknown: 1 } })
})

it('excludes sessions crossing the period or the selected account', () => {
  add(null)
  add(0.003, 1500, '2')
  expect(getUnpricedHermesUsageSessions('default', 1, { today, account: '1' })).toEqual([])
  add(null, 999)
  expect(totals(0.02).cost).toBe(0.003)
})

it('keeps session bills out of filtered model and external totals', () => {
  add(null)
  add(0.003)
  expect(getUnpricedHermesUsageSessions('default', 1, { today, model: 'demo' })).toEqual([])
  expect(getUnpricedHermesUsageSessions('default', 1, { today, origin: 'external' })).toEqual([])
  db.exec("UPDATE session_usage SET source = 'ekko_agent' WHERE cost_usd IS NOT NULL")
  expect(totals(0.02).cost).toBe(0.003)
})

it('subtracts known costs across days without assigning a price to a missing call', () => {
  const now = Date.now()
  const first = now - 86_400_000
  add(0.003, first)
  add(0.005, now)
  add(null, now)
  const local = getLocalUsageStats('default', 3)
  const date = new Date(first).toISOString().slice(0, 10)
  applyHermesCostFallbacks(local, getUnpricedHermesUsageSessions('default', 3), [{ ...bill, date }])
  expect(local.cost).toBeCloseTo(0.02, 8)
  expect(local.by_day[0].cost).toBeCloseTo(0.015, 8)
  expect(local.by_day[1]).toMatchObject({ cost: 0.005, cost_coverage: { unknown: 1 } })
})

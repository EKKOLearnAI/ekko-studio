import type { LocalUsageStats } from '../../contracts/runs/usage'
import type { HermesCostCandidate } from '../../repositories/usage-store'
import { emptyCostCoverage } from './usage-cost'

export function applyHermesCostFallbacks(
  local: LocalUsageStats,
  candidates: HermesCostCandidate[],
  fallbacks: Array<{ session_id: string; date: string; cost: number; source: 'reported' | 'estimated' }> = [],
): void {
  const remaining = new Map(candidates.map(row => [row.sessionId, row]))
  for (const fallback of fallbacks) {
    const candidate = remaining.get(fallback.session_id)
    if (!candidate || !Number.isFinite(fallback.cost) || fallback.cost < 0) continue
    remaining.delete(fallback.session_id)
    // SUM is null only for a wholly unpriced day. A priced zero still counts.
    // A cumulative bill can raise the subtotal, but cannot price individual
    // missing calls. Keep mixed coverage partial and leave the ledger alone.
    const mixed = candidate.days.some(day => day.knownCost != null)
    const known = candidate.days.reduce((sum, day) => sum + (day.knownCost ?? 0), 0)
    const supplement = fallback.cost - known
    if (mixed && supplement <= 0) continue
    local.cost += supplement
    let day = local.by_day.find(row => row.date === fallback.date)
    if (!day) {
      day = { date: fallback.date, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, sessions: 0, errors: 0, cost: 0 }
      local.by_day.push(day)
    }
    day.cost += supplement
    if (mixed) continue
    local.cost_coverage ??= emptyCostCoverage()
    local.cost_coverage.unknown = Math.max(0, local.cost_coverage.unknown - candidate.days.reduce((sum, day) => sum + day.entries, 0))
    local.cost_coverage[fallback.source]++
    day.cost_coverage ??= emptyCostCoverage()
    day.cost_coverage[fallback.source]++
    // A session-level bill cannot identify each day's charge in a multi-day session.
    if (candidate.days.length === 1 && candidate.days[0].date === fallback.date) {
      day.cost_coverage.unknown = Math.max(0, day.cost_coverage.unknown - candidate.days[0].entries)
    }
  }
}

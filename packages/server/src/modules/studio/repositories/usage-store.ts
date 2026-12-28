import { isSqliteAvailable, getDb, jsonSet, jsonGet, jsonGetAll, jsonDelete } from '../infrastructure/database'
import { randomUUID } from 'crypto'
import { USAGE_TABLE as TABLE, RUN_USAGE_TABLE } from '../infrastructure/database/schemas'
import { refreshCompletedRunUsage } from './run-usage-store'
import { getSessionUsageAccount, getSessionUsageAccounts, usageAccountExpression } from './usage-accounts'
import { finiteCost, emptyCostCoverage, type UsageCost, type UsagePriceSnapshot } from '../services/usage/usage-cost'
import type {
  LocalUsageStats,
  UsageStatsAgentRow,
  UsageStatsDailyRow,
  UsageStatsModelRow,
  UsageStatsFilters,
} from '../contracts/runs/usage'

export type {
  LocalUsageStats,
  UsageStatsAgentRow,
  UsageStatsDailyRow,
  UsageStatsModelRow,
} from '../contracts/runs/usage'

export interface UsageRecord {
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  reasoning_tokens: number
  model: string
  profile: string
  created_at: number
}

function hasUpdatedAtColumn(): boolean {
  const db = getDb()
  if (!db) return false
  try {
    const rows = db.prepare(`PRAGMA table_info("${TABLE}")`).all() as unknown
    return Array.isArray(rows) && rows.some((row: any) => row?.name === 'updated_at')
  } catch {
    return false
  }
}

export type UsageRowRef = { id: number } | { id: string; sessionId: string }

export function updateUsage(
  sessionId: string,
  data: {
    origin?: 'internal' | 'external'
    accountId?: string
    modelApiKeyId?: string
    runId?: string
    parentRunId?: string
    createdAt?: number
    apiDuration?: number
    source?: string
    agent?: string
    usageScope?: 'model_call' | 'run'
    purpose?: string
    apiCalls?: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    reasoningTokens?: number
    model?: string
    provider?: string
    profile?: string
    isEstimated?: boolean
    costUsd?: number
    costSource?: 'reported' | 'estimated'
    costPricing?: UsagePriceSnapshot
  },
): UsageRowRef | undefined {
  const cacheReadTokens = data.cacheReadTokens ?? 0
  const cacheWriteTokens = data.cacheWriteTokens ?? 0
  const reasoningTokens = data.reasoningTokens ?? 0
  const now = typeof data.createdAt === 'number' && Number.isSafeInteger(data.createdAt) && data.createdAt > 0
    ? data.createdAt : Date.now()
  const model = data.model || ''
  const provider = data.provider || ''
  const profile = data.profile || 'default'
  const account = data.accountId ?? getSessionUsageAccount(sessionId, profile) ?? null
  const costUsd = finiteCost(data.costUsd) ?? null
  const costSource = costUsd == null ? 'unknown' : data.costSource || 'reported'
  const costPricing = costUsd == null || !data.costPricing ? null : JSON.stringify(data.costPricing)
  if (isSqliteAvailable()) {
    const db = getDb()!
    const columns = [
      'session_id',
      'account_id',
      'origin',
      'run_id',
      'parent_run_id',
      'api_duration',
      'source',
      'agent',
      'usage_scope',
      'purpose',
      'api_calls',
      'input_tokens',
      'output_tokens',
      'cache_read_tokens',
      'cache_write_tokens',
      'reasoning_tokens',
      'model',
      'provider',
      'profile',
      'is_estimated',
      'created_at',
      'cost_usd',
      'cost_source',
      'cost_pricing',
    ]
    const values = columns.map(() => '?')
    const params = [
      sessionId,
      account,
      data.origin || 'internal',
      data.runId || '',
      data.parentRunId || '',
      typeof data.apiDuration === 'number' && Number.isFinite(data.apiDuration) && data.apiDuration > 0 ? data.apiDuration : null,
      data.source || '',
      data.agent || '',
      data.usageScope || 'run',
      data.purpose || '',
      data.apiCalls ?? 0,
      data.inputTokens,
      data.outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      model,
      provider,
      profile,
      data.isEstimated ? 1 : 0,
      now,
      costUsd,
      costSource,
      costPricing,
    ]
    if (data.modelApiKeyId) {
      columns.push('model_api_key_id')
      values.push('?')
      params.push(data.modelApiKeyId)
      // Replace only our provisional request, once. Ordinary usage records
      // remain immutable and continue to use the existing deduplication index.
      const settled = db.prepare(`UPDATE ${TABLE} SET ${columns.map(column => `${column} = ?`).join(', ')}, model_api_pending = 0
        WHERE model_api_key_id = ? AND account_id = ? AND run_id = ? AND source = 'model_api' AND model_api_pending = 1 RETURNING id`)
        .get(...params, data.modelApiKeyId, account, data.runId || '') as { id: number } | undefined
      if (settled) return { id: Number(settled.id) }
    }
    if (hasUpdatedAtColumn()) {
      columns.push('updated_at')
      values.push('?')
      params.push(Date.now())
    }
    const result = db.prepare(
      `INSERT OR IGNORE INTO ${TABLE} (${columns.join(', ')}) VALUES (${values.join(', ')})`,
    ).run(...params)
    if (result?.changes && data.parentRunId) refreshCompletedRunUsage(sessionId, data.parentRunId)
    return result?.changes ? { id: Number(result.lastInsertRowid) } : undefined
  } else {
    const id = randomUUID()
    jsonSet(TABLE, data.origin === 'external' ? `external:${data.runId || id}` : sessionId, {
      id,
      origin: data.origin || 'internal',
      account_id: account,
      ...(data.modelApiKeyId ? { model_api_key_id: data.modelApiKeyId } : {}),
      run_id: data.runId || '',
      parent_run_id: data.parentRunId || '',
      api_duration: data.apiDuration ?? null,
      source: data.source || '',
      agent: data.agent || '',
      usage_scope: data.usageScope || 'run',
      purpose: data.purpose || '',
      api_calls: data.apiCalls ?? 0,
      input_tokens: data.inputTokens,
      output_tokens: data.outputTokens,
      cache_read_tokens: cacheReadTokens,
      cache_write_tokens: cacheWriteTokens,
      reasoning_tokens: reasoningTokens,
      model,
      provider,
      profile,
      is_estimated: data.isEstimated ? 1 : 0,
      created_at: now,
      cost_usd: costUsd,
      cost_source: costSource,
      cost_pricing: costPricing,
    })
    return { id, sessionId: data.origin === 'external' ? `external:${data.runId || id}` : sessionId }
  }
}

/** Enrich only the inserted record, without changing its tokens, timestamp, or an existing price. */
export function fillMissingUsageCost(row: UsageRowRef, cost: UsageCost): void {
  const amount = finiteCost(cost.costUsd)
  if (amount === undefined) return
  const pricing = cost.costPricing ? JSON.stringify(cost.costPricing) : null
  if (!('sessionId' in row)) {
    const db = getDb()
    const result = db?.prepare(`UPDATE ${TABLE} SET cost_usd = ?, cost_source = ?, cost_pricing = ? WHERE id = ? AND cost_usd IS NULL`)
      .run(amount, cost.costSource, pricing, row.id)
    if (result?.changes) {
      const usage = db!.prepare(`SELECT session_id, parent_run_id FROM ${TABLE} WHERE id = ?`).get(row.id) as
        { session_id: string; parent_run_id: string } | undefined
      if (usage?.parent_run_id) refreshCompletedRunUsage(usage.session_id, usage.parent_run_id)
    }
  } else {
    const saved = jsonGet(TABLE, row.sessionId)
    if (saved?.id === row.id && saved.cost_usd == null) {
      jsonSet(TABLE, row.sessionId, { ...saved, cost_usd: amount, cost_source: cost.costSource, cost_pricing: pricing })
    }
  }
}

export function getRecordedUsageTotals(sessionId: string, source: string): {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  apiCalls: number
} {
  if (!isSqliteAvailable()) {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      apiCalls: 0,
    }
  }
  const row = getDb()!.prepare(`
    SELECT
      COALESCE(SUM(input_tokens), 0) AS input_tokens,
      COALESCE(SUM(output_tokens), 0) AS output_tokens,
      COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
      COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
      COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
      COALESCE(SUM(api_calls), 0) AS api_calls
    FROM ${TABLE}
    WHERE session_id = ? AND source = ?
  `).get(sessionId, source) as any
  return {
    inputTokens: Number(row?.input_tokens || 0),
    outputTokens: Number(row?.output_tokens || 0),
    cacheReadTokens: Number(row?.cache_read_tokens || 0),
    cacheWriteTokens: Number(row?.cache_write_tokens || 0),
    reasoningTokens: Number(row?.reasoning_tokens || 0),
    apiCalls: Number(row?.api_calls || 0),
  }
}

export function getUsage(sessionId: string, source?: string): UsageRecord | undefined {
  if (isSqliteAvailable()) {
    return getDb()!.prepare(
      `SELECT session_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, model, profile, created_at FROM ${TABLE} WHERE session_id = ?${source ? ' AND source = ?' : ''} ORDER BY id DESC LIMIT 1`,
    ).get(...(source ? [sessionId, source] : [sessionId])) as UsageRecord | undefined
  }
  const row = jsonGet(TABLE, sessionId)
  if (!row || (source && row.source !== source)) return undefined
  return {
    input_tokens: row.input_tokens ?? 0,
    output_tokens: row.output_tokens ?? 0,
    cache_read_tokens: row.cache_read_tokens ?? 0,
    cache_write_tokens: row.cache_write_tokens ?? 0,
    reasoning_tokens: row.reasoning_tokens ?? 0,
    model: row.model ?? '',
    profile: row.profile ?? 'default',
    created_at: row.created_at ?? 0,
  }
}

type SessionTokenTotals = Pick<UsageRecord,
  'input_tokens' | 'output_tokens' | 'cache_read_tokens' | 'cache_write_tokens' | 'reasoning_tokens'>

export function getRecordedSessionTokensBatch(sessionIds: string[], source: string): Record<string, SessionTokenTotals> {
  if (!sessionIds.length || !isSqliteAvailable()) return {}
  const placeholders = sessionIds.map(() => '?').join(',')
  const rows = getDb()!.prepare(`
    SELECT session_id, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
      SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens,
      SUM(reasoning_tokens) AS reasoning_tokens
    FROM ${TABLE} WHERE source = ? AND session_id IN (${placeholders}) GROUP BY session_id
  `).all(source, ...sessionIds) as unknown as Array<SessionTokenTotals & { session_id: string }>
  return Object.fromEntries(rows.map(({ session_id, ...usage }) => [session_id, usage]))
}

export function getUsageBatch(sessionIds: string[]): Record<string, UsageRecord> {
  if (sessionIds.length === 0) return {}
  if (isSqliteAvailable()) {
    const db = getDb()!
    const placeholders = sessionIds.map(() => '?').join(',')
    const rows = db.prepare(
      `SELECT session_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, model, profile, created_at
       FROM ${TABLE}
       WHERE id IN (SELECT MAX(id) FROM ${TABLE} WHERE session_id IN (${placeholders}) GROUP BY session_id)`,
    ).all(...sessionIds) as unknown as Array<UsageRecord & { session_id: string }>
    const map: Record<string, UsageRecord> = {}
    for (const r of rows) {
      map[r.session_id] = {
        input_tokens: r.input_tokens,
        output_tokens: r.output_tokens,
        cache_read_tokens: r.cache_read_tokens,
        cache_write_tokens: r.cache_write_tokens,
        reasoning_tokens: r.reasoning_tokens,
        model: r.model,
        profile: r.profile,
        created_at: r.created_at,
      }
    }
    return map
  }
  const all = jsonGetAll(TABLE)
  const map: Record<string, UsageRecord> = {}
  for (const id of sessionIds) {
    const row = all[id]
    if (row) {
      map[id] = {
        input_tokens: row.input_tokens ?? 0,
        output_tokens: row.output_tokens ?? 0,
        cache_read_tokens: row.cache_read_tokens ?? 0,
        cache_write_tokens: row.cache_write_tokens ?? 0,
        reasoning_tokens: row.reasoning_tokens ?? 0,
        model: row.model ?? '',
        profile: row.profile ?? 'default',
        created_at: row.created_at ?? 0,
      }
    }
  }
  return map
}

export function deleteUsage(sessionId: string): void {
  if (isSqliteAvailable()) {
    getDb()!.prepare(`DELETE FROM ${TABLE} WHERE session_id = ?`).run(sessionId)
    getDb()!.prepare(`DELETE FROM ${RUN_USAGE_TABLE} WHERE session_id = ?`).run(sessionId)
  } else {
    jsonDelete(TABLE, sessionId)
  }
}

// --- Aggregation for stats endpoint ---

// Classify Person's own calls, including historical main/summary/coordinator rows.
// Worker sessions keep their execution agent; the raw runtime ledger stays intact.
const statsAgentExpression = `CASE WHEN origin = 'internal' AND source = 'ekko_agent'
  AND (session_id LIKE 'person-main-%' OR session_id LIKE 'person:%')
  THEN 'zhezhe' ELSE COALESCE(NULLIF(TRIM(agent), ''), 'unknown') END`

export function getRecordedUsageSessionIds(profile?: string): string[] {
  if (isSqliteAvailable()) {
    const filters = profile ? ' WHERE profile = ?' : ''
    const params = profile ? [profile] : []
    const rows = getDb()!.prepare(
      `SELECT DISTINCT session_id FROM ${TABLE}${filters}`,
    ).all(...params) as unknown as Array<{ session_id: string }>
    return rows.map(row => String(row.session_id || '')).filter(Boolean)
  }
  return Object.entries(jsonGetAll(TABLE))
    .filter(([, row]) => row.origin !== 'external')
    .filter(([, row]) => !profile || (row.profile || 'default') === profile)
    .map(([sessionId]) => sessionId)
    .filter(Boolean)
}

export function getLocalUsageStats(profile?: string, days = 30, selection: UsageStatsFilters = {}): LocalUsageStats {
  const empty: LocalUsageStats = {
    input_tokens: 0, output_tokens: 0, cache_read_tokens: 0,
    cache_write_tokens: 0, reasoning_tokens: 0, sessions: 0,
    by_model: [], by_agent: [], by_day: [], cost: 0, cost_coverage: emptyCostCoverage(), total_api_calls: 0,
  }
  if (!isSqliteAvailable()) return empty

  const db = getDb()!
  const safeDays = Math.max(1, Math.floor(Number.isFinite(days) ? days : 30))
  const cutoffMs = selection.today?.startMs ?? Date.now() - safeDays * 24 * 60 * 60 * 1000
  const filters: string[] = [selection.today ? 'created_at >= ?' : 'created_at > ?']
  const params: any[] = [cutoffMs]
  if (selection.today) {
    filters.push('created_at <= ?')
    params.push(selection.today.endMs)
  }
  if (profile) {
    filters.unshift('profile = ?')
    params.unshift(profile)
  }
  filters.push('origin = ?')
  params.push(selection.origin || 'internal')
  // Options remain scoped to the period/profile, rather than shrinking with each selection.
  const baseWhere = `WHERE ${filters.join(' AND ')}`
  const optionRows = db.prepare(`SELECT DISTINCT
    COALESCE(NULLIF(TRIM(model), ''), 'unknown') AS model,
    ${statsAgentExpression} AS agent
    FROM ${TABLE} ${baseWhere}`).all(...params) as Array<{ model: string; agent: string }>
  if (selection.model) {
    filters.push("COALESCE(NULLIF(TRIM(model), ''), 'unknown') = ?")
    params.push(selection.model)
  }
  if (selection.agent) {
    filters.push(`${statsAgentExpression} = ?`)
    params.push(selection.agent)
  }
  if (selection.account) {
    filters.push(`${usageAccountExpression} = ?`)
    params.push(JSON.stringify(selection.sessionAccounts ?? getSessionUsageAccounts(profile)), selection.account)
  }
  const whereClause = `WHERE ${filters.join(' AND ')}`

  const totals = db.prepare(`
    SELECT COALESCE(SUM(input_tokens),0) as input_tokens,
      COALESCE(SUM(output_tokens),0) as output_tokens,
      COALESCE(SUM(cache_read_tokens),0) as cache_read_tokens,
      COALESCE(SUM(cache_write_tokens),0) as cache_write_tokens,
      COALESCE(SUM(reasoning_tokens),0) as reasoning_tokens,
      COALESCE(SUM(api_calls),0) as total_api_calls,
      ${costSelect},
      COUNT(DISTINCT NULLIF(session_id, '')) as sessions
    FROM ${TABLE}
    ${whereClause}
  `).get(...params) as any

  const byModel = db.prepare(`
    SELECT model,
      COALESCE(SUM(input_tokens),0) as input_tokens,
      COALESCE(SUM(output_tokens),0) as output_tokens,
      COALESCE(SUM(cache_read_tokens),0) as cache_read_tokens,
      COALESCE(SUM(cache_write_tokens),0) as cache_write_tokens,
      COALESCE(SUM(reasoning_tokens),0) as reasoning_tokens,
      COUNT(DISTINCT NULLIF(session_id, '')) as sessions
    FROM ${TABLE}
    ${whereClause}
    GROUP BY model
    ORDER BY COALESCE(SUM(input_tokens),0) + COALESCE(SUM(output_tokens),0) DESC
  `).all(...params) as unknown as UsageStatsModelRow[]

  const byAgent = db.prepare(`
    SELECT ${statsAgentExpression} AS agent,
      COALESCE(SUM(input_tokens),0) as input_tokens,
      COALESCE(SUM(output_tokens),0) as output_tokens,
      COALESCE(SUM(cache_read_tokens),0) as cache_read_tokens,
      COALESCE(SUM(cache_write_tokens),0) as cache_write_tokens,
      COALESCE(SUM(reasoning_tokens),0) as reasoning_tokens,
      COUNT(DISTINCT NULLIF(session_id, '')) as sessions
    FROM ${TABLE}
    ${whereClause}
    GROUP BY ${statsAgentExpression}
    ORDER BY COALESCE(SUM(input_tokens),0) + COALESCE(SUM(output_tokens),0) DESC
  `).all(...params) as unknown as UsageStatsAgentRow[]

  const byDay = db.prepare(`
    SELECT ${selection.today ? '?' : "DATE(created_at / 1000, 'unixepoch')"} as date,
      ${costSelect},
      COALESCE(SUM(input_tokens),0) as input_tokens,
      COALESCE(SUM(output_tokens),0) as output_tokens,
      COALESCE(SUM(cache_read_tokens),0) as cache_read_tokens,
      COALESCE(SUM(cache_write_tokens),0) as cache_write_tokens,
      COUNT(DISTINCT NULLIF(session_id, '')) as sessions
    FROM ${TABLE}
    ${whereClause}
    GROUP BY date
    ORDER BY date
  `).all(...(selection.today ? [selection.today.date] : []), ...params) as unknown as Array<UsageStatsDailyRow & CostTotals>

  return {
    filter_options: {
      models: [...new Set(optionRows.map(row => row.model))].sort(),
      agents: [...new Set(optionRows.map(row => row.agent))].sort(),
    },
    input_tokens: totals.input_tokens,
    output_tokens: totals.output_tokens,
    cache_read_tokens: totals.cache_read_tokens,
    cache_write_tokens: totals.cache_write_tokens,
    reasoning_tokens: totals.reasoning_tokens,
    sessions: totals.sessions,
    by_model: byModel,
    by_agent: byAgent,
    by_day: byDay.map(({ cost_reported, cost_estimated, cost_unknown, ...d }) => ({ ...d, errors: 0, cost: d.cost || 0, cost_coverage: coverage({ cost_reported, cost_estimated, cost_unknown }) })),
    cost: totals.cost || 0,
    cost_coverage: coverage(totals),
    total_api_calls: totals.total_api_calls,
  }
}

type CostTotals = { cost_reported?: number; cost_estimated?: number; cost_unknown?: number }
const costSelect = `COALESCE(SUM(cost_usd), 0) AS cost,
  COALESCE(SUM(CASE WHEN cost_usd IS NOT NULL AND cost_source <> 'estimated' THEN 1 ELSE 0 END), 0) AS cost_reported,
  COALESCE(SUM(CASE WHEN cost_usd IS NOT NULL AND cost_source = 'estimated' THEN 1 ELSE 0 END), 0) AS cost_estimated,
  COALESCE(SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END), 0) AS cost_unknown`

function coverage(row: CostTotals) {
  return { reported: row.cost_reported || 0, estimated: row.cost_estimated || 0, unknown: row.cost_unknown || 0 }
}

export interface HermesCostCandidate {
  sessionId: string
  days: Array<{ date: string; entries: number; knownCost: number | null }>
}

/** A session bill is usable only when the entire session belongs to the selected period and account. */
export function getUnpricedHermesUsageSessions(profile: string, days: number, selection: UsageStatsFilters = {}): HermesCostCandidate[] {
  if (!isSqliteAvailable() || selection.origin === 'external' || selection.model || (selection.agent && selection.agent !== 'hermes')) return []
  const cutoff = selection.today?.startMs ?? Date.now() - days * 86_400_000
  const accountClause = selection.account ? `AND SUM(CASE WHEN ${usageAccountExpression} <> ? THEN 1 ELSE 0 END) = 0` : ''
  const accountParams = selection.account
    ? [JSON.stringify(selection.sessionAccounts ?? getSessionUsageAccounts(profile)), selection.account] : []
  const rows = getDb()!.prepare(`SELECT session_id, ${selection.today ? '?' : "DATE(created_at / 1000, 'unixepoch')"} AS date,
      COUNT(*) AS entries, SUM(cost_usd) AS knownCost
    FROM ${TABLE} WHERE profile = ? AND source = 'hermes' AND session_id IN (
      SELECT session_id FROM ${TABLE} WHERE profile = ? GROUP BY session_id
      HAVING MIN(created_at) ${selection.today ? '>=' : '>'} ? ${selection.today ? 'AND MAX(created_at) <= ?' : ''}
        AND COUNT(cost_usd) < COUNT(*)
        AND SUM(CASE WHEN source <> 'hermes' OR origin <> 'internal' THEN 1 ELSE 0 END) = 0
        ${accountClause}
    ) GROUP BY session_id, date`).all(...(selection.today ? [selection.today.date] : []), profile, profile, cutoff,
      ...(selection.today ? [selection.today.endMs] : []), ...accountParams) as Array<{ session_id: string; date: string; entries: number; knownCost: number | null }>
  const sessions = new Map<string, HermesCostCandidate['days']>()
  for (const row of rows) {
    const days = sessions.get(row.session_id) || []
    days.push({ date: row.date, entries: row.entries, knownCost: row.knownCost })
    sessions.set(row.session_id, days)
  }
  return [...sessions].map(([sessionId, days]) => ({ sessionId, days }))
}

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { commandExecution } from '../../../studio/public/windows-command'
import { AgentTelemetryCache, telemetryExpiresAt } from '../../../studio/public/agent-telemetry-cache'
import { accountRpc, withCopilotAccountRpc } from './account-cli'
import { promisify } from 'node:util'
import type { AntigravityUsage } from '../antigravity/usage'
import type { CodingAgentRuntime } from '../../../studio/contracts/agents/runtime'
import type {
  CodingAgentQuotaStatus,
  CodingAgentQuotaWindow,
  CodingAgentTelemetryEntry,
} from '../../contracts/telemetry'
import {
  formatPlanLabel,
  kimiQuotaBaseUrl,
  readCodingAgentCredential,
  type AccountDiscoveryOptions,
  type DetectedCodingAgentCredential,
} from './account-discovery'

const execFileAsync = promisify(execFile)

const QUOTA_FRESH_TTL_MS = 60_000
const FETCH_TIMEOUT_MS = 12_000
const CLAUDE_USAGE_TIMEOUT_MS = 25_000
const GROK_USAGE_TIMEOUT_MS = 10_000

const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
const CODE_ASSIST_PROD = 'https://cloudcode-pa.googleapis.com'
const CODE_ASSIST_DAILY = 'https://daily-cloudcode-pa.googleapis.com'
const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage'

interface QuotaCacheEntry {
  identity: string
  quota: CodingAgentQuotaStatus
  fetchedAt: number
  validUntil?: number
  account?: CodingAgentTelemetryEntry['account']
}

type QuotaHistory = { last?: QuotaCacheEntry; rejectedAccessHash?: string }
const quotaCache = new Map<CodingAgentRuntime, QuotaHistory>()
const telemetryCache = new AgentTelemetryCache<CodingAgentTelemetryEntry>()

function quotaHistory(id: CodingAgentRuntime): QuotaHistory {
  let history = quotaCache.get(id)
  if (!history) {
    history = {}
    quotaCache.set(id, history)
  }
  return history
}

export interface QuotaFetchDependencies {
  fetchImpl?: typeof fetch
  antigravityUsage?: () => Promise<AntigravityUsage>
  runClaudeUsage?: (command: string, env: NodeJS.ProcessEnv) => Promise<string>
  runGrokUsage?: (command: string, env: NodeJS.ProcessEnv) => Promise<string>
  now?: () => Date
}

function quotaNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return undefined
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : undefined
}

function countPercent(limit: unknown, used: unknown, remaining?: unknown): number | undefined {
  const total = quotaNumber(limit)
  if (!total) return undefined
  const consumed = quotaNumber(used)
  if (consumed !== undefined) return clampPercent(consumed / total * 100)
  const left = quotaNumber(remaining)
  if (left !== undefined) return clampPercent((1 - left / total) * 100)
}

function durationLabel(seconds: number): string {
  if (seconds % 86400 === 0) return `${seconds / 86400}d`
  if (seconds % 3600 === 0) return `${seconds / 3600}h`
  if (seconds % 60 === 0) return `${seconds / 60}m`
  return `${seconds}s`
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10))
}

function stripAnsi(input: string): string {
  // eslint-disable-next-line no-control-regex
  return input.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
}

function toIsoFromUnixSeconds(value: unknown, resetAfterSeconds?: unknown, now = new Date()): string | undefined {
  const epoch = Number(value)
  if (Number.isFinite(epoch) && epoch > 1_000_000_000) {
    return new Date(epoch * 1000).toISOString()
  }
  const delta = Number(resetAfterSeconds)
  if (Number.isFinite(delta) && delta > 0) {
    return new Date(now.getTime() + delta * 1000).toISOString()
  }
  return undefined
}

function parseIsoDate(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value > 1_000_000_000_000 ? value : value * 1000
    return new Date(ms).toISOString()
  }
  if (typeof value !== 'string' || !value.trim()) return undefined
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString()
}

export function parseCodexUsagePayload(data: any, now = new Date()): CodingAgentQuotaStatus {
  const checkedAt = now.toISOString()
  if (!data || typeof data !== 'object') {
    return { supported: true, windows: [], checkedAt, error: 'Empty Codex usage response' }
  }

  const windows: CodingAgentQuotaWindow[] = []
  for (const id of ['primary', 'secondary'] as const) {
    const win = data.rate_limit?.[`${id}_window`]
    const used = quotaNumber(win?.used_percent)
    if (used === undefined) continue
    const seconds = quotaNumber(win.limit_window_seconds)
    const label = seconds ? durationLabel(seconds) : (id === 'primary' ? 'Primary' : 'Secondary')
    windows.push({
      id, label, usedPercent: clampPercent(used),
      resetsAt: toIsoFromUnixSeconds(win.reset_at, win.reset_after_seconds, now),
    })
  }

  let balanceText: string | undefined
  const credits = data.credits
  if (credits && credits.has_credits && !credits.unlimited) {
    const parsed = quotaNumber(credits.balance)
    if (parsed !== undefined) {
      balanceText = `${Math.round(parsed * 100) / 100} credits`
    }
  }

  return {
    supported: true,
    windows,
    balanceText,
    plan: formatPlanLabel(data.plan_type),
    checkedAt,
  }
}

export function parseCopilotUsagePayload(data: any, now = new Date()): CodingAgentQuotaStatus {
  const checkedAt = now.toISOString()
  if (!data || typeof data !== 'object') {
    return { supported: true, windows: [], checkedAt, error: 'Empty Copilot usage response' }
  }

  const snapshots = data.quotaSnapshots || {}

  const windows: CodingAgentQuotaWindow[] = []
  const priorityKeys: Array<[string, string]> = [
    ['premium_interactions', 'Premium'],
    ['chat', 'Chat'],
    ['completions', 'Completions'],
  ]

  for (const [key, label] of priorityKeys) {
    const snap = snapshots[key]
    if (!snap || snap.isUnlimitedEntitlement) continue
    const { remainingPercentage, entitlementRequests, usedRequests } = snap
    const remaining = quotaNumber(remainingPercentage)
    const counts = countPercent(entitlementRequests, usedRequests)
    const usedPercent = remaining === undefined ? counts : clampPercent(100 - remaining)
    if (usedPercent === undefined) continue
    const displayText = counts !== undefined
      ? `${usedRequests} / ${entitlementRequests}` : undefined
    windows.push({
      id: key,
      label,
      usedPercent,
      resetsAt: parseIsoDate(snap.resetDate),
      displayText,
    })
  }

  return {
    supported: true,
    windows,
    checkedAt,
  }
}

export function parseClaudeUsageOutput(rawOutput: string, now = new Date()): CodingAgentQuotaStatus {
  const checkedAt = now.toISOString()
  const lines = stripAnsi(rawOutput)
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)

  const windows: CodingAgentQuotaWindow[] = []
  let activeLabel: { id: string; label: string } | null = null

  const labelForLine = (line: string): { id: string; label: string } | null => {
    const lower = line.toLowerCase()
    if (/current\s+session|5[- ]?hour|session\s+limit/i.test(lower)) return { id: 'session', label: '5h' }
    if (/current\s+week.*all\s+models|current\s+week$|weekly\s+limit|7[- ]?day/i.test(lower)) return { id: 'weekly', label: '7d' }
    if (/current\s+week.*sonnet/i.test(lower)) return { id: 'weekly-sonnet', label: 'Sonnet 7d' }
    if (/current\s+week.*opus/i.test(lower)) return { id: 'weekly-opus', label: 'Opus 7d' }
    return null
  }

  let extraUsageText: string | undefined
  let inExtraUsage = false
  for (const line of lines) {
    const detected = labelForLine(line)
    if (detected) {
      activeLabel = detected
      inExtraUsage = false
    } else if (/^extra\s+usage\b/i.test(line)) {
      activeLabel = null
      inExtraUsage = true
    }
    if (inExtraUsage || /\bspent\b/i.test(line)) {
      const pair = /([$€£¥]\s*[\d,.]+\s*\/\s*[$€£¥]\s*[\d,.]+)/.exec(line)
      if (pair) extraUsageText = pair[1].replace(/\s+/g, ' ')
      continue
    }

    const pctMatch = /(\d+(?:\.\d+)?)\s*%\s*(used|left|remaining)/i.exec(line)
    if (pctMatch && activeLabel) {
      const value = Number.parseFloat(pctMatch[1])
      const isLeft = /left|remaining/i.test(pctMatch[2])
      const usedPercent = clampPercent(isLeft ? 100 - value : value)
      if (!windows.some(win => win.id === activeLabel!.id)) {
        windows.push({
          id: activeLabel.id,
          label: activeLabel.label,
          usedPercent,
        })
      }
      continue
    }

    const resetMatch = /^resets?\s+(.+)$/i.exec(line)
    if (resetMatch && windows.length > 0) {
      const last = windows[windows.length - 1]
      if (!last.resetsAt) {
        const rawReset = resetMatch[1].trim()
        const parsed = Date.parse(rawReset)
        if (!Number.isNaN(parsed)) last.resetsAt = new Date(parsed).toISOString()
      }
    }
  }

  if (!windows.length && !extraUsageText) {
    const lowerAll = lines.join(' ').toLowerCase()
    if (/no\s+meters|no\s+usage\s+limits|usage-based/i.test(lowerAll)) {
      return { supported: true, windows: [], checkedAt }
    }
    const detail = lines.slice(-2).join(' ').slice(0, 140) || 'Unable to parse Claude usage'
    return { supported: true, windows: [], checkedAt, error: detail }
  }

  return {
    supported: true,
    windows,
    extraUsageText,
    checkedAt,
  }
}

export function parseAntigravityQuotaSummary(data: any, plan?: string, now = new Date()): CodingAgentQuotaStatus {
  const checkedAt = now.toISOString()
  const groups = Array.isArray(data?.groups) ? data.groups : []
  const windows: CodingAgentQuotaWindow[] = []

  for (let gIdx = 0; gIdx < groups.length; gIdx++) {
    const group = groups[gIdx]
    if (!group || typeof group !== 'object') continue
    const groupName = String(group.displayName || group.name || '').trim()
    const buckets = Array.isArray(group.buckets) ? group.buckets : []
    for (let bIdx = 0; bIdx < buckets.length; bIdx++) {
      const bucket = buckets[bIdx]
      if (!bucket || typeof bucket !== 'object' || bucket.disabled === true) continue
      const rawWin = String(bucket.window || '').trim().toLowerCase()
      const winLabel = rawWin === '5h'
        ? '5h'
        : rawWin === 'weekly'
          ? '7d'
          : String(bucket.displayName || bucket.window || bucket.bucketId || bucket.name || bucket.id || '').trim()
      if (!winLabel) continue
      const label = groupName && groupName !== winLabel ? `${groupName} · ${winLabel}` : winLabel
      const rem = quotaNumber(bucket.remainingFraction ?? bucket.remaining_fraction)
      if (rem === undefined || rem > 1) continue
      const usedPercent = clampPercent((1 - rem) * 100)
      windows.push({
        id: `agy-${gIdx}-${String(bucket.bucketId || bucket.id || bucket.window || bIdx)}`,
        label,
        usedPercent,
        resetsAt: parseIsoDate(bucket.resetTime ?? bucket.reset_time),
      })
    }
  }

  return {
    supported: true,
    windows,
    plan,
    checkedAt,
  }
}

export function parseAntigravityModelsQuota(data: any, plan?: string, now = new Date()): CodingAgentQuotaStatus {
  const checkedAt = now.toISOString()
  const models = data?.models && typeof data.models === 'object' ? data.models as Record<string, any> : {}
  const buckets = new Map<string, { label: string; minRemaining: number; resetsAt?: string }>()

  for (const [id, model] of Object.entries(models)) {
    if (!model || typeof model !== 'object' || model.disabled === true) continue
    if (id.startsWith('chat_') || id.startsWith('tab_')) continue
    const q = model.quotaInfo
    if (!q || typeof q !== 'object') continue
    const rem = quotaNumber(q.remainingFraction)
    if (rem === undefined || rem > 1) continue
    const isGemini = /gemini/i.test(id) || /MODEL_PROVIDER_GOOGLE/i.test(String(model.modelProvider || ''))
    const poolKey = isGemini ? 'gemini' : 'other'
    const poolLabel = isGemini ? 'Gemini' : 'Claude / GPT'
    const resetsAt = parseIsoDate(q.resetTime)
    const prev = buckets.get(poolKey)
    if (!prev || rem < prev.minRemaining) {
      buckets.set(poolKey, { label: poolLabel, minRemaining: rem, resetsAt })
    }
  }

  const windows: CodingAgentQuotaWindow[] = Array.from(buckets.entries()).map(([key, item]) => ({
    id: `agy-model-${key}`,
    label: item.label,
    usedPercent: clampPercent((1 - item.minRemaining) * 100),
    resetsAt: item.resetsAt,
  }))

  return {
    supported: true,
    windows,
    plan,
    checkedAt,
  }
}

export function parseZhipuPlanPayload(data: any, now = new Date()): CodingAgentQuotaStatus {
  const checkedAt = now.toISOString()
  if (!data || typeof data !== 'object') {
    return { supported: true, windows: [], checkedAt, error: 'Empty ZCode quota response' }
  }
  if (data.success === false || !data.data) {
    return { supported: true, windows: [], checkedAt, error: String(data.msg || 'No plan data returned') }
  }
  const limits = Array.isArray(data.data.limits) ? data.data.limits : []
  const windows: CodingAgentQuotaWindow[] = []
  for (let i = 0; i < limits.length; i++) {
    const item = limits[i]
    if (!item || typeof item !== 'object') continue
    const pct = quotaNumber(item.percentage)
    if (pct === undefined) continue
    const type = String(item.type || '').toUpperCase()
    const unit = Number(item.unit || 0)
    const num = Number(item.number || 0)
    let label = 'Allowance'
    if (type === 'TIME_LIMIT') label = 'MCP · Month'
    else if (unit === 3) label = `${num > 0 ? num : 5}h`
    else if (unit === 6) label = '7d'
    windows.push({
      id: `zcode-${i}`,
      label,
      usedPercent: clampPercent(pct),
      resetsAt: parseIsoDate(item.nextResetTime),
    })
  }
  return {
    supported: true,
    windows,
    plan: formatPlanLabel(data.data.level),
    checkedAt,
  }
}

export function parseOpenCodeGoPayload(data: any, now = new Date()): CodingAgentQuotaStatus {
  const checkedAt = now.toISOString()
  const usage = data?.usage && typeof data.usage === 'object' ? data.usage as Record<string, any> : null
  if (!usage) {
    return { supported: true, windows: [], checkedAt, error: 'Empty OpenCode Go usage response' }
  }
  const defs: Array<[string, string]> = [
    ['rolling', '5h'],
    ['weekly', '7d'],
    ['monthly', 'Month'],
  ]
  const windows: CodingAgentQuotaWindow[] = []
  for (const [key, label] of defs) {
    const win = usage[key]
    const used = quotaNumber(win?.percent)
    if (used === undefined) continue
    const pct = clampPercent(used)
    windows.push({
      id: `opencode-${key}`,
      label,
      usedPercent: pct,
      resetsAt: pct > 0 ? parseIsoDate(win.resetsAt) : undefined,
    })
  }
  return {
    supported: true,
    windows,
    plan: 'Go',
    checkedAt,
  }
}

function grokUsedPercent(item: Record<string, unknown>): number | undefined {
  // A bare "percent" has no direction. Prefer the CLI's explicit amounts.
  const used = quotaNumber(item.used_percent) ?? quotaNumber(item.usedPercent)
  if (used !== undefined) return clampPercent(used)
  const remaining = quotaNumber(item.remaining_percent) ?? quotaNumber(item.remainingPercent)
  if (remaining !== undefined) return clampPercent(100 - remaining)
  return countPercent(item.limit, item.used, item.remaining)
}

export function parseGrokUsageOutput(rawOutput: string, now = new Date()): CodingAgentQuotaStatus {
  const checkedAt = now.toISOString()
  const cleaned = stripAnsi(rawOutput).trim()
  const jsonStart = cleaned.indexOf('{')
  if (jsonStart < 0) {
    return { supported: false, windows: [], checkedAt }
  }
  let data: any
  try {
    data = JSON.parse(cleaned.slice(jsonStart))
  } catch {
    return { supported: false, windows: [], checkedAt }
  }

  if (data?.error) return { supported: false, windows: [], checkedAt }
  const windows: CodingAgentQuotaWindow[] = []
  const list = Array.isArray(data?.windows)
    ? data.windows
    : Array.isArray(data?.limits)
      ? data.limits
      : []

  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    if (!item || typeof item !== 'object') continue
    const usedPercent = grokUsedPercent(item)
    if (usedPercent === undefined) continue
    const label = String(item.label || item.name || item.window || 'Quota').trim()
    windows.push({
      id: `grok-${i}`,
      label,
      usedPercent,
      resetsAt: parseIsoDate(item.resets_at ?? item.resetsAt ?? item.reset_at ?? item.resetAt),
    })
  }

  const primaryUsed = grokUsedPercent(data || {})
  if (!windows.length && primaryUsed !== undefined) {
    windows.push({
      id: 'grok-primary',
      label: String(data.window || 'Quota'),
      usedPercent: primaryUsed,
      resetsAt: parseIsoDate(data.resets_at ?? data.reset_at),
    })
  }

  return {
    supported: list.length > 0 || windows.length > 0,
    windows,
    plan: formatPlanLabel(data?.plan || data?.tier),
    checkedAt,
  }
}

export function parseKimiUsagePayload(data: any, now = new Date()): CodingAgentQuotaStatus {
  const checkedAt = now.toISOString()
  if (!data || typeof data !== 'object') {
    return { supported: true, windows: [], checkedAt, error: 'Empty Kimi usage response' }
  }

  const list = Array.isArray(data.usages) ? data.usages : Array.isArray(data.limits) ? data.limits : []
  const windows: CodingAgentQuotaWindow[] = []
  // The managed API publishes named ratio windows; older accounts return counts.
  const ratioWindows = [
    ['limit_5h', '5h'], ['limit_7d', '7d'],
    ['limit_month_total', 'Month'], ['limit_month_code', 'Code · Month'],
  ] as const
  for (const [id, label] of ratioWindows) {
    const item = data.usages?.[id]
    const used = quotaNumber(item?.used_ratio)
    if (used === undefined || used > 1) continue
    windows.push({ id, label, usedPercent: clampPercent(used * 100), resetsAt: parseIsoDate(item.reset_time) })
  }
  const ratioLabels = new Set(windows.map(win => win.label))
  for (let index = 0; index < list.length; index++) {
    const item = list[index]
    if (!item || typeof item !== 'object') continue
    const detail = item.detail && typeof item.detail === 'object' ? item.detail : item
    const usedPercent = countPercent(detail.limit, detail.used, detail.remaining)
    if (usedPercent === undefined) continue
    const duration = Number(item.window?.duration || 0)
    const unit = String(item.window?.timeUnit || '').toUpperCase()
    let label = String(item.label || 'Quota')
    if (duration > 0) {
      if (unit.includes('MINUTE')) label = durationLabel(duration * 60)
      else if (unit.includes('HOUR')) label = durationLabel(duration * 3600)
      else if (unit.includes('DAY')) label = `${duration}d`
      else if (unit.includes('MONTH') && duration === 1) label = 'Month'
    }
    if (ratioLabels.has(label)) continue
    windows.push({
      id: `kimi-${index}`,
      label,
      usedPercent,
      resetsAt: parseIsoDate(detail.resetTime),
    })
  }

  return {
    supported: true,
    windows,
    checkedAt,
  }
}

async function defaultRunClaudeUsage(command: string, env: NodeJS.ProcessEnv): Promise<string> {
  const execution = commandExecution(command, ['-p', '/usage'])
  const { stdout, stderr } = await execFileAsync(execution.command, execution.args, {
    windowsVerbatimArguments: execution.windowsVerbatimArguments,
    env,
    timeout: CLAUDE_USAGE_TIMEOUT_MS,
    maxBuffer: 512 * 1024,
  })
  return [stdout, stderr].filter(Boolean).join('\n')
}

async function defaultRunGrokUsage(command: string, env: NodeJS.ProcessEnv): Promise<string> {
  const execution = commandExecution(command, ['usage', '--json'])
  const { stdout } = await execFileAsync(execution.command, execution.args, {
    windowsVerbatimArguments: execution.windowsVerbatimArguments,
    env, cwd: tmpdir(), windowsHide: true, timeout: GROK_USAGE_TIMEOUT_MS, maxBuffer: 256 * 1024,
  })
  return stdout
}

// Some versions need a running background service for plan usage. A missing
// service says nothing about the login. Never send raw CLI diagnostics to the UI.
async function readGrokUsage(options: TelemetryOptions, now: Date): Promise<
  { state: 'ok'; quota: CodingAgentQuotaStatus } | { state: 'failed' | 'reauth' | 'unavailable' }
> {
  if (!options.command) return { state: 'unavailable' }
  let diagnostic: string
  try {
    const runner = options.runGrokUsage || defaultRunGrokUsage
    const output = await runner(options.command, options.env || process.env)
    const quota = parseGrokUsageOutput(output, now)
    if (quota.windows.length || quota.plan) return { state: 'ok', quota }
    diagnostic = output
  } catch (error) {
    const { code, killed, stderr, stdout } = error as { code?: number; killed?: boolean; stderr?: string; stdout?: string }
    if (killed || (code !== 1 && code !== 2)) return { state: 'failed' }
    diagnostic = stderr || stdout || ''
  }
  if (/can't show your plan's usage here yet|unrecognized subcommand ['`"]usage|unexpected argument ['`"]--json/i.test(diagnostic)) {
    return { state: 'unavailable' }
  }
  if (/\binvalid_grant\b|refresh token (?:has been )?(?:revoked|expired)|\bnot (?:authenticated|logged in|signed in)\b|please (?:log|sign) in\b/i.test(diagnostic)) {
    return { state: 'reauth' }
  }
  return { state: 'failed' }
}

class QuotaHttpError extends Error {
  constructor(readonly status: number, detail: string) {
    super(detail ? `HTTP ${status}: ${detail.slice(0, 140)}` : `HTTP ${status}`)
  }
}

async function fetchJsonWithTimeout(
  url: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  options: { method?: 'GET' | 'POST'; body?: string; redirect?: RequestRedirect } = {},
): Promise<any> {
  const response = await fetchImpl(url, {
    method: options.method || 'GET',
    redirect: options.redirect,
    headers,
    body: options.body,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!response.ok) {
    let detail = ''
    try {
      const text = await response.text()
      const parsed = JSON.parse(text)
      detail = String(parsed?.error?.message || parsed?.message || '').trim()
    } catch { /* ignore non-JSON error body */ }
    throw new QuotaHttpError(response.status, detail)
  }
  return response.json()
}

function antigravityUserAgent(): string {
  const goos = process.platform === 'win32' ? 'windows' : process.platform
  const goarch = process.arch === 'x64' ? 'amd64' : process.arch
  return `antigravity/hub/3.1.4 ${goos}/${goarch}`
}

const QUOTA_SUPPORTED_AGENTS = new Set<CodingAgentRuntime>([
  'codex',
  'claude-code',
  'copilot',
  'antigravity',
  'zcode',
  'kimi',
  'opencode',
  'grok',
])

async function fetchAntigravityQuota(
  token: string,
  fetchImpl: typeof fetch,
  now: Date,
): Promise<CodingAgentQuotaStatus> {
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': antigravityUserAgent(),
  }

  let projectId = ''
  let plan: string | undefined
  try {
    const loadData = await fetchJsonWithTimeout(
      `${CODE_ASSIST_PROD}/v1internal:loadCodeAssist`,
      headers,
      fetchImpl,
      {
        method: 'POST',
        body: JSON.stringify({
          metadata: { ideType: 'ANTIGRAVITY' },
        }),
      },
    )
    const rawProject = loadData?.cloudaicompanionProject
    projectId = typeof rawProject === 'string'
      ? rawProject.trim()
      : typeof rawProject?.id === 'string'
        ? rawProject.id.trim()
        : ''
    plan = formatPlanLabel(
      loadData?.paidTier?.name ||
      loadData?.paidTier?.id ||
      loadData?.currentTier?.name ||
      loadData?.currentTier?.id,
    )
  } catch (error) {
    if (error instanceof QuotaHttpError && error.status === 401) throw error
    // Other metadata failures do not rule out a usable quota summary.
  }

  const body = JSON.stringify(projectId ? { project: projectId } : {})
  try {
    const summary = await fetchJsonWithTimeout(
      `${CODE_ASSIST_DAILY}/v1internal:retrieveUserQuotaSummary`,
      headers,
      fetchImpl,
      { method: 'POST', body },
    )
    const parsed = parseAntigravityQuotaSummary(summary, plan, now)
    if (parsed.windows.length > 0) return parsed
  } catch (error) {
    if (error instanceof QuotaHttpError && error.status === 401) throw error
    // Retain the model fallback for non-authentication errors.
  }

  const modelsData = await fetchJsonWithTimeout(
    `${CODE_ASSIST_DAILY}/v1internal:fetchAvailableModels`,
    headers,
    fetchImpl,
    { method: 'POST', body },
  )
  return parseAntigravityModelsQuota(modelsData, plan, now)
}

async function fetchLiveQuota(
  id: CodingAgentRuntime,
  credential: DetectedCodingAgentCredential,
  discoveryOptions: AccountDiscoveryOptions,
  deps: QuotaFetchDependencies,
): Promise<CodingAgentQuotaStatus> {
  const now = deps.now ? deps.now() : new Date()
  const checkedAt = now.toISOString()
  const fetchImpl = deps.fetchImpl || fetch

  if (!credential.account.signedIn) {
    return {
      supported: QUOTA_SUPPORTED_AGENTS.has(id),
      windows: [],
      checkedAt,
    }
  }

  if (id === 'codex') {
    if (!credential.accessToken) return { supported: true, windows: [], checkedAt }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${credential.accessToken}`,
      Accept: 'application/json',
      'User-Agent': 'codex_cli_rs',
    }
    if (credential.accountId) headers['ChatGPT-Account-Id'] = credential.accountId
    const data = await fetchJsonWithTimeout(CODEX_USAGE_URL, headers, fetchImpl)
    return parseCodexUsagePayload(data, now)
  }

  if (id === 'copilot') {
    const data = await accountRpc(discoveryOptions, 'account.getQuota')
    return parseCopilotUsagePayload(data, now)
  }

  if (id === 'claude-code') {
    if (!discoveryOptions.command) {
      return { supported: true, windows: [], checkedAt }
    }
    const runner = deps.runClaudeUsage || defaultRunClaudeUsage
    const output = await runner(discoveryOptions.command, discoveryOptions.env || process.env)
    return parseClaudeUsageOutput(output, now)
  }

  if (id === 'antigravity') {
    if (!credential.accessToken) return { supported: false, windows: [], checkedAt }
    return fetchAntigravityQuota(credential.accessToken, fetchImpl, now)
  }

  if (id === 'zcode') {
    if (!credential.apiKey) return { supported: false, windows: [], checkedAt }
    const host = credential.baseUrl?.includes('bigmodel.cn') ? 'https://open.bigmodel.cn' : 'https://api.z.ai'
    const data = await fetchJsonWithTimeout(
      `${host}/api/monitor/usage/quota/limit`,
      { Authorization: credential.apiKey, Accept: 'application/json' },
      fetchImpl,
    )
    return parseZhipuPlanPayload(data, now)
  }

  if (id === 'kimi') {
    const key = credential.apiKey || credential.accessToken
    if (!key) return { supported: false, windows: [], checkedAt }
    const base = kimiQuotaBaseUrl(credential.baseUrl)
    if (!base) return { supported: false, windows: [], checkedAt }
    const data = await fetchJsonWithTimeout(
      `${base}/usages`,
      { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      fetchImpl, { redirect: 'error' },
    )
    return parseKimiUsagePayload(data, now)
  }

  if (id === 'opencode') {
    if (!credential.apiKey) return { supported: false, windows: [], checkedAt }
    const data = await fetchJsonWithTimeout(
      OPENCODE_GO_USAGE_URL,
      { Authorization: `Bearer ${credential.apiKey}`, Accept: 'application/json' },
      fetchImpl,
    )
    return parseOpenCodeGoPayload(data, now)
  }

  return { supported: false, windows: [], checkedAt }
}

export function invalidateCodingAgentTelemetryCache(id?: CodingAgentRuntime): void {
  telemetryCache.invalidate(id)
  if (!id) return quotaCache.clear()
  // Closing the login terminal does not guarantee the rejected token was replaced.
  const rejectedAccessHash = quotaCache.get(id)?.rejectedAccessHash
  if (rejectedAccessHash) quotaCache.set(id, { rejectedAccessHash })
  else quotaCache.delete(id)
}

type TelemetryOptions = AccountDiscoveryOptions & QuotaFetchDependencies & { refresh?: boolean }

export function getCachedCodingAgentTelemetry(id: CodingAgentRuntime, resolveOptions: () => Promise<TelemetryOptions>) {
  const history = quotaHistory(id)
  if (id !== 'antigravity' && id !== 'grok' && id !== 'cursor') {
    return telemetryCache.read(id, async () => getCodingAgentTelemetry(id, await resolveOptions(), history))
  }
  // Share in-flight probes, but check native credential files before reusing
  // completed readings when a CLI can change the active login outside Studio.
  let cacheByIdentity = false
  return telemetryCache.read(id, async () => {
    const options = await resolveOptions()
    cacheByIdentity = id === 'grok' || options.cursorCli === 'grok-build' ||
      (id === 'antigravity' && (options.platform || process.platform) === 'linux')
    return collectTelemetry(id, options, history, cacheByIdentity)
  }, entry => {
    if (cacheByIdentity) return 0
    if (id !== 'antigravity') return undefined
    return entry.quota.error || !entry.account.signedIn ? 0 : history.last?.validUntil
  })
}

export function getCodingAgentTelemetry(id: CodingAgentRuntime, options: TelemetryOptions = {}, history = quotaHistory(id)): Promise<CodingAgentTelemetryEntry> {
  // Keep identity and quota on the same native CLI connection across a desktop account switch.
  if (id === 'copilot' && options.command && !options.accountRpc) {
    return withCopilotAccountRpc(options, read => collectTelemetry(id, { ...options, accountRpc: read }, history))
  }
  return collectTelemetry(id, options, history)
}

// Never retain raw credentials in either cache.
function quotaIdentity(id: CodingAgentRuntime, credential: DetectedCodingAgentCredential) {
  const useEmail = id === 'claude-code' || id === 'antigravity' || (id === 'grok' && credential.account.source === 'cursor-cli')
  const key = credential.accessToken || credential.apiKey || credential.accountId ||
    (useEmail && credential.account.label?.includes('@') ? credential.account.label : undefined)
  const expiry = credential.account.source === 'grok-auth-json' ? [credential.accessTokenExpiresAt, credential.account.expired] : undefined
  return key && createHash('sha256')
    .update(JSON.stringify([credential.account.source, credential.baseUrl, credential.accountId, key, credential.account.label, expiry])).digest('hex')
}

async function collectTelemetry(
  id: CodingAgentRuntime, options: TelemetryOptions, history: QuotaHistory, cacheByIdentity = false,
): Promise<CodingAgentTelemetryEntry> {
  const quotaAgent = id === 'cursor' && options.cursorCli === 'grok-build' ? 'grok' : id
  const credential = await readCodingAgentCredential(id, options)
  const now = options.now ? options.now() : new Date()
  const identity = quotaIdentity(quotaAgent, credential)
  const previous = history.last
  const cached = identity && previous?.identity === identity ? previous : undefined
  const accessHash = id === 'antigravity' && credential.accessToken
    ? createHash('sha256').update(credential.accessToken).digest('hex')
    : undefined

  function nativeFailure(reauth: boolean, changedAccount?: CodingAgentTelemetryEntry['account']): CodingAgentTelemetryEntry {
    // A failed refresh must not make the previous success look fresh on the next read.
    if (cached) cached.validUntil = 0
    const stale = !changedAccount && cached?.quota.windows.length ? cached.quota : undefined
    return {
      id,
      account: changedAccount ?? { ...credential.account, expired: reauth },
      quota: {
        supported: true,
        windows: [],
        ...(stale && { ...stale, asOf: stale.asOf || stale.checkedAt }),
        checkedAt: now.toISOString(),
        errorCode: reauth ? 'reauth_required' : 'query_failed',
        error: quotaAgent === 'grok'
          ? (reauth ? 'Sign in again, then refresh.' : 'Unable to check quota.')
          : (reauth ? 'Sign in to Antigravity on the Studio host, then refresh.' : 'Unable to check Antigravity quota.'),
      },
    }
  }

  if (!credential.account.signedIn) {
    delete history.last
    if (credential.discoveryFailed) return nativeFailure(false)
    return {
      id,
      account: credential.account,
      quota: {
        supported: QUOTA_SUPPORTED_AGENTS.has(quotaAgent),
        windows: [],
        checkedAt: now.toISOString(),
      },
    }
  }

  async function checkNativeSession(): Promise<CodingAgentTelemetryEntry> {
    const usage = quotaAgent === 'grok'
      ? await readGrokUsage(options, now)
      : await options.antigravityUsage?.().catch(() => ({ state: 'failed' as const }))
    if (!usage || (usage.state === 'unavailable' && quotaAgent !== 'grok')) return nativeFailure(Boolean(credential.account.expired))

    // The CLI may have refreshed the access token, switched accounts or logged out.
    // Never pair its output with another account's label or stale quota.
    const current = await readCodingAgentCredential(id, options)
    if (!current.account.signedIn && !current.discoveryFailed) {
      delete history.last
      return { id, account: current.account, quota: { supported: true, windows: [], checkedAt: now.toISOString() } }
    }
    if (current.account.source !== credential.account.source ||
      current.account.label !== credential.account.label || current.accountId !== credential.accountId ||
      (!current.accountId && !current.account.label?.includes('@') && current.accessToken !== credential.accessToken)) {
      delete history.last
      return nativeFailure(false, current.account)
    }
    const currentIdentity = quotaIdentity(quotaAgent, current)
    if (usage.state === 'failed' || usage.state === 'reauth') {
      if (identity !== currentIdentity) {
        delete history.last
        return nativeFailure(false, current.account)
      }
      return nativeFailure(usage.state === 'reauth' || Boolean(current.account.expired))
    }

    if (usage.state !== 'ok') {
      // Do not cache an inconclusive result over an expired access token.
      delete history.last
      return { id, account: current.account, quota: { supported: false, windows: [], checkedAt: now.toISOString() } }
    }
    const quota = 'quota' in usage ? usage.quota : parseAntigravityQuotaSummary(usage.data, cached?.quota.plan, now)
    const account = { ...current.account, expired: false, plan: quota.plan }
    if (currentIdentity) {
      const expiresAt = current.accessTokenExpired ? undefined : current.accessTokenExpiresAt
      history.last = { identity: currentIdentity, quota, account, fetchedAt: now.getTime(), validUntil: telemetryExpiresAt(expiresAt) }
    }
    return { id, account, quota }
  }

  if (cached && now.getTime() < (cached.validUntil ?? Infinity)) {
    if (cacheByIdentity && cached.account) return { id, account: cached.account, quota: cached.quota }
    if (!options.refresh && now.getTime() - cached.fetchedAt < QUOTA_FRESH_TTL_MS) {
      if (cached.account) return { id, account: cached.account, quota: cached.quota }
      const account = cached.quota.plan && !credential.account.plan
        ? { ...credential.account, plan: cached.quota.plan }
        : credential.account
      return { id, account, quota: cached.quota }
    }
  }

  const rejectedAccess = accessHash && accessHash === history.rejectedAccessHash
  if (quotaAgent === 'grok' || (id === 'antigravity' && (credential.accessTokenExpired || rejectedAccess))) {
    return checkNativeSession()
  }

  try {
    const quota = await fetchLiveQuota(quotaAgent, credential, options, options)
    const account = quota.plan && !credential.account.plan
      ? { ...credential.account, plan: quota.plan }
      : credential.account
    if (!quota.error) {
      if (identity) {
        history.last = {
          identity, quota, fetchedAt: now.getTime(),
          account: cacheByIdentity ? account : undefined,
          validUntil: cacheByIdentity ? telemetryExpiresAt(credential.accessTokenExpiresAt) : credential.accessTokenExpiresAt,
        }
      }
    } else if (cached && (cached.quota.windows.length > 0 || cached.quota.balanceText || cached.quota.extraUsageText)) {
      const stale: CodingAgentQuotaStatus = {
        ...cached.quota,
        asOf: cached.quota.asOf || cached.quota.checkedAt,
        checkedAt: now.toISOString(),
        error: quota.error,
      }
      return {
        id,
        account: stale.plan && !credential.account.plan ? { ...credential.account, plan: stale.plan } : credential.account,
        quota: stale,
      }
    }
    return { id, account, quota }
  } catch (error) {
    if (id === 'antigravity') {
      const rejected = error instanceof QuotaHttpError && error.status === 401
      if (!rejected) return nativeFailure(false)
      history.rejectedAccessHash = accessHash
      return checkNativeSession()
    }
    const detail = error instanceof Error ? error.message : String(error)
    if (cached && (cached.quota.windows.length > 0 || cached.quota.balanceText || cached.quota.extraUsageText)) {
      const stale: CodingAgentQuotaStatus = {
        ...cached.quota,
        asOf: cached.quota.asOf || cached.quota.checkedAt,
        checkedAt: now.toISOString(),
        error: detail,
      }
      return {
        id,
        account: stale.plan && !credential.account.plan ? { ...credential.account, plan: stale.plan } : credential.account,
        quota: stale,
      }
    }
    return {
      id,
      account: credential.account,
      quota: {
        supported: QUOTA_SUPPORTED_AGENTS.has(quotaAgent),
        windows: [],
        checkedAt: now.toISOString(),
        error: detail,
      },
    }
  }
}

export const TELEMETRY_AGENT_IDS: CodingAgentRuntime[] = [
  'claude-code',
  'codex',
  'copilot',
  'antigravity',
  'grok',
  'cursor',
  'zcode',
  'kimi',
  'qwen',
  'opencode',
  'qoder',
  'codebuddy',
]

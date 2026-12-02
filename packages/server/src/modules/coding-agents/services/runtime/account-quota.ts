import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { commandExecution } from '../../../studio/public/windows-command'
import { AgentTelemetryCache } from '../../../studio/public/agent-telemetry-cache'
import { accountRpc, withCopilotAccountRpc } from './account-cli'
import { promisify } from 'node:util'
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
}

type QuotaHistory = { last?: QuotaCacheEntry }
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
  runClaudeUsage?: (command: string, env: NodeJS.ProcessEnv) => Promise<string>
  runGrokUsage?: (command: string, env: NodeJS.ProcessEnv) => Promise<string>
  now?: () => Date
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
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
  const primary = data.rate_limit?.primary_window
  if (primary && typeof primary === 'object') {
    const used = clampPercent(Number(primary.used_percent ?? 0))
    const spanSecs = Number(primary.limit_window_seconds || 0)
    const label = spanSecs >= 86400
      ? `${Math.round(spanSecs / 86400)}d`
      : spanSecs >= 3600
        ? `${Math.round(spanSecs / 3600)}h`
        : '5h'
    windows.push({
      id: 'primary',
      label,
      usedPercent: used,
      resetsAt: toIsoFromUnixSeconds(primary.reset_at, primary.reset_after_seconds, now),
    })
  }

  const secondary = data.rate_limit?.secondary_window
  if (secondary && typeof secondary === 'object') {
    const used = clampPercent(Number(secondary.used_percent ?? 0))
    const spanSecs = Number(secondary.limit_window_seconds || 0)
    const label = spanSecs >= 86400
      ? `${Math.round(spanSecs / 86400)}d`
      : spanSecs >= 3600
        ? `${Math.round(spanSecs / 3600)}h`
        : '7d'
    windows.push({
      id: 'secondary',
      label,
      usedPercent: used,
      resetsAt: toIsoFromUnixSeconds(secondary.reset_at, secondary.reset_after_seconds, now),
    })
  }

  let balanceText: string | undefined
  const credits = data.credits
  if (credits && credits.has_credits && !credits.unlimited) {
    const parsed = Number.parseFloat(String(credits.balance ?? '').trim())
    if (Number.isFinite(parsed) && parsed > 0) {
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
    if (!Number.isFinite(remainingPercentage)) continue
    const usedPercent = clampPercent(100 - remainingPercentage)
    const displayText = Number.isFinite(usedRequests) && entitlementRequests > 0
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

  for (const line of lines) {
    const detected = labelForLine(line)
    if (detected) activeLabel = detected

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

  let balanceText: string | undefined
  for (const line of lines) {
    const extraMatch = /([$€£¥]\s*[\d,.]+\s*\/\s*[$€£¥]\s*[\d,.]+)/.exec(line)
    if (extraMatch) {
      balanceText = extraMatch[1].replace(/\s+/g, ' ')
      break
    }
  }

  if (!windows.length && !balanceText) {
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
    balanceText,
    checkedAt,
  }
}

export function parseAntigravityQuotaSummary(data: any, plan?: string, now = new Date()): CodingAgentQuotaStatus {
  const checkedAt = now.toISOString()
  const groups = Array.isArray(data?.groups) ? data.groups : []
  const windows: CodingAgentQuotaWindow[] = []
  const multipleGroups = groups.length > 1

  for (let gIdx = 0; gIdx < groups.length; gIdx++) {
    const group = groups[gIdx]
    if (!group || typeof group !== 'object') continue
    const groupName = String(group.displayName || '').trim()
    const buckets = Array.isArray(group.buckets) ? group.buckets : []
    for (let bIdx = 0; bIdx < buckets.length; bIdx++) {
      const bucket = buckets[bIdx]
      if (!bucket || typeof bucket !== 'object' || bucket.disabled === true) continue
      const rawWin = String(bucket.window || '').trim().toLowerCase()
      const winLabel = rawWin === '5h'
        ? '5h'
        : rawWin === 'weekly'
          ? '7d'
          : String(bucket.displayName || bucket.window || bucket.bucketId || '').trim()
      if (!winLabel) continue
      const label = multipleGroups && groupName ? `${groupName} · ${winLabel}` : (groupName || winLabel)
      const rem = bucket.remainingFraction
      const usedPercent = rem !== null && rem !== undefined && Number.isFinite(Number(rem))
        ? clampPercent((1 - Number(rem)) * 100)
        : 100
      windows.push({
        id: `agy-${gIdx}-${String(bucket.bucketId || bucket.window || bIdx)}`,
        label,
        usedPercent,
        resetsAt: parseIsoDate(bucket.resetTime),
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
    const rem = q.remainingFraction !== undefined && q.remainingFraction !== null && Number.isFinite(Number(q.remainingFraction))
      ? Number(q.remainingFraction)
      : 0
    const isGemini = /gemini/i.test(id) || /MODEL_PROVIDER_GOOGLE/i.test(String(model.modelProvider || ''))
    const poolKey = isGemini ? 'gemini' : 'other'
    const poolLabel = isGemini ? 'Gemini · 5h' : 'Claude / GPT · 5h'
    const resetsAt = parseIsoDate(q.resetTime)
    const prev = buckets.get(poolKey)
    if (!prev || rem < prev.minRemaining) {
      buckets.set(poolKey, { label: poolLabel, minRemaining: rem, resetsAt: resetsAt || prev?.resetsAt })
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
    const pct = Number(item.percentage)
    if (!Number.isFinite(pct)) continue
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
    if (!win || typeof win !== 'object' || win.percent === undefined || win.percent === null) continue
    const pct = clampPercent(Number(win.percent))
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

  const windows: CodingAgentQuotaWindow[] = []
  const list = Array.isArray(data?.windows)
    ? data.windows
    : Array.isArray(data?.limits)
      ? data.limits
      : []

  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    if (!item || typeof item !== 'object') continue
    const usedRaw = item.used_percent ?? item.usedPercent ?? item.percent
    const remRaw = item.remaining_percent ?? item.remainingPercent
    let usedPercent: number | null = null
    if (usedRaw !== undefined && usedRaw !== null && Number.isFinite(Number(usedRaw))) {
      usedPercent = clampPercent(Number(usedRaw))
    } else if (remRaw !== undefined && remRaw !== null && Number.isFinite(Number(remRaw))) {
      usedPercent = clampPercent(100 - Number(remRaw))
    } else if (Number.isFinite(Number(item.used)) && Number.isFinite(Number(item.limit)) && Number(item.limit) > 0) {
      usedPercent = clampPercent((Number(item.used) / Number(item.limit)) * 100)
    }
    if (usedPercent === null) continue
    const label = String(item.label || item.name || item.window || (i === 0 ? '5h' : '7d')).trim()
    windows.push({
      id: `grok-${i}`,
      label,
      usedPercent,
      resetsAt: parseIsoDate(item.resets_at ?? item.resetsAt ?? item.reset_at ?? item.resetAt),
    })
  }

  if (!windows.length && data?.used_percent !== undefined && Number.isFinite(Number(data.used_percent))) {
    windows.push({
      id: 'grok-primary',
      label: String(data.window || 'Quota'),
      usedPercent: clampPercent(Number(data.used_percent)),
      resetsAt: parseIsoDate(data.resets_at ?? data.reset_at),
    })
  }

  return {
    supported: windows.length > 0,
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
  for (let index = 0; index < list.length; index++) {
    const item = list[index]
    if (!item || typeof item !== 'object') continue
    const detail = item.detail && typeof item.detail === 'object' ? item.detail : item
    const limit = Number(detail.limit)
    const used = Number(detail.used)
    const remaining = Number(detail.remaining)
    let usedPercent: number | null = null
    if (Number.isFinite(limit) && limit > 0) {
      if (Number.isFinite(used)) usedPercent = clampPercent((used / limit) * 100)
      else if (Number.isFinite(remaining)) usedPercent = clampPercent(((limit - remaining) / limit) * 100)
    }
    if (usedPercent === null) continue
    const duration = Number(item.window?.duration || 0)
    const unit = String(item.window?.timeUnit || '').toUpperCase()
    const label = unit.includes('HOUR') && duration > 0
      ? `${duration}h`
      : unit.includes('DAY') && duration > 0
        ? `${duration}d`
        : unit.includes('MINUTE') && duration >= 60
          ? `${Math.round(duration / 60)}h`
          : index === 0 ? '5h' : '7d'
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
  try {
    const execution = commandExecution(command, ['usage', '--json'])
    const { stdout, stderr } = await execFileAsync(execution.command, execution.args, {
      windowsVerbatimArguments: execution.windowsVerbatimArguments,
      env,
      timeout: GROK_USAGE_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
    })
    return [stdout, stderr].filter(Boolean).join('\n')
  } catch (err: any) {
    return [err?.stdout, err?.stderr].filter(Boolean).join('\n')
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
    throw new Error(detail ? `HTTP ${response.status}: ${detail.slice(0, 140)}` : `HTTP ${response.status}`)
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
  } catch { /* proceed without project/plan metadata */ }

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
  } catch { /* fallback to fetchAvailableModels */ }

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

  if (id === 'grok') {
    if (!discoveryOptions.command) return { supported: false, windows: [], checkedAt }
    const runner = deps.runGrokUsage || defaultRunGrokUsage
    const output = await runner(discoveryOptions.command, discoveryOptions.env || process.env)
    return parseGrokUsageOutput(output, now)
  }

  return { supported: false, windows: [], checkedAt }
}

export function invalidateCodingAgentTelemetryCache(id?: CodingAgentRuntime): void {
  telemetryCache.invalidate(id)
  if (id) quotaCache.delete(id)
  else quotaCache.clear()
}

type TelemetryOptions = AccountDiscoveryOptions & QuotaFetchDependencies & { refresh?: boolean }

export function getCachedCodingAgentTelemetry(id: CodingAgentRuntime, resolveOptions: () => Promise<TelemetryOptions>) {
  const history = quotaHistory(id)
  return telemetryCache.read(id, async () => getCodingAgentTelemetry(id, await resolveOptions(), history))
}

export function getCodingAgentTelemetry(id: CodingAgentRuntime, options: TelemetryOptions = {}, history = quotaHistory(id)): Promise<CodingAgentTelemetryEntry> {
  // Keep identity and quota on the same native CLI connection across a desktop account switch.
  if (id === 'copilot' && options.command && !options.accountRpc) {
    return withCopilotAccountRpc(options, read => collectTelemetry(id, { ...options, accountRpc: read }, history))
  }
  return collectTelemetry(id, options, history)
}

async function collectTelemetry(id: CodingAgentRuntime, options: TelemetryOptions, history: QuotaHistory): Promise<CodingAgentTelemetryEntry> {
  const quotaAgent = id === 'cursor' && options.cursorCli === 'grok-build' ? 'grok' : id
  const credential = await readCodingAgentCredential(id, options)
  const now = options.now ? options.now() : new Date()
  // Keep at most one digest per runtime; never retain raw credentials in the quota cache.
  const key = credential.accessToken || credential.apiKey || credential.accountId ||
    (id === 'claude-code' && credential.account.label?.includes('@') ? credential.account.label : undefined)
  const identity = key && createHash('sha256')
    .update(JSON.stringify([credential.account.source, credential.baseUrl, credential.accountId, key, credential.account.label])).digest('hex')
  const previous = history.last
  const cached = identity && previous?.identity === identity ? previous : undefined

  if (!credential.account.signedIn) {
    delete history.last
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

  if (!options.refresh && cached && now.getTime() - cached.fetchedAt < QUOTA_FRESH_TTL_MS) {
    const account = cached.quota.plan && !credential.account.plan
      ? { ...credential.account, plan: cached.quota.plan }
      : credential.account
    return { id, account, quota: cached.quota }
  }

  try {
    const quota = await fetchLiveQuota(quotaAgent, credential, options, options)
    if (!quota.error) {
      if (identity) history.last = { identity, quota, fetchedAt: now.getTime() }
    } else if (cached && (cached.quota.windows.length > 0 || cached.quota.balanceText)) {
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
    const account = quota.plan && !credential.account.plan
      ? { ...credential.account, plan: quota.plan }
      : credential.account
    return { id, account, quota }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    if (cached && (cached.quota.windows.length > 0 || cached.quota.balanceText)) {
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

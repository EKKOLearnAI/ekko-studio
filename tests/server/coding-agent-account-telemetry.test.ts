import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commandExecution } from '../../packages/server/src/modules/studio/public/windows-command'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  detectCodingAgentAccount,
  formatPlanLabel,
} from '../../packages/server/src/modules/coding-agents/services/runtime/account-discovery'
import {
  getCodingAgentTelemetry,
  invalidateCodingAgentTelemetryCache,
  parseAntigravityModelsQuota,
  parseAntigravityQuotaSummary,
  parseClaudeUsageOutput,
  parseCodexUsagePayload,
  parseCopilotUsagePayload,
  parseGrokUsageOutput,
  parseKimiUsagePayload,
  parseOpenCodeGoPayload,
  parseZhipuPlanPayload,
} from '../../packages/server/src/modules/coding-agents/services/runtime/account-quota'
import {
  cancelCodingAgentLogin,
  getCodingAgentLoginSession,
  startCodingAgentLogin,
} from '../../packages/server/src/modules/coding-agents/services/runtime/account-login'

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig`
}

function encryptZcode(secretSeed: string, plaintext: string): string {
  const key = createHash('sha256').update(secretSeed, 'utf8').digest()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `enc:v1:${iv.toString('base64url')}.${tag.toString('base64url')}.${ciphertext.toString('base64url')}`
}

const tempDirs: string[] = []
async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'studio-agent-telemetry-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  invalidateCodingAgentTelemetryCache()
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('coding-agent account discovery', () => {
  it('detects Codex ChatGPT login from auth.json without exposing tokens', async () => {
    const home = await makeTempHome()
    await mkdir(join(home, '.codex'), { recursive: true })
    const idToken = makeJwt({
      email: 'dev@example.com',
      'https://api.openai.com/auth': { chatgpt_plan_type: 'pro', chatgpt_account_id: 'acct_123' },
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
    await writeFile(join(home, '.codex', 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: idToken,
        access_token: idToken,
        refresh_token: 'secret-refresh-token',
        account_id: 'acct_123',
      },
    }))

    const account = await detectCodingAgentAccount('codex', { home, env: {} })
    expect(account.supported).toBe(true)
    expect(account.signedIn).toBe(true)
    expect(account.label).toBe('dev@example.com')
    expect(account.plan).toBe('Pro')
    expect(account.expired).toBe(false)
    expect(account.canLogin).toBe(true)
    expect(JSON.stringify(account)).not.toContain('secret-refresh-token')
  })

  it('detects Claude Code account from .claude.json and .credentials.json', async () => {
    const home = await makeTempHome()
    await mkdir(join(home, '.claude'), { recursive: true })
    await writeFile(join(home, '.claude.json'), JSON.stringify({
      oauthAccount: { emailAddress: 'claude@example.com', billingType: 'claude_max' },
    }))
    await writeFile(join(home, '.claude', '.credentials.json'), JSON.stringify({
      claudeAiOauth: {
        accessToken: 'claude-secret',
        refreshToken: 'claude-refresh',
        expiresAt: Date.now() + 60_000,
        subscriptionType: 'max',
      },
    }))

    const account = await detectCodingAgentAccount('claude-code', {
      home,
      env: {},
      platform: 'linux',
      command: 'claude',
    })
    expect(account.signedIn).toBe(true)
    expect(account.label).toBe('claude@example.com')
    expect(account.plan).toBe('Max')
    expect(account.canLogin).toBe(true)
    expect(JSON.stringify(account)).not.toContain('claude-secret')
  })

  it('uses the Copilot CLI active account and native quota snapshots', async () => {
    const home = await makeTempHome()
    const accountRpc = vi.fn(async (method: string) => method === 'auth.getStatus'
      ? { isAuthenticated: true, login: 'octocat', host: 'https://github.com' }
      : { quotaSnapshots: { premium_interactions: { remainingPercentage: 60, usedRequests: 120, entitlementRequests: 300 } } })
    const result = await getCodingAgentTelemetry('copilot', { home, env: {}, command: 'copilot', accountRpc })
    expect(result.account).toMatchObject({ signedIn: true, label: 'octocat', canLogin: true })
    expect(result.quota.windows[0]).toMatchObject({ usedPercent: 40, displayText: '120 / 300' })
    expect(accountRpc.mock.calls.map(([method]) => method)).toEqual(['auth.getStatus', 'account.getQuota'])
  })

  it('recognizes a CodeBuddy terminal login through ACP without environment keys', async () => {
    const accountRpc = vi.fn(async () => ({ userInfo: { userId: '42', userNickname: 'Buddy' } }))
    const account = await detectCodingAgentAccount('codebuddy', { env: {}, accountRpc })
    expect(account).toMatchObject({ signedIn: true, label: 'Buddy', loginMode: 'terminal' })
    expect(accountRpc).toHaveBeenCalledWith('_codebuddy.ai/getUserInfo')
  })

  it('uses the selected Kimi provider and its regional OAuth slot in the configured home', async () => {
    const home = await makeTempHome()
    const root = join(home, 'kimi-data')
    await mkdir(join(root, 'credentials'), { recursive: true })
    await writeFile(join(root, 'credentials', 'kimi-code-env-0123456789abcdef.json'), JSON.stringify({ access_token: 'fixture' }))
    const config = `
[providers.unrelated]
api_key = "another-fixture"
base_url = "https://example.invalid/v1"
[providers."managed:kimi-code"]
base_url = "https://api.kimi.ai/coding/v1"
[providers."managed:kimi-code".oauth]
storage = "file"
key = "oauth/kimi-code-env-0123456789abcdef"
[models.kimi]
provider = "managed:kimi-code"
[models.other]
provider = "unrelated"
`
    const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({ usages: [] }))
    const options = { home, env: { KIMI_CODE_HOME: root }, fetchImpl, refresh: true }
    const configFile = join(root, 'config.toml')
    await writeFile(configFile, 'default_model = "kimi"\n' + config)
    const active = await getCodingAgentTelemetry('kimi', options)
    expect(active.account.signedIn).toBe(true)
    expect(fetchImpl).toHaveBeenCalledWith('https://api.kimi.ai/coding/v1/usages', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer fixture' }), redirect: 'error',
    }))
    await writeFile(configFile, 'default_model = "other"\n' + config)
    expect((await getCodingAgentTelemetry('kimi', options)).quota.supported).toBe(false)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('pairs a Kimi API key with the selected provider at the default CLI home', async () => {
    const home = await makeTempHome()
    const root = join(home, '.kimi-code')
    await mkdir(root)
    await writeFile(join(root, 'config.toml'), `default_model = "active"
[providers.first]
api_key = "first"
[providers.second]
base_url = "https://api.kimi.com/coding/v1"
api_key = "second"
[models.active]
provider = "second"
`)
    const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({ usages: [] }))
    const result = await getCodingAgentTelemetry('kimi', { home, env: {}, fetchImpl })
    expect(result.account.signedIn).toBe(true)
    expect(fetchImpl.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: 'Bearer second' })
  })

  it('detects Antigravity login from go-keyring base64 macOS keychain entry', async () => {
    const home = await makeTempHome()
    const payload = JSON.stringify({
      token: {
        access_token: 'agy-secret-access',
        refresh_token: 'agy-secret-refresh',
        expiry: new Date(Date.now() + 3600_000).toISOString(),
      },
      id_token_email: 'ekko@gmail.com',
      auth_method: 'consumer',
    })
    const encoded = `go-keyring-base64:${Buffer.from(payload, 'utf8').toString('base64')}`

    const account = await detectCodingAgentAccount('antigravity', {
      home,
      env: {},
      platform: 'darwin',
      readKeychain: async (service, acct) => (service === 'gemini' && acct === 'antigravity' ? encoded : null),
    })
    expect(account.supported).toBe(true)
    expect(account.signedIn).toBe(true)
    expect(account.label).toBe('ekko@gmail.com')
    expect(account.source).toBe('antigravity-keychain')
    expect(JSON.stringify(account)).not.toContain('agy-secret-access')
  })

  it('detects Grok login from ~/.grok/auth.json', async () => {
    const home = await makeTempHome()
    await mkdir(join(home, '.grok'), { recursive: true })
    await writeFile(join(home, '.grok', 'auth.json'), JSON.stringify({
      default: {
        key: 'grok-secret-key',
        email: 'dev@x.ai',
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
      },
    }))

    const account = await detectCodingAgentAccount('grok', { home, env: {}, command: 'grok' })
    expect(account.signedIn).toBe(true)
    expect(account.label).toBe('dev@x.ai')
    expect(account.canLogin).toBe(true)
    expect(account.loginMode).toBe('device')
    expect(JSON.stringify(account)).not.toContain('grok-secret-key')
  })

  it('detects Cursor account from agent about --format json', async () => {
    const home = await makeTempHome()
    const account = await detectCodingAgentAccount('cursor', {
      home,
      env: {},
      command: 'agent',
      execJson: async () => ({ userEmail: 'cursor@dev.io', subscriptionTier: 'pro_plus' }),
    })
    expect(account.signedIn).toBe(true)
    expect(account.label).toBe('cursor@dev.io')
    expect(account.plan).toBe('Pro+')
    expect(account.canLogin).toBe(true)
  })

  it('decrypts ZCode credentials.json and extracts user and plan key without leaking key', async () => {
    const home = await makeTempHome()
    await mkdir(join(home, '.zcode', 'v2'), { recursive: true })
    const secretSeed = 'unit-test-zcode-secret'
    await writeFile(join(home, '.zcode', 'v2', 'credentials.json'), JSON.stringify({
      'account-provider:coding-plan:account:zai-individual-coding-plan:account:u1:api-key': encryptZcode(secretSeed, 'id123.zcode-secret'),
      'oauth:zai:user_info': encryptZcode(secretSeed, JSON.stringify({ email: 'z@example.com' })),
    }))

    const account = await detectCodingAgentAccount('zcode', {
      home,
      env: { ZCODE_CREDENTIAL_SECRET: secretSeed },
    })
    expect(account.signedIn).toBe(true)
    expect(account.label).toBe('z@example.com')
    expect(JSON.stringify(account)).not.toContain('zcode-secret')
  })

  it('detects Qoder, CodeBuddy, and Kimi accounts and leaves Pi login-free', async () => {
    const home = await makeTempHome()

    const qoderSignedIn = await detectCodingAgentAccount('qoder', {
      home,
      env: {},
      command: 'qoder',
      execJson: async () => ({ logged_in: true, email: 'qoder@dev.io', plan: 'pro' }),
    })
    expect(qoderSignedIn.signedIn).toBe(true)
    expect(qoderSignedIn.label).toBe('qoder@dev.io')
    expect(qoderSignedIn.loginMode).toBe('cli')
    expect(qoderSignedIn.canLogin).toBe(true)

    const codebuddyUnsigned = await detectCodingAgentAccount('codebuddy', { home, env: {} })
    expect(codebuddyUnsigned.signedIn).toBe(false)
    expect(codebuddyUnsigned.canLogin).toBe(true)
    expect(codebuddyUnsigned.loginMode).toBe('terminal')

    const kimiUnsigned = await detectCodingAgentAccount('kimi', { home, env: {}, command: 'kimi' })
    expect(kimiUnsigned.canLogin).toBe(true)
    expect(kimiUnsigned.loginMode).toBe('device')

    const piAccount = await detectCodingAgentAccount('pi', { home, env: {} })
    expect(piAccount.supported).toBe(false)
    expect(piAccount.signedIn).toBe(false)
    expect(piAccount.canLogin).toBeUndefined()
  })

  it('formats known plan names cleanly and suppresses placeholder values', () => {
    expect(formatPlanLabel('individual_pro')).toBe('Pro+')
    expect(formatPlanLabel('claude_max_5x')).toBe('Max 5x')
    expect(formatPlanLabel('g1-pro-tier')).toBe('Google AI Pro')
    expect(formatPlanLabel('team')).toBe('Team')
    expect(formatPlanLabel('none')).toBeUndefined()
    expect(formatPlanLabel('None')).toBeUndefined()
    expect(formatPlanLabel('unknown')).toBeUndefined()
  })
})

describe('coding-agent quota parsers and cache fallback', () => {
  it('parses Codex /wham/usage windows and credits', () => {
    const now = new Date('2026-11-30T10:00:00.000Z')
    const quota = parseCodexUsagePayload({
      plan_type: 'pro',
      credits: { has_credits: true, unlimited: false, balance: '42.5' },
      rate_limit: {
        primary_window: { used_percent: 35, limit_window_seconds: 18000, reset_after_seconds: 7200 },
        secondary_window: { used_percent: 68, limit_window_seconds: 604800, reset_after_seconds: 172800 },
      },
    }, now)

    expect(quota.plan).toBe('Pro')
    expect(quota.balanceText).toBe('42.5 credits')
    expect(quota.windows).toEqual([
      { id: 'primary', label: '5h', usedPercent: 35, resetsAt: '2026-11-30T12:00:00.000Z' },
      { id: 'secondary', label: '7d', usedPercent: 68, resetsAt: '2026-12-02T10:00:00.000Z' },
    ])
  })

  it('parses all Claude /usage CLI windows without truncating to 2', () => {
    const output = [
      'Current session',
      '████████░░ 42% used',
      'Resets 2026-11-30T15:00:00Z',
      'Current week (all models)',
      '██████████████░ 71% used',
      'Current week (Sonnet only)',
      '████░░░░░░ 19% used',
      'Extra usage: $4.20 / $50.00 spent',
    ].join('\n')

    const quota = parseClaudeUsageOutput(output, new Date('2026-11-30T10:00:00.000Z'))
    expect(quota.error).toBeUndefined()
    expect(quota.windows).toEqual([
      { id: 'session', label: '5h', usedPercent: 42, resetsAt: '2026-11-30T15:00:00.000Z' },
      { id: 'weekly', label: '7d', usedPercent: 71 },
      { id: 'weekly-sonnet', label: 'Sonnet 7d', usedPercent: 19 },
    ])
    expect(quota.extraUsageText).toBe('$4.20 / $50.00')
    expect(quota.balanceText).toBeUndefined()
  })

  it('parses Antigravity quota summary and model fallback payloads', () => {
    const summary = parseAntigravityQuotaSummary({
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'b1', window: '5h', remainingFraction: 0.72, resetTime: '2026-11-30T15:00:00Z' },
            { bucketId: 'b2', window: 'weekly', remainingFraction: 0.4, resetTime: '2026-12-05T00:00:00Z' },
          ],
        },
        {
          displayName: 'Claude & GPT',
          buckets: [
            { bucketId: 'b3', window: '5h', remainingFraction: 0.15, resetTime: '2026-11-30T15:00:00Z' },
          ],
        },
      ],
    }, 'Google AI Pro')
    expect(summary.plan).toBe('Google AI Pro')
    expect(summary.windows).toEqual([
      { id: 'agy-0-b1', label: 'Gemini Models · 5h', usedPercent: 28, resetsAt: '2026-11-30T15:00:00.000Z' },
      { id: 'agy-0-b2', label: 'Gemini Models · 7d', usedPercent: 60, resetsAt: '2026-12-05T00:00:00.000Z' },
      { id: 'agy-1-b3', label: 'Claude & GPT · 5h', usedPercent: 85, resetsAt: '2026-11-30T15:00:00.000Z' },
    ])

    const fallback = parseAntigravityModelsQuota({
      models: {
        'gemini-3-flash': { modelProvider: 'MODEL_PROVIDER_GOOGLE', quotaInfo: { remainingFraction: 0.65, resetTime: '2026-11-30T15:00:00Z' } },
        'claude-sonnet-4-6': { modelProvider: 'MODEL_PROVIDER_ANTHROPIC', quotaInfo: { remainingFraction: 0.25 } },
      },
    })
    expect(fallback.windows).toEqual([
      { id: 'agy-model-gemini', label: 'Gemini', usedPercent: 35, resetsAt: '2026-11-30T15:00:00.000Z' },
      { id: 'agy-model-other', label: 'Claude / GPT', usedPercent: 75, resetsAt: undefined },
    ])
  })

  it('parses Copilot, Kimi, ZCode, OpenCode Go, and Grok quota payloads', () => {
    const copilot = parseCopilotUsagePayload({
      quotaSnapshots: {
        premium_interactions: { remainingPercentage: 60, entitlementRequests: 300, usedRequests: 120, resetDate: '2026-12-01T00:00:00Z' },
      },
    })
    expect(copilot.windows[0]).toMatchObject({
      id: 'premium_interactions',
      label: 'Premium',
      usedPercent: 40,
      displayText: '120 / 300',
    })

    const kimi = parseKimiUsagePayload({
      usages: [
        { window: { duration: 5, timeUnit: 'TIME_UNIT_HOUR' }, detail: { limit: 100, used: 25 } },
      ],
    })
    expect(kimi.windows[0]).toMatchObject({ label: '5h', usedPercent: 25 })

    const zcode = parseZhipuPlanPayload({
      success: true,
      data: {
        level: 'pro',
        limits: [
          { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 18, nextResetTime: 1796050800000 },
          { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 52, nextResetTime: 1796655600000 },
          { type: 'TIME_LIMIT', unit: 5, number: 1, percentage: 9 },
        ],
      },
    })
    expect(zcode.plan).toBe('Pro')
    expect(zcode.windows.map(w => [w.label, w.usedPercent])).toEqual([
      ['5h', 18],
      ['7d', 52],
      ['MCP · Month', 9],
    ])

    const opencode = parseOpenCodeGoPayload({
      usage: {
        rolling: { percent: 37, resetsAt: '2026-11-30T15:00:00Z' },
        weekly: { percent: 64, resetsAt: '2026-12-05T00:00:00Z' },
      },
    })
    expect(opencode.windows.map(w => [w.label, w.usedPercent])).toEqual([
      ['5h', 37],
      ['7d', 64],
    ])

    const grokJson = parseGrokUsageOutput(JSON.stringify({
      plan: 'supergrok',
      windows: [{ label: '2h', used_percent: 45, resets_at: '2026-11-30T12:00:00Z' }],
    }))
    expect(grokJson.supported).toBe(true)
    expect(grokJson.windows[0]).toMatchObject({ label: '2h', usedPercent: 45 })

    const grokUnsupported = parseGrokUsageOutput("Error: `grok usage` can't show your plan's usage here yet.")
    expect(grokUnsupported.supported).toBe(false)
    expect(grokUnsupported.error).toBeUndefined()
  })

  it('keeps explicit zero and exhausted windows while skipping missing readings', () => {
    for (const value of [undefined, null, ' ', 'n/a', false]) {
      expect(parseCodexUsagePayload({ rate_limit: { primary_window: { used_percent: value } } }).windows).toEqual([])
      expect(parseZhipuPlanPayload({ data: { limits: [{ percentage: value }] } }).windows).toEqual([])
      expect(parseOpenCodeGoPayload({ usage: { rolling: { percent: value } } }).windows).toEqual([])
      expect(parseGrokUsageOutput(JSON.stringify({ used_percent: value })).windows).toEqual([])
    }
    const codex = parseCodexUsagePayload({
      rate_limit: { primary_window: { used_percent: '0' }, secondary_window: { used_percent: 100 } },
      credits: { has_credits: true, balance: 0 },
    })
    expect(codex.windows.map(win => [win.label, win.usedPercent])).toEqual([['Primary', 0], ['Secondary', 100]])
    expect(codex.balanceText).toBe('0 credits')
    const summary = parseAntigravityQuotaSummary({ groups: [{ displayName: 'Gemini', buckets: [
      { window: 'ignored' }, { window: '5h', remainingFraction: 0 }, { window: 'weekly', remainingFraction: 1 },
    ] }] })
    expect(summary.windows.map(win => [win.label, win.usedPercent])).toEqual([['Gemini · 5h', 100], ['Gemini · 7d', 0]])
    const models = parseAntigravityModelsQuota({ models: {
      'gemini-a': { quotaInfo: { remainingFraction: 0.72 } }, 'gemini-b': { quotaInfo: {} },
    } })
    expect(models.windows.map(win => win.usedPercent)).toEqual([28])
  })

  it('resolves explicit remaining, used and count readings without guessing their direction', () => {
    const copilot = parseCopilotUsagePayload({ quotaSnapshots: {
      chat: { remainingPercentage: null, usedRequests: 12, entitlementRequests: 30 },
      completions: { isUnlimitedEntitlement: true, remainingPercentage: 0 },
    } })
    expect(copilot.windows.map(win => [win.usedPercent, win.displayText])).toEqual([[40, '12 / 30']])
    const grok = parseGrokUsageOutput(JSON.stringify({ limits: [
      { remainingPercent: 75, percent: 75 }, { percent: 90 }, { used: null, limit: 10 },
      { usedPercent: 0 }, { remaining: 0, limit: 10 },
    ] }))
    expect(grok.windows.map(win => win.usedPercent)).toEqual([25, 0, 100])
    expect(parseGrokUsageOutput('{"remainingPercent":0}').windows[0].usedPercent).toBe(100)
    expect(parseClaudeUsageOutput('Balance: $10 / $50 available').extraUsageText).toBeUndefined()
    const claude = parseClaudeUsageOutput('Current session\n75% left\nCurrent week\n10% remaining')
    expect(claude.windows.map(win => win.usedPercent)).toEqual([25, 90])
    expect(parseClaudeUsageOutput('Extra usage: $0 / $50 spent')).toMatchObject({
      extraUsageText: '$0 / $50', windows: [],
    })
  })

  it('merges Kimi ratio and count formats and falls back to remaining when used is missing', () => {
    const quota = parseKimiUsagePayload({
      usages: { limit_5h: { used_ratio: '0.34' }, limit_7d: { used_ratio: null }, limit_month_code: { used_ratio: 0 } },
      limits: [
        { window: { duration: 300, timeUnit: 'MINUTE' }, detail: { limit: 100, used: 20 } },
        { window: { duration: 7, timeUnit: 'DAY' }, detail: { limit: 100, used: null, remaining: 70 } },
        { detail: { limit: 100, used: '', remaining: null } },
      ],
    })
    expect(quota.windows.map(win => [win.label, win.usedPercent])).toEqual([['5h', 34], ['Code · Month', 0], ['7d', 30]])
  })

  it('fetches live Antigravity quota via loadCodeAssist and retrieveUserQuotaSummary', async () => {
    const home = await makeTempHome()
    await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true })
    await writeFile(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({
      token: { access_token: 'agy-tok', refresh_token: 'agy-ref', expiry: new Date(Date.now() + 3600_000).toISOString() },
      id_token_email: 'agy@studio.dev',
    }))

    const fetchImpl = (async (input: string | URL) => {
      const url = String(input)
      if (url.includes(':loadCodeAssist')) {
        return new Response(JSON.stringify({
          cloudaicompanionProject: 'aicode-consumers',
          paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
        }), { status: 200 })
      }
      if (url.includes(':retrieveUserQuotaSummary')) {
        return new Response(JSON.stringify({
          groups: [{
            displayName: 'Gemini Models',
            buckets: [{ bucketId: 'g5h', window: '5h', remainingFraction: 0.8, resetTime: '2026-11-30T15:00:00Z' }],
          }],
        }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const entry = await getCodingAgentTelemetry('antigravity', {
      home,
      env: {},
      platform: 'linux',
      fetchImpl,
    })
    expect(entry.account.signedIn).toBe(true)
    expect(entry.account.label).toBe('agy@studio.dev')
    expect(entry.account.plan).toBe('Google AI Pro')
    expect(entry.quota.windows[0]).toMatchObject({ usedPercent: 20 })
  })

  it('refetches after a native account switch and never falls back to the previous account', async () => {
    const home = await makeTempHome()
    await mkdir(join(home, '.codex'))
    const select = async (email: string) => {
      const token = makeJwt({ email })
      await writeFile(join(home, '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: token } }))
    }
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(Response.json({ rate_limit: { primary_window: { used_percent: 18 } } }))
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ rate_limit: { primary_window: { used_percent: 92 } } }))
    const options = { home, env: {}, fetchImpl }
    await select('A')
    await getCodingAgentTelemetry('codex', options)
    await select('B')
    const failed = await getCodingAgentTelemetry('codex', options)
    expect(failed.quota).toMatchObject({ windows: [], error: 'HTTP 503' })
    expect(failed.quota.asOf).toBeUndefined()
    expect((await getCodingAgentTelemetry('codex', options)).quota.windows[0].usedPercent).toBe(92)
    expect((await getCodingAgentTelemetry('codex', options)).quota.windows[0].usedPercent).toBe(92)
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('preserves cached windows with asOf when live refresh fails', async () => {
    const home = await makeTempHome()
    await mkdir(join(home, '.codex'), { recursive: true })
    const token = makeJwt({ email: 'dev@example.com', exp: Math.floor(Date.now() / 1000) + 3600 })
    await writeFile(join(home, '.codex', 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { id_token: token, access_token: token, refresh_token: 'r' },
    }))

    let fail = false
    const fetchImpl = (async () => {
      if (fail) return new Response('rate limited', { status: 429 })
      return new Response(JSON.stringify({
        plan_type: 'plus',
        rate_limit: { primary_window: { used_percent: 22, limit_window_seconds: 18000 } },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch

    const first = await getCodingAgentTelemetry('codex', { home, env: {}, fetchImpl, now: () => new Date('2026-11-30T10:00:00Z') })
    expect(first.quota.windows[0].usedPercent).toBe(22)
    expect(first.account.plan).toBe('Plus')

    fail = true
    const second = await getCodingAgentTelemetry('codex', {
      home,
      env: {},
      fetchImpl,
      refresh: true,
      now: () => new Date('2026-11-30T10:05:00Z'),
    })
    expect(second.quota.windows[0].usedPercent).toBe(22)
    expect(second.quota.asOf).toBe('2026-11-30T10:00:00.000Z')
    expect(second.quota.error).toContain('429')
  })
})

describe('coding-agent interactive login flows', () => {
  it('completes Codex device login and persists auth.json', async () => {
    const home = await makeTempHome()
    const idToken = makeJwt({
      email: 'new-codex@example.com',
      'https://api.openai.com/auth': { chatgpt_plan_type: 'pro', chatgpt_account_id: 'acct_999' },
      exp: Math.floor(Date.now() / 1000) + 3600,
    })

    const fetchImpl = (async (input: string | URL) => {
      const url = String(input)
      if (url.endsWith('/deviceauth/usercode')) {
        return new Response(JSON.stringify({ device_auth_id: 'dev_1', user_code: 'CODE-9876', interval: 0 }), { status: 200 })
      }
      if (url.endsWith('/deviceauth/token')) {
        return new Response(JSON.stringify({ authorization_code: 'auth_code', code_verifier: 'verifier' }), { status: 200 })
      }
      if (url.endsWith('/oauth/token')) {
        return new Response(JSON.stringify({ id_token: idToken, access_token: idToken, refresh_token: 'refresh_1' }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const started = await startCodingAgentLogin('codex', { userId: 1, home, env: {}, fetchImpl, pollFloorMs: 10 })
    await expect(startCodingAgentLogin('codex', { userId: 2, home, env: {}, fetchImpl })).rejects.toMatchObject({ status: 409 })
    expect(getCodingAgentLoginSession(started.id, 2)).toBeNull()
    expect(cancelCodingAgentLogin(started.id, 2)).toEqual({ canceled: false })
    expect(started.mode).toBe('device')
    expect(started.code).toBe('CODE-9876')
    expect(started.url).toContain('/codex/device')

    for (let i = 0; i < 30; i++) {
      const current = getCodingAgentLoginSession(started.id, 1)
      if (current?.state === 'done') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }

    const final = getCodingAgentLoginSession(started.id, 1)
    expect(final?.state).toBe('done')
    expect(final?.user).toBe('new-codex@example.com')
    expect(final?.plan).toBe('Pro')

    const saved = JSON.parse(await readFile(join(home, '.codex', 'auth.json'), 'utf8'))
    expect(saved.auth_mode).toBe('chatgpt')
    expect(saved.tokens.account_id).toBe('acct_999')
  })

  it('launches npm shims through the Windows command processor and native binaries directly', () => {
    const shim = commandExecution('C:\\Program Files\\copilot.cmd', ['login', '--device-code'], 'win32')
    expect(shim.command).toBe(process.env.comspec || 'cmd.exe')
    expect(shim.windowsVerbatimArguments).toBe(true)
    expect(shim.args.slice(0, 3)).toEqual(['/d', '/s', '/c'])
    expect(commandExecution('/usr/local/bin/copilot', ['login'], 'darwin')).toEqual({
      command: '/usr/local/bin/copilot', args: ['login'],
    })
  })

  it('starts and cancels the native Copilot device-code command', async () => {
    const home = await makeTempHome()
    const windows = process.platform === 'win32'
    const command = join(home, windows ? 'copilot.cmd' : 'copilot')
    const fixture = join(home, 'copilot.cjs')
    await writeFile(fixture, `if (process.argv.slice(2).join(' ') !== 'login --device-code') process.exit(2)
console.log('Enter one-time code: GH12-3456 at https://github.com/login/device')
setInterval(() => {}, 10_000)
`)
    await writeFile(command, windows
      ? `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`)
    await chmod(command, 0o700)
    const started = await startCodingAgentLogin('copilot', { userId: 1, home, command, env: {} })
    try {
      expect(started).toMatchObject({ state: 'waiting', mode: 'device', code: 'GH12-3456', url: 'https://github.com/login/device' })
    } finally {
      expect(cancelCodingAgentLogin(started.id, 1)).toEqual({ canceled: true })
    }
    expect(getCodingAgentLoginSession(started.id, 1)).toBeNull()
  })
})

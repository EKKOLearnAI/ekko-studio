import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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
      claudeCommand: 'claude',
    })
    expect(account.signedIn).toBe(true)
    expect(account.label).toBe('claude@example.com')
    expect(account.plan).toBe('Max')
    expect(account.canLogin).toBe(true)
    expect(JSON.stringify(account)).not.toContain('claude-secret')
  })

  it('detects Copilot login from apps.json', async () => {
    const home = await makeTempHome()
    await mkdir(join(home, '.config', 'github-copilot'), { recursive: true })
    await writeFile(join(home, '.config', 'github-copilot', 'apps.json'), JSON.stringify({
      'github.com:Iv1.b507a08c87ecfe98': {
        user: 'octocat',
        oauth_token: 'ghu_secret_token',
      },
    }))

    const account = await detectCodingAgentAccount('copilot', { home, env: {} })
    expect(account.signedIn).toBe(true)
    expect(account.label).toBe('octocat')
    expect(account.canLogin).toBe(true)
    expect(JSON.stringify(account)).not.toContain('ghu_secret_token')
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

    const account = await detectCodingAgentAccount('grok', { home, env: {}, grokCommand: 'grok' })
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
      cursorCommand: 'agent',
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

  it('detects Qoder, CodeBuddy, Kimi, and Pi accounts and login modes', async () => {
    const home = await makeTempHome()
    await mkdir(join(home, '.pi', 'agent'), { recursive: true })
    await writeFile(join(home, '.pi', 'agent', 'auth.json'), JSON.stringify({
      anthropic: { key: 'pi-secret' },
      openai: { key: 'pi-secret-2' },
    }))

    const qoderSignedIn = await detectCodingAgentAccount('qoder', {
      home,
      env: {},
      qoderCommand: 'qoder',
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

    const kimiUnsigned = await detectCodingAgentAccount('kimi', { home, env: {}, kimiCommand: 'kimi' })
    expect(kimiUnsigned.canLogin).toBe(true)
    expect(kimiUnsigned.loginMode).toBe('device')

    const piSignedIn = await detectCodingAgentAccount('pi', { home, env: {} })
    expect(piSignedIn.signedIn).toBe(true)
    expect(piSignedIn.label).toBe('anthropic +1')
    expect(piSignedIn.canLogin).toBe(true)
    expect(piSignedIn.loginMode).toBe('terminal')
    expect(JSON.stringify(piSignedIn)).not.toContain('pi-secret')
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
    expect(quota.balanceText).toBe('$4.20 / $50.00')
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
      { id: 'agy-model-gemini', label: 'Gemini · 5h', usedPercent: 35, resetsAt: '2026-11-30T15:00:00.000Z' },
      { id: 'agy-model-other', label: 'Claude / GPT · 5h', usedPercent: 75, resetsAt: undefined },
    ])
  })

  it('parses Copilot, Kimi, ZCode, OpenCode Go, and Grok quota payloads', () => {
    const copilot = parseCopilotUsagePayload({
      copilot_plan: 'individual_pro',
      quota_reset_date_utc: '2026-12-01T00:00:00Z',
      quota_snapshots: {
        premium_interactions: { percent_remaining: 60, entitlement: 300, remaining: 180 },
      },
    })
    expect(copilot.plan).toBe('Pro+')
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

    const started = await startCodingAgentLogin('codex', { home, env: {}, fetchImpl, pollFloorMs: 10 })
    expect(started.mode).toBe('device')
    expect(started.code).toBe('CODE-9876')
    expect(started.url).toContain('/codex/device')

    for (let i = 0; i < 30; i++) {
      const current = getCodingAgentLoginSession(started.id)
      if (current?.state === 'done') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }

    const final = getCodingAgentLoginSession(started.id)
    expect(final?.state).toBe('done')
    expect(final?.user).toBe('new-codex@example.com')
    expect(final?.plan).toBe('Pro')

    const saved = JSON.parse(await readFile(join(home, '.codex', 'auth.json'), 'utf8'))
    expect(saved.auth_mode).toBe('chatgpt')
    expect(saved.tokens.account_id).toBe('acct_999')
  })

  it('supports canceling an active Copilot device login session', async () => {
    const home = await makeTempHome()
    const fetchImpl = (async (input: string | URL) => {
      const url = String(input)
      if (url.includes('/device/code')) {
        return new Response(JSON.stringify({ device_code: 'dc_1', user_code: 'GH-1234', verification_uri: 'https://github.com/login/device', interval: 60 }), { status: 200 })
      }
      return new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 200 })
    }) as typeof fetch

    const started = await startCodingAgentLogin('copilot', { home, env: {}, fetchImpl, pollFloorMs: 5000 })
    expect(started.code).toBe('GH-1234')
    expect(cancelCodingAgentLogin(started.id)).toEqual({ canceled: true })
    expect(getCodingAgentLoginSession(started.id)).toBeNull()
  })
})

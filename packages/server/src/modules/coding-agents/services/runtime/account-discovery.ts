import { execFile } from 'node:child_process'
import { createDecipheriv, createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { commandExecution } from '../../../studio/public/windows-command'
import { accountRpc, type AccountCliOptions } from './account-cli'
import { promisify } from 'node:util'
import type { CodingAgentRuntime } from '../../../studio/contracts/agents/runtime'
import { getCodingAgentGlobalHome } from '../../../studio/public/coding-agent-global-home'
import type { CodingAgentAccountStatus } from '../../contracts/telemetry'

const execFileAsync = promisify(execFile)

export interface DetectedCodingAgentCredential {
  account: CodingAgentAccountStatus
  accessToken?: string
  accessTokenExpiresAt?: number
  accessTokenExpired?: boolean
  discoveryFailed?: boolean
  accountId?: string
  apiKey?: string
  baseUrl?: string
}

export interface AccountDiscoveryOptions extends AccountCliOptions {
  now?: () => Date
  antigravityUnifiedDefault?: () => Promise<boolean | undefined>
  cursorCli?: 'grok-build'
  platform?: NodeJS.Platform
  username?: string
  readKeychain?: (service: string, account?: string) => Promise<string | null>
  execJson?: (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<unknown | null>
  execText?: (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string | null>
}

export function decodeJwtPayload(token: string): Record<string, any> | null {
  const parts = String(token || '').split('.')
  if (parts.length < 2) return null
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'))
  } catch {
    return null
  }
}

export function formatPlanLabel(raw?: string | null): string | undefined {
  const value = String(raw || '').trim()
  if (!value) return undefined
  const lower = value.toLowerCase()
  if (['none', 'null', 'undefined', 'unknown', 'n/a', 'default'].includes(lower)) return undefined
  const known: Record<string, string> = {
    free: 'Free',
    plus: 'Plus',
    pro: 'Pro',
    pro_plus: 'Pro+',
    'pro+': 'Pro+',
    ultra: 'Ultra',
    promax: 'Pro Max',
    prolite: 'Pro Lite',
    max: 'Max',
    team: 'Team',
    business: 'Business',
    enterprise: 'Enterprise',
    individual: 'Pro',
    individual_pro: 'Pro+',
    copilot_free: 'Free',
    copilot_for_individuals: 'Pro',
    copilot_for_business: 'Business',
    copilot_enterprise: 'Enterprise',
    claude_pro: 'Pro',
    claude_max: 'Max',
    claude_max_5x: 'Max 5x',
    claude_max_20x: 'Max 20x',
    claude_team: 'Team',
    claude_enterprise: 'Enterprise',
    'free-tier': 'Free',
    'standard-tier': 'Standard',
    'g1-pro-tier': 'Google AI Pro',
    'g1-ultra-tier': 'Google AI Ultra',
  }
  if (known[lower]) return known[lower]
  return value
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, char => char.toUpperCase())
}

function stripAnsi(input: string): string {
  // eslint-disable-next-line no-control-regex
  return input.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
}

async function readJsonFile(path: string): Promise<Record<string, any> | null> {
  try {
    const raw = await readFile(path, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

async function readTextFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

async function defaultReadMacKeychain(service: string, account?: string): Promise<string | null> {
  if (process.platform !== 'darwin') return null
  try {
    const args = ['find-generic-password', '-s', service]
    if (account) args.push('-a', account)
    args.push('-w')
    const { stdout } = await execFileAsync('/usr/bin/security', args, {
      timeout: 2500,
      maxBuffer: 256 * 1024,
    })
    return stdout.trim() || null
  } catch {
    return null
  }
}

async function defaultExecText(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    const execution = commandExecution(command, args)
    const { stdout } = await execFileAsync(execution.command, execution.args, {
      windowsVerbatimArguments: execution.windowsVerbatimArguments,
      env,
      timeout: 5000,
      maxBuffer: 256 * 1024,
    })
    return stdout
  } catch {
    return null
  }
}

async function defaultExecJson(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<unknown | null> {
  const stdout = await defaultExecText(command, args, env)
  if (!stdout) return null
  const cleaned = stripAnsi(stdout).trim()
  const start = cleaned.indexOf('{')
  const slice = start >= 0 ? cleaned.slice(start) : cleaned
  try {
    return JSON.parse(slice)
  } catch {
    return null
  }
}

function nowIso(): string {
  return new Date().toISOString()
}

function isJwtExpired(payload: Record<string, any> | null): boolean {
  const exp = Number(payload?.exp)
  if (!Number.isFinite(exp) || exp <= 0) return false
  return exp * 1000 <= Date.now()
}

export function decodeGoKeyringSecret(raw: string): string {
  const value = String(raw || '').trim()
  if (value.startsWith('go-keyring-base64:')) {
    try {
      return Buffer.from(value.slice('go-keyring-base64:'.length), 'base64').toString('utf8')
    } catch {
      return value
    }
  }
  if (value.startsWith('go-keyring-encoded:')) {
    try {
      return Buffer.from(value.slice('go-keyring-encoded:'.length), 'hex').toString('utf8')
    } catch {
      return value
    }
  }
  return value
}

export function decryptZcodeValue(secret: Buffer, encrypted: string): string | null {
  if (!encrypted.startsWith('enc:v1:')) return null
  const parts = encrypted.slice('enc:v1:'.length).split('.')
  if (parts.length !== 3) return null
  try {
    const iv = Buffer.from(parts[0], 'base64url')
    const tag = Buffer.from(parts[1], 'base64url')
    const ciphertext = Buffer.from(parts[2], 'base64url')
    const decipher = createDecipheriv('aes-256-gcm', secret, iv)
    decipher.setAuthTag(tag)
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    return plain.toString('utf8')
  } catch {
    return null
  }
}

function deriveZcodeSecret(home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, explicitUsername?: string): Buffer {
  const explicit = env.ZCODE_CREDENTIAL_SECRET?.trim()
  let seed = explicit || ''
  if (!seed) {
    let username = explicitUsername ?? ''
    if (!username) {
      try {
        username = userInfo().username || ''
      } catch {
        username = env.USER || env.USERNAME || ''
      }
    }
    const slashIdx = username.lastIndexOf('\\')
    if (slashIdx >= 0) username = username.slice(slashIdx + 1)
    const platformName = platform === 'win32' ? 'win32' : platform
    seed = `zcode-credential-fallback:${platformName}:${home}:${username}`
  }
  return createHash('sha256').update(seed, 'utf8').digest()
}

async function detectCodex(home: string, env: NodeJS.ProcessEnv): Promise<DetectedCodingAgentCredential> {
  const codexHome = env.CODEX_HOME?.trim() || join(home, '.codex')
  const auth = await readJsonFile(join(codexHome, 'auth.json'))
  const baseAccount: CodingAgentAccountStatus = {
    supported: true,
    signedIn: false,
    canLogin: true,
    loginMode: 'device',
    checkedAt: nowIso(),
  }

  if (!auth) return { account: baseAccount }

  const tokens = auth.tokens && typeof auth.tokens === 'object' ? auth.tokens : null
  const accessToken = typeof tokens?.access_token === 'string' ? tokens.access_token.trim() : ''
  const idToken = typeof tokens?.id_token === 'string' ? tokens.id_token.trim() : ''
  const accountId = typeof tokens?.account_id === 'string' ? tokens.account_id.trim() : ''
  const apiKey = typeof auth.OPENAI_API_KEY === 'string' ? auth.OPENAI_API_KEY.trim() : ''

  if (accessToken) {
    const idClaims = decodeJwtPayload(idToken) || decodeJwtPayload(accessToken)
    const accessClaims = decodeJwtPayload(accessToken)
    const authClaim = (idClaims?.['https://api.openai.com/auth'] || accessClaims?.['https://api.openai.com/auth'] || {}) as Record<string, any>
    const email = typeof idClaims?.email === 'string'
      ? idClaims.email.trim()
      : typeof authClaim?.email === 'string'
        ? authClaim.email.trim()
        : undefined
    const plan = formatPlanLabel(authClaim?.chatgpt_plan_type || idClaims?.chatgpt_plan_type)
    const expired = isJwtExpired(accessClaims) && !tokens?.refresh_token
    return {
      account: {
        ...baseAccount,
        signedIn: true,
        label: email || 'ChatGPT',
        plan,
        expired,
        source: 'codex-auth-json',
      },
      accessToken,
      accountId: accountId || (typeof authClaim?.chatgpt_account_id === 'string' ? authClaim.chatgpt_account_id : undefined),
    }
  }

  if (apiKey) {
    return {
      account: {
        ...baseAccount,
        signedIn: true,
        label: 'API Key',
        source: 'codex-api-key',
      },
      apiKey,
    }
  }

  return { account: baseAccount }
}

async function detectClaudeCode(
  home: string,
  env: NodeJS.ProcessEnv,
  options: AccountDiscoveryOptions,
): Promise<DetectedCodingAgentCredential> {
  const claudeConfigDir = env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude')
  const baseAccount: CodingAgentAccountStatus = {
    supported: true,
    signedIn: false,
    canLogin: Boolean(options.command),
    loginMode: 'cli',
    checkedAt: nowIso(),
  }

  const claudeJson = await readJsonFile(join(home, '.claude.json'))
  const oauthAccount = claudeJson?.oauthAccount && typeof claudeJson.oauthAccount === 'object'
    ? claudeJson.oauthAccount as Record<string, any>
    : null

  let credentials = await readJsonFile(join(claudeConfigDir, '.credentials.json'))
  if (!credentials && (options.platform || process.platform) === 'darwin') {
    const keychainReader = options.readKeychain || defaultReadMacKeychain
    const rawKeychain = await keychainReader('Claude Code-credentials')
    if (rawKeychain) {
      try {
        const parsed = JSON.parse(rawKeychain)
        if (parsed && typeof parsed === 'object') credentials = parsed
      } catch { /* ignore non-JSON keychain payloads */ }
    }
  }

  const claudeOauth = credentials?.claudeAiOauth && typeof credentials.claudeAiOauth === 'object'
    ? credentials.claudeAiOauth as Record<string, any>
    : null

  const accessToken = typeof claudeOauth?.accessToken === 'string' ? claudeOauth.accessToken.trim() : ''
  const expiresAt = Number(claudeOauth?.expiresAt || 0)
  const hasRefresh = typeof claudeOauth?.refreshToken === 'string' && claudeOauth.refreshToken.trim().length > 0
  const expired = Boolean(expiresAt > 0 && expiresAt <= Date.now() && !hasRefresh)
  const email = typeof oauthAccount?.emailAddress === 'string' ? oauthAccount.emailAddress.trim() : ''
  const plan = formatPlanLabel(
    claudeOauth?.subscriptionType ||
    claudeOauth?.rateLimitTier ||
    oauthAccount?.billingType,
  )

  if (accessToken || email) {
    return {
      account: {
        ...baseAccount,
        signedIn: true,
        label: email || 'Claude',
        plan,
        expired,
        source: claudeOauth ? 'claude-credentials' : 'claude-profile',
      },
      accessToken: accessToken || undefined,
    }
  }

  if (options.command) {
    const execJson = options.execJson || defaultExecJson
    const status = await execJson(options.command, ['auth', 'status', '--json'], env) as Record<string, any> | null
    if (status && (status.loggedIn === true || status.authenticated === true)) {
      return {
        account: {
          ...baseAccount,
          signedIn: true,
          label: String(status.email || status.account || status.user || 'Claude'),
          plan: formatPlanLabel(status.subscriptionType || status.plan),
          source: 'claude-cli',
        },
      }
    }
  }

  return { account: baseAccount }
}

async function detectCopilot(options: AccountDiscoveryOptions): Promise<DetectedCodingAgentCredential> {
  const auth = await accountRpc(options, 'auth.getStatus').catch(() => null)
  const signedIn = auth?.isAuthenticated === true
  const login = typeof auth?.login === 'string' ? auth.login.trim() : ''
  return {
    account: {
      supported: true, signedIn, canLogin: Boolean(options.command), loginMode: 'device', checkedAt: nowIso(),
      ...(signedIn && { label: login || 'GitHub Copilot', plan: formatPlanLabel(auth.copilotPlan), source: 'copilot-cli' }),
    },
    accountId: signedIn && login ? JSON.stringify([auth.host || 'github.com', login]) : undefined,
  }
}

// agy 1.5.29 opts in to the marked session. 1.5.30 selects it by default.
// Never probe the inactive slot: it can belong to a different Google account.
async function useUnifiedSession(marker: string, env: NodeJS.ProcessEnv, options: AccountDiscoveryOptions) {
  try {
    await stat(marker)
  } catch (error: any) {
    return error.code === 'ENOENT' ? false : undefined
  }
  const override = env.AGY_UNIFIED_LOGIN?.toLowerCase()
  if (override) return ['true', '1', 'on'].includes(override)
  return options.antigravityUnifiedDefault?.().catch(() => undefined)
}

async function detectAntigravity(
  home: string,
  env: NodeJS.ProcessEnv,
  options: AccountDiscoveryOptions,
): Promise<DetectedCodingAgentCredential> {
  const baseAccount: CodingAgentAccountStatus = {
    supported: true,
    signedIn: false,
    canLogin: true,
    loginMode: 'terminal',
    checkedAt: nowIso(),
  }

  const apiKey = env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() || ''
  if (apiKey) {
    return {
      account: {
        ...baseAccount,
        signedIn: true,
        label: 'API Key',
        source: 'antigravity-env',
      },
      apiKey,
    }
  }

  const platform = options.platform || process.platform
  const tokenFile = join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
  // Linux agy marks the file beside the token. A root marker can outlive logout there.
  const marker = platform === 'linux'
    ? tokenFile + '-unified-session'
    : join(home, '.gemini', 'antigravity-unified-session')
  const unified = await useUnifiedSession(marker, env, options)
  const unreadable = { account: { ...baseAccount, supported: false }, discoveryFailed: true }
  if (unified === undefined) return unreadable
  const suffix = unified ? '-unified' : ''
  let rawSecret: string | null = null
  let source = 'antigravity-token-file' + suffix

  if (platform === 'darwin') {
    const keychainReader = options.readKeychain || defaultReadMacKeychain
    const fromKeychain = await keychainReader('gemini', 'antigravity' + suffix)
    if (fromKeychain) {
      rawSecret = decodeGoKeyringSecret(fromKeychain)
      source = 'antigravity-keychain' + suffix
    }
  }

  if (!rawSecret) {
    try {
      rawSecret = decodeGoKeyringSecret(await readFile(tokenFile + suffix, 'utf8'))
    } catch (error: any) {
      return error.code === 'ENOENT' ? { account: baseAccount } : unreadable
    }
  }

  if (rawSecret) {
    try {
      const parsed = JSON.parse(rawSecret) as Record<string, any>
      const nested = parsed?.token && typeof parsed.token === 'object' && !Array.isArray(parsed.token)
      if (unified && (!nested || parsed.auth_method !== 'consumer')) return unreadable
      const tok = nested ? parsed.token : parsed
      const accessToken = typeof tok?.access_token === 'string' ? tok.access_token.trim() : ''
      const hasRefresh = typeof tok?.refresh_token === 'string' && Boolean(tok.refresh_token.trim())
      if (unified && !hasRefresh) return { account: baseAccount }
      const idEmail = typeof parsed?.id_token_email === 'string' ? parsed.id_token_email.trim() : ''
      const jwtClaims = accessToken ? decodeJwtPayload(accessToken) : null
      const email = idEmail || (typeof jwtClaims?.email === 'string' ? jwtClaims.email.trim() : '')
      const expiryRaw = tok?.expiry ?? tok?.expiry_date ?? jwtClaims?.exp
      const expiry = typeof expiryRaw === 'string' && /^\d+$/.test(expiryRaw) ? Number(expiryRaw) : expiryRaw
      const expiryMs = typeof expiry === 'number'
        ? (expiry >= 1_000_000_000_000 ? expiry : expiry * 1000)
        : typeof expiry === 'string' ? Date.parse(expiry) : NaN
      const accessTokenExpiresAt = Number.isFinite(expiryMs) ? expiryMs : undefined
      const expired = !accessToken || (accessTokenExpiresAt !== undefined && accessTokenExpiresAt <= (options.now?.().getTime() ?? Date.now()))

      if (accessToken || hasRefresh || email) {
        return {
          account: {
            ...baseAccount,
            signedIn: true,
            label: email || 'Google',
            expired: expired && !hasRefresh,
            source,
          },
          accessToken: accessToken || undefined,
          accessTokenExpiresAt,
          accessTokenExpired: expired,
        }
      }
    } catch { /* Never surface credential contents or JSON errors. */ }
  }

  return unreadable
}

async function detectGrok(
  home: string,
  env: NodeJS.ProcessEnv,
  options: AccountDiscoveryOptions,
): Promise<DetectedCodingAgentCredential> {
  const grokHome = env.GROK_HOME?.trim() || join(home, '.grok')
  const baseAccount: CodingAgentAccountStatus = {
    supported: true,
    signedIn: false,
    canLogin: Boolean(options.command),
    loginMode: 'device',
    checkedAt: nowIso(),
  }

  const auth = await readJsonFile(env.GROK_AUTH_PATH?.trim() || join(grokHome, 'auth.json'))
  let expiredSession: DetectedCodingAgentCredential | undefined
  if (auth) {
    const now = options.now?.().getTime() ?? Date.now()
    for (const scope of Object.keys(auth).sort()) {
      const entry = auth[scope]
      if (!entry || typeof entry !== 'object') continue
      const key = typeof entry.key === 'string' ? entry.key.trim() : ''
      if (!key) continue
      const email = typeof entry.email === 'string' ? entry.email.trim() : ''
      const expiresAt = typeof entry.expires_at === 'string' ? Date.parse(entry.expires_at) : NaN
      const accessTokenExpiresAt = Number.isFinite(expiresAt) ? expiresAt : undefined
      const accessTokenExpired = accessTokenExpiresAt !== undefined && accessTokenExpiresAt <= now
      // Only the CLI should consume a rotating refresh token.
      const renewable = typeof entry.refresh_token === 'string' && Boolean(entry.refresh_token.trim())
      const credential: DetectedCodingAgentCredential = {
        account: {
          ...baseAccount,
          signedIn: true,
          label: email || 'Grok',
          expired: accessTokenExpired && !renewable,
          source: 'grok-auth-json',
        },
        accountId: typeof entry.user_id === 'string' ? entry.user_id.trim() || undefined : undefined,
        accessToken: key,
        accessTokenExpiresAt,
        accessTokenExpired,
      }
      if (!credential.account.expired) return credential
      expiredSession ??= credential
    }
  }

  const apiKey = env.XAI_API_KEY?.trim() || ''
  if (apiKey) {
    return {
      account: {
        ...baseAccount,
        signedIn: true,
        label: 'API Key',
        source: 'grok-env',
      },
      apiKey,
    }
  }

  if (options.cursorCli === 'grok-build' && options.command) {
    // The unified binary can sign in through the existing Cursor account.
    const execJson = options.execJson || defaultExecJson
    const status = await execJson(options.command, ['whoami', '--format', 'json'], env) as Record<string, unknown> | null
    if (status?.isAuthenticated === true) {
      const label = typeof status.userEmail === 'string' ? status.userEmail : 'Grok'
      return { account: { ...baseAccount, signedIn: true, label, source: 'cursor-cli' } }
    }
  }

  return expiredSession ?? { account: baseAccount }
}

async function detectCursor(
  env: NodeJS.ProcessEnv,
  options: AccountDiscoveryOptions,
): Promise<DetectedCodingAgentCredential> {
  const baseAccount: CodingAgentAccountStatus = {
    supported: true,
    signedIn: false,
    canLogin: Boolean(options.command),
    loginMode: 'cli',
    checkedAt: nowIso(),
  }

  if (options.command) {
    const execJson = options.execJson || defaultExecJson
    const about = await execJson(options.command, ['about', '--format', 'json'], env) as Record<string, any> | null
    const email = typeof about?.userEmail === 'string' ? about.userEmail.trim() : ''
    const tier = typeof about?.subscriptionTier === 'string' ? about.subscriptionTier.trim() : ''
    if (email) {
      return {
        account: {
          ...baseAccount,
          signedIn: true,
          label: email,
          plan: formatPlanLabel(tier),
          source: 'cursor-cli',
        },
      }
    }
  }

  const apiKey = env.CURSOR_API_KEY?.trim() || ''
  if (apiKey) {
    return {
      account: {
        ...baseAccount,
        signedIn: true,
        label: 'API Key',
        source: 'cursor-env',
      },
      apiKey,
    }
  }

  return { account: baseAccount }
}

async function detectZcode(
  home: string,
  env: NodeJS.ProcessEnv,
  options: AccountDiscoveryOptions,
): Promise<DetectedCodingAgentCredential> {
  const baseAccount: CodingAgentAccountStatus = {
    supported: true,
    signedIn: false,
    canLogin: true,
    loginMode: 'terminal',
    checkedAt: nowIso(),
  }

  const dataBase = env.ZCODE_DATA_BASE_DIR?.trim() || home
  const zcodeDir = join(dataBase, '.zcode', 'v2')
  const store = await readJsonFile(join(zcodeDir, 'credentials.json'))
  if (!store) return { account: baseAccount }

  const platform = options.platform || process.platform
  const secret = deriveZcodeSecret(home, env, platform, options.username)

  let apiKey = ''
  let baseUrl = 'https://api.z.ai/api/anthropic'
  for (const [name, raw] of Object.entries(store)) {
    if (typeof raw !== 'string') continue
    if (!name.includes(':coding-plan:') || !name.endsWith(':api-key')) continue
    const decrypted = decryptZcodeValue(secret, raw)?.trim()
    if (!decrypted || !decrypted.includes('.')) continue
    const candidateBase = name.includes(':bigmodel-')
      ? 'https://open.bigmodel.cn/api/anthropic'
      : 'https://api.z.ai/api/anthropic'
    if (!apiKey || (candidateBase.includes('api.z.ai') && !baseUrl.includes('api.z.ai'))) {
      apiKey = decrypted
      baseUrl = candidateBase
    }
  }

  if (!apiKey) {
    const cfg = await readJsonFile(join(zcodeDir, 'config.json'))
    const providers = cfg?.provider && typeof cfg.provider === 'object' ? cfg.provider as Record<string, any> : null
    if (providers) {
      const candidates: Array<{ ids: string[]; base: string }> = [
        { ids: ['builtin:zai-coding-plan', 'account:zai-individual-coding-plan'], base: 'https://api.z.ai/api/anthropic' },
        { ids: ['builtin:bigmodel-coding-plan', 'account:bigmodel-individual-coding-plan'], base: 'https://open.bigmodel.cn/api/anthropic' },
      ]
      for (const group of candidates) {
        for (const providerId of group.ids) {
          let rawKey = typeof providers[providerId]?.options?.apiKey === 'string'
            ? providers[providerId].options.apiKey.trim()
            : ''
          if (rawKey.startsWith('enc:')) {
            rawKey = decryptZcodeValue(secret, rawKey)?.trim() || ''
          }
          if (rawKey.includes('.') && !/[\s{$]/.test(rawKey)) {
            apiKey = rawKey
            baseUrl = group.base
            break
          }
        }
        if (apiKey) break
      }
    }
  }

  let jwt = ''
  if (typeof store.zcodejwttoken === 'string') {
    const decrypted = decryptZcodeValue(secret, store.zcodejwttoken)?.trim()
    if (decrypted) jwt = decrypted.replace(/^Bearer\s+/i, '').trim()
  }

  if (!apiKey && !jwt) return { account: baseAccount }

  let label = ''
  for (const keyName of ['oauth:zai:user_info', 'oauth:bigmodel:user_info']) {
    if (label) break
    const raw = store[keyName]
    if (typeof raw !== 'string') continue
    const decrypted = decryptZcodeValue(secret, raw)
    if (!decrypted) continue
    try {
      const info = JSON.parse(decrypted) as { email?: string; name?: string; user_id?: string }
      const email = String(info.email || '').replace(/@phone\.local$/i, '').trim()
      label = email || String(info.name || '').trim() || String(info.user_id || '').trim()
    } catch { /* ignore invalid user info */ }
  }

  return {
    account: {
      ...baseAccount,
      signedIn: true,
      label: label || 'ZCode',
      source: 'zcode-credentials',
    },
    apiKey: apiKey || undefined,
    accessToken: jwt || undefined,
    baseUrl,
  }
}

export function kimiQuotaBaseUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const base = value.trim().replace(/\/+$/, '')
  return ['https://api.kimi.com/coding/v1', 'https://api.kimi.ai/coding/v1'].includes(base) ? base : undefined
}

async function detectKimi(home: string, env: NodeJS.ProcessEnv, options: AccountDiscoveryOptions): Promise<DetectedCodingAgentCredential> {
  const account: CodingAgentAccountStatus = {
    supported: true, signedIn: false, canLogin: true,
    loginMode: options.command ? 'device' : 'terminal', checkedAt: nowIso(),
  }
  if (env.KIMI_MODEL_BASE_URL && env.KIMI_MODEL_API_KEY?.trim()) {
    const baseUrl = kimiQuotaBaseUrl(env.KIMI_MODEL_BASE_URL)
    return {
      account: { ...account, signedIn: true, label: 'API Key', source: 'kimi-env' },
      apiKey: baseUrl ? env.KIMI_MODEL_API_KEY.trim() : undefined, baseUrl,
    }
  }
  const root = env.KIMI_CODE_HOME?.trim() || join(home, '.kimi-code')
  const content = await readTextFile(join(root, 'config.toml'))
  let config: Record<string, any>
  try { config = parseToml(content || '') } catch { return { account } }

  const providers = config.providers || {}
  const selectedModel = config.models?.[config.default_model]
  const selected = selectedModel?.provider || config.default_provider || 'managed:kimi-code'
  const provider = Object.hasOwn(providers, selected) ? providers[selected] : undefined
  if (!provider) return { account }
  const managed = selected === 'managed:kimi-code'
  const baseUrl = kimiQuotaBaseUrl(managed ? env.KIMI_CODE_BASE_URL || provider.base_url : provider.base_url)
  if (managed && provider.oauth?.storage === 'file') {
    const slot = /^oauth\/(kimi-code(?:-env-[a-f0-9]{16})?)$/.exec(String(provider.oauth.key || ''))?.[1]
    if (!slot) return { account }
    const credentials = await readJsonFile(join(root, 'credentials', `${slot}.json`))
    const token = credentials?.access_token
    if (typeof token !== 'string' || !token.trim()) return { account }
    return {
      account: { ...account, signedIn: true, label: 'Kimi Code', source: 'kimi-oauth' },
      accessToken: baseUrl ? token : undefined, baseUrl,
    }
  }
  const key = provider.api_key_env ? env[provider.api_key_env] : provider.api_key
  if (typeof key !== 'string' || !key.trim()) return { account }
  return {
    account: { ...account, signedIn: true, label: selected, source: 'kimi-config' },
    apiKey: baseUrl ? key.trim() : undefined, baseUrl,
  }
}

async function detectQwen(home: string): Promise<DetectedCodingAgentCredential> {
  const baseAccount: CodingAgentAccountStatus = {
    supported: true,
    signedIn: false,
    canLogin: true,
    loginMode: 'terminal',
    checkedAt: nowIso(),
  }
  const creds = await readJsonFile(join(home, '.qwen', 'oauth_creds.json'))
  const token = typeof creds?.access_token === 'string' ? creds.access_token.trim() : ''
  if (!token) return { account: baseAccount }

  const expiry = Number(creds?.expiry_date || 0)
  const hasRefresh = typeof creds?.refresh_token === 'string' && creds.refresh_token.trim().length > 0
  return {
    account: {
      ...baseAccount,
      signedIn: true,
      label: typeof creds?.email === 'string' && creds.email.trim() ? creds.email.trim() : 'Qwen OAuth',
      expired: Boolean(expiry > 0 && expiry <= Date.now() && !hasRefresh),
      source: 'qwen-oauth',
    },
    accessToken: token,
  }
}

async function detectOpenCode(home: string, env: NodeJS.ProcessEnv): Promise<DetectedCodingAgentCredential> {
  const baseAccount: CodingAgentAccountStatus = {
    supported: true,
    signedIn: false,
    canLogin: true,
    loginMode: 'terminal',
    checkedAt: nowIso(),
  }
  const dataHome = env.XDG_DATA_HOME?.trim() || join(home, '.local', 'share')
  const auth = await readJsonFile(join(dataHome, 'opencode', 'auth.json'))
  if (!auth) return { account: baseAccount }
  const providers = Object.keys(auth).filter(key => auth[key] && typeof auth[key] === 'object')
  if (!providers.length) return { account: baseAccount }

  const goEntry = auth['opencode-go'] || auth.opencode
  const goKey = typeof goEntry?.key === 'string'
    ? goEntry.key.trim()
    : typeof goEntry?.apiKey === 'string'
      ? goEntry.apiKey.trim()
      : ''

  return {
    account: {
      ...baseAccount,
      signedIn: true,
      label: providers.length === 1 ? providers[0] : `${providers[0]} +${providers.length - 1}`,
      plan: goEntry && auth['opencode-go'] ? 'Go' : undefined,
      source: 'opencode-auth',
    },
    apiKey: goKey || undefined,
  }
}

async function detectQoder(
  env: NodeJS.ProcessEnv,
  options: AccountDiscoveryOptions,
): Promise<DetectedCodingAgentCredential> {
  const baseAccount: CodingAgentAccountStatus = {
    supported: true,
    signedIn: false,
    canLogin: true,
    loginMode: options.command ? 'cli' : 'terminal',
    checkedAt: nowIso(),
  }

  if (options.command) {
    const execJson = options.execJson || defaultExecJson
    const status = await execJson(options.command, ['status', '-o', 'json'], env) as Record<string, any> | null
    if (status && (status.logged_in === true || status.loggedIn === true)) {
      const label = String(status.email || status.user || status.username || status.account || 'Qoder').trim()
      return {
        account: {
          ...baseAccount,
          signedIn: true,
          label: label || 'Qoder',
          plan: formatPlanLabel(status.plan || status.tier || status.subscription),
          source: 'qoder-cli',
        },
      }
    }
  }

  return { account: baseAccount }
}

async function detectCodeBuddy(env: NodeJS.ProcessEnv, options: AccountDiscoveryOptions): Promise<DetectedCodingAgentCredential> {
  const baseAccount: CodingAgentAccountStatus = {
    supported: true,
    signedIn: false,
    canLogin: true,
    loginMode: 'terminal',
    checkedAt: nowIso(),
  }

  const key = env.CODEBUDDY_API_KEY?.trim() || env.CODEBUDDY_AUTH_TOKEN?.trim() || ''
  if (key) {
    return {
      account: {
        ...baseAccount,
        signedIn: true,
        label: 'API Key',
        source: 'codebuddy-env',
      },
      apiKey: key,
    }
  }

  const result = await accountRpc(options, '_codebuddy.ai/getUserInfo').catch(() => null)
  const user = result?.userInfo
  if (user && (user.userId || user.userName || user.userNickname)) {
    return { account: { ...baseAccount, signedIn: true, label: String(user.userNickname || user.userName || user.userId), source: 'codebuddy-cli' } }
  }
  return { account: baseAccount }
}

export async function readCodingAgentCredential(
  id: CodingAgentRuntime,
  options: AccountDiscoveryOptions = {},
): Promise<DetectedCodingAgentCredential> {
  const home = options.home || getCodingAgentGlobalHome()
  const env = options.env || process.env

  switch (id) {
    case 'codex':
      return detectCodex(home, env)
    case 'claude-code':
      return detectClaudeCode(home, env, options)
    case 'copilot':
      return detectCopilot(options)
    case 'antigravity':
      return detectAntigravity(home, env, options)
    case 'grok':
      return detectGrok(home, env, options)
    case 'cursor':
      return options.cursorCli === 'grok-build' ? detectGrok(home, env, options) : detectCursor(env, options)
    case 'zcode':
      return detectZcode(home, env, options)
    case 'kimi':
      return detectKimi(home, env, options)
    case 'qwen':
      return detectQwen(home)
    case 'opencode':
      return detectOpenCode(home, env)
    case 'qoder':
      return detectQoder(env, options)
    case 'codebuddy':
      return detectCodeBuddy(env, options)
    default:
      return {
        account: {
          supported: false,
          signedIn: false,
          checkedAt: nowIso(),
        },
      }
  }
}

export async function detectCodingAgentAccount(
  id: CodingAgentRuntime,
  options: AccountDiscoveryOptions = {},
): Promise<CodingAgentAccountStatus> {
  const detected = await readCodingAgentCredential(id, options)
  return detected.account
}

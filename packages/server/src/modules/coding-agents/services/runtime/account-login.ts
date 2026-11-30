import { randomBytes } from 'node:crypto'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CodingAgentRuntime } from '../../../studio/contracts/agents/runtime'
import { getCodingAgentGlobalHome } from '../../../studio/public/coding-agent-global-home'
import type { CodingAgentLoginSession } from '../../contracts/telemetry'
import { decodeJwtPayload, detectCodingAgentAccount, formatPlanLabel } from './account-discovery'
import { invalidateCodingAgentTelemetryCache } from './account-quota'

const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
const CODEX_ISSUER = 'https://auth.openai.com'
const COPILOT_CLIENT_ID = 'Iv1.b507a08c87ecfe98'
const GITHUB_DEVICE_URL = 'https://github.com/login/device/code'
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token'
const GITHUB_USER_URL = 'https://api.github.com/user'
const LOGIN_TIMEOUT_MS = 10 * 60_000
const CLI_URL_WAIT_MS = 6_000

interface ManagedLoginFlow {
  session: CodingAgentLoginSession
  stop: () => void
  submitInput?: (value: string) => void
  timeout: ReturnType<typeof setTimeout>
  finished: boolean
}

const activeFlows = new Map<string, ManagedLoginFlow>()

export interface LoginFlowOptions {
  home?: string
  env?: NodeJS.ProcessEnv
  claudeCommand?: string
  grokCommand?: string
  cursorCommand?: string
  qoderCommand?: string
  kimiCommand?: string
  fetchImpl?: typeof fetch
  pollFloorMs?: number
}

function stripAnsi(input: string): string {
  // eslint-disable-next-line no-control-regex
  return input.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp-${randomBytes(6).toString('hex')}`
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  await rename(tmpPath, filePath)
}

function finishFlow(flow: ManagedLoginFlow, patch: Partial<CodingAgentLoginSession>): void {
  if (flow.finished) return
  flow.finished = true
  clearTimeout(flow.timeout)
  Object.assign(flow.session, patch)
  try { flow.stop() } catch { /* ignore cleanup errors */ }
  setTimeout(() => {
    if (activeFlows.get(flow.session.id) === flow) activeFlows.delete(flow.session.id)
  }, 5 * 60_000).unref?.()
}

function registerFlow(
  agentId: CodingAgentRuntime,
  mode: CodingAgentLoginSession['mode'],
  stop: () => void,
  submitInput?: (value: string) => void,
): ManagedLoginFlow {
  for (const [id, existing] of activeFlows) {
    if (existing.session.agentId === agentId && !existing.finished) {
      finishFlow(existing, { state: 'canceled' })
      activeFlows.delete(id)
    }
  }
  const id = randomBytes(9).toString('base64url')
  const flow: ManagedLoginFlow = {
    session: { id, agentId, mode, state: 'waiting' },
    stop,
    submitInput,
    finished: false,
    timeout: setTimeout(() => {
      finishFlow(flow, { state: 'failed', error: 'Sign-in timed out; please try again.' })
    }, LOGIN_TIMEOUT_MS),
  }
  flow.timeout.unref?.()
  activeFlows.set(id, flow)
  return flow
}

function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false)
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    timer.unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function startCodexDeviceLogin(options: LoginFlowOptions): Promise<CodingAgentLoginSession> {
  const fetchImpl = options.fetchImpl || fetch
  const home = options.home || getCodingAgentGlobalHome()
  const env = options.env || process.env
  const controller = new AbortController()

  const userCodeRes = await fetchImpl(`${CODEX_ISSUER}/api/accounts/deviceauth/usercode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'codex_cli_rs' },
    body: JSON.stringify({ client_id: CODEX_CLIENT_ID }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!userCodeRes.ok) {
    const text = await userCodeRes.text().catch(() => '')
    throw new Error(`ChatGPT device login unavailable (${userCodeRes.status})${text ? `: ${text.slice(0, 140)}` : ''}`)
  }
  const uc = await userCodeRes.json() as {
    device_auth_id?: string
    user_code?: string
    usercode?: string
    interval?: string | number
  }
  const deviceAuthId = String(uc.device_auth_id || '').trim()
  const userCode = String(uc.user_code || uc.usercode || '').trim()
  if (!deviceAuthId || !userCode) throw new Error('ChatGPT returned no device sign-in code')

  const serverIntervalMs = uc.interval !== undefined && Number.isFinite(Number(uc.interval))
    ? Number(uc.interval) * 1000
    : 5_000
  const pollIntervalMs = Math.max(options.pollFloorMs ?? 5_000, serverIntervalMs)
  const flow = registerFlow('codex', 'device', () => controller.abort())
  flow.session.url = `${CODEX_ISSUER}/codex/device`
  flow.session.code = userCode

  void (async () => {
    let misses = 0
    while (!flow.finished && !controller.signal.aborted) {
      const ok = await sleep(pollIntervalMs, controller.signal)
      if (!ok || flow.finished) return
      try {
        const pollRes = await fetchImpl(`${CODEX_ISSUER}/api/accounts/deviceauth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'codex_cli_rs' },
          body: JSON.stringify({ device_auth_id: deviceAuthId, user_code: userCode }),
          signal: controller.signal,
        })
        if (pollRes.status === 403 || pollRes.status === 404) {
          misses = 0
          continue
        }
        if (!pollRes.ok) {
          finishFlow(flow, { state: 'failed', error: `ChatGPT rejected sign-in (${pollRes.status})` })
          return
        }
        const authPayload = await pollRes.json() as { authorization_code?: string; code_verifier?: string }
        if (!authPayload.authorization_code || !authPayload.code_verifier) {
          finishFlow(flow, { state: 'failed', error: 'ChatGPT returned an incomplete authorization payload' })
          return
        }

        const tokenBody = new URLSearchParams({
          grant_type: 'authorization_code',
          code: authPayload.authorization_code,
          redirect_uri: `${CODEX_ISSUER}/deviceauth/callback`,
          client_id: CODEX_CLIENT_ID,
          code_verifier: authPayload.code_verifier,
        })
        const tokenRes = await fetchImpl(`${CODEX_ISSUER}/oauth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: tokenBody.toString(),
          signal: controller.signal,
        })
        if (!tokenRes.ok) {
          finishFlow(flow, { state: 'failed', error: `ChatGPT token exchange failed (${tokenRes.status})` })
          return
        }
        const tokenData = await tokenRes.json() as {
          id_token?: string
          access_token?: string
          refresh_token?: string
        }
        if (!tokenData.access_token) {
          finishFlow(flow, { state: 'failed', error: 'ChatGPT returned no access token' })
          return
        }

        const idClaims = decodeJwtPayload(tokenData.id_token || tokenData.access_token)
        const authClaim = (idClaims?.['https://api.openai.com/auth'] || {}) as Record<string, any>
        const accountId = typeof authClaim.chatgpt_account_id === 'string' ? authClaim.chatgpt_account_id : ''
        const email = typeof idClaims?.email === 'string' ? idClaims.email : 'ChatGPT'
        const plan = formatPlanLabel(authClaim.chatgpt_plan_type)

        const codexHome = env.CODEX_HOME?.trim() || join(home, '.codex')
        const authFile = join(codexHome, 'auth.json')
        let existing: Record<string, any> = {}
        try {
          existing = JSON.parse(await readFile(authFile, 'utf8'))
        } catch { /* start clean */ }

        const nextAuth = {
          ...existing,
          auth_mode: 'chatgpt',
          tokens: {
            ...(existing.tokens && typeof existing.tokens === 'object' ? existing.tokens : {}),
            id_token: tokenData.id_token || '',
            access_token: tokenData.access_token,
            refresh_token: tokenData.refresh_token || '',
            ...(accountId ? { account_id: accountId } : {}),
          },
          last_refresh: new Date().toISOString(),
        }
        await atomicWriteJson(authFile, nextAuth)
        invalidateCodingAgentTelemetryCache('codex')
        finishFlow(flow, { state: 'done', user: email, plan })
        return
      } catch (error) {
        if (controller.signal.aborted || flow.finished) return
        if (++misses >= 5) {
          finishFlow(flow, { state: 'failed', error: error instanceof Error ? error.message : String(error) })
          return
        }
      }
    }
  })()

  return { ...flow.session }
}

async function startCopilotDeviceLogin(options: LoginFlowOptions): Promise<CodingAgentLoginSession> {
  const fetchImpl = options.fetchImpl || fetch
  const home = options.home || getCodingAgentGlobalHome()
  const env = options.env || process.env
  const controller = new AbortController()

  const deviceRes = await fetchImpl(GITHUB_DEVICE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ client_id: COPILOT_CLIENT_ID, scope: 'read:user' }).toString(),
    signal: AbortSignal.timeout(15_000),
  })
  if (!deviceRes.ok) {
    throw new Error(`GitHub device login unavailable (${deviceRes.status})`)
  }
  const dc = await deviceRes.json() as {
    device_code?: string
    user_code?: string
    verification_uri?: string
    interval?: number
  }
  if (!dc.device_code || !dc.user_code) throw new Error('GitHub returned no device code')

  const serverIntervalMs = dc.interval !== undefined && Number.isFinite(Number(dc.interval))
    ? Number(dc.interval) * 1000
    : 5_000
  let pollIntervalMs = Math.max(options.pollFloorMs ?? 5_000, serverIntervalMs)
  const flow = registerFlow('copilot', 'device', () => controller.abort())
  flow.session.url = dc.verification_uri || 'https://github.com/login/device'
  flow.session.code = dc.user_code

  void (async () => {
    let misses = 0
    while (!flow.finished && !controller.signal.aborted) {
      const ok = await sleep(pollIntervalMs, controller.signal)
      if (!ok || flow.finished) return
      try {
        const tokenRes = await fetchImpl(GITHUB_TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: new URLSearchParams({
            client_id: COPILOT_CLIENT_ID,
            device_code: dc.device_code!,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          }).toString(),
          signal: controller.signal,
        })
        if (!tokenRes.ok) {
          if (++misses >= 5) {
            finishFlow(flow, { state: 'failed', error: `GitHub token polling failed (${tokenRes.status})` })
            return
          }
          continue
        }
        misses = 0
        const tok = await tokenRes.json() as { access_token?: string; error?: string; error_description?: string }
        if (tok.error === 'authorization_pending') continue
        if (tok.error === 'slow_down') {
          pollIntervalMs += 5_000
          continue
        }
        if (tok.error === 'expired_token') {
          finishFlow(flow, { state: 'failed', error: 'Device code expired; please try again.' })
          return
        }
        if (tok.error === 'access_denied') {
          finishFlow(flow, { state: 'failed', error: 'GitHub sign-in was declined.' })
          return
        }
        if (tok.error || !tok.access_token) {
          finishFlow(flow, { state: 'failed', error: tok.error_description || tok.error || 'GitHub returned no token' })
          return
        }

        let username = 'GitHub Copilot'
        try {
          const userRes = await fetchImpl(GITHUB_USER_URL, {
            headers: { Authorization: `token ${tok.access_token}`, Accept: 'application/json', 'User-Agent': 'Ekko-Studio' },
            signal: AbortSignal.timeout(10_000),
          })
          if (userRes.ok) {
            const userJson = await userRes.json() as { login?: string }
            if (userJson.login) username = userJson.login
          }
        } catch { /* fallback to generic label */ }

        const configBase = env.XDG_CONFIG_HOME?.trim() || join(home, '.config')
        const appsPath = join(configBase, 'github-copilot', 'apps.json')
        let existing: Record<string, any> = {}
        try {
          existing = JSON.parse(await readFile(appsPath, 'utf8'))
        } catch { /* start clean */ }

        existing[`github.com:${COPILOT_CLIENT_ID}`] = {
          user: username,
          oauth_token: tok.access_token,
          githubAppId: COPILOT_CLIENT_ID,
        }
        await atomicWriteJson(appsPath, existing)
        invalidateCodingAgentTelemetryCache('copilot')
        finishFlow(flow, { state: 'done', user: username })
        return
      } catch (error) {
        if (controller.signal.aborted || flow.finished) return
        if (++misses >= 5) {
          finishFlow(flow, { state: 'failed', error: error instanceof Error ? error.message : String(error) })
          return
        }
      }
    }
  })()

  return { ...flow.session }
}

interface CliLoginSpec {
  agentId: CodingAgentRuntime
  mode: CodingAgentLoginSession['mode']
  command: string
  args: string[]
  urlRegex: RegExp
  codeRegex?: RegExp
  pasteCallback?: boolean
  extraEnv?: Record<string, string>
  defaultLabel: string
}

async function startManagedCliLogin(
  spec: CliLoginSpec,
  options: LoginFlowOptions,
): Promise<CodingAgentLoginSession> {
  const env = options.env || process.env
  const home = options.home || getCodingAgentGlobalHome()

  const tempDir = await mkdtemp(join(tmpdir(), `ekko-${spec.agentId}-login-`))
  const urlFile = join(tempDir, 'opened-url.txt')
  const isWin = process.platform === 'win32'
  const openerScript = join(tempDir, isWin ? 'open-url.cmd' : 'open-url.sh')
  if (isWin) {
    await writeFile(openerScript, '@echo off\r\necho %~1> "%EKKO_OPENED_URL_FILE%"\r\n')
  } else {
    await writeFile(openerScript, '#!/bin/sh\nprintf \'%s\\n\' "$1" > "$EKKO_OPENED_URL_FILE"\n')
    await chmod(openerScript, 0o700)
  }

  let child: ChildProcessWithoutNullStreams | null = null
  const cleanup = () => {
    try { child?.kill('SIGTERM') } catch { /* already exited */ }
    void rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }

  const flow = registerFlow(
    spec.agentId,
    spec.mode,
    cleanup,
    spec.pasteCallback
      ? (value: string) => {
          if (child && !child.killed && child.stdin.writable) {
            child.stdin.write(`${value.trim()}\n`)
          }
        }
      : undefined,
  )
  if (spec.pasteCallback) flow.session.pasteCallback = true

  child = spawn(spec.command, spec.args, {
    env: {
      ...env,
      ...spec.extraEnv,
      HOME: home,
      BROWSER: openerScript,
      EKKO_OPENED_URL_FILE: urlFile,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const tail: string[] = []
  let resolveReady!: () => void
  const readyPromise = new Promise<void>((resolve) => { resolveReady = resolve })

  const checkReady = () => {
    if (flow.session.url && (!spec.codeRegex || flow.session.code)) {
      resolveReady()
    }
  }

  const inspectChunk = (chunk: Buffer) => {
    const cleaned = stripAnsi(chunk.toString('utf8'))
    for (const rawLine of cleaned.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      tail.push(line)
      if (tail.length > 10) tail.shift()
      const urlMatch = spec.urlRegex.exec(line)
      if (urlMatch?.[0] && !flow.session.url) {
        flow.session.url = urlMatch[0].replace(/[.,;)]+$/, '')
      }
      if (spec.codeRegex && !flow.session.code) {
        const codeMatch = spec.codeRegex.exec(line)
        const matchedCode = codeMatch?.[1] || codeMatch?.[2]
        if (matchedCode) flow.session.code = matchedCode.trim()
      }
      checkReady()
    }
  }

  child.stdout.on('data', inspectChunk)
  child.stderr.on('data', inspectChunk)

  const urlPoll = setInterval(async () => {
    if (flow.finished || flow.session.url) {
      clearInterval(urlPoll)
      return
    }
    try {
      const captured = (await readFile(urlFile, 'utf8')).trim()
      if (captured && /^https?:\/\//i.test(captured)) {
        flow.session.url = captured
        clearInterval(urlPoll)
        checkReady()
      }
    } catch { /* file not written yet */ }
  }, 150)
  urlPoll.unref?.()

  child.on('error', (error) => {
    clearInterval(urlPoll)
    resolveReady()
    finishFlow(flow, { state: 'failed', error: error.message })
  })

  child.on('close', async (code) => {
    clearInterval(urlPoll)
    resolveReady()
    if (flow.finished) return
    if (code === 0) {
      invalidateCodingAgentTelemetryCache(spec.agentId)
      const detected = await detectCodingAgentAccount(spec.agentId, {
        home,
        env,
        claudeCommand: options.claudeCommand,
        cursorCommand: options.cursorCommand,
        grokCommand: options.grokCommand,
        qoderCommand: options.qoderCommand,
        kimiCommand: options.kimiCommand,
      }).catch(() => null)
      finishFlow(flow, {
        state: 'done',
        user: detected?.label || spec.defaultLabel,
        plan: detected?.plan,
      })
    } else {
      const detail = tail[tail.length - 1] || `${spec.agentId} login exited with code ${code}`
      finishFlow(flow, { state: 'failed', error: detail })
    }
  })

  await Promise.race([
    readyPromise,
    new Promise<void>((resolve) => setTimeout(resolve, CLI_URL_WAIT_MS).unref?.()),
  ])

  return { ...flow.session }
}

export async function startCodingAgentLogin(
  agentId: CodingAgentRuntime,
  options: LoginFlowOptions = {},
): Promise<CodingAgentLoginSession> {
  switch (agentId) {
    case 'codex':
      return startCodexDeviceLogin(options)
    case 'copilot':
      return startCopilotDeviceLogin(options)
    case 'claude-code': {
      const command = options.claudeCommand?.trim()
      if (!command) throw new Error('Claude Code CLI is not installed')
      return startManagedCliLogin({
        agentId: 'claude-code',
        mode: 'cli',
        command,
        args: ['auth', 'login', '--claudeai'],
        urlRegex: /https:\/\/(?:claude\.ai|console\.anthropic\.com|platform\.claude\.com)\/[^\s"'<>]+/i,
        pasteCallback: true,
        defaultLabel: 'Claude',
      }, options)
    }
    case 'grok': {
      const command = options.grokCommand?.trim()
      if (!command) throw new Error('Grok CLI is not installed')
      return startManagedCliLogin({
        agentId: 'grok',
        mode: 'device',
        command,
        args: ['login', '--device-auth'],
        urlRegex: /https:\/\/[^\s"'<>]+/i,
        codeRegex: /(?:code[:\s]+|enter[:\s]+)([A-Z0-9]{4}-[A-Z0-9]{4})\b|\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/,
        defaultLabel: 'Grok',
      }, options)
    }
    case 'cursor': {
      const command = options.cursorCommand?.trim()
      if (!command) throw new Error('Cursor CLI is not installed')
      return startManagedCliLogin({
        agentId: 'cursor',
        mode: 'cli',
        command,
        args: ['login'],
        urlRegex: /https:\/\/[^\s"'<>]+/i,
        extraEnv: { NO_OPEN_BROWSER: '1' },
        defaultLabel: 'Cursor',
      }, options)
    }
    case 'qoder': {
      const command = options.qoderCommand?.trim()
      if (!command) throw new Error('Qoder CLI is not installed')
      return startManagedCliLogin({
        agentId: 'qoder',
        mode: 'cli',
        command,
        args: ['login'],
        urlRegex: /https:\/\/[^\s"'<>]+/i,
        defaultLabel: 'Qoder',
      }, options)
    }
    case 'kimi': {
      const command = options.kimiCommand?.trim()
      if (!command) throw new Error('Kimi Code CLI is not installed')
      return startManagedCliLogin({
        agentId: 'kimi',
        mode: 'device',
        command,
        args: ['login'],
        urlRegex: /https:\/\/[^\s"'<>]+/i,
        codeRegex: /(?:code[:\s]+|enter[:\s]+)([A-Z0-9]{4,6}-[A-Z0-9]{4,6})\b|\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/,
        defaultLabel: 'Kimi Code',
      }, options)
    }
    default:
      throw Object.assign(new Error(`Interactive login is not supported for ${agentId}`), { status: 400 })
  }
}

export function getCodingAgentLoginSession(sessionId: string): CodingAgentLoginSession | null {
  const flow = activeFlows.get(sessionId)
  return flow ? { ...flow.session } : null
}

export function submitCodingAgentLoginInput(sessionId: string, value: string): CodingAgentLoginSession {
  const flow = activeFlows.get(sessionId)
  if (!flow) throw Object.assign(new Error('Login session not found'), { status: 404 })
  if (flow.finished) return { ...flow.session }
  if (!flow.submitInput) throw Object.assign(new Error('This login flow does not accept manual input'), { status: 400 })
  flow.submitInput(value)
  return { ...flow.session }
}

export function cancelCodingAgentLogin(sessionId: string): { canceled: boolean } {
  const flow = activeFlows.get(sessionId)
  if (!flow) return { canceled: false }
  finishFlow(flow, { state: 'canceled' })
  activeFlows.delete(sessionId)
  return { canceled: true }
}

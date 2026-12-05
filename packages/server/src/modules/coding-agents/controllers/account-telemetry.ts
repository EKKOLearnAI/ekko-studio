import type { Context } from 'koa'
import type { CodingAgentRuntime } from '../../studio/contracts/agents/runtime'
import { codingAgentAccountEnvironment, getCodingAgentDefinition, resolveCodingAgentAccountOptions } from '../services'
import {
  cancelCodingAgentLogin,
  getCodingAgentLoginSession,
  startCodingAgentLogin,
  submitCodingAgentLoginInput,
} from '../services/runtime/account-login'
import {
  getCachedCodingAgentTelemetry,
  invalidateCodingAgentTelemetryCache,
  TELEMETRY_AGENT_IDS,
} from '../services/runtime/account-quota'

function resolveValidRuntime(id: string): CodingAgentRuntime {
  const def = getCodingAgentDefinition(id)
  if (!def) throw Object.assign(new Error(`Unknown Coding Agent: ${id}`), { status: 404 })
  return def.id
}

export async function telemetry(ctx: Context) {
  try {
    const refresh = ctx.query.refresh === 'true'
    const singleAgent = typeof ctx.query.agent === 'string' && ctx.query.agent.trim()
      ? [resolveValidRuntime(ctx.query.agent.trim())]
      : TELEMETRY_AGENT_IDS
    if (ctx.query.afterLogin === 'true' && singleAgent.length === 1) invalidateCodingAgentTelemetryCache(singleAgent[0])
    let environment: ReturnType<typeof codingAgentAccountEnvironment> | undefined
    const entries = await Promise.all(singleAgent.map(id => getCachedCodingAgentTelemetry(id, async () => {
      environment ??= codingAgentAccountEnvironment()
      return { ...await resolveCodingAgentAccountOptions(id, await environment), refresh }
    })))
    ctx.body = { agents: Object.fromEntries(entries.map(entry => [entry.id, entry])) }
  } catch (err: any) {
    ctx.status = err.status || 500
    ctx.body = { error: err.message || 'Failed to inspect coding agent accounts and quotas' }
  }
}

export async function startLogin(ctx: Context) {
  try {
    const id = resolveValidRuntime(ctx.params.id)
    const options = await resolveCodingAgentAccountOptions(id, await codingAgentAccountEnvironment())
    ctx.body = await startCodingAgentLogin(id, { ...options, userId: ctx.state.user!.id })
  } catch (err: any) {
    ctx.status = err.status || 500
    ctx.body = { error: err.message || 'Failed to start agent login', ...(err.code === 'AGENT_LOGIN_BUSY' && { code: err.code }) }
  }
}

export async function pollLogin(ctx: Context) {
  const session = getCodingAgentLoginSession(String(ctx.params.sessionId || ''), ctx.state.user!.id)
  if (!session) {
    ctx.status = 404
    ctx.body = { error: 'Login session not found' }
    return
  }
  ctx.body = session
}

export async function submitLoginInput(ctx: Context) {
  try {
    const value = String((ctx.request.body as { value?: unknown } | undefined)?.value || '').trim()
    if (!value) {
      ctx.status = 400
      ctx.body = { error: 'Input value is required' }
      return
    }
    ctx.body = submitCodingAgentLoginInput(String(ctx.params.sessionId || ''), ctx.state.user!.id, value)
  } catch (err: any) {
    ctx.status = err.status || 500
    ctx.body = { error: err.message || 'Failed to submit login input' }
  }
}

export async function cancelLogin(ctx: Context) {
  ctx.body = cancelCodingAgentLogin(String(ctx.params.sessionId || ''), ctx.state.user!.id)
}

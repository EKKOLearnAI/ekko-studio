import type { Context } from 'koa'
import type { CodingAgentRuntime } from '../../studio/contracts/agents/runtime'
import { getCodingAgentDefinition, getCodingAgentStatus } from '../services'
import {
  cancelCodingAgentLogin,
  getCodingAgentLoginSession,
  startCodingAgentLogin,
  submitCodingAgentLoginInput,
} from '../services/runtime/account-login'
import {
  getCodingAgentsTelemetry,
  TELEMETRY_AGENT_IDS,
} from '../services/runtime/account-quota'

function resolveValidRuntime(id: string): CodingAgentRuntime {
  const def = getCodingAgentDefinition(id)
  if (!def) throw Object.assign(new Error(`Unknown Coding Agent: ${id}`), { status: 404 })
  return def.id
}

async function resolveAgentCommand(id: CodingAgentRuntime): Promise<string | undefined> {
  const def = getCodingAgentDefinition(id)
  if (!def) return undefined
  try {
    const status = await getCodingAgentStatus(def)
    if (status.installed && status.path) return status.path
    if (status.installed) return def.command
  } catch { /* CLI unavailable */ }
  return undefined
}

export async function telemetry(ctx: Context) {
  try {
    const refresh = ctx.query.refresh === 'true'
    const singleAgent = typeof ctx.query.agent === 'string' && ctx.query.agent.trim()
      ? [resolveValidRuntime(ctx.query.agent.trim())]
      : TELEMETRY_AGENT_IDS
    const [claudeCommand, cursorCommand, grokCommand, qoderCommand, kimiCommand] = await Promise.all([
      singleAgent.includes('claude-code') ? resolveAgentCommand('claude-code') : Promise.resolve(undefined),
      singleAgent.includes('cursor') ? resolveAgentCommand('cursor') : Promise.resolve(undefined),
      singleAgent.includes('grok') ? resolveAgentCommand('grok') : Promise.resolve(undefined),
      singleAgent.includes('qoder') ? resolveAgentCommand('qoder') : Promise.resolve(undefined),
      singleAgent.includes('kimi') ? resolveAgentCommand('kimi') : Promise.resolve(undefined),
    ])
    const agents = await getCodingAgentsTelemetry({
      ids: singleAgent,
      refresh,
      claudeCommand,
      cursorCommand,
      grokCommand,
      qoderCommand,
      kimiCommand,
    })
    ctx.body = { agents }
  } catch (err: any) {
    ctx.status = err.status || 500
    ctx.body = { error: err.message || 'Failed to inspect coding agent accounts and quotas' }
  }
}

export async function startLogin(ctx: Context) {
  try {
    const id = resolveValidRuntime(ctx.params.id)
    const [claudeCommand, cursorCommand, grokCommand, qoderCommand, kimiCommand] = await Promise.all([
      id === 'claude-code' ? resolveAgentCommand('claude-code') : Promise.resolve(undefined),
      id === 'cursor' ? resolveAgentCommand('cursor') : Promise.resolve(undefined),
      id === 'grok' ? resolveAgentCommand('grok') : Promise.resolve(undefined),
      id === 'qoder' ? resolveAgentCommand('qoder') : Promise.resolve(undefined),
      id === 'kimi' ? resolveAgentCommand('kimi') : Promise.resolve(undefined),
    ])
    ctx.body = await startCodingAgentLogin(id, {
      claudeCommand,
      cursorCommand,
      grokCommand,
      qoderCommand,
      kimiCommand,
    })
  } catch (err: any) {
    ctx.status = err.status || 500
    ctx.body = { error: err.message || 'Failed to start agent login' }
  }
}

export async function pollLogin(ctx: Context) {
  const session = getCodingAgentLoginSession(String(ctx.params.sessionId || ''))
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
    ctx.body = submitCodingAgentLoginInput(String(ctx.params.sessionId || ''), value)
  } catch (err: any) {
    ctx.status = err.status || 500
    ctx.body = { error: err.message || 'Failed to submit login input' }
  }
}

export async function cancelLogin(ctx: Context) {
  ctx.body = cancelCodingAgentLogin(String(ctx.params.sessionId || ''))
}

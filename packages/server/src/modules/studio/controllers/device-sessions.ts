import type { Context } from 'koa'
import { runMcpCredentials } from '../services/auth/run-mcp-credentials'
import { getChatRunServer } from '../public/chat-run'
import { deviceSessions, DeviceSessionError } from '../services/sessions/devices'

export async function requestDeviceSessions(ctx: Context) {
  const { user, profile, sessionShare, interactiveLogin, agentRunCredential } = ctx.state
  const address = ctx.req.socket.remoteAddress?.replace(/^::ffff:/, '')
  // Only the local desktop owner can use the credentials kept by Electron.
  if (!user || user.role !== 'super_admin' || sessionShare || !(interactiveLogin || agentRunCredential)
    || !(address === '::1' || address?.startsWith('127.')) || ctx.get('x-studio-private-network')
    || ctx.get('forwarded') || ctx.get('x-forwarded-for')) {
    ctx.status = 403
    ctx.body = { error: 'Device access requires a local Desktop administrator' }
    return
  }
  try {
    const localProfile = profile?.name || 'default'
    const resolveChat = (context: unknown): string => {
      if (!agentRunCredential) throw new DeviceSessionError(403, 'Terminal calls require a running Studio chat')
      const token = ctx.get('authorization').replace(/^Bearer\s+/i, '')
      const binding = runMcpCredentials.authenticate(token)
      // Shared profile clients must present a live context belonging to this
      // requester. A caller-provided session ID is never an authority.
      if (binding && binding.userId === user.id && binding.profile === localProfile && binding.roomId === undefined) return binding.sessionId
      if (!runMcpCredentials.recognizes(token) && typeof context === 'string' && context.length <= 128) {
        try {
          const session = getChatRunServer()?.deviceTerminalSession(context, localProfile, user.id)
          if (session) return session
        } catch { /* stale, shared or mismatched turn */ }
      }
      throw new DeviceSessionError(403, 'Use the current private Studio chat context_id for terminal calls')
    }
    const controller = new AbortController()
    const cancel = () => controller.abort()
    ctx.res.once('close', cancel)
    try {
      ctx.body = await deviceSessions(user, localProfile, ctx.request.body, controller.signal, resolveChat)
    } finally {
      ctx.res.off('close', cancel)
    }
  } catch (error) {
    if (!(error instanceof DeviceSessionError)) throw error
    ctx.status = error.status
    ctx.body = { error: error.message }
  }
}

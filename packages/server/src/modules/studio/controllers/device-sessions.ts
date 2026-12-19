import type { Context } from 'koa'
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
    ctx.body = await deviceSessions(user, profile?.name || 'default', ctx.request.body, () => ctx.res.destroyed)
  } catch (error) {
    if (!(error instanceof DeviceSessionError)) throw error
    ctx.status = error.status
    ctx.body = { error: error.message }
  }
}

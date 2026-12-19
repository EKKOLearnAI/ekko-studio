import type { IpcMainEvent, WebContents } from 'electron'
import { isTrustedDesktopAppUrl } from './window-open-policy'

// A launch may have a splash screen, redirects and later reloads. Hand off
// the result only once, to the intended window's first same-origin main frame.
const pending = new WeakMap<WebContents, { origin: string; token?: string }>()

export function prepareDeviceLogin(contents: WebContents, origin: string, token?: string) {
  pending.set(contents, { origin, token })
}

export function takeDeviceLogin(event: IpcMainEvent) {
  const entry = pending.get(event.sender)
  if (!entry || event.senderFrame !== event.sender.mainFrame) {
    event.returnValue = null
    return
  }
  pending.delete(event.sender)
  event.returnValue = isTrustedDesktopAppUrl(event.senderFrame?.url || '', entry.origin)
    ? { token: entry.token } : null
}

// Manual devices run in detached Electron processes. Only a launch flag is
// inherited in the environment. The private stdin pipe carries the token.
export async function readDeviceLoginPipe(): Promise<string | undefined> {
  if (process.env.EKKO_STUDIO_DEVICE_LOGIN_PIPE !== '1') return
  delete process.env.EKKO_STUDIO_DEVICE_LOGIN_PIPE
  const timer = setTimeout(() => process.stdin.destroy(), 5000)
  try {
    let token = ''
    for await (const chunk of process.stdin.setEncoding('utf8')) {
      token += chunk
      if (token.length > 8192) return ''
    }
    return token
  } catch {
    return ''
  } finally {
    clearTimeout(timer)
  }
}

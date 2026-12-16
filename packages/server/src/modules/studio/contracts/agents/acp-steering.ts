import type { SendSteering } from '../runs/session'

export type OfferSteering = (send: SendSteering) => () => void
type AcpRequest = (method: string, params: Record<string, unknown>) => Promise<unknown>

/** Optional ACP extension. Never issue a second session/prompt or session/cancel. */
export function offerAcpSteering(initialized: unknown, sessionId: string, request: AcpRequest, offer?: OfferSteering) {
  const hello = initialized as { protocolVersion?: number; _meta?: { steering?: { supported?: boolean } } } | null
  if (!offer || !sessionId || hello?.protocolVersion !== 1 || hello._meta?.steering?.supported !== true) return
  return offer((text, settle) => {
    request('_session/steering', {
      sessionId, prompt: [{ type: 'text', text }],
      _meta: { steering: { idleBehavior: 'promptRequired' } },
    }).then(result => {
      const outcome = (result as { outcome?: unknown } | null)?.outcome
      if (outcome === 'injected') settle('injected')
      else if (outcome === 'promptRequired') settle('rejected')
      else settle('unknown')
    }, error => {
      // An explicit JSON-RPC method/parameter rejection did not consume input.
      settle(error?.code === -32601 || error?.code === -32602 ? 'rejected' : 'unknown')
    })
  })
}

// Only the isolated workspace entry installs this transport. It stays installed
// while offline so that a failed remote request can never fall back to fetch.
export type Service = 'terminal' | 'workflow' | 'group' | 'state'
export type Operation =
  | { op: 'http'; path: string; method: string; body?: unknown }
  | { op: 'open'; service: Service; sessionId?: string }
  | { op: 'close'; service: Service }
  | { op: 'emit'; service: Service; event: string; payload: unknown }

export type ServiceCommand = { type: 'service'; id: string; operation: Operation }
export type ServiceUpdate =
  | { type: 'reply'; id: string; data?: unknown; error?: string }
  | { type: 'push'; service: Service; event: string; data: unknown }

type Handler = (event: string, data: unknown) => void
type Waiter = { finish: (data: unknown, error?: string) => void }
let installed = false
let send: ((command: ServiceCommand) => void) | undefined
const requests = new Map<string, Waiter>()
const listeners = new Map<Service, Handler>()

export function bindServices(dispatch?: typeof send) {
  installed = true
  send = dispatch
  for (const waiter of requests.values()) waiter.finish(null, 'remote_unavailable')
  listeners.clear()
}

export function serviceUpdate(update: ServiceUpdate) {
  if (update.type === 'reply') requests.get(update.id)?.finish(update.data, update.error)
  else listeners.get(update.service)?.(update.event, update.data)
}

export function serviceCall<T>(operation: Operation): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!send) return reject(new Error('remote_unavailable'))
    const id = crypto.randomUUID()
    const finish = (data: unknown, error?: string) => {
      clearTimeout(timer)
      requests.delete(id)
      if (error) reject(new Error(error))
      else resolve(data as T)
    }
    const timer = setTimeout(() => finish(null, 'remote_timeout'), 35000)
    requests.set(id, { finish })
    try { send({ type: 'service', id, operation }) }
    catch { finish(null, 'remote_unavailable') }
  })
}

export function subscribe(service: Service, handler: Handler, sessionId?: string) {
  listeners.set(service, handler)
  const ready = serviceCall<void>({ op: 'open', service, sessionId })
  return {
    ready,
    async call<T>(event: string, payload: unknown = {}) {
      await ready
      if (listeners.get(service) !== handler) throw new Error('remote_unavailable')
      return serviceCall<T>({ op: 'emit', service, event, payload })
    },
    close() {
      if (listeners.get(service) !== handler) return
      listeners.delete(service)
      void serviceCall({ op: 'close', service }).catch(() => {})
    },
  }
}

export function usingWorkspaceTransport() { return installed }

export async function workspaceRequest<T>(path: string, options: RequestInit): Promise<T> {
  if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  if (options.body != null && typeof options.body !== 'string') throw new Error('unsupported_body')
  const body = options.body ? JSON.parse(options.body) : undefined
  const result = await serviceCall<T>({ op: 'http', path, method: options.method || 'GET', body })
  if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  return result
}

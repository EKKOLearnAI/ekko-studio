import type { Socket } from 'socket.io-client'
import type { Operation, Service, ServiceCommand, ServiceUpdate } from './cloud-service-client'
import { relayRequest, type RemoteRequest } from './remote-control'

const services = {
  terminal: { namespace: '/terminal', events: ['capabilities', 'list', 'create', 'attach', 'read', 'input', 'resize', 'detach', 'close'].map(op => 'terminal.' + op) },
  state: { namespace: '/chat-run', events: ['sessions.read'] },
  group: { namespace: '/group-chat', events: ['join', 'message'] },
  workflow: { namespace: '/workflow', events: ['workflow.status.subscribe', 'workflow.status.unsubscribe'] },
}

const routes = [
  /^GET \/api\/studio\/pets\/active$/,
  /^GET \/api\/(?:navigation|hermes\/kanban(?:\/boards)?|studio\/(?:workflows|group-chat\/rooms|plugins))$/,
  /^PUT \/api\/navigation$/,
  /^GET \/api\/studio\/group-chat\/rooms\/[\w-]+$/,
  /^PATCH \/api\/studio\/plugins\/[\w.-]+$/,
  /^POST \/api\/hermes\/kanban(?:\/complete)?$/,
  /^POST \/api\/studio\/workflows\/[\w-]+\/(?:run|runs\/[\w-]+\/(?:stop|nodes\/[\w-]+\/approval))$/,
]

export function allowedWorkspaceRequest(path: string, method: string, profile: string, body: unknown) {
  if (typeof path !== 'string' || /[\\#\0\r\n]/.test(path) || path.includes('..')) return false
  if (!routes.some(route => route.test(method + ' ' + path.split('?')[0]))) return false
  if (method === 'PATCH' && (!body || typeof body !== 'object' || !('enabled' in body)
    || typeof body.enabled !== 'boolean' || !('revision' in body) || !Number.isSafeInteger(body.revision)
    || Object.keys(body).length !== 2)) return false
  const url = new URL(path, 'https://workspace.invalid')
  for (const [key, value] of url.searchParams) {
    if (!['profile', 'board', 'includeArchived', 'offset', 'limit', 'include_archived'].includes(key)) return false
    if (key === 'profile' && value !== profile) return false
  }
  if (body && typeof body === 'object' && 'profile' in body && body.profile !== profile) return false
  return true
}

interface Bridge { id: string; namespace: string; sessionId?: string }

// The renderer selects a service. Only the owner can open a bridge or choose
// its device, credential, Profile and terminal context.
export class CloudServices {
  private readonly bridges = new Map<Service, Bridge>()
  private readonly socket: Socket
  private readonly profile: string
  private readonly selected: () => string
  private readonly active: () => boolean
  private readonly send: (update: ServiceUpdate) => void

  constructor(socket: Socket, profile: string, selected: () => string, active: () => boolean,
    send: (update: ServiceUpdate) => void) {
    this.socket = socket
    this.profile = profile
    this.selected = selected
    this.active = active
    this.send = send
  }

  close(service: Service) {
    const bridge = this.bridges.get(service)
    if (!bridge) return
    this.bridges.delete(service)
    if (this.socket.connected) this.socket.emit('socket.close', { id: bridge.id })
  }

  dispose() {
    for (const service of this.bridges.keys()) this.close(service)
  }

  receive(packet: { id: string; namespace: string; event: string; payload: unknown }) {
    if (!this.active() || !packet) return
    for (const [service, bridge] of this.bridges) {
      if (bridge.id !== packet.id || bridge.namespace !== packet.namespace) continue
      if (bridge.sessionId && bridge.sessionId !== this.selected()) return
      const data = Array.isArray(packet.payload) ? packet.payload[0] : packet.payload
      if (['disconnect', 'connect_error'].includes(packet.event)) this.close(service)
      this.send({ type: 'push', service, event: packet.event, data })
      return
    }
  }

  async command({ id, operation }: ServiceCommand) {
    try {
      const data = await this.execute(operation)
      if (this.active()) this.send({ type: 'reply', id, data })
    } catch (error) {
      if (this.active()) this.send({ type: 'reply', id, error: error instanceof Error ? error.message : 'remote_unavailable' })
    }
  }

  private async execute(operation: Operation) {
    const profile = this.profile
    if (!this.active()) throw new Error('remote_unavailable')
    if (operation.op === 'http') {
      const { path, method, body } = operation
      if (!allowedWorkspaceRequest(path, method, profile, body)) throw new Error('unsupported_request')
      const result = await relayRequest(this.socket, path, { method: method as RemoteRequest['method'], body, profile })
      if (path.split('?')[0] === '/api/studio/plugins') {
        const snapshot = result as import('./plugins').PluginSnapshot
        return { revision: snapshot.revision, plugins: snapshot.plugins.map(({ manifest, enabled, status }) =>
          ({ manifest, enabled, status })) }
      }
      return result
    }
    const { service } = operation
    if (!Object.hasOwn(services, service)) throw new Error('unsupported_service')
    if (operation.op === 'close') return this.close(service)
    const { namespace, events } = services[service]
    if (operation.op === 'open') {
      const sessionId = service === 'terminal' ? this.selected() : undefined
      if (service === 'terminal' && (!sessionId || sessionId !== operation.sessionId)) throw new Error('invalid_context')
      this.close(service)
      const bridge = { id: crypto.randomUUID(), namespace, sessionId }
      this.bridges.set(service, bridge)
      try {
        const result = await this.socket.timeout(30000).emitWithAck('socket.open', {
          id: bridge.id, namespace, stream: true,
          query: { profile, ...(sessionId && { source: 'single', sourceId: sessionId }),
            ...(service === 'state' && { session_state: '1' }) },
        })
        if (result?.ok !== true || result.id !== bridge.id || this.bridges.get(service) !== bridge) {
          throw new Error('service_unavailable')
        }
      } catch (error) {
        if (this.bridges.get(service) === bridge) this.close(service)
        throw error
      }
      return
    }
    const bridge = this.bridges.get(service)
    if (!bridge || !events.includes(operation.event) || (bridge.sessionId && bridge.sessionId !== this.selected())) {
      throw new Error('invalid_context')
    }
    const result = await this.socket.timeout(30000).emitWithAck('socket.event', {
      id: bridge.id, namespace, ack: true, event: operation.event, payload: operation.payload,
    })
    if (result?.ok !== true || result.id !== bridge.id || this.bridges.get(service) !== bridge) {
      throw new Error('service_unavailable')
    }
    return result.payload
  }
}

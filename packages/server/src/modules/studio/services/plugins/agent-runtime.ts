import { mkdir } from 'node:fs/promises'
import type { AgentAccountInfo, AgentQuotaInfo, AgentDefinition, AgentEvent, AgentManagementContext, AgentMode, AgentPermissionMode, AgentRunContext, AgentRunInput, AgentRunResult, AgentScopedModel, AgentSession, PluginIdentity } from '../../contracts/plugins'
import { DEFAULT_AGENT_PERMISSION_MODE, isAgentPermissionMode, normalizeAgentPermissionMode } from '../../contracts/agents/permission-mode'
import { PluginModelCatalogs } from './agent-model-catalogs'
import type { NativeModelSelection } from '../../public/native-preset-models'
import { AgentTelemetryCache } from '../../public/agent-telemetry-cache'
import { PluginEffects } from './effects'
import { PluginError } from './errors'
import { validatePluginLink } from './manifest-details'
import { identifier, json } from './schema'
import { agentStatus, agentSettings, agentUpdate, agentUpgrade, agentModels, agentCheckpoint, agentResult, agentEvent, agentAccount, agentQuota, agentLoginSession } from './agent-contracts'
import type { PluginRuntime } from './runtime'

const LOGIN_SESSION_IDLE_MS = 10 * 60_000
interface PluginLoginFlow {
  userId: number
  profile: string
  sessionId?: string
  waiting: boolean
  expires: number
}

export function pluginAgentId(plugin: string, agent: string): `plugin:${string}/${string}` { return `plugin:${identifier(plugin)}/${identifier(agent)}` }
export function isPluginAgentId(value: unknown): value is `plugin:${string}/${string}` {
  if (typeof value !== 'string' || !value.startsWith('plugin:')) return false
  const parts = value.slice(7).split('/')
  try { return parts.length === 2 && parts.every(part => identifier(part) === part) } catch { return false }
}
export function validateAgent(definition: AgentDefinition): void {
  identifier(definition?.id)
  for (const key of ['name', 'vendor'] as const) if (typeof definition[key] !== 'string' || !definition[key].trim() || definition[key].length > 160) throw new PluginError(`Agent ${key} is required`)
  if (definition.agentApiVersion !== 1 || typeof definition.getStatus !== 'function' || typeof definition.runtime?.createSession !== 'function') throw new PluginError('Agent requires API v1, getStatus and runtime.createSession')
  if (!definition.management || typeof definition.management !== 'object') throw new PluginError('Agent management is required')
  for (const key of ['settings', 'checkUpdate', 'upgrade', 'remove', 'supportsAutoUpdate', 'getAccount', 'getQuota'] as const) if (definition.management[key] !== undefined && typeof definition.management[key] !== 'function') throw new PluginError(`Invalid Agent ${key} handler`)
  if (definition.management.login !== undefined) {
    const login = definition.management.login
    if (!login || typeof login !== 'object' || typeof login.start !== 'function' || typeof login.poll !== 'function') {
      throw new PluginError('Agent login requires start and poll handlers')
    }
    if (login.submitInput !== undefined && typeof login.submitInput !== 'function') throw new PluginError('Invalid Agent login.submitInput handler')
    if (login.cancel !== undefined && typeof login.cancel !== 'function') throw new PluginError('Invalid Agent login.cancel handler')
  }
  if (definition.management.upgrade && !definition.management.checkUpdate) throw new PluginError('Agent upgrade requires checkUpdate')
  if (definition.management.supportsAutoUpdate && !definition.management.upgrade) throw new PluginError('Agent automatic updates require upgrade and checkUpdate')
  const modes = definition.modes
  if (!modes || !modes.global && !modes.scoped || Object.keys(modes).some(key => !['global', 'scoped'].includes(key))) throw new PluginError('Agent must declare scoped or global mode')
  if (modes.global && typeof modes.global.listModels !== 'function') throw new PluginError('Global Agent requires listModels')
  if (modes.scoped && (!Array.isArray(modes.scoped.protocols) || !modes.scoped.protocols.length || modes.scoped.protocols.some(value => !['chat_completions', 'codex_responses', 'anthropic_messages'].includes(value)))) throw new PluginError('Scoped Agent requires supported protocols')
  const features = definition.features
  if (!features || !Array.isArray(features.surfaces) || !features.surfaces.length || features.surfaces.some(value => !['chat', 'group-chat', 'workflow', 'api'].includes(value)) || typeof features.streaming !== 'boolean' || typeof features.resume !== 'boolean') throw new PluginError('Invalid Agent features')
  if (features.permissionModes !== undefined && (!Array.isArray(features.permissionModes) || !features.permissionModes.length || features.permissionModes.some(value => !isAgentPermissionMode(value)))) throw new PluginError('Invalid Agent permissionModes')
  if (features.modelSwitching !== undefined && typeof features.modelSwitching !== 'boolean') throw new PluginError('Invalid Agent modelSwitching')
  if ('images' in features || 'files' in features || 'supportsImages' in features || 'supportsFiles' in features) throw new PluginError('Images and files are required Agent inputs, not optional capabilities')
}

type Entry = { effects: PluginEffects; engine: Promise<AgentSession>; permissionMode: AgentPermissionMode; busy: boolean }
let activitySequence = 0
async function closeEffects(effects: PluginEffects): Promise<void> {
  const closing = effects.close()
  let timer: ReturnType<typeof setTimeout> | undefined
  try { await Promise.race([closing, new Promise<void>(resolve => { timer = setTimeout(resolve, 1000); timer.unref() })]) }
  finally { if (timer) clearTimeout(timer); void closing.catch(() => {}) }
}
export class PluginAgentRuntime {
  readonly id: `plugin:${string}/${string}`
  private readonly catalogs = new PluginModelCatalogs()
  private readonly installGuideUrl?: string
  private sessions = new Map<string, Entry>()
  private readonly telemetryCache = new AgentTelemetryCache<Awaited<ReturnType<PluginAgentRuntime['readTelemetry']>>>()
  private loginFlow?: PluginLoginFlow
  private updating = false
  private activity = ++activitySequence
  isBusyForUpdate() { return this.updating || [...this.sessions.values()].some(entry => entry.busy) }
  activityRevision() { return this.activity }
  constructor(readonly owner: PluginRuntime, readonly definition: AgentDefinition) {
    validateAgent(definition)
    const guide = definition.management.installGuideUrl
    if (guide !== undefined) {
      validatePluginLink(guide, 'install guide')
      this.installGuideUrl = guide
    }
    this.id = pluginAgentId(owner.record.manifest.id, definition.id)
  }
  descriptor() {
    const d = this.definition
    return { id: this.id, pluginId: this.owner.record.manifest.id, name: d.name, vendor: d.vendor, description: d.description || '',
      icon: d.icon || this.owner.record.manifest.icon || '', origin: 'plugin' as const,
      ...(this.installGuideUrl ? { installGuideUrl: this.installGuideUrl } : {}),
      modes: Object.keys(d.modes) as AgentMode[],
      permissionModes: (d.features.permissionModes ? [...new Set(d.features.permissionModes)] : ['full_access', 'ask']) as AgentPermissionMode[],
      modelSwitching: d.features.modelSwitching !== false,
      surfaces: d.features.surfaces,
      actions: {
        settings: !!d.management.settings,
        checkUpdate: !!d.management.checkUpdate,
        upgrade: !!d.management.upgrade,
        remove: !!d.management.remove,
        autoUpdate: !!d.management.supportsAutoUpdate,
        account: !!d.management.getAccount,
        quota: !!d.management.getQuota,
        login: !!d.management.login,
      } }
  }
  async manage<T>(identity: PluginIdentity, signal: AbortSignal | undefined, work: (ctx: AgentManagementContext) => Promise<T> | T): Promise<T> {
    const effects = new PluginEffects()
    try {
      return await this.owner.withIdentity(identity, AbortSignal.any([effects.controller.signal, AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]), async bound => work({
        identity: Object.freeze({ ...identity, agentId: this.id }), signal: bound,
        log: this.owner.context().log, lifecycle: { add: dispose => effects.add(dispose), acquire: acquire => effects.acquire(acquire) },
        progress: value => { this.owner.context().log.info(value.message) },
      }))
    } finally { await closeEffects(effects) }
  }
  status(identity: PluginIdentity, signal?: AbortSignal) {
    return this.manage(identity, signal, async ctx => {
      const status = agentStatus(await this.definition.getStatus(ctx))
      if (!status.installed) this.catalogs.invalidate(identity)
      return status
    })
  }
  async models(identity: PluginIdentity, refresh = false, signal?: AbortSignal, selection?: NativeModelSelection) {
    const collect = () => this.manage(identity, signal, async ctx => {
      if (!this.definition.modes.global) throw new PluginError('Agent does not support global mode')
      return agentModels(await this.definition.modes.global.listModels({ ...ctx, refresh }))
    })
    if (signal || identity.surface !== 'ui' || identity.sessionId || identity.runId || identity.runtime || identity.workspace) {
      const result = await collect()
      if (result.status === 'auth_required' || result.status === 'not_installed') this.catalogs.invalidate(identity)
      return result
    }
    return this.catalogs.read(identity, collect, refresh ? undefined : selection)
  }
  async settings(identity: PluginIdentity) {
    return this.manage(identity, undefined, async ctx => {
      if (!this.definition.management.settings) throw new PluginError('Agent has no settings page')
      const target = agentSettings(await this.definition.management.settings(ctx))
      const view = this.owner.record.manifest.views?.find(view => view.id === target.viewId && view.slot === 'agent-settings')
      if (!view || target.query && (typeof target.query !== 'object' || Object.values(target.query).some(value => typeof value !== 'string'))) throw new PluginError('Agent settings must target its own declared agent-settings view')
      return { name: 'studio.pluginAgentSettings', params: { pluginId: this.owner.record.manifest.id, viewId: target.viewId }, query: target.query || {} }
    })
  }
  async checkUpdate(identity: PluginIdentity) {
    return this.manage(identity, undefined, async ctx => {
      if (!this.definition.management.checkUpdate) throw new PluginError('Agent cannot check updates')
      return agentUpdate(await this.definition.management.checkUpdate(ctx))
    })
  }
  async upgrade(identity: PluginIdentity, input: { version: string; expectedVersion: string }, options: { automatic?: boolean } = {}) {
    if (this.isBusyForUpdate()) throw new PluginError('Agent is busy; retry after its runs finish', 'AGENT_BUSY', 409)
    if (!input || typeof input.version !== 'string' || !input.version.trim() || typeof input.expectedVersion !== 'string') throw new PluginError('Exact target and expected versions are required')
    this.updating = true
    try {
      return await this.manage(identity, undefined, async ctx => {
        if (!this.definition.management.upgrade) throw new PluginError('Agent cannot upgrade')
        if (options.automatic && (!this.definition.management.supportsAutoUpdate || await this.definition.management.supportsAutoUpdate(ctx) !== true)) throw new PluginError('Automatic updates are no longer supported', 'AGENT_UNSUPPORTED', 400)
        const status = agentStatus(await this.definition.getStatus(ctx))
        if (status.version !== input.expectedVersion) throw new PluginError('Agent version changed; check updates again', 'AGENT_VERSION', 409)
        const update = agentUpdate(await this.definition.management.checkUpdate!(ctx))
        if (!update.updateAvailable || update.latestVersion !== input.version || update.currentVersion !== status.version) throw new PluginError('Agent update changed; check updates again', 'AGENT_VERSION', 409)
        await this.closeSessions()
        const result = agentUpgrade(await this.definition.management.upgrade(input, ctx))
        const actual = agentStatus(await this.definition.getStatus(ctx))
        if (!actual.installed || actual.version !== result.installedVersion || actual.version !== input.version) throw new PluginError('Agent upgrade did not install the requested version')
        return json(result)
      })
    } finally { this.telemetryCache.invalidate(); this.catalogs.invalidate(); this.updating = false }
  }
  async supportsAutoUpdate(identity: PluginIdentity): Promise<boolean> {
    if (!this.definition.management.supportsAutoUpdate) return false
    return this.manage(identity, undefined, async ctx => {
      const supported = await this.definition.management.supportsAutoUpdate!(ctx)
      if (typeof supported !== 'boolean') throw new PluginError('Invalid Agent automatic update capability')
      return supported
    })
  }
  async remove(identity: PluginIdentity, input: { expectedVersion: string }) {
    if (this.isBusyForUpdate()) throw new PluginError('Agent is busy; retry after its runs finish', 'AGENT_BUSY', 409)
    if (!input || typeof input.expectedVersion !== 'string') throw new PluginError('Expected version is required')
    this.updating = true
    try {
      return await this.manage(identity, undefined, async ctx => {
        if (!this.definition.management.remove) throw new PluginError('Agent cannot remove its engine', 'AGENT_UNSUPPORTED', 400)
        const before = agentStatus(await this.definition.getStatus(ctx))
        if (before.version !== input.expectedVersion) throw new PluginError('Agent version changed; refresh before removing', 'AGENT_VERSION', 409)
        await this.closeSessions()
        await this.definition.management.remove(ctx)
        const after = agentStatus(await this.definition.getStatus(ctx))
        if (after.installed) throw new PluginError('Agent engine is still installed')
        return { removed: true }
      })
    } finally { this.telemetryCache.invalidate(); this.catalogs.invalidate(); this.updating = false }
  }
  async telemetry(identity: PluginIdentity, refresh: boolean | 'after-login' = false, signal?: AbortSignal) {
    return this.manage(identity, signal, ctx => {
      const key = JSON.stringify([identity.userId, identity.profile, identity.surface, identity.sessionId, identity.runId, identity.runtime, identity.workspace])
      if (refresh === 'after-login') { this.telemetryCache.invalidate(key); this.catalogs.invalidate() }
      const collect = () => this.readTelemetry(ctx, Boolean(refresh))
      // A caller-owned cancellation signal must not interrupt another reader's probe.
      return signal ? collect() : this.telemetryCache.read(key, collect)
    })
  }
  private async readTelemetry(ctx: AgentManagementContext, refresh: boolean) {
    const checkedAt = new Date().toISOString()
    const hasAccount = typeof this.definition.management.getAccount === 'function'
    const hasQuota = typeof this.definition.management.getQuota === 'function'
    const hasLogin = Boolean(this.definition.management.login)

    let account: AgentAccountInfo & { supported: boolean; checkedAt: string } = {
      supported: hasAccount || hasLogin,
      signedIn: false,
      canLogin: hasLogin,
      checkedAt,
    }

    if (hasAccount) {
      const raw = agentAccount(await this.definition.management.getAccount!(ctx))
      if (!raw.signedIn || raw.expired) this.catalogs.invalidate(ctx.identity)
      account = {
        supported: true,
        ...raw,
        canLogin: raw.canLogin ?? (hasLogin || raw.loginMode === 'terminal'),
        checkedAt: raw.checkedAt || checkedAt,
      }
    }

    let quota: AgentQuotaInfo & { supported: boolean; checkedAt: string } = {
      supported: hasQuota,
      windows: [],
      checkedAt,
    }

    if (hasQuota && (!hasAccount || account.signedIn)) {
      try {
        const rawQuota = agentQuota(await this.definition.management.getQuota!({ ...ctx, refresh }))
        quota = {
          supported: true,
          ...rawQuota,
          checkedAt: rawQuota.checkedAt || checkedAt,
        }
        if (quota.plan && !account.plan) account = { ...account, plan: quota.plan }
      } catch (err: any) {
        quota = {
          supported: true,
          windows: [],
          checkedAt,
          error: err instanceof Error ? err.message : String(err),
        }
      }
    }

    return { id: this.id, account, quota }
  }
  private loginResult(raw: unknown, flow: PluginLoginFlow) {
    const session = agentLoginSession(raw)
    flow.sessionId = session.id
    flow.waiting = session.state === 'waiting'
    if (session.state === 'done') { this.telemetryCache.invalidate(); this.catalogs.invalidate() }
    return session
  }
  private requireLoginOwner(identity: PluginIdentity, sessionId: string) {
    const flow = this.loginFlow
    if (!flow || flow.sessionId !== sessionId || flow.userId !== identity.userId || flow.profile !== identity.profile || flow.expires <= Date.now()) {
      throw new PluginError('Login session not found', 'AGENT_LOGIN_NOT_FOUND', 404)
    }
    flow.expires = Date.now() + LOGIN_SESSION_IDLE_MS
    return flow
  }
  async startLogin(identity: PluginIdentity) {
    const login = this.definition.management.login
    if (!login) throw new PluginError('Agent interactive login is unsupported', 'AGENT_UNSUPPORTED', 400)
    const active = this.loginFlow
    if (active?.waiting && active.expires > Date.now() && (!active.sessionId || active.userId !== identity.userId || active.profile !== identity.profile)) {
      throw new PluginError('Another sign-in is in progress. Try again when it finishes.', 'AGENT_LOGIN_BUSY', 409)
    }
    const flow: PluginLoginFlow = { userId: identity.userId, profile: identity.profile, waiting: true, expires: Date.now() + LOGIN_SESSION_IDLE_MS }
    this.loginFlow = flow
    try {
      return await this.manage(identity, undefined, async ctx => this.loginResult(await login.start(ctx), flow))
    } catch (error) {
      if (this.loginFlow === flow) this.loginFlow = undefined
      throw error
    }
  }
  async pollLogin(identity: PluginIdentity, sessionId: string) {
    const flow = this.requireLoginOwner(identity, sessionId)
    return this.manage(identity, undefined, async ctx => {
      if (!this.definition.management.login) throw new PluginError('Agent interactive login is unsupported', 'AGENT_UNSUPPORTED', 400)
      return this.loginResult(await this.definition.management.login.poll(sessionId, ctx), flow)
    })
  }
  async submitLoginInput(identity: PluginIdentity, sessionId: string, value: string) {
    const flow = this.requireLoginOwner(identity, sessionId)
    return this.manage(identity, undefined, async ctx => {
      const submit = this.definition.management.login?.submitInput
      if (!submit) throw new PluginError('Agent login does not accept manual input', 'AGENT_UNSUPPORTED', 400)
      return this.loginResult(await submit(sessionId, value, ctx), flow)
    })
  }
  async cancelLogin(identity: PluginIdentity, sessionId: string) {
    const flow = this.requireLoginOwner(identity, sessionId)
    return this.manage(identity, undefined, async ctx => {
      const cancel = this.definition.management.login?.cancel
      if (cancel) await cancel(sessionId, ctx)
      if (this.loginFlow === flow) this.loginFlow = undefined
      return { canceled: true }
    })
  }
  async execute(input: {
    identity: PluginIdentity & { sessionId: string; runId: string }; mode: AgentMode; permissionMode?: AgentPermissionMode; paths: { runtimeDir: string; workspaceDir: string }
    request: AgentRunInput; model: AgentScopedModel | { model?: string; reasoningEffort?: string }
    signal: AbortSignal; deadlineAt: number; attachments: AgentRunContext['attachments']; emit(event: AgentEvent): Promise<void>
    queueInsertion?: AgentRunContext['queueInsertion']
    mcpServers?: AgentRunContext['mcpServers']; interactions?: AgentRunContext['interactions']
  }): Promise<AgentRunResult> {
    if (this.updating) throw new PluginError('Agent is upgrading', 'AGENT_BUSY', 409)
    if (!this.definition.modes[input.mode]) throw new PluginError('Agent mode is unavailable')
    const permissionMode = normalizeAgentPermissionMode(input.permissionMode, DEFAULT_AGENT_PERMISSION_MODE)
    const identity = { ...input.identity, agentId: this.id }
    const key = JSON.stringify([identity.userId, identity.profile, identity.sessionId, input.mode])
    let entry = this.sessions.get(key)
    if (entry?.busy) throw new PluginError('Agent session is already running', 'AGENT_BUSY', 409)
    const store = this.owner.runContext(identity, input.signal).state.plugin.namespace('agent-runtime', this.definition.id, String(identity.userId), identity.profile, identity.sessionId, input.mode)
    if (entry?.permissionMode !== permissionMode) {
      const previous = entry
      const effects = new PluginEffects()
      entry = { effects, engine: Promise.resolve(null as unknown as AgentSession), permissionMode, busy: false }
      this.sessions.set(key, entry)
      entry.engine = this.owner.withIdentity(identity, effects.controller.signal, async () => {
        if (previous) await closeEffects(previous.effects)
        effects.assertActive()
        await mkdir(input.paths.runtimeDir, { recursive: true, mode: 0o700 })
        const resumeState = this.definition.features.resume ? await store.get('checkpoint') : undefined
        let engine: AgentSession | undefined
        await effects.acquire(async () => {
          engine = await this.definition.runtime.createSession({ identity: Object.freeze(identity), mode: input.mode, permissionMode, paths: Object.freeze(input.paths),
            resumeState: resumeState as unknown as import('../../contracts/plugins').AgentCheckpoint | undefined,
            signal: effects.controller.signal, log: this.owner.context().log, lifecycle: { add: dispose => effects.add(dispose), acquire: acquire => effects.acquire(acquire) } })
          if (typeof engine?.run !== 'function' || typeof engine.dispose !== 'function' || this.definition.features.resume && typeof engine.checkpoint !== 'function') throw new PluginError('Invalid Agent session implementation')
          return () => engine!.dispose()
        })
        return engine!
      })
    }
    entry.busy = true
    this.activity = ++activitySequence
    const current = entry
    const runEffects = new PluginEffects()
    try {
      return await this.owner.withIdentity(identity, AbortSignal.any([input.signal, current.effects.controller.signal]), async signal => {
        const engine = await current.engine
        signal.throwIfAborted()
        const base = this.owner.runContext(identity, signal)
        const context = { ...base, identity: Object.freeze(identity), paths: Object.freeze(input.paths),
          mode: input.mode, permissionMode, model: Object.freeze(input.model), signal, deadlineAt: input.deadlineAt,
          state: { ...base.state, agentSession: base.state.plugin.namespace('agent-runtime', this.definition.id, String(identity.userId), identity.profile, identity.sessionId, input.mode) },
          log: this.owner.context().log, lifecycle: { add: (dispose: () => void | Promise<void>) => runEffects.add(dispose), acquire: acquire => runEffects.acquire(acquire) },
          ...(input.queueInsertion ? { queueInsertion: Object.freeze(input.queueInsertion) } : {}),
          attachments: {
            resolve: async (assetId: string) => { signal.throwIfAborted(); await this.owner.ports.authorize(identity); return input.attachments.resolve(assetId) },
            read: async (assetId: string) => { signal.throwIfAborted(); await this.owner.ports.authorize(identity); return input.attachments.read(assetId) },
          }, mcpServers: Object.freeze(input.mcpServers || {}),
          interactions: {
            approve: async request => {
              signal.throwIfAborted()
              await this.owner.ports.authorize(identity)
              if (permissionMode === 'full_access') return { outcome: 'approved' as const }
              if (!input.interactions) throw new PluginError('Agent interactions are unavailable')
              return input.interactions.approve(request)
            },
            clarify: async request => { signal.throwIfAborted(); await this.owner.ports.authorize(identity); if (!input.interactions) throw new PluginError('Agent interactions are unavailable'); return input.interactions.clarify(request) },
          }, output: { emit: async (event: AgentEvent) => { signal.throwIfAborted(); await this.owner.ports.authorize(identity); await input.emit(agentEvent(event)) } },
        } as AgentRunContext
        const result = agentResult(await engine.run(input.request, context))
        signal.throwIfAborted()
        const checkpoint = result.checkpoint || (this.definition.features.resume ? await engine.checkpoint!() : undefined)
        signal.throwIfAborted()
        if (checkpoint) {
          await store.set('checkpoint', json(agentCheckpoint(checkpoint)))
        }
        return result
      })
    } catch (error) {
      if (this.sessions.get(key) === current) this.sessions.delete(key)
      await closeEffects(current.effects)
      throw error
    } finally { current.busy = false; this.activity = ++activitySequence; await closeEffects(runEffects) }
  }
  async closeSessions() {
    const entries = [...this.sessions.values()]; this.sessions.clear()
    await Promise.allSettled(entries.map(entry => closeEffects(entry.effects)))
  }
  async closeSession(sessionId: string) {
    const entries: Entry[] = []
    for (const [key, entry] of this.sessions) if (JSON.parse(key)[2] === sessionId) { this.sessions.delete(key); entries.push(entry) }
    await Promise.allSettled(entries.map(entry => closeEffects(entry.effects)))
  }
}

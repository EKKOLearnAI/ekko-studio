import { DatabaseSync } from 'node:sqlite'
import { rmSync } from 'node:fs'
import { afterAll, expect, it, vi } from 'vitest'
import { ChatRunSocket } from '../../packages/server/src/modules/studio/sockets/chat-run'
import { configureProviderSources, providerRequestAccountId } from '../../packages/server/src/modules/studio/public/provider-account'
import { initAllHermesTables } from '../../packages/server/src/modules/studio/infrastructure/database/schemas'
import { createSession, getSessionDetail } from '../../packages/server/src/modules/studio/repositories/session-store'
import { createUser } from '../../packages/server/src/modules/studio/repositories/users-store'
import { writeModelRunProfileToken } from '../../packages/server/src/modules/studio/services/chat-run/model-run-prompt'

const fixture = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const home = mkdtempSync(join(tmpdir(), 'studio-hermes-return-'))
  vi.stubEnv('HERMES_WEB_UI_HOME', home)
  vi.stubEnv('HERMES_RUNTIME_SOURCE', 'fixture')
  return { home, db: null as DatabaseSync | null }
})
vi.mock('../../packages/server/src/modules/studio/infrastructure/database/index', () => ({
  getDb: () => fixture.db, isSqliteAvailable: () => true,
}))
vi.mock('../../packages/server/src/modules/studio/services/chat-run/workspace', () => ({ ensureHermesRunWorkspace: async () => fixture.home }))
vi.mock('../../packages/server/src/modules/studio/services/chat-run/model-run-prompt', () => ({ writeModelRunProfileToken: vi.fn() }))
vi.mock('../../packages/server/src/modules/studio/public/chat-agent-runtime', async importOriginal => ({
  ...await importOriginal<object>(),
  getPrimaryAgentBridgeManager: () => ({ start: async () => {}, ensureReady: async () => ({ reachable: true }) }),
}))
vi.mock('../../packages/server/src/modules/studio/services/chat-run/studio-mcp', () => ({ hermesStudioMcpCapabilities: async () => ({}) }))
vi.mock('../../packages/server/src/modules/studio/public/runs/prompt', () => ({ getSystemPrompt: () => '' }))
vi.mock('../../packages/server/src/modules/studio/services/chat-run/workspace-diff-tracker', () => ({
  startWorkspaceRunCheckpoint: () => {}, completeWorkspaceRunCheckpoint: () => null,
}))
vi.mock('../../packages/server/src/modules/studio/services/webhooks', () => ({ observeChatRunWebhookEvent: () => {} }))

afterAll(() => {
  fixture.db?.close()
  vi.unstubAllEnvs()
  rmSync(fixture.home, { recursive: true, force: true })
})

it('retries an offline setup failure and commits the returned answer once through the real Bridge handler', async () => {
  fixture.db = new DatabaseSync(':memory:')
  initAllHermesTables()
  const user = createUser({ username: 'offline', password: 'fixture', role: 'admin', profiles: ['default'] })
  configureProviderSources({ profiles: () => ({ names: [] }), profileDir: () => fixture.home, environmentKeys: [] })
  createSession({ id: 'parent', studio_user_id: user.id, user_id: 'other', profile: 'default', source: 'cli', agent: 'hermes', model: 'stub' })
  const state: any = {
    messages: [], events: [], isWorking: false, queue: [],
    backgroundContinuationContexts: { child: {
      runtime: 'hermes', sessionId: 'parent', delegationId: 'child', profile: 'default',
      messages: [{ role: 'user', content: 'original task' }], model: 'stub', provider: 'fake',
    } },
  }
  const complete = vi.fn().mockResolvedValue({ completed: true })
  const release = vi.fn().mockResolvedValue({ released: true })
  const accounts: Array<number | undefined> = []
  const bridge = {
    completeBackgroundNotification: complete, releaseBackgroundNotification: release,
    async chat() { accounts.push(providerRequestAccountId()); return { run_id: 'ret-1' } },
    async goalEvaluate() { return { should_continue: false } },
    async contextEstimate() { return { fixed_context_tokens: 0 } },
    async *streamOutput() {
      yield { session_id: 'parent', run_id: 'ret-1', done: true, events: [], output: 'delivered result', delta: 'delivered result', status: 'complete' }
    },
  }
  const server = Object.assign(Object.create(ChatRunSocket.prototype), {
    bridge, backgroundBridge: bridge, nsp: { adapter: { rooms: new Map() }, sockets: new Map(), to: () => ({ emit() {} }) },
    mobileRunTargets: new Map(), ekkoExecutions: new Map(), sessionMap: new Map([['parent', state]]),
    backgroundActivityGraceUntil: 0, emitExternalEvent() {}, beginTaskPlanRun() {}, finishTaskPlanRun() {}, emitPendingInteraction() {},
  })
  const notice = { message: 'worker receipt', delegation_id: 'child', session_id: 'parent', profile: 'default', claim_id: 'first' }
  vi.mocked(writeModelRunProfileToken).mockRejectedValueOnce(new Error('fixture setup error'))
  await server.scheduleBackgroundNotification(notice)
  await vi.waitFor(() => expect(release).toHaveBeenCalledExactlyOnceWith('parent', 'default', 'child', 'first'))
  expect(state.isWorking).toBe(false)
  expect(state.backgroundContinuationContexts.child).toBeDefined()
  expect(accounts).toEqual([])
  await server.scheduleBackgroundNotification({ ...notice, claim_id: 'second' })
  await vi.waitFor(() => expect(state.isWorking).toBe(false), { timeout: 3000 })
  expect(accounts).toEqual([user.id])
  expect(release).toHaveBeenCalledTimes(1)
  expect(complete).toHaveBeenCalledExactlyOnceWith('parent', 'default', 'child', 'second')
  expect(state.backgroundContinuationContexts.child).toBeUndefined()
  expect(state.backgroundDelegations.child.status).toBe('completed')
  expect(getSessionDetail('parent')?.messages.map(m => m.content)).toEqual(['delivered result'])
})

it('backs off repeated bridge start failures such as already-running instead of tight-looping release', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    fixture.db?.close()
    fixture.db = new DatabaseSync(':memory:')
    initAllHermesTables()
    const user = createUser({ username: 'busy-owner', password: 'fixture', role: 'admin', profiles: ['default'] })
    configureProviderSources({ profiles: () => ({ names: [] }), profileDir: () => fixture.home, environmentKeys: [] })
    createSession({ id: 'busy-parent', studio_user_id: user.id, user_id: 'other', profile: 'default', source: 'cli', agent: 'hermes', model: 'stub' })
    const state: any = {
      messages: [], events: [], isWorking: false, queue: [],
      backgroundContinuationContexts: { child: {
        runtime: 'hermes', sessionId: 'busy-parent', delegationId: 'child', profile: 'default',
        messages: [{ role: 'user', content: 'original task' }], model: 'stub', provider: 'fake',
      } },
    }
    const release = vi.fn().mockResolvedValue({ released: true })
    const bridge = {
      completeBackgroundNotification: vi.fn().mockResolvedValue({ completed: true }),
      releaseBackgroundNotification: release,
      async chat() { throw new Error('session busy-parent is already running') },
      async goalEvaluate() { return { should_continue: false } },
      async contextEstimate() { return { fixed_context_tokens: 0 } },
      async *streamOutput() {},
    }
    const server = Object.assign(Object.create(ChatRunSocket.prototype), {
      bridge, backgroundBridge: bridge, nsp: { adapter: { rooms: new Map() }, sockets: new Map(), to: () => ({ emit() {} }) },
      mobileRunTargets: new Map(), ekkoExecutions: new Map(), sessionMap: new Map([['busy-parent', state]]),
      backgroundActivityGraceUntil: 0, delayedBackgroundReleases: new Map(),
      emitExternalEvent() {}, beginTaskPlanRun() {}, finishTaskPlanRun() {}, emitPendingInteraction() {},
    })
    const notice = { message: 'worker receipt', delegation_id: 'child', session_id: 'busy-parent', profile: 'default', claim_id: 'first' }

    await server.scheduleBackgroundNotification(notice)
    await vi.waitFor(() => expect(state.isWorking).toBe(false))
    expect(release).toHaveBeenCalledExactlyOnceWith('busy-parent', 'default', 'child', 'first')

    await server.scheduleBackgroundNotification({ ...notice, claim_id: 'second' })
    await vi.waitFor(() => expect(state.isWorking).toBe(false))
    expect(release).toHaveBeenCalledTimes(1)
    expect(server.delayedBackgroundReleases.size).toBe(1)

    await vi.advanceTimersByTimeAsync(30_000)
    expect(release).toHaveBeenCalledTimes(2)
    expect(release).toHaveBeenLastCalledWith('busy-parent', 'default', 'child', 'second')
    expect(server.delayedBackgroundReleases.size).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

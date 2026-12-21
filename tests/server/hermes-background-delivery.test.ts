import { beforeEach, expect, it, vi } from 'vitest'
import { ChatRunSocket } from '../../packages/server/src/modules/studio/sockets/chat-run'
import { providerRequestAccountId, withProviderAccount } from '../../packages/server/src/modules/studio/public/provider-account'

const store = vi.hoisted(() => ({
  getSession: vi.fn(), findUserById: vi.fn(), userCanAccessProfile: vi.fn(),
}))
vi.mock('../../packages/server/src/modules/studio/repositories/session-store', () => ({ getSession: store.getSession }))
vi.mock('../../packages/server/src/modules/studio/repositories/users-store', () => ({
  findUserById: store.findUserById, userCanAccessProfile: store.userCanAccessProfile,
}))
vi.mock('../../packages/server/src/modules/studio/repositories/person-store', () => ({ personBackgroundPendingCount: () => 0 }))

const session = { id: 'parent', profile: 'work', source: 'cli', studio_user_id: '7', user_id: '99' }
const user = { id: 7, username: 'owner', role: 'admin' }
const notice = { session_id: 'parent', profile: 'work', delegation_id: 'child', claim_id: 'first', message: 'result' }
beforeEach(() => {
  store.getSession.mockReturnValue(session)
  store.findUserById.mockReturnValue({ ...user, status: 'active', password_hash: 'not for sockets' })
  store.userCanAccessProfile.mockReturnValue(true)
})

function fixture() {
  const state = {
    isWorking: false, queue: [] as any[], events: [], messages: [],
    backgroundContinuationContexts: { child: { runtime: 'hermes', profile: 'work', delegationId: 'child', sessionId: 'parent' } },
  }
  const emit = vi.fn()
  const viewer = { id: 'viewer', data: { user: { id: 42 } } }
  const sockets = new Map()
  const execute = vi.fn(async (_socket: any, _data: any) => {})
  const release = vi.fn().mockResolvedValue({ released: true })
  const server = Object.assign(Object.create(ChatRunSocket.prototype), {
    nsp: { adapter: { rooms: new Map([['session:parent', new Set([viewer.id])]]) }, sockets, to: () => ({ emit }) },
    sessionMap: new Map([[session.id, state]]), emitExternalEvent: emit, executeRun: execute,
    backgroundBridge: { releaseBackgroundNotification: release }, backgroundActivityGraceUntil: 0,
    delayedBackgroundReleases: new Map(),
  })
  return { server, state, sockets, viewer, execute, release, emit }
}

it('starts an offline Hermes return in the persisted Studio account, with the original claim and context', async () => {
  const { server, state, execute, release } = fixture()
  let account: number | undefined
  execute.mockImplementationOnce(async () => { account = providerRequestAccountId() })
  await server.scheduleBackgroundNotification(notice)
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({ data: { user } }),
    expect.objectContaining({ background_claim_id: 'first', background_delegation_id: 'child', autonomous: true }),
    'work', true, state.backgroundContinuationContexts.child, undefined)
  expect(account).toBe(7)
  expect(release).not.toHaveBeenCalled()
})

it('does not borrow a viewer or the account draining a busy queue', async () => {
  const { server, state, sockets, viewer, execute } = fixture()
  sockets.set(viewer.id, viewer)
  state.isWorking = true
  await server.scheduleBackgroundNotification(notice)
  expect(execute).not.toHaveBeenCalled()
  withProviderAccount(42, () => server.dequeueNextQueuedRun(viewer, session.id))
  expect(execute.mock.calls[0][0].data.user).toEqual(user)
  expect(viewer.data.user.id).toBe(42)
})

it.each(['disabled', 'access revoked', 'missing Studio owner', 'wrong profile'])('fails closed at dequeue for %s', async reason => {
  const { server, state, viewer, execute, release } = fixture()
  state.isWorking = true
  await server.scheduleBackgroundNotification(notice)
  if (reason === 'disabled') store.findUserById.mockReturnValue({ ...user, status: 'disabled' })
  if (reason === 'access revoked') store.userCanAccessProfile.mockReturnValue(false)
  if (reason === 'missing Studio owner') store.getSession.mockReturnValue({ ...session, studio_user_id: null })
  if (reason === 'wrong profile') state.backgroundContinuationContexts.child.profile = 'other'
  server.dequeueNextQueuedRun(viewer, session.id)
  await new Promise(resolve => setImmediate(resolve))
  expect(execute).not.toHaveBeenCalled()
  expect(release).toHaveBeenCalledWith('parent', 'work', 'child', 'first')
  expect(state.isWorking).toBe(false)
})

it('releases a failed admission once, runs the waiting input and keeps the context for redelivery', async () => {
  const { server, state, viewer, sockets, execute, release } = fixture()
  let reject!: (error: Error) => void
  execute.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail }))
  await server.scheduleBackgroundNotification(notice)
  sockets.set(viewer.id, viewer)
  state.queue.push({ queue_id: 'next', input: 'hello', profile: 'work', source: 'cli', originSocketId: viewer.id })
  reject(new Error('setup failed'))
  await new Promise(resolve => setImmediate(resolve))
  expect(release).toHaveBeenCalledExactlyOnceWith('parent', 'work', 'child', 'first')
  expect(execute.mock.calls[1][0]).toBe(viewer)
  expect(execute.mock.calls[1][1].input).toBe('hello')
  expect(state.queue).toHaveLength(0)
  state.isWorking = false
  await server.scheduleBackgroundNotification({ ...notice, claim_id: 'retry' })
  expect(execute.mock.calls[2][1].background_claim_id).toBe('retry')
  expect(state.backgroundContinuationContexts.child).toBeDefined()
})

it.each(['timer', 'shutdown'])('releases a repeated failure on %s without keeping the parent busy', async trigger => {
  vi.useFakeTimers()
  try {
    const { server, state, release } = fixture()
    store.userCanAccessProfile.mockReturnValue(false)
    await server.scheduleBackgroundNotification(notice)
    await vi.advanceTimersByTimeAsync(0)
    await server.scheduleBackgroundNotification({ ...notice, claim_id: 'again' })
    await vi.advanceTimersByTimeAsync(500)
    expect(state.isWorking).toBe(false)
    expect(release).toHaveBeenCalledExactlyOnceWith('parent', 'work', 'child', 'first')
    if (trigger === 'shutdown') {
      Object.assign(server, {
        stopUsageUpdates() {}, stopPersonUpdates() {}, sessionStateSync: { close() {} }, finishTaskPlanRun() {},
        pendingMobileLocations: new Map(), pendingMobileCalendar: new Map(), pendingMobileHealth: new Map(),
        bridge: { close() {} }, backgroundBridge: { ...server.backgroundBridge, close() {} },
      })
      await server.close()
      expect(release).toHaveBeenCalledTimes(2)
    }
    await vi.advanceTimersByTimeAsync(30_000)
    expect(release).toHaveBeenCalledTimes(2)
    expect(release).toHaveBeenLastCalledWith('parent', 'work', 'child', 'again')
    expect(server.delayedBackgroundReleases.size).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it.each(['session', 'turn'])('does not clear a replacement %s when the original startup rejects late', async kind => {
  const { server, execute, release } = fixture()
  let reject!: (error: Error) => void
  execute.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail }))
  await server.scheduleBackgroundNotification(notice)
  const replacement = Object.assign(kind === 'session' ? {} : server.sessionMap.get('parent'), {
    isWorking: true, runStartedAt: Date.now() + 1, queue: [{ queue_id: 'queued' }],
  })
  server.sessionMap.set('parent', replacement)
  reject(new Error('stale failure'))
  await new Promise(resolve => setImmediate(resolve))
  expect(release).toHaveBeenCalledTimes(1)
  expect(replacement.isWorking).toBe(true)
  expect(replacement.queue).toHaveLength(1)
})

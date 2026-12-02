import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Audit H10 regression: the graceful-shutdown orchestrator is the most
// reliability-critical code in the server. These tests lock in idempotency,
// step ordering, and the bounded force-exit deadline using mocks + fake timers.

vi.mock('../../packages/server/src/modules/coding-agents/services/runtime/run-manager', () => ({
  codingAgentRunManager: { shutdown: vi.fn() },
}))
vi.mock('../../packages/server/src/modules/coding-agents/services/dsh/management', () => ({ shutdownDshManagement: vi.fn(async () => {}) }))
vi.mock('../../packages/server/src/modules/coding-agents/services/dsh/plugins', () => ({ shutdownDshPluginOperations: vi.fn(async () => {}) }))
vi.mock('../../packages/server/src/modules/hermes/services/gateway/runner', () => ({
  forceStopManagedGateways: vi.fn(),
  shutdownManagedGateways: vi.fn(async () => ({ stopped: 0 })),
}))
vi.mock('../../packages/server/src/modules/studio/infrastructure/database', () => ({ closeDb: vi.fn(async () => {}) }))
vi.mock('../../packages/server/src/modules/studio/public/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))
vi.mock('../../packages/server/src/modules/studio/services/voice/stt/local-model-manager', () => ({ shutdownLocalSttRuntime: vi.fn(async () => {}) }))
vi.mock('../../packages/server/src/modules/studio/public/global-agent', () => ({ stopOutboundRelayClient: vi.fn(async () => {}) }))
vi.mock('../../packages/server/src/modules/studio/services/app-relay/client', () => ({ stopAppRelayClient: vi.fn(async () => {}) }))
vi.mock('../../packages/server/src/modules/ekko/services/manager', () => ({ closeGlobalEkkoAgent: vi.fn(async () => {}) }))
vi.mock('../../packages/server/src/modules/studio/services/webhooks', () => ({ stopChatWebhookDispatcher: vi.fn(async () => {}) }))
vi.mock('../../packages/server/src/modules/studio/services/social-messages', () => ({ shutdownSocialMessageRuntimes: vi.fn(async () => {}) }))

import { createShutdownHandler, shouldStopManagedGatewaysOnShutdown } from '../../packages/server/src/bootstrap/lifecycle'

let exitSpy: any
beforeEach(() => {
  vi.useFakeTimers()
  process.env.HERMES_WEB_UI_SHUTDOWN_FORCE_EXIT_MS = '20'
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
})
afterEach(() => {
  exitSpy?.mockRestore()
  delete process.env.HERMES_WEB_UI_SHUTDOWN_FORCE_EXIT_MS
  vi.useRealTimers()
})

describe('createShutdownHandler (H10)', () => {
  it('is idempotent: repeated calls share one promise and run each step once', async () => {
    const close = vi.fn(async () => {})
    const handler = createShutdownHandler(null, undefined, undefined, undefined, [{ name: 'db', close }])
    const first = handler('SIGTERM', 0)
    const second = handler('SIGTERM', 0)
    expect(second).toBe(first)
    await first
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('runs every additional step and exits with the requested code', async () => {
    const order: string[] = []
    const handler = createShutdownHandler(null, undefined, undefined, undefined, [
      { name: 'a', close: async () => { order.push('a') } },
      { name: 'b', close: async () => { order.push('b') } },
    ])
    await handler('SIGINT', 3)
    expect(order).toEqual(['a', 'b'])
    expect(exitSpy).toHaveBeenCalledWith(3)
  })

  it('force-stops and force-exits when a step exceeds the deadline', async () => {
    const forceClose = vi.fn()
    const handler = createShutdownHandler(null, undefined, undefined, undefined, [
      { name: 'hang', close: () => new Promise<void>(() => {}), forceClose },
    ])
    void handler('SIGTERM', 7)
    await vi.advanceTimersByTimeAsync(60)
    expect(forceClose).toHaveBeenCalledTimes(1)
    expect(exitSpy).toHaveBeenCalledWith(7)
  })
})

describe('shouldStopManagedGatewaysOnShutdown', () => {
  it('honours explicit env flags and defaults to true', () => {
    expect(shouldStopManagedGatewaysOnShutdown({ HERMES_WEB_UI_STOP_GATEWAYS_ON_SHUTDOWN: '0' } as any)).toBe(false)
    expect(shouldStopManagedGatewaysOnShutdown({ HERMES_WEB_UI_STOP_GATEWAYS_ON_SHUTDOWN: '1' } as any)).toBe(true)
    expect(shouldStopManagedGatewaysOnShutdown({} as any)).toBe(true)
  })
})
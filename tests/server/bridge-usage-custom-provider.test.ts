import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ updateUsage: vi.fn(), resolveModelBaseUrl: vi.fn() }))
const manual = { provider: 'custom:my-relay', model: 'demo-model', input: 6, output: 21, cacheRead: 1.5 }

vi.mock('../../packages/server/src/modules/studio/public/logging', () => ({ logger: { warn: vi.fn() }, bridgeLogger: { warn: vi.fn() } }))
vi.mock('../../packages/server/src/modules/studio/public/profile-config', () => ({ resolveModelBaseUrl: mocks.resolveModelBaseUrl }))
vi.mock('../../packages/server/src/modules/studio/public/model-catalog', () => ({
  getModelCatalogSnapshot: () => ({ data: {}, version: 'test', fetchedAt: 0 }),
  refreshModelCatalog: vi.fn(),
}))
vi.mock('../../packages/server/src/modules/studio/repositories/usage-store', () => ({ updateUsage: mocks.updateUsage, fillMissingUsageCost: vi.fn() }))
vi.mock('../../packages/server/src/modules/studio/repositories/usage-pricing-store', () => ({ getUsagePricing: () => [manual] }))

import { recordBridgeModelUsage } from '../../packages/server/src/modules/studio/services/usage/bridge-model-usage'

function record(event: Record<string, unknown>, provider = 'custom:my-relay') {
  recordBridgeModelUsage('session', 'run', {
    api_request_id: 'request',
    model: 'demo-model',
    provider: 'custom',
    base_url: 'https://relay.example/v1/',
    usage: { input_tokens: 1000, output_tokens: 100, cache_read_tokens: 2000 },
    ...event,
  }, 'default', { model: 'demo-model', provider })
  return mocks.updateUsage.mock.calls[0][1]
}

beforeEach(() => {
  mocks.updateUsage.mockReset()
  mocks.resolveModelBaseUrl.mockReset().mockReturnValue('https://relay.example/v1')
})

it('applies the configured price when Hermes reports a named custom provider as "custom"', () => {
  const row = record({})
  expect(row.provider).toBe('custom:my-relay')
  expect(row.costPricing).toEqual({ source: 'manual', rates: manual })
  expect(row.costUsd).toBeCloseTo((1000 * 6 + 100 * 21 + 2000 * 1.5) / 1_000_000)
})

it('keeps the reported provider when the request went to another endpoint', () => {
  expect(record({ base_url: 'https://fallback.example/v1' })).toMatchObject({ provider: 'custom' })
})

it('keeps the reported provider when the endpoint cannot be compared', () => {
  expect(record({ base_url: undefined })).toMatchObject({ provider: 'custom' })
})

it('does not replace a specific reported provider', () => {
  expect(record({ provider: 'openrouter' })).toMatchObject({ provider: 'openrouter' })
})

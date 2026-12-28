import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ updateUsage: vi.fn(), catalog: vi.fn() }))
const rates = [
  { provider: 'custom:primary', model: 'demo', input: 6, output: 21, cacheRead: 0 },
  { provider: 'custom:primary', model: 'backup', input: 3, output: 3 },
  { provider: 'custom:alternate', model: 'backup', input: 15, output: 15 },
]

vi.mock('../../packages/server/src/modules/studio/public/logging', () => ({ logger: { warn: vi.fn() }, bridgeLogger: { warn: vi.fn() } }))
vi.mock('../../packages/server/src/modules/studio/public/profile-config', () => ({ resolveModelBaseUrl: vi.fn() }))
vi.mock('../../packages/server/src/modules/studio/public/model-catalog', () => ({
  getModelCatalogSnapshot: () => ({ data: mocks.catalog() || {}, version: 'test', fetchedAt: 0 }),
  refreshModelCatalog: vi.fn(),
}))
vi.mock('../../packages/server/src/modules/studio/repositories/usage-store', () => ({ updateUsage: mocks.updateUsage, fillMissingUsageCost: vi.fn() }))
vi.mock('../../packages/server/src/modules/studio/repositories/usage-pricing-store', () => ({ getUsagePricing: () => rates }))

import { recordBridgeModelUsage } from '../../packages/server/src/modules/studio/services/usage/bridge-model-usage'

function record(event: Record<string, unknown>, provider = 'custom:primary') {
  recordBridgeModelUsage('session', 'run', {
    api_request_id: 'request',
    model: 'backup',
    provider: 'custom',
    base_url: 'https://relay.example/v1',
    usage: { input_tokens: 1000, output_tokens: 0 },
    ...event,
  }, 'default', { model: 'demo', provider })
  return mocks.updateUsage.mock.calls[0][1]
}

beforeEach(() => {
  mocks.updateUsage.mockReset()
  mocks.catalog.mockReset()
})

it('applies the configured price of the selected custom provider', () => {
  const row = record({ model: 'demo', provider_identity: 'custom:primary', usage: { input_tokens: 1000, output_tokens: 0, cache_read_tokens: 100 } })
  expect(row).toMatchObject({ provider: 'custom:primary', costPricing: { source: 'manual', rates: rates[0] } })
  expect(row.costUsd).toBeCloseTo(0.006)
})

it('prices a fallback that shares the relay URL at its own rate', () => {
  const row = record({ provider_identity: 'custom:alternate' })
  expect(row.provider).toBe('custom:alternate')
  expect(row.costUsd).toBeCloseTo(0.015)
})

it.each(['cache_read', 'cache_write'])('uses a complete catalog quote when manual %s is missing', bucket => {
  mocks.catalog.mockReturnValueOnce({ relay: { models: { backup: { cost: { input: 12, output: 12, [bucket]: 1 } } } } })
  const row = record({ provider_identity: 'custom:primary', usage: { input_tokens: 1000, output_tokens: 0, [bucket + '_tokens']: 100 } })
  expect(row).toMatchObject({ provider: 'custom:primary', costSource: 'estimated', costPricing: { source: 'models.dev' } })
  expect(row.costUsd).toBeCloseTo(0.0121, 8)
})

it('retains a reported zero when manual pricing cannot cover the cached call', () => {
  const row = record({ provider_identity: 'custom:primary', usage: { input_tokens: 1000, output_tokens: 0, cache_read_tokens: 100, actual_cost_usd: 0 } })
  expect(row).toMatchObject({ costUsd: 0, costSource: 'reported' })
})

it('leaves a cached call unknown when neither quote covers all used buckets', () => {
  mocks.catalog.mockReturnValueOnce({ relay: { models: { backup: { cost: { input: 12, output: 12 } } } } })
  const row = record({ provider_identity: 'custom:primary', usage: { input_tokens: 1000, output_tokens: 0, cache_write_tokens: 100 } })
  expect(row.costUsd).toBeUndefined()
  expect(row.costPricing).toBeUndefined()
})

it('keeps the reported provider when the request has no named identity', () => {
  for (const selected of ['custom:primary', 'deepseek']) {
    mocks.updateUsage.mockReset()
    const row = record({ provider_identity: null }, selected)
    expect(row.provider).toBe('custom')
    expect(row.costUsd).toBeUndefined()
  }
})

it('does not replace a specific reported provider', () => {
  expect(record({ provider: 'openrouter', provider_identity: 'custom:primary' }).provider).toBe('openrouter')
})

it('reads the identity of each request from the bridge agent', async () => {
  const { stderr } = await promisify(execFile)(process.platform === 'win32' ? 'python' : 'python3', ['-B', resolve('tests/server/fixtures/hermes-usage-provider-identity.py')], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, timeout: 20_000,
  })
  expect(stderr).toContain('Ran 4 tests')
  expect(stderr).toContain('OK')
})

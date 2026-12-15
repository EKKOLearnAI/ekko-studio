import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  groups: [] as Array<{ provider: string; models: string[]; base_url?: string }>,
  stored: new Map<string, number>(),
}))

vi.mock('../../packages/server/src/modules/studio/public/provider-account', () => ({
  providerRequestProfile: () => 'default',
}))
vi.mock('../../packages/server/src/modules/studio/public/model-routing', () => ({
  // Synchronous in production: unifiedCatalog() awaits only the route namespace.
  qualifyModelRoute: (namespace: string, model: string) => `${namespace}/${model}`,
  providerRouteNamespace: async (_profile: string, provider: string) => provider.replace(/^custom:/, ''),
  canonicalModelRoute: async (id: string) => id,
}))
vi.mock('../../packages/server/src/modules/studio/public/session-agent-runtime', () => ({
  getSessionAvailableModelGroups: async () => mocks.groups,
}))
vi.mock('../../packages/server/src/modules/studio/contracts/providers', () => ({
  resolveProviderCatalogApiMode: () => 'chat_completions',
}))
vi.mock('../../packages/server/src/modules/studio/public/provider-upstream', () => ({
  resolveProviderUpstream: async () => ({ apiKey: '', baseUrl: '' }),
}))
vi.mock('../../packages/server/src/modules/studio/services/model-api/keys', () => ({
  findModelApiKey: () => null,
}))
vi.mock('../../packages/server/src/modules/studio/public/provider-context', () => ({
  readModelContextRecord: (profile: string, provider: string, model: string) => {
    const limit = mocks.stored.get(`${profile}|${provider}|${model}`)
    return limit === undefined ? { available: true } : { available: true, row: { context_limit: limit } }
  },
}))

import { listApiModels } from '../../packages/server/src/modules/studio/services/model-api/service'

beforeEach(() => {
  mocks.groups = [{ provider: 'custom:local', models: [], base_url: 'http://127.0.0.1:1/v1' }]
  mocks.stored.clear()
})

it('advertises the stored context length so clients stop guessing a family default', async () => {
  mocks.groups[0].models = ['minimax-m4']
  mocks.stored.set('default|custom:local|minimax-m4', 1_000_000)
  const body = await listApiModels(['default'])
  expect(body.data).toHaveLength(1)
  expect(body.data[0]).toMatchObject({ id: 'local/minimax-m4', context_length: 1_000_000 })
})

it('omits the field when no window is stored instead of inventing one', async () => {
  mocks.groups[0].models = ['unlisted-model']
  const body = await listApiModels(['default'])
  expect(body.data).toHaveLength(1)
  expect(body.data[0]).not.toHaveProperty('context_length')
})

it('ignores unusable stored values', async () => {
  mocks.groups[0].models = ['minimax-m4']
  mocks.stored.set('default|custom:local|minimax-m4', 0)
  const body = await listApiModels(['default'])
  expect(body.data[0]).not.toHaveProperty('context_length')
})

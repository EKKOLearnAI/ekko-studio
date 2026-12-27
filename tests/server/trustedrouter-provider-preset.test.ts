import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../packages/server/src/modules/studio/public/provider-config', () => ({}))
vi.mock('../../packages/server/src/modules/studio/public/provider-context', () => ({}))
vi.mock('../../packages/server/src/modules/hermes/services/profiles/profile', () => ({}))
vi.mock('../../packages/server/src/modules/studio/public/logging', () => ({
  logger: { warn: vi.fn(), error: vi.fn() },
}))

import { requestHeaders } from '../../packages/ekko-agent/src/model/http'
import { PROVIDER_ENV_MAP, fetchProviderModels } from '../../packages/server/src/modules/hermes/services/profiles/config'
import { fetchProviderCatalogForTest } from '../../packages/server/src/modules/hermes/services/providers/provider-editor'
import { PROVIDER_PRESETS } from '../../packages/server/src/modules/studio/contracts/providers'

const baseUrl = 'https://api.trustedrouter.com/v1'
const attribution = { 'HTTP-Referer': 'https://ekkostudio.xyz', 'X-Title': 'Ekko Studio' }
const remoteFetch = vi.fn()

beforeEach(() => {
  remoteFetch.mockReset()
  vi.stubGlobal('fetch', remoteFetch)
})
afterEach(() => { vi.unstubAllGlobals() })

describe('TrustedRouter provider preset', () => {
  it('is a chat-completions preset saved with its key in config', () => {
    const preset = PROVIDER_PRESETS.find(entry => entry.value === 'trustedrouter')
    expect(preset).toMatchObject({
      label: 'TrustedRouter', builtin: true, base_url: baseUrl,
      api_mode: 'chat_completions', catalog_api_mode: 'chat_completions',
    })
    expect(preset!.models.every(model => /^[a-z0-9-]+\/[a-z0-9.-]+$/.test(model))).toBe(true)
    expect(new Set(preset!.models).size).toBe(preset!.models.length)
    expect(PROVIDER_ENV_MAP.trustedrouter).toEqual({ api_key_env: '', base_url_env: '' })
  })

  it('reads the live model list and names the app', async () => {
    const body = { data: [{ id: 'openai/gpt-6.2-sol', name: 'OpenAI: GPT-6.2 Sol', context_length: 1050000 }, { id: 'anthropic/claude-sonnet-5.6' }] }
    remoteFetch.mockImplementation(async () => Response.json(body))
    expect(await fetchProviderModels(baseUrl, 'test-key')).toEqual(['anthropic/claude-sonnet-5.6', 'openai/gpt-6.2-sol'])
    expect(await fetchProviderCatalogForTest(baseUrl, 'test-key', 'chat_completions')).toHaveLength(2)
    for (const [url, init] of remoteFetch.mock.calls) {
      expect(String(url)).toBe(`${baseUrl}/models`)
      expect(init.headers).toMatchObject({ ...attribution, Authorization: 'Bearer test-key' })
    }
  })

  it('accepts a model list over 2 MiB', async () => {
    remoteFetch.mockResolvedValue(Response.json({ data: [{ id: 'openai/gpt-6.2-sol', description: 'x'.repeat(2.5 * 1024 * 1024) }] }))
    expect(await fetchProviderCatalogForTest(baseUrl, 'test-key')).toEqual(['openai/gpt-6.2-sol'])
  })

  it('names the app on TrustedRouter model requests only', () => {
    const config = { id: 'custom:trustedrouter', type: 'openai-compatible' as const, defaultModel: 'deepseek/deepseek-v4-flash', baseUrl }
    expect(requestHeaders(config)).toMatchObject(attribution)
    for (const id of ['trustedrouter', 'custom:trustedrouter', 'custom_trustedrouter']) {
      for (const url of ['https://relay.invalid/v1', 'https://api.trustedrouter.com.relay.invalid/v1']) {
        const headers = requestHeaders({ ...config, id, baseUrl: url })
        expect(headers).not.toHaveProperty('X-Title')
        expect(headers).not.toHaveProperty('HTTP-Referer')
      }
    }
    expect(requestHeaders({ ...config, id: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1' })).not.toHaveProperty('X-Title')
    expect(requestHeaders({ ...config, id: 'openrouter', baseUrl: 'https://relay.invalid/v1' })).toMatchObject({ 'HTTP-Referer': 'https://ekkostudio.xyz', 'X-OpenRouter-Title': 'Ekko Studio' })
  })
})

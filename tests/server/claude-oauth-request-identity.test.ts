import { expect, it, vi } from 'vitest'

const fixtures = vi.hoisted(() => ({
  configuration: {} as Record<string, any>,
  calls: [] as Array<{ url: string; init: any }>,
}))

vi.mock('../../packages/server/src/modules/studio/public/provider-config', () => ({
  readConfigYamlForProfile: async () => fixtures.configuration,
}))
vi.mock('../../packages/server/src/modules/studio/public/provider-runtime', () => ({
  getModelRuntimeCapabilities: () => undefined,
}))
vi.mock('../../packages/server/src/modules/studio/services/providers/account-store', () => ({
  withProviderAccount: (_userId: unknown, operation: () => unknown) => operation(),
}))

import { createProviderHttpTransport } from '../../packages/server/src/modules/studio/services/providers/http-transport'

const IDENTITY = "You are Claude Code, Anthropic's CLI for Claude."

function transport() {
  return createProviderHttpTransport({
    createFetch: () => async (url: any, init: any) => {
      fixtures.calls.push({ url: String(url), init })
      return Response.json({ id: 'msg-1', content: [] })
    },
    headers: () => undefined,
  })
}

function request(body: Record<string, any>, translatedTo?: 'anthropic_messages' | 'chat_completions', provider = 'claude-oauth') {
  return {
    url: 'https://api.anthropic.com/v1/messages',
    apiKey: 'oauth-access-token',
    provider,
    model: 'claude-opus-5-5',
    profile: 'default',
    ownerUserId: 1,
    translatedTo,
    body,
    headers: {},
  } as any
}

async function wireBody(input: any) {
  fixtures.calls = []
  await transport()(input)
  expect(fixtures.calls).toHaveLength(1)
  return JSON.parse(fixtures.calls[0].init.body)
}

it('opens the Anthropic system prompt with the Claude Code identity for OAuth Providers', async () => {
  fixtures.configuration = { providers: { 'claude-oauth': { name: 'claude-oauth' } }, prompt_caching: { cache_ttl: null } }
  const body = await wireBody(request({
    model: 'claude-opus-5-5',
    system: 'You are Ekko Studio.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply OK.' }] }],
  }, 'anthropic_messages'))
  expect(body.system).toEqual([
    { type: 'text', text: IDENTITY },
    { type: 'text', text: 'You are Ekko Studio.' },
  ])
  expect(body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Reply OK.' }] }])
})

it('keeps the identity ahead of the cached system prefix', async () => {
  fixtures.configuration = {
    providers: { 'claude-oauth': { name: 'claude-oauth' } },
    prompt_caching: { cache_ttl: '5m' },
  }
  const body = await wireBody(request({
    model: 'claude-opus-5-5',
    system: 'You are Ekko Studio.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply OK.' }] }],
  }, 'anthropic_messages'))
  expect(body.system).toEqual([
    { type: 'text', text: IDENTITY },
    { type: 'text', text: 'You are Ekko Studio.', cache_control: { type: 'ephemeral' } },
  ])
})

it('leaves a request that already opens with the identity untouched', async () => {
  fixtures.configuration = { providers: { 'claude-oauth': { name: 'claude-oauth' } } }
  const system = [{ type: 'text', text: IDENTITY }, { type: 'text', text: 'Keep going.' }]
  const body = await wireBody(request({ model: 'claude-opus-5-5', system, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }, 'anthropic_messages'))
  expect(body.system).toEqual(system)
})

it('adds the identity to a native Messages request without a system prompt', async () => {
  fixtures.configuration = { providers: { 'claude-oauth': { name: 'claude-oauth' } } }
  const body = await wireBody(request({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply OK.' }] }] }))
  expect(body.system).toEqual([{ type: 'text', text: IDENTITY }])
})

it('does not reshape other Providers or other protocols', async () => {
  fixtures.configuration = { providers: { anthropic: { name: 'anthropic' } }, prompt_caching: { cache_ttl: null } }
  const apiKeyBody = await wireBody(request({
    model: 'claude-opus-5-5',
    system: 'You are Ekko Studio.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }, 'anthropic_messages', 'anthropic'))
  expect(apiKeyBody.system).toBe('You are Ekko Studio.')

  fixtures.configuration = { providers: { 'claude-oauth': { name: 'claude-oauth' } }, prompt_caching: { cache_ttl: null } }
  const chatBody = { model: 'claude-opus-5-5', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
  const wire = await wireBody({ ...request(chatBody, 'chat_completions'), url: 'https://upstream.invalid/v1/chat/completions' })
  expect(wire).toEqual(chatBody)
})

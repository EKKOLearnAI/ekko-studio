import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import YAML from 'js-yaml'
import Koa from 'koa'
import { once } from 'node:events'

const fixture = vi.hoisted(() => ({
  home: '', shared: false, disabled: false,
  profiles: (id: number): string[] => id === 1 ? ['work', 'default'] : fixture.shared ? ['work'] : ['default'],
}))
vi.mock('../../packages/server/src/modules/studio/public/config', () => ({
  config: { get appHome() { return fixture.home }, port: 18648 },
}))
vi.mock('../../packages/server/src/modules/studio/repositories/users-store', () => ({
  findUserById: (id: number) => ({ id: Number(id), username: 'fixture', role: Number(id) === 1 ? 'super_admin' : 'admin', status: 'active' }),
  listUserProfiles: (id: number) => fixture.profiles(id).map(profile_name => ({ profile_name })),
  userCanAccessProfile: (id: number, profile: string) => fixture.profiles(id).includes(profile),
  touchUserLogin: vi.fn(),
  listUsers: () => [
    { id: 1, status: 'active', role: 'super_admin', profiles: [] },
    { id: 2, status: 'active', role: 'admin', profiles: fixture.profiles(2) },
  ],
}))
vi.mock('../../packages/server/src/modules/studio/public/app-config', () => ({
  readAppConfig: async () => ({}), invalidateAppConfigCache: () => {}, providerDisplayLabel: vi.fn(),
}))

vi.mock('../../packages/server/src/modules/studio/services/auth/token-auth', () => ({ getToken: async () => 'local-fixture' }))
vi.mock('../../packages/server/src/modules/studio/services/session-shares/http-access', () => ({ handleSessionShareHttp: async () => false }))
vi.mock('../../packages/server/src/modules/studio/services/person/task-chat', () => ({ ownedPersonTaskSession: vi.fn() }))

import { createRequestBodyParser } from '../../packages/server/src/modules/studio/middleware/request-body-parser'
import { requireUserJwt, resolveUserProfile, signUserJwt } from '../../packages/server/src/modules/studio/middleware/auth'
import { providerAccountMiddleware } from '../../packages/server/src/modules/studio/middleware/provider-account'
import { PROVIDER_PRESETS } from '../../packages/server/src/modules/studio/contracts/providers'
import { mediaRoutes } from '../../packages/server/src/modules/studio/routes/media'
import { apiKeyImageGenerate } from '../../packages/server/src/modules/studio/controllers/media'
import { configureProfileConfig } from '../../packages/server/src/modules/studio/public/profile-config'
import { configureProviderSources, withProviderAccount, providerAccountHome } from '../../packages/server/src/modules/studio/public/provider-account'
import { configureProviderProjection, synchronizeHermesProvider, studioModelGatewayUrl } from '../../packages/server/src/modules/studio/public/provider-projection'
import { updateSupplementalConfig } from '../../packages/server/src/modules/studio/services/providers/supplemental-routing'
import { configureSessionAgentRuntime } from '../../packages/server/src/modules/studio/public/session-agent-runtime'
import { configureProviderUpstream } from '../../packages/server/src/modules/studio/public/provider-upstream'
import { resolveEkkoProviderRuntimeConfig } from '../../packages/server/src/modules/ekko/services/provider-runtime'

const provider = 'custom:生图/视频'
const model = 'vendor/gpt-image-2.6-sunburst-4k'
const base = 'https://images.invalid/api/v3'
const source = (profile = 'work') => join(fixture.home, 'profiles', profile)
const configPath = () => join(source(), 'config.yaml')
const readProfile = async (profile = 'work') => YAML.load(await readFile(join(source(profile), 'config.yaml'), 'utf8')) as any
const localFetch = globalThis.fetch
const http = vi.fn<typeof fetch>()
const upstream = vi.fn(resolveEkkoProviderRuntimeConfig)
const sse = (...events: object[]) => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join('') + 'data: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } })
const result = Buffer.from('final').toString('base64')
const image = 'data:image/png;base64,aW5wdXQ='

beforeEach(async () => {
  fixture.home = await mkdtemp(join(tmpdir(), 'studio-media-images-'))
  fixture.shared = fixture.disabled = false
  vi.stubEnv('AUTH_JWT_SECRET', 'test-secret')
  vi.stubEnv('HERMES_WEB_UI_DISABLE_PROVIDER_PROJECTION', undefined)
  vi.stubEnv('STUDIO_TEST_IMAGE_KEY', 'wrong-process-value')
  vi.stubGlobal('fetch', http.mockReset().mockImplementation(async () => sse(
    { type: 'image_generation.partial_image', b64_json: 'ignored' }, { data: [{ b64_json: result }] },
  )))
  for (const profile of ['work', 'default']) {
    await mkdir(source(profile), { recursive: true })
    await writeFile(join(source(profile), 'config.yaml'), YAML.dump(profile === 'default' ? {} : {
      providers: { '生图/视频': { base_url: base, key_env: 'STUDIO_TEST_IMAGE_KEY', models: [model, 'other/model'] } },
    }))
    await writeFile(join(source(profile), '.env'), 'STUDIO_TEST_IMAGE_KEY=account-only-fixture\n')
  }
  configureProfileConfig({ listProfileNames: () => ['work', 'default'], getActiveProfileName: () => 'work',
    readConfigYamlForProfile: readProfile, getProfileDir: source, providerEnvironmentMap: {},
    safeReadFile: (path: string) => readFile(path, 'utf8') } as any)
  configureProviderSources({ profiles: userId => ({ names: fixture.profiles(userId) }), profileDir: source, environmentKeys: [] })
  const groups = async () => [{ provider, models: [model, 'other/model'], model_meta: { [model]: { disabled: fixture.disabled } } }]
  configureProviderProjection(groups)
  configureSessionAgentRuntime({ getAvailableModelGroups: groups } as any)
  configureProviderUpstream(upstream.mockReset().mockImplementation(resolveEkkoProviderRuntimeConfig))
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await rm(fixture.home, { recursive: true, force: true })
})

async function project(user = 1) {
  await withProviderAccount(user, async () => {
    await updateSupplementalConfig('work', 'auxiliary', () => ({
      image_generation: { provider, model, timeout: 60 }, image_edit: { provider, model: 'other/model' },
    }))
    await synchronizeHermesProvider('work')
  }, 'work')
  expect((await readProfile()).auxiliary.image_generation.provider).toBe('ekkostudio')
}

async function generate(mode: string, extra = {}, user = 1, bound = user, boundProfile = 'work') {
  const ctx: any = {
    state: { profile: { name: 'work' }, ...(user ? { user: { id: user, role: 'admin', profiles: fixture.profiles(user) } } : { serverTokenAuth: true }) },
    get: () => '', query: {}, request: { body: { mode, prompt: 'paint', ...(mode !== 'text' && { image_base64: image }), ...extra } },
  }
  if (bound) await withProviderAccount(bound, () => apiKeyImageGenerate(ctx), boundProfile)
  else await apiKeyImageGenerate(ctx)
  return ctx
}

it('uses the APIKey global endpoint once for default image generation', async () => {
  const preset = PROVIDER_PRESETS.find(item => item.value === 'fun-codex')!
  await writeFile(configPath(), YAML.dump({ providers: { 'fun-codex': { base_url: preset.base_url, api_key: 'image-fixture' } } }))
  expect((await generate('text')).body.ok).toBe(true)
  expect(http.mock.calls.map(([url]) => url)).toEqual(['https://ai.api.tm/v1/images/generations'])
})

it.each(['text', 'edit'])('routes a projected %s to the account upstream and saves only the final SSE image', async mode => {
  await project()
  const ctx = await generate(mode, { size: '1024x1536', quality: 'high' })
  expect(ctx.body.ok).toBe(true)
  expect(ctx.body.provider).toBe('生图/视频')
  expect(ctx.body.base_url).toBe(base)
  expect(await readFile(ctx.body.output_paths[0], 'utf8')).toBe('final')
  expect(http).toHaveBeenCalledTimes(1)
  const [url, init] = http.mock.calls[0]
  expect(url).toBe(base + '/images/' + (mode === 'text' ? 'generations' : 'edits'))
  expect(new Headers(init?.headers).get('authorization') === 'Bearer account-only-fixture').toBe(true)
  expect(new Headers(init?.headers).get('accept')).toBe('text/event-stream')
  expect(new Headers(init?.headers).has('x-studio-profile')).toBe(false)
  const fields = { model, prompt: 'paint', size: '1024x1536', quality: 'high', response_format: 'b64_json' }
  if (mode === 'text') expect(JSON.parse(String(init?.body))).toMatchObject({ ...fields, n: 1, stream: true })
  else {
    const form = init?.body as FormData
    expect(Object.fromEntries(form)).toMatchObject({ ...fields, n: '1', stream: 'true' })
    expect(await (form.get('image') as Blob).text()).toBe('input')
    expect(new Headers(init?.headers).has('content-type')).toBe(false)
  }
})

it('honors explicit provider aliases and raw model overrides for a uniquely owned local request', async () => {
  await project()
  const ctx = await generate('edit', { provider_name: provider, model: 'other/model', api_key: 'ignored', base_url: 'https://wrong.invalid' }, 0)
  expect(ctx.body.ok).toBe(true)
  expect(http.mock.calls[0][0]).toBe(base + '/images/edits')
  expect((http.mock.calls[0][1]?.body as FormData).get('model')).toBe('other/model')
  expect(new Headers(http.mock.calls[0][1]?.headers).get('authorization') === 'Bearer account-only-fixture').toBe(true)
})

it('resolves explicit providers even after their legacy definition is removed by projection', async () => {
  await project()
  const profile = await readProfile()
  delete profile.providers['生图/视频']
  await writeFile(configPath(), YAML.dump(profile))
  expect((await generate('text', { custom_provider: '生图/视频' })).body.ok).toBe(true)
  expect(JSON.parse(String(http.mock.calls[0][1]?.body)).model).toBe(model)
})

it('keeps the Responses route for image-to-image and reads its completion event', async () => {
  await project()
  http.mockResolvedValueOnce(sse({ type: 'response.image_generation_call.partial_image', partial_image_b64: 'ignored' },
    { type: 'response.completed', response: { output: [{ result }] } }))
  const ctx = await generate('image')
  expect(ctx.body.ok).toBe(true)
  const [url, init] = http.mock.calls[0]
  expect(url).toBe(studioModelGatewayUrl() + '/responses')
  expect(new Headers(init?.headers).get('x-studio-profile')).toBe('work')
  expect(JSON.parse(String(init?.body))).toMatchObject({ model: '生图%2F视频/other/model', store: false, stream: true,
    tools: [{ type: 'image_generation' }] })
  expect(await readFile(ctx.body.output_paths[0], 'utf8')).toBe('final')
  expect(upstream).not.toHaveBeenCalled()
})

it.each(['text', 'edit', 'image'])('preserves direct legacy %s routing, including provider fallback and versioned base paths', async mode => {
  await writeFile(configPath(), YAML.dump({ custom_providers: [{ name: 'old', base_url: 'https://legacy.invalid/v1', api_key: 'old-fixture' }],
    auxiliary: { image_generation: { provider: 'custom:old', model }, image_edit: { model: 'host' } } }))
  expect((await generate(mode, {}, 0)).body.ok).toBe(true)
  const [url, init] = http.mock.calls[0]
  expect(url).toBe('https://legacy.invalid/v1/' + ({ text: 'images/generations', edit: 'images/edits', image: 'responses' } as any)[mode])
  expect(new Headers(init?.headers).get('authorization') === 'Bearer old-fixture').toBe(true)
  expect(upstream).not.toHaveBeenCalled()
})

it.each(['text', 'edit', 'image'])('accepts a non-streaming %s JSON result despite stream=true', async mode => {
  await project()
  http.mockResolvedValueOnce(Response.json(mode === 'image' ? { output: [{ result }] } : { data: [{ b64_json: result }] }))
  const ctx = await generate(mode)
  expect(ctx.body.ok).toBe(true)
  expect(await readFile(ctx.body.output_paths[0], 'utf8')).toBe('final')
})

it('rejects inaccessible Profiles, mismatched request scopes, foreign projections and ambiguous local owners', async () => {
  await project()
  expect((await generate('edit', {}, 2)).status).toBe(403)
  expect((await generate('text', {}, 1, 2)).status).toBe(403)
  expect((await generate('text', {}, 1, 1, 'default')).status).toBe(403)
  fixture.shared = true
  expect((await generate('text', {}, 0)).status).toBe(403)
  expect((await generate('edit', {}, 2)).status).toBe(403)
  expect(http).not.toHaveBeenCalled()
  expect(upstream).not.toHaveBeenCalled()
})

it('uses the current account credential on a shared Profile and never falls back to legacy secrets', async () => {
  await project()
  fixture.shared = true
  await project(2)
  await withProviderAccount(2, async () => {
    await writeFile(join(providerAccountHome(), '.env'), 'STUDIO_TEST_IMAGE_KEY=second-fixture\n')
  })
  const ctx = await generate('text', {}, 2)
  expect(ctx.body.ok).toBe(true)
  expect(new Headers(http.mock.calls[0][1]?.headers).get('authorization') === 'Bearer second-fixture').toBe(true)
  expect((await generate('text', {}, 1)).status).toBe(403)
  expect(http).toHaveBeenCalledTimes(1)
})

it('keeps missing provider diagnostics and blocks a revoked projected credential', async () => {
  expect((await generate('text')).body.code).toBe('missing_fun_codex_provider')
  expect((await generate('edit', { provider: 'unknown' })).body.code).toBe('missing_apikey_image_provider')
  await project()
  const cfg = await readProfile()
  cfg.providers.ekkostudio.api_key = 'studio_model_invalid'
  await writeFile(configPath(), YAML.dump(cfg))
  const ctx = await generate('text')
  expect(ctx.status).toBe(401)
  expect(JSON.stringify(ctx.body)).not.toContain('studio_model_')
  expect(http).not.toHaveBeenCalled()
})

it('does not dispatch unavailable, disabled, or cross-account routes', async () => {
  await project()
  fixture.disabled = true
  expect((await generate('text')).status).toBe(403)
  fixture.disabled = false
  expect((await generate('text', { model: 'not-in-account' })).status).toBe(403)
  const cfg = await readProfile()
  cfg.auxiliary.image_generation.model = 'unregistered/model'
  await writeFile(configPath(), YAML.dump(cfg))
  expect((await generate('edit')).status).toBe(403)
  expect(http).not.toHaveBeenCalled()
})

it('never sends an internal credential externally or loops Images back through the gateway', async () => {
  await project()
  upstream.mockResolvedValueOnce({ provider, baseUrl: base, apiKey: 'studio_model_fixture' })
  expect((await generate('text')).status).toBe(401)
  upstream.mockResolvedValueOnce({ provider, baseUrl: studioModelGatewayUrl(), apiKey: 'upstream-fixture' })
  expect((await generate('edit')).status).toBe(502)
  upstream.mockResolvedValueOnce({ provider, baseUrl: base })
  expect((await generate('edit')).status).toBe(401)
  expect(http).not.toHaveBeenCalled()
})

it.each([401, 403])('keeps the upstream HTTP %s diagnostic but never echoes secrets', async status => {
  await project()
  http.mockResolvedValueOnce(new Response('key=account-only-fixture Bearer studio_model_fixture', { status }))
  const ctx = await generate('edit')
  expect(ctx.status).toBe(502)
  expect(ctx.body.code).toBe('image_generation_failed')
  expect(ctx.body.error).toContain(String(status))
  expect(JSON.stringify(ctx.body)).not.toMatch(/fixture|Bearer/)
})

it('redacts failures from credentials, transport, and SSE payloads', async () => {
  await project()
  upstream.mockRejectedValueOnce(new Error('account-only-fixture'))
  const failed = await generate('text')
  expect(failed.status).toBe(502)
  expect(http).not.toHaveBeenCalled()
  http.mockRejectedValueOnce(new Error('request with account-only-fixture failed'))
  const network = await generate('text')
  http.mockResolvedValueOnce(sse({ type: 'error', error: { message: 'account-only-fixture' } }))
  const stream = await generate('text')
  for (const ctx of [failed, network, stream]) {
    expect(ctx.status).toBe(502)
    expect(JSON.stringify(ctx.body)).not.toContain('fixture')
  }
})

it.each(['text', 'edit'])('preserves the explicit %s model on legacy direct routes', async mode => {
  await writeFile(configPath(), YAML.dump({ custom_providers: [{ name: 'old', base_url: 'https://old.invalid', api_key: 'direct' }],
    auxiliary: { image_generation: { provider: 'old', model } } }))
  const ctx = await generate(mode, { model: 'other/model' })
  expect(ctx.body.ok).toBe(true)
  const body = http.mock.calls[0][1]?.body
  expect(body instanceof FormData ? body.get('model') : JSON.parse(String(body)).model).toBe('other/model')
})

it('rejects an unbound caller and preserves the output path and required input checks', async () => {
  await project()
  const ctx: any = { state: { profile: { name: 'work' } }, query: {}, get: () => '', request: { body: { mode: 'text', prompt: 'paint' } } }
  await apiKeyImageGenerate(ctx)
  expect(ctx.status).toBe(401)
  expect((await generate('text', { output_path: join(fixture.home, 'not-allowed.png') })).status).toBe(403)
  expect((await generate('edit', { image_base64: '' })).status).toBe(400)
  expect(http).not.toHaveBeenCalled()
})

it('uses one account provider with a raw generation model even if the caller echoes the projected ID', async () => {
  await project()
  const projected = (await readProfile()).auxiliary.image_generation.model
  const ctx = await generate('text', { provider: 'custom:ekkostudio', model: projected })
  expect(ctx.body.ok).toBe(true)
  expect(JSON.parse(String(http.mock.calls[0][1]?.body)).model).toBe(model)
  expect(upstream).toHaveBeenCalledWith({ profile: 'work', provider, model })
})

it('rejects mismatched credential and endpoint metadata before any image fetch', async () => {
  await project()
  const cfg = await readProfile()
  cfg.auxiliary.image_generation.api_key = 'studio_model_stale'
  await writeFile(configPath(), YAML.dump(cfg))
  expect((await generate('text')).status).toBe(401)
  cfg.providers.ekkostudio.base_url = 'https://wrong.invalid'
  await writeFile(configPath(), YAML.dump(cfg))
  expect((await generate('image')).status).toBe(403)
  expect(http).not.toHaveBeenCalled()
})

it('does not return credentials in response metadata or thrown transport errors with a status', async () => {
  await project()
  upstream.mockResolvedValueOnce({ provider, apiKey: 'secret-fixture', baseUrl: 'https://images.invalid/secret-fixture/v1?key=secret-fixture' })
  const success = await generate('text')
  expect(success.body.ok).toBe(true)
  expect(JSON.stringify(success.body)).not.toContain('secret-fixture')
  http.mockRejectedValueOnce(Object.assign(new Error('secret-fixture'), { status: 401 }))
  const failure = await generate('edit')
  expect(failure.status).toBe(502)
  expect(JSON.stringify(failure.body)).not.toContain('secret-fixture')
})

it('enforces real HTTP login, Profile and internal-token boundaries before image dispatch', async () => {
  await project()
  const { getAvailableModelGroupsForProfile } = await import('../../packages/server/src/modules/hermes/controllers/models')
  configureSessionAgentRuntime({ getAvailableModelGroups: getAvailableModelGroupsForProfile } as any)
  const app = new Koa()
  app.use(createRequestBodyParser()).use(requireUserJwt).use(resolveUserProfile).use(providerAccountMiddleware).use(mediaRoutes.routes())
  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test port')
    const send = (token: string, path = '/api/studio/media/apikey-image-generate') =>
      localFetch(`http://127.0.0.1:${address.port}${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-hermes-profile': 'work', authorization: 'Bearer ' + token },
        body: JSON.stringify({ mode: 'edit', prompt: 'paint', image_base64: image }),
      })
    const jwt = (id: number) => signUserJwt({ id, username: 'fixture', role: id === 1 ? 'super_admin' : 'admin' }, 'test-secret')
    expect((await send('invalid')).status).toBe(401)
    expect((await send(jwt(2))).status).toBe(403)
    const internal = (await readProfile()).providers.ekkostudio.api_key
    expect((await send(internal, '/api/ekko-studio/models/v1/images/edits')).status).toBe(401)
    expect(http).not.toHaveBeenCalled()
    for (const token of [jwt(1), 'local-fixture']) {
      const response = await send(token)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ ok: true, profile: 'work', provider: '生图/视频' })
    }
    expect(http.mock.calls.map(([url]) => url)).toEqual([base + '/images/edits', base + '/images/edits'])
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

it('prefers legacy profile-local environment values and rejects internal credentials on direct URLs', async () => {
  const profile = await readProfile()
  profile.auxiliary = { image_generation: { provider, model } }
  await writeFile(configPath(), YAML.dump(profile))
  expect((await generate('text', {}, 0)).body.ok).toBe(true)
  expect(new Headers(http.mock.calls[0][1]?.headers).get('authorization') === 'Bearer account-only-fixture').toBe(true)
  profile.providers['生图/视频'].api_key = 'studio_model_wrong_destination'
  await writeFile(configPath(), YAML.dump(profile))
  expect((await generate('edit', {}, 0)).status).toBe(401)
  expect(http).toHaveBeenCalledTimes(1)
})

it('returns a safe failure for an incomplete stream, malformed JSON, or timeout', async () => {
  await project()
  http.mockResolvedValueOnce(sse({ type: 'image_generation.partial_image', partial_image_b64: 'ignored' }))
  expect((await generate('text')).status).toBe(502)
  http.mockResolvedValueOnce(new Response('account-only-fixture', { headers: { 'content-type': 'application/json' } }))
  const malformed = await generate('edit')
  expect(malformed.status).toBe(502)
  expect(JSON.stringify(malformed.body)).not.toContain('fixture')
  http.mockRejectedValueOnce(new DOMException('account-only-fixture', 'TimeoutError'))
  const timeout = await generate('text')
  expect(timeout.status).toBe(504)
  expect(JSON.stringify(timeout.body)).not.toContain('fixture')
})

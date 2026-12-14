import { join } from 'node:path'
import { getCompatibleCustomProviders, resolveCustomProviderApiKey, type NormalizedCustomProvider } from '../../contracts/provider-compat'
import { providerNameKey } from '../../contracts/provider-identity'
import { LEGACY_PROVIDER_CREDENTIAL } from '../../contracts/legacy-provider-credential'
import { readConfigYamlForProfile } from '../../public/media-profile-config'
import { getProfileDir, safeReadFile } from '../../public/profile-config'
import { resolveProviderUpstream } from '../../public/provider-upstream'
import { getSessionAvailableModelGroups } from '../../public/session-agent-runtime'
import { listUsers } from '../../public/users'
import {
  authenticateInternalModelCredential, providerProfiles, providerRequestAccountId, providerRequestProfile, withProviderAccount,
} from './account-store'
import { studioModelGatewayUrl } from './hermes-projection'
import { logicalModelSelection } from './model-routes'

const DEFAULT_PROVIDER = 'fun-codex'
export const DEFAULT_IMAGE_MODEL = 'gpt-image-2'
export type ApiKeyImageMode = 'text' | 'image' | 'edit'
type ApiKeyImageProvider = {
  name: string
  apiKey: string
  baseUrl: string
  model: string
  gatewayProfile?: string
}
export interface ImageRoute {
  provider: ApiKeyImageProvider
  generation: string
  edit: string
  timeoutMs?: number
}
interface ImageCaller { user?: { id: number }; serverTokenAuth?: boolean }

export class ImageRequestError extends Error {
  constructor(readonly status: number, message: string, readonly code = 'image_generation_failed') {
    super(message)
  }
}

function providerName(value: unknown): string {
  return String(value || '').trim().replace(/^custom:/, '').trim()
}

function providerKey(value: unknown): string {
  return providerNameKey(providerName(value))
}

function missingProvider(name: string): never {
  const builtIn = providerKey(name) === DEFAULT_PROVIDER
  throw new ImageRequestError(401, builtIn ? 'Missing fun-codex provider in this profile.' : 'Missing image provider in this profile.',
    builtIn ? 'missing_fun_codex_provider' : 'missing_apikey_image_provider')
}

function denied(): never {
  throw new ImageRequestError(403, 'Image route is not available for this account or profile.', 'image_route_forbidden')
}

function invalidCredential(): never {
  throw new ImageRequestError(401, 'Image provider credential is missing or invalid.', 'invalid_image_provider_credential')
}

function settings(entry: any) {
  const provider = typeof entry?.provider === 'string' ? entry.provider.trim() : ''
  const timeout = Number(entry?.timeout)
  return {
    provider: provider === 'auto' || provider === 'main' ? '' : provider,
    model: typeof entry?.model === 'string' ? entry.model.trim() : '',
    apiKey: typeof entry?.api_key === 'string' ? entry.api_key.trim() : undefined,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? Math.floor(timeout * 1000) : undefined,
  }
}

async function nativeKey(profile: string, entry: NormalizedCustomProvider): Promise<string> {
  if (entry.api_key || !entry.key_env) return entry.api_key || ''
  const env = await safeReadFile(join(getProfileDir(profile), '.env'))
  return resolveCustomProviderApiKey(entry, env || '') || process.env[entry.key_env]?.trim() || ''
}

export function publicImageBaseUrl({ baseUrl, apiKey }: ApiKeyImageProvider): string {
  const url = new URL(baseUrl)
  // Endpoint metadata is returned to the caller. Omit URL credentials, query
  // parameters and paths which embed the provider secret.
  if (url.pathname.includes(apiKey) || url.pathname.includes(encodeURIComponent(apiKey))) return url.origin
  return url.origin + (url.pathname === '/' && !baseUrl.endsWith('/') ? '' : url.pathname)
}

function validateUpstream(baseUrl: string, apiKey: string) {
  if (!apiKey || apiKey === LEGACY_PROVIDER_CREDENTIAL || apiKey.startsWith('studio_model_')) invalidCredential()
  const url = URL.parse(baseUrl)
  if (!url || !['http:', 'https:'].includes(url.protocol) || /\/api\/ekko-studio\/models(?:\/|$)/i.test(url.pathname)) {
    throw new ImageRequestError(502, 'Image provider endpoint is unavailable.', 'invalid_image_provider_endpoint')
  }
}

// A loopback server token identifies the local application, not a Studio user.
// A shared Profile must never select whichever account projected it last.
async function projectedOwner(profile: string, token: string, userId?: number) {
  const credential = await authenticateInternalModelCredential(token)
  if (!credential || credential.sessionId) invalidCredential()
  if (credential.profile && credential.profile !== profile) denied()
  if (!userId) {
    const owners = listUsers().filter(user => user.status === 'active'
      && (user.role === 'super_admin' || user.profiles.includes(profile)))
    if (owners.length !== 1) denied()
    userId = owners[0].id
  }
  if (credential.userId !== userId) denied()
  return userId
}

async function resolveRoute(caller: ImageCaller, profile: string, mode: ApiKeyImageMode, body: any): Promise<ImageRoute> {
  const userId = caller.user?.id
  if (!userId && !caller.serverTokenAuth) throw new ImageRequestError(401, 'Unauthorized')
  const boundProfile = providerRequestProfile()
  if (providerRequestAccountId() !== userId || (boundProfile && boundProfile !== profile)) denied()
  if (userId && !providerProfiles().includes(profile)) denied()

  const config = await readConfigYamlForProfile(profile)
  const generation = settings(config.auxiliary?.image_generation)
  const edit = settings(config.auxiliary?.image_edit)
  // Multipart edits use the image model. Only Responses uses the edit host model.
  const active = mode === 'image' ? edit : generation
  const route = active.provider ? active : mode === 'image' ? generation : edit
  const requested = providerName(body.provider || body.provider_name || body.custom_provider)
  const selected = requested || providerName(route.provider) || DEFAULT_PROVIDER
  const selectedKey = providerKey(selected)
  const native = getCompatibleCustomProviders(config).find(entry =>
    providerKey(entry.name) === selectedKey || providerKey(entry.provider_key) === selectedKey)
  const models = {
    generation: mode === 'image' ? generation.model : body.model || generation.model,
    edit: edit.model,
    timeoutMs: active.timeoutMs,
  }
  const gateway = config.providers?.ekkostudio
  const projected = providerKey(route.provider) === 'ekkostudio'
  const useGateway = selectedKey === 'ekkostudio'
  // An explicit provider may still have a stale entry in the Hermes file.
  // Once the Images slot is managed, even overrides must use the account pool.
  const managedImages = mode !== 'image' && (projected || (!native && !!gateway))
  if (!useGateway && !managedImages) {
    if (!native) missingProvider(selected)
    const apiKey = await nativeKey(profile, native)
    validateUpstream(native.base_url, apiKey)
    return { ...models, provider: { name: native.name, apiKey, baseUrl: native.base_url, model: native.model || '' } }
  }

  if (!gateway) missingProvider(selected)
  const baseUrl = String(gateway.base_url || '').replace(/\/+$/, '')
  const apiKey = String(gateway.api_key || '').trim()
  if (baseUrl !== studioModelGatewayUrl()) denied()
  if (projected && route.apiKey !== undefined && route.apiKey !== apiKey) invalidCredential()
  const owner = await projectedOwner(profile, apiKey, userId)
  return withProviderAccount(owner, async () => {
    if (!providerProfiles().includes(profile)) denied()
    if (mode === 'image') {
      return { ...models, provider: { name: 'ekkostudio', apiKey, baseUrl, model: gateway.model || '', gatewayProfile: profile } }
    }

    // Use only the server's stored namespace mapping. Slashes in the provider
    // name are escaped, and the upstream model itself can contain slashes.
    let logical
    try { logical = logicalModelSelection(profile, route.provider, route.model) }
    catch { denied() }
    const target = useGateway ? logical.provider : selected
    const groups = await getSessionAvailableModelGroups(profile)
    const group = groups.find(item => item.provider === target)
      || groups.find(item => providerKey(item.provider) === providerKey(target))
    if (!group) missingProvider(target)
    const model = (projected && models.generation === route.model ? logical.model : models.generation) || DEFAULT_IMAGE_MODEL
    if (!group.models.includes(model) || group.model_meta?.[model]?.disabled) denied()
    const upstream = await resolveProviderUpstream({ profile, provider: group.provider, model })
    const url = upstream.baseUrl?.trim() || ''
    const token = upstream.apiKey?.trim() || ''
    validateUpstream(url, token)
    return { ...models, generation: model, provider: { name: providerName(group.provider), apiKey: token, baseUrl: url, model } }
  }, profile)
}

export async function resolveImageRoute(caller: ImageCaller, profile: string, mode: ApiKeyImageMode, body: any): Promise<ImageRoute> {
  try {
    return await resolveRoute(caller, profile, mode, body)
  } catch (error) {
    if (error instanceof ImageRequestError) throw error
    if (error instanceof Error && 'status' in error) {
      if (error.status === 403) denied()
      if (error.status === 401) invalidCredential()
    }
    // Configuration and credential errors can contain YAML snippets or secrets.
    throw new ImageRequestError(502, 'Could not resolve the image provider.', 'image_provider_resolution_failed')
  }
}

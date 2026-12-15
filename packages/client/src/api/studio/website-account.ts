import { getBaseUrl, getStoredUserId } from '@/api/client'
import { deleteCloudKey, newCloudKey, saveCloudKey, signCloudChallenge } from './cloud-key'

const endpoint = 'https://api.ekkostudio.xyz/api/studio/website-account/'
export const websiteAccountUrl = 'https://ekkostudio.xyz/?billing=1'
export const viewerStorageKey = 'ekko_website_display_v1'
export const cloudViewerPrefix = 'ekko_cloud_account_v1:'
export const cloudViewerKey = () => cloudViewerPrefix + JSON.stringify([getBaseUrl(), getStoredUserId()])
export interface WebsiteSignIn { viewer: string; approval: string; expiresAt: number; cloud: boolean }
export type WebsiteDisplay = { status: 'active'; label: string; cloud: boolean } | { status: 'pending' | 'expired' }

export function validDisplayKey(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

type CloudAction = 'entitlements' | 'remote/devices' | 'remote/connect' | 'remote/pair' | 'remote/remove'
type Action = 'start' | 'status' | 'remove' | 'token' | CloudAction

// Never forward the local account token, selected Profile or browser cookies.
export async function websitePost(action: Action, payload: object) {
  const response = await fetch(endpoint + action, {
    method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(action.startsWith('remote/') ? 40000 : 10000),
  })
  const data = await response.json()
  if (!response.ok || data?.ok !== true) {
    throw new Error(response.status === 401 ? 'cloud_login_required' : data?.error || 'website_account_unavailable')
  }
  return data
}

export async function startWebsiteSignIn(allowCloud = true): Promise<WebsiteSignIn> {
  const keys = allowCloud ? await newCloudKey() : null
  const { viewer, approval, expiresAt, cloud } = await websitePost('start', keys ? { publicKey: keys.publicKey } : {})
  if (!validDisplayKey(viewer) || !validDisplayKey(approval) || viewer === approval || !Number.isFinite(expiresAt)
    || (cloud === true && !keys)) throw new Error('invalid_website_request')
  if (keys && cloud === true) await saveCloudKey(viewer, keys.privateKey)
  return { viewer, approval, expiresAt, cloud: cloud === true }
}

export async function getWebsiteDisplay(viewer: string): Promise<WebsiteDisplay> {
  const { status, label, cloud } = await websitePost('status', { viewer })
  if (status === 'pending' || status === 'expired') return { status }
  if (status === 'active' && typeof label === 'string' && label.trim()) return { status, label: label.trim(), cloud: cloud === true }
  throw new Error('invalid_website_response')
}

export async function removeWebsiteDisplay(viewer: string) {
  await websitePost('remove', { viewer })
}

type Access = { viewer: string; accessToken: string; expiresAt: number }
let cached: Access | undefined
let renewing: { viewer: string; promise: Promise<string> } | undefined
let generation = 0

export function resetCloudAccess() {
  generation++
  cached = renewing = undefined
}

export function cloudViewer() {
  const viewer = localStorage.getItem(cloudViewerKey())
  if (!validDisplayKey(viewer)) throw new Error('cloud_login_required')
  return viewer
}

async function issueAccess(viewer: string, current: number) {
  const { nonce, cloud } = await websitePost('status', { viewer, challenge: true })
  if (!cloud || !validDisplayKey(nonce)) throw new Error('cloud_login_required')
  const signature = await signCloudChallenge(viewer, nonce)
  if (generation !== current || cloudViewer() !== viewer) throw new Error('cloud_login_required')
  const { accessToken, expiresAt } = await websitePost('token', { viewer, nonce, signature })
  if (generation !== current || cloudViewer() !== viewer || !validDisplayKey(accessToken)
    || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new Error('cloud_login_required')
  cached = { viewer, accessToken, expiresAt }
  return accessToken
}

export async function getCloudAccess(force = false) {
  const viewer = cloudViewer()
  if (!force && cached?.viewer === viewer && cached.expiresAt > Date.now() + 120000) return cached.accessToken
  if (renewing?.viewer === viewer) return renewing.promise
  const promise = issueAccess(viewer, generation).finally(() => {
    if (renewing?.promise === promise) renewing = undefined
  })
  renewing = { viewer, promise }
  return promise
}

export async function cloudPost(action: CloudAction, params: object = {}) {
  const viewer = cloudViewer()
  for (const retry of [false, true]) {
    const accessToken = await getCloudAccess(retry)
    if (viewer !== cloudViewer()) break
    try {
      const result = await websitePost(action, { ...params, accessToken })
      if (viewer !== cloudViewer()) break
      return result
    } catch (error) {
      // Only an authentication rejection is safe to retry for a mutation.
      if (!(error instanceof Error) || error.message !== 'cloud_login_required' || retry) throw error
    }
  }
  throw new Error('cloud_login_required')
}

export interface CloudEntitlements {
  hstudio: { active: boolean; permanent: boolean; expiresAt: number | null }
  cloud: { active: boolean; expiresAt: number | null }
  mode: 'internal' | 'public_beta' | 'paid'
}

export async function getCloudEntitlements(): Promise<CloudEntitlements> {
  const { access } = await cloudPost('entitlements')
  if (!['internal', 'public_beta', 'paid'].includes(access?.mode) || typeof access.hstudio?.permanent !== 'boolean') {
    throw new Error('invalid_website_response')
  }
  for (const item of [access.hstudio, access.cloud]) {
    if (typeof item?.active !== 'boolean' || (item.expiresAt !== null &&
      (!Number.isSafeInteger(item.expiresAt) || item.expiresAt <= 0 || !Number.isFinite(new Date(item.expiresAt).getTime())))) {
      throw new Error('invalid_website_response')
    }
  }
  return access
}

export function forgetCloudKey(viewer: string) {
  if (globalThis.indexedDB) void deleteCloudKey(viewer).catch(() => {})
}

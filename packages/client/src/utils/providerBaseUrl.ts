import { isApiKeyRelayHost } from '../../../server/src/modules/studio/contracts/api-relay'

export type ApiKeyFunPresetProvider = 'fun-codex' | 'fun-claude'

export function isApiKeyFunBaseUrl(baseUrl: string): boolean {
  const value = baseUrl.trim()
  if (!value) return false

  try {
    const parsed = new URL(value.includes('://') ? value : `https://${value}`)
    return isApiKeyRelayHost(parsed.hostname)
  } catch {
    return false
  }
}

export function inferApiKeyFunPresetProvider(model: string): ApiKeyFunPresetProvider | null {
  const normalized = model.trim().toLowerCase()
  if (!normalized) return null
  if (normalized.startsWith('claude')) return 'fun-claude'
  if (normalized.startsWith('gpt') || normalized.includes('codex')) return 'fun-codex'

  return null
}

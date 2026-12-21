import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isMap, isScalar, isSeq, parseDocument } from 'yaml'
import { upgradeApiKeyBaseUrl } from '../../contracts/api-relay'
import { safeFileStore, type MultiTextUpdate } from '../../public/safe-file-store'

type ReplaceDomain = (value: string) => string

export function replaceLegacyDomain(value: string): string {
  const match = /^(\s*(?:https?:\/\/)?)(api\.apikey\.fun|apikey\.fun)(?=[:/?#]|\s*$)/i.exec(value)
  if (!match) return value
  try {
    const url = new URL(/^https?:\/\//i.test(value.trim()) ? value.trim() : `https://${value.trim()}`)
    if (!['http:', 'https:'].includes(url.protocol) || url.hostname !== match[2].toLowerCase()) return value
  } catch {
    return value
  }
  return value.slice(0, match[1].length) + match[2].replace(/\.fun$/i, '.fan') + value.slice(match[0].length)
}

function replaceConfigDomains(raw: string, replaceDomain: ReplaceDomain): string {
  const doc = parseDocument(raw)
  // Do not log parser errors: their source excerpts can contain credentials.
  if (doc.errors.length) throw new Error('Invalid provider YAML configuration')
  if (!isMap(doc.contents)) return raw
  let changed = false
  const replaceEntry = (entry: unknown, fields = ['base_url', 'baseUrl']) => {
    if (!isMap(entry)) return
    for (const field of fields) {
      const node = entry.get(field, true)
      if (!isScalar(node) || typeof node.value !== 'string') continue
      const value = replaceDomain(node.value)
      if (value !== node.value) {
        node.value = value
        changed = true
      }
    }
  }
  const providerFields = ['base_url', 'baseUrl', 'url', 'api']
  replaceEntry(doc.get('model'))
  const customProviders = doc.get('custom_providers')
  if (isSeq(customProviders)) customProviders.items.forEach(entry => replaceEntry(entry, providerFields))
  const providers = doc.get('providers')
  if (isMap(providers)) providers.items.forEach(pair => replaceEntry(pair.value, providerFields))
  const auxiliary = doc.get('auxiliary')
  if (isMap(auxiliary)) auxiliary.items.forEach(pair => replaceEntry(pair.value))
  for (const key of ['fallbacks', 'fallback_providers']) {
    const fallbacks = doc.get(key)
    if (isSeq(fallbacks)) fallbacks.items.forEach(entry => replaceEntry(entry))
  }
  return changed ? doc.toString() : raw
}

function replaceEnvDomains(raw: string, replaceDomain: ReplaceDomain): string {
  // Match URL settings only, preserving quoting, comments and line endings.
  // The separator after '=' stays spaces/tabs: \s would cross the newline of an
  // empty assignment and capture the following line as that key's value.
  return raw.replace(
    /^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*BASE_URL\s*=[ \t]*)(["']?)([^\s"'#]+)(\2)(?=\s|#|$)/gm,
    (_match, prefix, quote, value, closingQuote) => `${prefix}${quote}${replaceDomain(value)}${closingQuote}`,
  )
}

export async function replaceApiKeyDomains(directories: string[], replaceDomain: ReplaceDomain): Promise<void> {
  let failed = false
  for (const dir of directories) {
    const configPath = resolve(dir, 'config.yaml')
    const envPath = resolve(dir, '.env')
    try {
      await safeFileStore.updateTexts([configPath, envPath], current => {
        const files: MultiTextUpdate = {}
        for (const [path, replace] of [[configPath, replaceConfigDomains], [envPath, replaceEnvDomains]] as const) {
          const raw = current[path]
          if (raw === undefined) continue
          const next = replace(raw, replaceDomain)
          if (next !== raw) files[path] = next
        }
        return files
      }, { backup: true })
    } catch {
      // Continue with independent profiles. The startup runner retries incomplete migrations.
      failed = true
    }
  }
  if (failed) throw new Error('Some APIKey provider configurations could not be updated')
}

export async function upgradeApiKeyEndpoints(profileDirs: string[], accountHomes: string[]): Promise<void> {
  // The shared provider pool and per-profile routing settings can outlive the Hermes originals.
  const directories = [...profileDirs, ...accountHomes]
  for (const home of accountHomes) {
    const profiles = join(home, 'profiles')
    try {
      for (const entry of await readdir(profiles, { withFileTypes: true })) {
        if (entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name)) directories.push(join(profiles, entry.name))
      }
    } catch (error: any) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  await replaceApiKeyDomains(directories, upgradeApiKeyBaseUrl)
}

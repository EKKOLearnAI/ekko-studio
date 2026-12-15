import YAML from 'js-yaml'

export function parseProfileYaml(raw: string | undefined, source: 'Profile' | 'Hermes'): Record<string, any> {
  if (!raw?.trim()) return {}
  const message = `Invalid ${source} configuration`
  let value: unknown
  try { value = YAML.load(raw, { json: true }) } catch { throw new Error(message) }
  // Older Studio profiles contain only a comment. js-yaml also returns null
  // for explicit null scalars, which must still fail before import or rewrite.
  if (value == null && raw.split(/[\r\n]/).every(line => !line.trim() || line.trimStart().startsWith('#'))) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message)
  return value as Record<string, any>
}

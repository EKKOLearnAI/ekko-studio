/** Native Chat requires function.arguments to be a string encoding a JSON object. */
export function isToolArgumentObjectString(value: unknown): boolean {
  if (typeof value !== 'string') return false
  try {
    const parsed = JSON.parse(value)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
  } catch {
    return false
  }
}

export function isChatFunctionCall(call: { type?: string; function?: unknown } | null): boolean {
  // Older clients omit the type. Custom tools carry free-form input instead.
  return !call?.type || call.type === 'function' || call.function != null
}

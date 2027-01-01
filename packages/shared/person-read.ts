// Only stable operation names belong in diagnostics. Paths can contain task IDs and search text.
export function personReadOperation(method: string, path: string) {
  if (method !== 'GET' || !path.startsWith('/api/studio/person/')) return
  const route = path.split('?', 1)[0]
  if (route === '/api/studio/person/conversations') return 'conversations'
  if (/^\/api\/studio\/person\/tasks\/[^/]+\/chat$/.test(route)) return 'taskChat'
}

export const SLOW_PERSON_READ_MS = 1_000

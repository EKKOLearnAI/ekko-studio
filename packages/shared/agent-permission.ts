const directChatSources = new Set(['', 'api_server', 'cli', 'desktop', 'builtin_agent', 'coding_agent', 'chat'])

export function isDirectChatPermissionSurface(source?: string | null): boolean {
  return directChatSources.has(String(source || '').trim().toLowerCase())
}

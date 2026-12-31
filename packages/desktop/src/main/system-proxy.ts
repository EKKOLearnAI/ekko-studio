import { firstPacProxy } from './studio-network'

/** Answer the Web UI server, which cannot read the system proxy itself. */
export function answerSystemProxyQuery(
  message: unknown,
  resolveProxy: (url: string) => Promise<string>,
  reply: (message: { type: 'system-proxy-result'; id: string; proxy?: string }) => void,
): boolean {
  const query = message as { type?: string; id?: string; url?: string } | null
  if (query?.type !== 'system-proxy-query' || !query.id || !query.url) return false
  const { id, url } = query
  void resolveProxy(url).catch(() => '').then(rules => reply({ type: 'system-proxy-result', id, proxy: firstPacProxy(rules) }))
  return true
}

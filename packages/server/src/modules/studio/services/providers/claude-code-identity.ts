/**
 * Anthropic gates OAuth subscription tokens on the Claude Code identity: unless
 * the first `system` block is exactly this text, premium models answer a bare
 * 429 `rate_limit_error` "Error" before reading the prompt. Studio holds the
 * token through the model gateway, so it owns that block for upstream requests.
 */
const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's CLI for Claude."

const CLAUDE_OAUTH_PROVIDERS = new Set(['claude-oauth', 'anthropic-oauth'])

type Body = Record<string, any>

function blockText(block: unknown): string {
  if (typeof block === 'string') return block
  return block && typeof block === 'object' && typeof (block as Body).text === 'string' ? String((block as Body).text) : ''
}

function opensWithIdentity(block: unknown): boolean {
  return blockText(block).trimStart().startsWith(CLAUDE_CODE_IDENTITY)
}

function isAnthropicMessagesUrl(url: string): boolean {
  try { return /\/messages(?:\/count_tokens)?\/?$/.test(new URL(url).pathname) } catch { return false }
}

/** Identity stays its own leading block so user system text and cache breakpoints follow it. */
export function withClaudeCodeIdentity<T extends Body>(body: T): T {
  const system = body.system
  const identity = { type: 'text', text: CLAUDE_CODE_IDENTITY }
  if (Array.isArray(system)) {
    return system.length > 0 && opensWithIdentity(system[0])
      ? body
      : { ...body, system: [identity, ...system] }
  }
  if (typeof system === 'string') {
    return opensWithIdentity(system) ? body : { ...body, system: [identity, { type: 'text', text: system }] }
  }
  return system ? body : { ...body, system: [identity] }
}

/** Only Anthropic Messages requests authenticated with an OAuth Provider carry the gate. */
export function claudeOauthAnthropicBody<T extends Body>(
  body: T,
  authProvider: string,
  request: { translatedTo?: string; url: string },
): T {
  const provider = String(authProvider || '').trim().toLowerCase()
  if (!CLAUDE_OAUTH_PROVIDERS.has(provider)) return body
  if (request.translatedTo !== 'anthropic_messages' && !isAnthropicMessagesUrl(request.url)) return body
  return Array.isArray(body.messages) ? withClaudeCodeIdentity(body) : body
}

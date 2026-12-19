import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { CodingAgentRuntime } from '../../../studio/contracts/agents/runtime'

// In addition to the CLI environment, separate known on-disk login and model changes.
// Use file metadata only. External keychains and remote account changes are not observable here.
export function catalogFiles(agent: CodingAgentRuntime, env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME!
  const files = (dir: string, ...names: string[]) => names.map(name => join(dir, name))
  const grok = () => [env.GROK_AUTH_PATH || join(env.GROK_HOME!, 'auth.json'), join(env.GROK_HOME!, 'config.toml')]
  switch (agent) {
    case 'codex': return files(env.CODEX_HOME!, 'auth.json', 'config.toml')
    case 'pi': return files(env.PI_CODING_AGENT_DIR!, 'auth.json', 'models.json', 'settings.json')
    case 'claude-code': return [join(home, '.claude.json'), ...files(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), '.credentials.json', 'settings.json')]
    case 'grok': return grok()
    case 'cursor': return [...grok(), ...files(env.CURSOR_CONFIG_DIR || (env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, 'cursor') : join(home, '.cursor')), 'cli-config.json', 'auth.json')]
    case 'opencode': return [join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'opencode', 'auth.json'),
      ...files(join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode'), 'opencode.json', 'opencode.jsonc'),
      ...(env.OPENCODE_CONFIG ? [env.OPENCODE_CONFIG] : [])]
    case 'antigravity': return files(join(home, '.gemini', 'antigravity-cli'), 'settings.json', 'antigravity-oauth-token')
    case 'dsh': return files(env.DSH_HOME!, 'settings.yaml', '.credentials.yaml', '.env')
    case 'qwen': return files(join(home, '.qwen'), 'settings.json', 'oauth_creds.json')
    case 'kimi': return files(env.KIMI_CODE_HOME || join(home, '.kimi-code'), 'config.toml', 'credentials')
    case 'copilot': return files(env.COPILOT_HOME || join(home, '.copilot'), 'config.json', 'hosts.json')
    case 'codebuddy': return files(join(home, '.codebuddy'), 'models.json', 'settings.json', 'auth.json')
    case 'qoder': return files(join(home, '.qoder'), 'settings.json', 'auth.json')
    case 'zcode': return [] // Local config reader, no CLI timeout recovery.
  }
}

export async function catalogIdentity(agent: CodingAgentRuntime, env: NodeJS.ProcessEnv) {
  const paths = catalogFiles(agent, env)
  if (!paths.length) return
  const metadata = await Promise.all(paths.map(async path => {
    try {
      const info = await stat(path)
      return [info.ino, info.ctimeMs, info.size]
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  })).catch(() => undefined)
  return metadata && JSON.stringify(metadata)
}

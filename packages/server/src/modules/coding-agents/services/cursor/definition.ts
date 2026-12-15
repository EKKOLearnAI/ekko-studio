import type { CodingAgentConfigFileTemplate } from '../../contracts/definition'

export const CURSOR_DEFINITION = {
  id: 'cursor',
  name: 'Cursor',
  provider: 'Cursor',
  command: 'agent',
  packageName: 'cursor-agent',
} as const

export const CURSOR_CONFIG_FILES: CodingAgentConfigFileTemplate[] = [
  { key: 'settings', path: '~/.cursor/cli-config.json', scopedPath: 'cli-config.json', language: 'json' },
  { key: 'mcp', path: '~/.cursor/mcp.json', scopedPath: '.cursor/mcp.json', language: 'json' },
]

// The legacy CLI prints a dated build. The unified binary reports its own
// version first, followed by the public npm package version in parentheses.
export function isGrokBuildCli(banner: string): boolean {
  const version = /^grok\s+(\d+)\.\d+\.\d+\b/im.exec(banner.trim())
  return Boolean(version && Number(version[1]) >= 2)
}

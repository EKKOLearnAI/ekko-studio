import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const ANTIGRAVITY_COMPACT_FALLBACK_TEXT = 'Antigravity context compacted (checkpoint created).'

export const ANTIGRAVITY_WORKFLOW_SLASH_COMMANDS = new Set<string>([
  'compact',
  'plan',
  'goal',
  'boost',
  'teamwork',
  'swarm',
  'grill-me',
  'learn',
  'agy-customizations',
  'antigravity-guide',
])

const ANTIGRAVITY_READONLY_NO_ARGS = new Set<string>([
  'credits',
  'hooks',
  'permissions',
  'changelog',
])

const STUDIO_TRAILING_CONTEXT_RE = /\s*<studio_(?:task_plan|session_tasks|interaction)_context>[\s\S]*$/i
const SLASH_COMMAND_RE = /^\/([a-zA-Z][\w-]*)(?:\s+([\s\S]*))?$/
const PLUGIN_SUBCOMMAND_RE = /^(?:list|enable|disable|install|uninstall)(?:\s+\S.*)?$/i

export type AntigravitySlashResolution =
  | { mode: 'print'; printCommand: string }
  | { mode: 'turn'; turnInput: string }

function hasInstalledAntigravitySkill(
  commandName: string,
  workspaceDir: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const home = env.HOME || homedir()
  const candidates = [
    join(home, '.gemini', 'config', 'skills', commandName, 'SKILL.md'),
    join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills', commandName, 'SKILL.md'),
    join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills', commandName.replace(/-/g, '_'), 'SKILL.md'),
    join(workspaceDir, '.gemini', 'skills', commandName, 'SKILL.md'),
  ]
  return candidates.some((candidate) => {
    try {
      return existsSync(candidate)
    } catch {
      return false
    }
  })
}

export function resolveAntigravitySlashCommand(
  input: string,
  systemPrompt: string,
  workspaceDir: string,
  env: NodeJS.ProcessEnv,
  hasImages = false,
): AntigravitySlashResolution {
  const trimmedSystem = systemPrompt.trim()
  const defaultTurnInput = trimmedSystem ? `${trimmedSystem}\n\n${input}` : input
  const rawUser = String(input || '').replace(STUDIO_TRAILING_CONTEXT_RE, '').trim()
  const match = rawUser.match(SLASH_COMMAND_RE)
  if (!match) {
    return { mode: 'turn', turnInput: defaultTurnInput }
  }

  const cmd = match[1].toLowerCase()
  const args = (match[2] || '').trim()

  if (!hasImages) {
    let printCommand: string | null = null
    if (cmd === 'quota' && !args) {
      printCommand = '/usage'
    } else if (ANTIGRAVITY_READONLY_NO_ARGS.has(cmd) && !args) {
      printCommand = `/${cmd}`
    } else if (cmd === 'skills' && (!args || args.toLowerCase() === 'reload')) {
      printCommand = args ? `/skills ${args}` : '/skills'
    } else if (cmd === 'plugin') {
      const subcommand = args || 'list'
      if (PLUGIN_SUBCOMMAND_RE.test(subcommand)) {
        printCommand = `/plugin ${subcommand}`
      }
    }
    if (printCommand) {
      return { mode: 'print', printCommand }
    }
  }

  if (cmd === 'compact' && !args) {
    return { mode: 'turn', turnInput: '/compact' }
  }

  const allowLeading = ANTIGRAVITY_WORKFLOW_SLASH_COMMANDS.has(cmd)
    || hasInstalledAntigravitySkill(cmd, workspaceDir, env)

  if (!allowLeading) {
    return { mode: 'turn', turnInput: defaultTurnInput }
  }

  return {
    mode: 'turn',
    turnInput: trimmedSystem ? `${input}\n\n${trimmedSystem}` : input,
  }
}

export function formatAntigravityPrintOutput(stdout: string, printCommand: string): string {
  const trimmed = String(stdout || '').trim()
  if (!trimmed) return `(${printCommand} returned empty output)`
  return trimmed
    .split(/\r?\n/)
    .map(line => (line.includes('\t') ? line.split('\t').filter(Boolean).join(' | ') : line))
    .join('\n')
}

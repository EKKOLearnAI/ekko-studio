import { readTomlAssignment } from '../toml-assignment'
import { existsSync } from 'fs'
import { compactionPercent, type CodingAgentContextPolicy } from '../context-policy'
import { copyFile, cp, lstat, mkdir, readFile, readdir, realpath, symlink, writeFile } from 'fs/promises'
import { join } from 'path'
import { writeManagedPromptFile } from '../prompt-file'
import { GROK_API_KEY_ENV, GROK_PROVIDER_ID } from './definition'

const MANAGED_MCP_NAMES = new Set([
  'hermes-studio-api',
  'hermes-studio-browser',
  'hermes-studio-devices',
  'hermes-studio-use',
  'ekko-studio-api',
  'ekko-studio-plugins',
  'ekko-studio-browser',
  'ekko-studio-devices',
  'ekko-studio-use',
  'ekko-studio-plan',
  'ekko-studio-interaction',
  'hermes-studio',
  'hermes-studio-mcp',
  'ekko-studio-mcp',
  'hermes-web-ui-mcp',
])
const COPIED_GLOBAL_DIRS = new Set([
  'agents',
  'hooks',
  'personas',
  'plugins',
  'roles',
  'rules',
  'skills',
  'workflows',
])
const MANAGED_MCP_MARKER = 'HERMES_WEB_UI_MANAGED_MCP'
const SCOPED_IDENTITY_BEGIN = '<!-- BEGIN EKKO STUDIO GROK SCOPED IDENTITY -->'
const SCOPED_IDENTITY_END = '<!-- END EKKO STUDIO GROK SCOPED IDENTITY -->'

export interface GrokRuntimeFiles {
  promptFile: string
  files: Array<{ key: string; path: string; absolutePath: string }>
}

async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf-8')
  } catch {
    return ''
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (err: any) {
    if (err?.code === 'ENOENT') return false
    throw err
  }
}

function mcpServerName(header: string): string {
  const match = header.match(/^\s*\[mcp_servers\.(?:"([^"]+)"|([^\].]+))(?:\.[^\]]+)?\]\s*$/)
  return String(match?.[1] || match?.[2] || '').trim()
}

function grokConfigBlocks(content: string): string[][] {
  const blocks: string[][] = []
  let current: string[] = []
  for (const line of String(content || '').split(/\r?\n/)) {
    if (/^\s*\[/.test(line) && current.length > 0) {
      blocks.push(current)
      current = []
    }
    current.push(line)
  }
  if (current.length > 0) blocks.push(current)
  return blocks
}

function joinGrokConfigBlocks(blocks: string[][]): string {
  return blocks
    .map(block => block.join('\n').trimEnd())
    .filter(block => block.trim())
    .join('\n\n')
    .trim()
}

function isManagedMcpBlock(block: string[]): boolean {
  const name = mcpServerName(block[0] || '')
  return Boolean(name) && (
    MANAGED_MCP_NAMES.has(name) ||
    block.join('\n').includes(MANAGED_MCP_MARKER)
  )
}

export function grokSettingsConfig(content: string): string {
  const value = joinGrokConfigBlocks(
    grokConfigBlocks(content).filter(block => !mcpServerName(block[0] || '')),
  )
  return value ? `${value}\n` : ''
}

function isManagedGrokSection(section: string): boolean {
  return section === 'models'
    || section.startsWith('model.')
    || section.startsWith('mcp_servers.')
    || section === 'auth'
    || section.startsWith('auth.')
    || section === 'account'
    || section.startsWith('account.')
}

export function grokRuntimeSettingsConfig(...contents: Array<string | null | undefined>): string {
  const topLevel = new Map<string, string>()
  const sections = new Map<string, {
    header: string
    entries: string[][]
    assignmentIndexes: Map<string, number>
  }>()
  const runtimeKeys = new Set([
    'model',
    'default',
    'default_reasoning_effort',
    'context_window',
    'max_completion_tokens',
    'api_key',
    'access_token',
    'refresh_token',
    'auth_token',
  ])

  let arraySectionIndex = 0
  for (const content of contents) {
    let section = ''
    let sectionKey = ''
    const lines = String(content || '').split(/\r?\n/)
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex]
      const arrayHeader = line.match(/^\s*\[\[([^\]]+)\]\]\s*$/)
      if (arrayHeader) {
        section = arrayHeader[1].trim()
        if (isManagedGrokSection(section)) {
          sectionKey = ''
          continue
        }
        sectionKey = `array:${arraySectionIndex++}`
        sections.set(sectionKey, { header: line.trim(), entries: [], assignmentIndexes: new Map() })
        continue
      }
      const tableHeader = line.match(/^\s*\[([^\]]+)\]\s*$/)
      if (tableHeader) {
        section = tableHeader[1].trim()
        sectionKey = `table:${section}`
        if (!sections.has(sectionKey)) {
          sections.set(sectionKey, { header: line.trim(), entries: [], assignmentIndexes: new Map() })
        }
        continue
      }
      const assignment = readTomlAssignment(lines, lineIndex)
      if (assignment) lineIndex = assignment.endIndex
      const assignmentKey = assignment ? JSON.stringify(assignment.key) : ''
      const settingName = assignment?.key.length === 1 ? assignment.key[0] : ''
      if (!section) {
        if (assignment && !runtimeKeys.has(settingName)) {
          topLevel.set(assignmentKey, assignment.lines.join('\n'))
        }
        continue
      }
      if (isManagedGrokSection(section)) continue
      const sectionBlock = sections.get(sectionKey)
      if (!sectionBlock || !line.trim()) continue
      if (!assignment) {
        sectionBlock.entries.push([line])
        continue
      }

      const previousIndex = sectionBlock.assignmentIndexes.get(assignmentKey)
      if (previousIndex === undefined) {
        sectionBlock.assignmentIndexes.set(assignmentKey, sectionBlock.entries.length)
        sectionBlock.entries.push(assignment.lines)
      } else {
        sectionBlock.entries[previousIndex] = assignment.lines
      }
    }
  }

  const blocks = [...topLevel.values()]
  for (const [key, { header, entries }] of sections) {
    const lines = entries.flat()
    if (lines.length || key.startsWith('array:')) {
      blocks.push(lines.length ? `${header}\n${lines.join('\n')}` : header)
    }
  }
  return blocks.join('\n\n')
}

export function grokUserMcpConfig(content: string): string {
  const value = joinGrokConfigBlocks(
    grokConfigBlocks(content).filter(block => (
      Boolean(mcpServerName(block[0] || '')) && !isManagedMcpBlock(block)
    )),
  )
  return value ? `${value}\n` : ''
}

export function stripManagedGrokMcp(content: string): string {
  return joinGrokConfigBlocks(grokConfigBlocks(content)
    .filter((block) => {
      const name = mcpServerName(block[0] || '')
      if (!name) return true
      return !isManagedMcpBlock(block)
    }))
}

export function mergeGrokSettingsConfig(existingContent: string, settingsContent: string): string {
  return [grokSettingsConfig(settingsContent).trim(), grokUserMcpConfig(existingContent).trim()]
    .filter(Boolean).join('\n\n').concat('\n')
}

export function mergeGrokUserMcpConfig(existingContent: string, mcpContent: string): string {
  return [grokSettingsConfig(existingContent).trim(), grokUserMcpConfig(mcpContent).trim()]
    .filter(Boolean).join('\n\n').concat('\n')
}

export function mergeGrokConfigWithManagedMcp(content: string, managedMcpToml: string): string {
  const userConfig = stripManagedGrokMcp(content)
  const userServers = new Set(grokConfigBlocks(userConfig).map(block => mcpServerName(block[0] || '')).filter(Boolean))
  // A user-defined server can share a name with a Studio plugin. Keep the
  // user's definition, including its subtables, without emitting duplicate TOML.
  const managed = grokConfigBlocks(managedMcpToml).filter(block => !userServers.has(mcpServerName(block[0] || '')))
  return [userConfig, joinGrokConfigBlocks(managed)]
    .filter(Boolean)
    .join('\n\n')
    .concat('\n')
}

async function copyGlobalDirectory(source: string, target: string): Promise<void> {
  if (await pathExists(target)) return
  await cp(source, target, {
    recursive: true,
    dereference: true,
    errorOnExist: false,
    force: false,
    preserveTimestamps: true,
  })
}

async function syncSkillsDirectory(source: string, target: string): Promise<void> {
  if (!existsSync(source)) return
  await cp(source, target, {
    recursive: true, dereference: true, errorOnExist: false, force: true, preserveTimestamps: true,
  })
}

async function syncGlobalSkillsDirectories(sourceHome: string, rootDir: string): Promise<void> {
  await syncSkillsDirectory(join(sourceHome, 'skills'), join(rootDir, 'skills'))
  await syncSkillsDirectory(join(sourceHome, '..', '.agents', 'skills'), join(rootDir, 'skills'))
}

function shouldCopyGlobalFile(name: string): boolean {
  if (name === 'AGENTS.md' || name === 'config.toml') return false
  if (name.endsWith('.lock') || name.endsWith('.pid') || name.endsWith('.sock')) return false
  if (name.endsWith('.db') || name.endsWith('.db-shm') || name.endsWith('.db-wal')) return false
  if (name.endsWith('.sqlite') || name.endsWith('.sqlite-shm') || name.endsWith('.sqlite-wal')) return false
  return !name.endsWith('.log')
}

// A group turn receives its own MCP credentials and configuration. The native
// session index, transcripts and writer locks must survive the next turn.
export async function shareGrokSessionStorage(sessionHome: string, runHome: string): Promise<void> {
  await mkdir(runHome, { recursive: true, mode: 0o700 })
  for (const name of ['agent-host', 'sessions']) {
    const source = join(sessionHome, name)
    const target = join(runHome, name)
    await mkdir(source, { recursive: true, mode: 0o700 })
    try {
      await symlink(source, target, 'junction')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || await realpath(target) !== await realpath(source)) throw error
    }
  }
}

export async function prepareGlobalGrokRuntime(input: {
  sourceHome: string
  rootDir: string
  systemPrompt: string
  managedMcpToml: string
}): Promise<GrokRuntimeFiles> {
  await mkdir(input.rootDir, { recursive: true, mode: 0o700 })
  if (input.sourceHome !== input.rootDir && existsSync(input.sourceHome)) {
    for (const entry of await readdir(input.sourceHome, { withFileTypes: true })) {
      // The CLI rotates refresh tokens in the native store selected by GROK_AUTH_PATH.
      if (entry.name === 'auth.json') continue
      const source = join(input.sourceHome, entry.name)
      const target = join(input.rootDir, entry.name)
      // Re-read the user's policy at launch, including policies supplied via
      // symlinks. A cached copy must not hide a newly tightened requirement.
      if (entry.name === 'requirements.toml' || entry.name === 'managed_config.toml') {
        await copyFile(source, target)
      } else if (entry.isFile() && shouldCopyGlobalFile(entry.name)) {
        if (!await pathExists(target)) await copyFile(source, target)
      } else if (entry.isDirectory() && COPIED_GLOBAL_DIRS.has(entry.name)) {
        await copyGlobalDirectory(source, target)
      }
    }
  }
  await syncGlobalSkillsDirectories(input.sourceHome, input.rootDir)

  const configPath = join(input.rootDir, 'config.toml')
  const promptFile = join(input.rootDir, 'AGENTS.md')
  await writeFile(
    configPath,
    mergeGrokConfigWithManagedMcp(await readText(join(input.sourceHome, 'config.toml')), input.managedMcpToml),
    { encoding: 'utf-8', mode: 0o600 },
  )
  await writeManagedPromptFile(
    promptFile,
    input.systemPrompt,
    await readText(join(input.sourceHome, 'AGENTS.md')),
  )
  return {
    promptFile,
    files: [
      { key: 'config', path: 'config.toml', absolutePath: configPath },
      { key: 'agents', path: 'AGENTS.md', absolutePath: promptFile },
    ],
  }
}

function tomlString(value: string): string {
  return JSON.stringify(value)
}

function promptIdentityValue(value: string): string {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim()
}

export function scopedGrokIdentityPrompt(provider: string, model: string): string {
  const providerId = promptIdentityValue(provider)
  const modelId = promptIdentityValue(model)
  return [
    SCOPED_IDENTITY_BEGIN,
    '## Runtime model identity',
    '',
    'You are running inside Grok Build as the coding-agent harness. Grok Build is the shell, not necessarily the upstream language model.',
    `The selected upstream provider is \`${providerId}\` and the exact model ID is \`${modelId}\`.`,
    `When asked which model you are, answer with \`${modelId}\` and, when useful, provider \`${providerId}\`. Do not answer only "Grok" unless that is the selected model ID.`,
    SCOPED_IDENTITY_END,
  ].join('\n')
}

export async function prepareScopedGrokRuntime(input: {
  sourceHome?: string
  rootDir: string
  provider: string
  model: string
  displayName: string
  proxyBaseUrl: string
  contextWindow: number
  outputLimit: number
  contextPolicy?: CodingAgentContextPolicy
  reasoningEffort: string
  systemPrompt: string
  userInstructions: string
  settingsContent?: string
  managedMcpToml: string
}): Promise<GrokRuntimeFiles> {
  await mkdir(input.rootDir, { recursive: true, mode: 0o700 })
  if (input.sourceHome) await syncGlobalSkillsDirectories(input.sourceHome, input.rootDir)
  const configPath = join(input.rootDir, 'config.toml')
  const promptFile = join(input.rootDir, 'AGENTS.md')
  const config = [
    grokRuntimeSettingsConfig(input.settingsContent),
    '[models]',
    `default = ${tomlString(GROK_PROVIDER_ID)}`,
    ...(input.reasoningEffort ? [`default_reasoning_effort = ${tomlString(input.reasoningEffort)}`] : []),
    '',
    `[model.${GROK_PROVIDER_ID}]`,
    `model = ${tomlString(input.model)}`,
    `name = ${tomlString(input.displayName)}`,
    `base_url = ${tomlString(input.proxyBaseUrl)}`,
    `env_key = ${tomlString(GROK_API_KEY_ENV)}`,
    'api_backend = "responses"',
    `context_window = ${Math.max(1, Math.floor(input.contextWindow))}`,
    `max_completion_tokens = ${Math.max(1, Math.floor(input.outputLimit))}`,
    ...(input.contextPolicy ? [`auto_compact_threshold_percent = ${compactionPercent(input.contextPolicy.threshold)}`] : []),
    '',
    input.managedMcpToml.trim(),
    '',
  ].join('\n')
  await writeFile(configPath, config, 'utf-8')
  await writeManagedPromptFile(
    promptFile,
    input.systemPrompt,
    [scopedGrokIdentityPrompt(input.provider, input.model), input.userInstructions.trim()]
      .filter(Boolean)
      .join('\n\n'),
  )
  return {
    promptFile,
    files: [
      { key: 'config', path: 'config.toml', absolutePath: configPath },
      { key: 'agents', path: 'AGENTS.md', absolutePath: promptFile },
    ],
  }
}

import { providerAccountHome, providerAccountId } from '../../studio/public/provider-account'
import { canonicalProviderId, logicalModelSelection } from '../../studio/public/model-routing'
import { claudeQueueHooks } from './claude-code/queue-boundary'
import { migrateSessionRuntime } from './session-runtime-migration'
import { saveModelTarget } from '../../studio/public/model-target-store'
import { resolveProviderUpstream } from '../../studio/public/provider-upstream'
import { lowestReasoningEffort } from '../../../../../shared/reasoning-effort'
import { studioModelReasoningEffort } from '../../studio/public/model-reasoning-effort'
import type { CodingAgentDefinition, CodingAgentConfigFileDefinition } from '../contracts/definition'
import { TOOL_DEFINITIONS, CONFIG_FILE_DEFINITIONS } from './registry/definitions'
import { createOpenCodeConfig, mergeOpenCodeSettingsConfig, openCodeSettingsConfig, opencodeMcpServerConfig, openCodeRuntimeEnv, OPENCODE_CONFIG_FILE, OPENCODE_DATABASE_FILE, OPENCODE_API_KEY_ENV, OPENCODE_PROVIDER_ID } from './opencode/config'
import { prepareOpenCodeBaseConfig } from './opencode/runtime-config'
import { prepareZcodeGlobalModel } from './zcode/runtime-config'
import { NATIVE_CODING_AGENTS, prepareNativeScopedRuntime, nativeScopedUsesChatCompletions, checkNativeCodingAgentEnvironment, checkNativeCodingAgentPlatform } from './registry/native-agents'
import { resolveZcodeCommand } from './zcode/installation'
import { isNativeCodingAgent, nativeCodingAgentSupportsScoped, isGlobalOnlyCodingAgent } from '../../studio/contracts/agents/native-coding-agents'
import { linkGroupCodexSessions } from './runtime/group-codex-sessions'
import { prioritizeManagedNpmBin } from './managed-command-path'
import { readTomlAssignment } from './toml-assignment'
import { studioMcpCapabilities } from '../../studio/public/runs/mcp-capabilities'
import { pluginMcpServers, mergePluginMcpServers } from '../../studio/public/plugin-mcp'
import { DshManagedInstall, validateDshInstallOptions } from './dsh/managed-install'
import { preflightDsh } from './dsh/preflight'
import { prepareDshRuntime, DSH_API_KEY_ENV } from './dsh/runtime-config'
import { readDshMcpServers, validateDshSettings } from './dsh/config'
import { createDshHost } from './dsh/host'
import { beginAgentPreparation } from './update-lock'
import { execFile, spawn } from 'child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'crypto'
import { existsSync, readdirSync, realpathSync } from 'fs'
import { chmod, copyFile, cp, lstat, mkdir, open, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'fs/promises'
import { homedir } from 'os'
import { delimiter, dirname, join, win32 as win32Path } from 'path'
import { promisify } from 'util'
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'
import { getWebUiHome } from '../../studio/public/config'
import { getProfileDir, PROVIDER_ENV_MAP, readConfigYamlForProfile, safeReadFile } from '../../studio/public/provider-config'
import { getCompatibleCustomProviders, resolveCustomProviderApiKey } from '../../studio/contracts/provider-compat'
import { registerClaudeCodeProxyTarget } from './claude-code/proxy'
import { registerCodexProxyTarget } from './codex/proxy'
import { compactCodexThread } from './codex/compact'
import { writeManagedPromptFile } from './prompt-file'
import type { ApiMode, CodingAgentImageInput } from '../protocol/types'
import { PROVIDER_PRESETS, assertProviderAvailable, isRetiredProvider } from '../../studio/contracts/providers'
import { getModelContextLength, getModelRuntimeCapabilities } from '../../studio/public/provider-runtime'
import { getSystemPrompt, studioMcpUsageGuidelines } from '../../studio/public/runs/prompt'
import { codingAgentRunManager } from './runtime/run-manager'
import { mergePiSettings, userSettingsProvidesPiMcpAdapter } from './pi/settings'
import { ANTIGRAVITY_DEFAULT_SETTINGS, ANTIGRAVITY_INSTALL_URL, prepareAntigravityRuntime, validateAntigravitySettings } from './antigravity/config'
import { readAntigravityUsage, type AntigravityUsage } from './antigravity/usage'
import { CURSOR_DEFAULT_SETTINGS, cursorSettingsPath, validateCursorSettings } from './cursor/settings'
import { normalizePiThinkingLevel, PI_EXTENDED_THINKING_LEVEL_MAP, piModelSupportsThinking } from './pi/thinking'
import { GROK_API_KEY_ENV, GROK_PROVIDER_ID } from './grok/definition'
import { isGrokBuildCli } from './cursor/definition'
import { getDisabledManagedMcpServers, getManagedMcpServerOverride } from './mcp-overrides'
import {
  grokSettingsConfig,
  grokUserMcpConfig,
  mergeGrokConfigWithManagedMcp,
  mergeGrokSettingsConfig,
  mergeGrokUserMcpConfig,
  prepareGlobalGrokRuntime,
  shareGrokSessionStorage,
  prepareScopedGrokRuntime,
} from './grok/config'
import { getSession, updateSession, type HermesSessionRow } from '../../studio/public/sessions'
import type { SessionState } from '../../studio/contracts/runs/session'
import { commandExecution, normalizeWindowsCommandPath, windowsCommandNeedsShell, type WindowsCommandExecution } from '../../studio/public/windows-command'
import { updateAgentStatus } from '../../studio/public/agent-status-registry'
import { logger } from '../../studio/public/logging'
import { assertScopedCodingAgentProviderAllowed } from '../protocol/provider-policy'
import type { CodingAgentRuntime } from '../../studio/contracts/agents/runtime'
import { defaultCodingAgentWorkspace, requireExistingWorkspaceDirectory } from '../../studio/public/workspace-manager'
import { isolateUnhealthyRuntimeMcpServers } from './mcp-runtime-isolation'
import { getCodingAgentGlobalHome } from '../../studio/public/coding-agent-global-home'
import { invalidateCodingAgentTelemetryCache } from './runtime/account-quota'
import { codingAgentContextPolicy, compactionPercent, claudeCompactionPercent, piCompactionSettings, type CodingAgentContextPolicy } from './context-policy'
import { createCodingAgentModelDiscovery } from './models'
import { nativeModelVariant } from './models/variants'

const execFileAsync = promisify(execFile)
const LAUNCH_API_MODES = new Set<ApiMode>(['chat_completions', 'codex_responses', 'anthropic_messages'])
const CODING_AGENT_HOME_DIR = 'coding-agent'
const CODEX_MODEL_CATALOG_FILE = 'codex-model-catalog.json'
const CODEX_CATALOG_BASE_INSTRUCTIONS = 'You are Codex, a coding agent. Be precise, safe, and helpful.'
const NODE_ENVIRONMENT_MISSING_CODE = 'node_environment_missing'
const POSIX_LAUNCHER_FILE = 'launch.sh'
const WINDOWS_LAUNCHER_FILE = 'launch.ps1'
const CLAUDE_CODE_SKIP_PERMISSIONS_ARGS = ['--dangerously-skip-permissions']
const PI_MCP_ADAPTER_PACKAGE = 'pi-mcp-adapter'
const OFFICIAL_NPM_REGISTRY = 'https://registry.npmjs.org'
const PI_PROVIDER_ID = 'hermes-studio'
const PI_PROXY_TARGET_FILE = 'proxy-target.json'

async function registerSavedCodexTarget(input: Parameters<typeof registerCodexProxyTarget>[0]) {
  const target = registerCodexProxyTarget(input)
  await saveModelTarget('codex_responses', input, target.token)
  return target
}
async function registerSavedClaudeTarget(input: Parameters<typeof registerClaudeCodeProxyTarget>[0]) {
  const target = registerClaudeCodeProxyTarget(input)
  await saveModelTarget('anthropic_messages', { ...input, profile: input.profile || 'default' }, target.token)
  return target
}
const PI_DYNAMIC_PROMPT_FILE = 'dynamic-system-prompt.md'
const PI_STUDIO_EXTENSION_FILE = 'hermes-studio-runtime.ts'
const PI_PROXY_TARGET_KEY_FILE = '.pi-proxy-target.key'
const PI_PROXY_TARGET_LEGACY_AAD = Buffer.from('hermes-studio/pi-proxy-target/v1', 'utf8')
// Codex ToolSearch became stable in 0.128; always-defer was removed in 0.142.
const CODEX_TOOL_SEARCH_MIN_VERSION = '0.128.0'
const CODEX_TOOL_SEARCH_ALWAYS_DEFER_REMOVED_VERSION = '0.142.0'
const CODEX_VERSION_CACHE_TTL_MS = 5 * 60 * 1000
const HERMES_MCP_SERVERS: ReadonlyArray<{ name: string; toolset: string }> = [
  { name: 'ekko-studio-api', toolset: 'api' },
  { name: 'ekko-studio-plugins', toolset: 'plugins' },
  { name: 'ekko-studio-browser', toolset: 'browser' },
  { name: 'ekko-studio-devices', toolset: 'devices' },
  { name: 'ekko-studio-use', toolset: 'use' },
  { name: 'ekko-studio-interaction', toolset: 'plan' },
]
const HERMES_MCP_SERVER_NAMES: Set<string> = new Set(HERMES_MCP_SERVERS.map(server => server.name))
const managedMcpServers = () => [...HERMES_MCP_SERVERS, ...pluginMcpServers()]
const LEGACY_HERMES_MCP_SERVER_NAMES = new Set([
  'ekko-studio-plan',
  'hermes-studio-api',
  'hermes-studio-browser',
  'hermes-studio-devices',
  'hermes-studio-use',
  'hermes-studio', 'hermes-studio-mcp', 'ekko-studio-mcp', 'hermes-web-ui-mcp',
])
const LEGACY_HERMES_MCP_COMMANDS = new Set([
  'hermes-lan-peer-mcp',
  'hermes-devices-mcp',
  'hermes-web-ui-mcp',
  'ekko-studio-mcp',
  'hermes-studio-mcp',
])
const HERMES_MCP_MANAGED_ENV_KEY = 'HERMES_WEB_UI_MANAGED_MCP'
const HERMES_STUDIO_SESSION_ENV_KEY = 'HERMES_STUDIO_SESSION_ID'
const GLOBAL_CODEX_SHADOW_LINK_DIRS = new Set(['memories', 'plugins', 'rules', 'skills', 'vendor_imports', 'visualizations'])

let cachedCodexVersion: { version: string; checkedAt: number } | null = null

interface EncryptedPiProxyApiKey {
  v: 1 | 2
  algorithm: 'aes-256-gcm'
  iv: string
  tag: string
  ciphertext: string
}

function piProxyTargetAad(input: Record<string, unknown>, token: string): Buffer {
  return Buffer.from(JSON.stringify({
    v: 2,
    profile: String(input.profile || ''),
    provider: String(input.provider || ''),
    model: String(input.model || ''),
    baseUrl: String(input.baseUrl || ''),
    apiMode: String(input.apiMode || ''),
    reasoningEffort: String(input.reasoningEffort || ''),
    agentId: String(input.agentId || ''),
    agentSessionId: String(input.agentSessionId || ''),
    chatSessionId: String(input.chatSessionId || ''),
    token,
  }), 'utf8')
}

async function atomicWritePrivateFile(path: string, content: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`
  const handle = await open(temporaryPath, 'wx', 0o600)
  try {
    await handle.writeFile(content)
    await handle.sync()
    await handle.close()
  } catch (err) {
    await handle.close().catch(() => {})
    await rm(temporaryPath, { force: true }).catch(() => {})
    throw err
  }
  try {
    await rename(temporaryPath, path)
    await chmod(path, 0o600)
  } catch (err) {
    await rm(temporaryPath, { force: true }).catch(() => {})
    throw err
  }
}

function piProxyTargetKeyPath(): string {
  return join(getWebUiHome(), CODING_AGENT_HOME_DIR, PI_PROXY_TARGET_KEY_FILE)
}

async function readOrCreatePiProxyTargetKey(): Promise<Buffer> {
  const path = piProxyTargetKeyPath()
  await mkdir(dirname(path), { recursive: true })
  try {
    const existing = await readFile(path)
    if (existing.length !== 32) throw new Error(`Invalid Pi proxy target encryption key length: ${existing.length}`)
    await chmod(path, 0o600)
    return existing
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err
  }

  const generated = randomBytes(32)
  try {
    await writeFile(path, generated, { mode: 0o600, flag: 'wx' })
    return generated
  } catch (err: any) {
    if (err?.code !== 'EEXIST') throw err
    const existing = await readFile(path)
    if (existing.length !== 32) throw new Error(`Invalid Pi proxy target encryption key length: ${existing.length}`)
    await chmod(path, 0o600)
    return existing
  }
}

async function encryptPiProxyApiKey(
  apiKey: string,
  input: Record<string, unknown>,
  token: string,
): Promise<EncryptedPiProxyApiKey> {
  const key = await readOrCreatePiProxyTargetKey()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(piProxyTargetAad(input, token))
  const ciphertext = Buffer.concat([cipher.update(apiKey, 'utf8'), cipher.final()])
  return {
    v: 2,
    algorithm: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
}

async function decryptPiProxyApiKey(
  value: unknown,
  input: Record<string, unknown>,
  token: string,
): Promise<string | null> {
  const encrypted = value as Partial<EncryptedPiProxyApiKey> | null
  if ((encrypted?.v !== 1 && encrypted?.v !== 2) || encrypted.algorithm !== 'aes-256-gcm') return null
  if (!encrypted.iv || !encrypted.tag || typeof encrypted.ciphertext !== 'string') return null
  const key = await readOrCreatePiProxyTargetKey()
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(encrypted.iv, 'base64'))
  decipher.setAAD(encrypted.v === 1 ? PI_PROXY_TARGET_LEGACY_AAD : piProxyTargetAad(input, token))
  decipher.setAuthTag(Buffer.from(encrypted.tag, 'base64'))
  return Buffer.concat([
    decipher.update(Buffer.from(encrypted.ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8')
}

async function serializePiProxyTarget(
  input: Record<string, unknown>,
  apiKey: string,
  token: string,
): Promise<string> {
  return `${JSON.stringify({
    input,
    apiKeyEncrypted: await encryptPiProxyApiKey(apiKey, input, token),
    token,
  }, null, 2)}\n`
}

interface CommandExecution {
  command: string
  args: string[]
  windowsVerbatimArguments?: WindowsCommandExecution['windowsVerbatimArguments']
}

export type CodingAgentId = CodingAgentRuntime

export interface CodingAgentToolStatus extends CodingAgentDefinition {
  installed: boolean
  version: string
  rawVersion: string
  source: 'user-cli' | 'not-installed'
  path: string
  error?: string
  compatibility?: { pinnedVersion: string; previousVersion: string; adapterRevision: number; verifiedVersion: string }
}

export interface CodingAgentsStatus {
  tools: CodingAgentToolStatus[]
}

export interface CodingAgentMutationResult extends CodingAgentsStatus {
  success: boolean
  tool: CodingAgentToolStatus
  message?: string
  code?: string
}

export interface CodingAgentConfigScope {
  profile?: string
  provider?: string
}

export interface CodingAgentConfigFileContent extends CodingAgentConfigFileDefinition {
  content: string
  exists: boolean
  size: number
  profile: string
  provider: string
  rootDir: string
}

export interface CodingAgentLaunchInput extends CodingAgentConfigScope {
  /** Server-issued credential file for this group turn's managed MCP servers. */
  studioMcpTokenFile?: string
  agentPreset?: string
  mode?: 'scoped' | 'global'
  model?: string
  workspace?: string | null
  baseUrl?: string
  apiKey?: string
  apiMode?: ApiMode
  reasoningEffort?: string
  permissionMode?: 'full_access' | 'ask'
  sessionId?: string
  agentSessionId?: string
  agentNativeSessionId?: string
  isolateSettings?: boolean
  sessionSource?: 'global_agent' | 'workflow' | 'group_chat'
  groupSystemPrompt?: string
  groupRuntimeScope?: {
    roomId: string
    agentId: string
  }
  /** Internal Pi transport: terminal launches are interactive; Studio runs use RPC. */
  piOutputMode?: 'interactive' | 'rpc'
  approveProjectConfig?: boolean
}

export interface CodingAgentLaunchResult {
  cursorCli?: 'grok-build'
  agentId: CodingAgentId
  mode: 'scoped' | 'global'
  profile: string
  provider: string
  model: string
  apiMode?: ApiMode
  rootDir: string
  workspaceDir: string
  command: string
  args: string[]
  env: Record<string, string>
  shellCommand: string
  files: Array<{ key: string; path: string; absolutePath: string }>
  promptFile?: string
  reasoningEffort?: string
  permissionMode?: 'full_access' | 'ask'
  nativeSystemPrompt?: string
  nativeMcpServers?: Record<string, any>
}

export interface CodingAgentNativeLaunchResult extends CodingAgentLaunchResult {
  nativeTerminal: true
  terminal: string
}

export interface CodingAgentRunStartResult extends CodingAgentLaunchResult {
  agentSessionId: string
  sessionId: string
  pid: number
}

const installingTools = new Set<CodingAgentId>()
const deletingTools = new Set<CodingAgentId>()
let cachedGlobalNpmBin: string | null | undefined
let cachedLoginShellPath: string | null | undefined
const MAX_CONFIG_FILE_SIZE = parseInt(process.env.MAX_EDIT_SIZE || '', 10) || 10 * 1024 * 1024

const { opencodeRuntimeConfig } = createOpenCodeConfig({
  managedServerNames: new Set([...HERMES_MCP_SERVER_NAMES, ...LEGACY_HERMES_MCP_SERVER_NAMES]),
  managedMcp: (profile, tokenFile) => getCodingAgentManagedMcpServerConfigs('opencode', profile, tokenFile),
  displayNameForModel,
})

function getNodeBinDir() {
  return dirname(process.execPath)
}

function getNodePrefix() {
  return process.platform === 'win32' ? getNodeBinDir() : dirname(getNodeBinDir())
}

function getHomebrewPrefix() {
  const match = process.execPath.match(/^(.*)\/Cellar\/[^/]+\/[^/]+\/bin\/node$/)
  return match?.[1] || null
}

function getNpmCliCandidates() {
  const prefix = getNodePrefix()
  const homebrewPrefix = getHomebrewPrefix()

  return process.platform === 'win32'
    ? [
        join(prefix, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        join(getNodeBinDir(), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      ]
    : [
        join(prefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        ...(homebrewPrefix ? [join(homebrewPrefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')] : []),
      ]
}

function getNpmCliPath() {
  return getNpmCliCandidates().find(existsSync) || null
}

function getNpmBin() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm'
}

function getGlobalConfigHome() {
  return getCodingAgentGlobalHome()
}

function compareNodeVersionDesc(left: string, right: string): number {
  const leftParts = left.replace(/^v/, '').split('.').map(part => Number.parseInt(part, 10) || 0)
  const rightParts = right.replace(/^v/, '').split('.').map(part => Number.parseInt(part, 10) || 0)
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const diff = (rightParts[index] || 0) - (leftParts[index] || 0)
    if (diff !== 0) return diff
  }
  return right.localeCompare(left)
}

function getNvmNodeBinPaths(): string {
  if (process.env.HERMES_DESKTOP !== 'true' || process.platform === 'win32') return ''

  const nvmDir = process.env.NVM_DIR?.trim() || join(homedir(), '.nvm')
  const versionsDir = join(nvmDir, 'versions', 'node')
  if (!existsSync(versionsDir)) return ''

  try {
    return readdirSync(versionsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort(compareNodeVersionDesc)
      .map(version => join(versionsDir, version, 'bin'))
      .filter(binDir => existsSync(binDir))
      .join(delimiter)
  } catch {
    return ''
  }
}

function getLoginShellCandidates(): string[] {
  if (process.platform === 'win32') return []
  return [
    process.env.SHELL || '',
    '/bin/zsh',
    '/bin/bash',
    '/usr/bin/zsh',
    '/usr/bin/bash',
  ].filter(Boolean)
}

function getLoginShell(): string | null {
  for (const shell of [...new Set(getLoginShellCandidates())]) {
    if (shell.startsWith('/') && existsSync(shell)) return shell
  }
  return null
}

async function getLoginShellPath(): Promise<string | null> {
  if (process.env.HERMES_DESKTOP !== 'true' || process.platform === 'win32') return null
  if (typeof cachedLoginShellPath !== 'undefined') return cachedLoginShellPath

  const shell = getLoginShell()
  if (!shell) {
    cachedLoginShellPath = null
    return cachedLoginShellPath
  }

  try {
    const { stdout } = await execFileAsync(shell, ['-lc', 'printf %s "$PATH"'], {
      encoding: 'utf-8',
      timeout: 3000,
      windowsHide: true,
    })
    cachedLoginShellPath = stdout.trim() || null
  } catch {
    cachedLoginShellPath = null
  }
  return cachedLoginShellPath
}

function getDesktopCommonBinPaths(): string[] {
  if (process.env.HERMES_DESKTOP !== 'true' || process.platform === 'win32') return []
  const home = homedir()
  return [
    join(home, '.npm-global', 'bin'),
    join(home, '.local', 'bin'),
    join(home, '.yarn', 'bin'),
    join(home, '.config', 'yarn', 'global', 'node_modules', '.bin'),
    join(home, '.pnpm'),
    join(home, 'Library', 'pnpm'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]
}

function prependPathEntries(env: NodeJS.ProcessEnv, entries: Array<string | null | undefined>) {
  const pathDelimiter = process.platform === 'win32' ? ';' : delimiter
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH'
  const currentPath = env[pathKey] || ''
  const existing = new Set(currentPath.split(pathDelimiter).filter(Boolean))
  const prepended: string[] = []

  for (const entry of entries) {
    if (!entry) continue
    for (const segment of entry.split(pathDelimiter).map(item => item.trim()).filter(Boolean)) {
      if (existing.has(segment) || prepended.includes(segment)) continue
      prepended.push(segment)
    }
  }

  if (prepended.length > 0) {
    env[pathKey] = currentPath
      ? `${prepended.join(pathDelimiter)}${pathDelimiter}${currentPath}`
      : prepended.join(pathDelimiter)
  }
}

function nodeEnvironmentMissingError(): Error {
  const err = new Error('Node/npm environment was not detected. Please install Node.js and try again.')
  ;(err as any).code = NODE_ENVIRONMENT_MISSING_CODE
  return err
}

function isNodeEnvironmentMissingError(err: any): boolean {
  if (err?.code === NODE_ENVIRONMENT_MISSING_CODE) return true
  if (err?.code === 'ENOENT' && typeof err.path === 'string') {
    return /^(?:node|npm)(?:\.exe|\.cmd|\.bat)?$/i.test(win32Path.basename(err.path))
  }
  const text = [
    err?.code,
    err?.message,
    typeof err?.stderr === 'string' ? err.stderr : '',
    typeof err?.stdout === 'string' ? err.stdout : '',
  ].filter(Boolean).join('\n').toLowerCase()
  return text.includes('npm: command not found') ||
    text.includes('npm not found') ||
    text.includes('node: command not found') ||
    text.includes('node not found')
}

function npmCliFromNpmBin(npmBin: string): { node: string; npmCli: string } | null {
  const binDir = dirname(npmBin)
  if (process.platform === 'win32') {
    const node = join(binDir, 'node.exe')
    const npmCli = join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    return existsSync(node) && existsSync(npmCli) ? { node, npmCli } : null
  }

  const node = join(binDir, 'node')
  const npmCli = join(dirname(binDir), 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  return existsSync(node) && existsSync(npmCli) ? { node, npmCli } : null
}

function normalizeScopeSegment(value: string | undefined, fallback: string, label: string): string {
  // Replace invalid filename characters with underscores
  // Windows invalid chars: < > : " / \ | ? *
  // Additional problematic chars: control characters
  const sanitizedValue = String(value || '').trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
  const segment = sanitizedValue || fallback

  if (
    segment === '.' ||
    segment === '..' ||
    segment.includes('\0')
  ) {
    const err = new Error(`Invalid ${label}`)
    ;(err as any).status = 400
    throw err
  }
  if (segment.length > 128) {
    const err = new Error(`${label} is too long`)
    ;(err as any).status = 400
    throw err
  }
  return segment
}

function normalizeProviderIdentity(value: string | undefined): string {
  const provider = String(value || '').trim() || 'default'
  if (/[\x00-\x1f\x7f-\x9f]/.test(provider)) {
    const err = new Error('Invalid provider')
    ;(err as any).status = 400
    throw err
  }
  if (provider.length > 128) {
    const err = new Error('provider is too long')
    ;(err as any).status = 400
    throw err
  }
  return provider
}

function normalizeConfigScope(scope: CodingAgentConfigScope = {}): Required<CodingAgentConfigScope> {
  return {
    profile: normalizeScopeSegment(scope.profile, 'default', 'profile'),
    provider: normalizeScopeSegment(scope.provider, 'default', 'provider'),
  }
}

function slugProviderName(value: string): string {
  return String(value || '').trim().toLowerCase().replace(/ /g, '-')
}

function providerKeyWithoutCustomPrefix(providerKey: string): string {
  if (providerKey.startsWith('custom:')) return providerKey.slice('custom:'.length)
  if (providerKey.startsWith('custom_')) return providerKey.slice('custom_'.length)
  return providerKey
}

function providerLookupCandidates(provider: string): string[] {
  const trimmed = String(provider || '').trim()
  const withoutCustom = providerKeyWithoutCustomPrefix(trimmed)
  return [...new Set([
    trimmed,
    withoutCustom,
    withoutCustom ? `custom:${withoutCustom}` : '',
    withoutCustom ? `custom_${withoutCustom}` : '',
  ].filter(Boolean))]
}

function parseEnvValue(envContent: string, key: string): string {
  if (!key) return ''
  const lines = envContent.split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIndex = trimmed.indexOf('=')
    if (eqIndex === -1) continue
    if (trimmed.slice(0, eqIndex).trim() !== key) continue
    const raw = trimmed.slice(eqIndex + 1).trim()
    if (
      (raw.startsWith('"') && raw.endsWith('"')) ||
      (raw.startsWith("'") && raw.endsWith("'"))
    ) {
      return raw.slice(1, -1)
    }
    return raw
  }
  return ''
}

function inferLaunchApiMode(provider: string, baseUrl: string, fallback: ApiMode = 'chat_completions'): ApiMode {
  const providerKey = String(provider || '').toLowerCase()
  const normalizedBaseUrl = String(baseUrl || '').toLowerCase()
  if (
    providerKey.includes('claude') ||
    providerKey === 'anthropic' ||
    normalizedBaseUrl.includes('anthropic') ||
    normalizedBaseUrl.includes('/anthropic')
  ) {
    return 'anthropic_messages'
  }
  if (
    providerKey === 'deepseek' ||
    providerKey === 'lmstudio' ||
    normalizedBaseUrl.includes('deepseek') ||
    normalizedBaseUrl.includes('127.0.0.1') ||
    normalizedBaseUrl.includes('localhost')
  ) {
    return 'chat_completions'
  }
  return fallback
}

function providerPresetHost(value?: string): string {
  const url = String(value || '').trim()
  if (!url) return ''
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

function belongsToDifferentBuiltinProvider(provider: string, baseUrl: string): boolean {
  const providerKey = providerKeyWithoutCustomPrefix(String(provider || '').trim().toLowerCase())
  if (!providerKey || provider !== providerKey) return false
  const currentPreset = PROVIDER_PRESETS.find(item => item.value === providerKey)
  if (!currentPreset) return false
  const inputHost = providerPresetHost(baseUrl)
  const currentHost = providerPresetHost(currentPreset.base_url)
  if (!inputHost || !currentHost || inputHost === currentHost) return false
  return PROVIDER_PRESETS.some((item) => (
    item.value !== providerKey &&
    providerPresetHost(item.base_url) === inputHost
  ))
}

async function resolveStoredProviderLaunchInput(
  input: CodingAgentLaunchInput & { sessionId: string },
  existingSession: HermesSessionRow | null,
): Promise<CodingAgentLaunchInput & { sessionId: string }> {
  if (input.mode === 'global') return input

  const profile = String(input.profile || existingSession?.profile || 'default').trim() || 'default'
  const inputProvider = String(input.provider || '').trim()
  const storedProvider = String(existingSession?.provider || '').trim()
  const config = await readConfigYamlForProfile(profile)
  const selection = logicalModelSelection(profile, inputProvider || storedProvider, String(input.model || existingSession?.model || '').trim())
  const provider = selection.provider
  const model = selection.model
  const workspace = input.workspace || existingSession?.workspace || undefined
  let baseUrl = String(input.baseUrl || '').trim()
  let apiKey = String(input.apiKey || '').trim()
  const storedApiMode = !inputProvider || inputProvider === storedProvider
    ? normalizeStoredLaunchApiMode(existingSession?.api_mode)
    : undefined
  let apiMode = input.apiMode || storedApiMode
  if (provider !== (inputProvider || storedProvider)) { baseUrl = ''; apiKey = ''; apiMode = undefined }
  assertProviderAvailable(provider)
  let canonicalProvider = provider
  const ignoredStaleProviderRuntime = belongsToDifferentBuiltinProvider(provider, baseUrl)
  if (ignoredStaleProviderRuntime) {
    baseUrl = ''
    apiKey = ''
  }

  if (!provider || (baseUrl && apiKey && apiMode)) {
    return { ...input, profile, provider: provider || input.provider, model: model || input.model, workspace, baseUrl, apiKey, apiMode }
  }

  const envContent = await safeReadFile(join(getProfileDir(profile), '.env')) || ''
  const normalizedProvider = providerKeyWithoutCustomPrefix(provider)
  const preset = PROVIDER_PRESETS.find(item => item.value === normalizedProvider)
  const candidates = providerLookupCandidates(provider)

  const customProviders = getCompatibleCustomProviders(config)
  const customEntry = customProviders.find((entry) => {
    const name = slugProviderName(String(entry?.name || ''))
    return entry.catalog_provider === provider || candidates.includes(`custom:${name}`) || candidates.includes(`custom_${name}`) || candidates.includes(name)
  })
  if (customEntry) {
    canonicalProvider = customEntry.catalog_provider || `custom:${slugProviderName(String(customEntry.name || normalizedProvider))}`
    if (!baseUrl) baseUrl = String(customEntry.base_url || '').trim()
    if (!apiKey) apiKey = resolveCustomProviderApiKey(customEntry, envContent)
    if (!apiKey && customEntry.auth_provider) {
      const runtime = await resolveProviderUpstream({ profile, provider: canonicalProvider, model })
      apiKey = runtime.apiKey || ''
      if (!baseUrl) baseUrl = runtime.baseUrl || ''
    }
    if (!apiMode) {
      apiMode = normalizeLaunchApiMode(
        customEntry.api_mode,
        preset?.api_mode || inferLaunchApiMode(canonicalProvider, baseUrl, 'chat_completions'),
      )
    }
  }

  const canonicalProviderKey = providerKeyWithoutCustomPrefix(canonicalProvider)
  const canonicalPreset = PROVIDER_PRESETS.find(item => item.value === canonicalProviderKey) || preset
  const envMapping = PROVIDER_ENV_MAP[canonicalProviderKey]
  if (!baseUrl) {
    baseUrl = envMapping?.base_url_env
      ? parseEnvValue(envContent, envMapping.base_url_env) || canonicalPreset?.base_url || ''
      : canonicalPreset?.base_url || ''
  }
  if (!apiKey && envMapping?.api_key_env) {
    apiKey = parseEnvValue(envContent, envMapping.api_key_env)
  }
  if (!apiMode) {
    apiMode = normalizeLaunchApiMode(
      canonicalPreset?.api_mode,
      inferLaunchApiMode(canonicalProvider, baseUrl, 'chat_completions'),
    )
  }

  return {
    ...input,
    profile,
    provider: canonicalProvider,
    model: model || input.model,
    workspace,
    baseUrl: baseUrl || (ignoredStaleProviderRuntime ? '' : input.baseUrl),
    apiKey: apiKey || (ignoredStaleProviderRuntime ? '' : input.apiKey),
    apiMode,
  }
}

function missingLaunchCredentialsError(): Error {
  const err = new Error('Coding agent provider credentials are missing. Re-select the provider/model or update the provider API key before continuing this session.')
  ;(err as any).status = 400
  return err
}

function normalizeStoredLaunchApiMode(value: unknown): ApiMode | undefined {
  if (!value) return undefined
  try {
    return normalizeLaunchApiMode(value, 'chat_completions')
  } catch {
    return undefined
  }
}

function normalizeLaunchApiMode(value: unknown, fallback: ApiMode): ApiMode {
  if (!value) return fallback
  const mode = String(value).trim() as ApiMode
  if (LAUNCH_API_MODES.has(mode)) return mode
  if (mode === 'codex_app_server') return 'codex_responses'

  const err = new Error('Invalid API protocol')
  ;(err as any).status = 400
  throw err
}

function resolvedCodingAgentLaunchMode(id: string, mode?: string | null): 'global' | 'scoped' {
  if (isGlobalOnlyCodingAgent(id)) return 'global'
  return mode === 'global' ? 'global' : 'scoped'
}

function storedCodingAgentMode(session: HermesSessionRow | null): 'scoped' | 'global' {
  if (session?.agent_mode === 'global' || session?.agent_mode === 'scoped') return session.agent_mode
  return session?.provider === 'global' ? 'global' : 'scoped'
}

function persistedAgentId(id: string): 'claude' | 'codex' | 'pi' | 'grok' | 'opencode' | 'dsh' | 'cursor' | 'antigravity' | 'qwen' | 'kimi' | 'codebuddy' | 'qoder' | 'copilot' | 'zcode' {
  if (isNativeCodingAgent(id)) return id
  if (id === 'codex') return 'codex'
  if (id === 'pi') return 'pi'
  if (id === 'grok') return 'grok'
  if (id === 'dsh') return 'dsh'
  if (id === 'opencode') return 'opencode'
  if (id === 'antigravity') return 'antigravity'
  if (id === 'cursor') return 'cursor'
  return 'claude'
}

function makeAgentSessionId(): string {
  return `coding_agent_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function getScopedConfigRoot(id: CodingAgentId, scope: Required<CodingAgentConfigScope>): string {
  return join(providerAccountHome(providerAccountId(scope.profile)), CODING_AGENT_HOME_DIR, 'model', scope.profile, scope.provider, id)
}

function getScopedRuntimeConfigRoot(
  id: CodingAgentId,
  scope: Required<CodingAgentConfigScope>,
  input: Pick<CodingAgentLaunchInput, 'sessionId' | 'agentSessionId' | 'groupRuntimeScope' | 'studioMcpTokenFile'>,
  rootDir = getScopedConfigRoot(id, scope),
): string {
  const groupRoomId = String(input.groupRuntimeScope?.roomId || '').trim()
  const groupAgentId = String(input.groupRuntimeScope?.agentId || '').trim()
  if (groupRoomId && groupAgentId) {
    const stableSegment = (value: string) => {
      const readable = value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'scope'
      const digest = createHash('sha256').update(value).digest('hex').slice(0, 12)
      return `${readable}_${digest}`
    }
    const taskSession = id === 'codex' && input.agentSessionId?.startsWith('coding_agent_gc_')
    return join(
      rootDir,
      'group-chat',
      stableSegment(groupRoomId),
      stableSegment(groupAgentId),
      ...(taskSession ? ['tasks', stableSegment(input.agentSessionId!)] : []),
      ...(input.studioMcpTokenFile ? ['runs', createHash('sha256').update(input.studioMcpTokenFile).digest('hex').slice(0, 24)] : []),
    )
  }
  const sessionId = String(input.sessionId || '').trim()
  const agentSessionId = String(input.agentSessionId || '').trim()
  if ((!sessionId || !agentSessionId) && (id === 'pi' || id === 'dsh')) {
    const runtimeKey = createHash('sha256')
      .update(JSON.stringify([
        sessionId || randomUUID(),
        agentSessionId || randomUUID(),
        process.pid,
        Date.now(),
      ]))
      .digest('hex')
    return join(rootDir, 'runs', runtimeKey)
  }
  if (!sessionId || !agentSessionId) return rootDir
  const runtimeKey = createHash('sha256')
    .update(JSON.stringify([sessionId, agentSessionId]))
    .digest('hex')
  return join(rootDir, 'runs', runtimeKey)
}

function getScopedWorkspaceRoot(scope: Required<CodingAgentConfigScope>): string {
  return defaultCodingAgentWorkspace(scope.profile, scope.provider)
}

function resolveLaunchWorkspaceRoot(scope: Required<CodingAgentConfigScope>, workspace?: string | null): string {
  const customWorkspace = String(workspace || '').trim()
  if (customWorkspace) {
    if (customWorkspace.includes('\0')) {
      const err = new Error('Invalid workspace')
      ;(err as any).status = 400
      throw err
    }
    return customWorkspace
  }
  return getScopedWorkspaceRoot(scope)
}

function displayNameForModel(model: string): string {
  const trimmed = model.trim()
  if (!trimmed) return 'Model'
  const leaf = trimmed.split('/').filter(Boolean).pop() || trimmed
  return leaf
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, char => char.toUpperCase())
}

function codexCatalogEntry(input: {
  model: string
  displayName: string
  contextWindow: number
  priority: number
}) {
  return {
    slug: input.model,
    display_name: input.displayName,
    description: input.displayName,
    default_reasoning_level: 'medium',
    supported_reasoning_levels: [
      { effort: 'none', description: 'Disable provider-side reasoning when supported' },
      { effort: 'minimal', description: 'Use the smallest provider-side reasoning budget when supported' },
      { effort: 'low', description: 'Fast responses with lighter reasoning' },
      { effort: 'medium', description: 'Balances speed and reasoning depth for everyday tasks' },
      { effort: 'high', description: 'Greater reasoning depth for complex problems' },
      { effort: 'xhigh', description: 'Extra high reasoning depth for complex problems' },
      { effort: 'max', description: 'Maximum reasoning depth for the hardest quality-first tasks' },
    ],
    shell_type: 'shell_command',
    visibility: 'list',
    supported_in_api: true,
    priority: 1000 + input.priority,
    additional_speed_tiers: [],
    service_tiers: [],
    default_service_tier: null,
    availability_nux: null,
    upgrade: null,
    base_instructions: CODEX_CATALOG_BASE_INSTRUCTIONS,
    model_messages: {
      instructions_template: '{{ base_instructions }}\n\n{{ personality }}',
      instructions_variables: {
        base_instructions: CODEX_CATALOG_BASE_INSTRUCTIONS,
        personality: '',
        personality_default: '',
        personality_friendly: '',
        personality_pragmatic: '',
      },
    },
    supports_reasoning_summaries: true,
    default_reasoning_summary: 'auto',
    support_verbosity: true,
    default_verbosity: 'low',
    apply_patch_tool_type: 'freeform',
    web_search_tool_type: 'text_and_image',
    truncation_policy: { mode: 'tokens', limit: 10_000 },
    supports_parallel_tool_calls: true,
    supports_image_detail_original: true,
    context_window: input.contextWindow,
    max_context_window: input.contextWindow,
    effective_context_window_percent: 95,
    experimental_supported_tools: [],
    input_modalities: ['text', 'image'],
    supports_search_tool: true,
  }
}

function buildCodexModelCatalog(input: {
  profile: string
  provider: string
  model: string
  presetModels: string[]
}) {
  const models = [...new Set([input.model, ...input.presetModels].map(item => item.trim()).filter(Boolean))]
  return {
    models: models.map((model, index) => codexCatalogEntry({
      model,
      displayName: displayNameForModel(model),
      contextWindow: getModelContextLength({ profile: input.profile, provider: input.provider, model }),
      priority: index,
    })),
  }
}

function expandHomePath(path: string): string {
  if (path === '~') return getGlobalConfigHome()
  if (path.startsWith('~/')) return join(getGlobalConfigHome(), path.slice(2))
  return path
}

function getGlobalCodexHome(): string {
  return process.env.CODEX_HOME?.trim() || join(getGlobalConfigHome(), '.codex')
}

function shouldCopyGlobalCodexFile(name: string): boolean {
  if (name === 'AGENTS.md' || name === 'AGENTS.override.md') return false
  if (name === 'history.jsonl' || name === 'session_index.jsonl' || name === 'transcription-history.jsonl') return false
  if (name === 'codex-tui.log' || name.startsWith('.codex-global-state')) return false
  if (name.endsWith('.sqlite') || name.endsWith('.sqlite-shm') || name.endsWith('.sqlite-wal')) return false
  return true
}

async function pathEntryExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (err: any) {
    if (err?.code === 'ENOENT') return false
    throw err
  }
}

async function linkGlobalCodexDirectory(source: string, target: string): Promise<void> {
  if (await pathEntryExists(target)) return
  try {
    await symlink(source, target, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (err: any) {
    if (err?.code !== 'EEXIST' && err?.code !== 'EPERM' && err?.code !== 'ENOTSUP') throw err
  }
}

async function activeGlobalCodexInstructions(sourceHome: string): Promise<string> {
  const override = await safeReadFile(join(sourceHome, 'AGENTS.override.md')) || ''
  if (override.trim()) return override
  return await safeReadFile(join(sourceHome, 'AGENTS.md')) || ''
}

async function prepareGlobalCodexShadowHome(rootDir: string, systemPrompt: string, profile: string, runTokenFile?: string): Promise<string> {
  const sourceHome = getGlobalCodexHome()
  await mkdir(rootDir, { recursive: true, mode: 0o700 })

  if (sourceHome !== rootDir && existsSync(sourceHome)) {
    const entries = await readdir(sourceHome, { withFileTypes: true })
    for (const entry of entries) {
      const source = join(sourceHome, entry.name)
      const target = join(rootDir, entry.name)
      if (entry.isFile() && shouldCopyGlobalCodexFile(entry.name)) {
        await copyFile(source, target)
      } else if (entry.isDirectory() && GLOBAL_CODEX_SHADOW_LINK_DIRS.has(entry.name)) {
        await linkGlobalCodexDirectory(source, target)
      }
    }
  }

  const config = parseToml(await safeReadFile(join(sourceHome, 'config.toml')) || '')
  const externalMcp = { ...(config.mcp_servers as Record<string, any> || {}) }
  for (const [name, server] of Object.entries(externalMcp)) {
    if (HERMES_MCP_SERVER_NAMES.has(name) || LEGACY_HERMES_MCP_SERVER_NAMES.has(name)
      || server?.env?.[HERMES_MCP_MANAGED_ENV_KEY]) delete externalMcp[name]
  }
  config.mcp_servers = mergePluginMcpServers(externalMcp, getCodingAgentManagedMcpServerConfigs('codex', profile, runTokenFile)) as any
  await writeFile(join(rootDir, 'config.toml'), stringifyToml(config), { mode: 0o600 })

  const promptPath = join(rootDir, 'AGENTS.md')
  await writeManagedPromptFile(promptPath, systemPrompt, await activeGlobalCodexInstructions(sourceHome))
  return promptPath
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) return value
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function powerShellQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function tomlString(value: string): string {
  return JSON.stringify(value)
}

function tomlMultilineString(value: string): string {
  const normalized = String(value || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\\/g, '\\\\')
    .replace(/"""/g, '\\"\\"\\"')
  return `"""\n${normalized}\n"""`
}

function tomlStringArray(values: string[]): string {
  return `[${values.map(tomlString).join(', ')}]`
}

function tomlInlineStringTable(values: Record<string, string>): string {
  return `{ ${Object.entries(values).map(([key, value]) => `${key} = ${tomlString(value)}`).join(', ')} }`
}

function isDesktopRuntime(): boolean {
  return String(process.env.HERMES_DESKTOP || '').trim().toLowerCase() === 'true'
}

function candidateBundledMcpScripts(): string[] {
  return [
    process.env.HERMES_WEB_UI_MCP_BIN,
    join(process.cwd(), 'bin/ekko-studio-mcp.mjs'),
    join(__dirname, '../../bin/ekko-studio-mcp.mjs'),
    join(__dirname, '../../../../../../bin/ekko-studio-mcp.mjs'),
    join(__dirname, '../../../../../bin/ekko-studio-mcp.mjs'),
    join(process.cwd(), 'bin/hermes-web-ui-mcp.mjs'),
    join(__dirname, '../../bin/hermes-web-ui-mcp.mjs'),
    join(__dirname, '../../../../../../bin/hermes-web-ui-mcp.mjs'),
    join(__dirname, '../../../../../bin/hermes-web-ui-mcp.mjs'),
  ].filter((value): value is string => !!value)
}

function bundledMcpScriptPath(): string | null {
  return candidateBundledMcpScripts().find(candidate => existsSync(candidate)) || null
}

function runtimeNodePath(): string | null {
  const node = process.env.HERMES_AGENT_NODE?.trim()
  return node || null
}

function hermesMcpCommandConfig(toolset: string): { command: string; args?: string[] } {
  const script = bundledMcpScriptPath()
  if (script) return { command: runtimeNodePath() || process.execPath, args: [script, toolset] }
  if (isDesktopRuntime()) return { command: 'ekko-studio-mcp', args: [toolset] }
  return { command: 'ekko-studio-mcp', args: [toolset] }
}

function hermesMcpServerConfig(profile: string, serverName: string, toolset: string): { command: string; args?: string[]; env: Record<string, string> } {
  const appHome = getWebUiHome()
  return {
    ...hermesMcpCommandConfig(toolset),
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      // Managed transports read the current profile or run credential, not parent bearer tokens.
      HERMES_WEB_UI_TOKEN: '',
      AUTH_TOKEN: '',
      HERMES_WEB_UI_URL: `http://127.0.0.1:${process.env.PORT || '8648'}`,
      HERMES_WEB_UI_HOME: appHome,
      HERMES_WEBUI_STATE_DIR: appHome,
      HERMES_WEB_UI_PROFILE: profile,
      HERMES_MCP_SERVER_NAME: serverName,
      HERMES_MCP_TOOLSET: toolset,
      HERMES_MCP_USER_CLARIFICATION: '1',
      [HERMES_MCP_MANAGED_ENV_KEY]: '1',
    },
  }
}

function managedHermesMcpServerConfig(
  agentId: CodingAgentId,
  profile: string,
  serverName: string,
  toolset: string,
  runTokenFile?: string,
): Record<string, unknown> {
  const override = getManagedMcpServerOverride(agentId, profile, serverName)
  const server: Record<string, unknown> = Object.keys(override).length
    ? override
    : hermesMcpServerConfig(profile, serverName, toolset)
  if (runTokenFile) {
    // A run credential is only entrusted to the bundled, local MCP transport.
    // User-defined remote overrides must not receive this credential path.
    const managed = hermesMcpServerConfig(profile, serverName, toolset)
    Object.assign(server, managed, { env: { ...managed.env, HERMES_WEB_UI_RUN_TOKEN_FILE: runTokenFile } })
    delete server.url
    delete server.headers
    delete server.type
    delete server.transport
  }
  if (toolset === 'devices') {
    // Ten-minute command timeout plus sign-in and transport headroom.
    if (agentId === 'codex' || agentId === 'grok') server.tool_timeout_sec = Math.max(660, Number(server.tool_timeout_sec) || 0)
    if (agentId === 'dsh') server.toolCallTimeoutMs = Math.max(660_000, Number(server.toolCallTimeoutMs) || 0)
    if (['claude-code', 'opencode', 'cursor', 'antigravity'].includes(agentId)) server.timeout = Math.max(660_000, Number(server.timeout) || 0)
  }
  if (toolset === 'plan') {
    const env = server.env as Record<string, string> | undefined
    if (env?.[HERMES_MCP_MANAGED_ENV_KEY] === '1') {
      server.env = { ...env, HERMES_MCP_SERVER_NAME: serverName, HERMES_MCP_USER_CLARIFICATION: '1' }
    }
    if (agentId === 'claude-code' || agentId === 'opencode' || agentId === 'cursor' || agentId === 'antigravity') server.timeout = Math.max(360_000, Number(server.timeout) || 0)
    if (agentId === 'dsh') server.toolCallTimeoutMs = Math.max(360_000, Number(server.toolCallTimeoutMs) || 0)
  }
  return server
}

function isManagedHermesMcpServer(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const server = value as Record<string, any>
  if (server.env && typeof server.env === 'object' && server.env[HERMES_MCP_MANAGED_ENV_KEY] === '1') return true
  return typeof server.command === 'string' && LEGACY_HERMES_MCP_COMMANDS.has(server.command)
}

function normalizeClaudeMcpServer(server: unknown): unknown {
  if (!server || typeof server !== 'object' || Array.isArray(server)) return server
  const normalized = { ...(server as Record<string, unknown>) }
  delete normalized.enabled
  if (normalized.type === 'streamableHttp') normalized.type = 'http'
  return normalized
}

function parseClaudeMcpServers(existingContent: string | null | undefined = ''): Record<string, unknown> {
  if (!existingContent?.trim()) return {}
  try {
    const parsed = JSON.parse(existingContent)
    if (!parsed?.mcpServers || typeof parsed.mcpServers !== 'object' || Array.isArray(parsed.mcpServers)) return {}
    return Object.fromEntries(Object.entries(parsed.mcpServers)
      .filter(([name, server]) => {
        if (HERMES_MCP_SERVER_NAMES.has(name)) return false
        if (LEGACY_HERMES_MCP_SERVER_NAMES.has(name)) return false
        if (server && typeof server === 'object' && !Array.isArray(server)
          && (server as Record<string, unknown>).enabled === false) return false
        return !isManagedHermesMcpServer(server)
      })
      .map(([name, server]) => [name, normalizeClaudeMcpServer(server)]))
  } catch {
    return {}
  }
}

function inheritClaudeSettings(existingContent: string | null | undefined = ''): Record<string, unknown> {
  if (!existingContent?.trim()) return {}
  try {
    const parsed = JSON.parse(existingContent)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const inherited = { ...parsed } as Record<string, unknown>
    // Scoped Coding Agent runs authenticate exclusively through the selected
    // Ekko Studio profile proxy. Never inherit native Claude login/provider
    // routing, otherwise a stale OAuth session can override the profile.
    delete inherited.apiKeyHelper
    delete inherited.awsAuthRefresh
    delete inherited.awsCredentialExport
    delete inherited.forceLoginMethod
    if (inherited.env && typeof inherited.env === 'object' && !Array.isArray(inherited.env)) {
      inherited.env = Object.fromEntries(
        Object.entries(inherited.env as Record<string, unknown>)
          .filter(([key, value]) => typeof value === 'string' && !(
              key.startsWith('ANTHROPIC_')
              || key === 'CLAUDE_CODE_OAUTH_TOKEN'
              || key === 'CLAUDE_CODE_USE_BEDROCK'
              || key === 'CLAUDE_CODE_USE_VERTEX'
              || key === 'CLAUDE_CODE_USE_FOUNDRY'
            )),
      )
    }
    return inherited
  } catch {
    return {}
  }
}

function claudeMcpConfigJson(profile: string, runTokenFile: string | undefined, ...existingContents: Array<string | null | undefined>): string {
  const mcpServers: Record<string, unknown> = {}
  const managed: Record<string, unknown> = {}
  for (const content of existingContents) {
    Object.assign(mcpServers, parseClaudeMcpServers(content))
  }
  for (const server of managedMcpServers()) {
    if (getDisabledManagedMcpServers('claude-code', profile).has(server.name)) continue
    const config = managedHermesMcpServerConfig('claude-code', profile, server.name, server.toolset, runTokenFile)
    managed[server.name] = config
  }
  return `${JSON.stringify({ mcpServers: mergePluginMcpServers(mcpServers, managed) }, null, 2)}\n`
}

function cursorMcpConfigJson(profile: string, runTokenFile: string | undefined): string {
  const mcpServers: Record<string, unknown> = {}
  // Cursor loads user/project MCP itself. Copying those entries into the plugin
  // would start them twice and bypass Cursor's own disabled-server preferences.
  for (const server of managedMcpServers()) {
    if (getDisabledManagedMcpServers('cursor', profile).has(server.name)) continue
    mcpServers[server.name] = managedHermesMcpServerConfig('cursor', profile, server.name, server.toolset, runTokenFile)
  }
  return `${JSON.stringify({ mcpServers }, null, 2)}\n`
}

async function prepareCursorMcp(rootDir: string, profile: string, runTokenFile?: string): Promise<{
  files: Array<{ key: string; path: string; absolutePath: string }>
  args: string[]
}> {
  // --add-dir adds workspace files, not MCP configuration. A CLI-local plugin
  // supplies per-run MCP servers without changing cwd, login state or user files.
  const pluginRoot = join(rootDir, 'ekko-studio-mcp')
  const manifestPath = join(pluginRoot, '.cursor-plugin', 'plugin.json')
  const runtimePath = join(pluginRoot, 'mcp.json')
  const content = cursorMcpConfigJson(profile, runTokenFile)
  await mkdir(dirname(manifestPath), { recursive: true, mode: 0o700 })
  await writeFile(manifestPath, `${JSON.stringify({ name: 'ekko-studio-mcp', version: '1.0.0', mcpServers: 'mcp.json' }, null, 2)}\n`, { mode: 0o600 })
  await writeFile(runtimePath, content, { mode: 0o600 })
  return {
    files: [
      { key: 'mcp', path: 'ekko-studio-mcp/mcp.json', absolutePath: runtimePath },
      { key: 'plugin', path: 'ekko-studio-mcp/.cursor-plugin/plugin.json', absolutePath: manifestPath },
    ],
    args: ['--approve-mcps', '--plugin-dir', pluginRoot],
  }
}

function parseCodexExternalMcpBlocks(...contents: Array<string | null | undefined>): string[] {
  const blockByServer = new Map<string, string>()

  for (const content of contents) {
    if (!content?.trim()) continue
    let currentServer = ''
    let currentLines: string[] = []
    const flush = () => {
      if (!currentServer || currentLines.length === 0) return
      const block = currentLines.join('\n').trim()
      const isManaged = block.includes(`${HERMES_MCP_MANAGED_ENV_KEY}`)
      if (!HERMES_MCP_SERVER_NAMES.has(currentServer) && !LEGACY_HERMES_MCP_SERVER_NAMES.has(currentServer) && !isManaged) {
        blockByServer.set(currentServer, block)
      }
    }

    for (const line of content.split(/\r?\n/)) {
      const mcpMatch = line.match(/^\s*\[mcp_servers\.([^\].]+)(\.[^\]]+)?\]\s*$/)
      if (mcpMatch) {
        const nextServer = mcpMatch[1]
        const isSubtable = Boolean(mcpMatch[2])
        if (currentServer && nextServer === currentServer && isSubtable) {
          currentLines.push(line)
          continue
        }
        flush()
        currentServer = nextServer
        currentLines = [line]
        continue
      }
      if (/^\s*\[/.test(line)) {
        flush()
        currentServer = ''
        currentLines = []
        continue
      }
      if (currentServer) currentLines.push(line)
    }
    flush()
  }

  return Array.from(blockByServer.values()).filter(Boolean)
}

function isManagedCodexSection(section: string): boolean {
  return section === 'models'
    || section.startsWith('model.')
    || section.startsWith('model_providers.')
    || section.startsWith('mcp_servers.')
    || section === 'auth'
    || section.startsWith('auth.')
    || section === 'account'
    || section.startsWith('account.')
}

function codexRuntimeUserConfig(...contents: Array<string | null | undefined>): {
  topLevelLines: string[]
  sectionBlocks: string[]
  featureLines: string[]
} {
  const topLevel = new Map<string, string>()
  const sections = new Map<string, {
    header: string
    entries: string[][]
    assignmentIndexes: Map<string, number>
  }>()
  const featureLines = new Map<string, string>()
  const runtimeKeys = new Set([
    'model',
    'model_provider',
    'model_catalog_json',
    'model_context_window',
    'model_auto_compact_token_limit',
    'model_auto_compact_token_limit_scope',
    'model_auto_compact_enabled',
    'model_reasoning_summary',
    'model_reasoning_effort',
    'developer_instructions',
    'disable_response_storage',
    'experimental_bearer_token',
    'forced_login_method',
    'preferred_auth_method',
    'chatgpt_base_url',
  ])
  const runtimeFeatures = new Set(['tool_search', 'tool_search_always_defer_mcp_tools', 'auto_compaction'])

  let arraySectionIndex = 0
  for (const content of contents) {
    if (!content?.trim()) continue
    let section = ''
    let sectionKey = ''
    const lines = content.split(/\r?\n/)
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex]
      const arrayHeader = line.match(/^\s*\[\[([^\]]+)\]\]\s*$/)
      if (arrayHeader) {
        section = arrayHeader[1].trim()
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
      if (section === 'features') {
        if (assignment && !runtimeFeatures.has(settingName)) {
          featureLines.set(assignmentKey, assignment.lines.join('\n'))
        }
        continue
      }
      if (isManagedCodexSection(section)) continue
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

  const sectionBlocks: string[] = []
  for (const [key, { header, entries }] of sections) {
    const lines = entries.flat()
    if (lines.length || key.startsWith('array:')) {
      sectionBlocks.push(lines.length ? `${header}\n${lines.join('\n')}` : header)
    }
  }
  return {
    topLevelLines: [...topLevel.values()],
    sectionBlocks,
    featureLines: [...featureLines.values()],
  }
}

function codexMcpConfigToml(
  profile: string,
  agentId: 'codex' | 'grok' | 'cursor',
  runTokenFile: string | undefined,
  ...externalContents: Array<string | null | undefined>
): string {
  const blocks: string[] = [...parseCodexExternalMcpBlocks(...externalContents)]
  const external = (parseToml(blocks.join('\n')).mcp_servers || {}) as Record<string, unknown>
  const disabledManaged = getDisabledManagedMcpServers(agentId, profile)
  for (const item of managedMcpServers()) {
    const server = managedHermesMcpServerConfig(agentId, profile, item.name, item.toolset, runTokenFile)
    if (mergePluginMcpServers(external, { [item.name]: server })[item.name] !== server) continue
    const lines = [
      `[mcp_servers.${item.name}]`,
    ]
    if (typeof server.command === 'string' && server.command) lines.push(`command = ${tomlString(server.command)}`)
    if (typeof server.url === 'string' && server.url) lines.push(`url = ${tomlString(server.url)}`)
    if (Array.isArray(server.args) && server.args.length) lines.push(`args = ${tomlStringArray(server.args.map(String))}`)
    if (disabledManaged.has(item.name)) lines.push('enabled = false')
    lines.push(`startup_timeout_sec = ${typeof server.startup_timeout_sec === 'number' ? server.startup_timeout_sec : 120}`)
    if (item.toolset === 'devices' || item.toolset === 'use' || item.toolset === 'plan') lines.push(`tool_timeout_sec = ${Math.max(360, Number(server.tool_timeout_sec) || 0)}`)
    if (server.env && typeof server.env === 'object' && !Array.isArray(server.env)) {
      lines.push(`env = ${tomlInlineStringTable(server.env as Record<string, string>)}`)
    }
    lines.push('')
    blocks.push(lines.join('\n'))
  }
  return blocks.join('\n')
}

function getPiMcpAdapterRoot(): string {
  return join(getWebUiHome(), CODING_AGENT_HOME_DIR, 'pi-mcp-adapter')
}

function getPiMcpAdapterEntry(): string {
  return join(getPiMcpAdapterRoot(), 'node_modules', 'pi-mcp-adapter', 'index.ts')
}

const piAdapterInstalls = new Map<string, Promise<void>>()

async function installBundledPiMcpAdapter(): Promise<void> {
  const root = getPiMcpAdapterRoot()
  const pending = piAdapterInstalls.get(root)
  if (pending) return pending
  const installation = (async () => {
    const env = await commandEnv()
    await mkdir(root, { recursive: true })
    await runNpm(piMcpAdapterInstallArgs(root), { timeout: 10 * 60 * 1000, env })
  })()
  piAdapterInstalls.set(root, installation)
  try {
    await installation
  } finally {
    piAdapterInstalls.delete(root)
  }
}

async function readPiSettings(scope?: Required<CodingAgentConfigScope>): Promise<Record<string, unknown>> {
  const definitions = [
    getLiveConfigFileDefinition('pi', 'settings'),
    ...(scope ? [getScopedConfigFileDefinition('pi', 'settings', scope)] : []),
  ].filter((definition): definition is NonNullable<typeof definition> => Boolean(definition))
  const sources = await Promise.all(definitions.map(async definition => ({
    content: (await safeReadFile(definition.absolutePath)) || '',
    baseDir: dirname(definition.absolutePath),
  })))
  return mergePiSettings(sources, getPiMcpAdapterEntry())
}

function piSettingsConfig(existing: Record<string, unknown> = {}, runtimeExtensionPath = ''): string {
  const bundledAdapterEntry = getPiMcpAdapterEntry()
  const configuredExtensions = Array.isArray(existing.extensions)
    ? existing.extensions.filter(value => typeof value === 'string' && value.trim() && value !== bundledAdapterEntry)
    : []
  const extensions = new Set<string>(configuredExtensions)
  if (!userSettingsProvidesPiMcpAdapter({ ...existing, extensions: configuredExtensions })) extensions.add(bundledAdapterEntry)
  if (runtimeExtensionPath) extensions.add(runtimeExtensionPath)
  return `${JSON.stringify({
    ...existing,
    defaultProjectTrust: 'never',
    enableSkillCommands: true,
    extensions: [...extensions],
  }, null, 2)}\n`
}

export function piStudioRuntimeExtension(ask = false): string {
  return [
    'import { readFileSync, unlinkSync } from "node:fs";',
    '',
    'export default function hermesStudioRuntime(pi: any) {',
    ...(ask ? [
      '  pi.registerCommand("studio-approval-gate", { description: "Studio approval status", handler: async () => {} });',
      '  pi.on("tool_call", async (event: any, ctx: any) => {',
      '    if (["read", "grep", "find", "ls"].includes(event.toolName)) return;',
      '    const data = JSON.stringify(event.input ?? {});',
      '    try {',
      '      if (await ctx.ui.confirm("Studio · " + event.toolName, data)) return;',
      '    } catch {}',
      '    return { block: true, reason: "Tool execution was not approved" };',
      '  });',
    ] : []),
    '  const boundary = process.env.HERMES_PI_QUEUE_BOUNDARY;',
    '  if (boundary) pi.on("turn_end", (event: any, ctx: any) => {',
    '    if (!event.toolResults?.length || typeof ctx.abort !== "function") return;',
    '    try { unlinkSync(boundary); } catch { return; }',
    '    ctx.abort();',
    '    ctx.ui.notify("studio:queue:reached");',
    '  });',
    '  pi.on("before_agent_start", async (event: any, ctx: any) => {',
    '    if (boundary && typeof ctx?.abort === "function") ctx.ui?.notify?.("studio:queue:ready");',
    '    const path = String(process.env.HERMES_PI_DYNAMIC_PROMPT_FILE || "").trim();',
    '    if (!path) return;',
    '    let instructions = "";',
    '    try { instructions = readFileSync(path, "utf8").trim(); } catch {}',
    '    if (!instructions) return;',
    '    return { systemPrompt: `${event.systemPrompt}\\n\\n${instructions}` };',
    '  });',
    '}',
    '',
  ].join('\n')
}

async function prepareGlobalPiMcp(rootDir: string, profile: string, runTokenFile?: string) {
  const settings = await readPiSettings()
  const userProvidesAdapter = userSettingsProvidesPiMcpAdapter(settings)
  if (!userProvidesAdapter && !existsSync(getPiMcpAdapterEntry())) await installBundledPiMcpAdapter()
  const mcpPath = join(rootDir, 'mcp.json')
  await writeFile(mcpPath, piMcpConfig(profile, runTokenFile,
    await safeReadFile(getLiveConfigFileDefinition('pi', 'mcp')?.absolutePath || ''),
  ), { mode: 0o600 })
  return {
    file: { key: 'mcp', path: 'mcp.json', absolutePath: mcpPath },
    args: [
      ...(!userProvidesAdapter ? ['--extension', getPiMcpAdapterEntry()] : []),
      '--mcp-config', mcpPath,
    ],
  }
}

const PI_RUNTIME_MCP_SETTINGS: Record<string, unknown> = {
  hostConfigDiscovery: 'off',
  toolPrefix: 'none',
  directTools: false,
  scriptMode: false,
  outputGuard: true,
  showStatusIcon: false,
  mcpFooterStatus: 'off',
  requestTimeoutMs: 120_000,
}

function parsePiExternalMcpConfig(...contents: Array<string | null | undefined>): {
  settings: Record<string, unknown>
  mcpServers: Record<string, unknown>
} {
  const settings: Record<string, unknown> = {}
  const mcpServers: Record<string, unknown> = {}

  for (const content of contents) {
    if (!content?.trim()) continue
    try {
      const parsed = JSON.parse(content)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      if (parsed.settings && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings)) {
        for (const [key, value] of Object.entries(parsed.settings)) {
          if (key in PI_RUNTIME_MCP_SETTINGS) continue
          settings[key] = value
        }
      }
      if (parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)) {
        for (const [name, server] of Object.entries(parsed.mcpServers)) {
          if (HERMES_MCP_SERVER_NAMES.has(name)) continue
          if (LEGACY_HERMES_MCP_SERVER_NAMES.has(name)) continue
          if (isManagedHermesMcpServer(server)) continue
          if (server && typeof server === 'object' && !Array.isArray(server)) {
            const normalized = { ...(server as Record<string, unknown>) }
            if (normalized.enabled === false) continue
            delete normalized.enabled
            mcpServers[name] = normalized
          } else {
            mcpServers[name] = server
          }
        }
      }
    } catch {
      // Invalid user JSON remains editable and is ignored only for launch-time merging.
    }
  }

  return { settings, mcpServers }
}

function piUserMcpConfig(...existingContents: Array<string | null | undefined>): string {
  const external = parsePiExternalMcpConfig(...existingContents)
  return `${JSON.stringify({
    ...(Object.keys(external.settings).length > 0 ? { settings: external.settings } : {}),
    mcpServers: external.mcpServers,
  }, null, 2)}\n`
}

function piMcpConfig(profile: string, runTokenFile: string | undefined, ...externalContents: Array<string | null | undefined>): string {
  const external = parsePiExternalMcpConfig(...externalContents)
  const disabledManaged = getDisabledManagedMcpServers('pi', profile)
  const mcpServers = Object.fromEntries(managedMcpServers()
    .filter(item => !disabledManaged.has(item.name))
    .map((item) => {
    const server = managedHermesMcpServerConfig('pi', profile, item.name, item.toolset, runTokenFile)
    const requestTimeoutMs = (item.toolset === 'api' || item.toolset === 'plugins') ? 120_000 : item.toolset === 'use' ? 360_000 : 1_860_000
    // plan and use are always-on direct tools. The use toolset collapses all
    // Studio operations (including session_get / session_messages) into a
    // single toolset meta-tool, so registering it directly costs one tool, not
    // dozens. Pi previously demoted `use` to lazy/non-direct, which left
    // session-readability dependent on the model remembering to lazy-load it -
    // the source of "can sometimes, sometimes cannot read a session id".
    const directToolset = item.toolset === 'plan' || item.toolset === 'use'
    return [item.name, {
      ...server,
      lifecycle: directToolset ? 'eager' : 'lazy',
      directTools: directToolset,
      toolPrefix: directToolset ? 'server' : 'none',
      requestTimeoutMs,
    }]
  }))
  return `${JSON.stringify({
    settings: {
      ...external.settings,
      ...PI_RUNTIME_MCP_SETTINGS,
    },
    mcpServers: mergePluginMcpServers(external.mcpServers, mcpServers),
  }, null, 2)}\n`
}

/** Runtime-neutral managed transport; custom runtimes adapt its configuration themselves. */
export function getPluginAgentManagedMcpServerConfigs(profile: string, runTokenFile: string): Record<string, Record<string, unknown>> {
  return Object.fromEntries(managedMcpServers().map(item => {
    const server = hermesMcpServerConfig(profile, item.name, item.toolset)
    return [item.name, { ...server, env: { ...server.env, HERMES_WEB_UI_RUN_TOKEN_FILE: runTokenFile } }]
  }))
}

export function getCodingAgentManagedMcpServerConfigs(
  id: CodingAgentId,
  profile = 'default',
  runTokenFile?: string,
): Record<string, Record<string, unknown>> {
  if (!['claude-code', 'codex', 'pi', 'grok', 'opencode', 'dsh', 'cursor', 'antigravity', 'qwen', 'kimi', 'codebuddy', 'qoder', 'copilot', 'zcode'].includes(id)) return {}
  if (id === 'zcode') return {}
  const disabledManaged = getDisabledManagedMcpServers(id, profile)
  return Object.fromEntries(managedMcpServers().map((item) => {
    const server = managedHermesMcpServerConfig(id, profile || 'default', item.name, item.toolset, runTokenFile)
    if (id === 'pi') {
      const requestTimeoutMs = (item.toolset === 'api' || item.toolset === 'plugins') ? 120_000 : item.toolset === 'use' ? 360_000 : 1_860_000
      // plan and use are always-on direct tools (use collapses all Studio
      // operations into one toolset meta-tool, so direct registration costs a
      // single tool). See piMcpConfig for the session-readability rationale.
      const directToolset = item.toolset === 'plan' || item.toolset === 'use'
      return [item.name, {
        ...server,
        lifecycle: directToolset ? 'eager' : 'lazy',
        directTools: directToolset,
        toolPrefix: directToolset ? 'server' : 'none',
        requestTimeoutMs,
        ...(disabledManaged.has(item.name) ? { enabled: false } : {}),
      }]
    }
    if (id === 'codex' || id === 'grok') {
      return [item.name, {
        ...server,
        startup_timeout_sec: 120,
        ...((item.toolset === 'use' || item.toolset === 'plan') ? { tool_timeout_sec: Math.max(360, Number(server.tool_timeout_sec) || 0) } : {}),
        ...(disabledManaged.has(item.name) ? { enabled: false } : {}),
      }]
    }
    if (id === 'opencode') {
      return [item.name, opencodeMcpServerConfig(server, !disabledManaged.has(item.name))]
    }
    return [item.name, {
      ...server,
      ...(disabledManaged.has(item.name) ? (id === 'antigravity' ? { disabled: true } : { enabled: false }) : {}),
    }]
  }))
}

function piManagedServerToolset(name: string, server: Record<string, unknown>): string {
  // Authoritative source is the injected env; fall back to the managed server
  // name suffix (ekko-studio-use -> use, ekko-studio-interaction -> plan).
  const env = (server.env && typeof server.env === 'object' ? server.env : {}) as Record<string, unknown>
  if (typeof env.HERMES_MCP_TOOLSET === 'string' && env.HERMES_MCP_TOOLSET) return env.HERMES_MCP_TOOLSET
  const bare = String(name).replace(/^mcp__/, '')
  const suffix = /-(api|plugins|browser|devices|use|interaction|plan)$/.exec(bare)?.[1]
  if (suffix) return suffix === 'interaction' ? 'plan' : suffix
  return ''
}

function piManagedServerIsDirectTool(name: string, server: Record<string, unknown>): boolean {
  // The use and plan toolsets collapse their operations into a single toolset
  // meta-tool, so they register as direct always-on tools. api/browser/devices
  // stay lazy to keep the tool surface small. Decided from the toolset, never
  // from the persisted lifecycle/directTools (those are what we are fixing).
  const toolset = piManagedServerToolset(name, server)
  return toolset === 'use' || toolset === 'plan'
}

function migratePiRuntimeMcpContent(content: string): string | null {
  try {
    const parsed = JSON.parse(content)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const servers = parsed.mcpServers
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return null
    const managedServers = Object.entries(servers)
      .filter(([name, server]) => HERMES_MCP_SERVER_NAMES.has(name) || isManagedHermesMcpServer(server))
    if (managedServers.length === 0) return null

    const settings = parsed.settings && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings)
      ? parsed.settings
      : {}
    parsed.settings = {
      ...settings,
      ...PI_RUNTIME_MCP_SETTINGS,
    }
    delete parsed.settings.freezeDirectTools

    for (const [name, server] of managedServers) {
      if (!server || typeof server !== 'object' || Array.isArray(server)) continue
      const managedServer = server as Record<string, unknown>
      if (piManagedServerIsDirectTool(name, managedServer)) {
        managedServer.lifecycle = 'eager'
        managedServer.directTools = true
        managedServer.toolPrefix = 'server'
      } else {
        managedServer.lifecycle = 'lazy'
        managedServer.directTools = false
        managedServer.toolPrefix = 'none'
      }
    }

    const migrated = `${JSON.stringify(parsed, null, 2)}\n`
    return migrated === content ? null : migrated
  } catch {
    return null
  }
}

/**
 * Upgrade persisted Pi runtime files created before MCP proxy mode became the
 * default. LazyCat app upgrades preserve /home, so old launchers may otherwise
 * keep registering every MCP tool directly until the user prepares a new run.
 */
export async function migratePersistedPiRuntimeMcpConfigs(): Promise<number> {
  const modelRoot = join(getWebUiHome(), CODING_AGENT_HOME_DIR, 'model')
  if (!existsSync(modelRoot)) return 0

  const candidates: string[] = []
  const directories = (path: string) => {
    try {
      return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory())
    } catch {
      return []
    }
  }

  for (const profile of directories(modelRoot)) {
    const profileRoot = join(modelRoot, profile.name)
    for (const provider of directories(profileRoot)) {
      const piRoot = join(profileRoot, provider.name, 'pi')
      if (!existsSync(piRoot)) continue
      candidates.push(join(piRoot, 'mcp.json'))
      for (const run of directories(join(piRoot, 'runs'))) {
        candidates.push(join(piRoot, 'runs', run.name, 'mcp.json'))
      }
      for (const room of directories(join(piRoot, 'group-chat'))) {
        for (const agent of directories(join(piRoot, 'group-chat', room.name))) {
          candidates.push(join(piRoot, 'group-chat', room.name, agent.name, 'mcp.json'))
        }
      }
    }
  }

  let migratedCount = 0
  for (const path of candidates) {
    const content = await safeReadFile(path)
    if (!content) continue
    const migrated = migratePiRuntimeMcpContent(content)
    if (!migrated) continue
    await writeFile(path, migrated, 'utf-8')
    migratedCount += 1
  }
  return migratedCount
}

function persistedPiRuntimeRoots(): string[] {
  const modelRoot = join(getWebUiHome(), CODING_AGENT_HOME_DIR, 'model')
  if (!existsSync(modelRoot)) return []
  const roots: string[] = []
  const directories = (path: string) => {
    try {
      return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory())
    } catch {
      return []
    }
  }

  for (const profile of directories(modelRoot)) {
    const profileRoot = join(modelRoot, profile.name)
    for (const provider of directories(profileRoot)) {
      const piRoot = join(profileRoot, provider.name, 'pi')
      if (!existsSync(piRoot)) continue
      roots.push(piRoot)
      for (const run of directories(join(piRoot, 'runs'))) {
        roots.push(join(piRoot, 'runs', run.name))
      }
      for (const room of directories(join(piRoot, 'group-chat'))) {
        for (const agent of directories(join(piRoot, 'group-chat', room.name))) {
          roots.push(join(piRoot, 'group-chat', room.name, agent.name))
        }
      }
    }
  }
  return roots
}

export async function restorePersistedPiProxyTargets(options: { acceptProfile?: (profile: string) => boolean; persistOnly?: boolean } = {}): Promise<number> {
  let restoredCount = 0
  for (const root of persistedPiRuntimeRoots()) {
    let savingCredential = false
    const targetPath = join(root, PI_PROXY_TARGET_FILE)
    let content = await safeReadFile(targetPath)
    if (!content) {
      const modelsContent = await safeReadFile(join(root, 'models.json'))
      if (!modelsContent) continue
      try {
        const models = JSON.parse(modelsContent)
        const providerConfig = models?.providers?.[PI_PROVIDER_ID]
        const proxyBaseUrl = String(providerConfig?.baseUrl || '').trim()
        const token = String(providerConfig?.apiKey || '').trim()
        const routeKey = proxyBaseUrl.match(/\/api\/codex-proxy\/([^/]+)\/v1\/?$/)?.[1] || ''
        if (!routeKey || !token) continue
        const keyParts = JSON.parse(Buffer.from(routeKey, 'base64url').toString('utf-8'))
        if (!Array.isArray(keyParts) || keyParts.length < 5) continue
        const [profile, provider, model, apiMode, baseUrl, agentSessionId = '', chatSessionId = ''] = keyParts.map(value => String(value || ''))
        if (options.acceptProfile && !options.acceptProfile(profile)) continue
        const resolved = await resolveStoredProviderLaunchInput({
          profile,
          provider,
          model,
          apiMode: normalizeLaunchApiMode(apiMode, 'chat_completions'),
          baseUrl,
          sessionId: chatSessionId,
        }, null)
        const apiKey = String(resolved.apiKey || '').trim()
        if (!apiKey || isRetiredProvider(provider)) continue
        content = await serializePiProxyTarget({
          profile,
          provider,
          model,
          apiMode,
          baseUrl,
          agentId: 'pi',
          agentSessionId,
          chatSessionId,
        }, apiKey, token)
        await atomicWritePrivateFile(targetPath, content)
      } catch {
        continue
      }
    }
    try {
      const persisted = JSON.parse(content)
      const input = persisted?.input
      const token = String(persisted?.token || '').trim()
      const legacyApiKey = String(input?.apiKey || '').trim()
      if (!input || typeof input !== 'object' || !token) continue
      const encryptedVersion = Number(persisted?.apiKeyEncrypted?.v || 0)
      const decrypted = legacyApiKey || await decryptPiProxyApiKey(persisted?.apiKeyEncrypted, input, token)
      if (decrypted === null) continue
      const apiKey = decrypted.trim()
      if (!String(input.profile || '').trim()
        || !String(input.provider || '').trim()
        || !String(input.model || '').trim()
        || !String(input.baseUrl || '').trim()
        || (!apiKey || isRetiredProvider(input.provider))) continue
      const restoredInput = { ...input, apiKey }
      delete restoredInput.apiKeyEncrypted
      if (options.acceptProfile && !options.acceptProfile(input.profile)) continue
      if (!options.persistOnly) registerCodexProxyTarget(restoredInput, { token })
      if (options.persistOnly) {
        savingCredential = true
        await saveModelTarget('codex_responses', input, token)
        savingCredential = false
      }
      if (legacyApiKey || encryptedVersion === 1) {
        const migratedInput = { ...input }
        delete migratedInput.apiKey
        await atomicWritePrivateFile(
          targetPath,
          await serializePiProxyTarget(migratedInput, apiKey, token),
        )
      }
      await chmod(targetPath, 0o600)
      restoredCount += 1
    } catch (error) {
      if (savingCredential) throw error
      // Ignore invalid or legacy files; preparing the launch rewrites them.
    }
  }
  return restoredCount
}

function persistedCodexProxyConfigs(): Array<{ agentId: 'codex' | 'grok'; path: string }> {
  const modelRoot = join(getWebUiHome(), CODING_AGENT_HOME_DIR, 'model')
  if (!existsSync(modelRoot)) return []
  const configs: Array<{ agentId: 'codex' | 'grok'; path: string }> = []
  const visit = (path: string, agentId: 'codex' | 'grok') => {
    let entries
    try {
      entries = readdirSync(path, { withFileTypes: true, encoding: 'utf8' })
    } catch {
      return
    }
    for (const entry of entries) {
      const child = join(path, entry.name)
      if (entry.isDirectory()) visit(child, agentId)
      else if (entry.isFile() && entry.name === 'config.toml') configs.push({ agentId, path: child })
    }
  }
  const directories = (path: string) => {
    try {
      return readdirSync(path, { withFileTypes: true, encoding: 'utf8' }).filter(entry => entry.isDirectory())
    } catch {
      return []
    }
  }
  for (const profile of directories(modelRoot)) {
    for (const provider of directories(join(modelRoot, profile.name))) {
      for (const agentId of ['codex', 'grok'] as const) {
        const agentRoot = join(modelRoot, profile.name, provider.name, agentId)
        if (existsSync(agentRoot)) visit(agentRoot, agentId)
      }
    }
  }
  return configs
}

function tomlSectionString(content: string, sectionName: string, key: string): string {
  let section = ''
  for (const line of content.split(/\r?\n/)) {
    const header = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/)
    if (header) {
      section = header[1].trim()
      continue
    }
    if (section !== sectionName) continue
    const assignment = line.match(/^\s*([A-Za-z0-9_.-]+)\s*=\s*(\"(?:[^\"\\]|\\.)*\")\s*(?:#.*)?$/)
    if (assignment?.[1] !== key) continue
    try {
      return JSON.parse(assignment[2])
    } catch {
      return ''
    }
  }
  return ''
}

export async function restorePersistedCodexProxyTargets(options: { acceptProfile?: (profile: string) => boolean; persistOnly?: boolean } = {}): Promise<number> {
  let restoredCount = 0
  const restoredRouteKeys = new Set<string>()
  for (const config of persistedCodexProxyConfigs()) {
    let savingCredential = false
    const content = await safeReadFile(config.path)
    if (!content) continue
    const proxyBaseUrl = tomlSectionString(content, 'model_providers.custom', 'base_url')
    const token = tomlSectionString(content, 'model_providers.custom', 'experimental_bearer_token')
    const routeKey = proxyBaseUrl.match(/\/api\/codex-proxy\/([^/]+)\/v1\/?$/)?.[1] || ''
    if (!routeKey || !token || restoredRouteKeys.has(routeKey)) continue
    try {
      const keyParts = JSON.parse(Buffer.from(routeKey, 'base64url').toString('utf-8'))
      if (!Array.isArray(keyParts) || keyParts.length < 5) continue
      const [profile, provider, model, apiMode, baseUrl, agentSessionId = '', chatSessionId = ''] =
        keyParts.map(value => String(value || ''))
      if (options.acceptProfile && !options.acceptProfile(profile)) continue
      const resolved = await resolveStoredProviderLaunchInput({
        mode: 'scoped',
        profile,
        provider,
        model,
        apiMode: normalizeLaunchApiMode(apiMode, 'chat_completions'),
        baseUrl,
        sessionId: chatSessionId,
      }, null)
      const apiKey = String(resolved.apiKey || '').trim()
      if (!profile || !provider || !model || !baseUrl || (!apiKey || isRetiredProvider(provider))) continue
      const restoredInput = {
        profile,
        provider,
        model,
        baseUrl,
        apiKey,
        apiMode: normalizeLaunchApiMode(apiMode, 'chat_completions'),
        agentId: config.agentId,
        agentSessionId,
        chatSessionId,
      }
      if (options.persistOnly) {
        savingCredential = true
        await saveModelTarget('codex_responses', restoredInput, token)
        savingCredential = false
      }
      else registerCodexProxyTarget(restoredInput, { token })
      restoredRouteKeys.add(routeKey)
      restoredCount += 1
    } catch (error) {
      if (savingCredential) throw error
      // Ignore stale or invalid runtime configs; preparing the next launch rewrites them.
    }
  }
  return restoredCount
}

function piModelsConfig(input: {
  baseUrl: string
  apiKey: string
  apiMode: ApiMode
  model: string
  profile: string
  provider: string
  reasoningEffort?: string
}): string {
  const capabilities = getModelRuntimeCapabilities(input)
  const reasoning = piModelSupportsThinking(capabilities.reasoning, input.reasoningEffort)
  return `${JSON.stringify({
    providers: {
      [PI_PROVIDER_ID]: {
        baseUrl: input.baseUrl,
        apiKey: input.apiKey,
        // The local Codex proxy exposes a Responses endpoint and performs the
        // selected upstream Chat Completions / Responses / Anthropic adaptation.
        api: 'openai-responses',
        models: [{
          id: input.model,
          name: displayNameForModel(input.model),
          reasoning,
          ...(reasoning ? { thinkingLevelMap: PI_EXTENDED_THINKING_LEVEL_MAP } : {}),
          input: capabilities.input,
          contextWindow: capabilities.contextWindow,
          maxTokens: capabilities.outputLimit,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }],
      },
    },
  }, null, 2)}\n`
}

function piLiveConfigDefault(key: string, _profile: string): string | null {
  if (key === 'settings') return piSettingsConfig()
  if (key === 'mcp') return piUserMcpConfig()
  return null
}

async function ensurePiScopedBaseConfigFiles(scope: Required<CodingAgentConfigScope>): Promise<void> {
  const rootDir = getScopedConfigRoot('pi', scope)
  await mkdir(rootDir, { recursive: true })

  for (const definition of CONFIG_FILE_DEFINITIONS.pi) {
    const content = piLiveConfigDefault(definition.key, scope.profile)
    if (content == null) continue
    const absolutePath = join(rootDir, definition.scopedPath)
    if (existsSync(absolutePath)) continue
    await writeFile(absolutePath, content, { encoding: 'utf-8', flag: 'wx' }).catch((err: any) => {
      if (err?.code !== 'EEXIST') throw err
    })
  }
}

function ensureOpenCodeScopedBaseConfigFiles(scope: Required<CodingAgentConfigScope>, systemPrompt: string, workspaceDir = resolveLaunchWorkspaceRoot(scope, null)) {
  return prepareOpenCodeBaseConfig({
    rootDir: getScopedConfigRoot('opencode', scope),
    sourceHome: dirname(getLiveConfigFileDefinition('opencode', 'config')?.absolutePath || ''),
    profile: scope.profile, systemPrompt, workspaceDir, writeLauncherScript, opencodeRuntimeConfig,
  })
}

function buildLaunchShellCommand(input: {
  workspaceDir: string
  env: Record<string, string>
  command: string
  args: string[]
}): string {
  if (process.platform === 'win32') {
    const envAssignments = Object.entries(input.env)
      .map(([key, value]) => `$env:${key} = ${powerShellQuote(value)}`)
    return [
      `Set-Location -LiteralPath ${powerShellQuote(input.workspaceDir)}`,
      ...envAssignments,
      `& ${powerShellQuote(input.command)} ${input.args.map(powerShellQuote).join(' ')}`.trim(),
    ].join('; ')
  }

  const envPrefix = Object.entries(input.env).map(([key, value]) => `${key}=${shellQuote(value)}`).join(' ')
  const runCommand = [
    envPrefix,
    shellQuote(input.command),
    ...input.args.map(shellQuote),
  ].filter(Boolean).join(' ')
  return `cd ${shellQuote(input.workspaceDir)} && ${runCommand}`
}

function buildPosixLauncherScript(input: {
  workspaceDir: string
  env: Record<string, string>
  command: string
  args: string[]
}): string {
  const exports = Object.entries(input.env)
    .map(([key, value]) => `export ${key}=${shellQuote(value)}`)
  const command = [
    shellQuote(input.command),
    ...input.args.map(shellQuote),
  ].join(' ')
  return [
    '#!/usr/bin/env bash',
    'set -e',
    `cd ${shellQuote(input.workspaceDir)}`,
    ...exports,
    `exec ${command}`,
    '',
  ].join('\n')
}

function buildPowerShellLauncherScript(input: {
  workspaceDir: string
  env: Record<string, string>
  command: string
  args: string[]
}): string {
  const envAssignments = Object.entries(input.env)
    .map(([key, value]) => `$env:${key} = ${powerShellQuote(value)}`)
  const command = [
    `& ${powerShellQuote(input.command)}`,
    ...input.args.map(powerShellQuote),
  ].join(' ')
  return [
    '$ErrorActionPreference = "Stop"',
    `Set-Location -LiteralPath ${powerShellQuote(input.workspaceDir)}`,
    ...envAssignments,
    command,
    'exit $LASTEXITCODE',
    '',
  ].join('\r\n')
}

async function writeLauncherScript(input: {
  rootDir: string
  workspaceDir: string
  env: Record<string, string>
  command: string
  args: string[]
}): Promise<string> {
  const isWindows = process.platform === 'win32'
  const launcherPath = join(input.rootDir, isWindows ? WINDOWS_LAUNCHER_FILE : POSIX_LAUNCHER_FILE)
  await writeFile(
    launcherPath,
    isWindows ? buildPowerShellLauncherScript(input) : buildPosixLauncherScript(input),
    'utf-8',
  )
  if (!isWindows) await chmod(launcherPath, 0o700)
  return launcherPath
}

function buildLauncherShellCommand(workspaceDir: string, launcherPath: string): string {
  return process.platform === 'win32'
    ? buildLaunchShellCommand({
        workspaceDir,
        env: {},
        command: 'powershell.exe',
        args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', launcherPath],
      })
    : buildLaunchShellCommand({
        workspaceDir,
        env: {},
        command: launcherPath,
        args: [],
      })
}

function appleScriptString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

async function commandExists(command: string): Promise<boolean> {
  try {
    await execFileAsync(process.platform === 'win32' ? 'where' : 'which', [command], {
      encoding: 'utf-8',
      timeout: 3000,
      windowsHide: true,
    })
    return true
  } catch {
    return false
  }
}

function isDockerRuntime(): boolean {
  return existsSync('/.dockerenv') || process.env.container === 'docker'
}

async function openNativeTerminal(shellCommand: string): Promise<string> {
  if (process.platform === 'win32') {
    const escapedCommand = shellCommand.replace(/"/g, '""').replace(/\$/g, '`$')
    await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-Command',
      `Start-Process -FilePath powershell.exe -ArgumentList @('-NoExit', '-Command', "${escapedCommand}")`,
    ], {
      encoding: 'utf-8',
      timeout: 8000,
      windowsHide: true,
    })
    return 'PowerShell'
  }

  if (process.platform === 'darwin') {
    await execFileAsync('osascript', [
      '-e',
      `tell application "Terminal" to do script ${appleScriptString(shellCommand)}`,
      '-e',
      'tell application "Terminal" to activate',
    ], {
      encoding: 'utf-8',
      timeout: 8000,
      windowsHide: true,
    })
    return 'Terminal.app'
  }

  if (process.platform === 'linux') {
    if (isDockerRuntime()) {
      const err = new Error('Native terminal is not available inside Docker')
      ;(err as any).status = 400
      throw err
    }
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      const err = new Error('Native terminal requires a Linux desktop session')
      ;(err as any).status = 400
      throw err
    }

    const candidates: Array<{ command: string; args: string[] }> = [
      { command: 'xdg-terminal-exec', args: ['bash', '-lc', shellCommand] },
      { command: 'gnome-terminal', args: ['--', 'bash', '-lc', shellCommand] },
      { command: 'konsole', args: ['-e', 'bash', '-lc', shellCommand] },
      { command: 'xfce4-terminal', args: ['--command', `bash -lc ${shellQuote(shellCommand)}`] },
      { command: 'kitty', args: ['bash', '-lc', shellCommand] },
      { command: 'alacritty', args: ['-e', 'bash', '-lc', shellCommand] },
      { command: 'xterm', args: ['-e', 'bash', '-lc', shellCommand] },
    ]

    const errors: string[] = []
    for (const candidate of candidates) {
      if (!(await commandExists(candidate.command))) continue
      try {
        await execFileAsync(candidate.command, candidate.args, {
          encoding: 'utf-8',
          timeout: 8000,
          windowsHide: true,
        })
        return candidate.command
      } catch (err: any) {
        errors.push(`${candidate.command}: ${normalizeError(err)}`)
      }
    }

    const err = new Error(errors[0] || 'No supported Linux terminal command was found')
    ;(err as any).status = 400
    throw err
  }

  const err = new Error('Native terminal launch is not supported on this platform')
  ;(err as any).status = 400
  throw err
}

function getLiveConfigFileDefinition(id: string, key: string): CodingAgentConfigFileDefinition | null {
  const tool = getCodingAgentDefinition(id)
  if (!tool) return null
  const definition = CONFIG_FILE_DEFINITIONS[tool.id].find(file => file.key === key)
  if (!definition) return null
  return {
    key: definition.key,
    path: definition.path,
    language: definition.language,
    absolutePath: isNativeCodingAgent(id) && key === 'mcp' ? join(getWebUiHome(), 'coding-agent', 'native', id, 'mcp.json') : id === 'cursor' && key === 'settings' ? cursorSettingsPath(getGlobalConfigHome()) : expandHomePath(definition.path),
  }
}

function getScopedConfigFileDefinition(
  id: string,
  key: string,
  scopeInput: CodingAgentConfigScope = {},
  rootDirOverride?: string,
): (CodingAgentConfigFileDefinition & Required<CodingAgentConfigScope> & { rootDir: string }) | null {
  const tool = getCodingAgentDefinition(id)
  if (!tool) return null
  const definition = CONFIG_FILE_DEFINITIONS[tool.id].find(file => file.key === key)
  if (!definition) return null
  const scope = normalizeConfigScope(scopeInput)
  const rootDir = rootDirOverride || getScopedConfigRoot(tool.id, scope)
  return {
    key: definition.key,
    path: definition.path,
    language: definition.language,
    ...scope,
    rootDir,
    absolutePath: join(rootDir, definition.scopedPath),
  }
}

function getCurrentNodeEnv(): NodeJS.ProcessEnv {
  const pathDelimiter = process.platform === 'win32' ? ';' : delimiter
  return {
    ...process.env,
    PATH: [getNodeBinDir(), getNvmNodeBinPaths(), process.env.PATH].filter(Boolean).join(pathDelimiter),
    npm_node_execpath: process.execPath,
  }
}

async function npmExecution(args: string[], env: NodeJS.ProcessEnv): Promise<CommandExecution> {
  const bundledNpmCli = getNpmCliPath()
  if (bundledNpmCli) return { command: process.execPath, args: [bundledNpmCli, ...args] }

  let npmBin: string | null = null
  for (const command of [...new Set([getNpmBin(), 'npm'])]) {
    const paths = await findCommandPaths(command, env)
    if (paths[0]) {
      npmBin = paths[0]
      break
    }
  }
  if (!npmBin) throw nodeEnvironmentMissingError()

  const npmCli = npmCliFromNpmBin(npmBin)
  if (npmCli) return { command: npmCli.node, args: [npmCli.npmCli, ...args] }

  let nodeBin: string | null = null
  for (const command of [...new Set([process.platform === 'win32' ? 'node.exe' : 'node', 'node'])]) {
    const paths = await findCommandPaths(command, env)
    if (paths[0]) {
      nodeBin = paths[0]
      break
    }
  }
  if (!nodeBin) throw nodeEnvironmentMissingError()

  return commandExecution(npmBin, args)
}

let npmInvocationCount = 0

function codingAgentUsesNpm(id: CodingAgentId): boolean {
  return Boolean(getCodingAgentDefinition(id)?.packageName) && id !== 'cursor' && id !== 'antigravity'
}

export function getCodingAgentNpmInvocationCount(): number {
  return npmInvocationCount
}

export function resetCodingAgentNpmInvocationCount(): void {
  npmInvocationCount = 0
}

async function runNpm(args: string[], options: { timeout?: number; env?: NodeJS.ProcessEnv } = {}) {
  if (args.includes('install') || args.includes('uninstall') || args.includes('view')) {
    npmInvocationCount += 1
  }
  const env = {
    ...getCurrentNodeEnv(),
    ...options.env,
  }
  const execution = await npmExecution(args, env)
  return execFileAsync(execution.command, execution.args, {
    encoding: 'utf-8',
    timeout: options.timeout,
    windowsHide: true,
    windowsVerbatimArguments: execution.windowsVerbatimArguments,
    maxBuffer: 10 * 1024 * 1024,
    env,
  })
}

function normalizeError(err: any): string {
  if (isNodeEnvironmentMissingError(err)) return nodeEnvironmentMissingError().message
  const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : ''
  const stdout = typeof err?.stdout === 'string' ? err.stdout.trim() : ''
  const message = stderr || stdout || err?.message || String(err)
  return message.split(/\r?\n/).filter(Boolean).slice(0, 4).join('\n')
}

function normalizeErrorCode(err: any): string | undefined {
  return isNodeEnvironmentMissingError(err) ? NODE_ENVIRONMENT_MISSING_CODE
    : err?.code === 'coding_agent_environment_unavailable' || String(err?.code || '').startsWith('DSH_') ? err.code : undefined
}

async function findCommandPaths(command: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  if (process.platform === 'win32') {
    const envValue = (name: string): string => {
      if (typeof env[name] === 'string') return env[name]
      const entry = Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase())
      return typeof entry?.[1] === 'string' ? entry[1] : ''
    }
    const normalizedCommand = normalizeWindowsCommandPath(command)
    if (win32Path.isAbsolute(normalizedCommand) || /[\\/]/.test(normalizedCommand)) {
      return existsSync(normalizedCommand) ? [normalizedCommand] : []
    }

    const extensions = win32Path.extname(normalizedCommand)
      ? ['']
      : (envValue('PATHEXT') || '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .map(extension => extension.trim())
          .filter(Boolean)
    const paths: string[] = []
    const seen = new Set<string>()
    for (const rawDirectory of envValue('PATH').split(';')) {
      const directory = rawDirectory.trim().replace(/^"(.*)"$/, '$1')
      if (!directory) continue
      for (const extension of extensions) {
        const candidate = win32Path.join(directory, `${normalizedCommand}${extension}`)
        const key = candidate.toLowerCase()
        if (seen.has(key) || !existsSync(candidate)) continue
        seen.add(key)
        paths.push(candidate)
      }
    }
    if (paths.length > 0) return paths

    // Keep the legacy fallback for environments where PATH entries cannot be
    // inspected directly (for example, mocked or virtual command shims). Real
    // files found above never pass through the console code-page decoding path.
    try {
      const { stdout } = await execFileAsync('where', [command], {
        encoding: 'utf-8',
        timeout: 5000,
        windowsHide: true,
        env,
      })
      return stdout.split(/\r?\n/).map(line => normalizeWindowsCommandPath(line.trim())).filter(Boolean)
    } catch {
      return []
    }
  }

  try {
    const { stdout } = await execFileAsync('which', ['-a', command], {
      encoding: 'utf-8',
      timeout: 5000,
      windowsHide: true,
      env,
    })
    return stdout.split(/\r?\n/).map(line => normalizeWindowsCommandPath(line.trim())).filter(Boolean)
  } catch {
    return []
  }
}

async function resolveCommandForExecution(command: string, env: NodeJS.ProcessEnv): Promise<string> {
  if (process.platform !== 'win32') return command
  const paths = await findCommandPaths(command, env)
  // On Windows, prioritize paths with .cmd or .bat extensions since where may return
  // both the unix-style script (without extension) and the Windows shim (.cmd)
  const windowsPath = paths.find(path => windowsCommandNeedsShell(path))
  return windowsPath || paths[0] || command
}

const dshInstall = new DshManagedInstall(join(getWebUiHome(), 'coding-agents/dsh/installations'))
const dshHost = createDshHost({ commandEnv, findCommandPaths, resolveCommandForExecution, commandExecution, getSourceHome: () => join(getGlobalConfigHome(), '.dsh') })
export const getNativeDshPluginInventory = dshHost.getNativeDshPluginInventory
export const dshPluginUi = dshHost.ui
export const dshAgentPresets = dshHost.presets
export const changeDshWebPlugins = dshHost.changePlugins

function packageParts(packageName: string): string[] {
  return packageName.split('/').filter(Boolean)
}

function getPrefixFromPackagePath(path: string, packageName: string): string | null {
  const normalized = path.replace(/\\/g, '/')
  const parts = normalized.split('/').filter(Boolean)
  const nodeModulesIndex = parts.lastIndexOf('node_modules')
  const packageNameParts = packageParts(packageName)

  if (nodeModulesIndex <= 0) return null
  for (let i = 0; i < packageNameParts.length; i += 1) {
    if (parts[nodeModulesIndex + 1 + i] !== packageNameParts[i]) return null
  }

  const libIndex = nodeModulesIndex - 1
  if (parts[libIndex] !== 'lib') return null
  const prefixParts = parts.slice(0, libIndex)
  if (prefixParts.length === 0) return process.platform === 'win32' ? null : '/'
  return `${normalized.startsWith('/') ? '/' : ''}${prefixParts.join('/')}`
}

async function getCommandPackagePrefixes(definition: CodingAgentDefinition, env: NodeJS.ProcessEnv): Promise<string[]> {
  const commandPaths = await findCommandPaths(definition.command, env)
  const prefixes = new Set<string>()

  for (const commandPath of commandPaths) {
    const candidates = [commandPath]
    try {
      candidates.push(realpathSync(commandPath))
    } catch {
      // Keep the unresolved command path as the fallback candidate.
    }

    for (const candidate of candidates) {
      const prefix = getPrefixFromPackagePath(candidate, definition.packageName)
      if (prefix) prefixes.add(prefix)
    }
  }
  return [...prefixes]
}

function extractVersion(raw: string): string {
  const trimmed = raw.trim()
  return trimmed.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/)?.[0] || trimmed.split(/\s+/)[0] || ''
}

async function getGlobalNpmBin(): Promise<string | null> {
  if (typeof cachedGlobalNpmBin !== 'undefined') return cachedGlobalNpmBin
  try {
    const { stdout } = await runNpm(['prefix', '-g'], { timeout: 5000 })
    const prefix = stdout.trim()
    cachedGlobalNpmBin = prefix ? (process.platform === 'win32' ? prefix : join(prefix, 'bin')) : null
  } catch {
    cachedGlobalNpmBin = null
  }
  return cachedGlobalNpmBin
}

async function commandEnv(): Promise<NodeJS.ProcessEnv> {
  const env = getCurrentNodeEnv()
  const npmBin = await getGlobalNpmBin()
  const loginShellPath = await getLoginShellPath()
  prependPathEntries(env, [
    npmBin,
    ...(loginShellPath ? loginShellPath.split(':') : []),
    ...getDesktopCommonBinPaths(),
  ])
  prioritizeManagedNpmBin(env, npmBin)
  const dsh = await dshInstall.info().catch(() => undefined)
  if (dsh?.command) prioritizeManagedNpmBin(env, dirname(dsh.command))
  return env
}

async function nativeAgentEnvironment(id: Parameters<typeof checkNativeCodingAgentEnvironment>[0], env: NodeJS.ProcessEnv) {
  return checkNativeCodingAgentEnvironment(id, {
    platform: process.platform, arch: process.arch, env, exists: existsSync, findCommandPaths,
    output: async (command, args) => {
      const execution = commandExecution(command, args)
      const { stdout } = await execFileAsync(execution.command, execution.args, {
        env, encoding: 'utf-8', timeout: 5000, windowsHide: true,
        windowsVerbatimArguments: execution.windowsVerbatimArguments,
      })
      return stdout
    },
  })
}

async function resolveNativeCommand(definition: CodingAgentDefinition, env: NodeJS.ProcessEnv) {
  if (definition.id === 'zcode') {
    const resolved = await resolveZcodeCommand([], env, findCommandPaths)
    return resolved.path === 'zcode' ? null : resolved
  }
  const paths = await findCommandPaths(definition.command, env)
  if (!paths.length) return null
  const command = process.platform === 'win32'
    ? paths.find(windowsCommandNeedsShell) || paths[0]
    : paths[0]
  const nativeEnv = isNativeCodingAgent(definition.id) ? await nativeAgentEnvironment(definition.id, env) : {}
  return { command, env: nativeEnv }
}

export const getCodingAgentModels = createCodingAgentModelDiscovery({
  definitions: TOOL_DEFINITIONS, commandEnv, commandExecution,
  home: getCodingAgentGlobalHome, dataHome: getWebUiHome,
  resolveCommand: resolveNativeCommand,
})

export async function codingAgentAccountEnvironment() {
  return { ...await commandEnv(), HOME: getCodingAgentGlobalHome() }
}

export async function resolveCodingAgentAccountOptions(id: CodingAgentId, env: NodeJS.ProcessEnv) {
  const definition = getCodingAgentDefinition(id)
  if (definition && id === 'antigravity') {
    // Resolve once, only when session selection or native renewal needs the CLI.
    const resolveCli = async () => {
      const resolved = await resolveNativeCommand(definition, env)
      if (!resolved) return
      const version = extractVersion(await readCliVersion(resolved.command, env))
      if (!/^\d+\.\d+\.\d+/.test(version)) return
      return { command: resolved.command, version }
    }
    let pending: ReturnType<typeof resolveCli> | undefined
    const cli = () => pending ??= resolveCli()
    return {
      env,
      antigravityUnifiedDefault: async () => {
        const resolved = await cli()
        return resolved && versionGte(resolved.version, '1.5.30', true)
      },
      antigravityUsage: async (): Promise<AntigravityUsage> => {
        const resolved = await cli()
        if (!resolved || !versionGte(resolved.version, '1.5.22', true)) return { state: 'unavailable' }
        return readAntigravityUsage(resolved.command, env, versionGte(resolved.version, '1.5.28', true))
      },
    }
  }
  if (!definition || !['claude-code', 'copilot', 'cursor', 'grok', 'kimi', 'qoder', 'codebuddy'].includes(id)) return { env }
  const resolved = await resolveNativeCommand(definition, env).catch(() => null)
  const unifiedCursor = id === 'cursor' && resolved && isGrokBuildCli(await readCliVersion(resolved.command, env).catch(() => ''))
  return { command: resolved?.command, env: { ...env, ...resolved?.env }, ...(unifiedCursor ? { cursorCli: 'grok-build' as const } : {}) }
}

export function getCodingAgentDefinitions(): CodingAgentDefinition[] {
  return TOOL_DEFINITIONS.map(tool => ({ ...tool }))
}

export function getCodingAgentDefinition(id: string): CodingAgentDefinition | null {
  return TOOL_DEFINITIONS.find(tool => tool.id === id) || null
}

export function withCodingAgentRegistry(id: CodingAgentId, args: string[]): string[] {
  // DSH's native dependencies share a process-wide FFI type registry; duplicate
  // copies can crash plugin startup after an otherwise successful npm update.
  const installOptions = id === 'dsh' && args[0] === 'install' ? ['--prefer-dedupe'] : []
  return id === 'codex' || id === 'grok' || id === 'opencode' || id === 'dsh'
    ? [...args, ...installOptions, `--registry=${OFFICIAL_NPM_REGISTRY}`]
    : [...args]
}

export function piMcpAdapterInstallArgs(adapterRoot: string): string[] {
  return ['install', '--prefix', adapterRoot, PI_MCP_ADAPTER_PACKAGE]
}

export function getCodingAgentConfigFileDefinitions(id: string): CodingAgentConfigFileDefinition[] {
  const tool = getCodingAgentDefinition(id)
  if (!tool) return []
  return CONFIG_FILE_DEFINITIONS[tool.id].map(file => ({
    key: file.key,
    path: file.path,
    language: file.language,
    absolutePath: isNativeCodingAgent(id) && file.key === 'mcp' ? join(getWebUiHome(), 'coding-agent', 'native', id, 'mcp.json') : id === 'cursor' && file.key === 'settings' ? cursorSettingsPath(getGlobalConfigHome()) : expandHomePath(file.path),
  }))
}

async function readCliVersion(command: string, env: NodeJS.ProcessEnv, args = ['--version']): Promise<string> {
  const execution = commandExecution(command, args)
  const { stdout, stderr } = await execFileAsync(execution.command, execution.args, {
    encoding: 'utf-8', timeout: 8000, windowsHide: true,
    windowsVerbatimArguments: execution.windowsVerbatimArguments, env,
  })
  return [stdout, stderr].filter(Boolean).join('\n').trim()
}

export async function getCodingAgentStatus(definition: CodingAgentDefinition): Promise<CodingAgentToolStatus> {
  let resolvedCommand = ''
  const compatibility = definition.id === 'dsh' ? await dshInstall.info().catch(() => undefined) : undefined
  try {
    const env = await commandEnv()
    let environmentError: string | undefined
    if (isNativeCodingAgent(definition.id)) {
      try { Object.assign(env, await nativeAgentEnvironment(definition.id, env)) }
      catch (error) { environmentError = normalizeError(error) }
    }
    const zcode = definition.id === 'zcode' ? await resolveZcodeCommand(['--version'], env, findCommandPaths) : undefined
    resolvedCommand = zcode?.path || (definition.id === 'dsh' && process.platform !== 'win32'
      ? (await findCommandPaths('dsh', env))[0] || definition.command
      : await resolveCommandForExecution(definition.command, env))
    const rawVersion = await readCliVersion(zcode?.command || resolvedCommand, { ...env, ...zcode?.env }, zcode?.args)
    if (definition.id === 'pi' && !existsSync(getPiMcpAdapterEntry())) {
      const userProvidesAdapter = userSettingsProvidesPiMcpAdapter(await readPiSettings())
      if (!userProvidesAdapter) {
        const status: CodingAgentToolStatus = {
          ...definition,
          installed: false,
          version: extractVersion(rawVersion),
          rawVersion,
          source: 'user-cli',
          path: resolvedCommand,
          error: 'Pi MCP Adapter is not installed',
        }
        recordCodingAgentStatus(status)
        return status
      }
    }
    const status: CodingAgentToolStatus = {
      ...definition,
      installed: true,
      version: extractVersion(rawVersion),
      rawVersion,
      source: 'user-cli',
      path: resolvedCommand,
      ...(compatibility ? { compatibility } : {}),
      ...(environmentError ? { error: environmentError } : {}),
    }
    recordCodingAgentStatus(status)
    return status
  } catch (err: any) {
    const commandLocated = resolvedCommand !== definition.command || existsSync(resolvedCommand)
    const status: CodingAgentToolStatus = {
      ...definition,
      installed: false,
      version: '',
      rawVersion: '',
      source: commandLocated ? 'user-cli' : 'not-installed',
      path: commandLocated ? resolvedCommand : '',
      error: normalizeError(err),
      ...(compatibility ? { compatibility } : {}),
    }
    recordCodingAgentStatus(status)
    return status
  }
}

function recordCodingAgentStatus(status: CodingAgentToolStatus): void {
  updateAgentStatus(status.id, {
    name: status.name,
    provider: status.provider,
    kind: 'coding-agent',
    installed: status.installed,
    version: status.version,
    source: status.source,
    path: status.path,
    error: status.error || '',
    compatibility: status.compatibility,
    installations: [],
  })
}

export async function getCodingAgentsStatus(): Promise<CodingAgentsStatus> {
  return {
    tools: await Promise.all(TOOL_DEFINITIONS.map(tool => getCodingAgentStatus(tool))),
  }
}

export interface CodingAgentUpdateResult {
  success: boolean
  tool: CodingAgentToolStatus
  latestVersion: string
  updateAvailable: boolean
  message?: string
}

export function versionGte(a: string, b: string, includePrerelease = false): boolean {
  const x = String(a).match(/\d+(?:\.\d+){0,2}/)
  const y = String(b).match(/\d+(?:\.\d+){0,2}/)
  if (!x || !y) return String(a) === String(b)
  const p = x[0].split('.').map(Number)
  const q = y[0].split('.').map(Number)
  for (let i = 0; i < 3; i += 1) {
    const u = p[i] || 0
    const v = q[i] || 0
    if (u !== v) return u > v
  }
  if (includePrerelease) {
    const prerelease = (version: string) => version.match(/\d+(?:\.\d+){0,2}-([0-9A-Za-z.-]+)/)?.[1].split('.')
    const left = prerelease(a)
    const right = prerelease(b)
    if (!left || !right) return !left
    for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
      if (left[i] === right[i]) continue
      if (left[i] === undefined || right[i] === undefined) return right[i] === undefined
      const ln = /^\d+$/.test(left[i])
      const rn = /^\d+$/.test(right[i])
      if (ln !== rn) return !ln
      return ln ? Number(left[i]) > Number(right[i]) : left[i] > right[i]
    }
  }
  return true
}

export function codexToolSearchConfig(version: string): { toolSearch: boolean; alwaysDefer: boolean } {
  if (!String(version || '').trim()) {
    // Keep the pre-gating behavior when the CLI version cannot be resolved.
    return { toolSearch: true, alwaysDefer: true }
  }
  const toolSearch = versionGte(version, CODEX_TOOL_SEARCH_MIN_VERSION)
  return {
    toolSearch,
    alwaysDefer: toolSearch && !versionGte(version, CODEX_TOOL_SEARCH_ALWAYS_DEFER_REMOVED_VERSION),
  }
}

async function resolveCodexToolSearchConfig(): Promise<{ toolSearch: boolean; alwaysDefer: boolean }> {
  if (process.env.VITEST) return { toolSearch: true, alwaysDefer: true }
  if (cachedCodexVersion && Date.now() - cachedCodexVersion.checkedAt < CODEX_VERSION_CACHE_TTL_MS) {
    return codexToolSearchConfig(cachedCodexVersion.version)
  }
  const definition = getCodingAgentDefinition('codex')
  if (!definition) return { toolSearch: true, alwaysDefer: true }
  const status = await getCodingAgentStatus(definition)
  cachedCodexVersion = { version: status.version, checkedAt: Date.now() }
  return codexToolSearchConfig(status.version)
}

const CURSOR_CLI_INSTALL_URL = 'https://cursor.com/install'

export async function checkUpdateAgent(id: string): Promise<CodingAgentUpdateResult> {
  const tool = getCodingAgentDefinition(id)
  if (!tool) {
    const err = new Error('Unknown coding agent')
    ;(err as any).status = 400
    throw err
  }
  if (!codingAgentUsesNpm(tool.id)) {
    const status = await getCodingAgentStatus(tool)
    return {
      success: false,
      tool: status,
      latestVersion: '',
      updateAvailable: false,
      message: `${tool.name} CLI updates are not managed by Studio. Use ${NATIVE_CODING_AGENTS.find(agent => agent.id === tool.id)?.docsUrl || (tool.id === 'antigravity' ? ANTIGRAVITY_INSTALL_URL : CURSOR_CLI_INSTALL_URL)}`,
    }
  }
  try {
    const env = await commandEnv()
    const { stdout } = await runNpm(
      withCodingAgentRegistry(tool.id, ['view', tool.packageName, 'version']),
      { timeout: 15_000, env },
    )
    const latestVersion = id === 'dsh' ? (await dshInstall.info()).pinnedVersion || stdout.trim() : stdout.trim()
    const status = await getCodingAgentStatus(tool)
    const updateAvailable = !!latestVersion && status.installed && !versionGte(status.version, latestVersion, id === 'dsh')
    return { success: true, tool: status, latestVersion, updateAvailable }
  } catch (err: any) {
    const status = await getCodingAgentStatus(tool)
    return { success: false, tool: status, latestVersion: '', updateAvailable: false, message: normalizeError(err) }
  }
}

export interface CodingAgentInstallOptions { version?: string; rollback?: boolean }

export async function installCodingAgent(id: string, options: CodingAgentInstallOptions = {}): Promise<CodingAgentMutationResult> {
  const tool = getCodingAgentDefinition(id)
  if (!tool) {
    const err = new Error('Unknown coding agent')
    ;(err as any).status = 400
    throw err
  }
  if (tool.id === 'dsh') validateDshInstallOptions(options)
  else {
    if (options.rollback !== undefined) throw Object.assign(new Error('Rollback is available for DSH only'), { status: 400 })
    if (options.version !== undefined) {
      if (!codingAgentUsesNpm(tool.id)) throw Object.assign(new Error('Version selection requires an npm-managed coding agent'), { status: 400 })
      if (typeof options.version !== 'string' || (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(options.version) && options.version !== 'latest')) {
        throw Object.assign(new Error('Version must be an exact npm version or latest'), { status: 400 })
      }
    }
  }
  if (installingTools.has(tool.id) || deletingTools.has(tool.id)) {
    const err = new Error('Install is already running')
    ;(err as any).status = 409
    throw err
  }

  installingTools.add(tool.id)
  try {
    if (isNativeCodingAgent(tool.id)) checkNativeCodingAgentPlatform(tool.id)
    if (codingAgentUsesNpm(tool.id)) {
      const env = await commandEnv()
      if (tool.id === 'dsh') {
        await dshHost.management.close()
        await dshInstall.install(options, {
          resolveVersion: async spec => (await runNpm(withCodingAgentRegistry('dsh', ['view', `${tool.packageName}@${spec}`, 'version']), { env, timeout: 15_000 })).stdout.trim(),
          install: async (prefix, version) => { await runNpm(withCodingAgentRegistry('dsh', ['install', '-g', '--prefix', prefix, `${tool.packageName}@${version}`]), { env, timeout: 10 * 60_000 }) },
          preflight: command => preflightDsh(command, join(dshInstall.root, 'scratch'), { env, commandExecution, sourceHome: process.env.DSH_HOME?.trim() || join(getGlobalConfigHome(), '.dsh') }),
          existing: async () => {
            const current = await getCodingAgentStatus(tool)
            const command = process.platform === 'win32' ? await resolveCommandForExecution('dsh', env) : (await findCommandPaths('dsh', env))[0]
            return current.installed && command ? { command, version: current.version } : undefined
          },
        })
      } else {
        const packageSpec = options.version ? `${tool.packageName}@${options.version}` : tool.packageName
        await runNpm(withCodingAgentRegistry(tool.id, ['install', '-g', packageSpec]), { timeout: 10 * 60_000, env })
      }
      if (tool.id === 'pi' && !userSettingsProvidesPiMcpAdapter(await readPiSettings())) {
        await installBundledPiMcpAdapter()
      }
      cachedGlobalNpmBin = undefined
    }
    const status = await getCodingAgentStatus(tool)
    const allStatus = await getCodingAgentsStatus()
    return {
      success: status.installed,
      tool: status,
      tools: allStatus.tools,
      message: status.installed
        ? 'Installed'
        : isNativeCodingAgent(tool.id) && !tool.packageName
          ? `Install ${tool.name} from ${NATIVE_CODING_AGENTS.find(agent => agent.id === tool.id)?.docsUrl}`
        : tool.id === 'antigravity'
          ? `Install the Antigravity CLI from ${ANTIGRAVITY_INSTALL_URL}`
        : tool.id === 'cursor'
          ? `Install the Cursor CLI from ${CURSOR_CLI_INSTALL_URL}`
          : status.error || 'Install completed but the command was not found',
      code: !status.installed && !codingAgentUsesNpm(tool.id) ? 'MANUAL_INSTALL' : undefined,
    }
  } catch (err: any) {
    const status = await getCodingAgentStatus(tool)
    const allStatus = await getCodingAgentsStatus()
    return {
      success: false,
      tool: status,
      tools: allStatus.tools,
      message: normalizeError(err),
      code: normalizeErrorCode(err),
    }
  } finally {
    installingTools.delete(tool.id)
    invalidateCodingAgentTelemetryCache(tool.id)
  }
}

export async function deleteCodingAgent(id: string): Promise<CodingAgentMutationResult> {
  const tool = getCodingAgentDefinition(id)
  if (!tool) {
    const err = new Error('Unknown coding agent')
    ;(err as any).status = 400
    throw err
  }
  if (deletingTools.has(tool.id) || installingTools.has(tool.id)) {
    const err = new Error('Delete is already running')
    ;(err as any).status = 409
    throw err
  }

  if (!codingAgentUsesNpm(tool.id)) {
    const status = await getCodingAgentStatus(tool)
    const allStatus = await getCodingAgentsStatus()
    return {
      success: false,
      code: 'UNSUPPORTED',
      tool: status,
      tools: allStatus.tools,
      message: `${tool.name} CLI removal is not managed by Studio`,
    }
  }

  deletingTools.add(tool.id)
  try {
    if (codingAgentUsesNpm(tool.id)) {
      const env = await commandEnv()
      if (tool.id === 'dsh') { await dshHost.management.close(); await dshInstall.clear() }
      const packagePrefixes = await getCommandPackagePrefixes(tool, await commandEnv())
      const uninstallArgsList = packagePrefixes.length > 0
        ? packagePrefixes.map(prefix => ['uninstall', '-g', '--prefix', prefix, tool.packageName])
        : [['uninstall', '-g', tool.packageName]]
      for (const uninstallArgs of uninstallArgsList) {
        await runNpm(uninstallArgs, {
          timeout: 10 * 60 * 1000,
          env,
        })
      }
      if (tool.id === 'pi') {
        await runNpm(['uninstall', '--prefix', getPiMcpAdapterRoot(), 'pi-mcp-adapter'], {
          timeout: 10 * 60 * 1000,
          env,
        })
      }
    }
    codingAgentRunManager.stopMatching(launch => launch.agentId === tool.id, { reportClosed: true })
    cachedGlobalNpmBin = undefined
    const status = await getCodingAgentStatus(tool)
    const allStatus = await getCodingAgentsStatus()
    return {
      success: !status.installed,
      tool: status,
      tools: allStatus.tools,
      message: !status.installed ? 'Deleted' : 'Delete completed but the command is still available',
    }
  } catch (err: any) {
    const status = await getCodingAgentStatus(tool)
    const allStatus = await getCodingAgentsStatus()
    return {
      success: false,
      tool: status,
      tools: allStatus.tools,
      message: normalizeError(err),
      code: normalizeErrorCode(err),
    }
  } finally {
    deletingTools.delete(tool.id)
    invalidateCodingAgentTelemetryCache(tool.id)
  }
}

export async function readCodingAgentConfigFile(id: string, key: string, scope: CodingAgentConfigScope = {}): Promise<CodingAgentConfigFileContent> {
  const normalizedScope = normalizeConfigScope(scope)
  const liveDefinition = getLiveConfigFileDefinition(id, key)
  const definition = id === 'grok' && key === 'mcp' && normalizedScope.provider !== 'default'
    ? getScopedConfigFileDefinition(id, key, normalizedScope)
    : liveDefinition
  if (!definition) {
    const err = new Error('Unknown coding agent config file')
    ;(err as any).status = 404
    throw err
  }

  try {
    const info = await stat(definition.absolutePath)
    if (!info.isFile()) {
      const err = new Error('Config path is not a file')
      ;(err as any).status = 400
      throw err
    }
    if (info.size > MAX_CONFIG_FILE_SIZE) {
      const err = new Error('Config file is too large to edit')
      ;(err as any).status = 413
      throw err
    }
    const sourceContent = await readFile(definition.absolutePath, 'utf-8')
    const globalGrokConfig = id === 'grok' && key === 'mcp' && liveDefinition
      && definition.absolutePath !== liveDefinition.absolutePath
      ? await safeReadFile(liveDefinition.absolutePath) || ''
      : ''
    const content = id === 'grok' && key === 'mcp'
      ? mergeGrokConfigWithManagedMcp(
        grokUserMcpConfig(`${globalGrokConfig}\n${sourceContent}`),
        codexMcpConfigToml(normalizedScope.profile, 'grok', undefined),
      )
      : id === 'grok' && key === 'settings'
        ? grokSettingsConfig(sourceContent)
        : id === 'opencode' && key === 'settings'
          ? openCodeSettingsConfig(sourceContent)
        : sourceContent
    return {
      ...definition,
      ...normalizedScope,
      rootDir: dirname(definition.absolutePath),
      content,
      exists: true,
      size: info.size,
    }
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err
    const defaultContent = id === 'grok' && key === 'mcp'
      ? mergeGrokConfigWithManagedMcp('', codexMcpConfigToml(normalizedScope.profile, 'grok', undefined))
      : id === 'antigravity' && key === 'settings' ? ANTIGRAVITY_DEFAULT_SETTINGS
      : id === 'cursor' && key === 'settings' ? CURSOR_DEFAULT_SETTINGS
      : id === 'pi'
        ? piLiveConfigDefault(key, normalizedScope.profile) || ''
        : id === 'opencode' && key === 'settings'
          ? '{}\n'
          : id === 'dsh' && key === 'settings' ? '{}\n'
            : id === 'dsh' && key === 'mcp' ? '[]\n'
        : ''
    return {
      ...definition,
      ...normalizedScope,
      rootDir: dirname(definition.absolutePath),
      content: defaultContent,
      exists: false,
      size: Buffer.byteLength(defaultContent),
    }
  }
}

export async function writeCodingAgentConfigFile(id: string, key: string, content: string, scope: CodingAgentConfigScope = {}): Promise<CodingAgentConfigFileContent> {
  const normalizedScope = normalizeConfigScope(scope)
  const providerScoped = id === 'grok' && key === 'mcp' && normalizedScope.provider !== 'default'
  const definition = providerScoped
    ? getScopedConfigFileDefinition(id, key, normalizedScope)
    : getLiveConfigFileDefinition(id, key)
  if (!definition) {
    const err = new Error('Unknown coding agent config file')
    ;(err as any).status = 404
    throw err
  }
  if (id === 'dsh' && key === 'settings') validateDshSettings(content)
  if (id === 'antigravity' && (key === 'settings' || key === 'mcp')) validateAntigravitySettings(content)
  if (id === 'cursor' && key === 'settings') validateCursorSettings(content)
  if (id === 'dsh' && key === 'mcp') readDshMcpServers(content)
  let persistedContent = content || ''
  if (id === 'grok' && (key === 'mcp' || key === 'settings')) {
    const existingContent = await safeReadFile(definition.absolutePath) || ''
    persistedContent = key === 'mcp'
      ? mergeGrokUserMcpConfig(existingContent, persistedContent)
      : mergeGrokSettingsConfig(existingContent, persistedContent)
  } else if (id === 'opencode' && key === 'settings') {
    const existingContent = await safeReadFile(definition.absolutePath) || '{}'
    persistedContent = mergeOpenCodeSettingsConfig(existingContent, persistedContent)
  }
  const buffer = Buffer.from(persistedContent, 'utf-8')
  if (buffer.length > MAX_CONFIG_FILE_SIZE) {
    const err = new Error('Config file content is too large')
    ;(err as any).status = 413
    throw err
  }

  await mkdir(dirname(definition.absolutePath), { recursive: true })
  await writeFile(definition.absolutePath, buffer)
  invalidateCodingAgentConfigRuntime(id, normalizedScope, {
    profileScoped: providerScoped,
    providerScoped,
  })
  return {
    ...definition,
    ...normalizedScope,
    rootDir: dirname(definition.absolutePath),
    content: id === 'grok' && key === 'mcp'
      ? mergeGrokConfigWithManagedMcp(
          grokUserMcpConfig(persistedContent),
          codexMcpConfigToml(normalizedScope.profile, 'grok', undefined),
        )
      : id === 'grok' && key === 'settings'
        ? grokSettingsConfig(persistedContent)
        : id === 'opencode' && key === 'settings'
          ? openCodeSettingsConfig(persistedContent)
        : content,
    exists: true,
    size: buffer.length,
  }
}

export function invalidateCodingAgentConfigRuntime(
  id: string,
  scope: CodingAgentConfigScope = {},
  options: { profileScoped?: boolean; providerScoped?: boolean } = {},
): { invalidatedRuns: number; deferredRuns: number } {
  const normalizedScope = normalizeConfigScope(scope)
  const result = codingAgentRunManager.invalidateMatching(launch => (
    launch.agentId === id
    && (!options.profileScoped || launch.profile === normalizedScope.profile)
    && (
      !options.providerScoped
      || normalizeScopeSegment(launch.provider, 'default', 'provider') === normalizedScope.provider
    )
  ))
  return { invalidatedRuns: result.invalidated, deferredRuns: result.deferred }
}

export async function prepareCodingAgentLaunch(id: string, input: CodingAgentLaunchInput): Promise<CodingAgentLaunchResult> {
  const tool = getCodingAgentDefinition(id)
  if (!tool) {
    const err = new Error('Unknown coding agent')
    ;(err as any).status = 400
    throw err
  }

  // Check before creating config files, proxy targets or workspace directories.
  if (isNativeCodingAgent(tool.id)) checkNativeCodingAgentPlatform(tool.id)
  const nativeEnvironment = isNativeCodingAgent(tool.id)
    ? await nativeAgentEnvironment(tool.id, await commandEnv()) : {}

  const mcpCapabilities = studioMcpCapabilities(getCodingAgentManagedMcpServerConfigs(tool.id, input.profile || 'default'))
  const mode = resolvedCodingAgentLaunchMode(tool.id, input.mode)
  const enableQueueHook = tool.id === 'antigravity' && !!input.isolateSettings && !!input.sessionId?.trim()
    && input.sessionSource !== 'group_chat' && input.sessionSource !== 'workflow'
  if (mode === 'global') {
    let model = String(input.model || '').trim()
    let reasoningEffort = String(input.reasoningEffort || '').trim()
    const unifiedCursor = tool.id === 'cursor' && isGrokBuildCli((await getCodingAgentStatus(tool)).rawVersion)
    const usesModelVariants = tool.id === 'antigravity' || (tool.id === 'cursor' && !unifiedCursor)
    const variant = usesModelVariants ? nativeModelVariant(model) : undefined
    if (variant && reasoningEffort && variant.effort !== reasoningEffort) {
      throw Object.assign(new Error('Native model ID and reasoning effort must select the same variant'), { status: 400 })
    }
    if (!reasoningEffort && !variant) {
      const catalog = (await getCodingAgentModels({ agent: tool.id })).agents[0]
      const selected = catalog?.models.find(entry => !entry.hidden && (model ? entry.id === model : entry.isDefault))
      // Native CLIs have their own capabilities; never guess unsupported CLI flags.
      reasoningEffort = lowestReasoningEffort(selected?.reasoningEfforts || []) || ''
      if (selected?.modelFamily && reasoningEffort) {
        const target = catalog.models.find(entry => !entry.hidden && entry.provider === selected.provider
          && entry.modelFamily === selected.modelFamily && entry.reasoningEffort === reasoningEffort)
        if (target) model = target.id
        else reasoningEffort = ''
      }
    }
    input = { ...input, model, reasoningEffort }
    const scope = normalizeConfigScope({ profile: input.profile, provider: 'global' })
    const workspaceDir = input.sessionId?.startsWith('person-task-')
      ? requireExistingWorkspaceDirectory(input.workspace || '')
      : resolveLaunchWorkspaceRoot(scope, input.workspace)
    if (!input.sessionId?.startsWith('person-task-')) await mkdir(workspaceDir, { recursive: true })
    if (tool.id === 'pi' && input.piOutputMode === 'rpc') {
      const rootDir = getScopedRuntimeConfigRoot(tool.id, scope, input)
      const dynamicPromptPath = join(rootDir, PI_DYNAMIC_PROMPT_FILE)
      const studioExtensionPath = join(rootDir, PI_STUDIO_EXTENSION_FILE)
      await mkdir(rootDir, { recursive: true })
      await writeFile(studioExtensionPath, piStudioRuntimeExtension(input.permissionMode === 'ask'), 'utf-8')
      await writeFile(dynamicPromptPath, '', 'utf-8')
      const mcp = await prepareGlobalPiMcp(rootDir, scope.profile, input.studioMcpTokenFile)
      const files = [
        { key: 'studio_extension', path: PI_STUDIO_EXTENSION_FILE, absolutePath: studioExtensionPath },
        { key: 'dynamic_prompt', path: PI_DYNAMIC_PROMPT_FILE, absolutePath: dynamicPromptPath },
        mcp.file,
      ]
      const env = {
        PI_CODING_AGENT_DIR: join(getGlobalConfigHome(), '.pi', 'agent'),
        HERMES_PI_DYNAMIC_PROMPT_FILE: dynamicPromptPath,
        ...(input.sessionId ? { [HERMES_STUDIO_SESSION_ENV_KEY]: input.sessionId } : {}),
      }
      const args = [
        '--mode', 'rpc',
        ...(model ? ['--model', model] : []),
        ...(input.agentNativeSessionId ? ['--session-id', input.agentNativeSessionId] : []),
        '--extension', studioExtensionPath,
        ...mcp.args,
        input.approveProjectConfig === true ? '--approve' : '--no-approve',
      ]
      const launcherPath = await writeLauncherScript({
        rootDir,
        workspaceDir,
        env,
        command: tool.command,
        args,
      })
      files.push({
        key: 'launcher',
        path: process.platform === 'win32' ? WINDOWS_LAUNCHER_FILE : POSIX_LAUNCHER_FILE,
        absolutePath: launcherPath,
      })
      return {
        agentId: tool.id,
        mode,
        permissionMode: input.permissionMode === 'ask' ? 'ask' : 'full_access',
        profile: scope.profile,
        provider: scope.provider,
        model,
        rootDir,
        workspaceDir,
        command: tool.command,
        args,
        env,
        shellCommand: buildLauncherShellCommand(workspaceDir, launcherPath),
        files,
        reasoningEffort,
      }
    }
    // Grok stores native transcripts under GROK_HOME. Scope it to the Studio
    // conversation so refreshing a group run token still resumes the same chat.
    const runtimeScope = unifiedCursor ? {
      sessionId: input.sessionId || randomUUID(),
      agentSessionId: input.agentSessionId || input.sessionId || randomUUID(),
    } : input
    const sessionHome = getScopedRuntimeConfigRoot(tool.id, scope, runtimeScope)
    const tokenFile = unifiedCursor && input.studioMcpTokenFile
    const rootDir = tokenFile
      ? join(sessionHome, 'runs', createHash('sha256').update(tokenFile).digest('hex').slice(0, 24))
      : sessionHome
    if (tokenFile) await shareGrokSessionStorage(sessionHome, rootDir)
    const systemPrompt = input.groupSystemPrompt?.trim()
      ? [input.groupSystemPrompt.trim(), studioMcpUsageGuidelines(mcpCapabilities)].filter(Boolean).join('\n\n')
      : getSystemPrompt(undefined, { mcpCapabilities })
    await mkdir(rootDir, { recursive: true, mode: 0o700 })
    if (isNativeCodingAgent(tool.id)) {
      const mcpFile = tool.id === 'zcode' ? undefined : getLiveConfigFileDefinition(tool.id, 'mcp')
      const content = mcpFile ? await safeReadFile(mcpFile.absolutePath) : ''
      const userMcp = content ? JSON.parse(content).mcpServers || {} : {}
      const nativeMcpServers = mergePluginMcpServers(userMcp, getCodingAgentManagedMcpServerConfigs(tool.id, scope.profile, input.studioMcpTokenFile))
      const execution = tool.id === 'zcode'
        ? await resolveZcodeCommand([], await commandEnv(), findCommandPaths, { preferDesktop: process.platform === 'win32' })
        : { command: tool.command, args: [], env: {} }
      execution.env = { ...nativeEnvironment, ...execution.env }
      const nativeFiles = []
      if (tool.id === 'zcode' && (model || reasoningEffort)) {
        const selection = await prepareZcodeGlobalModel(rootDir, model, { ...await commandEnv(), ...execution.env }, reasoningEffort)
        execution.env = { ...execution.env, ...selection.env }
        nativeFiles.push(selection.file)
      }
      return { agentId: tool.id, mode, permissionMode: input.permissionMode === 'ask' ? 'ask' : 'full_access', profile: scope.profile, provider: 'global', model, reasoningEffort, rootDir, workspaceDir,
        command: execution.command, args: execution.args, env: execution.env, files: nativeFiles, nativeSystemPrompt: systemPrompt, nativeMcpServers,
        shellCommand: buildLaunchShellCommand({ workspaceDir, ...execution }) }
    }

    let promptFile = ''
    let files: Array<{ key: string; path: string; absolutePath: string }> = []
    let args: string[] = []
    let env: Record<string, string> = {}

    if (tool.id === 'claude-code') {
      promptFile = join(rootDir, 'hermes-rules.md')
      await writeManagedPromptFile(promptFile, systemPrompt, '')
      const mcpPath = join(rootDir, 'mcp.json')
      await writeFile(mcpPath, claudeMcpConfigJson(scope.profile, input.studioMcpTokenFile,
        await safeReadFile(getLiveConfigFileDefinition('claude-code', 'mcp')?.absolutePath || ''),
      ), { mode: 0o600 })
      files = [
        { key: 'prompt', path: 'hermes-rules.md', absolutePath: promptFile },
        { key: 'mcp', path: 'mcp.json', absolutePath: mcpPath },
      ]
      env = input.permissionMode === 'ask' ? {} : { IS_SANDBOX: '1' }
      args = ['--settings', JSON.stringify({ hooks: claudeQueueHooks() }), '--append-system-prompt-file', promptFile, '--mcp-config', mcpPath, ...(input.permissionMode === 'ask' ? ['--permission-mode', 'default'] : CLAUDE_CODE_SKIP_PERMISSIONS_ARGS)]
      if (reasoningEffort) args.push('--effort', reasoningEffort)
    } else if (tool.id === 'codex') {
      if (input.groupRuntimeScope?.roomId && input.groupRuntimeScope.agentId && input.studioMcpTokenFile && input.agentSessionId?.startsWith('coding_agent_gc_')) {
        await linkGroupCodexSessions(rootDir)
      }
      promptFile = await prepareGlobalCodexShadowHome(rootDir, systemPrompt, scope.profile, input.studioMcpTokenFile)
      files = [
        { key: 'agents', path: 'AGENTS.md', absolutePath: promptFile },
        { key: 'config', path: 'config.toml', absolutePath: join(rootDir, 'config.toml') },
      ]
      env = { CODEX_HOME: rootDir }
      if (reasoningEffort) args.push('-c', `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`)
    } else if (tool.id === 'grok' || unifiedCursor) {
      const sourceHome = process.env.GROK_HOME?.trim() || join(getGlobalConfigHome(), '.grok')
      const prepared = await prepareGlobalGrokRuntime({
        sourceHome,
        rootDir,
        systemPrompt,
        managedMcpToml: codexMcpConfigToml(scope.profile, unifiedCursor ? 'cursor' : 'grok', input.studioMcpTokenFile),
      })
      promptFile = prepared.promptFile
      files = prepared.files
      env = {
        GROK_HOME: rootDir,
        GROK_AUTH_PATH: process.env.GROK_AUTH_PATH?.trim() || join(sourceHome, 'auth.json'),
      }
      args = [...(input.permissionMode === 'ask' ? [] : ['--always-approve']), '--no-auto-update']
      if (reasoningEffort) args.push('--reasoning-effort', reasoningEffort)
    } else if (tool.id === 'dsh') {
      const prepared = await prepareDshRuntime({
        ...await dshHost.runtimeInput(),
        sharedSkills: join(getGlobalConfigHome(), '.agents', 'skills'),
        rootDir, systemPrompt, permissionMode: input.permissionMode, managedMcp: getCodingAgentManagedMcpServerConfigs('dsh', scope.profile, input.studioMcpTokenFile),
      })
      promptFile = prepared.promptFile
      files = prepared.files
      args = prepared.args
      env = prepared.env
    } else if (tool.id === 'antigravity') {
      const prepared = await prepareAntigravityRuntime({ home: getGlobalConfigHome(), permissionMode: input.permissionMode, rootDir, systemPrompt, enableQueueHook, managedMcp: getCodingAgentManagedMcpServerConfigs('antigravity', scope.profile, input.studioMcpTokenFile) })
      files = prepared.files
      promptFile = prepared.promptFile
      env = prepared.env
      const effort = String(input.reasoningEffort || '').trim()
      if (!variant && effort && !['low', 'medium', 'high', 'max'].includes(effort)) throw Object.assign(new Error('Antigravity effort must be low, medium, high or max'), { status: 400 })
      // A literal effort variant already fixes the strength; do not override it twice.
      args = [...(input.permissionMode === 'ask' ? [] : ['--dangerously-skip-permissions']), ...(!variant && effort ? ['--effort', effort] : [])]
    } else if (tool.id === 'cursor') {
      const prepared = await prepareCursorMcp(rootDir, scope.profile, input.studioMcpTokenFile)
      files = prepared.files
      args = prepared.args
      env = {}
    } else if (tool.id === 'opencode') {
      const prepared = await ensureOpenCodeScopedBaseConfigFiles(scope, systemPrompt, workspaceDir)
      // Share native configuration, but keep each conversation's dynamic
      // instructions separate from other chats and workflow/group-chat runs.
      promptFile = join(rootDir, 'hermes-rules.md')
      await writeManagedPromptFile(promptFile, systemPrompt, '')
      env = openCodeRuntimeEnv({
        configDir: prepared.rootDir,
        // Preserve the existing database location so native sessions can resume.
        databasePath: join(prepared.rootDir, OPENCODE_DATABASE_FILE),
        runtimeConfig: opencodeRuntimeConfig(scope.profile, { permissionMode: input.permissionMode, systemPrompt: promptFile, studioMcpTokenFile: input.studioMcpTokenFile }),
      })
      const launcherFile = await writeLauncherScript({
        rootDir,
        workspaceDir,
        env,
        command: tool.command,
        args,
      })
      files = [
        { key: 'agents', path: 'AGENTS.md', absolutePath: prepared.memoryFile },
        { key: 'prompt', path: 'hermes-rules.md', absolutePath: promptFile },
        { key: 'config', path: OPENCODE_CONFIG_FILE, absolutePath: prepared.configFile },
        {
          key: 'launcher',
          path: process.platform === 'win32' ? WINDOWS_LAUNCHER_FILE : POSIX_LAUNCHER_FILE,
          absolutePath: launcherFile,
        },
      ]
    } else {
      promptFile = join(rootDir, 'APPEND_SYSTEM.md')
      await writeManagedPromptFile(promptFile, systemPrompt, '')
      files = [{ key: 'prompt', path: 'APPEND_SYSTEM.md', absolutePath: promptFile }]
      args = ['--append-system-prompt', promptFile]
      if (tool.id === 'pi') {
        const mcp = await prepareGlobalPiMcp(rootDir, scope.profile, input.studioMcpTokenFile)
        files.push(mcp.file)
        args.push(...mcp.args)
        env = { PI_CODING_AGENT_DIR: join(getGlobalConfigHome(), '.pi', 'agent') }
      }
    }
    const chatSessionId = String(input.sessionId || '').trim()
    if (model && tool.id !== 'dsh') args.push('--model', model)
    if (tool.id === 'pi' && normalizePiThinkingLevel(reasoningEffort)) args.push('--thinking', normalizePiThinkingLevel(reasoningEffort)!)
    if (chatSessionId) env[HERMES_STUDIO_SESSION_ENV_KEY] = chatSessionId
    const shellCommand = buildLaunchShellCommand({
      workspaceDir,
      env,
      command: tool.command,
      args,
    })
    return {
      agentId: tool.id,
      mode,
      permissionMode: input.permissionMode === 'ask' ? 'ask' : 'full_access',
      profile: scope.profile,
      provider: scope.provider,
      model,
      rootDir,
      workspaceDir,
      command: tool.command,
      args,
      env,
      shellCommand,
      files,
      promptFile,
      reasoningEffort,
      ...(unifiedCursor ? { cursorCli: 'grok-build' as const } : {}),
    }
  }

  const provider = normalizeProviderIdentity(input.provider)
  const scope = normalizeConfigScope({ profile: input.profile, provider })
  const model = String(input.model || '').trim()
  assertProviderAvailable(provider)
  assertScopedCodingAgentProviderAllowed(mode, provider, true)
  if (!model) {
    const err = new Error('Model is required')
    ;(err as any).status = 400
    throw err
  }

  let baseUrl = String(input.baseUrl || '').trim()
  let apiKey = String(input.apiKey || '').trim()
  // launch/prepare and launch/native reach this function directly, so resolve
  // the stored provider here instead of only in startCodingAgentRunInternal.
  if (tool.id !== 'cursor' && (!baseUrl || !apiKey)) {
    // The resolver keeps an explicit request value and drops one that belongs
    // to a different provider, so adopt its pair as a whole.
    const resolved = await resolveStoredProviderLaunchInput({ ...input, provider, model, sessionId: String(input.sessionId || '') }, null)
    baseUrl = String(resolved.baseUrl || '').trim()
    apiKey = String(resolved.apiKey || '').trim()
    if (!baseUrl || !apiKey) throw missingLaunchCredentialsError()
  }

  const preset = PROVIDER_PRESETS.find(item => item.value === provider)
  const apiMode = normalizeLaunchApiMode(input.apiMode, preset?.api_mode || 'chat_completions')
  const reasoningEffort = studioModelReasoningEffort({ provider, model, baseUrl, reasoningEffort: input.reasoningEffort }) || ''
  const contextPolicy = await codingAgentContextPolicy({ profile: scope.profile, provider, model })
  const groupSystemPrompt = String(input.groupSystemPrompt || '').trim()
  const scopedSystemPrompt = tool.id === 'pi' && groupSystemPrompt
    ? getSystemPrompt(undefined, { mcpCapabilities })
    : groupSystemPrompt
      ? [groupSystemPrompt, studioMcpUsageGuidelines(mcpCapabilities)].filter(Boolean).join('\n\n')
      : getSystemPrompt(undefined, { mcpCapabilities })
  const isolatedInput = tool.id === 'pi' || tool.id === 'dsh' || tool.id === 'antigravity' || nativeCodingAgentSupportsScoped(tool.id)
    ? {
        ...input,
        sessionId: input.sessionId || randomUUID(),
        agentSessionId: input.agentSessionId || randomUUID(),
      }
    : input
  const rootDir = getScopedRuntimeConfigRoot(tool.id, scope, isolatedInput)
  const stored = input.sessionId ? getSession(input.sessionId) : null
  if (stored && storedCodingAgentMode(stored) === 'scoped' && stored.agent === persistedAgentId(tool.id)
    && (stored.profile || 'default') === (input.profile || 'default')
    && canonicalProviderId(input.profile || 'default', stored.provider || '') === provider) {
    const oldScope = normalizeConfigScope({ profile: stored.profile, provider: stored.provider || undefined })
    await migrateSessionRuntime({ target: rootDir, accountId: providerAccountId(input.profile),
      agentSessionId: isolatedInput.agentSessionId, session: stored,
      candidates: [
        getScopedRuntimeConfigRoot(tool.id, oldScope, isolatedInput),
        getScopedRuntimeConfigRoot(tool.id, oldScope, isolatedInput, join(getWebUiHome(), CODING_AGENT_HOME_DIR, 'model', oldScope.profile, oldScope.provider, tool.id)),
      ] })
  }
  const workspaceDir = input.sessionId?.startsWith('person-task-')
    ? requireExistingWorkspaceDirectory(input.workspace || '')
    : resolveLaunchWorkspaceRoot(scope, input.workspace)
  await mkdir(rootDir, { recursive: true })
  if (!input.sessionId?.startsWith('person-task-')) await mkdir(workspaceDir, { recursive: true })

  const files: Array<{ key: string; path: string; absolutePath: string }> = []
  const writeScopedFile = async (key: string, content: string) => {
    const definition = getScopedConfigFileDefinition(tool.id, key, scope, rootDir)
    if (!definition) return
    await mkdir(dirname(definition.absolutePath), { recursive: true })
    await writeFile(definition.absolutePath, content, 'utf-8')
    files.push({ key, path: definition.path, absolutePath: definition.absolutePath })
  }
  const writeRuntimeFile = async (key: string, path: string, content: string) => {
    const absolutePath = join(rootDir, path)
    await mkdir(dirname(absolutePath), { recursive: true })
    await writeFile(absolutePath, content, 'utf-8')
    files.push({ key, path, absolutePath })
  }

  let args: string[] = []
  let env: Record<string, string> = {}

  let nativeMcpServers: Record<string, any> | undefined
  if (nativeCodingAgentSupportsScoped(tool.id)) {
    const targetInput = { profile: scope.profile, provider, model, baseUrl, apiKey, apiMode, reasoningEffort,
      agentId: tool.id, agentSessionId: isolatedInput.agentSessionId, chatSessionId: isolatedInput.sessionId }
    const target = nativeScopedUsesChatCompletions(tool.id, model)
      ? await registerSavedCodexTarget({ ...targetInput, profile: scope.profile })
      : await registerSavedClaudeTarget(targetInput)
    const prepared = await prepareNativeScopedRuntime({ agentId: tool.id, rootDir, model,
      baseUrl: target.baseUrl, token: target.token, contextWindow: contextPolicy.contextWindow,
      outputLimit: contextPolicy.outputLimit })
    files.push(...prepared.files)
    args = prepared.args
    env = prepared.env
    const mcpFile = tool.id === 'zcode' ? undefined : getLiveConfigFileDefinition(tool.id, 'mcp')
    const content = mcpFile ? await safeReadFile(mcpFile.absolutePath) : ''
    nativeMcpServers = mergePluginMcpServers(content ? JSON.parse(content).mcpServers || {} : {},
      getCodingAgentManagedMcpServerConfigs(tool.id, scope.profile, input.studioMcpTokenFile))
  } else if (tool.id === 'antigravity') {
    if (!['chat_completions', 'codex_responses', 'anthropic_messages'].includes(apiMode)) throw Object.assign(new Error('Antigravity scoped API mode is unsupported'), { status: 400 })
    const target = await registerSavedCodexTarget({ profile: scope.profile, provider, model, baseUrl, apiKey, apiMode, reasoningEffort,
      agentId: tool.id, agentSessionId: isolatedInput.agentSessionId, chatSessionId: isolatedInput.sessionId })
    const prepared = await prepareAntigravityRuntime({ home: getGlobalConfigHome(), permissionMode: input.permissionMode, rootDir, systemPrompt: scopedSystemPrompt, enableQueueHook,
      managedMcp: getCodingAgentManagedMcpServerConfigs('antigravity', scope.profile, input.studioMcpTokenFile),
      externalModel: { baseUrl: target.baseUrl.replace(/\/v1$/, '/gemini'), token: target.token } })
    files.push(...prepared.files)
    env = prepared.env
    args = input.permissionMode === 'ask' ? [] : ['--dangerously-skip-permissions']
  } else if (tool.id === 'claude-code') {
    const proxyTarget = baseUrl && apiKey
      ? await registerSavedClaudeTarget({
          profile: scope.profile,
          provider,
          model,
          baseUrl,
          apiKey,
          apiMode,
          reasoningEffort,
          agentId: tool.id,
          agentSessionId: isolatedInput.agentSessionId,
          chatSessionId: isolatedInput.sessionId,
        })
      : null
    const claudeBaseUrl = proxyTarget?.baseUrl || baseUrl
    const claudeApiKey = proxyTarget?.token || apiKey
    const modelName = displayNameForModel(model)
    const globalSettingsPath = getLiveConfigFileDefinition(tool.id, 'settings')?.absolutePath
    const inheritedSettings = inheritClaudeSettings(globalSettingsPath ? await safeReadFile(globalSettingsPath) : '')
    const inheritedEnv = inheritedSettings.env && typeof inheritedSettings.env === 'object' && !Array.isArray(inheritedSettings.env)
      ? inheritedSettings.env as Record<string, unknown>
      : {}
    const settings = {
      ...inheritedSettings,
      hooks: claudeQueueHooks(inheritedSettings.hooks),
      model,
      env: {
        ...inheritedEnv,
        ...(input.permissionMode === 'ask' ? {} : { IS_SANDBOX: '1' }),
        ...(claudeApiKey ? { ANTHROPIC_API_KEY: claudeApiKey } : {}),
        ...(claudeBaseUrl ? { ANTHROPIC_BASE_URL: claudeBaseUrl } : {}),
        ANTHROPIC_MODEL: model,
        ANTHROPIC_CUSTOM_MODEL_OPTION: model,
        ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: modelName,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: modelName,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: modelName,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: modelName,
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(contextPolicy.contextWindow),
        // Claude clamps its rolling window to >=100K. Adjust the percentage
        // against that window so a smaller Studio model still compacts early.
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(claudeCompactionPercent(contextPolicy)),
        DISABLE_AUTO_COMPACT: '0',
        DISABLE_COMPACT: '0',
        ENABLE_TOOL_SEARCH: 'true',
      },
    }
    env = settings.env
    await writeScopedFile('settings', `${JSON.stringify(settings, null, 2)}\n`)
    const globalMcpPath = getLiveConfigFileDefinition(tool.id, 'mcp')?.absolutePath
    const existingMcpPath = getScopedConfigFileDefinition(tool.id, 'mcp', scope)?.absolutePath
    const globalMcpConfig = globalMcpPath ? await safeReadFile(globalMcpPath) : ''
    const existingMcpConfig = existingMcpPath ? await safeReadFile(existingMcpPath) : ''
    await writeScopedFile('mcp', claudeMcpConfigJson(scope.profile, input.studioMcpTokenFile, globalMcpConfig, existingMcpConfig))
    // User instructions must stay outside the block replaced before every Claude turn.
    const claudeInstructions = [
      (await safeReadFile(getLiveConfigFileDefinition(tool.id, 'memory')?.absolutePath || ''))?.trim() || '',
      (await safeReadFile(getScopedConfigFileDefinition(tool.id, 'memory', scope)?.absolutePath || ''))?.trim() || '',
    ].filter((value, index, values) => value && values.indexOf(value) === index)
    const promptDefinition = getScopedConfigFileDefinition(tool.id, 'prompt', scope, rootDir)!
    await writeManagedPromptFile(promptDefinition.absolutePath, scopedSystemPrompt, claudeInstructions.join('\n\n'))
    files.push({ key: 'prompt', path: promptDefinition.path, absolutePath: promptDefinition.absolutePath })

    const settingsPath = join(rootDir, 'settings.json')
    const mcpPath = join(rootDir, 'mcp.json')
    const promptPath = join(rootDir, 'hermes-rules.md')
    args = [
      '--settings',
      settingsPath,
      ...(input.isolateSettings ? ['--setting-sources', 'local'] : []),
      '--mcp-config',
      mcpPath,
      '--append-system-prompt-file',
      promptPath,
      ...(input.permissionMode === 'ask' ? ['--permission-mode', 'default'] : CLAUDE_CODE_SKIP_PERMISSIONS_ARGS),
    ]
  } else if (tool.id === 'codex') {
    if (apiMode !== 'chat_completions' && apiMode !== 'codex_responses' && apiMode !== 'anthropic_messages') {
      const err = new Error('Codex launch only supports OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages providers')
      ;(err as any).status = 400
      throw err
    }
    const proxyTarget = baseUrl && apiKey
      ? await registerSavedCodexTarget({
          profile: scope.profile,
          provider,
          model,
          baseUrl,
          apiKey,
          apiMode,
          reasoningEffort,
          agentId: tool.id,
          agentSessionId: isolatedInput.agentSessionId,
          chatSessionId: isolatedInput.sessionId,
        })
      : null
    const codexBaseUrl = proxyTarget?.baseUrl || baseUrl
    const codexApiKey = proxyTarget?.token || apiKey
    const providerId = 'custom'
    const catalogPath = join(rootDir, CODEX_MODEL_CATALOG_FILE)
    const toolSearchFeatures = await resolveCodexToolSearchConfig()
    const globalCodexConfig = await safeReadFile(getLiveConfigFileDefinition(tool.id, 'config')?.absolutePath || '')
    const scopedCodexConfig = await safeReadFile(getScopedConfigFileDefinition(tool.id, 'config', scope)?.absolutePath || '')
    const userRuntimeConfig = codexRuntimeUserConfig(globalCodexConfig, scopedCodexConfig)
    const featureConfig = userRuntimeConfig.featureLines.length || toolSearchFeatures.toolSearch || toolSearchFeatures.alwaysDefer
      ? [
          '',
          '[features]',
          ...userRuntimeConfig.featureLines,
          ...(toolSearchFeatures.toolSearch ? ['tool_search = true'] : []),
          ...(toolSearchFeatures.alwaysDefer ? ['tool_search_always_defer_mcp_tools = true'] : []),
        ]
      : []
    const codexUserInstructions = [
      (await activeGlobalCodexInstructions(getGlobalCodexHome())).trim(),
      (await safeReadFile(getScopedConfigFileDefinition(tool.id, 'agents', scope)?.absolutePath || ''))?.trim() || '',
    ].filter((value, index, values) => value && values.indexOf(value) === index)
    const effectiveCodexInstructions = [scopedSystemPrompt.trim(), ...codexUserInstructions]
      .filter(Boolean)
      .join('\n\n')
    const configToml = [
      ...userRuntimeConfig.topLevelLines,
      `model_catalog_json = ${JSON.stringify(catalogPath)}`,
      `model_provider = ${JSON.stringify(providerId)}`,
      `model = ${JSON.stringify(model)}`,
      `model_context_window = ${contextPolicy.contextWindow}`,
      `model_auto_compact_token_limit = ${contextPolicy.triggerTokens}`,
      'model_auto_compact_token_limit_scope = "total"',
      'model_reasoning_summary = "auto"',
      ...(reasoningEffort ? [`model_reasoning_effort = ${JSON.stringify(reasoningEffort)}`] : []),
      `developer_instructions = ${tomlMultilineString(effectiveCodexInstructions)}`,
      'disable_response_storage = true',
      '',
      `[model_providers.${providerId}]`,
      `name = ${JSON.stringify(provider)}`,
      ...(codexBaseUrl ? [`base_url = ${JSON.stringify(codexBaseUrl)}`] : []),
      'wire_api = "responses"',
      'requires_openai_auth = false',
      ...(codexApiKey ? [`experimental_bearer_token = ${JSON.stringify(codexApiKey)}`] : []),
      '',
      ...userRuntimeConfig.sectionBlocks.flatMap(block => [block, '']),
      codexMcpConfigToml(
        scope.profile,
        'codex',
        input.studioMcpTokenFile,
        globalCodexConfig,
        scopedCodexConfig,
      ),
      ...featureConfig,
    ].join('\n')
    const catalog = buildCodexModelCatalog({
      profile: scope.profile,
      provider,
      model,
      presetModels: Array.isArray(preset?.models) ? preset.models : [],
    })
    await writeFile(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`, 'utf-8')
    files.push({ key: 'model_catalog', path: CODEX_MODEL_CATALOG_FILE, absolutePath: catalogPath })
    await writeScopedFile('config', configToml)
    await writeManagedPromptFile(join(rootDir, 'AGENTS.md'), scopedSystemPrompt, codexUserInstructions.join('\n\n'))
    files.push({ key: 'agents', path: 'AGENTS.md', absolutePath: join(rootDir, 'AGENTS.md') })
    await writeScopedFile('auth', `${JSON.stringify({}, null, 2)}\n`)

    if (input.groupRuntimeScope?.roomId && input.groupRuntimeScope.agentId && input.studioMcpTokenFile && input.agentSessionId?.startsWith('coding_agent_gc_')) {
      await linkGroupCodexSessions(rootDir)
    }
    env = { CODEX_HOME: rootDir }
    args = [
      '--model', model,
      ...(reasoningEffort ? ['-c', `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`] : []),
    ]
  } else if (tool.id === 'pi') {
    const settings = await readPiSettings(scope)
    const skipBundledAdapter = userSettingsProvidesPiMcpAdapter(settings)
    if (!skipBundledAdapter && !existsSync(getPiMcpAdapterEntry())) {
      await installBundledPiMcpAdapter()
    }
    // Keep a stable, credential-free Pi config set at the same level as the
    // Claude Code and Codex homes. Each conversation still gets an isolated
    // runs/<hash> directory containing its provider credentials and sessions.
    await ensurePiScopedBaseConfigFiles(scope)
    const proxyTarget = baseUrl && apiKey
      ? await registerSavedCodexTarget({
          profile: scope.profile,
          provider,
          model,
          baseUrl,
          apiKey,
          apiMode,
          reasoningEffort,
          agentId: tool.id,
          agentSessionId: isolatedInput.agentSessionId,
          chatSessionId: isolatedInput.sessionId,
        })
      : null
    const piBaseUrl = proxyTarget?.baseUrl || baseUrl
    const piApiKey = proxyTarget?.token || apiKey
    const sessionsDir = join(rootDir, 'sessions')
    const dynamicPromptPath = join(rootDir, PI_DYNAMIC_PROMPT_FILE)
    const studioExtensionPath = join(rootDir, PI_STUDIO_EXTENSION_FILE)
    await mkdir(sessionsDir, { recursive: true })
    await writeRuntimeFile('studio_extension', PI_STUDIO_EXTENSION_FILE, piStudioRuntimeExtension(input.permissionMode === 'ask'))
    await writeRuntimeFile('dynamic_prompt', PI_DYNAMIC_PROMPT_FILE, '')
    await writeRuntimeFile('settings', 'settings.json', piSettingsConfig(piCompactionSettings(settings, contextPolicy, model), studioExtensionPath))
    await writeRuntimeFile('models', 'models.json', piModelsConfig({
      baseUrl: piBaseUrl,
      apiKey: piApiKey,
      apiMode,
      model,
      profile: scope.profile,
      provider,
      reasoningEffort,
    }))
    if (proxyTarget) {
      const proxyTargetPath = join(rootDir, PI_PROXY_TARGET_FILE)
      await atomicWritePrivateFile(proxyTargetPath, await serializePiProxyTarget({
        profile: scope.profile,
        provider,
        model,
        baseUrl,
        apiMode,
        reasoningEffort,
        agentId: tool.id,
        agentSessionId: isolatedInput.agentSessionId,
        chatSessionId: isolatedInput.sessionId,
      }, apiKey, proxyTarget.token))
      files.push({ key: 'proxy_target', path: PI_PROXY_TARGET_FILE, absolutePath: proxyTargetPath })
    }
    await writeRuntimeFile('mcp', 'mcp.json', piMcpConfig(
      scope.profile,
      input.studioMcpTokenFile,
      await safeReadFile(getLiveConfigFileDefinition(tool.id, 'mcp')?.absolutePath || ''),
      await safeReadFile(getScopedConfigFileDefinition(tool.id, 'mcp', scope)?.absolutePath || ''),
    ))
    const piInstructions = [
      scopedSystemPrompt.trim(),
      (await safeReadFile(getLiveConfigFileDefinition(tool.id, 'agents')?.absolutePath || ''))?.trim() || '',
      (await safeReadFile(getScopedConfigFileDefinition(tool.id, 'agents', scope)?.absolutePath || ''))?.trim() || '',
    ].filter((value, index, values) => value && values.indexOf(value) === index)
    await writeRuntimeFile('prompt', 'APPEND_SYSTEM.md', `${piInstructions.join('\n\n')}\n`)
    env = {
      PI_CODING_AGENT_DIR: rootDir,
      PI_CODING_AGENT_SESSION_DIR: sessionsDir,
      HERMES_PI_DYNAMIC_PROMPT_FILE: dynamicPromptPath,
    }
    args = [
      ...(input.piOutputMode === 'rpc' ? ['--mode', 'rpc'] : []),
      '--provider', PI_PROVIDER_ID,
      '--model', model,
      ...(input.agentNativeSessionId ? ['--session-id', input.agentNativeSessionId] : []),
      '--session-dir', sessionsDir,
      '--append-system-prompt', join(rootDir, 'APPEND_SYSTEM.md'),
      ...(input.piOutputMode === 'rpc'
        ? [input.approveProjectConfig === true ? '--approve' : '--no-approve']
        : []),
    ]
  } else if (tool.id === 'grok') {
    const proxyTarget = baseUrl && apiKey
      ? await registerSavedCodexTarget({
          profile: scope.profile,
          provider,
          model,
          baseUrl,
          apiKey,
          apiMode,
          reasoningEffort,
          agentId: tool.id,
          agentSessionId: isolatedInput.agentSessionId,
          chatSessionId: isolatedInput.sessionId,
        })
      : null
    const baseConfigRoot = getScopedConfigRoot(tool.id, scope)
    const globalGrokHome = process.env.GROK_HOME?.trim() || join(getGlobalConfigHome(), '.grok')
    const globalInstructions = await safeReadFile(join(globalGrokHome, 'AGENTS.md')) || ''
    const scopedInstructions = await safeReadFile(join(baseConfigRoot, 'AGENTS.md')) || ''
    const globalGrokConfig = await safeReadFile(getLiveConfigFileDefinition(tool.id, 'config')?.absolutePath || '')
    const scopedGrokConfig = await safeReadFile(join(baseConfigRoot, 'config.toml'))
    const prepared = await prepareScopedGrokRuntime({
      sourceHome: globalGrokHome,
      rootDir,
      provider,
      model,
      displayName: displayNameForModel(model),
      proxyBaseUrl: proxyTarget?.baseUrl || baseUrl,
      contextWindow: contextPolicy.contextWindow,
      outputLimit: contextPolicy.outputLimit,
      contextPolicy,
      reasoningEffort,
      systemPrompt: scopedSystemPrompt,
      userInstructions: [globalInstructions.trim(), scopedInstructions.trim()]
        .filter((value, index, values) => value && values.indexOf(value) === index)
        .join('\n\n'),
      settingsContent: [globalGrokConfig, scopedGrokConfig].filter(Boolean).join('\n\n'),
      managedMcpToml: codexMcpConfigToml(
        scope.profile,
        'grok',
        input.studioMcpTokenFile,
        globalGrokConfig,
        scopedGrokConfig,
      ),
    })
    files.push(...prepared.files)
    env = {
      GROK_HOME: rootDir,
      GROK_AUTO_COMPACT_THRESHOLD_PERCENT: String(compactionPercent(contextPolicy.threshold)),
      [GROK_API_KEY_ENV]: proxyTarget?.token || apiKey,
    }
    args = [
      '--model', GROK_PROVIDER_ID,
      ...(input.permissionMode === 'ask' ? [] : ['--always-approve']),
      '--no-auto-update',
      ...(reasoningEffort ? ['--reasoning-effort', reasoningEffort] : []),
    ]
  } else if (tool.id === 'dsh') {
    const proxyTarget = await registerSavedCodexTarget({
      profile: scope.profile, provider, model, baseUrl, apiKey, apiMode, reasoningEffort,
      agentId: tool.id, agentSessionId: isolatedInput.agentSessionId, chatSessionId: isolatedInput.sessionId,
    })
    const capabilities = getModelRuntimeCapabilities({ profile: scope.profile, provider, model })
    const prepared = await prepareDshRuntime({
      ...await dshHost.runtimeInput(),
      sharedSkills: join(getGlobalConfigHome(), '.agents', 'skills'),
      rootDir, systemPrompt: scopedSystemPrompt, model, baseUrl: proxyTarget.baseUrl,
      contextWindow: contextPolicy.contextWindow, outputLimit: contextPolicy.outputLimit,
      contextPolicy,
      imageInput: capabilities.input.includes('image'),
      reasoningEffort,
      permissionMode: input.permissionMode,
      managedMcp: getCodingAgentManagedMcpServerConfigs('dsh', scope.profile, input.studioMcpTokenFile),
    })
    files.push(...prepared.files)
    args = prepared.args
    env = { ...prepared.env, [DSH_API_KEY_ENV]: proxyTarget.token }
  } else if (tool.id === 'cursor') {
    const prepared = await prepareCursorMcp(rootDir, scope.profile, input.studioMcpTokenFile)
    files.push(...prepared.files)
    args = prepared.args
    env = {}
  } else {
    const proxyTarget = baseUrl && apiKey
      ? await registerSavedCodexTarget({
          profile: scope.profile,
          provider,
          model,
          baseUrl,
          apiKey,
          apiMode,
          reasoningEffort,
          agentId: tool.id,
          agentSessionId: isolatedInput.agentSessionId,
          chatSessionId: isolatedInput.sessionId,
        })
      : null
    const baseRuntime = await ensureOpenCodeScopedBaseConfigFiles(scope, scopedSystemPrompt, workspaceDir)
    const configPath = join(rootDir, OPENCODE_CONFIG_FILE)
    const promptPath = join(rootDir, 'AGENTS.md')
    await writeManagedPromptFile(promptPath, scopedSystemPrompt, '')
    const runtimeConfig = opencodeRuntimeConfig(scope.profile, {
      permissionMode: input.permissionMode,
      studioMcpTokenFile: input.studioMcpTokenFile,
      provider,
      model,
      baseUrl: proxyTarget?.baseUrl || baseUrl,
      systemPrompt: promptPath,
      contextPolicy,
    })
    await writeFile(configPath, runtimeConfig, 'utf-8')
    files.push(
      { key: 'config', path: OPENCODE_CONFIG_FILE, absolutePath: configPath },
      { key: 'agents', path: 'AGENTS.md', absolutePath: promptPath },
    )
    env = openCodeRuntimeEnv({
      configDir: baseRuntime.rootDir,
      databasePath: join(rootDir, OPENCODE_DATABASE_FILE),
      runtimeConfig,
      apiKey: proxyTarget?.token || apiKey,
    })
    args = ['--model', `${OPENCODE_PROVIDER_ID}/${model}`]
  }

  const chatSessionId = String(isolatedInput.sessionId || '').trim()
  env = { ...nativeEnvironment, ...env }
  if (chatSessionId) env[HERMES_STUDIO_SESSION_ENV_KEY] = chatSessionId
  let command = tool.command
  if (tool.id === 'zcode') {
    const execution = await resolveZcodeCommand(args, { ...(await commandEnv()), ...env }, findCommandPaths, { preferDesktop: process.platform === 'win32' })
    command = execution.command
    args = execution.args
    env = { ...execution.env, ...env }
  }
  let shellCommand = buildLaunchShellCommand({
    workspaceDir,
    env,
    command,
    args,
  })
  const launcherPath = await writeLauncherScript({
    rootDir,
    workspaceDir,
    env,
    command,
    args,
  })
  files.push({
    key: 'launcher',
    path: process.platform === 'win32' ? WINDOWS_LAUNCHER_FILE : POSIX_LAUNCHER_FILE,
    absolutePath: launcherPath,
  })
  shellCommand = buildLauncherShellCommand(workspaceDir, launcherPath)

    return {
    agentId: tool.id,
    mode,
    permissionMode: input.permissionMode === 'ask' ? 'ask' : 'full_access',
    profile: scope.profile,
    provider,
    model,
    apiMode,
    rootDir,
    workspaceDir,
    command,
    args,
    env,
    shellCommand,
    files,
    promptFile: tool.id === 'claude-code'
      ? join(rootDir, 'hermes-rules.md')
      : tool.id === 'grok' || tool.id === 'dsh'
        ? join(rootDir, 'AGENTS.md')
        : tool.id === 'opencode'
          ? join(rootDir, 'AGENTS.md')
        : undefined,
    reasoningEffort,
    ...(nativeCodingAgentSupportsScoped(tool.id) ? { nativeSystemPrompt: scopedSystemPrompt, nativeMcpServers } : {}),
  }
}

export async function startCodingAgentRun(id: string, input: CodingAgentLaunchInput & { sessionId: string }, state?: SessionState): Promise<CodingAgentRunStartResult> {
  const release = beginAgentPreparation(id)
  try { return await startCodingAgentRunInternal(id, input, state) } finally { release() }
}

async function startCodingAgentRunInternal(
  id: string,
  input: CodingAgentLaunchInput & { sessionId: string },
  state?: SessionState,
): Promise<CodingAgentRunStartResult> {
  const sessionId = String(input.sessionId || '').trim()
  if (!sessionId) {
    const err = new Error('sessionId is required')
    ;(err as any).status = 400
    throw err
  }
  const existingSession = getSession(sessionId)
  const agentPreset = id === 'dsh' ? await dshHost.presets.forSession(input.agentPreset, existingSession?.agent_preset) : undefined
  const sessionSource = input.sessionSource === 'global_agent'
    ? 'global_agent'
    : input.sessionSource === 'group_chat'
      ? 'group_chat'
    : input.sessionSource === 'workflow'
      ? 'workflow'
      : 'coding_agent'
  const existingAgentSessionId = existingSession?.agent_session_id || ''
  const resolvedInput = await resolveStoredProviderLaunchInput(input, existingSession)
  const requestedMode = resolvedCodingAgentLaunchMode(id, resolvedInput.mode)
  const requestedProvider = String(resolvedInput.provider || '').trim().toLowerCase()
  assertScopedCodingAgentProviderAllowed(requestedMode, requestedProvider, true)
  if (id !== 'cursor' && requestedMode !== 'global' && (!String(resolvedInput.baseUrl || '').trim() || !String(resolvedInput.apiKey || '').trim())) {
    throw missingLaunchCredentialsError()
  }
  const agentSessionId = resolvedInput.agentSessionId || existingAgentSessionId || makeAgentSessionId()
  const canResumeNativeSession = existingSession
    ? resolvedCodingAgentLaunchMode(id, storedCodingAgentMode(existingSession)) === requestedMode &&
      (existingSession.agent === persistedAgentId(id) || !existingSession.agent) &&
      (id !== 'antigravity' || !resolvedInput.workspace || resolvedInput.workspace === existingSession.workspace) &&
      (requestedMode === 'global' || (
        canonicalProviderId(resolvedInput.profile || 'default', String(existingSession.provider || '').trim()) === String(resolvedInput.provider || '').trim() &&
        String(existingSession.model || '').trim() === String(resolvedInput.model || '').trim() &&
        (!String(existingSession.api_mode || '').trim() || String(existingSession.api_mode || '').trim() === String(resolvedInput.apiMode || '').trim())
      ))
    : false
  const existingNativeSessionId = canResumeNativeSession ? existingSession?.agent_native_session_id || '' : ''
  const agentNativeSessionId = resolvedInput.agentNativeSessionId || existingNativeSessionId || (id === 'claude-code' || id === 'pi' || id === 'grok' ? randomUUID() : '')
  const launch = await prepareCodingAgentLaunch(id, {
    ...resolvedInput,
    permissionMode: resolvedInput.permissionMode ?? (existingSession?.permission_mode === 'ask' ? 'ask' : 'full_access'),
    mode: requestedMode,
    sessionId,
    agentSessionId,
    agentNativeSessionId,
    isolateSettings: true,
    piOutputMode: id === 'pi' ? 'rpc' : undefined,
  })
  const mcpRuntime = launch.cursorCli === 'grok-build' ? 'grok' : id
  const runtimeMcpFile = launch.files.find(file => file.key === (mcpRuntime === 'dsh' ? 'cordis.patch.yml' : ['codex', 'grok', 'opencode'].includes(mcpRuntime) ? 'config' : 'mcp'))
  const runtimeMcpPath = runtimeMcpFile?.absolutePath
    || (id === 'codex' || id === 'grok' || id === 'opencode'
      ? join(launch.rootDir, id === 'opencode' ? OPENCODE_CONFIG_FILE : 'config.toml')
      : id === 'pi'
        ? join(launch.rootDir, 'mcp.json')
        : '')
  if (runtimeMcpPath) {
    try {
      await isolateUnhealthyRuntimeMcpServers(mcpRuntime, runtimeMcpPath)
    } catch (err) {
      logger.warn({ err, agentId: id, runtimeMcpPath }, '[coding-agent-mcp] runtime isolation failed open')
    }
  }
  const commandExecutionEnv = {
    ...(await commandEnv()),
    ...launch.env,
  }
  const runtimeCommand = process.platform === 'win32'
    ? await resolveCommandForExecution(launch.command, commandExecutionEnv)
    : launch.command
  const runtimeEnv = launch.agentId === 'pi' ? launch.env : commandExecutionEnv
  const persistedProvider = isNativeCodingAgent(id) || id === 'cursor' || id === 'antigravity'
    ? String(launch.provider || 'global').trim() || 'global'
    : String(resolvedInput.provider || launch.provider || '').trim() || launch.provider
  // Require a verified v2 app-server with clientUserMessageId echo. Unknown
  // or older CLIs retain exec (or the existing approval transport).
  if (id === 'codex' && launch.mode === 'global') await resolveCodexToolSearchConfig().catch(() => undefined)
  const started = codingAgentRunManager.start({
    antigravitySteering: id === 'antigravity' && launch.files.some(file => file.key === 'agy-steering'),
    codexSteering: id === 'codex' && sessionSource !== 'group_chat' && sessionSource !== 'workflow'
      && !!cachedCodexVersion?.version && versionGte(cachedCodexVersion.version, '0.177.4'),
    ownerUserId: providerAccountId(launch.profile),
    agentSessionId,
    agentId: launch.agentId,
    cursorCli: launch.cursorCli,
    mode: launch.mode,
    profile: launch.profile,
    provider: persistedProvider,
    model: launch.model,
    apiMode: launch.apiMode,
    sessionId,
    agentNativeSessionId,
    nativeResume: Boolean(existingNativeSessionId),
    command: runtimeCommand,
    args: launch.args,
    shellCommand: launch.shellCommand,
    workspaceDir: launch.workspaceDir,
    env: runtimeEnv,
    promptFile: launch.promptFile,
    nativeSystemPrompt: launch.nativeSystemPrompt,
    nativeMcpServers: launch.nativeMcpServers,
    state,
    reasoningEffort: launch.reasoningEffort,
    permissionMode: launch.permissionMode || 'full_access',
    agentPreset,
    studioMcpTokenFile: input.studioMcpTokenFile,
    sessionSource: sessionSource === 'global_agent' || sessionSource === 'workflow' || sessionSource === 'group_chat'
      ? sessionSource
      : undefined,
  })
  updateSession(sessionId, {
    source: sessionSource,
    agent: persistedAgentId(launch.agentId),
    agent_mode: launch.mode,
    ...(!getSession(sessionId)?.permission_mode ? { permission_mode: launch.permissionMode || 'full_access' } : {}),
    ...(agentPreset ? { agent_preset: agentPreset } : {}),
    agent_session_id: agentSessionId,
    agent_native_session_id: agentNativeSessionId,
    model: launch.model,
    provider: persistedProvider,
    api_mode: launch.apiMode || '',
    workspace: launch.workspaceDir,
  })
  return {
    ...launch,
    provider: persistedProvider,
    agentSessionId,
    sessionId,
    pid: started.pid,
  }
}

export async function compactStoredCodingAgentSession(
  sessionId: string,
  profile: string,
): Promise<{ compacted: boolean; beforeTokens?: number | null; afterTokens?: number | null }> {
  const session = getSession(sessionId)
  if (!session || (session.agent !== 'codex' && session.agent !== 'claude')) {
    throw new Error('Coding agent session not found or is not a Codex/Claude Code session')
  }
  if (session.agent !== 'codex') {
    throw new Error('Claude Code compact requires an active session run')
  }
  const nativeSessionId = String(session.agent_native_session_id || '').trim()
  if (!nativeSessionId) {
    throw new Error('Codex session has no native thread to compact')
  }
  const resolved = await resolveStoredProviderLaunchInput({
    sessionId,
    profile,
    mode: session.agent_mode === 'global' ? 'global' : 'scoped',
    workspace: session.workspace || undefined,
    agentNativeSessionId: session.agent_native_session_id || undefined,
    agentSessionId: session.agent_session_id || undefined,
  }, session)
  const launch = await prepareCodingAgentLaunch('codex', {
    ...resolved,
    sessionId,
    profile,
    isolateSettings: true,
  })
  const launchEnv = {
    ...(await commandEnv()),
    ...launch.env,
  }
  const command = process.platform === 'win32'
    ? await resolveCommandForExecution(launch.command, launchEnv)
    : launch.command
  return compactCodexThread({
    command,
    env: launchEnv,
    workspaceDir: launch.workspaceDir,
  }, nativeSessionId)
}

export function sendCodingAgentRunInput(
  sessionId: string,
  input: string,
  systemPrompt?: string,
  images: CodingAgentImageInput[] = [],
  storageInput?: string,
): { runId: string; messageId?: number } {
  return codingAgentRunManager.send(sessionId, input, { systemPrompt, images, storageInput })
}

export function stopCodingAgentRun(sessionId: string): { stopped: boolean } {
  return { stopped: codingAgentRunManager.stop(sessionId) }
}

export function invalidateCodingAgentProviderRuntime(profileInput: string, providerInput?: string): {
  invalidatedRuns: number
  deferredRuns: number
} {
  const profile = normalizeScopeSegment(profileInput, 'default', 'profile')
  const providerIdentity = providerInput ? normalizeProviderIdentity(providerInput) : undefined
  const result = codingAgentRunManager.invalidateMatching(launch => (
    launch.ownerUserId === providerAccountId(profile)
    && launch.profile === profile && (providerIdentity ? launch.provider === providerIdentity : launch.mode === 'scoped')
  ))
  return { invalidatedRuns: result.invalidated, deferredRuns: result.deferred }
}

export async function openCodingAgentNativeTerminal(id: string, input: CodingAgentLaunchInput): Promise<CodingAgentNativeLaunchResult> {
  const launch = await prepareCodingAgentLaunch(id, input)
  const terminal = await openNativeTerminal(launch.shellCommand)
  return {
    ...launch,
    nativeTerminal: true,
    terminal,
  }
}

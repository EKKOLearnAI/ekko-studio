import { cp, lstat, mkdir, readdir, readFile, realpath, stat, symlink, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeManagedPromptFile } from '../prompt-file'
import { linkAntigravityNativeKeychain } from './native-keychain'
import { prepareAntigravityHook } from './queue-hook'
import { mergePluginMcpServers } from '../../../studio/public/plugin-mcp'

/** A copy is a private run snapshot when the OS cannot create a link. Never
 * overwrite an existing native state path or copy generated settings upstream. */
async function shareNativeEntry(source: string, target: string, directory: boolean): Promise<void> {
  directory ||= (await stat(source)).isDirectory()
  try {
    await symlink(source, target, directory ? 'junction' : 'file')
  } catch (error: any) {
    if (error.code === 'EEXIST') return
    if (!['EPERM', 'ENOTSUP', 'EINVAL'].includes(error.code)) throw error
    await cp(source, target, { recursive: directory, dereference: true, force: false, errorOnExist: false })
  }
}

export const ANTIGRAVITY_INSTALL_URL = 'https://antigravity.google/docs/cli/install'
export const ANTIGRAVITY_DEFAULT_SETTINGS = '{\n  "toolPermission": "request-review"\n}\n'

export function parseAntigravityConfig(content: string): Record<string, any> {
  try {
    const value = JSON.parse(content.replace(/^\uFEFF/, "").trim() || "{}")
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected object')
    return value
  } catch {
    throw Object.assign(new Error('Antigravity configuration must be a valid JSON object'), { status: 400 })
  }
}

export function validateAntigravitySettings(content: string): void {
  parseAntigravityConfig(content)
}

/** Keep per-run MCP/instructions private, while native authentication and sessions
 * remain owned by the official CLI. Never mutate the user's settings or MCP file. */
export async function prepareAntigravityRuntime(input: {
  home: string
  rootDir: string
  systemPrompt: string
  managedMcp: Record<string, unknown>
  permissionMode?: string
  enableQueueHook?: boolean
  externalModel?: { baseUrl: string; token: string }
}): Promise<{ env: Record<string, string>; files: Array<{ key: string; path: string; absolutePath: string }>; promptFile: string }> {
  const source = join(input.home, '.gemini')
  const shadow = join(input.rootDir, '.gemini')
  await mkdir(input.rootDir, { recursive: true })
  const nativeHome = await realpath(input.home).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (nativeHome === await realpath(input.rootDir)) throw new Error('Antigravity requires an isolated runtime home')
  for (const dir of [shadow, join(shadow, 'config'), join(shadow, 'antigravity-cli')]) {
    await mkdir(dir, { recursive: true })
    if ((await lstat(dir)).isSymbolicLink()) throw new Error('Antigravity runtime configuration requires a private directory')
  }
  if (!input.externalModel) await linkAntigravityNativeKeychain(input.home, input.rootDir)
  // Remove only the obsolete Studio-owned hook in generated runtime state.
  // Otherwise a reused session can keep prompting after the policy changes.
  const obsoleteHook = join(shadow, 'antigravity-cli', 'hooks.json')
  try {
    const hooks = parseAntigravityConfig(await readFile(obsoleteHook, 'utf8'))
    if (hooks['ekko-studio-approval']) {
      delete hooks['ekko-studio-approval']
      await rm(obsoleteHook, { force: true })
      if (Object.keys(hooks).length) await writeFile(obsoleteHook, JSON.stringify(hooks), { mode: 0o600 })
      await rm(join(input.rootDir, 'studio-approval-hook.mjs'), { force: true })
    }
  } catch (error: any) { if (error.code !== 'ENOENT') throw error }

  if (!input.externalModel) await mkdir(join(source, 'antigravity'), { recursive: true })
  // Preserve native state/auth paths; do not copy secrets into generated config.
  for (const entry of await readdir(source, { withFileTypes: true }).catch(() => [])) {
    if (input.externalModel) continue
    if (entry.name === 'config' || entry.name === 'antigravity-cli') continue
    await shareNativeEntry(join(source, entry.name), join(shadow, entry.name), entry.isDirectory())
  }
  for (const directory of ['config', 'antigravity-cli']) {
    for (const entry of await readdir(join(source, directory), { withFileTypes: true }).catch(() => [])) {
      if (input.externalModel && directory === 'antigravity-cli') continue
      if (directory === 'config' && entry.name === 'hooks.json') continue
      if (entry.name === 'mcp_config.json' || entry.name === 'settings.json' || entry.name === 'AGENTS.md' || entry.name === 'skills') continue
      await shareNativeEntry(join(source, directory, entry.name), join(shadow, directory, entry.name), entry.isDirectory())
    }
  }
  const steering = await prepareAntigravityHook(source, input.rootDir, input.enableQueueHook)
  const settings = await readFile(join(source, 'antigravity-cli', 'settings.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return ANTIGRAVITY_DEFAULT_SETTINGS
  })
  validateAntigravitySettings(settings)
  const userMcp = await readFile(join(source, 'config', 'mcp_config.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return '{}'
  })
  validateAntigravitySettings(userMcp)
  const root = parseAntigravityConfig(userMcp)
  const skillRoot = join(shadow, 'config', 'skills')
  await mkdir(skillRoot, { recursive: true })
  for (const skills of [join(source, 'config', 'skills'), join(input.home, '.agents', 'skills')]) {
    for (const entry of await readdir(skills, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      await shareNativeEntry(join(skills, entry.name), join(skillRoot, entry.name), true)
    }
  }
  const mcpPath = join(shadow, 'config', 'mcp_config.json')
  const settingsPath = join(shadow, 'antigravity-cli', 'settings.json')
  const promptFile = join(shadow, 'config', 'AGENTS.md')
  const userRules = await readFile(join(source, 'config', 'AGENTS.md'), 'utf8').catch(() => '')
  const managedMcp = Object.fromEntries(Object.entries(input.managedMcp).map(([name, value]) => {
    const config = { ...(value as Record<string, unknown>) }
    if (config.url) { config.serverUrl = config.url; delete config.url }
    if (typeof config.enabled === 'boolean') { config.disabled = !config.enabled; delete config.enabled }
    return [name, config]
  }))
  const mergedMcp = mergePluginMcpServers(root.mcpServers || {}, managedMcp)
  const runtimeSettings = parseAntigravityConfig(settings)
  if (input.externalModel) runtimeSettings.modelProvider = 'gemini'
  // Only grant Studio's injected MCP servers, not shell/file tools. Existing
  // deny rules are preserved and remain authoritative.
  const permissions = runtimeSettings.permissions || {}
  if (input.permissionMode !== 'ask') runtimeSettings.permissions = { ...permissions, allow: [...new Set([
    ...(Array.isArray(permissions.allow) ? permissions.allow : []),
    ...Object.entries(managedMcp).filter(([name, value]) => mergedMcp[name] === value && !value.disabled).map(([name]) => `mcp(${name}/*)`),
  ])] }
  await writeFile(settingsPath, JSON.stringify(runtimeSettings, null, 2), { mode: 0o600 })
  await writeFile(mcpPath, JSON.stringify({ ...root, mcpServers: mergedMcp }, null, 2), { mode: 0o600 })
  await writeManagedPromptFile(promptFile, input.systemPrompt, userRules)
  return {
    env: { HOME: input.rootDir, USERPROFILE: input.rootDir,
      ...(input.externalModel ? { GEMINI_API_KEY: input.externalModel.token, GOOGLE_GEMINI_BASE_URL: input.externalModel.baseUrl } : {}) },
    promptFile,
    files: [
      ...(steering ? [{ key: 'agy-steering', path: '.gemini/config/hooks.json', absolutePath: join(shadow, 'config', 'hooks.json') }] : []),
      { key: 'settings', path: '.gemini/antigravity-cli/settings.json', absolutePath: settingsPath },
      { key: 'mcp', path: '.gemini/config/mcp_config.json', absolutePath: mcpPath },
      { key: 'prompt', path: '.gemini/config/AGENTS.md', absolutePath: promptFile },
    ],
  }
}

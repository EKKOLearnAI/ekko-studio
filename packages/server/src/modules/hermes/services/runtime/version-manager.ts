import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, type Dirent } from 'fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { downloadPackage, officialSourcesOnly, type VersionDownloadSource, type TransferProgress } from './version-download'
import { DownloadError, downloadError, type DownloadErrorCode } from './download-http'
import { extractTarGzipArchive } from './runtime-archive'
import { config } from '../../../studio/public/config'
import { getHermesAgentVersion, getHermesWebUiVersion } from '../../../studio/public/system-info'
import { updateAgentStatus } from '../../../studio/public/agent-status-registry'
import { discoverHermesCliInstallations, type HermesCliInstallation } from './discovery'
import { detectHermesHome } from './path'
import { cleanupRuntimePath, removeRuntimePath, renameRuntimePath } from './runtime-filesystem'

const ACTIVE_VERSION_FILE = 'active-version.json'
const DEFAULT_REMOTE_MANIFEST_URL = 'https://api.ekkostudio.xyz/api/studio/versions'
const FALLBACK_REMOTE_MANIFEST_URL = 'https://ekkostudio.xyz/versions.json'

export interface ActiveVersionManifest {
  schema: number
  desktopAppVersion?: string
  hermesRuntimeVersion?: string
  webUiVersion?: string
  runtimeDirectory?: string
  runtimeRootDirectory?: string
  pendingRuntimeRootDirectory?: string
  runtimeMigrationError?: string
  runtimeActivationError?: string
  runtimeValidationFailures?: RuntimeValidationFailure[]
  webUiDirectory?: string
  platform?: string
  updatedAt?: string
}

export interface RuntimeValidationFailure {
  version: string
  platform: string
  directory: string
  reason: string
  failedAt: string
}

export interface InstalledRuntimeVersion {
  version: string
  platform: string
  directory: string
  active: boolean
  manifestHermesRuntimeVersion?: string
  validationError?: string
}

export interface InstalledWebUiVersion {
  version: string
  directory: string
  active: boolean
}

export interface StudioVersionManifest {
  schema?: number
  hermes?: string[]
  mobile?: unknown
}

export type VersionDownloadKind = 'runtime' | 'webui'
export type { VersionDownloadSource } from './version-download'
export type VersionDownloadJobStatus = 'queued' | 'running' | 'completed' | 'failed'
export type VersionDownloadStage = 'queued' | 'resolve' | 'download' | 'verify' | 'extract' | 'install' | 'completed' | 'failed'

export interface VersionDownloadJob {
  id: string
  kind: VersionDownloadKind
  source: VersionDownloadSource
  version: string
  status: VersionDownloadJobStatus
  stage: VersionDownloadStage
  message: string
  error: string
  errorCode?: DownloadErrorCode
  failedStage?: VersionDownloadStage
  httpStatus?: number
  customSource?: boolean
  retryAt?: number
  percent?: number
  receivedBytes?: number
  totalBytes?: number
  createdAt: string
  updatedAt: string
  result?: InstalledRuntimeVersion | InstalledWebUiVersion
}

export interface RuntimeVersionStatus {
  active: ActiveVersionManifest | null
  platform: string
  activeVersionPath: string
  remoteManifestUrl: string
  remoteError: string
  canFallback?: boolean
  hermes: {
    activeVersion: string
    agentVersion: string
    activeDirectory: string
    pythonPath: string
    agentRoot: string
    source: 'user-cli' | 'managed-runtime' | 'none'
    dataDirectory: string
    storageDirectory: string
    defaultStorageDirectory: string
    pendingStorageDirectory: string
    migrationError: string
    activationError: string
    cliInstallations: HermesCliInstallation[]
    installed: InstalledRuntimeVersion[]
    remoteVersions: string[]
  }
  webui: {
    currentVersion: string
    activeVersion: string
    activeDirectory: string
    installed: InstalledWebUiVersion[]
    remoteVersions: string[]
  }
}

export interface RuntimeVersionStatusOptions {
  probeRuntime?: boolean
  includeRemote?: boolean
}

interface RuntimePackageManifest {
  schema?: number
  hermesAgentVersion?: string
  platform?: string
  hermesSource?: {
    repository?: string
    ref?: string
    commit?: string
    installMethod?: string
  }
  asset?: {
    name?: string
    url?: string
    sha256?: string
    size?: number
  }
}

interface DownloadProgress {
  source?: VersionDownloadSource
  customSource?: boolean
  retryAt?: number
  stage: VersionDownloadStage
  message: string
  percent?: number
  receivedBytes?: number
  totalBytes?: number
}

type DownloadProgressHandler = (progress: DownloadProgress) => void

function runtimePlatformKey(platformName = process.platform, archName = process.arch): string {
  const osLabel = platformName === 'win32' ? 'win' : platformName === 'darwin' ? 'mac' : platformName
  return `${osLabel}-${archName}`
}

function defaultDesktopRuntimeRoot(): string {
  return join(config.appHome, 'desktop-runtime')
}

function activeVersionPath(): string {
  return join(defaultDesktopRuntimeRoot(), ACTIVE_VERSION_FILE)
}

function runtimeStorageRoot(active = readActiveVersionManifest()): string {
  const configured = active?.runtimeRootDirectory?.trim()
  return configured ? resolve(configured) : defaultDesktopRuntimeRoot()
}

function webUiStorageRoot(active = readActiveVersionManifest()): string {
  return join(runtimeStorageRoot(active), 'webui')
}

function activeWebUiDirectory(active = readActiveVersionManifest()): string {
  const version = active?.webUiVersion?.trim().replace(/^v/, '')
  return version ? join(webUiStorageRoot(active), version) : ''
}

function isSameOrNestedPath(parent: string, candidate: string): boolean {
  const rel = relative(resolve(parent), resolve(candidate))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function readJsonFile<T>(file: string): T | null {
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf-8')) as T
  } catch {
    return null
  }
}

export function readActiveVersionManifest(): ActiveVersionManifest | null {
  return readJsonFile<ActiveVersionManifest>(activeVersionPath())
}

export function recordRuntimeSelectionResult(
  failures: Array<{ directory: string; reason: string; version?: string; platform?: string }>,
  selected?: InstalledRuntimeVersion,
): void {
  if (failures.length === 0) return
  const active = readActiveVersionManifest() || { schema: 1 }
  const detail = failures
    .map(failure => `Runtime "${failure.directory}" failed: ${failure.reason}`)
    .join(' ')
  const failedAt = new Date().toISOString()
  const failedDirectories = new Set(failures.map(failure => resolve(failure.directory)))
  const selectedDirectory = selected ? resolve(selected.directory) : ''
  const previousFailures = active.runtimeValidationFailures || []
  const runtimeValidationFailures: RuntimeValidationFailure[] = [
    ...previousFailures.filter(failure => {
      const directory = resolve(failure.directory)
      return directory !== selectedDirectory && !failedDirectories.has(directory)
    }),
    ...failures.map(failure => ({
      version: failure.version || basename(dirname(failure.directory)),
      platform: failure.platform || basename(failure.directory),
      directory: failure.directory,
      reason: failure.reason,
      failedAt,
    })),
  ]
  const next: ActiveVersionManifest = {
    ...active,
    runtimeActivationError: selected
      ? `${detail} Using fallback Runtime "${selected.directory}".`
      : `${detail} No usable installed Runtime was found.`,
    runtimeValidationFailures,
    updatedAt: failedAt,
  }
  if (selected) {
    next.hermesRuntimeVersion = selected.manifestHermesRuntimeVersion || selected.version
    next.runtimeDirectory = selected.directory
    next.platform = selected.platform
  } else {
    delete next.hermesRuntimeVersion
    delete next.runtimeDirectory
  }
  mkdirSync(dirname(activeVersionPath()), { recursive: true })
  writeFileSync(activeVersionPath(), JSON.stringify(next, null, 2) + '\n', 'utf8')
}

function normalizeStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : []
}

function readRuntimeManifestVersion(runtimeDir: string): string | undefined {
  const manifest = readJsonFile<{ hermesAgentVersion?: unknown; asset?: { name?: unknown } }>(join(runtimeDir, 'runtime-manifest.json'))
  if (typeof manifest?.hermesAgentVersion === 'string' && manifest.hermesAgentVersion.trim()) {
    return manifest.hermesAgentVersion.trim()
  }
  const assetName = typeof manifest?.asset?.name === 'string' ? manifest.asset.name : ''
  const match = assetName.match(/hermes-agent-([^-]+)-/)
  return match?.[1]
}

function requiredRuntimeFileGroups(root: string): string[][] {
  const sourceRoot = join(root, 'python')
  const venvRoot = join(sourceRoot, 'venv')
  const venvPythons = process.platform === 'win32'
    ? [join(venvRoot, 'Scripts', 'python.exe'), join(venvRoot, 'python.exe')]
    : [join(venvRoot, 'bin', 'python3')]
  const pythonRoot = venvPythons.some(existsSync) ? venvRoot : sourceRoot
  const standardVenvPython = join(pythonRoot, 'Scripts', 'python.exe')
  const pythonBin = process.platform === 'win32'
    ? existsSync(standardVenvPython) ? standardVenvPython : join(pythonRoot, 'python.exe')
    : join(pythonRoot, 'bin', 'python3')
  const hermesBins = process.platform === 'win32'
    ? [
        join(pythonRoot, 'Scripts', 'hermes.cmd'),
        join(pythonRoot, 'Scripts', 'hermes.exe'),
      ]
    : [join(pythonRoot, 'bin', 'hermes')]
  const nodeBin = process.platform === 'win32'
    ? join(root, 'node', 'node.exe')
    : join(root, 'node', 'bin', 'node')
  const groups = [
    [pythonBin],
    hermesBins,
    [nodeBin],
    [join(root, 'runtime-manifest.json')],
  ]
  if (process.platform === 'win32') groups.push([join(root, 'git', 'cmd', 'git.exe')])
  return groups
}

function validateRuntimeAgentFiles(root: string): void {
  const missing = ['run_agent.py', 'cli.py']
    .map(name => join(root, 'python', name))
    .filter(file => !existsSync(file))
  if (missing.length > 0) {
    throw new Error(`Runtime Agent files are missing: ${missing.map(file => relative(root, file)).join(', ')}`)
  }
}

function missingRuntimeFiles(root: string): string[] {
  return requiredRuntimeFileGroups(root)
    .filter(files => !files.some(existsSync))
    .map(files => files.map(file => relative(root, file)).join(' or '))
}

function validateRuntimeDirectory(root: string, expectedPlatform: string): void {
  const missing = missingRuntimeFiles(root)
  if (missing.length > 0) {
    throw new Error(
      `Runtime is missing required files: `
      + missing.join(', '),
    )
  }
  const manifest = readJsonFile<RuntimePackageManifest>(join(root, 'runtime-manifest.json'))
  if (!manifest) throw new Error('Runtime has an invalid runtime-manifest.json')
  if (manifest.platform && manifest.platform !== expectedPlatform) {
    throw new Error(`Runtime platform mismatch: expected ${expectedPlatform}, received ${manifest.platform}`)
  }
  if ((manifest.schema || 0) >= 2) {
    const missingSource = [
      join(root, 'python', '.git', 'HEAD'),
      join(root, 'python', 'pyproject.toml'),
    ].filter(file => !existsSync(file))
    if (missingSource.length > 0) {
      throw new Error(
        `Runtime archive is missing updateable Hermes source files: `
        + missingSource.map(file => relative(root, file)).join(', '),
      )
    }
    if (manifest.hermesSource?.installMethod !== 'git'
      || !manifest.hermesSource.repository
      || !manifest.hermesSource.ref
      || !/^[0-9a-f]{40}$/i.test(manifest.hermesSource.commit || '')) {
      throw new Error('Runtime archive has invalid Hermes Git source metadata')
    }
  }
}

function scanInstalledRuntimeVersions(active = readActiveVersionManifest()): InstalledRuntimeVersion[] {
  const root = join(runtimeStorageRoot(active), 'hermes')
  const currentPlatform = runtimePlatformKey()
  const activeDir = active?.runtimeDirectory ? resolve(active.runtimeDirectory) : ''
  const installed: InstalledRuntimeVersion[] = []

  if (existsSync(root)) {
    for (const versionEntry of safeReadDirectoryEntries(root)) {
      if (!versionEntry.isDirectory()) continue
      const version = versionEntry.name
      const platformRoot = join(root, version)
      for (const platformEntry of safeReadDirectoryEntries(platformRoot)) {
        if (!platformEntry.isDirectory()) continue
        const directory = join(platformRoot, platformEntry.name)
        installed.push({
          version,
          platform: platformEntry.name,
          directory,
          active: activeDir === resolve(directory),
          manifestHermesRuntimeVersion: readRuntimeManifestVersion(directory),
        })
      }
    }
  }

  if (activeDir && !installed.some(item => resolve(item.directory) === activeDir)) {
    const manifestVersion = readRuntimeManifestVersion(activeDir)
    installed.push({
      version: active?.hermesRuntimeVersion || manifestVersion || basename(activeDir),
      platform: active?.platform || currentPlatform,
      directory: activeDir,
      active: true,
      manifestHermesRuntimeVersion: manifestVersion,
    })
  }

  return installed
}

function sortRuntimeVersions(installed: InstalledRuntimeVersion[]): InstalledRuntimeVersion[] {
  const currentPlatform = runtimePlatformKey()
  return installed.sort((left, right) => {
    if (left.active !== right.active) return left.active ? -1 : 1
    if (left.platform === currentPlatform && right.platform !== currentPlatform) return -1
    if (right.platform === currentPlatform && left.platform !== currentPlatform) return 1
    return right.version.localeCompare(left.version, undefined, { numeric: true })
  })
}

export function listRuntimeVersionCandidates(active = readActiveVersionManifest()): InstalledRuntimeVersion[] {
  const validationFailures = new Map(
    (active?.runtimeValidationFailures || []).map(failure => [resolve(failure.directory), failure.reason]),
  )
  const candidates = scanInstalledRuntimeVersions(active)
    .map(item => {
      const recordedFailure = validationFailures.get(resolve(item.directory))
      if (recordedFailure) return { ...item, validationError: recordedFailure }
      try {
        validateRuntimeDirectory(item.directory, item.platform)
        return item
      } catch (error) {
        return {
          ...item,
          validationError: error instanceof Error ? error.message : String(error),
        }
      }
    })
  return sortRuntimeVersions(candidates)
}

export function listInstalledRuntimeVersions(active = readActiveVersionManifest()): InstalledRuntimeVersion[] {
  return listRuntimeVersionCandidates(active).filter(item => !item.validationError)
}

export function listInstalledWebUiVersions(active = readActiveVersionManifest()): InstalledWebUiVersion[] {
  const root = webUiStorageRoot(active)
  if (!existsSync(root)) return []

  const activeDir = activeWebUiDirectory(active)
  const installed: InstalledWebUiVersion[] = []

  for (const versionEntry of safeReadDirectoryEntries(root)) {
    if (!versionEntry.isDirectory()) continue
    const directory = join(root, versionEntry.name)
    if (!existsSync(join(directory, 'package.json'))) continue
    const pkg = readJsonFile<{ version?: unknown }>(join(directory, 'package.json'))
    const version = typeof pkg?.version === 'string' && pkg.version.trim()
      ? pkg.version.trim().replace(/^v/, '')
      : versionEntry.name
    installed.push({
      version,
      directory,
      active: activeDir === resolve(directory),
    })
  }

  return installed.sort((left, right) => right.version.localeCompare(left.version, undefined, { numeric: true }))
}

function safeReadDirectoryEntries(directory: string): Dirent[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
  } catch {
    return []
  }
}

function isStudioVersionManifest(value: unknown): value is StudioVersionManifest {
  return !!value
    && typeof value === 'object'
    && !Array.isArray(value)
    && Array.isArray((value as StudioVersionManifest).hermes)
}

async function fetchVersionManifest(url: string): Promise<StudioVersionManifest> {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new DownloadError('http', response.status)
  const manifest: unknown = await response.json()
  if (!isStudioVersionManifest(manifest)) throw new DownloadError('invalid')
  return manifest
}

async function fetchRemoteVersions(): Promise<{ manifest: StudioVersionManifest | null; error: string }> {
  const primaryUrl = process.env.HERMES_WEB_UI_VERSION_MANIFEST_URL?.trim() || DEFAULT_REMOTE_MANIFEST_URL
  try {
    return { manifest: await fetchVersionManifest(primaryUrl), error: '' }
  } catch (primaryError) {
    const primary = downloadError(primaryError, 'network')
    if (primaryUrl === FALLBACK_REMOTE_MANIFEST_URL) return { manifest: null, error: primary.message }
    try {
      return { manifest: await fetchVersionManifest(FALLBACK_REMOTE_MANIFEST_URL), error: '' }
    } catch (fallbackError) {
      const fallback = downloadError(fallbackError, 'network')
      return { manifest: null, error: `${primary.message} / ${fallback.message}` }
    }
  }
}

async function probeHermesAgentVersion(): Promise<string> {
  try {
    return await getHermesAgentVersion()
  } catch {
    // A missing Hermes executable is a normal inventory result. Discovery
    // below determines whether another user CLI or managed Runtime exists.
    return ''
  }
}

export async function getRuntimeVersionStatus(
  options: RuntimeVersionStatusOptions = {},
): Promise<RuntimeVersionStatus> {
  const probeRuntime = options.probeRuntime !== false
  const includeRemote = probeRuntime && options.includeRemote !== false
  const active = probeRuntime ? readActiveVersionManifest() : null
  const installedRuntimes = probeRuntime ? listInstalledRuntimeVersions(active) : []
  const [{ manifest, error }, agentVersion, cliInstallations] = await Promise.all([
    includeRemote ? fetchRemoteVersions() : Promise.resolve({ manifest: null, error: '' }),
    probeHermesAgentVersion(),
    discoverHermesCliInstallations(installedRuntimes),
  ])
  const webUiVersion = getHermesWebUiVersion()
  const selectedInstallation = cliInstallations.find(item => item.selected)
  const lockedSource = process.env.HERMES_RUNTIME_SOURCE?.trim()
  const source = lockedSource === 'user-cli' || lockedSource === 'managed-runtime' || lockedSource === 'none'
    ? lockedSource
    : selectedInstallation?.source || 'none'

  const status: RuntimeVersionStatus = {
    active,
    platform: runtimePlatformKey(),
    activeVersionPath: probeRuntime ? activeVersionPath() : '',
    remoteManifestUrl: probeRuntime && !process.env.HERMES_WEB_UI_VERSION_MANIFEST_URL?.trim()
      ? DEFAULT_REMOTE_MANIFEST_URL : '',
    remoteError: error,
    canFallback: officialSourcesOnly(),
    hermes: {
      activeVersion: probeRuntime ? active?.hermesRuntimeVersion || '' : '',
      agentVersion,
      activeDirectory: probeRuntime ? active?.runtimeDirectory || '' : '',
      pythonPath: process.env.HERMES_AGENT_CLI_PYTHON?.trim()
        || process.env.HERMES_AGENT_BRIDGE_PYTHON?.trim()
        || '',
      agentRoot: process.env.HERMES_AGENT_ROOT?.trim() || '',
      source,
      dataDirectory: detectHermesHome(),
      storageDirectory: probeRuntime ? runtimeStorageRoot(active) : '',
      defaultStorageDirectory: probeRuntime ? defaultDesktopRuntimeRoot() : '',
      pendingStorageDirectory: probeRuntime ? active?.pendingRuntimeRootDirectory || '' : '',
      migrationError: probeRuntime ? active?.runtimeMigrationError || '' : '',
      activationError: probeRuntime ? active?.runtimeActivationError || '' : '',
      cliInstallations,
      installed: installedRuntimes,
      remoteVersions: normalizeStringList(manifest?.hermes),
    },
    webui: {
      currentVersion: webUiVersion,
      activeVersion: probeRuntime ? active?.webUiVersion || webUiVersion : webUiVersion,
      activeDirectory: probeRuntime ? activeWebUiDirectory(active) : '',
      installed: probeRuntime ? listInstalledWebUiVersions(active) : [],
      remoteVersions: [],
    },
  }
  // A Web UI-only read omits the active manifest and its activation error.
  if (probeRuntime) recordHermesAgentStatus(status)
  return status
}

function recordHermesAgentStatus(status: RuntimeVersionStatus): void {
  const selected = status.hermes.cliInstallations.find(item => item.selected)
    || status.hermes.cliInstallations[0]
  const activeRuntime = status.hermes.installed.find(item => item.active)
  const installed = status.hermes.source !== 'none'
    && Boolean(status.hermes.agentVersion || selected?.path || activeRuntime)
  updateAgentStatus('hermes', {
    name: 'Hermes',
    provider: 'Nous Research',
    kind: 'hermes',
    installed,
    version: status.hermes.agentVersion
      || selected?.version
      || activeRuntime?.manifestHermesRuntimeVersion
      || activeRuntime?.version
      || '',
    source: installed ? selected?.source || (activeRuntime ? 'managed-runtime' : 'user-cli') : 'not-installed',
    path: selected?.path || '',
    error: status.hermes.source === 'none' ? status.hermes.activationError : '',
    inventoryFailed: false,
    installations: status.hermes.cliInstallations,
  })
}

function packageProgress(kind: 'Runtime' | 'WebUi', onProgress?: DownloadProgressHandler) {
  return (event: TransferProgress) => {
    const step = event.stage === 'download' ? 'download' : `${event.stage}${kind}`
    onProgress?.({ ...event, message: `runtimeVersions.jobStage.${step}` })
  }
}

export async function downloadRuntimeVersion(version: string, source: VersionDownloadSource, onProgress?: DownloadProgressHandler, allowFallback = true): Promise<InstalledRuntimeVersion> {
  const cleanVersion = version.trim()
  if (!cleanVersion) throw new Error('Runtime version is required')

  const platform = runtimePlatformKey()
  const storageRoot = runtimeStorageRoot()
  const archive = await downloadPackage({
    version: cleanVersion, platform, root: storageRoot, source, allowFallback,
    progress: packageProgress('Runtime', onProgress),
  })
  const targetRoot = join(storageRoot, 'hermes', cleanVersion, platform)
  const tempRoot = join(storageRoot, `.runtime-download-${process.pid}-${Date.now()}`)
  mkdirSync(tempRoot, { recursive: true })
  try {
    onProgress?.({ stage: 'extract', message: 'runtimeVersions.jobStage.extractRuntime' })
    await extractTarGzipArchive(archive, tempRoot)
    validateRuntimeDirectory(tempRoot, platform)
    if (readRuntimeManifestVersion(tempRoot) !== cleanVersion) throw new DownloadError('invalid')
    validateRuntimeAgentFiles(tempRoot)
    onProgress?.({ stage: 'install', message: 'runtimeVersions.jobStage.installRuntime' })
    removeRuntimePath(targetRoot)
    mkdirSync(dirname(targetRoot), { recursive: true })
    await renameRuntimePath(tempRoot, targetRoot)
    cleanupRuntimePath(archive)
  } finally {
    cleanupRuntimePath(tempRoot)
  }

  return {
    version: cleanVersion,
    platform,
    directory: targetRoot,
    active: false,
    manifestHermesRuntimeVersion: cleanVersion,
  }
}

export async function downloadWebUiVersion(version: string, source: VersionDownloadSource, onProgress?: DownloadProgressHandler, allowFallback = true): Promise<InstalledWebUiVersion> {
  const cleanVersion = version.trim().replace(/^v/, '')
  if (!cleanVersion) throw new Error('Web UI version is required')

  const storageRoot = runtimeStorageRoot()
  const archive = await downloadPackage({
    version: cleanVersion, root: storageRoot, source, allowFallback,
    progress: packageProgress('WebUi', onProgress),
  })
  const tempRoot = join(storageRoot, `.webui-download-${process.pid}-${Date.now()}`)
  const targetRoot = join(storageRoot, 'webui', cleanVersion)
  mkdirSync(tempRoot, { recursive: true })
  try {
    onProgress?.({ stage: 'extract', message: 'runtimeVersions.jobStage.extractWebUi' })
    await extractTarGzipArchive(archive, tempRoot)
    const extractedRoot = join(tempRoot, 'webui')
    for (const required of ['package.json', 'bin/hermes-web-ui.mjs', 'dist/server/index.js']) {
      if (!existsSync(join(extractedRoot, required))) throw new Error(`Web UI archive is missing required file: ${required}`)
    }
    const pkg = readJsonFile<{ version?: string }>(join(extractedRoot, 'package.json'))
    if (pkg?.version !== cleanVersion) throw new DownloadError('invalid')
    onProgress?.({ stage: 'install', message: 'runtimeVersions.jobStage.installWebUi' })
    removeRuntimePath(targetRoot)
    mkdirSync(dirname(targetRoot), { recursive: true })
    await renameRuntimePath(extractedRoot, targetRoot)
    cleanupRuntimePath(archive)
  } finally {
    cleanupRuntimePath(tempRoot)
  }

  return { version: cleanVersion, directory: targetRoot, active: false }
}

export function activateInstalledRuntimeVersion(version: string): ActiveVersionManifest {
  const cleanVersion = version.trim()
  if (!cleanVersion) throw new Error('Runtime version is required')

  const active = readActiveVersionManifest()
  const installed = scanInstalledRuntimeVersions(active)
  const target = installed.find(item => item.version === cleanVersion && item.platform === runtimePlatformKey())
  if (!target) throw new Error(`Installed runtime version not found for this platform: ${cleanVersion}`)
  try {
    validateRuntimeDirectory(target.directory, target.platform)
    validateRuntimeAgentFiles(target.directory)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`Runtime ${cleanVersion} cannot be activated: ${detail}`)
  }

  const next: ActiveVersionManifest = {
    schema: 1,
    desktopAppVersion: active?.desktopAppVersion || undefined,
    hermesRuntimeVersion: target.manifestHermesRuntimeVersion || target.version,
    webUiVersion: active?.webUiVersion || undefined,
    runtimeDirectory: target.directory,
    runtimeRootDirectory: active?.runtimeRootDirectory || '',
    pendingRuntimeRootDirectory: active?.pendingRuntimeRootDirectory || '',
    runtimeMigrationError: active?.runtimeMigrationError || '',
    runtimeActivationError: '',
    runtimeValidationFailures: (active?.runtimeValidationFailures || [])
      .filter(failure => resolve(failure.directory) !== resolve(target.directory)),
    platform: target.platform,
    updatedAt: new Date().toISOString(),
  }

  mkdirSync(dirname(activeVersionPath()), { recursive: true })
  writeFileSync(activeVersionPath(), JSON.stringify(next, null, 2) + '\n', 'utf-8')
  return next
}

export function scheduleRuntimeRootMigration(directory: string): ActiveVersionManifest {
  const selectedDirectory = directory.trim()
  if (!selectedDirectory) throw new Error('Runtime storage directory is required')
  if (process.env.HERMES_DESKTOP_RUNTIME_DIR?.trim()) {
    throw new Error('Runtime storage directory cannot be changed while HERMES_DESKTOP_RUNTIME_DIR is set')
  }

  const target = resolve(selectedDirectory)
  if (!existsSync(target) || !statSync(target).isDirectory()) {
    throw new Error('Runtime storage directory must be an existing directory')
  }
  try {
    accessSync(target, constants.W_OK)
  } catch {
    throw new Error('Runtime storage directory is not writable')
  }

  const active = readActiveVersionManifest()
  const currentRoot = runtimeStorageRoot(active)
  if (target !== resolve(currentRoot) && isSameOrNestedPath(currentRoot, target)) {
    throw new Error('Runtime storage directory cannot be inside the current Runtime storage directory')
  }
  if (active?.runtimeDirectory && isSameOrNestedPath(active.runtimeDirectory, target)) {
    throw new Error('Runtime storage directory cannot be the current Runtime directory or one of its subdirectories')
  }

  const next: ActiveVersionManifest = {
    ...(active || { schema: 1 }),
    schema: 1,
    pendingRuntimeRootDirectory: target === resolve(currentRoot) ? '' : target,
    runtimeMigrationError: '',
    updatedAt: new Date().toISOString(),
  }
  delete next.webUiDirectory

  mkdirSync(dirname(activeVersionPath()), { recursive: true })
  writeFileSync(activeVersionPath(), JSON.stringify(next, null, 2) + '\n', 'utf-8')
  return next
}

export function deleteInstalledRuntimeVersion(version: string): InstalledRuntimeVersion {
  const cleanVersion = version.trim()
  if (!cleanVersion) throw new Error('Runtime version is required')

  const active = readActiveVersionManifest()
  const installed = listInstalledRuntimeVersions(active)
  const target = installed.find(item => item.version === cleanVersion && item.platform === runtimePlatformKey())
  if (!target) throw new Error(`Installed runtime version not found for this platform: ${cleanVersion}`)
  if (target.active) throw new Error('Active runtime version cannot be deleted')

  removeRuntimePath(target.directory)
  try {
    const versionRoot = dirname(target.directory)
    if (existsSync(versionRoot) && readdirSync(versionRoot).length === 0) {
      removeRuntimePath(versionRoot)
    }
  } catch {
    /* ignore empty parent cleanup failures */
  }
  return target
}

export function activateDownloadedWebUiVersion(version: string): ActiveVersionManifest {
  const cleanVersion = version.trim().replace(/^v/, '')
  if (!cleanVersion) throw new Error('Web UI version is required')
  const active = readActiveVersionManifest()
  const directory = join(webUiStorageRoot(active), cleanVersion)
  if (!existsSync(join(directory, 'package.json'))) throw new Error(`Downloaded Web UI version not found: ${cleanVersion}`)
  const next: ActiveVersionManifest = {
    schema: 1,
    desktopAppVersion: active?.desktopAppVersion || undefined,
    hermesRuntimeVersion: active?.hermesRuntimeVersion || '',
    webUiVersion: cleanVersion,
    runtimeDirectory: active?.runtimeDirectory || '',
    runtimeRootDirectory: active?.runtimeRootDirectory || '',
    pendingRuntimeRootDirectory: active?.pendingRuntimeRootDirectory || '',
    runtimeMigrationError: active?.runtimeMigrationError || '',
    runtimeActivationError: active?.runtimeActivationError || '',
    runtimeValidationFailures: active?.runtimeValidationFailures || [],
    platform: active?.platform || runtimePlatformKey(),
    updatedAt: new Date().toISOString(),
  }
  mkdirSync(dirname(activeVersionPath()), { recursive: true })
  writeFileSync(activeVersionPath(), JSON.stringify(next, null, 2) + '\n', 'utf-8')
  return next
}

export function deleteDownloadedWebUiVersion(version: string): InstalledWebUiVersion {
  const cleanVersion = version.trim().replace(/^v/, '')
  if (!cleanVersion) throw new Error('Web UI version is required')

  const active = readActiveVersionManifest()
  const installed = listInstalledWebUiVersions(active)
  const target = installed.find(item => item.version === cleanVersion)
  if (!target) throw new Error(`Downloaded Web UI version not found: ${cleanVersion}`)
  if (target.active) throw new Error('Active Web UI version cannot be deleted')

  const webUiRoot = resolve(webUiStorageRoot(active))
  const targetDir = resolve(target.directory)
  const rel = relative(webUiRoot, targetDir)
  if (!rel || rel.startsWith('..') || rel === '..') {
    throw new Error('Only downloaded Web UI versions can be deleted')
  }

  removeRuntimePath(targetDir)
  return target
}

const versionDownloadJobs = new Map<string, VersionDownloadJob>()

function cloneJob(job: VersionDownloadJob): VersionDownloadJob {
  return { ...job, result: job.result ? { ...job.result } : undefined }
}

function createDownloadJob(
  kind: VersionDownloadKind,
  source: VersionDownloadSource,
  version: string,
  runner: (cleanVersion: string, onProgress: DownloadProgressHandler) => Promise<InstalledRuntimeVersion | InstalledWebUiVersion>,
): VersionDownloadJob {
  const cleanVersion = version.trim().replace(/^v/, '')
  if (!/^[a-z0-9][a-z0-9.+_-]*$/i.test(cleanVersion)) throw new DownloadError('invalid')

  const existing = Array.from(versionDownloadJobs.values()).find(job =>
    job.kind === kind &&
    job.version === cleanVersion &&
    (job.status === 'queued' || job.status === 'running'),
  )
  if (existing) return cloneJob(existing)

  const now = new Date().toISOString()
  const job: VersionDownloadJob = {
    id: `${kind}-${cleanVersion}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind,
    source,
    version: cleanVersion,
    status: 'queued',
    stage: 'queued',
    message: 'runtimeVersions.jobStage.queued',
    error: '',
    createdAt: now,
    updatedAt: now,
  }
  versionDownloadJobs.set(job.id, job)

  const updateProgress: DownloadProgressHandler = progress => {
    if (progress.source) job.source = progress.source
    if (progress.customSource !== undefined) job.customSource = progress.customSource
    job.retryAt = progress.retryAt
    job.stage = progress.stage
    job.message = progress.message
    job.percent = progress.percent
    job.receivedBytes = progress.receivedBytes
    job.totalBytes = progress.totalBytes
    job.updatedAt = new Date().toISOString()
  }

  queueMicrotask(() => {
    job.status = 'running'
    updateProgress({
      stage: 'resolve',
      message: kind === 'runtime' ? 'runtimeVersions.jobStage.resolveRuntime' : 'runtimeVersions.jobStage.resolveWebUi',
    })

    runner(cleanVersion, updateProgress)
      .then(async result => {
        if (kind === 'runtime') {
          activateInstalledRuntimeVersion(result.version)
          result = { ...result, active: true }
          await getRuntimeVersionStatus({ includeRemote: false })
        }
        job.status = 'completed'
        job.stage = 'completed'
        job.message = 'runtimeVersions.jobStage.completed'
        job.percent = 100
        job.result = result
        job.updatedAt = new Date().toISOString()
      })
      .catch(err => {
        const failure = downloadError(err, job.stage === 'extract' ? 'extract' : 'install')
        job.status = 'failed'
        job.failedStage = job.stage
        job.stage = 'failed'
        job.errorCode = failure.code
        job.httpStatus = failure.status
        job.error = failure.message
        const retryAt = failure.retryAfterMs ? Date.now() + failure.retryAfterMs : undefined
        job.retryAt = retryAt && Number.isFinite(new Date(retryAt).getTime()) ? retryAt : undefined
        job.message = 'runtimeVersions.jobStage.failed'
        job.updatedAt = new Date().toISOString()
      })
  })

  return cloneJob(job)
}

export function startRuntimeVersionDownload(version: string, source: VersionDownloadSource, allowFallback = true): VersionDownloadJob {
  return createDownloadJob('runtime', source, version, (cleanVersion, onProgress) => downloadRuntimeVersion(cleanVersion, source, onProgress, allowFallback))
}

export function startWebUiVersionDownload(version: string, source: VersionDownloadSource, allowFallback = true): VersionDownloadJob {
  return createDownloadJob('webui', source, version, (cleanVersion, onProgress) => downloadWebUiVersion(cleanVersion, source, onProgress, allowFallback))
}

export function listVersionDownloadJobs(): VersionDownloadJob[] {
  return Array.from(versionDownloadJobs.values())
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .map(cloneJob)
}

export function getVersionDownloadJob(id: string): VersionDownloadJob | null {
  const job = versionDownloadJobs.get(id)
  return job ? cloneJob(job) : null
}

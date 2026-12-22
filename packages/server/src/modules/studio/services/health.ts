import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { readStudioPackageInfo } from './package-info'
import { getActiveProfileDir } from '../../hermes/services/profiles/profile'
import type { GatewayHealthStatus, StudioHealthDependencies } from '../contracts/health'

declare const __APP_VERSION__: string

function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    return err?.code === 'EPERM'
  }
}

/**
 * Reports the Hermes gateway state for a profile without spawning a CLI process.
 * A missing or unreadable state file is `unknown`; a recorded live process is
 * `running`; a stopped state or a recorded process that no longer exists is
 * `stopped`.
 */
export function readGatewayHealthStatus(profileDir = getActiveProfileDir()): GatewayHealthStatus {
  const statePath = join(profileDir, 'gateway_state.json')
  if (!existsSync(statePath)) return 'unknown'
  try {
    const data = JSON.parse(readFileSync(statePath, 'utf-8')) as { gateway_state?: unknown; pid?: unknown }
    const state = String(data?.gateway_state || '').trim().toLowerCase()
    const pid = typeof data?.pid === 'number' ? data.pid : Number.parseInt(String(data?.pid || ''), 10)
    if (state === 'running' || state === 'starting') {
      return isProcessAlive(pid) ? 'running' : 'stopped'
    }
    if (state === 'stopped' || state === 'exited' || state === 'failed') return 'stopped'
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

function isUpdateCheckDisabled(): boolean {
  const raw = (process.env.HERMES_WEB_UI_DISABLE_UPDATE_CHECK || '').trim().toLowerCase()
  return raw === 'true' || raw === '1' || raw === 'on' || raw === 'yes'
}

function compareVersions(left: string, right: string): number {
  const normalize = (value: string) => value.trim().replace(/^v/i, '').split(/[.-]/)
  const leftParts = normalize(left)
  const rightParts = normalize(right)
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const leftPart = leftParts[index] || '0'
    const rightPart = rightParts[index] || '0'
    const leftNumber = Number.parseInt(leftPart, 10)
    const rightNumber = Number.parseInt(rightPart, 10)
    const numeric = Number.isFinite(leftNumber) && Number.isFinite(rightNumber)
    const diff = numeric
      ? leftNumber - rightNumber
      : leftPart.localeCompare(rightPart, undefined, { numeric: true })
    if (diff !== 0) return diff
  }
  return 0
}

function isNewerVersion(candidate: string, current: string): boolean {
  return compareVersions(candidate, current) > 0
}

export class StudioHealthService {
  private readonly packageInfo = readStudioPackageInfo()
  private readonly localVersion = typeof __APP_VERSION__ !== 'undefined'
    ? __APP_VERSION__
    : this.packageInfo?.version || ''
  private cachedLatestVersion = ''

  constructor(private readonly dependencies: StudioHealthDependencies) {}

  async checkLatestVersion(): Promise<void> {
    if (isUpdateCheckDisabled()) return
    try {
      const packageName = this.packageInfo?.name
      if (!packageName) return
      const registryName = encodeURIComponent(packageName)
      const response = await fetch(`https://registry.npmjs.org/${registryName}/latest`, {
        signal: AbortSignal.timeout(10000),
      })
      if (!response.ok) return
      const data = await response.json() as { version: string }
      this.cachedLatestVersion = data.version
      if (this.localVersion
        && this.cachedLatestVersion
        && isNewerVersion(this.cachedLatestVersion, this.localVersion)) {
        console.log(`Update available: ${this.localVersion} → ${this.cachedLatestVersion}`)
      }
    } catch {
      // Version checks must not affect server health.
    }
  }

  startVersionCheck(): void {
    if (isUpdateCheckDisabled()) return
    setTimeout(() => this.checkLatestVersion(), 5000)
    setInterval(() => this.checkLatestVersion(), 30 * 60 * 1000)
  }

  private async resolveGatewayStatus(): Promise<GatewayHealthStatus> {
    const provided = this.dependencies.getGatewayStatus
    if (!provided) return readGatewayHealthStatus()
    try {
      const status = await provided()
      return status === 'running' || status === 'stopped' || status === 'unknown' ? status : 'unknown'
    } catch {
      return 'unknown'
    }
  }

  async snapshot() {
    const rawVersion = await this.dependencies.getPrimaryAgentVersion()
    const primaryAgentVersion = rawVersion.split('\n')[0].replace('Hermes Agent ', '') || ''
    const agentBridge = await this.dependencies.getPrimaryAgentBridgeHealth()
    const gateway = await this.resolveGatewayStatus()
    const updateCheckDisabled = isUpdateCheckDisabled()

    return {
      status: 'ok',
      platform: this.dependencies.platform,
      version: primaryAgentVersion,
      gateway,
      webui_version: this.localVersion,
      webui_latest: updateCheckDisabled ? '' : this.cachedLatestVersion,
      webui_update_available: updateCheckDisabled
        ? false
        : Boolean(
            this.localVersion
            && this.cachedLatestVersion
            && isNewerVersion(this.cachedLatestVersion, this.localVersion),
          ),
      node_version: process.versions.node,
      agent_bridge: agentBridge,
      is_docker: this.dependencies.isDockerContainer(),
    }
  }
}

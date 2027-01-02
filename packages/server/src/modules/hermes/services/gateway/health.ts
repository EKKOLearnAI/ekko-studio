import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { getActiveProfileDir } from '../profiles/profile'

export type HermesGatewayHealthStatus = 'running' | 'stopped' | 'unknown'

export type ProcessLiveness = 'alive' | 'dead' | 'unknown'

export interface GatewayHealthProbe {
  checkProcess?: (pid: number) => ProcessLiveness
  readProcessStartTime?: (pid: number) => number | null
}

const MAX_PID = 2_147_483_647

// Hermes records start-time fingerprints in different units per platform
// (Linux /proc ticks, psutil centiseconds elsewhere), so compare on the recorded scale.
// Allow the same small drift Hermes tolerates between claim-time and a later read.
const START_TIME_DRIFT_TOLERANCE = 200

function parsePid(raw: unknown): number | null {
  let pid: number
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw)) return null
    pid = raw
  } else if (typeof raw === 'string' && /^[0-9]+$/.test(raw)) {
    pid = Number(raw)
  } else {
    return null
  }
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PID) return null
  return pid
}

function parseStartTime(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null
  }
  if (typeof raw === 'string' && /^[0-9]+(?:\.[0-9]+)?$/.test(raw)) {
    const value = Number(raw)
    return Number.isFinite(value) && value > 0 ? value : null
  }
  return null
}

function defaultCheckProcess(pid: number): ProcessLiveness {
  try {
    process.kill(pid, 0)
    return 'alive'
  } catch (error: any) {
    if (error?.code === 'ESRCH') return 'dead'
    // EPERM means the process exists but belongs to another user.
    if (error?.code === 'EPERM') return 'alive'
    return 'unknown'
  }
}

/**
 * Read the same Linux /proc start-time fingerprint Hermes stores in gateway_state.json.
 * Other platforms do not expose process birth time without spawning a helper process,
 * so callers treat the missing fingerprint as insufficient evidence.
 */
export function readProcessStartTime(pid: number): number | null {
  if (process.platform !== 'linux') return null
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
    const closeParen = stat.lastIndexOf(')')
    if (closeParen === -1) return null
    // Field 3 (state) is the first token after the comm field; starttime is field 22.
    const fields = stat.slice(closeParen + 1).trim().split(/\s+/)
    const rawStartTime = fields[19]
    if (!rawStartTime || !/^[0-9]+$/.test(rawStartTime)) return null
    const startTime = Number(rawStartTime)
    return Number.isSafeInteger(startTime) && startTime > 0 ? startTime : null
  } catch {
    return null
  }
}

/**
 * Reports the Hermes gateway state for a profile without spawning a CLI process.
 * Missing or unreadable state is `unknown`; explicit stopped states are `stopped`;
 * running/starting requires a valid PID, confirmed exit is `stopped`, and identity
 * checks reject recycled PIDs or return `unknown` when the fingerprint is unavailable.
 */
export function readGatewayHealthStatus(
  profileDir = getActiveProfileDir(),
  probe: GatewayHealthProbe = {},
): HermesGatewayHealthStatus {
  const statePath = join(profileDir, 'gateway_state.json')
  if (!existsSync(statePath)) return 'unknown'
  try {
    const data = JSON.parse(readFileSync(statePath, 'utf-8')) as {
      gateway_state?: unknown
      pid?: unknown
      start_time?: unknown
    } | null
    if (!data || typeof data !== 'object' || Array.isArray(data)) return 'unknown'
    if (typeof data.gateway_state !== 'string') return 'unknown'
    const state = data.gateway_state.trim().toLowerCase()
    if (!state) return 'unknown'
    if (state === 'stopped' || state === 'exited' || state === 'failed') return 'stopped'
    if (state !== 'running' && state !== 'starting') return 'unknown'

    const pid = parsePid(data.pid)
    if (pid === null) return 'unknown'

    const liveness = (probe.checkProcess ?? defaultCheckProcess)(pid)
    if (liveness === 'dead') return 'stopped'
    if (liveness !== 'alive') return 'unknown'

    const recordedStartTime = parseStartTime(data.start_time)
    if (recordedStartTime === null) return 'unknown'
    const currentStartTime = (probe.readProcessStartTime ?? readProcessStartTime)(pid)
    if (currentStartTime === null) return 'unknown'
    return Math.abs(currentStartTime - recordedStartTime) <= START_TIME_DRIFT_TOLERANCE
      ? 'running'
      : 'stopped'
  } catch {
    return 'unknown'
  }
}
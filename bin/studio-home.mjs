import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'

export const DEFAULT_STUDIO_HOME_DIR_NAME = '.ekko-studio'
export const LEGACY_STUDIO_HOME_DIR_NAME = '.hermes-web-ui'

function isExistingDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

export function resolveExplicitStudioHome(env = process.env) {
  const explicit = env.EKKO_STUDIO_HOME?.trim()
    || env.HERMES_WEB_UI_HOME?.trim()
    || env.HERMES_WEBUI_STATE_DIR?.trim()
  return explicit ? resolve(explicit) : null
}

/**
 * Resolve the Ekko Studio data directory without moving or modifying any user data.
 *
 * Precedence:
 * 1. Explicit environment override: EKKO_STUDIO_HOME > HERMES_WEB_UI_HOME > HERMES_WEBUI_STATE_DIR.
 * 2. Legacy directory ~/.hermes-web-ui if it already exists as a directory
 *    (also preferred when both legacy and ~/.ekko-studio exist).
 * 3. Default directory ~/.ekko-studio.
 */
export function resolveStudioHome(env = process.env, userHome = homedir()) {
  const explicit = resolveExplicitStudioHome(env)
  if (explicit) return explicit

  const legacyDir = resolve(userHome, LEGACY_STUDIO_HOME_DIR_NAME)
  if (isExistingDirectory(legacyDir)) return legacyDir

  return resolve(userHome, DEFAULT_STUDIO_HOME_DIR_NAME)
}

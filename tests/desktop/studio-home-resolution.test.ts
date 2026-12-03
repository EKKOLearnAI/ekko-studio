import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    setPath: vi.fn(),
  },
}))

import {
  DEFAULT_STUDIO_HOME_DIR_NAME,
  LEGACY_STUDIO_HOME_DIR_NAME,
  resolveStudioHome,
} from '../../packages/desktop/src/main/studio-home'
import { configureEarlyDesktopStorage } from '../../packages/desktop/src/main/desktop-storage-bootstrap'
import { deviceInstanceLaunch } from '../../packages/desktop/src/main/device-instance'
import { createPowerShellShimContent } from '../../packages/desktop/src/main/cli-shim'

const tempRoots: string[] = []

function makeTempHome(): string {
  const root = mkdtempSync(join(tmpdir(), 'ekko-desktop-home-test-'))
  tempRoots.push(root)
  return root
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('Desktop data directory resolution', () => {
  it('resolves explicit overrides, legacy fallback, dual-directory precedence, and default ~/.ekko-studio without migrating data', () => {
    expect(DEFAULT_STUDIO_HOME_DIR_NAME).toBe('.ekko-studio')
    expect(LEGACY_STUDIO_HOME_DIR_NAME).toBe('.hermes-web-ui')

    const userHome = makeTempHome()
    const legacyDir = join(userHome, '.hermes-web-ui')
    const newDir = join(userHome, '.ekko-studio')

    // 1. Neither exists -> default .ekko-studio (without creating directories)
    expect(resolveStudioHome({}, userHome)).toBe(resolve(newDir))
    expect(existsSync(newDir)).toBe(false)
    expect(existsSync(legacyDir)).toBe(false)

    // 2. Only new exists -> .ekko-studio
    mkdirSync(newDir, { recursive: true })
    writeFileSync(join(newDir, 'new.txt'), 'new-data')
    expect(resolveStudioHome({}, userHome)).toBe(resolve(newDir))

    // 3. Both exist -> prefer legacy .hermes-web-ui, untouched
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(join(legacyDir, 'legacy.txt'), 'legacy-data')
    expect(resolveStudioHome({}, userHome)).toBe(resolve(legacyDir))
    expect(readFileSync(join(legacyDir, 'legacy.txt'), 'utf8')).toBe('legacy-data')
    expect(readFileSync(join(newDir, 'new.txt'), 'utf8')).toBe('new-data')
    expect(existsSync(join(legacyDir, 'new.txt'))).toBe(false)
    expect(existsSync(join(newDir, 'legacy.txt'))).toBe(false)

    // 4. Explicit overrides always win: HERMES_WEB_UI_HOME > HERMES_WEBUI_STATE_DIR
    const customLegacy = join(userHome, 'custom-legacy')
    const customState = join(userHome, 'custom-state')

    expect(resolveStudioHome({
      HERMES_WEB_UI_HOME: customLegacy,
      HERMES_WEBUI_STATE_DIR: customState,
    }, userHome)).toBe(resolve(customLegacy))

    expect(resolveStudioHome({
      HERMES_WEB_UI_HOME: '   ',
      HERMES_WEBUI_STATE_DIR: customState,
    }, userHome)).toBe(resolve(customState))

    expect(resolveStudioHome({
      HERMES_WEBUI_STATE_DIR: customState,
    }, userHome)).toBe(resolve(customState))
  })

  it('aligns configureEarlyDesktopStorage with resolveStudioHome for remote sessions and overrides', () => {
    const userHome = makeTempHome()
    const legacyDir = join(userHome, '.hermes-web-ui')
    const newDir = join(userHome, '.ekko-studio')

    // New directory only with saved remote server
    mkdirSync(newDir, { recursive: true })
    writeFileSync(join(newDir, 'desktop-remote-server.json'), JSON.stringify({ serverUrl: 'https://studio.example.com' }))

    const calls: Array<[string, string]> = []
    const host = { setPath: (name: string, value: string) => { calls.push([name, value]) } }
    configureEarlyDesktopStorage(host, {}, userHome)
    expect(calls).toEqual([['sessionData', resolve(newDir)]])

    // Both exist -> legacy directory is checked and selected
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(join(legacyDir, 'desktop-remote-server.json'), JSON.stringify({ serverUrl: 'https://legacy.example.com' }))
    calls.length = 0
    configureEarlyDesktopStorage(host, {}, userHome)
    expect(calls).toEqual([['sessionData', resolve(legacyDir)]])

    // Explicit HERMES_WEBUI_STATE_DIR override
    const stateDir = join(userHome, 'explicit-state')
    calls.length = 0
    configureEarlyDesktopStorage(host, {
      HERMES_WEBUI_STATE_DIR: stateDir,
      EKKO_STUDIO_DESKTOP_SERVER_URL: 'https://override.example.com',
    }, userHome)
    expect(calls).toEqual([['sessionData', resolve(stateDir)]])
  })

  it('propagates HERMES_WEB_UI_HOME and HERMES_WEBUI_STATE_DIR for device instances without adding EKKO_STUDIO_HOME', () => {
    const userHome = makeTempHome()
    const launch = deviceInstanceLaunch({
      home: join(userHome, '.ekko-studio'),
      userData: join(userHome, 'userData'),
      serverUrl: 'https://remote.example.com',
      devices: [],
      env: {},
      argv: ['electron', 'main.js'],
      packaged: false,
    })

    expect(launch.env.EKKO_STUDIO_HOME).toBeUndefined()
    expect(launch.env.HERMES_WEB_UI_HOME).toBe(launch.home)
    expect(launch.env.HERMES_WEBUI_STATE_DIR).toBe(launch.home)
  })

  it('generates Windows CLI forwarder with identical home precedence', () => {
    const ps1 = createPowerShellShimContent('C:\\Program Files\\Ekko Studio\\Ekko Studio.exe', 'x64', '0.22.5')
    const match = ps1.match(/\$CliForwarder = \[System\.Text\.Encoding\]::UTF8\.GetString\(\[System\.Convert\]::FromBase64String\('([^']+)'\)\)/)
    expect(match?.[1]).toBeTruthy()

    const forwarderCode = Buffer.from(match![1], 'base64').toString('utf8')
    const userHome = makeTempHome()
    const evalResolvedHome = (env: Record<string, string>) => {
      // Stop right after `webUiHome` is computed so we do not spawn python.
      const cutIndex = forwarderCode.indexOf("let runtime=")
      expect(cutIndex).toBeGreaterThan(0)
      const snippet = `${forwarderCode.slice(0, cutIndex)};console.log(webUiHome)`
      return execFileSync(process.execPath, ['-e', snippet], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH || '',
          HOME: userHome,
          USERPROFILE: userHome,
          ...env,
        },
      }).trim()
    }

    // Fresh home -> .ekko-studio
    expect(evalResolvedHome({})).toBe(resolve(userHome, '.ekko-studio'))

    // Both exist -> legacy .hermes-web-ui
    mkdirSync(join(userHome, '.ekko-studio'), { recursive: true })
    mkdirSync(join(userHome, '.hermes-web-ui'), { recursive: true })
    expect(evalResolvedHome({})).toBe(resolve(userHome, '.hermes-web-ui'))

    // Explicit HERMES_WEB_UI_HOME wins; whitespace-only falls back to HERMES_WEBUI_STATE_DIR
    const custom = join(userHome, 'win-explicit')
    const stateFallback = join(userHome, 'win-state-fallback')
    expect(evalResolvedHome({
      HERMES_WEB_UI_HOME: custom,
      HERMES_WEBUI_STATE_DIR: stateFallback,
    })).toBe(resolve(custom))
    expect(evalResolvedHome({
      HERMES_WEB_UI_HOME: '   ',
      HERMES_WEBUI_STATE_DIR: stateFallback,
    })).toBe(resolve(stateFallback))
  })

  it('checks legacy, new, and explicit studio homes in Windows NSIS installer process cleanup', () => {
    const nsh = readFileSync(resolve('packages/desktop/build/installer.nsh'), 'utf8')
    expect(nsh).toContain("$$env:HERMES_WEB_UI_HOME")
    expect(nsh).toContain("$$env:HERMES_WEBUI_STATE_DIR")
    expect(nsh).toContain("'.hermes-web-ui'")
    expect(nsh).toContain("'.ekko-studio'")
  })
})

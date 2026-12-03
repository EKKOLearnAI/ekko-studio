import { execFile, execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)
import {
  DEFAULT_STUDIO_HOME_DIR_NAME,
  LEGACY_STUDIO_HOME_DIR_NAME,
  getWebUiHome,
} from '../../packages/server/src/modules/studio/public/config'
import {
  DEFAULT_STUDIO_HOME_DIR_NAME as BIN_DEFAULT_DIR_NAME,
  LEGACY_STUDIO_HOME_DIR_NAME as BIN_LEGACY_DIR_NAME,
  resolveStudioHome,
} from '../../bin/studio-home.mjs'
import { pluginHome } from '../../bin/plugin-development.mjs'

const tempRoots: string[] = []

function makeTempHome(): string {
  const root = mkdtempSync(join(tmpdir(), 'ekko-studio-home-test-'))
  tempRoots.push(root)
  return root
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('Studio data directory resolution (Server, CLI, MCP, Docker entrypoint)', () => {
  it('uses consistent directory name constants across server and bin entrypoints', () => {
    expect(DEFAULT_STUDIO_HOME_DIR_NAME).toBe('.ekko-studio')
    expect(LEGACY_STUDIO_HOME_DIR_NAME).toBe('.hermes-web-ui')
    expect(BIN_DEFAULT_DIR_NAME).toBe(DEFAULT_STUDIO_HOME_DIR_NAME)
    expect(BIN_LEGACY_DIR_NAME).toBe(LEGACY_STUDIO_HOME_DIR_NAME)
  })

  it('prefers explicit environment overrides in order: EKKO_STUDIO_HOME > HERMES_WEB_UI_HOME > HERMES_WEBUI_STATE_DIR', () => {
    const userHome = makeTempHome()
    mkdirSync(join(userHome, '.hermes-web-ui'), { recursive: true })
    mkdirSync(join(userHome, '.ekko-studio'), { recursive: true })

    const explicitNew = join(userHome, 'custom-ekko')
    const explicitLegacy = join(userHome, 'custom-legacy')
    const explicitState = join(userHome, 'custom-state')

    const resolvers = [
      (env: Record<string, string | undefined>) => getWebUiHome(env, userHome),
      (env: Record<string, string | undefined>) => resolveStudioHome(env, userHome),
      (env: Record<string, string | undefined>) => pluginHome(env, userHome),
    ]

    for (const resolveHome of resolvers) {
      expect(resolveHome({
        EKKO_STUDIO_HOME: explicitNew,
        HERMES_WEB_UI_HOME: explicitLegacy,
        HERMES_WEBUI_STATE_DIR: explicitState,
      })).toBe(resolve(explicitNew))

      expect(resolveHome({
        EKKO_STUDIO_HOME: '   ',
        HERMES_WEB_UI_HOME: explicitLegacy,
        HERMES_WEBUI_STATE_DIR: explicitState,
      })).toBe(resolve(explicitLegacy))

      expect(resolveHome({
        EKKO_STUDIO_HOME: '',
        HERMES_WEB_UI_HOME: '',
        HERMES_WEBUI_STATE_DIR: explicitState,
      })).toBe(resolve(explicitState))
    }
  })

  it('defaults to ~/.ekko-studio on a fresh home without creating or mutating directories', () => {
    const userHome = makeTempHome()
    const expected = resolve(userHome, '.ekko-studio')

    expect(getWebUiHome({}, userHome)).toBe(expected)
    expect(resolveStudioHome({}, userHome)).toBe(expected)
    expect(pluginHome({}, userHome)).toBe(expected)
    expect(existsSync(expected)).toBe(false)
    expect(existsSync(join(userHome, '.hermes-web-ui'))).toBe(false)
  })

  it('keeps using ~/.hermes-web-ui when only the legacy directory exists and does not create ~/.ekko-studio', () => {
    const userHome = makeTempHome()
    const legacyDir = join(userHome, '.hermes-web-ui')
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(join(legacyDir, 'marker.txt'), 'legacy-only')

    expect(getWebUiHome({}, userHome)).toBe(resolve(legacyDir))
    expect(resolveStudioHome({}, userHome)).toBe(resolve(legacyDir))
    expect(pluginHome({}, userHome)).toBe(resolve(legacyDir))
    expect(existsSync(join(userHome, '.ekko-studio'))).toBe(false)
    expect(readFileSync(join(legacyDir, 'marker.txt'), 'utf8')).toBe('legacy-only')
  })

  it('uses ~/.ekko-studio when only the new directory exists', () => {
    const userHome = makeTempHome()
    const newDir = join(userHome, '.ekko-studio')
    mkdirSync(newDir, { recursive: true })
    writeFileSync(join(newDir, 'marker.txt'), 'new-only')

    expect(getWebUiHome({}, userHome)).toBe(resolve(newDir))
    expect(resolveStudioHome({}, userHome)).toBe(resolve(newDir))
    expect(pluginHome({}, userHome)).toBe(resolve(newDir))
    expect(existsSync(join(userHome, '.hermes-web-ui'))).toBe(false)
    expect(readFileSync(join(newDir, 'marker.txt'), 'utf8')).toBe('new-only')
  })

  it('prefers ~/.hermes-web-ui when both directories exist without merging, moving, or overwriting either', () => {
    const userHome = makeTempHome()
    const legacyDir = join(userHome, '.hermes-web-ui')
    const newDir = join(userHome, '.ekko-studio')
    mkdirSync(legacyDir, { recursive: true })
    mkdirSync(newDir, { recursive: true })
    writeFileSync(join(legacyDir, 'only-legacy.txt'), 'keep-legacy')
    writeFileSync(join(newDir, 'only-new.txt'), 'keep-new')

    expect(getWebUiHome({}, userHome)).toBe(resolve(legacyDir))
    expect(resolveStudioHome({}, userHome)).toBe(resolve(legacyDir))
    expect(pluginHome({}, userHome)).toBe(resolve(legacyDir))

    // Neither directory is merged, moved, or overwritten.
    expect(readFileSync(join(legacyDir, 'only-legacy.txt'), 'utf8')).toBe('keep-legacy')
    expect(existsSync(join(legacyDir, 'only-new.txt'))).toBe(false)
    expect(readFileSync(join(newDir, 'only-new.txt'), 'utf8')).toBe('keep-new')
    expect(existsSync(join(newDir, 'only-legacy.txt'))).toBe(false)
  })

  it('falls back to ~/.ekko-studio when ~/.hermes-web-ui is a regular file rather than a directory', () => {
    const userHome = makeTempHome()
    writeFileSync(join(userHome, '.hermes-web-ui'), 'not-a-directory')

    expect(getWebUiHome({}, userHome)).toBe(resolve(userHome, '.ekko-studio'))
    expect(resolveStudioHome({}, userHome)).toBe(resolve(userHome, '.ekko-studio'))
  })

  it('treats a symlink pointing to an existing directory as a legacy directory', () => {
    if (process.platform === 'win32') return
    const userHome = makeTempHome()
    const actualDir = join(userHome, 'actual-legacy-storage')
    mkdirSync(actualDir, { recursive: true })
    symlinkSync(actualDir, join(userHome, '.hermes-web-ui'))

    expect(getWebUiHome({}, userHome)).toBe(resolve(userHome, '.hermes-web-ui'))
    expect(resolveStudioHome({}, userHome)).toBe(resolve(userHome, '.hermes-web-ui'))
  })

  it('resolves plugin CLI registry consistently via bin/hermes-web-ui.mjs subprocess', () => {
    const userHome = makeTempHome()
    const cli = resolve('bin/hermes-web-ui.mjs')
    const baseEnv = { ...process.env, HOME: userHome, USERPROFILE: userHome }
    delete baseEnv.EKKO_STUDIO_HOME
    delete baseEnv.HERMES_WEB_UI_HOME
    delete baseEnv.HERMES_WEBUI_STATE_DIR

    const runList = (extraEnv: Record<string, string> = {}) => JSON.parse(
      execFileSync(process.execPath, [cli, 'plugins', 'list'], {
        encoding: 'utf8',
        env: { ...baseEnv, ...extraEnv },
      }),
    ) as { registry: string }

    // Fresh home -> .ekko-studio
    expect(runList().registry).toBe(join(userHome, '.ekko-studio', 'plugins', 'development'))

    // Both exist -> legacy .hermes-web-ui wins
    mkdirSync(join(userHome, '.ekko-studio'), { recursive: true })
    mkdirSync(join(userHome, '.hermes-web-ui'), { recursive: true })
    expect(runList().registry).toBe(join(userHome, '.hermes-web-ui', 'plugins', 'development'))

    // Explicit EKKO_STUDIO_HOME wins over both directories and legacy env vars
    const explicit = join(userHome, 'explicit-cli-home')
    expect(runList({
      EKKO_STUDIO_HOME: explicit,
      HERMES_WEB_UI_HOME: join(userHome, 'ignored-legacy-env'),
    }).registry).toBe(join(explicit, 'plugins', 'development'))
  })

  it('resolves Docker entrypoint STUDIO_HOME and NPM_CONFIG_PREFIX consistently in bin/start-studio-all.sh', () => {
    if (process.platform === 'win32') return
    const userHome = makeTempHome()
    const script = readFileSync(resolve('bin/start-studio-all.sh'), 'utf8')
    const probeScript = script.replace(
      /exec node "\$SCRIPT_DIR\/\.\.\/dist\/server\/index\.js" "\$@"/,
      'printf "%s\\n%s\\n%s\\n" "$STUDIO_HOME" "$NPM_CONFIG_PREFIX" "$PATH"',
    )

    const runProbe = (extraEnv: Record<string, string> = {}) => {
      const env: Record<string, string | undefined> = {
        PATH: '/usr/bin:/bin',
        HOME: userHome,
        ...extraEnv,
      }
      const stdout = execFileSync('bash', ['-c', probeScript], {
        encoding: 'utf8',
        env,
      })
      const [studioHome, npmPrefix, pathValue] = stdout.trim().split('\n')
      return { studioHome, npmPrefix, pathValue }
    }

    // Fresh home -> .ekko-studio and derived NPM_CONFIG_PREFIX
    const fresh = runProbe()
    expect(fresh.studioHome).toBe(join(userHome, '.ekko-studio'))
    expect(fresh.npmPrefix).toBe(join(userHome, '.ekko-studio', 'coding-agent', 'npm'))
    expect(fresh.pathValue.startsWith(`${fresh.npmPrefix}/bin:`)).toBe(true)

    // Legacy dir exists (including dual directory) -> .hermes-web-ui
    mkdirSync(join(userHome, '.ekko-studio'), { recursive: true })
    mkdirSync(join(userHome, '.hermes-web-ui'), { recursive: true })
    const dual = runProbe()
    expect(dual.studioHome).toBe(join(userHome, '.hermes-web-ui'))
    expect(dual.npmPrefix).toBe(join(userHome, '.hermes-web-ui', 'coding-agent', 'npm'))

    // Explicit EKKO_STUDIO_HOME overrides both directories and legacy vars
    const explicit = join(userHome, 'docker-explicit')
    const override = runProbe({
      EKKO_STUDIO_HOME: explicit,
      HERMES_WEB_UI_HOME: join(userHome, 'ignored'),
    })
    expect(override.studioHome).toBe(explicit)
    expect(override.npmPrefix).toBe(join(explicit, 'coding-agent', 'npm'))
  })

  it('reads tokens using the unified studio home precedence in ekko-studio-mcp and skill scripts', async () => {
    const userHome = makeTempHome()
    const receivedTokens: string[] = []
    const server = createServer((req, res) => {
      receivedTokens.push(String(req.headers.authorization || ''))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (req.url === '/api/openapi.json') {
        res.end(JSON.stringify({ info: { title: 'Test', version: '1.0.0' }, paths: {}, tags: [] }))
        return
      }
      const outPath = join(userHome, 'out.png')
      writeFileSync(outPath, 'fake-png-bytes')
      res.end(JSON.stringify({ ok: true, output_paths: [outPath] }))
    })
    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()))
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    const baseUrl = `http://127.0.0.1:${port}`

    try {
      const baseEnv: Record<string, string | undefined> = {
        PATH: process.env.PATH || '',
        HOME: userHome,
        USERPROFILE: userHome,
        HERMES_WEB_UI_URL: baseUrl,
      }
      const callMcpOpenApi = async (extraEnv: Record<string, string> = {}) => {
        const input = [
          JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }),
          JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ekko_studio_api_openapi_get', arguments: {} } }),
        ].join('\n') + '\n'
        await new Promise<void>((resolveDone, rejectDone) => {
          const child = execFile(process.execPath, [resolve('bin/ekko-studio-mcp.mjs'), 'api'], {
            encoding: 'utf8',
            env: { ...baseEnv, ...extraEnv },
            timeout: 15_000,
          }, error => {
            if (error) rejectDone(error)
            else resolveDone()
          })
          child.stdin?.end(input)
        })
      }
      const callImageSkill = async (extraEnv: Record<string, string> = {}) => {
        await execFileAsync(process.execPath, [
          resolve('packages/ekko-agent/skills/image-gen/scripts/studio-image-gen.mjs'),
          '--mode', 'text',
          '--prompt', 'test prompt',
          '--timeout-ms', '10000',
        ], {
          encoding: 'utf8',
          env: { ...baseEnv, ...extraEnv },
          timeout: 15_000,
        })
      }

      // Only ~/.ekko-studio exists -> reads ~/.ekko-studio/.token
      mkdirSync(join(userHome, '.ekko-studio'), { recursive: true })
      writeFileSync(join(userHome, '.ekko-studio', '.token'), 'token-new\n')
      await callMcpOpenApi()
      await callImageSkill()
      expect(receivedTokens.slice(-2)).toEqual(['Bearer token-new', 'Bearer token-new'])

      // Both ~/.hermes-web-ui and ~/.ekko-studio exist -> legacy ~/.hermes-web-ui/.token wins
      mkdirSync(join(userHome, '.hermes-web-ui'), { recursive: true })
      writeFileSync(join(userHome, '.hermes-web-ui', '.token'), 'token-legacy\n')
      await callMcpOpenApi()
      await callImageSkill()
      expect(receivedTokens.slice(-2)).toEqual(['Bearer token-legacy', 'Bearer token-legacy'])

      // Explicit EKKO_STUDIO_HOME wins over both directories and HERMES_WEB_UI_HOME
      const explicitDir = join(userHome, 'explicit-token-home')
      mkdirSync(explicitDir, { recursive: true })
      writeFileSync(join(explicitDir, '.token'), 'token-explicit\n')
      await callMcpOpenApi({ EKKO_STUDIO_HOME: explicitDir, HERMES_WEB_UI_HOME: join(userHome, '.hermes-web-ui') })
      await callImageSkill({ EKKO_STUDIO_HOME: explicitDir, HERMES_WEB_UI_HOME: join(userHome, '.hermes-web-ui') })
      expect(receivedTokens.slice(-2)).toEqual(['Bearer token-explicit', 'Bearer token-explicit'])
    } finally {
      await new Promise<void>(resolveClose => server.close(() => resolveClose()))
    }
  })
})

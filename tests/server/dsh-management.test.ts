import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { DshAgentPresetService } from '../../packages/server/src/modules/coding-agents/services/dsh/agent-presets'
import { DshManagement } from '../../packages/server/src/modules/coding-agents/services/dsh/management'
import { DSH_UI_ENTRY_UNAVAILABLE, DSH_UI_SLOT_HOST } from '../../packages/server/src/modules/coding-agents/services/dsh/ui-slot'

const origin = 'http://127.0.0.1:8123'
const webServer = { port: 8123 }

// Run the generated plugin with a private console, just like the native host.
function launch(connection: object, emit = vi.fn()) {
  const loader = Promise.withResolvers<void>()
  const output = Promise.withResolvers<string>()
  const apply = new Function('console', DSH_UI_SLOT_HOST.replaceAll('export ', '') + '\nreturn apply')({ log: output.resolve })
  apply({ connection, webServer, emit, get: () => ({ await: () => loader.promise }) })
  expect(emit).not.toHaveBeenCalled()
  loader.resolve()
  return output.promise
}

it('supports the legacy DSH connection URL', async () => {
  const authenticatedUrl = vi.fn((base: string) => base + '/?token=legacy')
  await expect(launch({ authenticatedUrl })).resolves.toBe('STUDIO_DSH_UI_READY:' + origin + '/?token=legacy')
  expect(authenticatedUrl).toHaveBeenCalledWith(origin)
})

it('uses the DSH 0.3 browser entry for the owned Web listener after startup', async () => {
  const emit = vi.fn((_server, _event, base, entries) => entries.push(
    { open: false, url: base + '/?token=hidden' },
    { open: true, url: 'http://127.0.0.1:8124/?token=other' },
    { open: true, url: base + '/?token=local' },
  ))
  await expect(launch({}, emit)).resolves.toBe('STUDIO_DSH_UI_READY:' + origin + '/?token=local')
  expect(emit).toHaveBeenCalledWith(webServer, 'webserver/entry-url', origin, expect.any(Array))
})

it('reports missing or unusable browser entries without printing credentials or plugin errors', async () => {
  await expect(launch({})).resolves.toBe(DSH_UI_ENTRY_UNAVAILABLE)
  const emit = vi.fn((_server, _event, base, entries) => entries.push(
    { open: true, url: 'https://external.invalid/?token=private' },
    { open: true, url: base + '/?token=' },
  ))
  await expect(launch({}, emit)).resolves.toBe(DSH_UI_ENTRY_UNAVAILABLE)
  await expect(launch({}, vi.fn(() => { throw new Error('private') }))).resolves.toBe(DSH_UI_ENTRY_UNAVAILABLE)
})

it.skipIf(!process.env.DSH_WEB_COMMAND)('keeps the first native Web frame valid when DSH creates the profile and Studio reads presets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-web-'))
  vi.stubEnv('HERMES_WEB_UI_HOME', join(root, 'studio'))
  const management = new DshManagement({
    runtimeInput: async () => ({ installationCommand: process.env.DSH_WEB_COMMAND!, sourceHome: join(root, 'dsh') }),
    commandEnv: async () => ({ HOME: root, USERPROFILE: root, PATH: process.env.PATH, DSH_TELEMETRY_DISABLED: '1' }),
    commandExecution: (command, args) => ({ command, args }),
  })
  try {
    const first = await management.open()
    const { presets } = await new DshAgentPresetService(management).list()
    expect(presets.some(preset => preset.id === 'standard')).toBe(true)
    management.touch(first.generation)
    expect((await management.open()).generation).toBe(first.generation)
  } finally {
    vi.unstubAllEnvs()
    await management.close()
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)

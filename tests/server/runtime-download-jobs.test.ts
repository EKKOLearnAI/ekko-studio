import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, get, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { c as archive } from 'tar'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { downloadLimits } from '../../packages/server/src/modules/hermes/services/runtime/download-http'
import {
  getRuntimeVersionStatus, getVersionDownloadJob, readActiveVersionManifest, startRuntimeVersionDownload, startWebUiVersionDownload,
  type VersionDownloadJob,
} from '../../packages/server/src/modules/hermes/services/runtime/version-manager'

const config = vi.hoisted(() => ({ appHome: '' }))
vi.mock('../../packages/server/src/modules/studio/public/config', () => ({ config }))
vi.mock('../../packages/server/src/modules/studio/public/agent-status-registry', () => ({ updateAgentStatus: vi.fn() }))
vi.mock('../../packages/server/src/modules/studio/public/system-info', () => ({
  getHermesAgentVersion: async () => '', getHermesWebUiVersion: () => '0.8.47',
}))
vi.mock('../../packages/server/src/modules/hermes/services/runtime/discovery', () => ({ discoverHermesCliInstallations: async () => [] }))
vi.mock('../../packages/server/src/modules/hermes/services/runtime/path', () => ({ detectHermesHome: () => config.appHome }))
vi.mock('node:https', () => ({
  get: (url: URL, options: Parameters<typeof get>[1], callback: (res: IncomingMessage) => void) =>
    get(new URL(url.pathname + url.search, origin), options, callback),
}))

const version = '0.23.6'
const os = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : process.platform
const platform = `${os}-${process.arch}`
const runtimeName = `hermes-runtime-hermes-agent-${version}-${platform}.tar.gz`
const webName = 'hermes-web-ui-0.8.47.tar.gz'
const original = { ...downloadLimits }
let origin: string, root: string, contents: Buffer, paths: string[]
let serve: (res: ServerResponse, url: string) => void
const server = createServer((req, res) => {
  const url = req.url!
  paths.push(url)
  if (!url.endsWith('.json')) return serve(res, url)
  const web = url.includes('hermes-web-ui-')
  res.end(JSON.stringify({
    ...(web ? { webUiVersion: '0.8.47' } : { hermesAgentVersion: version, platform }),
    asset: {
      name: web ? webName : runtimeName, size: contents.length,
      sha256: createHash('sha256').update(contents).digest('hex'),
    },
  }))
})

function write(file: string, value = 'fixture') {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, value)
}

async function bundle(web = false, incomplete = false) {
  const dir = join(config.appHome, 'fixture')
  const files = web ? ['webui/package.json', 'webui/bin/hermes-web-ui.mjs', 'webui/dist/server/index.js']
    : process.platform === 'win32'
      ? ['python/venv/Scripts/python.exe', 'python/venv/Scripts/hermes.cmd', 'node/node.exe', 'git/cmd/git.exe']
      : ['python/venv/bin/python3', 'python/venv/bin/hermes', 'node/bin/node']
  for (const file of files) write(join(dir, file))
  if (web) {
    write(join(dir, 'webui/package.json'), JSON.stringify({ version: '0.8.47' }))
  } else {
    write(join(dir, 'runtime-manifest.json'), JSON.stringify({ schema: 1, hermesAgentVersion: version, platform }))
    write(join(dir, 'python/run_agent.py'))
    if (!incomplete) write(join(dir, 'python/cli.py'))
  }
  const file = join(config.appHome, 'bundle.tar.gz')
  await archive({ cwd: dir, file, gzip: true, portable: true }, ['.'])
  contents = readFileSync(file)
}

async function finished(job: VersionDownloadJob) {
  await vi.waitFor(() => {
    expect(['completed', 'failed']).toContain(getVersionDownloadJob(job.id)?.status)
  }, { interval: 10, timeout: 3000 })
  return getVersionDownloadJob(job.id)!
}

beforeAll(async () => {
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing fixture address')
  origin = `http://127.0.0.1:${address.port}`
  Object.assign(downloadLimits, { backoffMs: 2, attempts: 2, idleMs: 200 })
  vi.stubEnv('HERMES_WEB_UI_DOWNLOAD_BASE_URL', '')
  vi.stubEnv('HERMES_WEB_UI_DOWNLOAD_GITHUB_REPO', '')
})
beforeEach(() => {
  config.appHome = mkdtempSync(join(tmpdir(), 'runtime-job-'))
  root = join(config.appHome, 'desktop-runtime')
  paths = []
  serve = res => res.end(contents)
})
afterEach(() => rmSync(config.appHome, { recursive: true, force: true }))
afterAll(() => {
  Object.assign(downloadLimits, original)
  server.closeAllConnections()
  server.close()
  vi.unstubAllEnvs()
})

it('deduplicates active tasks, releases a truncated response and accepts a new source after failure', async () => {
  await bundle()
  serve = res => {
    res.writeHead(200, { 'content-length': contents.length })
    res.write(contents.subarray(0, 10))
    setTimeout(() => res.destroy(), 20)
  }
  const first = startRuntimeVersionDownload(version, 'cf', false)
  expect(startRuntimeVersionDownload('v' + version, 'github').id).toBe(first.id)
  expect(await finished(first)).toMatchObject({ status: 'failed', failedStage: 'download', errorCode: 'network' })
  expect(readActiveVersionManifest()).toBeNull()
  serve = res => res.end(contents)
  const second = startRuntimeVersionDownload(version, 'github')
  expect(second.id).not.toBe(first.id)
  expect(await finished(second)).toMatchObject({ status: 'completed', source: 'github', result: { active: true } })
  expect(readActiveVersionManifest()?.hermesRuntimeVersion).toBe(version)
})

it('reuses a verified whole archive, clears the target error and preserves other quarantined versions', async () => {
  await bundle()
  const file = join(root, runtimeName + '.download')
  mkdirSync(root)
  writeFileSync(file, contents)
  const previous = ['0.22.5', version].map(v => ({ version: v, directory: join(root, 'hermes', v, platform), reason: 'missing' }))
  write(join(root, 'active-version.json'), JSON.stringify({ schema: 1, runtimeValidationFailures: previous, runtimeActivationError: 'old' }))
  expect((await finished(startRuntimeVersionDownload(version, 'github'))).status).toBe('completed')
  expect(paths).toHaveLength(1)
  expect(existsSync(file)).toBe(false)
  expect(readActiveVersionManifest()).toMatchObject({ runtimeActivationError: '', runtimeValidationFailures: [previous[0]] })
})

it('retains a verified archive after extracted Agent files fail validation', async () => {
  await bundle(false, true)
  for (const source of ['cf', 'github'] as const) {
    expect(await finished(startRuntimeVersionDownload(version, source))).toMatchObject({ status: 'failed', errorCode: 'extract' })
  }
  expect(paths.filter(p => p.endsWith('.tar.gz'))).toHaveLength(1)
  expect(readFileSync(join(root, runtimeName + '.download'))).toEqual(contents)
  expect(readActiveVersionManifest()).toBeNull()
})

it('never returns signed redirects, upstream text or authorization details in a failed job', async () => {
  await bundle()
  serve = (res, url) => url.includes('private')
    ? res.writeHead(403).end('arbitrary response body')
    : res.writeHead(302, { location: '/private?signature=secret' }).end()
  const job = await finished(startRuntimeVersionDownload(version, 'cf'))
  expect(job).toMatchObject({ errorCode: 'denied', httpStatus: 403, failedStage: 'download' })
  expect(JSON.stringify(job)).not.toMatch(/signature|private|secret|arbitrary|https?:/)
})

it('uses the same fallback and verification for Web UI without activating a Runtime', async () => {
  await bundle(true)
  serve = (res, url) => url.includes('/releases/') ? res.writeHead(503).end() : res.end(contents)
  const job = await finished(startWebUiVersionDownload('v0.8.47', 'github'))
  expect(job).toMatchObject({ status: 'completed', kind: 'webui', source: 'cf', result: { active: false } })
  expect(existsSync(join(root, 'webui/0.8.47/dist/server/index.js'))).toBe(true)
  expect(existsSync(join(root, webName + '.download'))).toBe(false)
  expect(readActiveVersionManifest()).toBeNull()
})

it('does not echo a configured inventory URL or a response parse error', async () => {
  vi.stubEnv('HERMES_WEB_UI_VERSION_MANIFEST_URL', 'https://secret:secret@example.invalid/file?signature=secret')
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response('secret')))
  try {
    const status = await getRuntimeVersionStatus()
    expect(status.remoteError).toBeTruthy()
    expect(JSON.stringify(status)).not.toMatch(/secret|signature/)
  } finally {
    vi.unstubAllGlobals()
    vi.stubEnv('HERMES_WEB_UI_VERSION_MANIFEST_URL', '')
  }
})

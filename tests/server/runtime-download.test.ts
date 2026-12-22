import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, get, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { DownloadBudget, DownloadError, downloadLimits, retryAfterMs } from '../../packages/server/src/modules/hermes/services/runtime/download-http'
import { downloadPackage, type TransferProgress, type VersionDownloadSource } from '../../packages/server/src/modules/hermes/services/runtime/version-download'

// Keep the real HTTP parser, redirects, aborts, stream pipeline and files. Neither origin leaves loopback.
vi.mock('node:https', () => ({
  get: (url: URL, options: Parameters<typeof get>[1], callback: (res: IncomingMessage) => void) =>
    get(new URL(url.pathname + url.search, origin), options, callback),
}))

const payload = Buffer.from('a test archive split across multiple sockets')
const version = '0.23.6'
const platform = 'win-x64'
const asset = {
  name: `hermes-runtime-hermes-agent-${version}-${platform}.tar.gz`,
  sha256: createHash('sha256').update(payload).digest('hex'),
  size: payload.length,
}
const manifest = { hermesAgentVersion: version, platform, asset }
const part = 9
const contentRange = `bytes ${part}-${payload.length - 1}/${payload.length}`
type Reply = (res: ServerResponse, req: IncomingMessage, source: VersionDownloadSource) => void
let root: string, file: string, origin: string, reply: Reply, resolve: Reply
let calls: string[], events: TransferProgress[]
const server = createServer((req, res) => {
  const source = req.url!.includes('/releases/download/') ? 'github' : 'cf'
  const json = req.url!.endsWith('.json')
  calls.push(`${source}-${json ? 'manifest' : 'asset'}`)
  if (json) resolve(res, req, source)
  else reply(res, req, source)
})

beforeAll(async () => {
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing fixture address')
  origin = `http://127.0.0.1:${address.port}`
})
beforeEach(() => {
  vi.stubEnv('HERMES_WEB_UI_DOWNLOAD_BASE_URL', '')
  vi.stubEnv('HERMES_WEB_UI_DOWNLOAD_GITHUB_REPO', '')
  root = mkdtempSync(join(tmpdir(), 'runtime-download-'))
  file = join(root, asset.name + '.download')
  calls = []
  events = []
  resolve = res => res.end(JSON.stringify(manifest))
  reply = res => res.end(payload)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})
afterAll(() => {
  server.closeAllConnections()
  server.close()
})

const limits = { ...downloadLimits, backoffMs: 2, waitMs: 100, headersMs: 500, idleMs: 500 }
function run(source: VersionDownloadSource = 'cf', allowFallback = false, overrides = {}) {
  return downloadPackage({ root, platform, version, source, allowFallback, progress: e => events.push(e) },
    new DownloadBudget({ ...limits, ...overrides }))
}

function interrupt(res: ServerResponse) {
  res.writeHead(200, { 'Content-Length': payload.length, ETag: '"stable"' })
  res.write(payload.subarray(0, part))
  setTimeout(() => res.destroy(), 20)
}
async function partial() {
  reply = interrupt
  await expect(run('cf', false, { attempts: 1 })).rejects.toMatchObject({ code: 'network' })
  expect(readFileSync(file)).toEqual(payload.subarray(0, part))
  calls = []
}

it('parses seconds and HTTP dates, ignores invalid values and never shortens an excessive wait', () => {
  const now = Date.UTC(2026, 11, 1)
  expect(retryAfterMs(' 17 ')).toBe(17_000)
  expect(retryAfterMs(new Date(now + 4000).toUTCString(), now)).toBe(4000)
  expect(retryAfterMs(new Date(now - 4000).toUTCString(), now)).toBe(0)
  for (const invalid of [undefined, '', '3.5', '-1', 'banana', '12/31/2026']) expect(retryAfterMs(invalid)).toBeUndefined()
  expect(retryAfterMs('9'.repeat(30))).toBeGreaterThan(limits.waitMs)
})

it('honors Retry-After across operations and stops when the shared budget runs out', async () => {
  const budget = new DownloadBudget({ ...limits, waitMs: 30 })
  const delays: number[] = []
  const attempt = vi.fn().mockRejectedValueOnce(new DownloadError('limited', 429, 20)).mockResolvedValue(1)
  await budget.retry(attempt, ms => delays.push(ms))
  attempt.mockRejectedValueOnce(new DownloadError('network', 503, 20))
  await expect(budget.retry(attempt, ms => delays.push(ms))).rejects.toMatchObject({ status: 503 })
  expect(delays).toEqual([20])
  expect(attempt).toHaveBeenCalledTimes(3)
})

it.each(['cf', 'github'] as const)('falls back from %s on a throttled manifest without violating a long delay', async source => {
  resolve = (res, _, current) => current === source
    ? res.writeHead(429, { 'Retry-After': '5' }).end('private')
    : res.end(JSON.stringify(manifest))
  await run(source, true)
  const other = source === 'cf' ? 'github' : 'cf'
  expect(calls).toEqual([source + '-manifest', other + '-manifest', other + '-asset'])
  expect(events.at(-1)).toMatchObject({ source: other, stage: 'verify' })
})

it.each([undefined, 'bogus', '0'])('bounds repeated 429 on both sources with Retry-After %s', async header => {
  resolve = res => res.writeHead(429, header ? { 'Retry-After': header } : {}).end()
  await expect(run('github', true)).rejects.toMatchObject({ code: 'limited', status: 429 })
  expect(calls).toEqual([...Array(3).fill('github-manifest'), ...Array(3).fill('cf-manifest')])
  expect(events.filter(e => e.retryAt)).toHaveLength(4)
})

it.each(['explicit', 'mirror', 'repo'])('keeps %s source policy after repeated manifest 503', async policy => {
  if (policy === 'mirror') vi.stubEnv('HERMES_WEB_UI_DOWNLOAD_BASE_URL', origin)
  if (policy === 'repo') vi.stubEnv('HERMES_WEB_UI_DOWNLOAD_GITHUB_REPO', 'custom/repo')
  resolve = res => res.writeHead(503).end()
  await expect(run('cf', policy !== 'explicit')).rejects.toMatchObject({ status: 503 })
  expect(calls).toEqual(Array(3).fill('cf-manifest'))
})

it.each([404, 401, 403])('does not retry permanent manifest status %i', async status => {
  resolve = res => res.writeHead(status).end('private')
  await expect(run('cf', true)).rejects.toMatchObject({ status, code: status === 404 ? 'missing' : 'denied' })
  expect(calls).toHaveLength(1)
})

it('times out before headers and while a manifest body is stalled', async () => {
  resolve = () => {}
  await expect(run('cf', false, { headersMs: 50, attempts: 1 })).rejects.toMatchObject({ code: 'network' })
  resolve = res => res.write('{')
  await expect(run('cf', false, { manifestMs: 60, attempts: 1 })).rejects.toMatchObject({ code: 'network' })
})

it.each([429, 503])('retries asset %i then verifies the other mirror', async status => {
  reply = (res, _, src) => src === 'cf' ? res.writeHead(status).end() : res.end(payload)
  await run('cf', true)
  expect(calls).toEqual(['cf-manifest', 'cf-asset', 'cf-asset', 'cf-asset', 'github-manifest', 'github-asset'])
})

it('pins the digest even when the other source serves a valid but different manifest', async () => {
  resolve = (res, _, src) => res.end(JSON.stringify(src === 'cf' ? manifest
    : { ...manifest, asset: { ...asset, sha256: 'a'.repeat(64) } }))
  reply = res => res.writeHead(503).end()
  await expect(run('cf', true)).rejects.toMatchObject({ code: 'invalid' })
  expect(calls.at(-1)).toBe('github-manifest')
})

it.each([{ platform: 'linux-arm64' }, { hermesAgentVersion: '0.22.5' }, { asset: { ...asset, name: '../other' } },
  { asset: { ...asset, size: 0 } }, { asset: { ...asset, sha256: '' } }])('rejects unbound metadata %j', async patch => {
  resolve = res => res.end(JSON.stringify({ ...manifest, ...patch }))
  await expect(run('cf', true)).rejects.toMatchObject({ code: 'invalid' })
  expect(calls).toHaveLength(1)
})

it('bounds a reset before headers', async () => {
  reply = res => res.destroy()
  await expect(run()).rejects.toMatchObject({ code: 'network' })
  expect(calls).toHaveLength(4)
})

it('terminates an idle body and enforces a deadline even with a trickle of bytes', async () => {
  reply = res => res.write(payload.subarray(0, part))
  await expect(run('cf', false, { idleMs: 50, attempts: 1 })).rejects.toMatchObject({ code: 'network' })
  reply = res => {
    const interval = setInterval(() => res.write('a'), 15)
    res.on('close', () => clearInterval(interval))
  }
  await expect(run('cf', false, { totalMs: 140, attempts: 1 })).rejects.toMatchObject({ code: 'network' })
})

it('allows a slow progressing transfer and follows relative redirects', async () => {
  reply = (res, req) => {
    if (req.url !== '/final') return res.writeHead(302, { Location: '/final' }).end()
    res.write(payload.subarray(0, part))
    setTimeout(() => res.write(payload.subarray(part, part * 2)), 65)
    setTimeout(() => res.end(payload.subarray(part * 2)), 130)
  }
  await run('cf', false, { idleMs: 110 })
  expect(calls).toHaveLength(3)
  expect(readFileSync(file)).toEqual(payload)
})

it('does not retry or install corrupt data or leak remote text', async () => {
  reply = res => res.end(Buffer.alloc(payload.length, 0))
  await expect(run('cf', true)).rejects.toMatchObject({ code: 'checksum' })
  expect(calls).toHaveLength(2)
  expect(existsSync(file)).toBe(false)
})

it('does not retry filesystem failures', async () => {
  mkdirSync(file)
  await expect(run('cf', true)).rejects.toMatchObject({ code: 'disk' })
  expect(calls).toHaveLength(1)
})

it.each(['disconnect', 'short'])('resumes a %s in the same job using a validated 206', async mode => {
  const ranges: (string | undefined)[] = []
  reply = (res, req) => {
    ranges.push(req.headers.range)
    if (ranges.length === 1) {
      if (mode === 'disconnect') interrupt(res)
      else res.end(payload.subarray(0, part))
    } else res.writeHead(206, { 'Content-Range': contentRange }).end(payload.subarray(part))
  }
  await run()
  expect(ranges).toEqual([undefined, 'bytes=9-'])
  expect(readFileSync(file)).toEqual(payload)
  expect(events.some(e => e.receivedBytes === part)).toBe(true)
})

it('resumes across jobs with a strong If-Range and truncates on a full 200', async () => {
  await partial()
  let headers
  reply = (res, req) => { headers = req.headers; res.end(payload) }
  await run()
  expect(headers).toMatchObject({ range: 'bytes=9-', 'if-range': '"stable"' })
  expect(readFileSync(file)).toEqual(payload)
})

it.each(['bytes 8-43/44', 'bytes 9-41/44', 'bytes 9-43/99', 'wrong ETag', '416'])('restarts without appending %s', async issue => {
  await partial()
  const ranges: (string | undefined)[] = []
  reply = (res, req) => {
    ranges.push(req.headers.range)
    if (!req.headers.range) return res.end(payload)
    if (issue === '416') return res.writeHead(416, { 'Content-Range': `bytes */${payload.length}` }).end()
    res.writeHead(206, { 'Content-Range': issue === 'wrong ETag' ? contentRange : issue, ETag: issue === 'wrong ETag' ? '"changed"' : '"stable"' }).end('wrong')
  }
  await run()
  expect(ranges).toEqual(['bytes=9-', undefined])
  expect(readFileSync(file)).toEqual(payload)
})

it.each(['metadata', 'missing', 'partial', 'full'])('discards a damaged %s cache', async damage => {
  await partial()
  if (damage === 'metadata') writeFileSync(file + '.json', '{')
  if (damage === 'missing') rmSync(file + '.json')
  if (damage === 'partial') writeFileSync(file, Buffer.alloc(part))
  if (damage === 'full') writeFileSync(file, Buffer.alloc(payload.length))
  let range
  reply = (res, req) => { range = req.headers.range; res.end(payload) }
  await run()
  expect(range).toBeUndefined()
  expect(readFileSync(file)).toEqual(payload)
})

it('retries a manifest after an interrupted response body', async () => {
  resolve = res => {
    if (calls.length > 1) return res.end(JSON.stringify(manifest))
    res.writeHead(200, { 'Content-Length': 400 })
    res.write('{')
    setTimeout(() => res.destroy(), 20)
  }
  await run()
  expect(calls).toEqual(['cf-manifest', 'cf-manifest', 'cf-asset'])
})

it('checks the entire file before accepting a 416 for a completed cache', async () => {
  await partial()
  reply = res => {
    writeFileSync(file, payload)
    res.writeHead(416, { 'Content-Range': `bytes */${payload.length}` }).end()
  }
  await run()
  expect(calls).toHaveLength(2)
  expect(readFileSync(file)).toEqual(payload)
})

it('does not mix assets when a second manifest changes size after a disconnect', async () => {
  resolve = (res, _, src) => res.end(JSON.stringify(src === 'cf' ? manifest
    : { ...manifest, asset: { ...asset, size: payload.length + 1 } }))
  reply = interrupt
  await expect(run('cf', true, { attempts: 1 })).rejects.toMatchObject({ code: 'invalid' })
  expect(calls).toEqual(['cf-manifest', 'cf-asset', 'github-manifest'])
  expect(readFileSync(file)).toEqual(payload.subarray(0, part))
})

it('keeps the verified prefix across official sources but never forwards the original ETag', async () => {
  let headers
  reply = (res, req, src) => {
    if (src === 'cf') return interrupt(res)
    headers = req.headers
    res.writeHead(206, { 'Content-Range': contentRange, ETag: '"other"' }).end(payload.subarray(part))
  }
  await run('cf', true, { attempts: 1 })
  expect(headers).toMatchObject({ range: `bytes=${part}-` })
  expect(headers).not.toHaveProperty('if-range')
  expect(readFileSync(file)).toEqual(payload)
})

it('enforces the attempt deadline on a continuously active socket', async () => {
  resolve = res => {
    const timer = setInterval(() => res.write(' '), 10)
    res.once('close', () => clearInterval(timer))
  }
  await expect(run('cf', false, { totalMs: 110, manifestMs: 500 })).rejects.toMatchObject({ code: 'network' })
  expect(calls).toHaveLength(1)
})

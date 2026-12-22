import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { DownloadBudget, DownloadError, downloadError } from './download-http'

export type VersionDownloadSource = 'cf' | 'github'
export interface TransferProgress {
  stage: 'resolve' | 'download' | 'verify'
  source: VersionDownloadSource
  customSource: boolean
  retryAt?: number
  receivedBytes?: number
  totalBytes?: number
  percent?: number
}

interface PackageRequest {
  version: string
  platform?: string // absent for the platform-independent Web UI
  root: string
  source: VersionDownloadSource
  allowFallback: boolean
  progress: (event: TransferProgress) => void
}

interface Asset {
  name: string
  sha256: string
  size: number
}

interface PartialFile {
  identity: string
  source: VersionDownloadSource
  etag?: string
  length: number
  prefixHash: string
}

async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function readManifest(budget: DownloadBudget, url: string, request: PackageRequest): Promise<Asset> {
  return budget.get(url, {}, true, async response => {
    const chunks: Buffer[] = []
    let length = 0
    for await (const chunk of response) {
      length += chunk.length
      if (length > 1024 * 1024) throw new DownloadError('invalid')
      chunks.push(chunk)
    }
    if (!response.complete) throw new DownloadError('network')
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const { version, platform } = request
    const expected = platform
      ? `hermes-runtime-hermes-agent-${version}-${platform}.tar.gz`
      : `hermes-web-ui-${version}.tar.gz`
    const asset = data?.asset
    if (asset?.name !== expected || !Number.isSafeInteger(asset.size) || asset.size <= 0
      || typeof asset.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(asset.sha256)
      || (platform ? data.hermesAgentVersion !== version || data.platform !== platform : data.webUiVersion !== version)) {
      throw new DownloadError('invalid')
    }
    return { name: expected, size: asset.size, sha256: asset.sha256.toLowerCase() }
  })
}

function strongETag(value?: string): string | undefined {
  return typeof value === 'string' && /^"[\x21\x23-\x7e]{1,256}"$/.test(value) ? value : undefined
}

function discard(file: string): void {
  rmSync(`${file}.json`, { force: true })
  rmSync(file, { force: true })
}

async function cachedOffset(file: string, asset: Asset, identity: string, source: VersionDownloadSource, verify: () => void) {
  if (!existsSync(file)) return { offset: 0 }
  const stat = lstatSync(file)
  if (!stat.isFile()) throw new DownloadError('disk')
  if (stat.size === asset.size) {
    verify()
    if (await hashFile(file) === asset.sha256) return { offset: stat.size }
  }
  if (stat.size > 0 && stat.size < asset.size && existsSync(`${file}.json`)) {
    let meta: PartialFile | undefined
    try {
      meta = JSON.parse(readFileSync(`${file}.json`, 'utf8'))
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
    if (meta?.identity === identity && meta.length === stat.size && await hashFile(file) === meta.prefixHash) {
      return { offset: stat.size, etag: meta.source === source ? strongETag(meta.etag) : undefined }
    }
  }
  discard(file)
  return { offset: 0 }
}

async function transfer(
  budget: DownloadBudget, url: string, asset: Asset, file: string, identity: string,
  source: VersionDownloadSource, progress: (received: number) => void, verify: () => void,
): Promise<void> {
  const { offset, etag } = await cachedOffset(file, asset, identity, source, verify)
  if (offset === asset.size) return
  progress(offset)
  const headers: Record<string, string> = {}
  if (offset) {
    headers.range = `bytes=${offset}-`
    if (etag) headers['if-range'] = etag
  }
  await budget.get(url, headers, false, async response => {
    const status = response.statusCode
    const range = response.headers['content-range']
    const validator = strongETag(response.headers.etag)
    const length = response.headers['content-length']
    // Never append a different representation, a shifted range or an unexpected partial response.
    if (status === 416 || (status === 206 && (!offset
      || range !== `bytes ${offset}-${asset.size - 1}/${asset.size}`
      || (etag && response.headers.etag && validator !== etag)
      || (length !== undefined && Number(length) !== asset.size - offset)))) {
      if (!offset) throw new DownloadError('invalid', status)
      if (status === 416 && range === `bytes */${asset.size}`
        && lstatSync(file).size === asset.size && await hashFile(file) === asset.sha256) return
      discard(file)
      // Spend a retry on a fresh GET, never loop on an unusable range.
      throw new DownloadError('network', status)
    }
    if (status === 200 && range) throw new DownloadError('invalid', status)
    const append = status === 206
    let received = append ? offset : 0
    if (!append) {
      discard(file)
      if (offset) progress(0)
    }
    const meter = new Transform({
      transform(chunk, _encoding, done) {
        received += chunk.length
        if (received > asset.size) return done(new DownloadError('checksum'))
        progress(received)
        done(null, chunk)
      },
    })
    try {
      await pipeline(response, meter, createWriteStream(file, { flags: append ? 'a' : 'wx' }))
      if (!response.complete || received < asset.size) throw new DownloadError('network')
    } catch (error) {
      const failure = downloadError(error, 'disk')
      if (failure.code === 'checksum') discard(file)
      if (failure.transient && existsSync(file)) {
        // pipeline has closed the writer. Only checkpoint bytes that actually reached disk.
        const meta: PartialFile = {
          identity, source, etag: validator || (append ? etag : undefined),
          length: lstatSync(file).size, prefixHash: await hashFile(file),
        }
        writeFileSync(`${file}.json`, JSON.stringify(meta))
      }
      throw failure
    }
  })
  verify()
  if (lstatSync(file).size !== asset.size || await hashFile(file) !== asset.sha256) {
    discard(file)
    throw new DownloadError('checksum')
  }
}

export function officialSourcesOnly(): boolean {
  return !process.env.HERMES_WEB_UI_DOWNLOAD_BASE_URL?.trim() && !process.env.HERMES_WEB_UI_DOWNLOAD_GITHUB_REPO?.trim()
}

export async function downloadPackage(request: PackageRequest, budget = new DownloadBudget()): Promise<string> {
  const { version, source, platform, root, progress } = request
  if (!/^[a-z0-9][a-z0-9.+_-]*$/i.test(version)) throw new DownloadError('invalid')
  const base = process.env.HERMES_WEB_UI_DOWNLOAD_BASE_URL?.trim()
  const repo = process.env.HERMES_WEB_UI_DOWNLOAD_GITHUB_REPO?.trim()
  const sources = [source]
  if (request.allowFallback && officialSourcesOnly()) sources.push(source === 'cf' ? 'github' : 'cf')
  const tag = platform ? `hermes-${version}-runtime` : `v${version}`
  const name = platform ? `hermes-runtime-${platform}.json` : `hermes-web-ui-${version}.json`
  let pinned: string | undefined
  for (const current of sources) {
    const prefix = current === 'cf'
      ? (base || 'https://download.ekkolearnai.com').replace(/\/$/, '')
      : `https://github.com/${repo || 'EKKOLearnAI/ekko-studio'}/releases/download`
    const url = (file: string) => `${prefix}/${encodeURIComponent(tag)}/${encodeURIComponent(file)}`
    const details = { source: current, customSource: Boolean(current === 'cf' ? base : repo) }
    const report = (stage: TransferProgress['stage'], retryIn?: number) =>
      progress({ ...details, stage, retryAt: retryIn ? Date.now() + retryIn : undefined })
    try {
      const asset = await budget.retry(() => {
        report('resolve')
        return readManifest(budget, url(name), request)
      }, ms => report('resolve', ms))
      const identity = JSON.stringify([tag, name, asset.name, asset.size, asset.sha256])
      if (pinned && pinned !== identity) throw new DownloadError('invalid')
      pinned = identity
      mkdirSync(root, { recursive: true })
      const file = join(root, `${asset.name}.download`)
      await budget.retry(() => {
        report('download')
        return transfer(budget, url(asset.name), asset, file, identity, current, received => {
          progress({ ...details, stage: 'download', receivedBytes: received, totalBytes: asset.size,
            percent: Math.min(99, received / asset.size * 100) })
        }, () => report('verify'))
      }, ms => report('download', ms))
      rmSync(`${file}.json`, { force: true })
      return file
    } catch (error) {
      const failure = downloadError(error, 'disk')
      if (!failure.transient || current === sources.at(-1)) throw failure
    }
  }
  throw new DownloadError('network')
}

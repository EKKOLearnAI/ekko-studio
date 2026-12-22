import { get as httpGet, type IncomingMessage } from 'node:http'
import { get as httpsGet } from 'node:https'
import { setTimeout as sleep } from 'node:timers/promises'

export type DownloadErrorCode = 'limited' | 'network' | 'missing' | 'denied' | 'invalid'
  | 'checksum' | 'disk' | 'extract' | 'install' | 'http'

// Never expose transport messages, response bodies or signed redirect URLs to the job API.
export class DownloadError extends Error {
  constructor(
    readonly code: DownloadErrorCode,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(`Download failed (${code}${status ? `, HTTP ${status}` : ''})`)
  }

  get transient(): boolean {
    return this.code === 'limited' || this.code === 'network'
  }
}

export function downloadError(error: unknown, fallback: DownloadErrorCode): DownloadError {
  if (error instanceof DownloadError) return error
  const code = (error as NodeJS.ErrnoException)?.code || ''
  if (/^(ENOSPC|EDQUOT|EACCES|EPERM|EROFS|EIO|EMFILE|ENFILE|EISDIR|ENOTDIR|ENOENT|EBUSY|EFBIG|ELOOP)$/.test(code)) {
    return new DownloadError('disk')
  }
  if (/^(ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ERR_STREAM_PREMATURE_CLOSE|ABORT_ERR)$/.test(code)) {
    return new DownloadError('network')
  }
  return new DownloadError(fallback)
}

export function retryAfterMs(header?: string, now = Date.now()): number | undefined {
  const value = header?.trim()
  if (!value) return
  if (/^\d+$/.test(value)) return Math.min(Number.MAX_SAFE_INTEGER, Number(value) * 1000)
  // Date.parse also accepts bare numbers, fractions and local dates.
  if (!/^[A-Za-z]{3,9}, .+ \d{2}:\d{2}:\d{2} GMT$|^[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/.test(value)) return
  const date = Date.parse(value.endsWith('GMT') ? value : value + ' GMT')
  if (Number.isFinite(date)) return Math.max(0, date - now)
}

function statusError(res: IncomingMessage): DownloadError {
  const status = res.statusCode || 0
  const code = status === 429 ? 'limited'
    : status === 404 ? 'missing'
    : status === 401 || status === 403 ? 'denied'
    : [408, 500, 502, 503, 504, 520, 521, 522, 523, 524].includes(status) ? 'network' : 'http'
  return new DownloadError(code, status, retryAfterMs(res.headers['retry-after']))
}

export const downloadLimits = {
  headersMs: 15_000,
  idleMs: 30_000,
  manifestMs: 25_000,
  totalMs: 2 * 60 * 60 * 1000,
  waitMs: 90_000,
  backoffMs: 1000,
  attempts: 3,
}

export type DownloadLimits = typeof downloadLimits

// One deadline and sleep budget across manifests, redirects, assets and both origins.
export class DownloadBudget {
  private readonly deadline: number
  private waiting: number

  constructor(private readonly limits: DownloadLimits = downloadLimits) {
    this.deadline = Date.now() + limits.totalMs
    this.waiting = limits.waitMs
  }

  async retry<T>(operation: () => Promise<T>, onWait: (ms: number) => void): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      if (Date.now() >= this.deadline) throw new DownloadError('network')
      try {
        return await operation()
      } catch (error) {
        const failure = downloadError(error, 'invalid')
        if (!failure.transient || attempt >= this.limits.attempts) throw failure
        const backoff = this.limits.backoffMs * 2 ** (attempt - 1)
        const delay = Math.max(failure.retryAfterMs ?? 0, Math.round(backoff * (0.5 + Math.random())))
        if (delay > this.waiting || Date.now() + delay >= this.deadline) throw failure
        this.waiting -= delay
        onWait(delay)
        await sleep(delay)
      }
    }
  }

  async get<T>(
    url: string,
    headers: Record<string, string>,
    manifest: boolean,
    consume: (response: IncomingMessage) => Promise<T>,
  ): Promise<T> {
    const remaining = this.deadline - Date.now()
    if (remaining <= 0) throw new DownloadError('network')
    const signal = AbortSignal.timeout(manifest ? Math.min(remaining, this.limits.manifestMs) : remaining)
    let target = new URL(url)
    for (let hop = 0; hop <= 5; hop++) {
      if (!['https:', 'http:'].includes(target.protocol)) throw new DownloadError('invalid')
      const get = target.protocol === 'https:' ? httpsGet : httpGet
      const res = await new Promise<IncomingMessage>((resolve, reject) => {
        const closed = () => {
          clearTimeout(timer)
          reject(new DownloadError('network'))
        }
        const req = get(target, { headers: { ...headers, 'accept-encoding': 'identity' }, signal }, response => {
          clearTimeout(timer)
          req.off('close', closed)
          response.setTimeout(this.limits.idleMs, () => response.destroy(new DownloadError('network')))
          resolve(response)
        })
        const timer = setTimeout(() => req.destroy(new DownloadError('network')), this.limits.headersMs)
        req.on('error', reject)
        req.once('close', closed)
      })
      try {
        const status = res.statusCode
        if (status && [301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          const next = new URL(res.headers.location, target)
          if (target.protocol === 'https:' && next.protocol !== 'https:') throw new DownloadError('invalid')
          target = next
          continue
        }
        if (status !== 200 && (manifest || (status !== 206 && status !== 416))) throw statusError(res)
        if (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') throw new DownloadError('invalid')
        return await consume(res)
      } finally {
        res.destroy()
      }
    }
    throw new DownloadError('http')
  }
}

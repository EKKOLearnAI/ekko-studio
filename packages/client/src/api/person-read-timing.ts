import { clientUuid } from '../utils/secure-uuid'
import { SLOW_PERSON_READ_MS, type personReadOperation } from '../../../shared/person-read'

export interface PersonReadTiming {
  requestId: string
  fetchStart?: number
  headersAt?: number
  status?: number
}

export async function timePersonRead<T>(
  operation: NonNullable<ReturnType<typeof personReadOperation>>,
  signal: AbortSignal | null | undefined,
  read: (timing: PersonReadTiming) => Promise<T>,
): Promise<T> {
  const start = performance.now()
  const timing: PersonReadTiming = { requestId: clientUuid() }
  let finished = false
  function finish(success: boolean) {
    if (finished) return
    finished = true
    signal?.removeEventListener('abort', abort)
    const timeout = signal?.aborted && signal.reason?.name === 'TimeoutError'
    const end = performance.now()
    if ((signal?.aborted && !timeout) || (success && end - start < SLOW_PERSON_READ_MS)) return
    const { requestId, fetchStart, headersAt, status } = timing
    console.warn('[person-read]', {
      operation, requestId, status, outcome: timeout ? 'timeout' : success ? 'slow' : 'error',
      stage: fetchStart === undefined ? 'auth' : headersAt === undefined ? 'fetch' : 'body',
      authMs: Math.round((fetchStart ?? end) - start),
      fetchMs: fetchStart === undefined ? undefined : Math.round((headersAt ?? end) - fetchStart),
      bodyMs: headersAt === undefined ? undefined : Math.round(end - headersAt),
      totalMs: Math.round(end - start),
    })
  }
  // A deadline can fire before desktop auth completes, before fetch even sees the signal.
  function abort() { finish(false) }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    signal?.throwIfAborted()
    const result = await read(timing)
    finish(true)
    return result
  } catch (error) {
    finish(false)
    throw error
  }
}

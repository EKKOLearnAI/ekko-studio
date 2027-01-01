import type { SessionSummary } from '@/api/studio/sessions'

type Page = {
  sessions: SessionSummary[]
  next_offset: number | null
  projects?: Array<{ id: string; name: string }>
  project_delete_mode?: string
}
type Intent = 'update' | 'reload' | 'more'

function batch(intent: Intent) {
  let resolve!: (result?: Promise<void>) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject, refresh: intent !== 'more', more: intent === 'more', controller: new AbortController() }
}

/** One reader per Bot sidebar. Notifications share a trailing pass, including after a failed read. */
export function createConversationList(options: {
  current: () => Pick<Page, 'sessions' | 'next_offset'>
  read: (offset: number, signal: AbortSignal) => Promise<Page>
  apply: (page: Page) => void
}) {
  type Batch = ReturnType<typeof batch>
  let active: Batch | undefined
  let pending: Batch | undefined
  let disposed = false

  async function readWindow(job: Batch): Promise<Page | undefined> {
    const current = options.current()
    let cursor = job.refresh ? 0 : current.next_offset
    if (cursor === null) return
    const rows = new Map((job.refresh ? [] : current.sessions).map(row => [row.id, row]))
    // If refresh and "older" coincide, reload the visible pages plus one more.
    const target = current.sessions.length + (job.more ? 1 : 0)
    const { signal } = job.controller
    let projects: Page['projects']
    let page: Page
    do {
      page = await options.read(cursor, signal)
      signal.throwIfAborted()
      if (Array.isArray(page.projects)) projects = page.projects
      for (const row of page.sessions) rows.set(row.id, row)
      if (page.next_offset !== null && page.next_offset <= cursor) throw new Error('Invalid conversation cursor')
      cursor = page.next_offset
    } while (cursor !== null && cursor < target)
    return { ...page, sessions: [...rows.values()], projects }
  }

  async function run(job: Batch) {
    active = job
    const { controller } = job
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.onabort = () => reject(controller.signal.reason)
    })
    const timer = setTimeout(() => controller.abort(new DOMException('Conversation read timed out', 'TimeoutError')), 15_000)
    try {
      const page = await Promise.race([readWindow(job), aborted])
      controller.signal.throwIfAborted()
      if (page) options.apply(page)
      job.resolve()
    } catch (error) {
      // A mutation invalidates the read. Its waiters need the replacement result too.
      if (disposed) job.resolve()
      else if (controller.signal.reason?.name === 'AbortError' && pending) job.resolve(pending.promise)
      else job.reject(error)
    } finally {
      clearTimeout(timer)
      controller.signal.onabort = null
      active = undefined
      if (pending) {
        const next = pending
        pending = undefined
        void run(next)
      }
    }
  }

  function load(intent: Intent = 'reload'): Promise<void> {
    if (disposed) return Promise.resolve()
    if (!active) {
      const job = batch(intent)
      void run(job)
      return job.promise
    }
    if (intent === 'more' && active.more) return active.promise
    pending ??= batch(intent)
    if (intent === 'more') pending.more = true
    else pending.refresh = true
    if (intent === 'reload') {
      pending.more ||= active.more
      active.controller.abort()
    }
    return pending.promise
  }

  function dispose() {
    disposed = true
    pending?.resolve()
    pending = undefined
    active?.controller.abort()
  }
  return { load, dispose }
}

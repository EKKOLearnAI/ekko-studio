const FRESH_FOR_MS = 5 * 60_000

/** Shares completed public readings and in-flight probes without retaining credentials. */
export class AgentTelemetryCache<T> {
  private readonly entries = new Map<string, { result: Promise<T>; expiresAt: number }>()

  read(key: string, collect: () => Promise<T>): Promise<T> {
    const now = Date.now()
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(id)
    }
    const cached = this.entries.get(key)
    if (cached) return cached.result

    const entry = { result: Promise.resolve().then(collect), expiresAt: Infinity }
    this.entries.set(key, entry)
    entry.result.then(
      () => { entry.expiresAt = Date.now() + FRESH_FOR_MS },
      () => { if (this.entries.get(key) === entry) this.entries.delete(key) },
    )
    return entry.result
  }

  invalidate(key?: string): void {
    if (key === undefined) this.entries.clear()
    else this.entries.delete(key)
  }
}

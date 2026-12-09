export interface FailedAuthLimiterOptions {
  /** Failures allowed per key inside one window before the key is blocked. */
  limit: number;
  /** Window length in milliseconds. The block lifts when the window ends. */
  windowMs: number;
  /** Clock, injectable for tests. */
  now?: () => number;
  /** Keys tracked before stale entries are swept. */
  maxEntries?: number;
}

interface Entry {
  failures: number;
  resetAt: number;
}

/**
 * In-memory, fixed-window counter of failed authentication attempts per client key (IP).
 *
 * Successful requests don't count. Because the server can only learn that a password is
 * wrong when the energy source rejects it, tool handlers report those failures through
 * `ToolContext.reportAuthFailure()`, which lands here too.
 */
export class FailedAuthLimiter {
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #maxEntries: number;
  readonly #entries = new Map<string, Entry>();

  constructor(options: FailedAuthLimiterOptions) {
    this.#limit = options.limit;
    this.#windowMs = options.windowMs;
    this.#now = options.now ?? Date.now;
    this.#maxEntries = options.maxEntries ?? 10_000;
  }

  /** Milliseconds until `key` may try again, or 0 if it isn't blocked. */
  retryAfterMs(key: string): number {
    const entry = this.#current(key);
    if (entry === undefined || entry.failures < this.#limit) return 0;
    return entry.resetAt - this.#now();
  }

  recordFailure(key: string): void {
    const entry = this.#current(key);
    if (entry !== undefined) {
      entry.failures += 1;
      return;
    }
    if (this.#entries.size >= this.#maxEntries) this.#sweep();
    this.#entries.set(key, { failures: 1, resetAt: this.#now() + this.#windowMs });
  }

  #current(key: string): Entry | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.resetAt <= this.#now()) {
      this.#entries.delete(key);
      return undefined;
    }
    return entry;
  }

  #sweep(): void {
    const now = this.#now();
    for (const [key, entry] of this.#entries) {
      if (entry.resetAt <= now) this.#entries.delete(key);
    }
    // Still full (an attack from many IPs): drop the oldest entries rather than grow unbounded.
    while (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next();
      if (oldest.done === true) break;
      this.#entries.delete(oldest.value);
    }
  }
}

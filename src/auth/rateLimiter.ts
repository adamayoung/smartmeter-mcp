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

/** One password check in progress. Call `release` once its outcome is known (and recorded). */
export interface AuthAttempt {
  release(): void;
}

/** How long to wait when the only thing in the way is other checks still running. */
const BUSY_RETRY_MS = 1_000;

/**
 * In-memory, fixed-window counter of failed authentication attempts per client key (IP).
 *
 * Successful requests don't count. A failure is only known after the energy source answers, so
 * callers reserve a slot with `begin()` before each check: checks in progress count towards the
 * limit, or a burst of parallel guesses would all pass before the first failure landed. Because the server can only learn that a password is
 * wrong when the energy source rejects it, tool handlers report those failures through
 * `ToolContext.reportAuthFailure()`, which lands here too.
 */
export class FailedAuthLimiter {
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #maxEntries: number;
  readonly #entries = new Map<string, Entry>();
  /** Checks in progress: key -> guess -> how many requests are waiting on it. */
  readonly #pending = new Map<string, Map<unknown, number>>();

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

  /**
   * Reserve a password check for `key`, or say how long to wait. Always `release()` it, after
   * `recordFailure` if the check failed, and not before the check has really finished (a caller
   * hanging up doesn't stop it).
   *
   * Requests with the same `guess` (a fingerprint of the credentials) share one slot, so a client
   * making many parallel calls with one password isn't held up. Leave it out to count each check.
   */
  begin(key: string, guess: unknown = Symbol('attempt')): AuthAttempt | { retryAfterMs: number } {
    const retryAfterMs = this.retryAfterMs(key);
    if (retryAfterMs > 0) return { retryAfterMs };

    const pending = this.#pending.get(key) ?? new Map<unknown, number>();
    const failures = this.#current(key)?.failures ?? 0;
    if (!pending.has(guess) && failures + pending.size >= this.#limit) {
      return { retryAfterMs: BUSY_RETRY_MS };
    }
    pending.set(guess, (pending.get(guess) ?? 0) + 1);
    this.#pending.set(key, pending);

    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        const waiting = (pending.get(guess) ?? 1) - 1;
        if (waiting > 0) pending.set(guess, waiting);
        else pending.delete(guess);
        if (pending.size === 0) this.#pending.delete(key);
      },
    };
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

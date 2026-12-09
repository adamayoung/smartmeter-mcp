import { createHash } from 'node:crypto';

export interface CallWindow {
  /** Calls allowed inside one window. */
  limit: number;
  /** Window length in milliseconds. */
  windowMs: number;
}

export interface ToolCallLimiterOptions {
  windows: readonly CallWindow[];
  /** Clock, injectable for tests. */
  now?: () => number;
  /** Counters kept before stale ones are swept. */
  maxEntries?: number;
}

/** Why a call was refused: which limit it hit and when it may try again. */
export interface CallRefusal {
  limit: number;
  windowMs: number;
  retryAfterMs: number;
}

interface Counter {
  count: number;
  resetAt: number;
}

/**
 * Per-account tool call limits: a safety net against an agent stuck in a loop, not a quota. Every
 * call also costs calls to the energy source, whose own limits are unknown.
 *
 * Fixed windows per account and window length (e.g. 120 a minute and 1500 an hour). A refused
 * call isn't counted. Accounts are keyed by a hash of `source:username`, so the username itself
 * is never held in memory between requests. In memory only: a restart resets it.
 */
export class ToolCallLimiter {
  readonly #windows: readonly CallWindow[];
  readonly #now: () => number;
  readonly #maxEntries: number;
  readonly #counters = new Map<string, Counter>();

  constructor(options: ToolCallLimiterOptions) {
    this.#windows = options.windows;
    this.#now = options.now ?? Date.now;
    this.#maxEntries = options.maxEntries ?? 10_000;
  }

  /** Count one call, or refuse it (counting nothing) when any window is full. */
  take(account: string): CallRefusal | undefined {
    const hashed = hashAccount(account);
    const now = this.#now();
    const counters = this.#windows.map((window) => ({
      window,
      key: `${hashed}:${window.windowMs}`,
    }));

    let refusal: CallRefusal | undefined;
    for (const { window, key } of counters) {
      const counter = this.#current(key, now);
      if (counter !== undefined && counter.count >= window.limit) {
        const retryAfterMs = counter.resetAt - now;
        if (refusal === undefined || retryAfterMs > refusal.retryAfterMs) {
          refusal = { limit: window.limit, windowMs: window.windowMs, retryAfterMs };
        }
      }
    }
    if (refusal !== undefined) return refusal;

    for (const { window, key } of counters) {
      const counter = this.#current(key, now);
      if (counter !== undefined) {
        counter.count += 1;
        continue;
      }
      if (this.#counters.size >= this.#maxEntries) this.#sweep(now);
      this.#counters.set(key, { count: 1, resetAt: now + window.windowMs });
    }
    return undefined;
  }

  #current(key: string, now: number): Counter | undefined {
    const counter = this.#counters.get(key);
    if (counter === undefined) return undefined;
    if (counter.resetAt <= now) {
      this.#counters.delete(key);
      return undefined;
    }
    return counter;
  }

  #sweep(now: number): void {
    for (const [key, counter] of this.#counters) {
      if (counter.resetAt <= now) this.#counters.delete(key);
    }
    while (this.#counters.size >= this.#maxEntries) {
      const oldest = this.#counters.keys().next();
      if (oldest.done === true) break;
      this.#counters.delete(oldest.value);
    }
  }
}

function hashAccount(account: string): string {
  return createHash('sha256').update(account.trim().toLowerCase()).digest('base64url').slice(0, 22);
}

/** The tool error text for a refused call. Says nothing was done, and when to try again. */
export function callRefusalMessage(tool: string, refusal: CallRefusal): string {
  const per = describeWindow(refusal.windowMs);
  const wait = Math.max(1, Math.ceil(refusal.retryAfterMs / 1000));
  return (
    `Rate limit reached: this account is allowed ${refusal.limit} tool calls ${per}, so ${tool} ` +
    `was not run. Try again in ${wait} seconds. If you are repeating the same call in a loop, ` +
    'stop and check with the user instead.'
  );
}

function describeWindow(ms: number): string {
  if (ms === 60_000) return 'per minute';
  if (ms === 3_600_000) return 'per hour';
  if (ms === 86_400_000) return 'per day';
  return `per ${Math.round(ms / 1000)} seconds`;
}

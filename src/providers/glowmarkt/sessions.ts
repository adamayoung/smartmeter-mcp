import { createHmac, randomBytes } from 'node:crypto';
import type { SourceCredentials } from '../../auth/credentials.js';

export interface GlowmarktToken {
  token: string;
  /** Epoch ms when Glowmarkt says the token expires. */
  expiresAt: number;
}

export interface GlowmarktSessionsOptions {
  /** HMAC key for cache keys. Random per process when left out. */
  key?: Buffer;
  /** Longest a token is reused, whatever Glowmarkt's own expiry says. */
  maxAgeMs?: number;
  /** Stop reusing a token this long before Glowmarkt's expiry. */
  marginMs?: number;
  maxEntries?: number;
  now?: () => number;
}

interface Entry {
  token: GlowmarktToken;
  reuseUntil: number;
}

/**
 * A small in-memory cache of Glowmarkt session tokens, so a burst of tool calls doesn't sign in
 * to Glowmarkt once per call (its rate limits are unknown, and a login lockout would be worse).
 *
 * This is the one deliberate exception to "no caches keyed by account". It holds only
 * Glowmarkt's own short-lived token, never a password, keyed by an HMAC of source, username and
 * password, so a changed password misses the cache and a memory dump can't reverse the key.
 * Concurrent calls for the same account share one sign-in. Sign-in checks (OAuth login and
 * refresh) never use it, so they always test the password for real.
 */
export class GlowmarktSessions {
  readonly #key: Buffer;
  readonly #maxAgeMs: number;
  readonly #marginMs: number;
  readonly #maxEntries: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, Entry>();
  readonly #pending = new Map<string, Promise<GlowmarktToken>>();

  constructor(options: GlowmarktSessionsOptions = {}) {
    this.#key = options.key ?? randomBytes(32);
    this.#maxAgeMs = options.maxAgeMs ?? 30 * 60_000;
    this.#marginMs = options.marginMs ?? 5 * 60_000;
    this.#maxEntries = options.maxEntries ?? 100;
    this.#now = options.now ?? Date.now;
  }

  /** A cached token for these credentials, or a fresh one from `signIn` (shared if in flight). */
  async get(
    credentials: SourceCredentials,
    signIn: () => Promise<GlowmarktToken>,
  ): Promise<string> {
    const key = this.#keyFor(credentials);
    const entry = this.#entries.get(key);
    if (entry !== undefined && entry.reuseUntil > this.#now()) {
      // Refresh LRU order.
      this.#entries.delete(key);
      this.#entries.set(key, entry);
      return entry.token.token;
    }
    this.#entries.delete(key);

    let pending = this.#pending.get(key);
    if (pending === undefined) {
      pending = signIn().finally(() => this.#pending.delete(key));
      this.#pending.set(key, pending);
    }
    const token = await pending;
    this.#store(key, token);
    return token.token;
  }

  /** Forget the token for these credentials (Glowmarkt rejected it). */
  invalidate(credentials: SourceCredentials): void {
    this.#entries.delete(this.#keyFor(credentials));
  }

  get size(): number {
    return this.#entries.size;
  }

  #store(key: string, token: GlowmarktToken): void {
    const now = this.#now();
    const reuseUntil = Math.min(now + this.#maxAgeMs, token.expiresAt - this.#marginMs);
    if (reuseUntil <= now) return;
    this.#entries.delete(key);
    while (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next();
      if (oldest.done === true) break;
      this.#entries.delete(oldest.value);
    }
    this.#entries.set(key, { token, reuseUntil });
  }

  #keyFor(credentials: SourceCredentials): string {
    return createHmac('sha256', this.#key)
      .update(credentials.source)
      .update('\0')
      .update(credentials.username.trim().toLowerCase())
      .update('\0')
      .update(credentials.password)
      .digest('base64url');
  }

  toJSON(): string {
    return '[GlowmarktSessions]';
  }
}

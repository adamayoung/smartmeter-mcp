/**
 * Remembers ids of single-use tokens (authorization codes, rotated refresh tokens) until they
 * expire, so each can be redeemed once.
 *
 * This holds random ids and expiry times only, never credentials. It's in memory, so a restart
 * forgets it: a code (60 s) or refresh token used just before a restart could be redeemed once
 * more after it. That's the trade-off for keeping the server free of a database.
 */
export class UsedTokens {
  readonly #used = new Map<string, number>();
  readonly #maxEntries: number;
  readonly #now: () => number;

  constructor(options: { maxEntries?: number; now?: () => number } = {}) {
    this.#maxEntries = options.maxEntries ?? 50_000;
    this.#now = options.now ?? Date.now;
  }

  /** Whether `id` has been used and hasn't expired yet. Doesn't mark it. */
  has(id: string): boolean {
    const seen = this.#used.get(id);
    return seen !== undefined && seen > this.#now();
  }

  /** Mark `id` used until `expiresAtMs`. False if it was already used. */
  consume(id: string, expiresAtMs: number): boolean {
    if (this.has(id)) return false;
    if (this.#used.size >= this.#maxEntries) this.#sweep();
    this.#used.set(id, expiresAtMs);
    return true;
  }

  #sweep(): void {
    const now = this.#now();
    for (const [id, expiresAt] of this.#used) {
      if (expiresAt <= now) this.#used.delete(id);
    }
    while (this.#used.size >= this.#maxEntries) {
      const oldest = this.#used.keys().next();
      if (oldest.done === true) break;
      this.#used.delete(oldest.value);
    }
  }
}

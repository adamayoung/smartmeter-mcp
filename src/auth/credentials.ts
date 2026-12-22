import { createHmac } from 'node:crypto';
import { inspect } from 'node:util';
import type { SourceId } from '../providers/sources.js';

const REDACTED = '[REDACTED]';

/**
 * A caller's username and password for one energy source, for a single HTTP request.
 *
 * Instances are never persisted. The secret lives in a private field and every way of turning the
 * object into text (JSON, `util.inspect`/`console.log`, string interpolation) is redacted, so an
 * accidental log line cannot leak it. Read `password` only at the point you hand it to the source.
 */
export class SourceCredentials {
  readonly #source: SourceId;
  readonly #username: string;
  readonly #password: string;

  constructor(source: SourceId, username: string, password: string) {
    if (username.length === 0) throw new Error('Username is required');
    if (password.length === 0) throw new Error('Password is required');
    this.#source = source;
    this.#username = username;
    this.#password = password;
    Object.freeze(this);
  }

  /** Which energy source these credentials are for. Not secret. */
  get source(): SourceId {
    return this.#source;
  }

  /** The username (usually an email address). Treat as personal data: don't log it. */
  get username(): string {
    return this.#username;
  }

  /** The password. Never log, store or return this. */
  get password(): string {
    return this.#password;
  }

  /** `source:username`, lower-cased: the form the allow-list and per-account limits use. */
  get accountKey(): string {
    return accountKey(this.#source, this.#username);
  }

  /**
   * A keyed hash of source, username and password: tells one set of credentials from another in
   * server memory without holding them. Useless without the key, so keep that secret.
   */
  fingerprint(key: Buffer): string {
    return createHmac('sha256', key)
      .update(this.#source)
      .update('\0')
      .update(this.#username.trim().toLowerCase())
      .update('\0')
      .update(this.#password)
      .digest('base64url');
  }

  toJSON(): Record<string, string> {
    return { source: this.#source, username: REDACTED, password: REDACTED };
  }

  toString(): string {
    return `SourceCredentials(${this.#source}, ${REDACTED})`;
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

export function accountKey(source: string, username: string): string {
  return `${source.trim().toLowerCase()}:${username.trim().toLowerCase()}`;
}

export type ParseResult =
  { ok: true; username: string; password: string } | { ok: false; reason: 'missing' | 'malformed' };

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Parse an RFC 7617 `Authorization: Basic base64(username:password)` header. The source comes
 * from a separate header (see `mcpAuth`), so this only splits user and password.
 *
 * The user-id part is split at the first colon (RFC 7617 forbids one in it), so the password may
 * contain colons.
 */
export function parseBasicAuthorization(header: string | undefined): ParseResult {
  if (header === undefined || header.trim() === '') return { ok: false, reason: 'missing' };

  const match = /^Basic[ \t]+(\S+)[ \t]*$/i.exec(header.trim());
  const token = match?.[1];
  if (token === undefined || token.length % 4 !== 0 || !BASE64.test(token)) {
    return { ok: false, reason: 'malformed' };
  }

  const decoded = Buffer.from(token, 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  if (separator <= 0) return { ok: false, reason: 'malformed' };

  const username = decoded.slice(0, separator).trim();
  const password = decoded.slice(separator + 1);
  if (username.length === 0 || password.length === 0) {
    return { ok: false, reason: 'malformed' };
  }
  return { ok: true, username, password };
}

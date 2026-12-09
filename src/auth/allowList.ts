import type { SourceCredentials } from './credentials.js';

/**
 * The ALLOWED_USERS check: entries are lower-cased `source:username`. An empty list allows any
 * account (each still needs a password its source accepts).
 */
export function allowList(entries: readonly string[]): (credentials: SourceCredentials) => boolean {
  const allowed = new Set(entries);
  return (credentials) => allowed.size === 0 || allowed.has(credentials.accountKey);
}

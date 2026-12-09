import type { CallerClient } from '../audit/audit.js';
import type { SourceCredentials } from '../auth/credentials.js';
import type { EnergyProvider } from '../providers/types.js';
import type { Logger } from '../util/logger.js';

/**
 * Everything a tool handler needs about the current request. A new context (and a new MCP server)
 * is built for every HTTP request, so nothing here outlives the request that carried it.
 */
export interface ToolContext {
  /** Which source and account. Tools reach data only through `provider`; never log these. */
  readonly credentials: SourceCredentials;
  /** The caller's energy source, already bound to their credentials. */
  readonly provider: EnergyProvider;
  /** Request-scoped logger (already tagged with a request id). */
  readonly logger: Logger;
  /**
   * Call when the source rejects the credentials. Counts towards the caller's failed-auth rate
   * limit for Basic auth, since only the source can tell a wrong password.
   */
  reportAuthFailure(): void;
  /** Who is calling (auth scheme, OAuth client), for the audit log. Unknown when left out. */
  readonly client?: CallerClient;
}

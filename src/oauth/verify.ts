import type { SourceCredentials } from '../auth/credentials.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { isProviderError, type VerifyOptions } from '../providers/types.js';
import type { Logger } from '../util/logger.js';

/**
 * Checks a username and password with their energy source. Resolves 'ok' or 'rejected'; throws
 * when the source can't be reached, so callers can tell "wrong password" from "try again".
 */
export type CredentialVerifier = (
  credentials: SourceCredentials,
  options?: VerifyOptions,
) => Promise<'ok' | 'rejected'>;

/** Verifies by signing in to the credentials' own source (a cached session only if allowed). */
export function providerCredentialVerifier(
  registry: ProviderRegistry,
  deps: { fetch: typeof fetch; logger: Logger },
): CredentialVerifier {
  return async (credentials, options) => {
    const factory = registry.get(credentials.source);
    if (factory === undefined) return 'rejected';
    try {
      await factory.create(credentials, deps).verifyCredentials(options);
      return 'ok';
    } catch (error) {
      if (isProviderError(error, 'auth')) return 'rejected';
      throw error;
    }
  };
}

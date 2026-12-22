import { z } from 'zod';
import type { SourceCredentials } from '../../auth/credentials.js';
import type { Logger } from '../../util/logger.js';
import { ProviderError } from '../types.js';
import type { GlowmarktSessions, GlowmarktToken } from './sessions.js';

/** Glowmarkt's API. Credentials are only ever sent here, over HTTPS. */
export const GLOWMARKT_BASE_URL = 'https://api.glowmarkt.com/api/v0-1/';

/**
 * The Bright app's application id. It is public (shipped in the Bright app and community
 * clients such as glowmarkt-rs), not a secret; override with GLOWMARKT_APPLICATION_ID.
 */
export const BRIGHT_APPLICATION_ID = 'b0f1b774-a586-4f72-9edd-27ead8aa7a8d';

const TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;

const AuthResponse = z.object({
  valid: z.literal(true),
  token: z.string().min(1),
  // Seconds since the epoch.
  exp: z.number(),
});

export interface GlowmarktClientOptions {
  credentials: SourceCredentials;
  applicationId: string;
  sessions: GlowmarktSessions;
  fetch: typeof fetch;
  logger: Logger;
  /** Pause before retrying a 429 or 5xx. */
  retryDelayMs?: number;
}

/**
 * A Glowmarkt API client bound to one caller's credentials for one request. Signs in with
 * `POST /auth`, reuses the token through `GlowmarktSessions`, and on a 401 signs in again once.
 */
export class GlowmarktClient {
  readonly #credentials: SourceCredentials;
  readonly #applicationId: string;
  readonly #sessions: GlowmarktSessions;
  readonly #fetch: typeof fetch;
  readonly #logger: Logger;
  readonly #retryDelayMs: number;

  constructor(options: GlowmarktClientOptions) {
    this.#credentials = options.credentials;
    this.#applicationId = options.applicationId;
    this.#sessions = options.sessions;
    this.#fetch = options.fetch;
    this.#logger = options.logger;
    this.#retryDelayMs = options.retryDelayMs ?? 500;
  }

  /** Sign in for real (no cache). Throws `ProviderError('auth')` when the password is wrong. */
  async signIn(): Promise<GlowmarktToken> {
    const res = await this.#send('auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: this.#credentials.username,
        password: this.#credentials.password,
      }),
    });
    // Glowmarkt answers a wrong password with 401 (and `{"valid":false}`).
    if (res.status === 401 || res.status === 403) {
      throw new ProviderError('auth', 'Glowmarkt rejected the username or password');
    }
    const body = await this.#json(res, 'auth');
    const parsed = AuthResponse.safeParse(body);
    if (!parsed.success) {
      if (isInvalid(body)) {
        throw new ProviderError('auth', 'Glowmarkt rejected the username or password');
      }
      throw new ProviderError('upstream', 'Glowmarkt sign-in returned an unexpected response');
    }
    return { token: parsed.data.token, expiresAt: parsed.data.exp * 1000 };
  }

  /** Sign in unless a recent session for this same password can be reused. Throws like `signIn`. */
  async ensureSession(): Promise<void> {
    await this.#sessions.get(this.#credentials, () => this.signIn());
  }

  /** GET a JSON resource under the API base, e.g. `virtualentity`. */
  async get(path: string, query?: Record<string, string>): Promise<unknown> {
    const res = await this.#getWithRetry(path, query);
    if (res.status === 401) {
      // This 401 came back on a token from a sign-in that just worked (a wrong password throws
      // `auth` from `signIn`), so it isn't about the password: don't feed the failed-auth
      // limiter or tell the user to reconnect. For a resource it's most likely an id this
      // account can't see.
      await res.body?.cancel();
      this.#logger.info('glowmarkt refused after a fresh sign-in', { path: pathLabel(path) });
      if (path.startsWith('resource/')) {
        throw new ProviderError('not_found', 'That meter was not found.');
      }
      throw new ProviderError('upstream', 'Glowmarkt refused the request after signing in again');
    }
    if (res.status === 404) {
      await res.body?.cancel();
      throw new ProviderError('not_found', 'That meter was not found.');
    }
    return this.#json(res, pathLabel(path));
  }

  /**
   * GET for endpoints that may legitimately refuse (e.g. `meterread` without a CAD): any error
   * status comes back as `{ ok: false, status }` instead of throwing. A 401 that survives a fresh
   * sign-in is reported the same way, not as `auth`, so it can't feed the failed-auth limiter;
   * a wrong password still throws `auth` from the sign-in itself.
   */
  async tryGet(
    path: string,
    query?: Record<string, string>,
  ): Promise<{ ok: true; body: unknown } | { ok: false; status: number }> {
    const res = await this.#getWithRetry(path, query);
    if (!res.ok) {
      await res.body?.cancel();
      this.#logger.info('glowmarkt refused', { path: pathLabel(path), status: res.status });
      return { ok: false, status: res.status };
    }
    return { ok: true, body: await this.#json(res, pathLabel(path)) };
  }

  /** Send a GET, signing in again once on a 401 and retrying once on 429 or 5xx. */
  async #getWithRetry(path: string, query?: Record<string, string>): Promise<Response> {
    const url = new URL(path, GLOWMARKT_BASE_URL);
    for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value);

    let signedInAgain = false;
    let retried = false;
    for (;;) {
      const token = await this.#sessions.get(this.#credentials, () => this.signIn());
      const res = await this.#send(url.href, { method: 'GET', headers: { token } });
      if (res.status === 401 && !signedInAgain) {
        // Token revoked or expired early: forget it and sign in again, once.
        signedInAgain = true;
        await res.body?.cancel();
        this.#sessions.invalidate(this.#credentials);
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && !retried) {
        retried = true;
        await res.body?.cancel();
        await new Promise((resolve) => setTimeout(resolve, this.#retryDelayMs));
        continue;
      }
      return res;
    }
  }

  async #send(path: string, init: RequestInit): Promise<Response> {
    const url = new URL(path, GLOWMARKT_BASE_URL);
    // Never let a path escape the API (an absolute URL or `..` would change the host or base).
    if (!url.href.startsWith(GLOWMARKT_BASE_URL)) {
      throw new ProviderError('invalid', 'Invalid Glowmarkt path');
    }
    try {
      return await this.#fetch(url, {
        ...init,
        headers: {
          Accept: 'application/json',
          applicationId: this.#applicationId,
          ...(init.headers as Record<string, string>),
        },
        // Credentials and tokens must never follow a redirect to another host.
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      this.#logger.warn('glowmarkt request failed', { path: pathLabel(path), error });
      throw new ProviderError('upstream', 'Could not reach Glowmarkt', { cause: error });
    }
  }

  async #json(res: Response, label: string): Promise<unknown> {
    if (!res.ok) {
      await res.body?.cancel();
      this.#logger.warn('glowmarkt error status', { path: label, status: res.status });
      throw new ProviderError('upstream', `Glowmarkt answered ${res.status}`);
    }
    const length = Number(res.headers.get('content-length') ?? '0');
    if (length > MAX_BODY_BYTES) {
      await res.body?.cancel();
      throw new ProviderError('upstream', 'Glowmarkt response too large');
    }
    const text = await res.text();
    if (text.length > MAX_BODY_BYTES) {
      throw new ProviderError('upstream', 'Glowmarkt response too large');
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new ProviderError('upstream', 'Glowmarkt returned invalid JSON');
    }
  }
}

function isInvalid(body: unknown): boolean {
  return typeof body === 'object' && body !== null && 'valid' in body && body.valid === false;
}

/** A path for logs with ids replaced, so resource ids don't end up in the log. */
function pathLabel(path: string): string {
  return path.split('?')[0]?.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '{id}') ?? '';
}

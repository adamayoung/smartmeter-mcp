// The authorization server lives in the SDK's frozen v1 copy. Its handlers recognise only their own
// error classes, so throw these and not v2's OAuthError (which they'd answer with a 500).
import {
  type AuthorizationParams,
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidTargetError,
  InvalidTokenError,
  type OAuthRegisteredClientsStore,
  type OAuthServerProvider,
  TemporarilyUnavailableError,
} from '@modelcontextprotocol/server-legacy/auth';
import type {
  AuthInfo,
  OAuthClientInformationFull,
  OAuthTokens,
} from '@modelcontextprotocol/server';
import type { Response } from 'express';
import { z } from 'zod';
import { SourceCredentials } from '../auth/credentials.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { auditAuth } from '../audit/audit.js';
import type { Logger } from '../util/logger.js';
import { sendSignInPage } from './loginPage.js';
import { UsedTokens } from './replay.js';
import { fingerprint, MAX_SEALED_LENGTH, randomId, type TokenSealer } from './sealer.js';
import type { CredentialVerifier } from './verify.js';

const CODE_TTL_SECONDS = 60;
const REQUEST_TTL_SECONDS = 15 * 60;
const MAX_REDIRECT_URIS = 5;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// Payloads inside sealed tokens. Short keys keep the tokens small.
const ClientPayload = z.object({
  r: z.array(z.string()).min(1),
  n: z.string().optional(),
  iat: z.number(),
});
const RequestPayload = z.object({
  cid: z.string(),
  r: z.string(),
  cc: z.string(),
  st: z.string().optional(),
  n: z.string().optional(),
  exp: z.number(),
});
// `src`: the energy source the credentials are for, chosen by the user at sign-in.
const CredentialFields = { src: z.string().min(1), sub: z.string().min(1), pwd: z.string().min(1) };
const CodePayload = z.object({
  cid: z.string(),
  r: z.string(),
  cc: z.string(),
  jti: z.string(),
  exp: z.number(),
  ...CredentialFields,
});
// `n`: the client's registered name, carried for the audit log (older tokens lack it).
const AccessPayload = z.object({
  cid: z.string(),
  n: z.string().optional(),
  exp: z.number(),
  ...CredentialFields,
});
const RefreshPayload = z.object({
  cid: z.string(),
  n: z.string().optional(),
  jti: z.string(),
  exp: z.number(),
  ...CredentialFields,
});

export type AuthorizationRequest = z.infer<typeof RequestPayload>;

export interface EnergyOAuthProviderOptions {
  sealer: TokenSealer;
  /** The MCP endpoint URL. Tokens are only for this resource. */
  resource: URL;
  /** Exact non-loopback redirect URIs clients may register. */
  redirectUris: readonly string[];
  verifier: CredentialVerifier;
  registry: ProviderRegistry;
  /** True if this account may use the server (the ALLOWED_USERS check). */
  isAllowed: (credentials: SourceCredentials) => boolean;
  logger: Logger;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  now?: () => number;
}

/**
 * A stateless OAuth 2.1 authorization server for the MCP SDK's `mcpAuthRouter`.
 *
 * Nothing is stored: a registered client's id is its own sealed metadata, and authorization codes,
 * access tokens and refresh tokens are sealed envelopes holding the energy source, username and
 * password plus an expiry. The server's token key is the only secret it keeps. The sign-in form
 * itself is handled by `handleLogin` in router.ts, which calls `issueCode` here.
 */
export class EnergyOAuthProvider implements OAuthServerProvider {
  readonly #sealer: TokenSealer;
  readonly #resource: string;
  readonly #redirectUris: readonly string[];
  readonly #verifier: CredentialVerifier;
  readonly #registry: ProviderRegistry;
  readonly #isAllowed: (credentials: SourceCredentials) => boolean;
  readonly #logger: Logger;
  readonly #accessTtl: number;
  readonly #refreshTtl: number;
  readonly #now: () => number;
  readonly #used: UsedTokens;

  constructor(options: EnergyOAuthProviderOptions) {
    this.#sealer = options.sealer;
    this.#resource = options.resource.href;
    this.#redirectUris = options.redirectUris;
    this.#verifier = options.verifier;
    this.#registry = options.registry;
    this.#isAllowed = options.isAllowed;
    this.#logger = options.logger;
    this.#accessTtl = options.accessTokenTtlSeconds;
    this.#refreshTtl = options.refreshTokenTtlSeconds;
    this.#now = options.now ?? Date.now;
    this.#used = new UsedTokens({ now: this.#now });
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId) => this.#client(clientId),
      registerClient: (client) => {
        const uris = client.redirect_uris;
        if (uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
          throw new InvalidClientMetadataError(`Register 1 to ${MAX_REDIRECT_URIS} redirect_uris`);
        }
        for (const uri of uris) {
          if (!this.isAllowedRedirectUri(uri)) {
            throw new InvalidClientMetadataError(`redirect_uri not allowed: ${uri.slice(0, 200)}`);
          }
        }
        const name = client.client_name?.slice(0, 100);
        const iat = this.#seconds();
        const clientId = this.#sealer.seal('client', { r: uris, n: name, iat });
        // Every client is public: PKCE protects the code, and a secret derived from a stateless
        // id would protect nothing.
        return this.#clientInfo(clientId, { r: uris, n: name, iat });
      },
    };
  }

  /** Claude's hosted callback (and any configured extras) exactly, or any loopback port/path. */
  isAllowedRedirectUri(uri: string): boolean {
    if (this.#redirectUris.includes(uri)) return true;
    if (uri.length > 512 || !URL.canParse(uri)) return false;
    const url = new URL(uri);
    return (
      url.protocol === 'http:' &&
      LOOPBACK_HOSTS.has(url.hostname) &&
      url.username === '' &&
      url.password === '' &&
      url.hash === ''
    );
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    this.#checkResource(params.resource);
    if (params.codeChallenge.length < 43 || params.codeChallenge.length > 128) {
      throw new InvalidRequestError('code_challenge must be an S256 challenge');
    }
    const request: AuthorizationRequest = {
      cid: fingerprint(client.client_id),
      r: params.redirectUri,
      cc: params.codeChallenge,
      st: params.state,
      n: client.client_name,
      exp: this.#seconds() + REQUEST_TTL_SECONDS,
    };
    // The client compares `state` with what it sent, so carry it whole or refuse it: never cut it.
    const sealed = this.#sealer.seal('request', request);
    if (sealed.length > MAX_SEALED_LENGTH) throw new InvalidRequestError('state is too long');
    // With one source, go straight to its form; otherwise ask which source first.
    const sources = this.#registry.all;
    sendSignInPage(res, 200, {
      request: sealed,
      redirectUri: request.r,
      clientName: request.n,
      sources,
      source: sources.length === 1 ? sources[0] : undefined,
    });
    return Promise.resolve();
  }

  /** The pending authorization behind a sign-in form, or undefined if forged or expired. */
  openRequest(sealed: string): AuthorizationRequest | undefined {
    const parsed = RequestPayload.safeParse(this.#sealer.open('request', sealed));
    if (!parsed.success || parsed.data.exp <= this.#seconds()) return undefined;
    return parsed.data;
  }

  /** After a successful sign-in: the redirect URL carrying a fresh authorization code. */
  issueCode(request: AuthorizationRequest, credentials: SourceCredentials, issuer: string): string {
    const code = this.#sealer.seal('code', {
      cid: request.cid,
      r: request.r,
      cc: request.cc,
      jti: randomId(),
      exp: this.#seconds() + CODE_TTL_SECONDS,
      src: credentials.source,
      sub: credentials.username,
      pwd: credentials.password,
    });
    const url = new URL(request.r);
    url.searchParams.set('code', code);
    if (request.st !== undefined) url.searchParams.set('state', request.st);
    url.searchParams.set('iss', issuer);
    return url.href;
  }

  challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    return Promise.resolve(this.#openCode(client, authorizationCode).cc);
  }

  exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const code = this.#openCode(client, authorizationCode);
    if (redirectUri !== undefined && redirectUri !== code.r) {
      throw new InvalidGrantError('redirect_uri does not match the authorization request');
    }
    this.#checkResource(resource);
    if (!this.#used.consume(code.jti, code.exp * 1000)) {
      throw new InvalidGrantError('Authorization code has already been used');
    }
    const credentials = new SourceCredentials(code.src, code.sub, code.pwd);
    return Promise.resolve(
      this.#issueTokens(
        code.cid,
        client.client_name,
        credentials,
        this.#seconds() + this.#refreshTtl,
      ),
    );
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const parsed = RefreshPayload.safeParse(this.#sealer.open('refresh', refreshToken));
    if (!parsed.success) throw new InvalidGrantError('Invalid refresh token');
    const token = parsed.data;
    if (token.exp <= this.#seconds()) throw new InvalidGrantError('Refresh token has expired');
    if (token.cid !== fingerprint(client.client_id)) {
      throw new InvalidGrantError('Refresh token was issued to another client');
    }
    this.#checkResource(resource);
    // Refuse a spent token before signing in to the source with what it carries, so replaying
    // one can't make us sign in to the account again and again. It's consumed after the check
    // below succeeds, so a source outage doesn't burn it.
    if (this.#used.has(token.jti)) {
      this.#logger.warn('oauth refresh token reused');
      throw new InvalidGrantError('Refresh token has already been used');
    }

    // Re-check the account is still allowed and the password still works, so removing it from
    // ALLOWED_USERS or changing the password ends the sign-in at the next refresh instead of
    // when the refresh token expires.
    const credentials = new SourceCredentials(token.src, token.sub, token.pwd);
    if (!this.#isAllowed(credentials)) {
      auditAuth(this.#logger, 'not_allowed', { source: token.src, client: token.cid });
      throw new InvalidGrantError('This account is not allowed on this server');
    }
    let verdict: 'ok' | 'rejected';
    try {
      verdict = await this.#verifier(credentials);
    } catch (error) {
      this.#logger.error('oauth refresh could not reach the energy source', { error });
      // Not `server_error`: that reads as our fault and final. The router answers this one with
      // 503 and Retry-After, so a client keeps its refresh token and tries again.
      throw new TemporarilyUnavailableError(
        'Could not reach the energy data service to refresh. Try again shortly.',
      );
    }
    if (verdict === 'rejected') {
      auditAuth(this.#logger, 'refresh_failed', { source: token.src, client: token.cid });
      throw new InvalidGrantError('The energy account no longer accepts this password');
    }

    // Rotate: the old refresh token is spent; the new one keeps the original sign-in's expiry.
    if (!this.#used.consume(token.jti, token.exp * 1000)) {
      this.#logger.warn('oauth refresh token reused');
      throw new InvalidGrantError('Refresh token has already been used');
    }
    auditAuth(this.#logger, 'refresh', { source: token.src, client: token.cid });
    return this.#issueTokens(token.cid, client.client_name, credentials, token.exp);
  }

  /** Credentials carried by a valid access token for this resource, or undefined. */
  credentialsForAccessToken(token: string): SourceCredentials | undefined {
    const parsed = AccessPayload.safeParse(this.#sealer.open('access', token));
    if (!parsed.success || parsed.data.exp <= this.#seconds()) return undefined;
    return new SourceCredentials(parsed.data.src, parsed.data.sub, parsed.data.pwd);
  }

  /**
   * Which registered client holds this access token, for the audit log: the short fingerprint of
   * its (long, sealed) client id that tokens already carry, and the name it registered with.
   */
  clientForAccessToken(token: string): { id: string; name?: string } | undefined {
    const parsed = AccessPayload.safeParse(this.#sealer.open('access', token));
    if (!parsed.success) return undefined;
    const { cid, n } = parsed.data;
    return { id: cid, ...(n === undefined ? {} : { name: n }) };
  }

  verifyAccessToken(token: string): Promise<AuthInfo> {
    const parsed = AccessPayload.safeParse(this.#sealer.open('access', token));
    if (!parsed.success || parsed.data.exp <= this.#seconds()) {
      throw new InvalidTokenError('Invalid or expired access token');
    }
    return Promise.resolve({
      token,
      clientId: parsed.data.cid,
      scopes: [],
      expiresAt: parsed.data.exp,
      resource: new URL(this.#resource),
    });
  }

  #issueTokens(
    cid: string,
    name: string | undefined,
    credentials: SourceCredentials,
    refreshExp: number,
  ): OAuthTokens {
    const now = this.#seconds();
    const accessExp = Math.min(now + this.#accessTtl, refreshExp);
    const src = credentials.source;
    const sub = credentials.username;
    const pwd = credentials.password;
    const n = name?.slice(0, 100);
    return {
      access_token: this.#sealer.seal('access', { cid, n, exp: accessExp, src, sub, pwd }),
      token_type: 'Bearer',
      expires_in: accessExp - now,
      refresh_token: this.#sealer.seal('refresh', {
        cid,
        n,
        jti: randomId(),
        exp: refreshExp,
        src,
        sub,
        pwd,
      }),
    };
  }

  #openCode(client: OAuthClientInformationFull, sealed: string): z.infer<typeof CodePayload> {
    const parsed = CodePayload.safeParse(this.#sealer.open('code', sealed));
    if (!parsed.success) throw new InvalidGrantError('Invalid authorization code');
    if (parsed.data.exp <= this.#seconds()) {
      throw new InvalidGrantError('Authorization code has expired');
    }
    if (parsed.data.cid !== fingerprint(client.client_id)) {
      throw new InvalidGrantError('Authorization code was issued to another client');
    }
    return parsed.data;
  }

  /**
   * RFC 8707 resource indicator. We protect one resource, so accept its URL or the bare origin
   * (some clients send that), with or without a trailing slash.
   */
  #checkResource(resource: URL | undefined): void {
    if (resource === undefined) return;
    const ours = new URL(this.#resource);
    const path = resource.pathname.replace(/\/$/, '');
    const sameOrigin =
      resource.origin === ours.origin && resource.search === '' && resource.hash === '';
    if (!sameOrigin || (path !== '' && path !== ours.pathname)) {
      throw new InvalidTargetError(`This server only issues tokens for ${this.#resource}`);
    }
  }

  #client(clientId: string): OAuthClientInformationFull | undefined {
    const parsed = ClientPayload.safeParse(this.#sealer.open('client', clientId));
    if (!parsed.success) return undefined;
    // A client registered with a redirect URI that's since been removed from config can't be used.
    if (!parsed.data.r.every((uri) => this.isAllowedRedirectUri(uri))) return undefined;
    return this.#clientInfo(clientId, parsed.data);
  }

  #clientInfo(clientId: string, payload: z.infer<typeof ClientPayload>) {
    return {
      client_id: clientId,
      client_id_issued_at: payload.iat,
      client_name: payload.n,
      redirect_uris: payload.r,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    } satisfies OAuthClientInformationFull;
  }

  #seconds(): number {
    return Math.floor(this.#now() / 1000);
  }
}

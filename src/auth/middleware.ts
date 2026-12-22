import { randomBytes } from 'node:crypto';
import { isIPv6 } from 'node:net';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { CallerClient } from '../audit/audit.js';
import type { Logger } from '../util/logger.js';
import { auditAuth } from '../audit/audit.js';
import type { CredentialVerifier } from '../oauth/verify.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { DEFAULT_SOURCE } from '../providers/sources.js';
import { parseBasicAuthorization, SourceCredentials } from './credentials.js';
import type { FailedAuthLimiter } from './rateLimiter.js';

export const AUTH_REALM = 'smartmeter-mcp';

/** Header naming the energy source for Basic auth. Bearer tokens carry their own. */
export const SOURCE_HEADER = 'x-energy-source';

/** Per-request values set by `mcpAuth` on `res.locals`. */
export interface AuthLocals {
  credentials: SourceCredentials;
  clientKey: string;
  /** `bearer` when the credentials came from an OAuth access token we issued. */
  scheme: 'basic' | 'bearer';
  /** Who is calling, for the audit log. */
  client: CallerClient;
}

/** OAuth bearer support for /mcp, present when the OAuth server is on. */
export interface BearerAuth {
  /** Credentials sealed in a valid access token, or undefined. */
  credentialsFor(token: string): SourceCredentials | undefined;
  /** The OAuth client a valid access token was issued to (fingerprint and name). */
  clientFor?(token: string): { id: string; name?: string } | undefined;
  /** RFC 9728 metadata URL that `WWW-Authenticate` points clients at. */
  resourceMetadataUrl: string;
}

export interface McpAuthOptions {
  limiter: FailedAuthLimiter;
  registry: ProviderRegistry;
  /** True if this account may use the server (the ALLOWED_USERS check). */
  isAllowed: (credentials: SourceCredentials) => boolean;
  /** Checks a Basic password with its source before anything else runs. */
  verifier: CredentialVerifier;
  logger: Logger;
  bearer?: BearerAuth;
}

/** Key used for rate limiting. `trust proxy` decides whether X-Forwarded-For is honoured. */
export function clientKey(req: Request): string {
  return networkOf(stripPort(req.ip ?? req.socket.remoteAddress ?? 'unknown'));
}

/**
 * The part of an address one caller can't easily change. IPv4 is used whole. An IPv6 subscriber
 * gets a whole block (commonly a /56) and can use any address in it, so limits apply to the /56.
 * IPv4-mapped addresses (`::ffff:192.0.2.1`) count as the IPv4 address they hold.
 */
export function networkOf(address: string): string {
  const bare = address.split('%')[0] ?? address;
  if (!isIPv6(bare)) return address;
  // URL parsing gives the canonical form: lower case, no leading zeros, no dotted IPv4 tail.
  const canonical = new URL(`http://[${bare}]`).hostname.slice(1, -1);
  const [head = '', tail] = canonical.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const groups = [
    ...left,
    ...Array<string>(8 - left.length - right.length).fill('0'),
    ...right,
  ].map((group) => parseInt(group, 16));
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, h = 0] = groups;
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff) {
    return [g >> 8, g & 0xff, h >> 8, h & 0xff].join('.');
  }
  return `${[a, b, c, d & 0xff00].map((group) => group.toString(16)).join(':')}::/56`;
}

/**
 * Azure App Service's front end writes X-Forwarded-For as `ip:port`, and the port changes per
 * connection. Drop it so every request from one client shares a rate-limit bucket.
 */
export function stripPort(address: string): string {
  const ipv4 = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(address)?.[1];
  if (ipv4 !== undefined) return ipv4;
  const ipv6 = /^\[([^\]]+)\](?::\d+)?$/.exec(address)?.[1];
  return ipv6 ?? address;
}

/**
 * Express middleware that puts the caller's source credentials on `res.locals` for this request
 * only. They come from HTTP Basic plus an `X-Energy-Source` header (Claude Code and other clients
 * that send headers; the source defaults to glowmarkt) or, when OAuth is on, from a bearer access
 * token this server issued (Claude.ai, Desktop, mobile), whose sealed source wins. Runs before the
 * body is parsed, so unauthenticated requests cost almost nothing.
 *
 * A Basic password is checked with the source here (reusing a recent session), so a caller who
 * only knows a username never gets as far as that account's tool call limits.
 */
export function mcpAuth(options: McpAuthOptions): RequestHandler {
  const { limiter, registry, isAllowed, verifier, logger, bearer } = options;
  // Tells guesses in progress apart; random per process, never leaves it.
  const guessKey = randomBytes(32);

  const challenge = (res: Response, error?: string) => {
    if (bearer === undefined) {
      res.setHeader('WWW-Authenticate', `Basic realm="${AUTH_REALM}", charset="UTF-8"`);
    } else {
      const detail = error === undefined ? '' : `error="${error}", `;
      res.setHeader(
        'WWW-Authenticate',
        `Bearer ${detail}resource_metadata="${bearer.resourceMetadataUrl}"`,
      );
    }
    sendJsonRpcError(res, 401, -32001, 'Authentication required');
  };

  const rateLimited = (res: Response, key: string, retryAfterMs: number) => {
    logger.warn('auth rate limited', { ip: key });
    res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
    sendJsonRpcError(res, 429, -32029, 'Too many failed authentication attempts');
  };

  return async (req: Request, res: Response, next: NextFunction) => {
    const key = clientKey(req);
    const header = req.headers.authorization;

    // Bearer tokens are sealed with the server key and only ever hold credentials the source
    // already accepted, so there's nothing to guess and no rate limit to apply (all Claude.ai traffic
    // shares Anthropic's IPs, which a password limiter would only lock out).
    const bearerToken = bearer === undefined ? undefined : parseBearer(header);
    if (bearer !== undefined && bearerToken !== undefined) {
      const credentials = bearer.credentialsFor(bearerToken);
      if (credentials === undefined) {
        logger.info('auth rejected', { ip: key, reason: 'invalid_token' });
        challenge(res, 'invalid_token');
        return;
      }
      if (!isAllowed(credentials) || registry.get(credentials.source) === undefined) {
        auditAuth(logger, 'not_allowed', { source: credentials.source, ip: key });
        sendJsonRpcError(res, 403, -32003, 'This account is not allowed on this server');
        return;
      }
      const oauthClient = bearer.clientFor?.(bearerToken);
      const locals: AuthLocals = {
        credentials,
        clientKey: key,
        scheme: 'bearer',
        client: { auth: 'oauth', ...oauthClient },
      };
      Object.assign(res.locals, locals);
      next();
      return;
    }

    const retryAfterMs = limiter.retryAfterMs(key);
    if (retryAfterMs > 0) {
      rateLimited(res, key, retryAfterMs);
      return;
    }

    const parsed = parseBasicAuthorization(header);
    if (!parsed.ok) {
      // A missing header is what well-behaved clients send before they know auth is needed, so
      // only count malformed attempts as failures.
      if (parsed.reason === 'malformed') limiter.recordFailure(key);
      logger.info('auth rejected', { ip: key, reason: parsed.reason });
      challenge(res);
      return;
    }

    const sourceHeader = req.headers[SOURCE_HEADER];
    const source =
      sourceHeader === undefined ? DEFAULT_SOURCE : String(sourceHeader).trim().toLowerCase();
    if (registry.get(source) === undefined) {
      logger.info('auth rejected', { ip: key, reason: 'unknown_source' });
      sendJsonRpcError(res, 400, -32602, 'Unknown X-Energy-Source');
      return;
    }

    const credentials = new SourceCredentials(source, parsed.username, parsed.password);
    if (!isAllowed(credentials)) {
      limiter.recordFailure(key);
      auditAuth(logger, 'not_allowed', { source, ip: key });
      // The same answer as a wrong password, so it doesn't reveal which accounts are allowed.
      challenge(res);
      return;
    }

    const attempt = limiter.begin(key, credentials.fingerprint(guessKey));
    if ('retryAfterMs' in attempt) {
      rateLimited(res, key, attempt.retryAfterMs);
      return;
    }
    let verdict: 'ok' | 'rejected';
    try {
      verdict = await verifier(credentials, { allowCached: true });
      if (verdict === 'rejected') limiter.recordFailure(key);
    } catch (error) {
      logger.error('could not reach the energy source to check a password', { source, error });
      sendJsonRpcError(res, 503, -32000, 'Could not reach the energy data service. Try again.');
      return;
    } finally {
      attempt.release();
    }
    if (verdict === 'rejected') {
      logger.info('auth rejected', { ip: key, reason: 'wrong_password' });
      challenge(res);
      return;
    }

    const locals: AuthLocals = {
      credentials,
      clientKey: key,
      scheme: 'basic',
      client: { auth: 'basic' },
    };
    Object.assign(res.locals, locals);
    next();
  };
}

function parseBearer(header: string | undefined): string | undefined {
  return /^Bearer[ \t]+([A-Za-z0-9._~+/-]+=*)[ \t]*$/i.exec(header?.trim() ?? '')?.[1];
}

export function sendJsonRpcError(res: Response, status: number, code: number, message: string) {
  res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });
}

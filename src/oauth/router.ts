import {
  createOAuthMetadata,
  mcpAuthRouter,
  metadataHandler,
} from '@modelcontextprotocol/server-legacy/auth';
import express, { type Request, type RequestHandler, type Response, Router } from 'express';
import { z } from 'zod';
import { auditAuth } from '../audit/audit.js';
import { SourceCredentials } from '../auth/credentials.js';
import { clientKey } from '../auth/middleware.js';
import type { FailedAuthLimiter } from '../auth/rateLimiter.js';
import type { OAuthConfig } from '../config.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { Logger } from '../util/logger.js';
import { sendMessagePage, sendSignInPage } from './loginPage.js';
import { EnergyOAuthProvider } from './provider.js';
import { MAX_SEALED_LENGTH, TokenSealer } from './sealer.js';
import type { CredentialVerifier } from './verify.js';

const RESOURCE_NAME = 'Smart meter energy data (read-only)';

export interface OAuthServer {
  /** Mount at the app root: metadata, /register, /authorize, /login and /token. */
  router: Router;
  provider: EnergyOAuthProvider;
  /** URL of the RFC 9728 protected resource metadata, for `WWW-Authenticate` on /mcp. */
  resourceMetadataUrl: string;
}

export interface OAuthServerOptions {
  config: OAuthConfig;
  registry: ProviderRegistry;
  isAllowed: (credentials: SourceCredentials) => boolean;
  limiter: FailedAuthLimiter;
  verifier: CredentialVerifier;
  logger: Logger;
  now?: () => number;
}

const LoginForm = z.object({
  request: z.string().min(1).max(MAX_SEALED_LENGTH),
  source: z.string().max(64),
  username: z.string().max(320).default(''),
  password: z.string().max(256).default(''),
});

const SourceChoice = z.object({
  request: z.string().min(1).max(MAX_SEALED_LENGTH),
  source: z.string().max(64),
});

/**
 * The server's own OAuth 2.1 authorization server, so Claude.ai, Desktop and mobile (which only
 * speak OAuth to custom connectors) can use it. The user picks their energy data source and signs
 * in with that source's username and password on our page; we check them with the source and hand
 * Claude sealed tokens that carry them. The MCP SDK's router supplies the standard endpoints and metadata.
 */
export function createOAuthServer(options: OAuthServerOptions): OAuthServer {
  const { config, registry, isAllowed, limiter, verifier, logger } = options;
  const issuer = new URL(config.publicUrl.origin);
  const resource = new URL('/mcp', issuer);

  const provider = new EnergyOAuthProvider({
    sealer: new TokenSealer(config.tokenKey),
    resource,
    redirectUris: config.redirectUris,
    verifier,
    registry,
    isAllowed,
    logger,
    accessTokenTtlSeconds: config.accessTokenTtlSeconds,
    refreshTokenTtlSeconds: config.refreshTokenTtlSeconds,
    now: options.now,
  });

  // express-rate-limit, keyed the same way as our own limiter (App Service appends ports to IPs).
  const rateLimit = (limit: number) => ({
    limit,
    windowMs: 15 * 60 * 1000,
    keyGenerator: (req: Request) => clientKey(req),
    validate: false,
  });

  const metadata = createOAuthMetadata({ provider, issuerUrl: issuer });

  const router = Router();
  // RFC 9207: we send `iss` on every authorization response (see withIssuer), and say so. ChatGPT
  // only uses its stable callback URL for servers that do. Served ahead of the SDK's copy.
  router.use(
    '/.well-known/oauth-authorization-server',
    metadataHandler({ ...metadata, authorization_response_iss_parameter_supported: true }),
  );
  router.use('/authorize', withIssuer(issuer.href));
  router.use('/token', retryWhenUnavailable, basicClientAuth);
  // The SDK's handlers refuse compressed bodies. Parse them first, as basicClientAuth does.
  router.use('/register', express.json());
  router.use('/authorize', express.urlencoded({ extended: false }));
  const loginDeps: LoginDeps = {
    provider,
    registry,
    isAllowed,
    limiter,
    verifier,
    logger,
    issuer: issuer.href,
  };
  router.get('/login', sourceFormHandler(loginDeps));
  router.post(
    '/login',
    express.urlencoded({ extended: false, limit: '16kb' }),
    loginHandler(loginDeps),
  );
  router.use(
    mcpAuthRouter({
      provider,
      issuerUrl: issuer,
      resourceServerUrl: resource,
      resourceName: RESOURCE_NAME,
      authorizationOptions: { rateLimit: rateLimit(100) },
      tokenOptions: { rateLimit: rateLimit(100) },
      clientRegistrationOptions: { rateLimit: rateLimit(30), clientIdGeneration: false },
    }),
  );
  // Clients that ignore the WWW-Authenticate pointer probe the root path too.
  router.use(
    '/.well-known/oauth-protected-resource',
    metadataHandler({
      resource: resource.href,
      authorization_servers: [metadata.issuer],
      resource_name: RESOURCE_NAME,
    }),
  );

  return {
    router,
    provider,
    resourceMetadataUrl: new URL('/.well-known/oauth-protected-resource/mcp', issuer).href,
  };
}

/**
 * The SDK's /authorize sends error redirects without `iss`, and drops `state` from the ones for
 * a request it couldn't read (a missing code_challenge, say). RFC 9207 wants `iss` on every
 * response and RFC 6749 section 4.1.2.1 wants the client's `state` back, so add what's missing.
 */
function withIssuer(issuer: string): RequestHandler {
  return (req, res, next) => {
    const redirect = res.redirect.bind(res) as (status: number, url: string) => void;
    res.redirect = ((status: number, url: string) => {
      if (URL.canParse(url)) {
        const target = new URL(url);
        if (!target.searchParams.has('iss')) target.searchParams.set('iss', issuer);
        const state = requestState(req);
        if (target.searchParams.has('error') && !target.searchParams.has('state') && state) {
          target.searchParams.set('state', state);
        }
        url = target.href;
      }
      redirect(status, url);
    }) as Response['redirect'];
    next();
  };
}

/** The `state` of an authorization request, from the query (GET) or the form (POST). */
function requestState(req: Request): string | undefined {
  const body: unknown = req.body;
  const fromBody =
    typeof body === 'object' && body !== null && 'state' in body ? body.state : undefined;
  const state = req.method === 'POST' ? fromBody : req.query.state;
  return typeof state === 'string' ? state : undefined;
}

/** How long a client should wait before refreshing again after the source couldn't be reached. */
const UNAVAILABLE_RETRY_SECONDS = 30;

/**
 * The SDK's /token answers every error but its own `server_error` with 400. When the energy
 * source can't be reached the refresh token is still good, so answer `temporarily_unavailable`
 * with 503 and Retry-After: clients retry a 503, and may drop the sign-in on a 400 or 500.
 */
const retryWhenUnavailable: RequestHandler = (_req, res, next) => {
  const json = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (
      typeof body === 'object' &&
      body !== null &&
      'error' in body &&
      body.error === 'temporarily_unavailable'
    ) {
      res.status(503).setHeader('Retry-After', String(UNAVAILABLE_RETRY_SECONDS));
    }
    return json(body);
  }) as Response['json'];
  next();
};

/**
 * Accept `client_secret_basic`-style client authentication at /token. Our clients are public, so
 * there is no secret to check, but some clients put the client_id in a Basic header rather than
 * the form body, where the SDK looks for it. Copy it across.
 */
const basicClientAuth: RequestHandler = (req, res, next) => {
  express.urlencoded({ extended: false, limit: '64kb' })(req, res, (error?: unknown) => {
    if (error !== undefined) {
      next(error);
      return;
    }
    const match = /^Basic[ \t]+([A-Za-z0-9+/]+={0,2})[ \t]*$/i.exec(
      req.headers.authorization ?? '',
    );
    const body: unknown = req.body;
    if (match?.[1] !== undefined && typeof body === 'object' && body !== null) {
      const decoded = Buffer.from(match[1], 'base64').toString('utf8');
      let clientId = '';
      try {
        clientId = decodeURIComponent(decoded.slice(0, Math.max(decoded.indexOf(':'), 0)));
      } catch {
        // Malformed escapes: leave the body alone and let the SDK reject the request.
      }
      const form = body as Record<string, unknown>;
      if (clientId !== '' && form.client_id === undefined) form.client_id = clientId;
    }
    next();
  });
};

interface LoginDeps {
  provider: EnergyOAuthProvider;
  registry: ProviderRegistry;
  isAllowed: (credentials: SourceCredentials) => boolean;
  limiter: FailedAuthLimiter;
  verifier: CredentialVerifier;
  logger: Logger;
  issuer: string;
}

const expired = (res: Response) =>
  sendMessagePage(
    res,
    400,
    'Sign-in link expired',
    'Go back to the app you were connecting and start again.',
  );

/** GET /login: the source picker's submit. Shows the chosen source's sign-in form. */
function sourceFormHandler(deps: LoginDeps): RequestHandler {
  const { provider, registry } = deps;
  return (req: Request, res: Response) => {
    const query = SourceChoice.safeParse(req.query);
    const request = query.success ? provider.openRequest(query.data.request) : undefined;
    if (!query.success || request === undefined) {
      expired(res);
      return;
    }
    const source = registry.get(query.data.source);
    if (source === undefined) {
      sendMessagePage(
        res,
        400,
        'Unknown data source',
        'Go back and choose a source from the list.',
      );
      return;
    }
    sendSignInPage(res, 200, {
      request: query.data.request,
      redirectUri: request.r,
      clientName: request.n,
      sources: registry.all,
      source,
    });
  };
}

/** POST /login: the sign-in form. Checks the password with the source, then redirects. */
function loginHandler(deps: LoginDeps): RequestHandler {
  const { provider, registry, isAllowed, limiter, verifier, logger, issuer } = deps;

  return async (req: Request, res: Response) => {
    const key = clientKey(req);
    const rateLimited = (retryAfterMs: number) => {
      auditAuth(logger, 'login_rate_limited', { ip: key });
      res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
      sendMessagePage(res, 429, 'Too many attempts', 'Wait a few minutes, then try again.');
    };
    const retryAfterMs = limiter.retryAfterMs(key);
    if (retryAfterMs > 0) {
      rateLimited(retryAfterMs);
      return;
    }

    const form = LoginForm.safeParse(req.body);
    const request = form.success ? provider.openRequest(form.data.request) : undefined;
    if (!form.success || request === undefined) {
      expired(res);
      return;
    }
    // The source is the user's choice, posted alongside the sealed request: check it against
    // the registry here, since this is the one that gets verified and sealed into the code.
    const source = registry.get(form.data.source);
    if (source === undefined) {
      sendMessagePage(
        res,
        400,
        'Unknown data source',
        'Go back and choose a source from the list.',
      );
      return;
    }

    const username = form.data.username.trim();
    const password = form.data.password;
    const retry = (status: number, error: string) =>
      sendSignInPage(res, status, {
        request: form.data.request,
        redirectUri: request.r,
        clientName: request.n,
        sources: registry.all,
        source,
        username,
        error,
      });

    if (username === '' || password === '') {
      retry(400, 'Enter your email and password.');
      return;
    }

    // One message for every refusal, so the form doesn't reveal which accounts are allowed.
    const refused = `${source.displayName} didn't accept that email and password.`;
    const credentials = new SourceCredentials(source.source, username, password);
    if (!isAllowed(credentials)) {
      limiter.recordFailure(key);
      auditAuth(logger, 'login_not_allowed', { source: source.source, ip: key });
      retry(401, refused);
      return;
    }

    // Reserve the check first: failures are only recorded once the source answers, so parallel
    // guesses would otherwise all get past the limit above.
    const attempt = limiter.begin(key);
    if ('retryAfterMs' in attempt) {
      rateLimited(attempt.retryAfterMs);
      return;
    }
    let verdict: 'ok' | 'rejected';
    try {
      verdict = await verifier(credentials);
      if (verdict === 'rejected') limiter.recordFailure(key);
    } catch (error) {
      logger.error('oauth login could not reach the energy source', {
        source: source.source,
        error,
      });
      retry(502, `Couldn't reach ${source.displayName} to check your password. Try again soon.`);
      return;
    } finally {
      attempt.release();
    }
    if (verdict === 'rejected') {
      auditAuth(logger, 'login_failed', { source: source.source, ip: key });
      retry(401, refused);
      return;
    }

    auditAuth(logger, 'login', { source: source.source, ip: key, client: request.cid });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.redirect(303, provider.issueCode(request, credentials, issuer));
  };
}

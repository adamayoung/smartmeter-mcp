import { randomUUID } from 'node:crypto';
import { hostHeaderValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, {
  type ErrorRequestHandler,
  type Express,
  type Request,
  type Response,
} from 'express';
import { allowList } from '../auth/allowList.js';
import { ToolCallLimiter } from '../auth/callLimiter.js';
import { type AuthLocals, mcpAuth, sendJsonRpcError } from '../auth/middleware.js';
import { FailedAuthLimiter } from '../auth/rateLimiter.js';
import type { Config } from '../config.js';
import type { ToolContext } from '../mcp/context.js';
import { createMcpServer } from '../mcp/server.js';
import { createOAuthServer } from '../oauth/router.js';
import { deriveKey } from '../oauth/sealer.js';
import { providerCredentialVerifier, type CredentialVerifier } from '../oauth/verify.js';
import { glowmarktFactory } from '../providers/glowmarkt/provider.js';
import { GlowmarktSessions } from '../providers/glowmarkt/sessions.js';
import { ProviderRegistry } from '../providers/registry.js';
import { defaultToolModules, type ToolModule } from '../tools/index.js';
import type { Logger } from '../util/logger.js';
import { SERVER_VERSION } from '../version.js';

export interface AppDependencies {
  logger: Logger;
  toolModules?: readonly ToolModule[];
  /** The energy sources on offer. Defaults to Glowmarkt only. */
  registry?: ProviderRegistry;
  /** `fetch` the providers use. Defaults to the global one. */
  fetch?: typeof fetch;
  limiter?: FailedAuthLimiter;
  /** Checks credentials at OAuth sign-in and refresh, and on each Basic request. Defaults to the source's own sign-in. */
  verifier?: CredentialVerifier;
  /** Clock for OAuth token expiry, injectable for tests. */
  now?: () => number;
  /** Per-account tool call limits. Defaults to one built from the config. */
  callLimiter?: ToolCallLimiter;
}

export function defaultRegistry(config: Config): ProviderRegistry {
  // Keyed from the OAuth key when there is one; random per process otherwise.
  const sessionKey = config.oauth && deriveKey(config.oauth.tokenKey, 'glowmarkt-sessions');
  return new ProviderRegistry([
    glowmarktFactory({
      applicationId: config.glowmarktApplicationId,
      sessions: new GlowmarktSessions({ key: sessionKey }),
    }),
  ]);
}

export function createApp(config: Config, deps: AppDependencies): Express {
  const { logger } = deps;
  const toolModules = deps.toolModules ?? defaultToolModules;
  const registry = deps.registry ?? defaultRegistry(config);
  const providerDeps = { fetch: deps.fetch ?? globalThis.fetch, logger };
  const isAllowed = allowList(config.allowedUsers);
  const limiter =
    deps.limiter ??
    new FailedAuthLimiter({ limit: config.authFailureLimit, windowMs: config.authFailureWindowMs });

  const callLimiter =
    deps.callLimiter ??
    new ToolCallLimiter({
      windows: [
        { limit: config.callLimits.perMinute, windowMs: 60_000 },
        { limit: config.callLimits.perHour, windowMs: 3_600_000 },
      ],
    });

  const app = express();
  app.disable('x-powered-by');
  // Who may set X-Forwarded-For: a proxy on this machine by default, or N hops (TRUST_PROXY=1
  // behind Azure App Service's front end).
  app.set('trust proxy', config.trustProxy);

  // Request log: method, path, status, timing, IP. Never headers, bodies or query strings.
  app.use((req, res, next) => {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      logger.info('request', {
        method: req.method,
        // originalUrl: req.path is rewritten by routers. Drop the query string.
        path: req.originalUrl.split('?')[0],
        status: res.statusCode,
        ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
        ip: req.ip,
      });
    });
    next();
  });

  app.get('/healthz', (_req, res) => {
    // GIT_SHA is baked into the image, so a deploy can tell the new container is the live one.
    const revision = process.env.GIT_SHA;
    res.json({
      status: 'ok',
      version: SERVER_VERSION,
      ...(revision === undefined || revision === '' ? {} : { revision }),
    });
  });

  const verifier = deps.verifier ?? providerCredentialVerifier(registry, providerDeps);
  const oauth =
    config.oauth === undefined
      ? undefined
      : createOAuthServer({
          config: config.oauth,
          registry,
          isAllowed,
          limiter,
          verifier,
          logger,
          now: deps.now,
        });
  if (oauth !== undefined) app.use(oauth.router);

  const mcp = express.Router();
  if (config.allowedHosts.length > 0) {
    mcp.use(hostHeaderValidation([...config.allowedHosts]));
  }
  mcp.post(
    '/',
    mcpAuth({
      limiter,
      registry,
      isAllowed,
      verifier,
      logger,
      bearer:
        oauth === undefined
          ? undefined
          : {
              credentialsFor: (token) => oauth.provider.credentialsForAccessToken(token),
              clientFor: (token) => oauth.provider.clientForAccessToken(token),
              resourceMetadataUrl: oauth.resourceMetadataUrl,
            },
    }),
    express.json({ limit: '1mb' }),
    async (req: Request, res: Response<unknown, AuthLocals>) => {
      const requestLogger = logger.child({ requestId: randomUUID() });
      const { credentials, clientKey, scheme, client } = res.locals;
      // mcpAuth only lets registered sources through.
      const factory = registry.get(credentials.source);
      if (factory === undefined) {
        sendJsonRpcError(res, 403, -32003, 'This account is not allowed on this server');
        return;
      }
      const context: ToolContext = {
        credentials,
        provider: factory.create(credentials, { ...providerDeps, logger: requestLogger }),
        logger: requestLogger,
        reportAuthFailure: () => {
          requestLogger.warn('upstream auth failure reported', { ip: clientKey, scheme });
          // A bearer token only holds a password the source accepted at sign-in, so a rejection
          // now means it was changed, not guessed. Don't lock out Claude's shared IPs over it;
          // the next token refresh re-checks the password and fails with invalid_grant.
          if (scheme === 'basic') limiter.recordFailure(clientKey);
        },
        client,
      };

      // Stateless: a fresh server + transport per request, so credentials never outlive it.
      const server = createMcpServer(context, toolModules, { limiter: callLimiter });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });

      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (error) {
        requestLogger.error('mcp request failed', { error });
        if (!res.headersSent) sendJsonRpcError(res, 500, -32603, 'Internal server error');
      }
    },
  );
  mcp.all('/', (_req, res) => {
    // Stateless server: no standalone SSE stream (GET) and no sessions to end (DELETE).
    res.setHeader('Allow', 'POST');
    sendJsonRpcError(res, 405, -32000, 'Method not allowed');
  });
  app.use('/mcp', mcp);

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  const onError: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    const status = httpStatusOf(error);
    if (status === 400 || status === 413) {
      sendJsonRpcError(res, status, -32700, status === 413 ? 'Request too large' : 'Parse error');
      return;
    }
    logger.error('unhandled error', { error });
    if (!res.headersSent) sendJsonRpcError(res, 500, -32603, 'Internal server error');
  };
  app.use(onError);

  return app;
}

function httpStatusOf(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    if (typeof error.status === 'number') return error.status;
  }
  return undefined;
}

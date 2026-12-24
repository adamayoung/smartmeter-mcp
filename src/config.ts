import { z } from 'zod';
import { accountKey } from './auth/credentials.js';
import { isSourceId } from './providers/sources.js';

const csv = z
  .string()
  .optional()
  .transform((value) =>
    (value ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );

const EnvSchema = z.object({
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
  ALLOWED_HOSTS: csv,
  ALLOWED_USERS: csv,
  CORS_ALLOWED_ORIGINS: csv,
  AUTH_FAILURE_LIMIT: z.coerce.number().int().min(1).default(10),
  AUTH_FAILURE_WINDOW_SECONDS: z.coerce.number().int().min(1).default(900),
  // Per-account tool call limits: a safety net against a runaway agent, not a quota.
  READ_CALLS_PER_MINUTE: z.coerce.number().int().min(1).default(120),
  READ_CALLS_PER_HOUR: z.coerce.number().int().min(1).default(1500),
  // Express `trust proxy`: 'loopback' (a proxy on this machine) or a hop count (e.g. 1 behind
  // Azure App Service's front end). Decides whether X-Forwarded-For sets the client IP.
  TRUST_PROXY: z
    .union([z.literal('loopback'), z.coerce.number().int().min(0).max(10)])
    .default('loopback'),
  // OAuth (for Claude.ai, Desktop and mobile). On only when both PUBLIC_URL and OAUTH_TOKEN_KEY
  // are set; Basic auth keeps working either way.
  PUBLIC_URL: z.url({ protocol: /^https?$/ }).optional(),
  OAUTH_TOKEN_KEY: z.string().trim().optional(),
  OAUTH_ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(3600),
  OAUTH_REFRESH_TOKEN_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(3600)
    .max(90 * 86_400)
    .default(30 * 86_400),
  OAUTH_REDIRECT_URIS: csv,
  // Glowmarkt's API wants an application id on every call. Defaults to the Bright app's public id.
  GLOWMARKT_APPLICATION_ID: z.uuid().optional(),
});

/** Where Claude's hosted apps (claude.ai, Desktop, mobile, Cowork) send the OAuth response. */
export const CLAUDE_REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';

export interface OAuthConfig {
  /** Public origin of this server, e.g. https://mcp.example.com. Also the OAuth issuer. */
  readonly publicUrl: URL;
  /** 32-byte AES-256-GCM key that seals OAuth tokens. The only server-side secret. */
  readonly tokenKey: Buffer;
  readonly accessTokenTtlSeconds: number;
  /** Absolute lifetime of a sign-in: rotated refresh tokens keep the first one's expiry. */
  readonly refreshTokenTtlSeconds: number;
  /** Exact non-loopback redirect URIs clients may register. Loopback (Claude Code) is always ok. */
  readonly redirectUris: readonly string[];
}

export interface Config {
  readonly host: string;
  readonly port: number;
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error' | 'silent';
  /** Host header values accepted on /mcp. Empty disables DNS rebinding protection. */
  readonly allowedHosts: readonly string[];
  /**
   * Origins, beyond loopback, whose pages may call /mcp from a browser (CORS), e.g.
   * https://inspector.example.com.
   */
  readonly corsAllowedOrigins: readonly string[];
  /** Lower-cased `source:username` entries allowed to call the server. Empty allows any. */
  readonly allowedUsers: readonly string[];
  readonly authFailureLimit: number;
  readonly authFailureWindowMs: number;
  /** Per-account tool call limits. */
  readonly callLimits: { readonly perMinute: number; readonly perHour: number };
  /** Express `trust proxy` setting: 'loopback' or the number of trusted proxy hops. */
  readonly trustProxy: 'loopback' | number;
  /** OAuth authorization server settings, or undefined when OAuth is off. */
  readonly oauth?: OAuthConfig;
  /** Overrides the built-in Glowmarkt application id. */
  readonly glowmarktApplicationId?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Treat empty strings as unset so `PORT=` in a .env file falls back to the default.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  const parsed = EnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const e = parsed.data;
  return {
    host: e.HOST,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    allowedHosts: e.ALLOWED_HOSTS,
    allowedUsers: e.ALLOWED_USERS.map(allowedUser),
    corsAllowedOrigins: e.CORS_ALLOWED_ORIGINS.map(corsOrigin),
    authFailureLimit: e.AUTH_FAILURE_LIMIT,
    authFailureWindowMs: e.AUTH_FAILURE_WINDOW_SECONDS * 1000,
    callLimits: { perMinute: e.READ_CALLS_PER_MINUTE, perHour: e.READ_CALLS_PER_HOUR },
    trustProxy: e.TRUST_PROXY,
    oauth: oauthConfig(e),
    glowmarktApplicationId: e.GLOWMARKT_APPLICATION_ID,
  };
}

/**
 * An ALLOWED_USERS entry is `source:username`. A bare username is refused rather than applied to
 * every source: the same email on another provider may be someone else's account.
 */
function allowedUser(entry: string): string {
  const separator = entry.indexOf(':');
  const source = entry.slice(0, Math.max(separator, 0)).trim().toLowerCase();
  const username = entry.slice(separator + 1).trim();
  if (separator <= 0 || username === '' || !isSourceId(source)) {
    throw new Error(
      'Invalid configuration: ALLOWED_USERS entries must be source:username ' +
        '(e.g. glowmarkt:user@example.com)',
    );
  }
  return accountKey(source, username);
}

/** A CORS origin is a bare `scheme://host[:port]`; `*` or a URL with a path would never match. */
function corsOrigin(entry: string): string {
  if (!URL.canParse(entry) || new URL(entry).origin !== entry) {
    throw new Error(
      'Invalid configuration: CORS_ALLOWED_ORIGINS entries must be origins ' +
        '(e.g. https://inspector.example.com)',
    );
  }
  return entry;
}

function oauthConfig(e: z.infer<typeof EnvSchema>): OAuthConfig | undefined {
  if (e.PUBLIC_URL === undefined && e.OAUTH_TOKEN_KEY === undefined) return undefined;
  if (e.PUBLIC_URL === undefined || e.OAUTH_TOKEN_KEY === undefined) {
    throw new Error('Invalid configuration: set both PUBLIC_URL and OAUTH_TOKEN_KEY, or neither');
  }

  const publicUrl = new URL(e.PUBLIC_URL);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname);
  if (publicUrl.protocol !== 'https:' && !loopback) {
    throw new Error('Invalid configuration: PUBLIC_URL must be https (except on localhost)');
  }
  if (publicUrl.pathname !== '/' || publicUrl.search !== '' || publicUrl.hash !== '') {
    throw new Error('Invalid configuration: PUBLIC_URL must be an origin, e.g. https://host');
  }

  // Never echo the value: it's the one secret the server has.
  if (e.OAUTH_TOKEN_KEY.startsWith('@Microsoft.KeyVault(')) {
    throw new Error(
      "Invalid configuration: OAUTH_TOKEN_KEY is an unresolved Key Vault reference. Check the app's " +
        'identity has Key Vault Secrets User on the vault',
    );
  }
  const tokenKey = Buffer.from(e.OAUTH_TOKEN_KEY, 'base64');
  if (tokenKey.length !== 32 || !/^[A-Za-z0-9+/]+={0,2}$/.test(e.OAUTH_TOKEN_KEY)) {
    throw new Error(
      'Invalid configuration: OAUTH_TOKEN_KEY must be 32 random bytes, base64 encoded ' +
        '(openssl rand -base64 32)',
    );
  }

  for (const uri of e.OAUTH_REDIRECT_URIS) {
    if (!URL.canParse(uri) || new URL(uri).protocol !== 'https:') {
      throw new Error('Invalid configuration: OAUTH_REDIRECT_URIS must be https URLs');
    }
  }

  return {
    publicUrl,
    tokenKey,
    accessTokenTtlSeconds: e.OAUTH_ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTtlSeconds: e.OAUTH_REFRESH_TOKEN_TTL_SECONDS,
    redirectUris: [CLAUDE_REDIRECT_URI, ...e.OAUTH_REDIRECT_URIS],
  };
}

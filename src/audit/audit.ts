import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Logger } from '../util/logger.js';

/** Who made a call: the auth scheme and, for OAuth, which registered client. */
export type CallerClient =
  | { auth: 'basic' }
  | {
      auth: 'oauth';
      /** Short fingerprint of the sealed client id (never the id itself, which is long). */
      id?: string;
      /** The name the client registered with, e.g. "Claude". */
      name?: string;
    };

/** Why a tool call failed, coarsely. Never the upstream message itself. */
export type ErrorClass =
  'auth' | 'not_found' | 'not_supported' | 'invalid' | 'upstream' | 'rate_limited' | 'internal';

/**
 * Flat, non-identifying facts about a call: counts, the interval, a range length in days, the
 * fuel. Never meter or resource ids, readings, rates, exact dates, usernames or tokens.
 */
export type AuditDetails = Record<string, string | number | boolean | null | undefined>;

interface Annotation {
  errorClass?: ErrorClass;
  details?: AuditDetails;
}

const annotations = new WeakMap<object, Annotation>();

/**
 * Attach audit facts to a tool result. The audit wrapper in `createMcpServer` reads them when
 * it logs the call; nothing is added to what the client sees.
 */
export function annotate<T extends CallToolResult>(result: T, annotation: Annotation): T {
  annotations.set(result, { ...annotations.get(result), ...annotation });
  return result;
}

export function annotationOf(result: unknown): Annotation {
  return typeof result === 'object' && result !== null ? (annotations.get(result) ?? {}) : {};
}

const MAX_LABEL = 80;

export interface ToolCallAudit {
  tool: string;
  outcome: 'ok' | 'error';
  errorClass?: ErrorClass;
  ms: number;
  source: string;
  client: CallerClient | undefined;
  details?: AuditDetails;
}

/**
 * One audit line per tool call: a JSON log line with `msg: "audit"`, which App Service sends to
 * Log Analytics (AppServiceConsoleLogs). The username isn't included: the server is
 * single-account, and it's personal data.
 */
export function auditToolCall(logger: Logger, event: ToolCallAudit): void {
  logger.info('audit', {
    audit: 'tool_call',
    tool: event.tool,
    outcome: event.outcome,
    ...(event.errorClass === undefined ? {} : { errorClass: event.errorClass }),
    ms: event.ms,
    source: event.source,
    client: event.client ?? { auth: 'unknown' },
    details: clean(event.details ?? {}),
  });
}

export type AuthEvent =
  | 'login'
  | 'login_failed'
  | 'login_not_allowed'
  | 'login_rate_limited'
  | 'refresh'
  | 'refresh_failed'
  | 'not_allowed';

/** One audit line per sign-in event (OAuth login or refresh, allow-list refusals). */
export function auditAuth(
  logger: Logger,
  event: AuthEvent,
  fields: { source?: string; ip?: string; client?: string },
): void {
  logger.info('audit', { audit: 'auth', event, ...fields });
}

function clean(details: AuditDetails): AuditDetails {
  const out: AuditDetails = {};
  for (const [key, value] of Object.entries(details)) {
    if (value === undefined) continue;
    out[key] = typeof value === 'string' ? truncate(value) : value;
  }
  return out;
}

function truncate(value: string): string {
  const oneLine = value.replace(/[\r\n\t]+/g, ' ');
  return oneLine.length <= MAX_LABEL ? oneLine : `${oneLine.slice(0, MAX_LABEL - 1)}…`;
}

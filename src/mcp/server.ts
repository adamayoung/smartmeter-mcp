import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { annotationOf, auditToolCall } from '../audit/audit.js';
import { callRefusalMessage, type ToolCallLimiter } from '../auth/callLimiter.js';
import { errorResult } from '../tools/result.js';
import { defaultToolModules, type ToolModule } from '../tools/index.js';
import { SERVER_NAME, SERVER_VERSION } from '../version.js';
import type { ToolContext } from './context.js';

export const SERVER_INSTRUCTIONS =
  "Read-only access to the caller's UK smart meter data: electricity and gas consumption and " +
  'cost, tariffs and meter reads. Start with list_meters to get meterIds; other tools take one. ' +
  'Times are ISO 8601; energy is in kWh and money in pence. Smart meter data usually arrives a ' +
  'day or more late, so a missing recent day means "not arrived yet", not zero usage.';

export interface McpServerOptions {
  /** Per-account tool call limits. Every tool call is counted when set. */
  limiter?: ToolCallLimiter;
}

/** Build an MCP server bound to one request's context, with every tool module registered. */
export function createMcpServer(
  context: ToolContext,
  modules: readonly ToolModule[] = defaultToolModules,
  options: McpServerOptions = {},
): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  );
  wrapToolCalls(server, context, options.limiter);
  for (const module of modules) {
    module.register(server, context);
  }
  return server;
}

/**
 * Wrap `registerTool` (and refuse the older `tool()`) so every tool is counted against the caller's
 * limits before its handler runs and writes one audit line when it finishes. Arguments are
 * validated before this runs, so malformed calls are neither counted nor audited.
 */
function wrapToolCalls(server: McpServer, context: ToolContext, limiter?: ToolCallLimiter): void {
  type Handler = (...params: unknown[]) => unknown;
  const register = server.registerTool.bind(server);
  const wrapped = (name: string, config: unknown, handler: Handler) => {
    const guarded: Handler = async (...params) => {
      const started = Date.now();
      let result: unknown;
      const refusal = limiter?.take(context.credentials.accountKey);
      if (refusal !== undefined) {
        context.logger.warn('tool call rate limited', {
          tool: name,
          limit: refusal.limit,
          windowSeconds: refusal.windowMs / 1000,
        });
        result = errorResult(callRefusalMessage(name, refusal), 'rate_limited');
      } else {
        try {
          result = await handler(...params);
        } catch (error) {
          audit(name, started, { isError: true }, 'internal');
          throw error;
        }
      }
      audit(name, started, result);
      return result;
    };
    return register(name, config as never, guarded as never);
  };
  server.registerTool = wrapped as typeof server.registerTool;
  // The older `tool()` registers without going through `registerTool`, so it would skip the
  // limits and the audit line. Refuse it rather than let a module use it by mistake.
  server.tool = () => {
    throw new Error('Register tools with registerTool, so calls are rate limited and audited');
  };

  const audit = (tool: string, started: number, result: unknown, forced?: 'internal') => {
    const { errorClass, details } = annotationOf(result);
    const isError =
      typeof result === 'object' && result !== null && 'isError' in result && result.isError;
    auditToolCall(context.logger, {
      tool,
      outcome: isError === true ? 'error' : 'ok',
      errorClass: forced ?? errorClass ?? (isError === true ? 'internal' : undefined),
      ms: Date.now() - started,
      source: context.credentials.source,
      client: context.client,
      details,
    });
  };
}

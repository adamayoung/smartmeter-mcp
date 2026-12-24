import type { McpServerOptions } from '@modelcontextprotocol/server';
import type { Logger } from '../util/logger.js';

type SdkLogger = NonNullable<McpServerOptions['logger']>;

/**
 * Sends the MCP SDK's own diagnostics to our logger; it writes to the console otherwise. The SDK
 * only logs about how tools are registered, never about a request, but keep just the message text
 * so nothing else it passes can end up in the log.
 */
export function sdkLogger(logger: Logger): SdkLogger {
  const text = (args: unknown[]) => args.filter((arg) => typeof arg === 'string').join(' ');
  return {
    debug: (...args) => logger.debug('mcp sdk', { detail: text(args) }),
    warn: (...args) => logger.warn('mcp sdk', { detail: text(args) }),
  };
}

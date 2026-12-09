import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolContext } from '../mcp/context.js';

/**
 * A group of related tools. `register` is called once per request with that request's context,
 * so handlers can close over `context.provider`.
 *
 * Every tool is read-only in v1: register with `READ_ONLY` from `./result.ts`.
 */
export interface ToolModule {
  readonly name: string;
  register(server: McpServer, context: ToolContext): void;
}

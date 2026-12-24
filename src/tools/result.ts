import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/server';
import { type AuditDetails, annotate, type ErrorClass } from '../audit/audit.js';
import type { ToolContext } from '../mcp/context.js';
import { isProviderError } from '../providers/types.js';

/** Annotations for every v1 tool: reads only, talking to an outside service. */
export const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

/**
 * A successful tool result carrying JSON, as text and as structured content. The text isn't
 * pretty-printed: the reader is a model, and indentation doubles the size of a long series.
 */
export function jsonResult(data: Record<string, unknown>, details?: AuditDetails): CallToolResult {
  const result: CallToolResult = {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
  };
  return details === undefined ? result : annotate(result, { details });
}

/** A tool-level error the model can see and react to (not a protocol error). */
export function errorResult(message: string, errorClass?: ErrorClass): CallToolResult {
  const result: CallToolResult = { content: [{ type: 'text', text: message }], isError: true };
  return errorClass === undefined ? result : annotate(result, { errorClass });
}

/**
 * Runs a tool body and maps provider failures to tool errors in one place: a rejected password
 * feeds the failed-auth limiter; not found, not supported and invalid input pass their (safe)
 * message through; anything else is logged and becomes a generic "could not reach" message.
 */
export async function runTool(
  context: ToolContext,
  tool: string,
  body: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await body();
  } catch (error) {
    if (isProviderError(error)) {
      switch (error.kind) {
        case 'auth':
          context.reportAuthFailure();
          return errorResult(
            'The energy account rejected the saved sign-in. Ask the user to reconnect this ' +
              'server and sign in again.',
            'auth',
          );
        case 'not_found':
          return errorResult(`${error.message} Call list_meters for valid meterIds.`, 'not_found');
        case 'not_supported':
          return errorResult(error.message, 'not_supported');
        case 'invalid':
          return errorResult(error.message, 'invalid');
        case 'upstream':
          break;
      }
    }
    context.logger.error('tool failed', { tool, error });
    return errorResult(
      'Could not reach the energy data service. Try again in a minute.',
      isProviderError(error, 'upstream') ? 'upstream' : 'internal',
    );
  }
}

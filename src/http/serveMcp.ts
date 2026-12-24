import {
  NodeStreamableHTTPServerTransport,
  toNodeHandler,
  toWebRequest,
} from '@modelcontextprotocol/node';
import { createMcpHandler, isLegacyRequest, type McpServer } from '@modelcontextprotocol/server';
import type { Request, Response } from 'express';
import { sdkLogger } from '../mcp/sdkLogger.js';
import type { Logger } from '../util/logger.js';

/**
 * Answers one POST to /mcp in whichever protocol the client speaks: revision 2026-07-28, where
 * every request describes itself, or the 2025 revisions that start with `initialize`. Both get
 * plain JSON and a server built by `createServer` for this request alone, so the caller's
 * credentials never outlive it.
 *
 * The SDK's `createMcpHandler` can serve both, but answers 2025 clients with an event stream.
 */
export async function serveMcp(
  req: Request,
  res: Response,
  createServer: () => McpServer,
  logger: Logger,
): Promise<void> {
  // express.json() leaves the body undefined when it isn't JSON; the 2025 transport refuses those.
  const body: unknown = req.body;
  if (body === undefined || (await speaks2025(req, body))) {
    await serve2025(req, res, createServer());
    return;
  }

  const errors: Error[] = [];
  const onerror = (error: Error) => errors.push(error);
  const handler = createMcpHandler(createServer, {
    legacy: 'reject',
    onerror,
    logger: sdkLogger(logger),
  });
  await toNodeHandler(handler, { onerror })(req, res, body);
  for (const error of errors) {
    // The SDK answers its own failures and our refusals alike; the status tells them apart.
    if (res.statusCode >= 500) logger.error('mcp request failed', errorKind(error));
    else logger.info('mcp request refused', errorKind(error));
  }
}

/** A request the web-standard `Request` can't represent, such as one with a malformed Host. */
export class MalformedRequestError extends Error {
  readonly status = 400;
}

async function speaks2025(req: Request, body: unknown): Promise<boolean> {
  let request;
  try {
    request = await toWebRequest(req, body);
  } catch {
    // The original error quotes the Host header and the query string.
    throw new MalformedRequestError('Malformed request');
  }
  return isLegacyRequest(request, body);
}

/** What may be logged about an SDK error: its message can quote headers and query strings. */
export function errorKind(error: unknown): { error: string; code?: string | number } {
  if (!(error instanceof Error)) return { error: typeof error };
  const code = 'code' in error ? error.code : undefined;
  return {
    error: error.name,
    ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
  };
}

async function serve2025(req: Request, res: Response, server: McpServer): Promise<void> {
  const transport = new NodeStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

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
  if (body === undefined || (await isLegacyRequest(await toWebRequest(req, body), body))) {
    await serve2025(req, res, createServer());
    return;
  }

  // The SDK's error messages can quote header values, so log the kind of error only.
  const onerror = (error: Error) => {
    const code = 'code' in error && typeof error.code === 'number' ? error.code : undefined;
    logger.info('mcp request refused', { error: error.name, code });
  };
  const handler = createMcpHandler(createServer, {
    legacy: 'reject',
    onerror,
    logger: sdkLogger(logger),
  });
  await toNodeHandler(handler, { onerror })(req, res, body);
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

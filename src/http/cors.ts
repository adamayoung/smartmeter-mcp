import type { RequestHandler } from 'express';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Response headers a browser client needs to read: the sign-in challenge and rate limit pause. */
const EXPOSED_HEADERS = 'WWW-Authenticate, Retry-After';

/**
 * CORS for `/mcp`, so a browser-based MCP client (the MCP Inspector, a local web app) can call
 * it. Only loopback origins and the configured ones get an answer: any page can already send
 * requests, but without these headers a browser won't let it set `Authorization` or read the
 * reply, which keeps other sites' visitors from being used to guess passwords. Credentials are
 * always an explicit header, never a cookie, so `Allow-Credentials` is never sent.
 *
 * A request from another origin is not refused, only left without CORS headers: server-side
 * clients may send an `Origin` too, and they authenticate like anyone else.
 */
export function mcpCors(allowedOrigins: readonly string[]): RequestHandler {
  const allowed = new Set(allowedOrigins);
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (origin === undefined || !(allowed.has(origin) || isLoopbackOrigin(origin))) {
      next();
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.vary('Origin');
    res.setHeader('Access-Control-Expose-Headers', EXPOSED_HEADERS);
    const requestedMethod = req.headers['access-control-request-method'];
    if (req.method !== 'OPTIONS' || requestedMethod === undefined) {
      next();
      return;
    }
    // Preflight. The protocol adds request headers from revision to revision (Mcp-Method,
    // Mcp-Name, ...), so allow what the browser asks for: with no cookies in play, no header
    // gives a page more than the credentials it already holds.
    const requestedHeaders = req.headers['access-control-request-headers'];
    res.setHeader('Access-Control-Allow-Methods', 'POST');
    if (requestedHeaders !== undefined) {
      res.setHeader('Access-Control-Allow-Headers', requestedHeaders);
      res.vary('Access-Control-Request-Headers');
    }
    res.setHeader('Access-Control-Max-Age', '600');
    res.status(204).end();
  };
}

/** `http://localhost:6274` and friends: a page served from the user's own machine. */
function isLoopbackOrigin(origin: string): boolean {
  if (!URL.canParse(origin)) return false;
  const url = new URL(origin);
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    LOOPBACK_HOSTS.has(url.hostname) &&
    url.origin === origin
  );
}

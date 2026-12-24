import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/http/app.js';
import type { CredentialVerifier } from '../src/oauth/verify.js';
import { jsonResult } from '../src/tools/result.js';
import type { ToolModule } from '../src/tools/types.js';
import { createLogger } from '../src/util/logger.js';

const USERNAME = 'me@example.com';
const PASSWORD = 'correct horse battery';
const basic = (user: string, pass: string) =>
  `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
const AUTH = basic(USERNAME, PASSWORD);
const MCP_HEADERS = { Accept: 'application/json, text/event-stream' };

/** Test-only module proving that tool handlers receive the request's credentials. */
const probeTools: ToolModule = {
  name: 'probe',
  register(server, context) {
    server.registerTool(
      'whoami',
      { description: 'Echo the caller account', annotations: { readOnlyHint: true } },
      () =>
        jsonResult({ source: context.credentials.source, username: context.credentials.username }),
    );
    server.registerTool(
      'reject',
      {
        description: 'Simulate the source rejecting the password',
        inputSchema: z.object({ n: z.number() }),
      },
      () => {
        context.reportAuthFailure();
        return {
          content: [{ type: 'text', text: 'The source rejected the credentials' }],
          isError: true,
        };
      },
    );
  },
};

const acceptAll: CredentialVerifier = () => Promise.resolve('ok');

function setup(env: NodeJS.ProcessEnv = {}, verifier = acceptAll) {
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', sink: (line) => lines.push(line) });
  const app = createApp(loadConfig({ AUTH_FAILURE_LIMIT: '3', ...env }), {
    logger,
    toolModules: [probeTools],
    verifier,
  });
  return { app, lines };
}

const rpc = (method: string, params: Record<string, unknown> = {}, id = 1) => ({
  jsonrpc: '2.0',
  id,
  method,
  params,
});

const initialize = rpc('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'test', version: '0.0.0' },
});

describe('HTTP app', () => {
  it('serves an unauthenticated health check', async () => {
    const { app } = setup();
    const res = await request(app).get('/healthz');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok' });
  });

  it('challenges requests without credentials', async () => {
    const { app } = setup();
    const res = await request(app).post('/mcp').set(MCP_HEADERS).send(initialize);
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toMatch(/^Basic realm="smartmeter-mcp"/);
  });

  it('only allows POST on /mcp', async () => {
    const { app } = setup();
    const res = await request(app).get('/mcp').set('Authorization', AUTH);
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('POST');
  });

  it('initializes and lists tools with valid credentials', async () => {
    const { app } = setup();
    const init = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('Authorization', AUTH)
      .send(initialize);
    expect(init.status).toBe(200);
    expect(init.body.result.serverInfo.name).toBe('smartmeter-mcp');
    expect(init.headers['mcp-session-id']).toBeUndefined(); // stateless

    const list = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('Authorization', AUTH)
      .send(rpc('tools/list'));
    expect(list.body.result.tools.map((t: { name: string }) => t.name)).toEqual([
      'whoami',
      'reject',
    ]);
  });

  it('gives tool handlers the credentials of their own request only', async () => {
    const { app } = setup();
    const call = (user: string) =>
      request(app)
        .post('/mcp')
        .set(MCP_HEADERS)
        .set('Authorization', basic(user, PASSWORD))
        .send(rpc('tools/call', { name: 'whoami', arguments: {} }));
    const [a, b] = await Promise.all([call('a@example.com'), call('b@example.com')]);
    expect(a.body.result.structuredContent).toEqual({
      source: 'glowmarkt',
      username: 'a@example.com',
    });
    expect(b.body.result.structuredContent).toEqual({
      source: 'glowmarkt',
      username: 'b@example.com',
    });
  });

  it('never writes the password or Authorization header to the log', async () => {
    const { app, lines } = setup();
    await request(app).post('/mcp').set(MCP_HEADERS).set('Authorization', AUTH).send(initialize);
    await request(app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('Authorization', AUTH)
      .send(rpc('tools/call', { name: 'reject', arguments: { n: 1 } }));
    const log = lines.join('\n');
    expect(lines.length).toBeGreaterThan(0);
    expect(log).not.toContain(PASSWORD);
    expect(log).not.toContain(AUTH.slice(6));
    expect(log).not.toContain(USERNAME);
  });

  it('enforces the ALLOWED_USERS allowlist per source', async () => {
    const { app } = setup({ ALLOWED_USERS: 'glowmarkt:Me@Example.com' });
    const ok = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('Authorization', AUTH)
      .send(initialize);
    expect(ok.status).toBe(200);
    const denied = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('Authorization', basic('someone@else.com', PASSWORD))
      .send(initialize);
    expect(denied.status).toBe(401);
  });

  it('answers an account off the allow-list exactly like a wrong password', async () => {
    const checked: string[] = [];
    const { app, lines } = setup({ ALLOWED_USERS: `glowmarkt:${USERNAME}` }, (credentials) => {
      checked.push(credentials.username);
      return Promise.resolve('rejected');
    });
    const post = (user: string) =>
      request(app)
        .post('/mcp')
        .set(MCP_HEADERS)
        .set('Authorization', basic(user, 'wrong-pass-word'))
        .send(initialize);
    const wrong = await post(USERNAME);
    const denied = await post('someone@else.com');
    expect(denied.status).toBe(401);
    expect(denied.status).toBe(wrong.status);
    expect(denied.body).toEqual(wrong.body);
    const headers = (res: typeof wrong) => ({ ...res.headers, date: undefined });
    expect(headers(denied)).toEqual(headers(wrong));
    // Only the allowed account's password goes to the source, and both count as failures.
    expect(checked).toEqual([USERNAME]);
    await post('someone@else.com');
    expect((await post(USERNAME)).status).toBe(429);
    expect(lines.join('\n')).not.toMatch(/someone@else\.com|wrong-pass-word/);
  });

  it('rate limits an IP after repeated malformed credentials', async () => {
    const { app } = setup();
    for (let i = 0; i < 3; i += 1) {
      const res = await request(app)
        .post('/mcp')
        .set('Authorization', 'Basic !!!')
        .send(initialize);
      expect(res.status).toBe(401);
    }
    const blocked = await request(app).post('/mcp').set('Authorization', AUTH).send(initialize);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('rate limits when tools report the source rejected the credentials', async () => {
    const { app } = setup();
    for (let i = 0; i < 3; i += 1) {
      await request(app)
        .post('/mcp')
        .set(MCP_HEADERS)
        .set('Authorization', AUTH)
        .send(rpc('tools/call', { name: 'reject', arguments: { n: i } }));
    }
    const blocked = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('Authorization', AUTH)
      .send(initialize);
    expect(blocked.status).toBe(429);
  });

  /** A source that only accepts PASSWORD and answers when told to. */
  function slowSource() {
    let open = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    const checked: string[] = [];
    const verifier: CredentialVerifier = async (credentials) => {
      checked.push(credentials.password);
      await opened;
      return credentials.password === PASSWORD ? 'ok' : 'rejected';
    };
    return { verifier, checked, open: () => open() };
  }

  const whoami = (app: ReturnType<typeof setup>['app'], password: string) =>
    request(app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('Authorization', basic(USERNAME, password))
      .send(rpc('tools/call', { name: 'whoami', arguments: {} }));

  it('checks no more passwords than the limit when guesses arrive in parallel', async () => {
    const source = slowSource();
    const { app, lines } = setup({}, source.verifier);
    const guesses = Array.from({ length: 20 }, (_, i) => whoami(app, `guess-${i}`).then((r) => r));
    await vi.waitFor(() =>
      expect(lines.filter((l) => l.includes('rate limited'))).toHaveLength(17),
    );
    source.open();
    const statuses = (await Promise.all(guesses)).map((res) => res.status);
    expect(source.checked).toHaveLength(3);
    expect(statuses.filter((status) => status === 401)).toHaveLength(3);
    expect(statuses.filter((status) => status === 429)).toHaveLength(17);
    expect((await whoami(app, PASSWORD)).status).toBe(429);
    expect(lines.join('\n')).not.toMatch(/guess-|me@example\.com/);
  });

  it('does not free a slot when the caller hangs up before the source answers', async () => {
    const source = slowSource();
    const { app } = setup({}, source.verifier);
    const server = app.listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const post = (password: string, signal?: AbortSignal) =>
        fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: { Authorization: basic(USERNAME, password) },
          signal,
        });
      const hangUp = new AbortController();
      const aborted = [0, 1, 2].map((i) => post(`guess-${i}`, hangUp.signal).catch(() => 'gone'));
      await vi.waitFor(() => expect(source.checked).toHaveLength(3));
      hangUp.abort();
      expect(await Promise.all(aborted)).toEqual(['gone', 'gone', 'gone']);
      expect((await post('guess-3')).status).toBe(429);
      expect(source.checked).toHaveLength(3);
    } finally {
      source.open();
      server.close();
    }
  });

  it('lets one client make many parallel calls with the same password', async () => {
    const source = slowSource();
    const { app } = setup({}, source.verifier);
    const calls = Array.from({ length: 12 }, () => whoami(app, PASSWORD).then((r) => r));
    await vi.waitFor(() => expect(source.checked).toHaveLength(12));
    source.open();
    for (const res of await Promise.all(calls)) expect(res.status).toBe(200);
  });

  it("does not let wrong passwords use up the account's tool calls", async () => {
    const source = slowSource();
    source.open();
    const { app } = setup(
      { READ_CALLS_PER_MINUTE: '2', AUTH_FAILURE_LIMIT: '100' },
      source.verifier,
    );
    for (let i = 0; i < 5; i += 1) expect((await whoami(app, 'wrong')).status).toBe(401);
    const mine = await whoami(app, PASSWORD);
    expect(mine.body.result.structuredContent).toMatchObject({ username: USERNAME });
  });

  it('answers 503 without counting a failure when the source is unreachable', async () => {
    const { app } = setup({}, () => Promise.reject(new Error('ETIMEDOUT')));
    for (let i = 0; i < 5; i += 1) expect((await whoami(app, PASSWORD)).status).toBe(503);
  });

  it('limits an IPv6 network, not each of its addresses', async () => {
    const { app } = setup({ TRUST_PROXY: '1' });
    const from = (address: string, authorization: string) =>
      request(app)
        .post('/mcp')
        .set(MCP_HEADERS)
        .set('X-Forwarded-For', address)
        .set('Authorization', authorization)
        .send(initialize);
    for (let i = 1; i <= 3; i += 1) await from(`[2001:db8:1:2${i}::${i}]:5000${i}`, 'Basic !!!');
    expect((await from('[2001:db8:1:2f::9]:50009', AUTH)).status).toBe(429);
    expect((await from('[2001:db8:1:100::9]:50009', AUTH)).status).toBe(200);
  });

  it('honours X-Forwarded-For only from a loopback proxy', async () => {
    const { app } = setup();
    // supertest connects over loopback, so the forwarded address is the rate-limit key.
    for (let i = 0; i < 3; i += 1) {
      await request(app)
        .post('/mcp')
        .set('X-Forwarded-For', '203.0.113.7')
        .set('Authorization', 'Basic !!!')
        .send(initialize);
    }
    const other = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('X-Forwarded-For', '203.0.113.8')
      .set('Authorization', AUTH)
      .send(initialize);
    expect(other.status).toBe(200);
  });

  it('rate limits by client IP behind Azure App Service, ignoring the port', async () => {
    const { app } = setup({ TRUST_PROXY: '1' });
    // App Service's front end appends `ip:port`, with a new port per connection. A spoofed
    // left-hand entry must not change the key either.
    for (let i = 0; i < 3; i += 1) {
      await request(app)
        .post('/mcp')
        .set('X-Forwarded-For', `198.51.100.${i}, 203.0.113.7:${50000 + i}`)
        .set('Authorization', 'Basic !!!')
        .send(initialize);
    }
    const blocked = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('X-Forwarded-For', '203.0.113.7:60000')
      .set('Authorization', AUTH)
      .send(initialize);
    expect(blocked.status).toBe(429);

    const other = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('X-Forwarded-For', '203.0.113.8:60001')
      .set('Authorization', AUTH)
      .send(initialize);
    expect(other.status).toBe(200);
  });

  describe('browser clients (CORS)', () => {
    const INSPECTOR = 'http://localhost:6274';
    const preflight = (app: ReturnType<typeof setup>['app'], origin: string) =>
      request(app)
        .options('/mcp')
        .set('Origin', origin)
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'authorization,content-type,mcp-protocol-version');

    it('answers a preflight from a page on the user’s own machine, without credentials', async () => {
      const { app } = setup();
      const res = await preflight(app, INSPECTOR);
      expect(res.status).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe(INSPECTOR);
      expect(res.headers['access-control-allow-methods']).toBe('POST');
      expect(res.headers['access-control-allow-headers']).toBe(
        'authorization,content-type,mcp-protocol-version',
      );
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
      expect(res.headers.vary).toContain('Origin');
    });

    it('lets that page read answers, including the sign-in challenge', async () => {
      const { app } = setup();
      const ok = await request(app)
        .post('/mcp')
        .set(MCP_HEADERS)
        .set('Origin', INSPECTOR)
        .set('Authorization', AUTH)
        .send(initialize);
      expect(ok.status).toBe(200);
      expect(ok.headers['access-control-allow-origin']).toBe(INSPECTOR);

      const challenge = await request(app)
        .post('/mcp')
        .set(MCP_HEADERS)
        .set('Origin', INSPECTOR)
        .send(initialize);
      expect(challenge.status).toBe(401);
      expect(challenge.headers['access-control-allow-origin']).toBe(INSPECTOR);
      expect(challenge.headers['access-control-expose-headers']).toContain('WWW-Authenticate');
    });

    it.each([
      'https://evil.example.com',
      'http://localhost.evil.example.com',
      'http://localhost:6274/',
      'null',
    ])('gives %s no CORS answer, so a browser blocks it', async (origin) => {
      const { app } = setup();
      const res = await preflight(app, origin);
      expect(res.status).toBe(405);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();

      // Not refused outright: a server-side client may send an Origin and signs in as usual.
      const call = await request(app)
        .post('/mcp')
        .set(MCP_HEADERS)
        .set('Origin', origin)
        .set('Authorization', AUTH)
        .send(initialize);
      expect(call.status).toBe(200);
      expect(call.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('allows the origins in CORS_ALLOWED_ORIGINS', async () => {
      const { app } = setup({ CORS_ALLOWED_ORIGINS: 'https://inspector.example.com' });
      const res = await preflight(app, 'https://inspector.example.com');
      expect(res.status).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe('https://inspector.example.com');
    });
  });

  it('rejects unexpected Host headers when ALLOWED_HOSTS is set', async () => {
    const { app } = setup({ ALLOWED_HOSTS: 'vm.example.ts.net' });
    const bad = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('Host', 'evil.example.com')
      .set('Authorization', AUTH)
      .send(initialize);
    expect(bad.status).toBe(403);
    const good = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('Host', 'vm.example.ts.net')
      .set('Authorization', AUTH)
      .send(initialize);
    expect(good.status).toBe(200);
    const health = await request(app).get('/healthz').set('Host', 'evil.example.com');
    expect(health.status).toBe(200);
  });

  it('returns a JSON-RPC parse error for invalid JSON', async () => {
    const { app } = setup();
    const res = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('Authorization', AUTH)
      .set('Content-Type', 'application/json')
      .send('{not json');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(-32700);
  });

  it('answers 2025 clients with plain JSON, not an event stream', async () => {
    const { app } = setup();
    const res = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('Authorization', AUTH)
      .send(initialize);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.body.result.protocolVersion).toBe('2025-06-18');
  });

  it('refuses a body that is not JSON or is over 1 MB', async () => {
    const { app } = setup();
    const post = (type: string, body: string) =>
      request(app)
        .post('/mcp')
        .set(MCP_HEADERS)
        .set('Authorization', AUTH)
        .set('Content-Type', type)
        .send(body);
    expect((await post('text/plain', JSON.stringify(initialize))).status).toBe(415);
    const big = JSON.stringify({ ...initialize, padding: 'x'.repeat(1_100_000) });
    expect((await post('application/json', big)).status).toBe(413);
  });

  it('answers 415 for an encoding it cannot read, without logging the header', async () => {
    const { app, lines } = setup();
    const res = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('Authorization', AUTH)
      .set('Content-Encoding', 'secret-encoding')
      .send(initialize);
    expect(res.status).toBe(415);
    expect(lines.join('\n')).not.toContain('secret-encoding');
  });

  it('answers 400 for a malformed Host, without logging it or the query string', async () => {
    const { app, lines } = setup();
    const res = await request(app)
      .post('/mcp?token=secret-query')
      .set(MCP_HEADERS)
      .set('Host', 'secret host')
      .set('Authorization', AUTH)
      .send(initialize);
    expect(res.status).toBe(400);
    expect(lines.join('\n')).not.toMatch(/secret/);
  });

  it("sends the SDK's own messages to the logger, never the console", async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
    try {
      const lines: string[] = [];
      const app = createApp(loadConfig({}), {
        logger: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
        // The SDK warns about a tool name with a space in it.
        toolModules: [
          {
            name: 'odd',
            register: (server) => server.registerTool('odd name', {}, () => jsonResult({})),
          },
        ],
        verifier: acceptAll,
      });
      await request(app)
        .post('/mcp')
        .set(MCP_HEADERS)
        .set('Authorization', AUTH)
        .send(rpc('tools/list'));
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      expect(lines.join('\n')).toContain('odd name');
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('takes the source from X-Energy-Source and refuses unknown sources', async () => {
    const { app } = setup();
    const call = (source: string) =>
      request(app)
        .post('/mcp')
        .set(MCP_HEADERS)
        .set('Authorization', AUTH)
        .set('X-Energy-Source', source)
        .send(rpc('tools/call', { name: 'whoami', arguments: {} }));
    const ok = await call('Glowmarkt');
    expect(ok.body.result.structuredContent).toEqual({ source: 'glowmarkt', username: USERNAME });
    const unknown = await call('octopus');
    expect(unknown.status).toBe(400);
  });

  it('serves the image revision on /healthz when GIT_SHA is set', async () => {
    const { app } = setup();
    const before = process.env.GIT_SHA;
    process.env.GIT_SHA = 'abc1234';
    try {
      const res = await request(app).get('/healthz');
      expect(res.body).toMatchObject({ status: 'ok', revision: 'abc1234' });
    } finally {
      if (before === undefined) delete process.env.GIT_SHA;
      else process.env.GIT_SHA = before;
    }
  });

  it('writes one audit line per tool call, without the username', async () => {
    const { app, lines } = setup();
    await request(app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('Authorization', AUTH)
      .send(rpc('tools/call', { name: 'whoami', arguments: {} }));
    const audits = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.msg === 'audit');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      audit: 'tool_call',
      tool: 'whoami',
      outcome: 'ok',
      source: 'glowmarkt',
      client: { auth: 'basic' },
    });
    expect(JSON.stringify(audits)).not.toContain(USERNAME);
  });

  it('limits tool calls per account and audits the refusal', async () => {
    const { app, lines } = setup({ READ_CALLS_PER_MINUTE: '2' });
    const call = () =>
      request(app)
        .post('/mcp')
        .set(MCP_HEADERS)
        .set('Authorization', AUTH)
        .send(rpc('tools/call', { name: 'whoami', arguments: {} }));
    await call();
    await call();
    const refused = await call();
    expect(refused.body.result.isError).toBe(true);
    expect(refused.body.result.content[0].text).toContain('Rate limit reached');
    const last = JSON.parse(lines.filter((l) => l.includes('"audit"')).at(-1) ?? '{}');
    expect(last).toMatchObject({ outcome: 'error', errorClass: 'rate_limited' });
  });
});

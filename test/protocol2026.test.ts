import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/http/app.js';
import { glowmarktFactory } from '../src/providers/glowmarkt/provider.js';
import { GlowmarktSessions } from '../src/providers/glowmarkt/sessions.js';
import { ProviderRegistry } from '../src/providers/registry.js';
import { ProviderError, type ProviderFactory } from '../src/providers/types.js';
import type { ToolModule } from '../src/tools/types.js';
import { createLogger } from '../src/util/logger.js';
import { ELEC, fakeGlowmarkt, PASSWORD, USERNAME } from './providers/fakeGlowmarkt.js';

const REVISION = '2026-07-28';
const basic = (user: string, pass = PASSWORD) =>
  `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
const AUTH = basic(USERNAME);

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function setup(
  env: NodeJS.ProcessEnv = {},
  factory?: ProviderFactory,
  toolModules?: readonly ToolModule[],
) {
  const lines: string[] = [];
  const app = createApp(loadConfig({ AUTH_FAILURE_LIMIT: '3', ...env }), {
    logger: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
    registry: new ProviderRegistry([
      factory ?? glowmarktFactory({ sessions: new GlowmarktSessions(), retryDelayMs: 0 }),
    ]),
    fetch: fakeGlowmarkt().fetch,
    verifier: () => Promise.resolve('ok'),
    toolModules,
  });
  return { app, lines };
}

type App = ReturnType<typeof setup>['app'];

/** The SDK's own client over a real socket, recording what comes back. */
async function connect(
  app: App,
  authorization = AUTH,
  mode: 'auto' | { pin: string } = { pin: REVISION },
) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  cleanups.push(() => server.close());
  const { port } = server.address() as AddressInfo;
  const contentTypes: (string | null)[] = [];
  const client = new Client({ name: 'test', version: '0.0.0' }, { versionNegotiation: { mode } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: authorization } },
      fetch: async (url, init) => {
        const res = await fetch(url, init);
        contentTypes.push(res.headers.get('content-type'));
        return res;
      },
    }),
  );
  cleanups.push(() => client.close());
  return { client, contentTypes };
}

/** A hand-built request in the 2026-07-28 shape. */
function post(app: App, method: string, params: Record<string, unknown> = {}, id = 1) {
  return request(app)
    .post('/mcp')
    .set({
      Accept: 'application/json, text/event-stream',
      Authorization: AUTH,
      'MCP-Protocol-Version': REVISION,
      'Mcp-Method': method,
      ...(typeof params.name === 'string' ? { 'Mcp-Name': params.name } : {}),
    })
    .send({
      jsonrpc: '2.0',
      id,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': REVISION,
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
}

/** A source whose only meter is named after the caller, or that rejects them. */
const echoFactory = (listMeters: (username: string) => Promise<never[]>): ProviderFactory => ({
  ...glowmarktFactory({ sessions: new GlowmarktSessions() }),
  create: (credentials) =>
    ({ listMeters: () => listMeters(credentials.username) }) as unknown as ReturnType<
      ProviderFactory['create']
    >,
});

const audits = (lines: string[]) =>
  lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.audit === 'tool_call');

describe('protocol revision 2026-07-28', () => {
  it('lists and calls tools, in plain JSON, with one audit line per call', async () => {
    const { app, lines } = setup();
    const { client, contentTypes } = await connect(app);
    expect(client.getProtocolEra()).toBe('modern');
    expect(client.getInstructions()).toContain('Start with list_meters');
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toContain('get_readings');
    const result = await client.callTool({ name: 'list_meters', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.structuredContent)).toContain(ELEC);
    for (const type of contentTypes) expect(type).toMatch(/^application\/json/);
    expect(audits(lines)).toHaveLength(1);
    expect(audits(lines)[0]).toMatchObject({ tool: 'list_meters', outcome: 'ok' });
  });

  it('is found by clients that support both, while 2025 clients still connect', async () => {
    const { app } = setup();
    expect((await connect(app, AUTH, 'auto')).client.getProtocolEra()).toBe('modern');
    const init = await request(app)
      .post('/mcp')
      .set({ Accept: 'application/json, text/event-stream', Authorization: AUTH })
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'test', version: '0.0.0' },
        },
      });
    expect(init.body.result.protocolVersion).toBe('2025-11-25');
  });

  it('gives overlapping requests their own credentials', async () => {
    let release = () => {};
    const both = new Promise<void>((resolve) => (release = resolve));
    let waiting = 0;
    const { app } = setup(
      {},
      echoFactory(async (username) => {
        if (++waiting === 2) release();
        await both;
        return [{ meterId: username, fuel: 'gas' }] as never[];
      }),
    );
    const users = ['a@example.com', 'b@example.com'];
    const results = await Promise.all(
      users.map((user) =>
        post(app, 'tools/call', { name: 'list_meters', arguments: {} }).set(
          'Authorization',
          basic(user),
        ),
      ),
    );
    results.forEach((res, i) => {
      expect(res.body.result.structuredContent.meters[0].meterId).toBe(users[i]);
    });
  });

  it('counts calls against the account limit', async () => {
    const { app, lines } = setup({ READ_CALLS_PER_MINUTE: '1' });
    await post(app, 'tools/call', { name: 'list_meters', arguments: {} });
    const refused = await post(app, 'tools/call', { name: 'list_meters', arguments: {} });
    expect(refused.body.result.content[0].text).toContain('Rate limit reached');
    expect(audits(lines).at(-1)).toMatchObject({ errorClass: 'rate_limited' });
  });

  it('feeds the failed sign-in limit when the source rejects the password', async () => {
    const { app } = setup(
      {},
      echoFactory(() => Promise.reject(new ProviderError('auth', 'rejected'))),
    );
    for (let i = 0; i < 3; i += 1) {
      const res = await post(app, 'tools/call', { name: 'list_meters', arguments: {} });
      expect(res.body.result.isError).toBe(true);
    }
    expect((await post(app, 'server/discover')).status).toBe(429);
  });

  it('asks for sign-in before answering a probe', async () => {
    const { app } = setup();
    const res = await post(app, 'server/discover').unset('Authorization');
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toMatch(/^Basic/);
  });

  it('ends change subscriptions at once instead of holding a stream open', async () => {
    const { app } = setup();
    // Resolves only because the server closes the stream.
    const res = await post(app, 'subscriptions/listen', {
      notifications: { toolsListChanged: true },
    });
    expect(res.status).toBe(200);
    expect(res.text).toContain('"resultType":"complete"');
  });

  it('refuses mismatched headers without logging what they said', async () => {
    const { app, lines } = setup();
    const res = await post(app, 'tools/list').set('Mcp-Method', 'secret-looking-value');
    expect(res.status).toBe(400);
    expect(lines.join('\n')).toContain('mcp request refused');
    expect(lines.join('\n')).not.toContain('secret-looking-value');
  });

  it('logs our own failures as errors, with the reason', async () => {
    const broken: ToolModule = {
      name: 'broken',
      register: () => {
        throw new Error('two tools share a name');
      },
    };
    const { app, lines } = setup({}, undefined, [broken]);
    expect((await post(app, 'tools/list')).status).toBe(500);
    const errors = lines.filter((line) => line.includes('"level":"error"')).join('\n');
    expect(errors).toContain('two tools share a name');
    expect(errors).toContain('mcp request failed');
  });

  it('never logs the password, username or Authorization header', async () => {
    const { app, lines } = setup();
    const { client } = await connect(app);
    await client.callTool({ name: 'list_meters', arguments: {} });
    await post(app, 'nope');
    const log = lines.join('\n');
    for (const secret of [PASSWORD, USERNAME, AUTH.slice(6)]) expect(log).not.toContain(secret);
  });
});

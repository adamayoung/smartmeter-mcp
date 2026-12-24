import { createHash, randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createApp } from '../../src/http/app.js';
import type { CredentialVerifier } from '../../src/oauth/verify.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import type { ProviderFactory } from '../../src/providers/types.js';
import { jsonResult } from '../../src/tools/result.js';
import type { ToolModule } from '../../src/tools/types.js';
import { createLogger } from '../../src/util/logger.js';

const BASE = 'https://mcp.example.com';
const RESOURCE = `${BASE}/mcp`;
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const USERNAME = 'me@example.com';
const PASSWORD = 'correct horse battery';
const KEY = randomBytes(32).toString('base64');
const MCP_HEADERS = { Accept: 'application/json, text/event-stream' };

const probeTools: ToolModule = {
  name: 'probe',
  register(server, context) {
    server.registerTool('whoami', { description: 'Echo the caller account' }, () =>
      jsonResult({ source: context.credentials.source, username: context.credentials.username }),
    );
    server.registerTool('caller', { description: 'Echo who is calling, for audit' }, () =>
      jsonResult({ client: context.client }),
    );
    server.registerTool(
      'reject',
      { description: 'Simulate the source rejecting the password' },
      () => {
        context.reportAuthFailure();
        return { content: [{ type: 'text', text: 'rejected' }], isError: true };
      },
    );
  },
};

function setup(env: NodeJS.ProcessEnv = {}, registry?: ProviderRegistry, verifyDelayMs = 0) {
  const lines: string[] = [];
  const clock = { now: Date.parse('2026-12-03T12:00:00Z') };
  const verifier = {
    calls: 0,
    answer: 'ok' as 'ok' | 'rejected' | 'unreachable',
  };
  const verify: CredentialVerifier = async (credentials) => {
    verifier.calls += 1;
    if (verifyDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, verifyDelayMs));
    if (verifier.answer === 'unreachable') throw new Error('ETIMEDOUT');
    const ok = credentials.username === USERNAME && credentials.password === PASSWORD;
    return ok && verifier.answer === 'ok' ? 'ok' : 'rejected';
  };
  const app = createApp(
    loadConfig({ PUBLIC_URL: BASE, OAUTH_TOKEN_KEY: KEY, AUTH_FAILURE_LIMIT: '3', ...env }),
    {
      logger: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
      toolModules: [probeTools],
      registry,
      verifier: verify,
      now: () => clock.now,
    },
  );
  return { app, lines, clock, verifier };
}

type App = ReturnType<typeof setup>['app'];

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function register(app: App, redirectUris = [CLAUDE]) {
  const res = await request(app).post('/register').send({
    redirect_uris: redirectUris,
    client_name: 'Claude',
    token_endpoint_auth_method: 'none',
  });
  return res;
}

function authorizeQuery(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  return {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: CLAUDE,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    resource: RESOURCE,
    ...extra,
  };
}

/** The sealed request hidden in the sign-in form. */
function hiddenRequest(html: string): string {
  const value = /name="request" value="([^"]+)"/.exec(html)?.[1];
  if (value === undefined) throw new Error('no request field');
  return value;
}

async function signIn(app: App, username = USERNAME, password = PASSWORD) {
  const client = (await register(app)).body.client_id as string;
  const { verifier, challenge } = pkce();
  const page = await request(app).get('/authorize').query(authorizeQuery(client, challenge));
  const login = await request(app)
    .post('/login')
    .type('form')
    .send({ request: hiddenRequest(page.text), source: 'glowmarkt', username, password });
  return { client, verifier, page, login };
}

async function tokens(app: App) {
  const { client, verifier, login } = await signIn(app);
  const code = new URL(login.headers.location as string).searchParams.get('code');
  const res = await request(app).post('/token').type('form').send({
    grant_type: 'authorization_code',
    client_id: client,
    code,
    code_verifier: verifier,
    redirect_uri: CLAUDE,
    resource: RESOURCE,
  });
  return { client, code, res };
}

const rpc = (method: string, params: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0',
  id: 1,
  method,
  params,
});

function callWhoami(app: App, authorization: string) {
  return request(app)
    .post('/mcp')
    .set(MCP_HEADERS)
    .set('Authorization', authorization)
    .send(rpc('tools/call', { name: 'whoami', arguments: {} }));
}

describe('OAuth discovery', () => {
  it('challenges /mcp with a Bearer pointer to the protected resource metadata', async () => {
    const { app } = setup();
    const res = await request(app).post('/mcp').set(MCP_HEADERS).send(rpc('initialize'));
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe(
      `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it('serves RFC 9728 metadata naming the MCP URL and this issuer', async () => {
    const { app } = setup();
    for (const path of [
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-protected-resource',
    ]) {
      const res = await request(app).get(path);
      expect(res.status).toBe(200);
      expect(res.body.resource).toBe(RESOURCE);
      expect(res.body.authorization_servers).toEqual([`${BASE}/`]);
    }
  });

  it('serves RFC 8414 metadata with S256 PKCE, DCR and public clients', async () => {
    const { app } = setup();
    const res = await request(app).get('/.well-known/oauth-authorization-server');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      issuer: `${BASE}/`,
      authorization_endpoint: `${BASE}/authorize`,
      token_endpoint: `${BASE}/token`,
      registration_endpoint: `${BASE}/register`,
      code_challenge_methods_supported: ['S256'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
    });
    expect(res.body.token_endpoint_auth_methods_supported).toContain('none');
    // RFC 9207: ChatGPT only uses its stable callback URL for servers that send `iss`.
    expect(res.body.authorization_response_iss_parameter_supported).toBe(true);
  });

  it('is off without PUBLIC_URL and OAUTH_TOKEN_KEY, keeping the Basic challenge', async () => {
    const lines: string[] = [];
    const app = createApp(loadConfig({}), {
      logger: createLogger({ sink: (l) => lines.push(l) }),
      toolModules: [probeTools],
    });
    expect((await request(app).get('/.well-known/oauth-authorization-server')).status).toBe(404);
    expect((await request(app).post('/register').send({})).status).toBe(404);
    const res = await request(app).post('/mcp').set(MCP_HEADERS).send(rpc('initialize'));
    expect(res.headers['www-authenticate']).toMatch(/^Basic /);
  });
});

describe('OAuth client registration', () => {
  it("registers Claude's callback and loopback redirects as public clients", async () => {
    const { app } = setup();
    const res = await register(app, [CLAUDE, 'http://localhost:3118/callback']);
    expect(res.status).toBe(201);
    expect(res.body.client_id).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(res.body.client_secret).toBeUndefined();
    expect(res.body.token_endpoint_auth_method).toBe('none');
    const loopback = await register(app, ['http://127.0.0.1/callback']);
    expect(loopback.status).toBe(201);
  });

  it('accepts a compressed registration', async () => {
    const { app } = setup();
    const body = JSON.stringify({ redirect_uris: [CLAUDE], token_endpoint_auth_method: 'none' });
    const req = request(app)
      .post('/register')
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'gzip');
    req.write(gzipSync(body));
    const res = await req;
    expect(res.status).toBe(201);
  });

  it('refuses any other redirect URI', async () => {
    const { app } = setup();
    for (const uri of [
      'https://evil.example.com/callback',
      'http://claude.ai/api/mcp/auth_callback',
      'https://claude.ai/api/mcp/auth_callback/../x',
      'http://localhost.evil.com/callback',
    ]) {
      const res = await register(app, [uri]);
      expect(res.status, uri).toBe(400);
      expect(res.body.error).toBe('invalid_client_metadata');
    }
  });

  it('allows extra redirect URIs from OAUTH_REDIRECT_URIS, exactly', async () => {
    const { app } = setup({
      OAUTH_REDIRECT_URIS: 'https://app.example.com/cb, https://other.example.org/oauth/callback',
    });
    expect((await register(app, ['https://app.example.com/cb'])).status).toBe(201);
    expect((await register(app, ['https://other.example.org/oauth/callback'])).status).toBe(201);
    expect((await register(app, ['https://app.example.com/cb2'])).status).toBe(400);
  });

  it('refuses a forged client_id at /authorize', async () => {
    const { app } = setup();
    const res = await request(app)
      .get('/authorize')
      .query(authorizeQuery('forged', pkce().challenge));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_client');
  });

  it("refuses a redirect_uri the client didn't register", async () => {
    const { app } = setup();
    const client = (await register(app)).body.client_id as string;
    const res = await request(app)
      .get('/authorize')
      .query(
        authorizeQuery(client, pkce().challenge, { redirect_uri: 'http://localhost:1/callback' }),
      );
    expect(res.status).toBe(400);
  });
});

describe('OAuth endpoints given a body they cannot read', () => {
  it('answer with an OAuth error, not a JSON-RPC one', async () => {
    const { app } = setup();
    const registration = await request(app)
      .post('/register')
      .type('json')
      .send('{"redirect_uris": [');
    expect(registration.status).toBe(400);
    expect(registration.body).toMatchObject({ error: 'invalid_client_metadata' });
    expect(registration.body).not.toHaveProperty('jsonrpc');

    const token = await request(app)
      .post('/token')
      .type('form')
      .send(`grant_type=refresh_token&refresh_token=${'x'.repeat(100_000)}`);
    expect(token.status).toBe(413);
    expect(token.body).toMatchObject({ error: 'invalid_request' });
    expect(JSON.stringify(token.body)).not.toContain('xxxx');
  });
});

describe('OAuth sign-in', () => {
  it('shows a sign-in page that names the destination and cannot be framed', async () => {
    const { page } = await signIn(setup().app);
    expect(page.status).toBe(200);
    expect(page.text).toContain('claude.ai');
    expect(page.text).toContain('name="password"');
    expect(page.text).toContain('Sign in to Bright (Glowmarkt)');
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(page.headers['content-security-policy']).toContain(
      "form-action 'self' https://claude.ai",
    );
    expect(page.headers['x-frame-options']).toBe('DENY');
    expect(page.headers['cache-control']).toBe('no-store');
  });

  it('redirects to the client with a code, state and issuer after the source accepts', async () => {
    const { app, verifier } = setup();
    const { login } = await signIn(app);
    expect(login.status).toBe(303);
    const location = new URL(login.headers.location as string);
    expect(`${location.origin}${location.pathname}`).toBe(CLAUDE);
    expect(location.searchParams.get('state')).toBe('xyz');
    expect(location.searchParams.get('iss')).toBe(`${BASE}/`);
    expect(location.searchParams.get('code')).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(location.href).not.toContain(PASSWORD);
    expect(verifier.calls).toBe(1);
  });

  it('allows an IPv6 loopback redirect by scheme, since CSP cannot name an IPv6 host', async () => {
    const { app } = setup();
    const redirect = 'http://[::1]:3118/callback';
    const client = (await register(app, [redirect])).body.client_id as string;
    const page = await request(app)
      .get('/authorize')
      .query(authorizeQuery(client, pkce().challenge, { redirect_uri: redirect }));
    expect(page.status).toBe(200);
    expect(page.headers['content-security-policy']).toContain("form-action 'self' http:;");
  });

  it('returns a long state whole', async () => {
    const { app } = setup();
    const state = 's'.repeat(5000);
    const client = (await register(app)).body.client_id as string;
    const page = await request(app)
      .get('/authorize')
      .query(authorizeQuery(client, pkce().challenge, { state }));
    const login = await request(app)
      .post('/login')
      .type('form')
      .send({
        request: hiddenRequest(page.text),
        source: 'glowmarkt',
        username: USERNAME,
        password: PASSWORD,
      });
    expect(login.status).toBe(303);
    expect(new URL(login.headers.location as string).searchParams.get('state')).toBe(state);
  });

  it('refuses a state too long to carry, before asking for a password', async () => {
    const { app } = setup();
    const state = 's'.repeat(7000);
    const client = (await register(app)).body.client_id as string;
    const res = await request(app)
      .get('/authorize')
      .query(authorizeQuery(client, pkce().challenge, { state }));
    expect(res.status).toBe(302);
    const location = new URL(res.headers.location as string);
    expect(location.searchParams.get('error')).toBe('invalid_request');
    expect(location.searchParams.get('state')).toBe(state);
  });

  it('shows an error and counts a failure when the source rejects the password', async () => {
    const { app } = setup();
    const first = await signIn(app, USERNAME, 'wrong-pass-word-xxxx');
    expect(first.login.status).toBe(401);
    expect(first.login.text).toContain('Bright (Glowmarkt) didn&#39;t accept');
    expect(first.login.text).not.toContain('wrong-pass-word-xxxx');
    await signIn(app, USERNAME, 'wrong-pass-word-xxxx');
    await signIn(app, USERNAME, 'wrong-pass-word-xxxx');
    const blocked = await signIn(app);
    expect(blocked.login.status).toBe(429);
    expect(Number(blocked.login.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('checks no more passwords than the limit when sign-ins arrive in parallel', async () => {
    const { app, verifier } = setup({}, undefined, 50);
    const client = (await register(app)).body.client_id as string;
    const page = await request(app)
      .get('/authorize')
      .query(authorizeQuery(client, pkce().challenge));
    const sealed = hiddenRequest(page.text);
    const attempts = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app)
          .post('/login')
          .type('form')
          .send({ request: sealed, source: 'glowmarkt', username: USERNAME, password: 'wrong' }),
      ),
    );
    expect(verifier.calls).toBe(3);
    expect(attempts.filter((res) => res.status === 401)).toHaveLength(3);
    expect(attempts.filter((res) => res.status === 429)).toHaveLength(17);
  });

  it('enforces ALLOWED_USERS before asking the source, with the same message', async () => {
    const { app, verifier } = setup({ ALLOWED_USERS: 'glowmarkt:someone@example.com' });
    const { login } = await signIn(app);
    expect(login.status).toBe(401);
    expect(login.text).toContain('Bright (Glowmarkt) didn&#39;t accept');
    expect(verifier.calls).toBe(0);

    const allowed = setup({ ALLOWED_USERS: `glowmarkt:${USERNAME.toUpperCase()}` });
    expect((await signIn(allowed.app)).login.status).toBe(303);
  });

  it("says so when the source can't be reached", async () => {
    const { app, verifier } = setup();
    verifier.answer = 'unreachable';
    const { login } = await signIn(app);
    expect(login.status).toBe(502);
    expect(login.text).toContain('Couldn&#39;t reach Bright (Glowmarkt)');
  });

  it('refuses a forged or expired sign-in request', async () => {
    const { app, clock } = setup();
    const forged = await request(app)
      .post('/login')
      .type('form')
      .send({ request: 'abc', source: 'glowmarkt', username: USERNAME, password: PASSWORD });
    expect(forged.status).toBe(400);

    const client = (await register(app)).body.client_id as string;
    const page = await request(app)
      .get('/authorize')
      .query(authorizeQuery(client, pkce().challenge));
    clock.now += 16 * 60 * 1000;
    const late = await request(app)
      .post('/login')
      .type('form')
      .send({
        request: hiddenRequest(page.text),
        source: 'glowmarkt',
        username: USERNAME,
        password: PASSWORD,
      });
    expect(late.status).toBe(400);
    expect(late.text).toContain('expired');
  });

  it('refuses a resource other than this MCP server', async () => {
    const { app } = setup();
    const client = (await register(app)).body.client_id as string;
    const res = await request(app)
      .get('/authorize')
      .query(authorizeQuery(client, pkce().challenge, { resource: 'https://other.example/mcp' }));
    expect(res.status).toBe(302);
    const location = new URL(res.headers.location as string);
    expect(location.searchParams.get('error')).toBe('invalid_target');
    expect(location.searchParams.get('iss')).toBe(`${BASE}/`);
  });

  it.each(['get', 'post'] as const)(
    'hands state back when the request itself is refused (%s)',
    async (method) => {
      const { app } = setup();
      const client = (await register(app)).body.client_id as string;
      const params: Record<string, string> = authorizeQuery(client, pkce().challenge);
      delete params.code_challenge;
      const res =
        method === 'get'
          ? await request(app).get('/authorize').query(params)
          : await request(app).post('/authorize').type('form').send(params);
      expect(res.status).toBe(302);
      const location = new URL(res.headers.location as string);
      expect(location.searchParams.get('error')).toBe('invalid_request');
      expect(location.searchParams.get('state')).toBe('xyz');
      expect(location.searchParams.get('iss')).toBe(`${BASE}/`);
    },
  );

  it('accepts the bare origin as the resource, as some clients send', async () => {
    const { app } = setup();
    const client = (await register(app)).body.client_id as string;
    for (const resource of [BASE, `${BASE}/`, `${RESOURCE}/`]) {
      const res = await request(app)
        .get('/authorize')
        .query(authorizeQuery(client, pkce().challenge, { resource }));
      expect(res.status, resource).toBe(200);
    }
  });
});

describe('OAuth tokens', () => {
  it('exchanges the code for tokens that work on /mcp', async () => {
    const { app } = setup();
    const { res } = await tokens(app);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({ token_type: 'Bearer', expires_in: 3600 });
    expect(JSON.stringify(res.body)).not.toContain(PASSWORD);

    const call = await callWhoami(app, `Bearer ${res.body.access_token}`);
    expect(call.status).toBe(200);
    expect(call.body.result.structuredContent).toEqual({ source: 'glowmarkt', username: USERNAME });
  });

  it('takes the client_id from a Basic header (client_secret_basic clients)', async () => {
    const { app } = setup();
    const { client, verifier, login } = await signIn(app);
    const code = new URL(login.headers.location as string).searchParams.get('code');
    const res = await request(app)
      .post('/token')
      .type('form')
      .set('Authorization', `Basic ${Buffer.from(`${client}:unused`).toString('base64')}`)
      .send({ grant_type: 'authorization_code', code, code_verifier: verifier });
    expect(res.status).toBe(200);
    expect(res.body.token_type).toBe('Bearer');
  });

  it('rejects a wrong PKCE verifier', async () => {
    const { app } = setup();
    const { client, login } = await signIn(app);
    const code = new URL(login.headers.location as string).searchParams.get('code');
    const res = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      client_id: client,
      code,
      code_verifier: pkce().verifier,
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
  });

  it('redeems a code once, for the client it was issued to, within a minute', async () => {
    const { app, clock } = setup();
    const { client, verifier, login } = await signIn(app);
    const code = new URL(login.headers.location as string).searchParams.get('code');
    const exchange = (clientId: string) =>
      request(app).post('/token').type('form').send({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        code_verifier: verifier,
      });

    const other = (await register(app)).body.client_id as string;
    expect((await exchange(other)).body.error).toBe('invalid_grant');
    expect((await exchange(client)).status).toBe(200);
    expect((await exchange(client)).body.error).toBe('invalid_grant');

    const second = await signIn(app);
    clock.now += 61_000;
    const late = await request(app)
      .post('/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        client_id: second.client,
        code: new URL(second.login.headers.location as string).searchParams.get('code'),
        code_verifier: second.verifier,
      });
    expect(late.body.error).toBe('invalid_grant');
  });

  it('rotates refresh tokens and refuses a spent one', async () => {
    const { app, verifier } = setup();
    const { client, res } = await tokens(app);
    const refresh = (token: string) =>
      request(app)
        .post('/token')
        .type('form')
        .send({ grant_type: 'refresh_token', client_id: client, refresh_token: token });

    const rotated = await refresh(res.body.refresh_token);
    expect(rotated.status).toBe(200);
    expect(rotated.body.refresh_token).not.toBe(res.body.refresh_token);
    expect(verifier.calls).toBe(2); // sign-in + refresh re-check
    expect((await callWhoami(app, `Bearer ${rotated.body.access_token}`)).status).toBe(200);

    const replay = await refresh(res.body.refresh_token);
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe('invalid_grant');
    // A spent token is refused before the source is asked to sign in again.
    expect(verifier.calls).toBe(2);
    expect((await refresh(rotated.body.refresh_token)).status).toBe(200);
  });

  it('keeps clients and tokens issued before an upgrade working', async () => {
    // Sealed by the release on MCP SDK v1, with a fixed test key.
    const issued = {
      client:
        'AXmLoFm34GquqvwuhnQ7i_JRa7-ribrwkwdi8JI4mLUPGXEqDLbUbeHb8bHClfTwDCayp4wgfig7D0Dh-mJpLZmczfB1fs8hvxzn7YQW-HrWdWzaLrh_s9S2F-OVl5YXpx_6bP2p4eFnY-l-',
      access:
        'AYiFADnl3bcPc5y8Bermk088QLIFYB2uxo3xQDTBoe11j9J0FYsMFgAySFQ4KJJnDNJYFyoysBF0Gz43TY4lcT6W8Htg_xTJzJA2R1CDQ6FkfQBqrQIet2KLafWqDmvWoGFNjAZFZRS8F8AASkNXEweyQ8sDKfSgTUs0oSthAsJ8wH4nFYVlcjb6E4j_YNGW26e5iDo6v3uGitzZeJfB5AVa',
      refresh:
        'AakBTIZP_kptOnwKVAP5R2Hj37th2EECtdZpjhln2Yyt4zwHYlmaExFQ1VEk-fshN3bG0k3h-F_Vh5NMCmLl4uNSnAM7U8k8oOiv-d8Onx3fW5lv0XQ6x3BZ-B3qva72nOTkDgyww0n2IwWf_752k8i365QogpMDxT8WD2-IuVf90wCF1qlwC0qX6IlD1GyiG43GGhqDrcq2CMNkcyJQoXu3IV09ZQWH8-y7cohxtNismQ',
    };
    const { app } = setup({ OAUTH_TOKEN_KEY: Buffer.alloc(32, 7).toString('base64') });
    expect((await callWhoami(app, `Bearer ${issued.access}`)).status).toBe(200);
    const page = await request(app)
      .get('/authorize')
      .query(authorizeQuery(issued.client, pkce().challenge));
    expect(page.status).toBe(200);
    const refreshed = await request(app).post('/token').type('form').send({
      grant_type: 'refresh_token',
      client_id: issued.client,
      refresh_token: issued.refresh,
    });
    expect(refreshed.status).toBe(200);
  });

  it('ends the sign-in when the source no longer accepts the password', async () => {
    const { app, verifier } = setup();
    const { client, res } = await tokens(app);
    verifier.answer = 'rejected';
    const refreshed = await request(app).post('/token').type('form').send({
      grant_type: 'refresh_token',
      client_id: client,
      refresh_token: res.body.refresh_token,
    });
    expect(refreshed.status).toBe(400);
    expect(refreshed.body.error).toBe('invalid_grant');
  });

  it('asks the client to retry a refresh while the source is down, and keeps the token', async () => {
    const { app, verifier, lines } = setup();
    const { res, client } = await tokens(app);
    const refresh = () =>
      request(app).post('/token').type('form').send({
        grant_type: 'refresh_token',
        client_id: client,
        refresh_token: res.body.refresh_token,
      });
    verifier.answer = 'unreachable';
    const down = await refresh();
    expect(down.status).toBe(503);
    expect(down.headers['retry-after']).toBe('30');
    expect(down.body.error).toBe('temporarily_unavailable');
    expect(lines.join('\n')).not.toContain(res.body.refresh_token);

    verifier.answer = 'ok';
    expect((await refresh()).status).toBe(200);
  });

  it('caps the sign-in at the refresh token lifetime', async () => {
    const { app, clock } = setup({ OAUTH_REFRESH_TOKEN_TTL_SECONDS: '7200' });
    const { client, res } = await tokens(app);
    clock.now += 7201 * 1000;
    const refreshed = await request(app).post('/token').type('form').send({
      grant_type: 'refresh_token',
      client_id: client,
      refresh_token: res.body.refresh_token,
    });
    expect(refreshed.body.error).toBe('invalid_grant');
  });

  it('answers an expired or foreign token with invalid_token so Claude refreshes', async () => {
    const { app, clock } = setup();
    const { res } = await tokens(app);
    clock.now += 3601 * 1000;
    const expired = await callWhoami(app, `Bearer ${res.body.access_token}`);
    expect(expired.status).toBe(401);
    expect(expired.headers['www-authenticate']).toMatch(/^Bearer error="invalid_token"/);
    clock.now -= 3601 * 1000;
    expect((await callWhoami(app, `Bearer ${res.body.access_token}`)).status).toBe(200);

    // A refresh token, or a token sealed with another key, is not an access token.
    expect((await callWhoami(app, `Bearer ${res.body.refresh_token}`)).status).toBe(401);
    const otherKey = createApp(
      loadConfig({ PUBLIC_URL: BASE, OAUTH_TOKEN_KEY: randomBytes(32).toString('base64') }),
      { logger: createLogger({ level: 'silent' }), toolModules: [probeTools] },
    );
    expect((await callWhoami(otherKey, `Bearer ${res.body.access_token}`)).status).toBe(401);
  });

  it('ends the sign-in at refresh once the account leaves ALLOWED_USERS', async () => {
    const open = setup();
    const { client, res } = await tokens(open.app);
    const restricted = setup({ ALLOWED_USERS: 'glowmarkt:someone@example.com' });
    const refreshed = await request(restricted.app).post('/token').type('form').send({
      grant_type: 'refresh_token',
      client_id: client,
      refresh_token: res.body.refresh_token,
    });
    expect(refreshed.body.error).toBe('invalid_grant');
    expect(restricted.verifier.calls).toBe(0);
  });

  it('applies ALLOWED_USERS to bearer tokens too', async () => {
    const { res } = await tokens(setup().app);
    const restricted = setup({ ALLOWED_USERS: 'glowmarkt:someone@example.com' });
    const call = await callWhoami(restricted.app, `Bearer ${res.body.access_token}`);
    expect(call.status).toBe(403);
  });

  it("doesn't rate limit Claude's IPs when the source later rejects a bearer token's password", async () => {
    const { app } = setup();
    const { res } = await tokens(app);
    const bearer = `Bearer ${res.body.access_token}`;
    for (let i = 0; i < 4; i += 1) {
      await request(app)
        .post('/mcp')
        .set(MCP_HEADERS)
        .set('Authorization', bearer)
        .send(rpc('tools/call', { name: 'reject', arguments: {} }));
    }
    expect((await callWhoami(app, bearer)).status).toBe(200);
  });

  it('tells tools which OAuth client is calling, by fingerprint and name only', async () => {
    const { app } = setup();
    const { client, res } = await tokens(app);
    const call = (authorization: string) =>
      request(app)
        .post('/mcp')
        .set(MCP_HEADERS)
        .set('Authorization', authorization)
        .send(rpc('tools/call', { name: 'caller', arguments: {} }));

    const bearer = await call(`Bearer ${res.body.access_token}`);
    const seen = bearer.body.result.structuredContent.client as Record<string, string>;
    expect(seen).toEqual({ auth: 'oauth', id: expect.any(String) as unknown, name: 'Claude' });
    expect(seen.id).toHaveLength(22);
    expect(client).not.toContain(seen.id);

    const basic = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64')}`;
    expect((await call(basic)).body.result.structuredContent).toEqual({
      client: { auth: 'basic' },
    });
  });

  it('keeps Basic auth working alongside OAuth', async () => {
    const { app } = setup();
    const basic = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64')}`;
    const call = await callWhoami(app, basic);
    expect(call.status).toBe(200);
    expect(call.body.result.structuredContent).toEqual({ source: 'glowmarkt', username: USERNAME });
  });

  it('never logs the password, username, codes or tokens', async () => {
    const { app, lines } = setup();
    const { code, res } = await tokens(app);
    await callWhoami(app, `Bearer ${res.body.access_token}`);
    await signIn(app, USERNAME, 'wrong-pass-word-xxxx');
    const log = lines.join('\n');
    expect(lines.length).toBeGreaterThan(0);
    for (const secret of [PASSWORD, USERNAME, code, res.body.access_token, KEY]) {
      expect(log).not.toContain(secret);
    }
    expect(log).not.toContain('wrong-pass-word-xxxx');
  });
});

/** A stand-in source for picker tests. Sign-in uses the faked verifier instead. */
function fakeFactory(source: string, displayName: string): ProviderFactory {
  return {
    source,
    displayName,
    loginForm: {
      intro: `Use your ${displayName} account.`,
      usernameLabel: 'Email',
      usernameType: 'email',
      passwordLabel: 'Password',
    },
    create: () => ({
      source,
      verifyCredentials: () => Promise.resolve(),
      listMeters: () => Promise.resolve([]),
      getReadings: () => Promise.reject(new Error('not used')),
      getDataStatus: () => Promise.reject(new Error('not used')),
      getTariff: () => Promise.reject(new Error('not used')),
    }),
  };
}

describe('OAuth source picker', () => {
  const twoSources = () =>
    new ProviderRegistry([
      fakeFactory('glowmarkt', 'Bright (Glowmarkt)'),
      fakeFactory('other-energy', 'Other <Energy>'),
    ]);

  async function picker(app: App) {
    const client = (await register(app)).body.client_id as string;
    const { verifier, challenge } = pkce();
    const page = await request(app).get('/authorize').query(authorizeQuery(client, challenge));
    return { client, verifier, page };
  }

  it('asks which source first when there is more than one, escaping names', async () => {
    const { app } = setup({}, twoSources());
    const { page } = await picker(app);
    expect(page.status).toBe(200);
    expect(page.text).toContain('Connect your energy data');
    expect(page.text).toContain('value="other-energy"');
    expect(page.text).toContain('Other &lt;Energy&gt;');
    expect(page.text).not.toContain('name="password"');
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });

  it("shows the chosen source's form, then seals that source into the tokens", async () => {
    const { app } = setup({}, twoSources());
    const { client, verifier, page } = await picker(app);
    const sealed = hiddenRequest(page.text);
    const form = await request(app)
      .get('/login')
      .query({ request: sealed, source: 'other-energy' });
    expect(form.status).toBe(200);
    expect(form.text).toContain('Sign in to Other &lt;Energy&gt;');
    expect(form.text).toContain('name="source" value="other-energy"');

    const login = await request(app)
      .post('/login')
      .type('form')
      .send({ request: sealed, source: 'other-energy', username: USERNAME, password: PASSWORD });
    expect(login.status).toBe(303);
    const code = new URL(login.headers.location as string).searchParams.get('code');
    const res = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      client_id: client,
      code,
      code_verifier: verifier,
    });
    expect(res.status).toBe(200);
    // The bearer's sealed source wins over any X-Energy-Source header.
    const call = await callWhoami(app, `Bearer ${res.body.access_token}`).set(
      'X-Energy-Source',
      'glowmarkt',
    );
    expect(call.body.result.structuredContent).toEqual({
      source: 'other-energy',
      username: USERNAME,
    });
  });

  it('refuses a source that is not registered, at the form and at sign-in', async () => {
    const { app, verifier } = setup({}, twoSources());
    const { page } = await picker(app);
    const sealed = hiddenRequest(page.text);
    const form = await request(app).get('/login').query({ request: sealed, source: '<script>' });
    expect(form.status).toBe(400);
    expect(form.text).not.toContain('<script>');
    const login = await request(app)
      .post('/login')
      .type('form')
      .send({ request: sealed, source: 'nope', username: USERNAME, password: PASSWORD });
    expect(login.status).toBe(400);
    expect(verifier.calls).toBe(0);
  });

  it('refuses a forged request at the form step', async () => {
    const { app } = setup({}, twoSources());
    const form = await request(app).get('/login').query({ request: 'abc', source: 'glowmarkt' });
    expect(form.status).toBe(400);
    expect(form.text).toContain('expired');
  });
});

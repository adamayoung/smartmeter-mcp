import { GLOWMARKT_BASE_URL } from '../../src/providers/glowmarkt/client.js';

export const USERNAME = 'me@example.com';
export const PASSWORD = 'correct horse battery';
export const VE_ID = '11111111-1111-4111-8111-111111111111';
export const ELEC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const ELEC_COST = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const GAS = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

export interface FakeCall {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
  redirect?: RequestInit['redirect'];
}

/**
 * A fake Glowmarkt API behind a `fetch` function: `/auth` checks the password, and the
 * virtual entity endpoints return one site with electricity (with cost) and gas (without).
 */
export function fakeGlowmarkt(options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const state = {
    calls: [] as FakeCall[],
    tokens: new Set<string>(),
    issued: 0,
    /** Make the next N data calls answer 401, as if the token was revoked. */
    revoke: 0,
    down: false,
    entities: [{ veId: VE_ID, name: 'Home' }] as unknown,
    resources: [
      { resourceId: ELEC, name: 'electricity consumption', classifier: 'electricity.consumption' },
      {
        resourceId: ELEC_COST,
        name: 'electricity cost',
        classifier: 'electricity.consumption.cost',
      },
      { resourceId: GAS, name: 'gas consumption', classifier: 'gas.consumption' },
    ] as unknown,
  };

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const path = url.href.slice(GLOWMARKT_BASE_URL.length);
    state.calls.push({
      method: init?.method ?? 'GET',
      path,
      headers,
      body: init?.body as string | undefined,
      redirect: init?.redirect,
    });
    if (state.down) return Promise.reject(new TypeError('fetch failed'));
    if (!url.href.startsWith(GLOWMARKT_BASE_URL)) return Promise.resolve(json(404, {}));

    if (path === 'auth') {
      const body = JSON.parse(init?.body as string) as { username: string; password: string };
      if (body.username !== USERNAME || body.password !== PASSWORD) {
        return Promise.resolve(json(401, { valid: false }));
      }
      state.issued += 1;
      const token = `token-${state.issued}`;
      state.tokens.add(token);
      return Promise.resolve(
        json(200, { valid: true, token, exp: Math.floor(now() / 1000) + 7 * 86_400 }),
      );
    }

    const token = headers.token;
    if (state.revoke > 0) {
      state.revoke -= 1;
      return Promise.resolve(json(401, { error: 'unauthorised' }));
    }
    if (token === undefined || !state.tokens.has(token)) {
      return Promise.resolve(json(401, { error: 'unauthorised' }));
    }
    if (path === 'virtualentity') return Promise.resolve(json(200, state.entities));
    if (path === `virtualentity/${VE_ID}/resources`) {
      return Promise.resolve(json(200, { veId: VE_ID, name: 'Home', resources: state.resources }));
    }
    return Promise.resolve(json(404, { error: 'not found' }));
  };

  return { fetch, state };
}

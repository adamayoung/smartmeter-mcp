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
    /** Epoch seconds of the first and latest reading (0 = none). */
    firstTs: Math.floor(Date.UTC(2024, 0, 1) / 1000),
    lastTs: Math.floor(now() / 1000) - 36 * 3600,
    /** Per-resource override of lastTs. */
    lastTsFor: {} as Record<string, number>,
    /** How the readings endpoint reports intervals with no data. */
    missing: 'nulls' as 'nulls' | 'zeros' | 'omit',
    /** Per-resource override of missing (live, cost resources answer zeros). */
    missingFor: {} as Record<string, 'nulls' | 'zeros' | 'omit'>,
    /** Report reading timestamps in milliseconds instead of seconds. */
    msTimestamps: false,
    /** Make every first-time call answer 503. */
    failFirstTime: false,
    /** Make every last-time call for these resources answer 503. */
    failLastTime: [] as string[],
    /** Make the next N readings calls answer 503. */
    failReadings: 0,
    /** Glowmarkt's answer to meterread: reads, or an error status (no CAD). */
    meterread: 403 as number | [number, number][],
    /** Error status for tariff calls, by resource id or `<resource id>/<endpoint>`, e.g. 429. */
    tariffStatus: {} as Record<string, number>,
    tariff: {
      [ELEC]: [
        {
          plan: [{ planDetail: [{ rate: 24.5 }, { standing: 53.35 }] }],
          cid: 'PWER',
          commodity: 'ELEC',
          from: '2025-04-01 00:00:00',
          name: 'TariffFromMeter',
        },
      ],
    } as Record<string, unknown[]>,
    tariffList: {
      [ELEC_COST]: [
        {
          id: '1',
          plan: [{ planDetail: [{ rate: 11.88 }, { standing: 30.66 }] }],
          effectiveDate: '2023-12-12 00:00:00',
          displayName: 'Old fixed',
        },
        {
          id: '3',
          plan: [
            {
              planDetail: [
                { standing: 25 },
                { tier: 1, rate: '16.26' },
                { tier: 2, tourate: '5', time: '20:30-00:00' },
              ],
            },
          ],
          from: '2025-04-01 00:00:00',
          name: 'My TOU Tariff',
        },
        {
          id: '2',
          plan: [{ planDetail: [{ standing: 25 }, { dynamic: 'AGILE-X' }] }],
          from: '2024-06-01 00:00:00',
          name: 'Dynamic',
        },
      ],
    } as Record<string, unknown[]>,
  };

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const path = url.href.slice(GLOWMARKT_BASE_URL.length).split('?')[0] ?? '';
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
    const match = /^resource\/([0-9a-f-]{36})\/([a-z-]+)$/.exec(path);
    const [, resourceId = '', endpoint = ''] = match ?? [];
    if (![ELEC, ELEC_COST, GAS].includes(resourceId)) {
      return Promise.resolve(json(404, { error: 'not found' }));
    }
    switch (endpoint) {
      case 'readings': {
        if (state.failReadings > 0) {
          state.failReadings -= 1;
          return Promise.resolve(json(503, { error: 'busy' }));
        }
        return Promise.resolve(readings(resourceId, url.searchParams));
      }
      case 'first-time':
        if (state.failFirstTime) return Promise.resolve(json(503, { error: 'busy' }));
        return Promise.resolve(json(200, { status: 'OK', data: { firstTs: state.firstTs } }));
      case 'last-time':
        if (state.failLastTime.includes(resourceId)) {
          return Promise.resolve(json(503, { error: 'busy' }));
        }
        return Promise.resolve(
          json(200, {
            status: 'OK',
            data: { lastTs: state.lastTsFor[resourceId] ?? state.lastTs },
          }),
        );
      case 'meterread':
        return Promise.resolve(
          typeof state.meterread === 'number'
            ? json(state.meterread, { error: 'no CAD' })
            : json(200, { units: 'kWh', data: state.meterread }),
        );
      case 'tariff':
      case 'tariff-list': {
        const status =
          state.tariffStatus[`${resourceId}/${endpoint}`] ?? state.tariffStatus[resourceId];
        if (status !== undefined) return Promise.resolve(json(status, { error: 'refused' }));
        const tariffs = endpoint === 'tariff' ? state.tariff : state.tariffList;
        return Promise.resolve(json(200, { data: tariffs[resourceId] ?? [] }));
      }
      default:
        return Promise.resolve(json(404, { error: 'not found' }));
    }
  };

  /** Readings in UTC: 0.25 kWh per half hour (cost: 6p), `to` inclusive, like the real API. */
  const readings = (resourceId: string, query: URLSearchParams) => {
    const period = query.get('period');
    const step = period === 'PT30M' ? 1_800_000 : period === 'PT1H' ? 3_600_000 : 0;
    const from = Date.parse(`${query.get('from') ?? ''}Z`);
    const to = Date.parse(`${query.get('to') ?? ''}Z`);
    const maxDays = period === 'PT30M' ? 10 : 31;
    if (
      step === 0 ||
      query.get('function') !== 'sum' ||
      query.get('offset') !== '0' ||
      Number.isNaN(from) ||
      Number.isNaN(to) ||
      to - from > maxDays * 86_400_000
    ) {
      return json(400, { error: 'bad query' });
    }
    const perHalfHour = resourceId === ELEC_COST ? 6 : 0.25;
    const lastTs = state.lastTsFor[resourceId] ?? state.lastTs;
    const missing = state.missingFor[resourceId] ?? state.missing;
    const data: [number, number | null][] = [];
    for (let at = from; at <= to; at += step) {
      // An hour sums whichever of its half hours have arrived, like the real API.
      let halfHours = 0;
      for (let half = at; half < at + step; half += 1_800_000) {
        if (half <= lastTs * 1000 && half >= state.firstTs * 1000) halfHours += 1;
      }
      const arrived = halfHours > 0;
      const value = perHalfHour * halfHours;
      if (!arrived && missing === 'omit') continue;
      const ts = state.msTimestamps ? at : at / 1000;
      data.push([ts, arrived ? value : missing === 'zeros' ? 0 : null]);
    }
    return json(200, {
      status: 'OK',
      units: resourceId === ELEC_COST ? 'pence' : 'kWh',
      data,
    });
  };

  return { fetch, state };
}

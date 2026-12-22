import { describe, expect, it } from 'vitest';
import { SourceCredentials } from '../../src/auth/credentials.js';
import { glowmarktFactory } from '../../src/providers/glowmarkt/provider.js';
import { GlowmarktSessions } from '../../src/providers/glowmarkt/sessions.js';
import { parseInstant } from '../../src/providers/time.js';
import { isProviderError, type ReadingQuery } from '../../src/providers/types.js';
import { createLogger } from '../../src/util/logger.js';
import { ELEC, ELEC_COST, fakeGlowmarkt, GAS, PASSWORD, USERNAME } from './fakeGlowmarkt.js';

const LONDON = 'Europe/London';
/** Fixed clock: 10 April 2026, 12:00 UTC. The fake's latest reading is 36 hours earlier. */
const NOW = Date.parse('2026-04-10T12:00:00Z');
const METER = `${ELEC}.${ELEC_COST}`;

function setup(now = NOW) {
  const fake = fakeGlowmarkt({ now: () => now });
  const lines: string[] = [];
  const provider = glowmarktFactory({
    sessions: new GlowmarktSessions(),
    retryDelayMs: 0,
    now: () => now,
  }).create(new SourceCredentials('glowmarkt', USERNAME, PASSWORD), {
    fetch: fake.fetch,
    logger: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
  });
  const readingCalls = () => fake.state.calls.filter((c) => c.path.endsWith('/readings'));
  return { fake, provider, lines, readingCalls };
}

const at = (text: string) => new Date(parseInstant(text, LONDON) ?? Number.NaN);

function query(overrides: Partial<ReadingQuery> & { from: Date; to: Date }): ReadingQuery {
  return { interval: 'day', metric: 'energy', timeZone: LONDON, ...overrides };
}

const failure = (promise: Promise<unknown>) => promise.catch((error: unknown) => error);

describe('Glowmarkt readings', () => {
  it('sums hourly UTC data into local days, exact through the spring clock change', async () => {
    const { provider, readingCalls } = setup();
    const series = await provider.getReadings(
      METER,
      query({ from: at('2026-03-28'), to: at('2026-03-31') }),
    );
    expect(series).toMatchObject({ unit: 'kWh', interval: 'day', timeZone: LONDON });
    expect(series.points).toEqual([
      { start: '2026-03-28T00:00:00+00:00', value: 12 },
      { start: '2026-03-29T00:00:00+00:00', value: 11.5 },
      { start: '2026-03-30T00:00:00+01:00', value: 12 },
    ]);
    expect(series.total).toBe(35.5);
    expect(series.missingIntervals).toBe(0);
    expect(series.lastReadingAt).toBe('2026-04-09T00:00:00.000Z');
    const [call] = readingCalls();
    expect(call?.path).toBe(`resource/${ELEC}/readings`);
  });

  it('splits long ranges into requests within the source caps, in UTC', async () => {
    const { provider, readingCalls } = setup();
    const series = await provider.getReadings(
      METER,
      query({ from: at('2026-01-01'), to: at('2026-04-01'), interval: 'month' }),
    );
    expect(series.points.map((p) => p.value)).toEqual([372, 336, 371.5]);
    // 90 days at PT1H: three 30-day requests, each accepted by the fake's caps.
    expect(readingCalls()).toHaveLength(3);
  });

  it('marks data that has not arrived as missing, however the source reports it', async () => {
    for (const missing of ['nulls', 'zeros', 'omit'] as const) {
      const { fake, provider } = setup();
      fake.state.missing = missing;
      const series = await provider.getReadings(
        METER,
        query({ from: at('2026-04-08'), to: at('2026-04-11') }),
      );
      // Latest reading 00:00 UTC on the 9th (01:00 BST): the 8th is whole, the 9th has its
      // first hour and half of its second, and the 10th has nothing yet. Hours after now aren't missing.
      expect(series.points, missing).toEqual([
        { start: '2026-04-08T00:00:00+01:00', value: 12 },
        { start: '2026-04-09T00:00:00+01:00', value: 0.75, missingIntervals: 23 },
        { start: '2026-04-10T00:00:00+01:00', value: null, missingIntervals: 13 },
      ]);
      expect(series.total).toBe(12.75);
      expect(series.missingIntervals).toBe(36);
    }
  });

  it('flags the latest hour when only its first half has arrived', async () => {
    const { fake, provider } = setup();
    const range = { from: at('2026-04-08T23:00'), to: at('2026-04-09T02:00') };
    const latestHour = async () =>
      (await provider.getReadings(METER, query({ ...range, interval: 'hour' }))).points.at(-1);
    const start = '2026-04-09T01:00:00+01:00';
    expect(await latestHour()).toEqual({ start, value: 0.25, missingIntervals: 1 });

    fake.state.lastTs += 1800;
    expect(await latestHour()).toEqual({ start, value: 0.5 });
  });

  it("doesn't count a half hour that hasn't started yet as missing", async () => {
    const { fake, provider } = setup(Date.parse('2026-04-10T12:20:00Z'));
    fake.state.lastTs = Date.parse('2026-04-10T12:00:00Z') / 1000;
    const series = await provider.getReadings(
      METER,
      query({ from: at('2026-04-10T13:00'), to: at('2026-04-10T14:00'), interval: 'hour' }),
    );
    expect(series.points).toEqual([{ start: '2026-04-10T13:00:00+01:00', value: 0.25 }]);
  });

  it("fails rather than show zeros when it can't tell where the data ends", async () => {
    const cases = [
      ['energy', ELEC],
      ['cost', ELEC],
      ['cost', ELEC_COST],
    ] as const;
    for (const [metric, resource] of cases) {
      const { fake, provider } = setup();
      fake.state.missing = 'zeros';
      fake.state.failLastTime = [resource];
      const error = await failure(
        provider.getReadings(
          METER,
          query({ metric, from: at('2026-04-08'), to: at('2026-04-11') }),
        ),
      );
      expect(isProviderError(error, 'upstream'), `${metric} ${resource}`).toBe(true);
    }
  });

  it("doesn't fetch ranges after the latest reading", async () => {
    const { provider, readingCalls } = setup();
    const series = await provider.getReadings(
      METER,
      query({ from: at('2026-04-10'), to: at('2026-04-10T06:00'), interval: 'hour' }),
    );
    expect(readingCalls()).toHaveLength(0);
    expect(series.points.every((p) => p.value === null)).toBe(true);
  });

  it('returns half hours and cost from the cost resource', async () => {
    const { fake, provider, readingCalls } = setup();
    fake.state.msTimestamps = true;
    const series = await provider.getReadings(
      METER,
      query({
        from: at('2026-04-01T10:00'),
        to: at('2026-04-01T12:00'),
        interval: 'half_hour',
        metric: 'cost',
      }),
    );
    expect(series.unit).toBe('pence');
    expect(series.points.map((p) => p.value)).toEqual([6, 6, 6, 6]);
    expect(readingCalls()[0]?.path).toBe(`resource/${ELEC_COST}/readings`);
  });

  it('retries once when the source is briefly unavailable', async () => {
    const { fake, provider, readingCalls } = setup();
    fake.state.failReadings = 1;
    const series = await provider.getReadings(
      METER,
      query({ from: at('2026-04-01'), to: at('2026-04-02') }),
    );
    expect(series.total).toBe(12);
    expect(readingCalls()).toHaveLength(2);
  });

  it('refuses queries it cannot answer, with a hint', async () => {
    const { provider } = setup();
    const cases: [string, Promise<unknown>, 'invalid' | 'not_supported'][] = [
      [
        'gas cost',
        provider.getReadings(
          GAS,
          query({ from: at('2026-04-01'), to: at('2026-04-02'), metric: 'cost' }),
        ),
        'not_supported',
      ],
      [
        'backwards',
        provider.getReadings(METER, query({ from: at('2026-04-02'), to: at('2026-04-01') })),
        'invalid',
      ],
      [
        'future',
        provider.getReadings(METER, query({ from: at('2026-05-01'), to: at('2026-05-02') })),
        'invalid',
      ],
      [
        'too many points',
        provider.getReadings(
          METER,
          query({ from: at('2026-01-01'), to: at('2026-04-01'), interval: 'half_hour' }),
        ),
        'invalid',
      ],
      [
        'too long',
        provider.getReadings(
          METER,
          query({ from: at('2023-01-01'), to: at('2026-01-01'), interval: 'month' }),
        ),
        'invalid',
      ],
      [
        'misaligned zone',
        provider.getReadings(
          METER,
          query({ from: at('2026-04-01'), to: at('2026-04-02'), timeZone: 'Asia/Kolkata' }),
        ),
        'invalid',
      ],
      [
        'bad id',
        provider.getReadings('../auth', query({ from: at('2026-04-01'), to: at('2026-04-02') })),
        'not_found',
      ],
    ].map(([name, promise, kind]) => [
      name as string,
      promise as Promise<unknown>,
      kind as 'invalid',
    ]);
    for (const [name, promise, kind] of cases) {
      const error = await failure(promise);
      expect(isProviderError(error, kind), name).toBe(true);
    }
  });
});

describe('Glowmarkt cost readings before data arrives', () => {
  it('counts cost as missing before the first energy reading, where cost reports zeros', async () => {
    const { fake, provider, readingCalls } = setup();
    fake.state.missingFor[ELEC_COST] = 'zeros';
    fake.state.firstTs = Date.parse('2026-04-08T23:00:00Z') / 1000;
    const series = await provider.getReadings(
      METER,
      query({
        metric: 'cost',
        interval: 'hour',
        from: new Date('2026-04-08T21:00:00Z'),
        to: new Date('2026-04-09T00:00:00Z'),
      }),
    );
    expect(series.points.map((p) => p.value)).toEqual([null, null, 12]);
    expect(series.total).toBe(12);
    expect(series.missingIntervals).toBe(2);
    expect(
      readingCalls()
        .map((c) => c.path)
        .sort(),
    ).toEqual([`resource/${ELEC}/readings`, `resource/${ELEC_COST}/readings`]);
  });

  it("bounds cost by the energy resource's latest reading, as cost reports zeros", async () => {
    const { fake, provider } = setup();
    fake.state.missingFor[ELEC_COST] = 'zeros';
    fake.state.lastTsFor[ELEC_COST] = NOW / 1000;
    const series = await provider.getReadings(
      METER,
      query({
        metric: 'cost',
        interval: 'hour',
        from: at('2026-04-08T23:00'),
        to: at('2026-04-09T03:00'),
      }),
    );
    expect(series.lastReadingAt).toBe('2026-04-09T00:00:00.000Z');
    expect(series.points.map((p) => p.value)).toEqual([12, 12, 12, null]);
    // The latest energy reading is the first half of 00:00Z, so that hour counts as partial.
    expect(series.missingIntervals).toBe(2);
  });

  it("says cost hasn't arrived, not that the meter has no data, when only energy has data", async () => {
    const { fake, provider, readingCalls } = setup();
    fake.state.lastTsFor[ELEC_COST] = 0;
    const error = await failure(
      provider.getReadings(
        METER,
        query({ metric: 'cost', from: at('2026-04-07'), to: at('2026-04-09') }),
      ),
    );
    expect(isProviderError(error, 'not_supported')).toBe(true);
    expect((error as Error).message).toContain('metric "energy"');
    expect(readingCalls()).toHaveLength(0);
  });

  it('reports no data, not zero, when the energy resource has none yet', async () => {
    const { fake, provider, readingCalls } = setup();
    fake.state.missingFor[ELEC_COST] = 'zeros';
    fake.state.lastTsFor[ELEC] = 0;
    fake.state.lastTsFor[ELEC_COST] = NOW / 1000;
    const series = await provider.getReadings(
      METER,
      query({ metric: 'cost', from: at('2026-04-07'), to: at('2026-04-09') }),
    );
    expect(series.total).toBeNull();
    expect(series.lastReadingAt).toBeUndefined();
    expect(series.points.every((p) => p.value === null)).toBe(true);
    expect(readingCalls()).toHaveLength(0);
  });
});

describe('Glowmarkt data status, tariff and meter reads', () => {
  it('reports the first and latest reading', async () => {
    const { provider } = setup();
    const status = await provider.getDataStatus(METER);
    expect(status.firstReadingAt?.toISOString()).toBe('2024-01-01T00:00:00.000Z');
    expect(status.lastReadingAt?.toISOString()).toBe('2026-04-09T00:00:00.000Z');
  });

  it('treats a zero timestamp as no data', async () => {
    const { fake, provider } = setup();
    fake.state.lastTs = 0;
    expect((await provider.getDataStatus(GAS)).lastReadingAt).toBeUndefined();
  });

  it('drops the first reading when there is no latest one (Glowmarkt says "now")', async () => {
    const { fake, provider } = setup();
    fake.state.lastTs = 0;
    fake.state.firstTs = NOW / 1000;
    expect(await provider.getDataStatus(GAS)).toEqual({});
  });

  it('reads the current tariff from the consumption resource', async () => {
    const { provider } = setup();
    const result = await provider.getTariff(METER, { history: false });
    expect(result.tariffs).toEqual([
      {
        name: 'TariffFromMeter',
        effectiveFrom: '2025-04-01T00:00:00',
        type: 'flat',
        standingChargePencePerDay: 53.35,
        rates: [{ pencePerKwh: 24.5 }],
      },
    ]);
    expect(result.notes.join(' ')).toMatch(/VAT/);
  });

  it('reads tariff history from the cost resource, newest first, by type', async () => {
    const { provider } = setup();
    const { tariffs } = await provider.getTariff(METER, { history: true });
    expect(tariffs.map((t) => [t.name, t.type])).toEqual([
      ['My TOU Tariff', 'time_of_use'],
      ['Dynamic', 'dynamic'],
      ['Old fixed', 'flat'],
    ]);
    expect(tariffs[0]?.rates).toEqual([
      { pencePerKwh: 16.26, tier: '1' },
      { pencePerKwh: 5, tier: '2', timeWindow: '20:30-00:00' },
    ]);
    expect(tariffs[1]).toMatchObject({ dynamicCode: 'AGILE-X', rates: [] });
  });

  describe('when the current tariff leaves out a time of use rate', () => {
    const FROM = '2025-10-01 00:00:00';
    const DAY = { tier: 1, rate: 20 };
    const NIGHT = { tier: 2, rate: 10, time: '00:30-07:30' };
    const entry = (...planDetail: object[]) => ({ plan: [{ planDetail }], from: FROM });
    const withTariffs = (listed: unknown[]) => {
      const { fake, provider } = setup();
      fake.state.tariff = { [ELEC]: [entry({ rate: 20 }, { standing: 50 })] };
      fake.state.tariffList = { [ELEC_COST]: listed };
      return { fake, current: () => provider.getTariff(METER, { history: false }) };
    };

    it('takes every rate from the recorded list', async () => {
      const { tariffs } = await withTariffs([entry({ standing: 50 }, DAY, NIGHT)]).current();
      expect(tariffs).toEqual([
        {
          effectiveFrom: '2025-10-01T00:00:00',
          type: 'time_of_use',
          standingChargePencePerDay: 50,
          rates: [
            { pencePerKwh: 20, tier: '1' },
            { pencePerKwh: 10, tier: '2', timeWindow: '00:30-07:30' },
          ],
        },
      ]);
    });

    it('keeps the current tariff when the listed one is a different tariff', async () => {
      const different = [
        { ...entry({ standing: 50 }, DAY, NIGHT), from: '2024-10-01 00:00:00' },
        entry({ standing: 45 }, DAY, NIGHT),
        entry({ standing: 50 }, { ...DAY, rate: 21 }, NIGHT),
      ];
      for (const listed of different) {
        const { tariffs } = await withTariffs([listed]).current();
        expect(tariffs.map((t) => t.type)).toEqual(['flat']);
      }
    });

    it('still answers when the list fails, and says a rate may be missing', async () => {
      const { fake, current } = withTariffs([]);
      const plain = await current();
      expect(plain.notes.join(' ')).not.toMatch(/may be missing/);
      fake.state.tariffStatus = { [`${ELEC_COST}/tariff-list`]: 503 };
      const { tariffs, notes } = await current();
      expect(tariffs).toHaveLength(1);
      expect(notes.join(' ')).toMatch(/may be missing/);
    });
  });

  it('says when no tariff is recorded', async () => {
    const { provider } = setup();
    const error = await failure(provider.getTariff(GAS, { history: true }));
    expect(isProviderError(error, 'not_supported')).toBe(true);
  });

  it('reports rate limiting or an outage on tariffs as upstream, not as no tariff', async () => {
    for (const status of [429, 500, 503]) {
      for (const history of [false, true]) {
        const { fake, provider } = setup();
        // One resource fails; the other answers but has no tariff.
        fake.state.tariffStatus = { [history ? ELEC_COST : ELEC]: status };
        const error = await failure(provider.getTariff(METER, { history }));
        expect(isProviderError(error, 'upstream'), `${status} ${history}`).toBe(true);
      }
    }
  });

  it('still says there is no tariff when the source refuses with a 4xx', async () => {
    const { fake, provider } = setup();
    fake.state.tariffStatus = { [GAS]: 404 };
    const error = await failure(provider.getTariff(GAS, { history: false }));
    expect(isProviderError(error, 'not_supported')).toBe(true);
  });

  it("reports meter reads as not supported without a CAD, and doesn't call it an auth failure", async () => {
    for (const status of [401, 403, 404]) {
      const { fake, provider } = setup();
      fake.state.meterread = status;
      const error = await failure(provider.getMeterReads?.(METER) ?? Promise.resolve());
      expect(isProviderError(error, 'not_supported'), String(status)).toBe(true);
    }
  });

  it('reports a source outage on meter reads as upstream, not as missing hardware', async () => {
    for (const status of [429, 500, 503]) {
      const { fake, provider } = setup();
      fake.state.meterread = status;
      const error = await failure(provider.getMeterReads?.(METER) ?? Promise.resolve());
      expect(isProviderError(error, 'upstream'), String(status)).toBe(true);
    }
  });

  it('skips meter reads with timestamps it cannot read, and reads ISO ones', async () => {
    const { fake, provider } = setup();
    fake.state.meterread = [
      ['not a time', 1] as unknown as [number, number],
      ['2026-04-01T00:00:00', 12_000] as unknown as [number, number],
      [1_775_000_000, 12_345.6],
    ];
    const reads = await provider.getMeterReads?.(METER);
    expect(reads?.map((r) => r.at)).toEqual([
      '2026-04-01T00:00:00.000Z',
      new Date(1_775_000_000_000).toISOString(),
    ]);
  });

  it('returns meter reads newest first when there is a CAD', async () => {
    const { fake, provider } = setup();
    fake.state.meterread = [
      [1_775_000_000, 12_345.6],
      [1_775_086_400, 12_355.1],
    ];
    const reads = await provider.getMeterReads?.(METER);
    expect(reads?.map((r) => r.value)).toEqual([12_355.1, 12_345.6]);
    expect(reads?.[0]?.unit).toBe('kWh');
  });

  it('never logs the password or username', async () => {
    const { fake, provider, lines } = setup();
    fake.state.meterread = 403;
    await failure(provider.getMeterReads?.(METER) ?? Promise.resolve());
    fake.state.failReadings = 5;
    await failure(
      provider.getReadings(METER, query({ from: at('2026-04-01'), to: at('2026-04-02') })),
    );
    const log = lines.join('\n');
    expect(log).not.toContain(PASSWORD);
    expect(log).not.toContain(USERNAME);
  });
});

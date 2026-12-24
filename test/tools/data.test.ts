import { describe, expect, it } from 'vitest';
import { ELEC, ELEC_COST, GAS, PASSWORD, USERNAME } from '../providers/fakeGlowmarkt.js';
import { audits, connect, text } from './harness.js';

const METER = `${ELEC}.${ELEC_COST}`;
const DATA_TOOLS = ['get_readings', 'get_data_status', 'get_tariff', 'get_meter_reads'];
const ARGS: Record<string, Record<string, unknown>> = {
  get_readings: { meterId: METER, from: '2026-01-01', to: '2026-01-02' },
  get_data_status: {},
  get_tariff: { meterId: METER },
  get_meter_reads: { meterId: METER },
};

/** Date-only ISO string `days` before today (UTC). */
const daysAgo = (days: number) =>
  new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

describe('data tools', () => {
  it('registers every tool read-only, with generic names and descriptions', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...DATA_TOOLS, 'list_meters'].sort());
    for (const tool of tools) {
      expect(tool.annotations, tool.name).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
      });
    }
    expect(JSON.stringify(tools)).not.toMatch(/glowmarkt|bright/i);
  });

  it.each(DATA_TOOLS)('%s reports a rejected password without leaking it', async (name) => {
    const { client, lines, reportAuthFailure } = await connect({ password: 'wrong-password' });
    const result = await client.callTool({ name, arguments: ARGS[name] });
    expect(result.isError).toBe(true);
    expect(text(result.content)).toContain('sign in again');
    expect(reportAuthFailure).toHaveBeenCalledOnce();
    expect(audits(lines)[0]).toMatchObject({ tool: name, outcome: 'error', errorClass: 'auth' });
    const everything = text(result) + lines.join('\n');
    expect(everything).not.toContain('wrong-password');
    expect(everything).not.toContain(USERNAME);
    expect(everything).not.toContain('Basic ');
  });

  it.each(DATA_TOOLS)('%s never puts the password or username in results or logs', async (name) => {
    const { client, lines } = await connect();
    const result = await client.callTool({ name, arguments: ARGS[name] });
    const everything = text(result) + lines.join('\n');
    expect(everything).not.toContain(PASSWORD);
    expect(everything).not.toContain(USERNAME);
    expect(everything).not.toMatch(/token-\d/);
  });
});

describe.each(['get_data_status', 'get_tariff', 'get_meter_reads'])('%s input', (name) => {
  it('refuses a meterId that is not one list_meters returned, without calling the source', async () => {
    const { client, fake, reportAuthFailure } = await connect();
    const result = await client.callTool({ name, arguments: { meterId: '../virtualentity' } });
    expect(result.isError).toBe(true);
    expect(text(result.content)).toContain('list_meters');
    expect(reportAuthFailure).not.toHaveBeenCalled();
    expect(fake.state.calls.filter((call) => call.path !== 'auth')).toHaveLength(0);
  });

  it('rejects malformed arguments before calling the source', async () => {
    const { client, fake } = await connect();
    const result = await client.callTool({ name, arguments: { meterId: 42, history: 'yes' } });
    expect(result.isError).toBe(true);
    expect(fake.state.calls).toHaveLength(0);
  });
});

describe('tool registration', () => {
  it('leaves registerTool as the only way in, so no tool can skip limits and audit', async () => {
    const { server } = await connect();
    // SDK v1 also had `tool()`. If it ever comes back, `createMcpServer` must wrap it too.
    expect('tool' in server).toBe(false);
  });

  it("doesn't offer change notifications, since the tools never change", async () => {
    const { client } = await connect();
    expect(client.getServerCapabilities()?.tools).toEqual({ listChanged: false });
  });
});

describe('get_readings', () => {
  it('returns daily kWh and audits only coarse facts', async () => {
    const { client, lines } = await connect();
    const result = await client.callTool({
      name: 'get_readings',
      arguments: { meterId: METER, from: daysAgo(5), to: daysAgo(3) },
    });
    expect(result.isError).toBeFalsy();
    const series = result.structuredContent as {
      unit: string;
      points: { start: string; value: number | null }[];
      total: number;
    };
    expect(series.unit).toBe('kWh');
    expect(series.points).toHaveLength(2);
    expect(series.points.every((p) => p.value !== null && p.value >= 11.5)).toBe(true);
    expect(series.points[0]?.start).toMatch(/^\d{4}-\d{2}-\d{2}T00:00:00\+0[01]:00$/);

    const [audit] = audits(lines);
    expect(audit).toMatchObject({
      tool: 'get_readings',
      outcome: 'ok',
      details: { interval: 'day', metric: 'energy', rangeDays: 2, points: 2, missing: 0 },
    });
    const auditText = JSON.stringify(audit);
    expect(auditText).not.toContain(ELEC);
    expect(auditText).not.toContain(daysAgo(5));
  });

  it('defaults to now and shows recent data as missing, not zero', async () => {
    const { client } = await connect();
    const result = await client.callTool({
      name: 'get_readings',
      arguments: { meterId: METER, from: daysAgo(1), interval: 'hour' },
    });
    const series = result.structuredContent as {
      missingIntervals: number;
      days: { points: unknown[] }[];
    };
    expect(series.missingIntervals).toBeGreaterThan(0);
    expect(series.days.flatMap((day) => day.points).length).toBeGreaterThan(24);
  });

  it('groups hourly and half-hourly points by day, far smaller than one object each', async () => {
    const { client, lines } = await connect();
    const call = (interval: string) =>
      client.callTool({
        name: 'get_readings',
        arguments: { meterId: METER, from: daysAgo(9), to: daysAgo(3), interval, timeZone: 'UTC' },
      });
    const result = await call('hour');
    const series = result.structuredContent as {
      points?: unknown;
      total: number;
      days: { date: string; utcOffset: string; total: number; points: [string, number][] }[];
    };
    expect(series.points).toBeUndefined();
    expect(series.days.map((day) => day.date)).toEqual(
      [9, 8, 7, 6, 5, 4].map((days) => daysAgo(days)),
    );
    const [first] = series.days;
    expect(first?.utcOffset).toBe('+00:00');
    expect(first?.points).toHaveLength(24);
    expect(first?.points[0]?.[0]).toBe('00:00');
    expect(first?.points[23]?.[0]).toBe('23:00');
    expect(first?.points.reduce((sum, [, value]) => sum + value, 0)).toBeCloseTo(
      first?.total ?? NaN,
      2,
    );
    expect(series.days.reduce((sum, day) => sum + day.total, 0)).toBeCloseTo(series.total, 2);
    // The audit still counts points, not days.
    expect(audits(lines)[0]).toMatchObject({ details: { points: 144 } });

    // 144 hourly points used to be about 7.5 KB as one object each.
    expect(text(result.structuredContent).length).toBeLessThan(3500);
    const [content] = result.content as { text: string }[];
    expect(content?.text).not.toContain('\n');

    const halves = (await call('half_hour')).structuredContent as typeof series;
    expect(halves.days[0]?.points).toHaveLength(48);
    expect(halves.days[0]?.points[1]?.[0]).toBe('00:30');
  });

  it('keeps one object per point for days, weeks and months', async () => {
    const { client } = await connect();
    const result = await client.callTool({
      name: 'get_readings',
      arguments: { meterId: METER, from: daysAgo(9), to: daysAgo(3) },
    });
    const series = result.structuredContent as { points: unknown[]; days?: unknown };
    expect(series.points).toHaveLength(6);
    expect(series.days).toBeUndefined();
  });

  it.each([
    [{ from: 'last tuesday' }, 'ISO 8601'],
    [{ from: '2026-01-02', to: '2026-01-01' }, 'before'],
    [{ timeZone: 'Mars/Olympus' }, 'time zone'],
    [{ interval: 'half_hour', from: daysAgo(60), to: daysAgo(1) }, 'more than 1000 points'],
    [{ meterId: `${GAS}`, metric: 'cost' }, 'no cost data'],
    [{ meterId: 'not-a-meter' }, 'list_meters'],
  ])('explains bad input %o', async (overrides, message) => {
    const { client, reportAuthFailure } = await connect();
    const result = await client.callTool({
      name: 'get_readings',
      arguments: { ...ARGS.get_readings, ...overrides },
    });
    expect(result.isError).toBe(true);
    expect(text(result.content)).toContain(message);
    expect(reportAuthFailure).not.toHaveBeenCalled();
  });

  it('rejects malformed arguments before calling the source', async () => {
    const { client, fake } = await connect();
    const result = await client.callTool({
      name: 'get_readings',
      arguments: { meterId: METER, from: '2026-01-01', interval: 'fortnight' },
    });
    expect(result.isError).toBe(true);
    expect(fake.state.calls).toHaveLength(0);
  });
});

describe('get_data_status', () => {
  it('lists every meter with its lag', async () => {
    const { client, lines } = await connect();
    const result = await client.callTool({ name: 'get_data_status', arguments: {} });
    const { meters } = result.structuredContent as {
      meters: { fuel: string; lagHours: number; firstReadingAt: string }[];
    };
    expect(meters.map((m) => m.fuel)).toEqual(['electricity', 'gas']);
    expect(meters[0]?.lagHours).toBeGreaterThanOrEqual(36);
    expect(meters[0]?.lagHours).toBeLessThan(37);
    expect(meters[0]?.firstReadingAt).toBe('2024-01-01T00:00:00.000Z');
    expect(audits(lines)[0]).toMatchObject({ details: { meters: 2 } });
  });

  it('answers for one meter', async () => {
    const { client } = await connect();
    const result = await client.callTool({
      name: 'get_data_status',
      arguments: { meterId: GAS },
    });
    const { meters } = result.structuredContent as { meters: { meterId: string }[] };
    expect(meters).toHaveLength(1);
    expect(meters[0]?.meterId).toBe(GAS);
  });
});

describe('get_tariff', () => {
  it('returns the current tariff with its caveats', async () => {
    const { client, lines } = await connect();
    const result = await client.callTool({ name: 'get_tariff', arguments: { meterId: METER } });
    const body = result.structuredContent as { tariffs: { type: string }[]; notes: string[] };
    expect(body.tariffs).toHaveLength(1);
    expect(body.notes.length).toBeGreaterThan(0);
    expect(audits(lines)[0]).toMatchObject({
      details: { history: false, tariffs: 1, types: 'flat' },
    });
    expect(JSON.stringify(audits(lines))).not.toContain('24.5');
  });

  it('returns history on request', async () => {
    const { client } = await connect();
    const result = await client.callTool({
      name: 'get_tariff',
      arguments: { meterId: METER, history: true },
    });
    expect((result.structuredContent as { tariffs: unknown[] }).tariffs).toHaveLength(3);
  });
});

describe('get_meter_reads', () => {
  it('explains that reads need a display, without blaming the password', async () => {
    const { client, reportAuthFailure, lines } = await connect();
    const result = await client.callTool({
      name: 'get_meter_reads',
      arguments: ARGS.get_meter_reads,
    });
    expect(result.isError).toBe(true);
    expect(text(result.content)).toContain('IHD/CAD');
    expect(reportAuthFailure).not.toHaveBeenCalled();
    expect(audits(lines)[0]).toMatchObject({ errorClass: 'not_supported' });
  });

  it('returns reads where the meter has them', async () => {
    const { client, fake } = await connect();
    fake.state.meterread = [[1_775_000_000, 12_345.6]];
    const result = await client.callTool({
      name: 'get_meter_reads',
      arguments: ARGS.get_meter_reads,
    });
    expect(result.structuredContent).toEqual({
      reads: [{ at: new Date(1_775_000_000_000).toISOString(), value: 12_345.6, unit: 'kWh' }],
    });
  });
});

describe('a range that starts before the meter has data', () => {
  type Series = { total: number | null; note?: string; firstReadingAt?: string };
  const startsDaysAgo = (fake: { state: { firstTs: number } }, days: number) => {
    fake.state.firstTs = Math.floor(Date.parse(daysAgo(days)) / 1000);
    return new Date(fake.state.firstTs * 1000).toISOString();
  };

  it('says when the data starts instead of calling the range late', async () => {
    const { client, fake } = await connect();
    const first = startsDaysAgo(fake, 10);
    const result = await client.callTool({
      name: 'get_readings',
      arguments: { meterId: METER, from: daysAgo(20), to: daysAgo(15) },
    });
    const series = result.structuredContent as Series;
    expect(series.total).toBeNull();
    expect(series.firstReadingAt).toBe(first);
    expect(series.note).toContain(`data starts at ${first}`);
    expect(series.note).not.toContain('arrived');
  });

  it('says so for a range that is only partly before the data', async () => {
    const { client, fake } = await connect();
    const first = startsDaysAgo(fake, 10);
    const result = await client.callTool({
      name: 'get_readings',
      arguments: { meterId: METER, from: daysAgo(12), to: daysAgo(8), timeZone: 'UTC' },
    });
    const series = result.structuredContent as Series;
    expect(series.total).toBeGreaterThan(0);
    expect(series.firstReadingAt).toBe(first);
    expect(series.note).toContain('data starts at');
  });

  it('leaves it out when the range is inside the data, without asking the source', async () => {
    const { client, fake } = await connect();
    const result = await client.callTool({
      name: 'get_readings',
      arguments: { meterId: METER, from: daysAgo(5), to: daysAgo(3) },
    });
    const series = result.structuredContent as Series;
    expect(series.firstReadingAt).toBeUndefined();
    expect(series.note).toBeUndefined();
    expect(fake.state.calls.some((call) => call.path.endsWith('first-time'))).toBe(false);
  });

  it('still answers when the source cannot say when the data starts', async () => {
    const { client, fake } = await connect();
    startsDaysAgo(fake, 10);
    fake.state.failFirstTime = true;
    const result = await client.callTool({
      name: 'get_readings',
      arguments: { meterId: METER, from: daysAgo(20), to: daysAgo(15) },
    });
    expect(result.isError).toBeFalsy();
    const series = result.structuredContent as Series;
    expect(series.firstReadingAt).toBeUndefined();
    expect(series.note).toContain('No data has arrived');
  });
});

describe('a new account with no data yet', () => {
  it('says so instead of reporting zero', async () => {
    const { client, fake } = await connect();
    fake.state.lastTs = 0;
    fake.state.firstTs = 0;
    const readings = await client.callTool({ name: 'get_readings', arguments: ARGS.get_readings });
    expect(readings.isError).toBeFalsy();
    const series = readings.structuredContent as { total: unknown; note: string };
    expect(series.total).toBeNull();
    expect(series.note).toContain('no readings yet');

    const status = await client.callTool({ name: 'get_data_status', arguments: {} });
    const { meters } = status.structuredContent as {
      meters: { lastReadingAt: unknown; note: string }[];
    };
    expect(meters[0]?.lastReadingAt).toBeNull();
    expect(meters[0]?.note).toContain('no readings yet');
  });

  it('explains an account with no meters', async () => {
    const { client, fake } = await connect();
    fake.state.entities = [];
    const result = await client.callTool({ name: 'list_meters', arguments: {} });
    expect(result.structuredContent).toMatchObject({ meters: [] });
    expect(text(result.content)).toContain('No meters');
  });
});

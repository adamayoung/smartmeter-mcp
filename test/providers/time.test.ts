import { describe, expect, it, vi } from 'vitest';
import {
  bucketsFor,
  formatLocal,
  isValidTimeZone,
  MisalignedZoneError,
  parseInstant,
  zonedTimeToUtc,
} from '../../src/providers/time.js';

const LONDON = 'Europe/London';
const HOUR = 3_600_000;

describe('time zones', () => {
  it('finds local midnight either side of a clock change', () => {
    expect(new Date(zonedTimeToUtc(LONDON, 2026, 1, 15)).toISOString()).toBe(
      '2026-01-15T00:00:00.000Z',
    );
    expect(new Date(zonedTimeToUtc(LONDON, 2026, 7, 1)).toISOString()).toBe(
      '2026-06-30T23:00:00.000Z',
    );
    expect(new Date(zonedTimeToUtc('America/New_York', 2026, 3, 8, 12)).toISOString()).toBe(
      '2026-03-08T16:00:00.000Z',
    );
  });

  it('formats with the local offset', () => {
    expect(formatLocal(Date.parse('2026-06-30T23:00:00Z'), LONDON)).toBe(
      '2026-07-01T00:00:00+01:00',
    );
    expect(formatLocal(Date.parse('2026-01-01T00:00:00Z'), 'Asia/Kolkata')).toBe(
      '2026-01-01T05:30:00+05:30',
    );
  });

  it('reuses formatters, but only keeps a limited number of zone spellings', () => {
    const build = vi.spyOn(Intl, 'DateTimeFormat');
    try {
      const name = 'america/argentina/buenos_aires';
      const letters = [...name].flatMap((c, i) => (/[a-z]/.test(c) ? [i] : []));
      // 200 capitalisations of one zone, all of them valid.
      const spellings = Array.from({ length: 200 }, (_, n) =>
        [...name]
          .map((c, i) =>
            (n >> letters.indexOf(i)) & 1 && letters.includes(i) ? c.toUpperCase() : c,
          )
          .join(''),
      );
      expect(new Set(spellings).size).toBe(200);
      const [first = '', last = ''] = [spellings[0], spellings.at(-1)];
      expect(spellings.every(isValidTimeZone)).toBe(true);

      build.mockClear();
      isValidTimeZone(last);
      expect(build).not.toHaveBeenCalled();
      isValidTimeZone(first);
      expect(build).toHaveBeenCalledTimes(1);
    } finally {
      build.mockRestore();
    }
  });

  it('parses dates, local date-times and absolute date-times', () => {
    expect(parseInstant('2026-07-01', LONDON)).toBe(Date.parse('2026-06-30T23:00:00Z'));
    expect(parseInstant('2026-07-01T18:30', LONDON)).toBe(Date.parse('2026-07-01T17:30:00Z'));
    expect(parseInstant('2026-07-01T18:30:00Z', LONDON)).toBe(Date.parse('2026-07-01T18:30:00Z'));
    expect(parseInstant('2026-07-01T18:30:00+02:00', LONDON)).toBe(
      Date.parse('2026-07-01T16:30:00Z'),
    );
    for (const bad of ['yesterday', '2026-02-30', '2026-13-01', '2026-07-01T25:00', '']) {
      expect(parseInstant(bad, LONDON), bad).toBeUndefined();
    }
  });
});

describe('buckets', () => {
  it('makes local days, with a 23-hour day when the clocks go forward', () => {
    const from = parseInstant('2026-03-28', LONDON) ?? 0;
    const to = parseInstant('2026-03-31', LONDON) ?? 0;
    const days = bucketsFor('day', from, to, LONDON);
    expect(days.map((d) => (d.end - d.start) / HOUR)).toEqual([24, 23, 24]);
    expect(days.map((d) => formatLocal(d.start, LONDON))).toEqual([
      '2026-03-28T00:00:00+00:00',
      '2026-03-29T00:00:00+00:00',
      '2026-03-30T00:00:00+01:00',
    ]);
  });

  it('widens to whole Monday weeks and calendar months', () => {
    const from = parseInstant('2026-10-21T15:00', LONDON) ?? 0; // a Wednesday
    const to = parseInstant('2026-11-03', LONDON) ?? 0;
    const weeks = bucketsFor('week', from, to, LONDON);
    expect(weeks.map((w) => formatLocal(w.start, LONDON))).toEqual([
      '2026-10-19T00:00:00+01:00',
      '2026-10-26T00:00:00+00:00',
      '2026-11-02T00:00:00+00:00',
    ]);
    // The week of the autumn clock change has an extra hour.
    expect(weeks.map((w) => (w.end - w.start) / HOUR)).toEqual([169, 168, 168]);
    const months = bucketsFor('month', from, to, LONDON);
    expect(months.map((m) => formatLocal(m.start, LONDON))).toEqual([
      '2026-10-01T00:00:00+01:00',
      '2026-11-01T00:00:00+00:00',
    ]);
  });

  it('aligns half hours and hours to UTC steps', () => {
    const from = Date.parse('2026-07-01T10:10:00Z');
    const to = Date.parse('2026-07-01T11:00:00Z');
    expect(bucketsFor('half_hour', from, to, LONDON)).toHaveLength(2);
    expect(bucketsFor('hour', from, to, LONDON)).toEqual([
      { start: Date.parse('2026-07-01T10:00:00Z'), end: Date.parse('2026-07-01T11:00:00Z') },
    ]);
  });

  it("refuses buckets a zone's offset can't line up with", () => {
    const from = Date.parse('2026-07-01T00:00:00Z');
    expect(() => bucketsFor('day', from, from + HOUR, 'Asia/Kolkata')).toThrow(MisalignedZoneError);
    expect(bucketsFor('half_hour', from, from + HOUR, 'Asia/Kolkata')).toHaveLength(2);
  });
});

import { describe, expect, it } from 'vitest';
import type { ReadingSeries } from '../../src/providers/types.js';
import { groupByDay } from '../../src/tools/compactReadings.js';

const series = (points: ReadingSeries['points']): ReadingSeries => ({
  unit: 'kWh',
  interval: 'hour',
  timeZone: 'Europe/London',
  points,
  total: 0,
  missingIntervals: 0,
  lastReadingAt: '2026-10-25T23:30:00.000Z',
});

describe('groupByDay', () => {
  it('keeps everything about the series but its points', () => {
    const grouped = groupByDay(series([{ start: '2026-06-01T00:00:00+01:00', value: 1 }]));
    expect(grouped).toMatchObject({ unit: 'kWh', interval: 'hour', timeZone: 'Europe/London' });
    expect(grouped).not.toHaveProperty('points');
    expect(grouped.days).toEqual([
      { date: '2026-06-01', utcOffset: '+01:00', total: 1, points: [['00:00', 1]] },
    ]);
  });

  it('tells the repeated hour apart on the day the clocks go back', () => {
    const { days } = groupByDay(
      series([
        { start: '2026-10-24T23:00:00+01:00', value: 0.5 },
        { start: '2026-10-25T00:00:00+01:00', value: 0.1 },
        { start: '2026-10-25T01:00:00+01:00', value: 0.2 },
        { start: '2026-10-25T01:00:00+00:00', value: 0.3 },
        { start: '2026-10-25T02:00:00+00:00', value: 0.4 },
      ]),
    );
    expect(days[0]).toMatchObject({ date: '2026-10-24', utcOffset: '+01:00' });
    expect(days[1]).toEqual({
      date: '2026-10-25',
      total: 1,
      points: [
        ['00:00+01:00', 0.1],
        ['01:00+01:00', 0.2],
        ['01:00+00:00', 0.3],
        ['02:00+00:00', 0.4],
      ],
    });
  });

  it('shows missing data as null and counts it per day, with partial sums marked', () => {
    const { days } = groupByDay(
      series([
        { start: '2026-12-23T00:00:00+00:00', value: 0.5, missingIntervals: 1 },
        { start: '2026-12-23T01:00:00+00:00', value: null, missingIntervals: 1 },
        { start: '2026-12-24T00:00:00+00:00', value: null, missingIntervals: 1 },
      ]),
    );
    expect(days).toEqual([
      {
        date: '2026-12-23',
        utcOffset: '+00:00',
        total: 0.5,
        missingIntervals: 2,
        points: [
          ['00:00', 0.5, 1],
          ['01:00', null],
        ],
      },
      {
        date: '2026-12-24',
        utcOffset: '+00:00',
        total: null,
        missingIntervals: 1,
        points: [['00:00', null]],
      },
    ]);
  });
});

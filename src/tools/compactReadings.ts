import type { ReadingPoint, ReadingSeries } from '../providers/types.js';

/** One point of a day: local time, value and, when the value is a partial sum, how much is missing. */
export type CompactPoint = [time: string, value: number | null, missingIntervals?: number];

export interface ReadingDay {
  /** Local date, `2026-01-31`. */
  date: string;
  /** The day's UTC offset. Left out on a day the clocks change: its times carry their own. */
  utcOffset?: string;
  /** Sum of the day's points here, or null when none has data. */
  total: number | null;
  missingIntervals?: number;
  points: CompactPoint[];
}

export type CompactSeries = Omit<ReadingSeries, 'points'> & { days: ReadingDay[] };

/**
 * Half-hourly and hourly points grouped by local day. A point's full timestamp is most of its
 * size and repeats the date and offset every time; saying them once per day makes a long range
 * about a third of the size for a model to read, and gives each day's total for free.
 */
export function groupByDay(series: ReadingSeries): CompactSeries {
  const { points, ...rest } = series;
  const byDate = new Map<string, ReadingPoint[]>();
  for (const point of points) {
    const date = point.start.slice(0, 10);
    const day = byDate.get(date);
    if (day === undefined) byDate.set(date, [point]);
    else day.push(point);
  }

  const days: ReadingDay[] = [];
  for (const [date, dayPoints] of byDate) {
    const offsets = new Set(dayPoints.map((point) => offsetOf(point.start)));
    const [offset] = offsets;
    // On the day the clocks go back an hour happens twice, so each time says which it is.
    const oneOffset = offsets.size === 1 && offset !== undefined;
    let total: number | null = null;
    let missing = 0;
    const compact = dayPoints.map((point): CompactPoint => {
      if (point.value !== null) total = (total ?? 0) + point.value;
      missing += point.missingIntervals ?? 0;
      const time = point.start.slice(11, 16) + (oneOffset ? '' : offsetOf(point.start));
      // A null value is missing by definition; only a partial sum needs its count.
      return point.value !== null && point.missingIntervals !== undefined
        ? [time, point.value, point.missingIntervals]
        : [time, point.value];
    });
    days.push({
      date,
      ...(oneOffset ? { utcOffset: offset } : {}),
      total: total === null ? null : Math.round(total * 1000) / 1000,
      ...(missing > 0 ? { missingIntervals: missing } : {}),
      points: compact,
    });
  }
  return { ...rest, days };
}

/** `+01:00` from `2026-06-01T00:00:00+01:00`. */
function offsetOf(start: string): string {
  return start.slice(19);
}

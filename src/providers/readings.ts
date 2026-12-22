import {
  baseStepMs,
  type Bucket,
  bucketsFor,
  DAY_MS,
  formatLocal,
  MINUTE_MS,
  MisalignedZoneError,
} from './time.js';
import {
  ProviderError,
  type ReadingPoint,
  type ReadingQuery,
  type ReadingSeries,
} from './types.js';

/** Most points one call returns; about 1000 keeps a result within a sensible token budget. */
export const MAX_POINTS = 1000;
/** Longest range one call covers, so a call makes a bounded number of upstream requests. */
export const MAX_SPAN_DAYS = 731;

/** Smart meters record half hours; `lastReadingAt` is the start of the latest one. */
const SOURCE_STEP_MS = 30 * MINUTE_MS;

/** The buckets a query needs and the UTC range of source intervals to fetch for them. */
export interface ReadingPlan {
  buckets: Bucket[];
  /** Size of the source intervals (30 minutes or 1 hour). */
  stepMs: number;
  fetchFrom: number;
  /** Exclusive; never later than the end of the interval holding `now`. */
  fetchTo: number;
  now: number;
}

/** Validate a query and work out its buckets. Throws `ProviderError('invalid')` with a hint. */
export function planReadings(query: ReadingQuery, now: number): ReadingPlan {
  const from = query.from.getTime();
  const to = Math.min(query.to.getTime(), now);
  if (from >= query.to.getTime()) {
    throw new ProviderError('invalid', '`from` must be before `to`.');
  }
  if (from >= now) {
    throw new ProviderError('invalid', '`from` is in the future; there is no data for it yet.');
  }
  if (to - from > MAX_SPAN_DAYS * DAY_MS) {
    throw new ProviderError(
      'invalid',
      `The range is longer than ${MAX_SPAN_DAYS} days. Split it into several calls.`,
    );
  }

  const stepMs = baseStepMs(query.interval);
  // Count before building, so a huge half-hourly range fails fast.
  if (
    (query.interval === 'half_hour' || query.interval === 'hour') &&
    (to - from) / stepMs > MAX_POINTS + 1
  ) {
    throw tooManyPoints();
  }
  let buckets: Bucket[];
  try {
    buckets = bucketsFor(query.interval, from, to, query.timeZone);
  } catch (error) {
    if (error instanceof MisalignedZoneError) {
      throw new ProviderError(
        'invalid',
        `${query.timeZone} is not a whole number of ${query.interval === 'half_hour' ? 'half hours' : 'hours'} from UTC, so these buckets can't be built from the meter's data. Use a different timeZone or the half_hour interval.`,
      );
    }
    throw error;
  }
  if (buckets.length > MAX_POINTS) throw tooManyPoints();

  const first = buckets[0];
  const last = buckets.at(-1);
  if (first === undefined || last === undefined) {
    throw new ProviderError('invalid', '`from` must be before `to`.');
  }
  return {
    buckets,
    stepMs,
    fetchFrom: first.start,
    fetchTo: Math.min(last.end, Math.ceil(now / stepMs) * stepMs),
    now,
  };
}

function tooManyPoints(): ProviderError {
  return new ProviderError(
    'invalid',
    `That would return more than ${MAX_POINTS} points. Use a longer interval (hour, day, week ` +
      'or month) or a shorter range.',
  );
}

/** Split [from, to) into consecutive chunks of at most `maxMs`. */
export function chunkRange(from: number, to: number, maxMs: number): Bucket[] {
  const chunks: Bucket[] = [];
  for (let start = from; start < to; start += maxMs) {
    chunks.push({ start, end: Math.min(start + maxMs, to) });
  }
  return chunks;
}

/**
 * Sum source intervals into the plan's buckets. `samples` maps interval start (UTC ms) to its
 * value; an absent or null sample, or one after `lastReadingAt` (sources may report zero for data
 * that hasn't arrived), counts as missing. Intervals after `now` are neither data nor missing.
 *
 * The source records half hours, so when it sums them into hours the latest hour can hold only its
 * first half. That hour keeps its value but counts as missing too, so it doesn't look complete.
 */
export function aggregate(
  plan: ReadingPlan,
  samples: ReadonlyMap<number, number | null>,
  options: {
    unit: string;
    interval: ReadingQuery['interval'];
    timeZone: string;
    lastReadingAt?: number;
  },
): ReadingSeries {
  const { stepMs } = plan;
  const lastAt = options.lastReadingAt;
  const points: ReadingPoint[] = [];
  let total: number | null = null;
  let missingTotal = 0;

  for (const bucket of plan.buckets) {
    let sum: number | null = null;
    let missing = 0;
    for (let at = bucket.start; at < bucket.end && at < plan.now; at += stepMs) {
      const value = lastAt !== undefined && at > lastAt ? null : samples.get(at);
      if (value === undefined || value === null) {
        missing += 1;
      } else {
        sum = (sum ?? 0) + value;
        const lastHalfHour = at + stepMs - SOURCE_STEP_MS;
        if (lastAt !== undefined && lastAt < lastHalfHour && lastHalfHour < plan.now) missing += 1;
      }
    }
    const point: ReadingPoint = {
      start: formatLocal(bucket.start, options.timeZone),
      value: sum === null ? null : round(sum),
    };
    if (missing > 0) point.missingIntervals = missing;
    points.push(point);
    missingTotal += missing;
    if (sum !== null) total = (total ?? 0) + sum;
  }

  const series: ReadingSeries = {
    unit: options.unit,
    interval: options.interval,
    timeZone: options.timeZone,
    points,
    total: total === null ? null : round(total),
    missingIntervals: missingTotal,
  };
  if (lastAt !== undefined) series.lastReadingAt = new Date(lastAt).toISOString();
  return series;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

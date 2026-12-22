import type { Interval } from './types.js';

/**
 * Time zone and bucket arithmetic shared by providers, using only `Intl` (no tz database
 * dependency). Buckets are built in the caller's IANA zone, so days, weeks and months follow
 * local midnight through clock changes (a spring-forward day is 23 hours long).
 */

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/**
 * Formatters are slow to build, so they're reused. Callers choose the zone name and any
 * capitalisation of it is valid, so the cache is capped or it could grow without limit.
 */
const MAX_FORMATTERS = 50;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let format = formatters.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
      timeZoneName: 'longOffset',
    });
    if (formatters.size >= MAX_FORMATTERS) {
      const oldest = formatters.keys().next().value;
      if (oldest !== undefined) formatters.delete(oldest);
    }
    formatters.set(timeZone, format);
  }
  return format;
}

/** True when `timeZone` is an IANA zone this runtime knows. */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 1 = Monday ... 7 = Sunday. */
  weekday: number;
  /** Minutes ahead of UTC (Europe/London in summer: 60). */
  offset: number;
}

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export function localParts(ms: number, timeZone: string): LocalParts {
  const parts: Record<string, string> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(ms))) parts[part.type] = part.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAYS[parts.weekday ?? ''] ?? 1,
    offset: parseOffset(parts.timeZoneName ?? 'GMT'),
  };
}

function parseOffset(name: string): number {
  const match = /^GMT([+-])(\d{2}):(\d{2})$/.exec(name);
  if (match === null) return 0;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return match[1] === '-' ? -minutes : minutes;
}

/** The instant a local wall-clock time happens in `timeZone` (the later one in a gap). */
export function zonedTimeToUtc(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = wall - localParts(wall, timeZone).offset * MINUTE_MS;
  // A second pass settles guesses that landed on the other side of a clock change.
  guess = wall - localParts(guess, timeZone).offset * MINUTE_MS;
  return guess;
}

/** ISO 8601 with the zone's offset, e.g. `2026-07-01T00:00:00+01:00`. */
export function formatLocal(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone);
  const sign = p.offset < 0 ? '-' : '+';
  const abs = Math.abs(p.offset);
  return (
    `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

const DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i;

/**
 * Parse an ISO 8601 date or date-time. A date alone means local midnight in `timeZone`; a
 * date-time without an offset is a local wall-clock time there. Returns undefined when invalid.
 */
export function parseInstant(text: string, timeZone: string): number | undefined {
  const match = DATE_TIME.exec(text.trim());
  if (match === null) return undefined;
  const [, y, mo, d, h = '0', mi = '0', s = '0', zone] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(s);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return undefined;
  }
  // Reject dates such as 31 February instead of letting Date.UTC roll them over.
  if (new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) return undefined;
  if (zone === undefined) {
    return zonedTimeToUtc(timeZone, year, month, day, hour, minute, second);
  }
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  if (zone.toUpperCase() === 'Z') return wall;
  const sign = zone.startsWith('-') ? -1 : 1;
  const digits = zone.slice(1).replace(':', '');
  const offset = Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2));
  return wall - sign * offset * MINUTE_MS;
}

/** A bucket in UTC milliseconds, end exclusive. */
export interface Bucket {
  start: number;
  end: number;
}

/** The size of the source intervals buckets are built from. */
export function baseStepMs(interval: Interval): number {
  return interval === 'half_hour' ? 30 * MINUTE_MS : HOUR_MS;
}

/**
 * The buckets of `interval` in `timeZone` that overlap [from, to): the range is widened to whole
 * buckets. Weeks start on Monday. Throws a plain Error when the zone's offset in the range isn't
 * a whole number of steps (e.g. hourly buckets in a UTC+05:30 zone); callers turn it into a
 * readable message.
 */
export function bucketsFor(
  interval: Interval,
  from: number,
  to: number,
  timeZone: string,
): Bucket[] {
  const step = baseStepMs(interval);
  for (const at of [from, to]) {
    if ((localParts(at, timeZone).offset * MINUTE_MS) % step !== 0) {
      throw new MisalignedZoneError();
    }
  }

  const buckets: Bucket[] = [];
  if (interval === 'half_hour' || interval === 'hour') {
    for (let start = Math.floor(from / step) * step; start < to; start += step) {
      buckets.push({ start, end: start + step });
    }
    return buckets;
  }

  const first = localParts(from, timeZone);
  let { year, month, day } = first;
  if (interval === 'week') {
    ({ year, month, day } = addDays(year, month, day, 1 - first.weekday));
  } else if (interval === 'month') {
    day = 1;
  }
  let start = zonedTimeToUtc(timeZone, year, month, day);
  while (start < to) {
    if (interval === 'day') {
      ({ year, month, day } = addDays(year, month, day, 1));
    } else if (interval === 'week') {
      ({ year, month, day } = addDays(year, month, day, 7));
    } else {
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
    }
    const end = zonedTimeToUtc(timeZone, year, month, day);
    buckets.push({ start, end });
    start = end;
  }
  return buckets;
}

export class MisalignedZoneError extends Error {
  constructor() {
    super('time zone offset does not align with the interval');
    this.name = 'MisalignedZoneError';
  }
}

function addDays(
  year: number,
  month: number,
  day: number,
  days: number,
): { year: number; month: number; day: number } {
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

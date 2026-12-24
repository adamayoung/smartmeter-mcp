import type { SourceCredentials } from '../auth/credentials.js';
import type { Logger } from '../util/logger.js';
import type { SourceId } from './sources.js';

export type Fuel = 'electricity' | 'gas';
export type Metric = 'energy' | 'cost';
export type Interval = 'half_hour' | 'hour' | 'day' | 'week' | 'month';

/** One meter (fuel supply) the account can see. `meterId` is opaque and provider-owned. */
export interface Meter {
  meterId: string;
  fuel: Fuel;
  name: string;
  units: { energy: 'kWh'; cost: 'pence' };
  /** Which metrics `getReadings` can return for this meter. */
  metrics: Metric[];
  capabilities: { tariffHistory: boolean };
}

export interface ReadingQuery {
  from: Date;
  to: Date;
  interval: Interval;
  metric: Metric;
  /** IANA zone for bucketing days, weeks and months, e.g. Europe/London. */
  timeZone: string;
}

export interface ReadingPoint {
  /** Bucket start, ISO 8601 with the zone's offset. The bucket runs to the next point's start. */
  start: string;
  /** Sum over the bucket, or null when no data has arrived for any of it. */
  value: number | null;
  /**
   * Source intervals in the bucket (up to now) with no data yet, or only part of it (the latest
   * hour when just its first half has arrived; `value` includes that half). Left out when none.
   */
  missingIntervals?: number;
}

export interface ReadingSeries {
  unit: string;
  interval: Interval;
  timeZone: string;
  points: ReadingPoint[];
  /** Sum of the non-null points, or null when there are none. */
  total: number | null;
  missingIntervals: number;
  /** Latest reading the source holds for this meter, ISO 8601 UTC. */
  lastReadingAt?: string;
  /**
   * The meter's first reading, ISO 8601 UTC. Only set when the range starts before it, so
   * the empty buckets ahead of it aren't taken for data that is late.
   */
  firstReadingAt?: string;
}

export interface DataStatus {
  firstReadingAt?: Date;
  lastReadingAt?: Date;
}

export interface VerifyOptions {
  /** Accept a recent successful sign-in with this same password instead of signing in again. */
  allowCached?: boolean;
}

export interface TariffRate {
  pencePerKwh: number;
  tier?: string;
  timeWindow?: string;
}

export interface Tariff {
  name?: string;
  effectiveFrom?: string;
  type: 'flat' | 'time_of_use' | 'block' | 'dynamic';
  standingChargePencePerDay?: number;
  rates: TariffRate[];
  dynamicCode?: string;
}

export interface TariffResult {
  /** Newest first. */
  tariffs: Tariff[];
  /** Caveats the model should pass on (units, staleness, VAT). */
  notes: string[];
}

export interface MeterRead {
  at: string;
  value: number;
  unit: string;
}

/**
 * One energy data source, bound to one caller's credentials for one request. Tools depend only
 * on this interface, never on a concrete provider, so adding a source needs no tool changes.
 *
 * Methods throw `ProviderError`s (below) for failures a tool should explain to the model.
 */
export interface EnergyProvider {
  readonly source: SourceId;
  /**
   * Check the credentials with the source. Sign-in needs a real check, so this bypasses any cached
   * session unless `allowCached` is set (the check on each Basic request).
   */
  verifyCredentials(options?: VerifyOptions): Promise<void>;
  listMeters(): Promise<Meter[]>;
  getReadings(meterId: string, query: ReadingQuery): Promise<ReadingSeries>;
  getDataStatus(meterId: string): Promise<DataStatus>;
  getTariff(meterId: string, options: { history: boolean }): Promise<TariffResult>;
  /** Optional capability: cumulative register reads. */
  getMeterReads?(meterId: string): Promise<MeterRead[]>;
}

export interface ProviderDeps {
  fetch: typeof fetch;
  logger: Logger;
}

/** Builds providers for one source. Registered in `src/providers/registry.ts`. */
export interface ProviderFactory {
  readonly source: SourceId;
  /** Shown on the sign-in page, e.g. "Bright (Glowmarkt)". */
  readonly displayName: string;
  /** Labels and hints for the sign-in form. */
  readonly loginForm: {
    intro: string;
    usernameLabel: string;
    usernameType: 'email' | 'text';
    passwordLabel: string;
  };
  create(credentials: SourceCredentials, deps: ProviderDeps): EnergyProvider;
}

export type ProviderErrorKind =
  /** The source rejected the credentials. Feeds the failed-auth limiter. */
  | 'auth'
  /** An id that doesn't exist or doesn't belong to this account. */
  | 'not_found'
  /** The meter or source can't do this (e.g. meter reads without a CAD). */
  | 'not_supported'
  /** Bad input the model can fix (range too long, from after to). */
  | 'invalid'
  /** The source is down, slow or answered something unexpected. */
  | 'upstream';

/** A failure a tool turns into a readable tool error. Messages must hold no credentials. */
export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;

  constructor(kind: ProviderErrorKind, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ProviderError';
    this.kind = kind;
  }
}

export function isProviderError(error: unknown, kind?: ProviderErrorKind): error is ProviderError {
  return error instanceof ProviderError && (kind === undefined || error.kind === kind);
}

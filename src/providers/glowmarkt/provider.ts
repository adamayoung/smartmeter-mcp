import { z } from 'zod';
import { aggregate, chunkRange, planReadings } from '../readings.js';
import type { SourceId } from '../sources.js';
import { DAY_MS } from '../time.js';
import {
  type DataStatus,
  type EnergyProvider,
  type Fuel,
  type Meter,
  type MeterRead,
  ProviderError,
  type ProviderFactory,
  type ReadingQuery,
  type ReadingSeries,
  type Tariff,
  type TariffRate,
  type TariffResult,
  type VerifyOptions,
} from '../types.js';
import { BRIGHT_APPLICATION_ID, GlowmarktClient } from './client.js';
import { GlowmarktSessions } from './sessions.js';

const RESOURCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VirtualEntities = z.array(z.object({ veId: z.string(), name: z.string().optional() }));
const Resource = z.object({
  resourceId: z.string(),
  name: z.string().optional(),
  classifier: z.string().optional(),
  // Names the physical unit a resource comes from. Only used to match cost to energy, so an odd
  // shape is ignored rather than failing the list.
  dataSourceUnitInfo: z
    .object({ shid: z.string().min(1) })
    .optional()
    .catch(undefined),
});
type Resource = z.infer<typeof Resource>;
const VirtualEntityResources = z.object({
  veId: z.string(),
  name: z.string().optional(),
  resources: z.array(Resource),
});

/** Glowmarkt classifiers for the resources we expose, by fuel. */
const CLASSIFIERS: Record<Fuel, { energy: string; cost: string }> = {
  electricity: { energy: 'electricity.consumption', cost: 'electricity.consumption.cost' },
  gas: { energy: 'gas.consumption', cost: 'gas.consumption.cost' },
};

/**
 * A meter id packs the Glowmarkt consumption resource id and, when there is one, the matching
 * cost resource id: `<energyId>` or `<energyId>.<costId>`. Opaque to tools and the model.
 */
export function encodeMeterId(energyId: string, costId?: string): string {
  return costId === undefined ? energyId : `${energyId}.${costId}`;
}

export function decodeMeterId(meterId: string): { energyId: string; costId?: string } {
  const [energyId, costId, extra] = meterId.split('.');
  if (
    energyId === undefined ||
    !RESOURCE_ID.test(energyId) ||
    (costId !== undefined && !RESOURCE_ID.test(costId)) ||
    extra !== undefined
  ) {
    throw new ProviderError('not_found', 'That meterId is not valid.');
  }
  return costId === undefined ? { energyId } : { energyId, costId };
}

export interface GlowmarktFactoryOptions {
  applicationId?: string;
  sessions?: GlowmarktSessions;
  /** Pause before retrying a 429 or 5xx (tests set 0). */
  retryDelayMs?: number;
  now?: () => number;
}

export function glowmarktFactory(options: GlowmarktFactoryOptions = {}): ProviderFactory {
  const applicationId = options.applicationId ?? BRIGHT_APPLICATION_ID;
  const sessions = options.sessions ?? new GlowmarktSessions();
  return {
    source: 'glowmarkt',
    displayName: 'Bright (Glowmarkt)',
    loginForm: {
      intro:
        'Sign in with the email and password you use for the Bright app (Hildebrand Glowmarkt).',
      usernameLabel: 'Bright email',
      usernameType: 'email',
      passwordLabel: 'Bright password',
    },
    create: (credentials, deps) =>
      new GlowmarktProvider(
        new GlowmarktClient({
          credentials,
          applicationId,
          sessions,
          retryDelayMs: options.retryDelayMs,
          ...deps,
        }),
        options.now,
      ),
  };
}

/** The Glowmarkt (Bright) implementation of `EnergyProvider`. */
export class GlowmarktProvider implements EnergyProvider {
  readonly source: SourceId = 'glowmarkt';
  readonly #client: GlowmarktClient;
  readonly #now: () => number;

  constructor(client: GlowmarktClient, now: () => number = Date.now) {
    this.#client = client;
    this.#now = now;
  }

  async verifyCredentials(options: VerifyOptions = {}): Promise<void> {
    if (options.allowCached === true) await this.#client.ensureSession();
    else await this.#client.signIn();
  }

  async listMeters(): Promise<Meter[]> {
    const entities = VirtualEntities.safeParse(await this.#client.get('virtualentity'));
    if (!entities.success) {
      throw new ProviderError('upstream', 'Glowmarkt returned an unexpected list of entities');
    }

    const meters: Meter[] = [];
    for (const entity of entities.data) {
      if (!RESOURCE_ID.test(entity.veId)) continue;
      const parsed = VirtualEntityResources.safeParse(
        await this.#client.get(`virtualentity/${entity.veId}/resources`),
      );
      if (!parsed.success) {
        throw new ProviderError('upstream', 'Glowmarkt returned an unexpected list of resources');
      }
      const resources = new Map(
        parsed.data.resources
          .filter((resource) => RESOURCE_ID.test(resource.resourceId))
          .map((resource) => [resource.resourceId, resource]),
      );
      const withClassifier = (classifier: string) =>
        [...resources.values()]
          .filter((resource) => resource.classifier === classifier)
          // A fixed order, so numbered names stay with the same meter from call to call.
          .sort((a, b) => a.resourceId.localeCompare(b.resourceId));
      const site = parsed.data.name ?? entity.name;
      for (const fuel of ['electricity', 'gas'] as const) {
        const energy = withClassifier(CLASSIFIERS[fuel].energy);
        const cost = withClassifier(CLASSIFIERS[fuel].cost);
        const name = site === undefined || site === '' ? capitalise(fuel) : `${site} ${fuel}`;
        for (const [index, resource] of energy.entries()) {
          const costId = matchCost(resource, energy, cost)?.resourceId;
          meters.push({
            meterId: encodeMeterId(resource.resourceId, costId),
            fuel,
            name: energy.length > 1 ? `${name} ${index + 1}` : name,
            units: { energy: 'kWh', cost: 'pence' },
            metrics: costId === undefined ? ['energy'] : ['energy', 'cost'],
            capabilities: { tariffHistory: true },
          });
        }
      }
    }
    return meters;
  }

  async getReadings(meterId: string, query: ReadingQuery): Promise<ReadingSeries> {
    const { energyId, costId } = decodeMeterId(meterId);
    const resourceId = query.metric === 'cost' ? costId : energyId;
    if (resourceId === undefined) {
      throw new ProviderError(
        'not_supported',
        'This meter has no cost data. Use metric "energy" (kWh) instead.',
      );
    }
    const plan = planReadings(query, this.#now());
    // Data is fetched in UTC (offset 0) at 30 minutes or 1 hour and bucketed locally, so days,
    // weeks and months follow the caller's zone exactly through clock changes.
    const period = plan.stepMs === HALF_HOUR_MS ? 'PT30M' : 'PT1H';
    const maxSpan = period === 'PT30M' ? 10 * DAY_MS : 30 * DAY_MS;
    // Cost can't arrive before energy, and Glowmarkt fills a cost series with zeros (not nulls)
    // where there's no data, so bound cost readings by the energy resource's latest reading too.
    // If last-time fails, so does the call: without it zeros for data that hasn't arrived, or half
    // an hour's data, would look like real readings.
    const latest = await Promise.all(
      [...new Set([resourceId, energyId])].map((id) => this.#timestamp(id, 'last-time', 'lastTs')),
    );
    // undefined: the source has no data at all.
    const [resourceLatest, energyLatest] = latest;
    if (resourceLatest === undefined && energyLatest !== undefined) {
      // Energy has data but cost doesn't yet. Reading cost anyway would show zeros as real.
      throw new ProviderError(
        'not_supported',
        'No cost data has arrived for this meter yet. Use metric "energy" (kWh) instead.',
      );
    }
    const known = latest.filter((at) => at !== undefined);
    const lastReadingAt = known.length < latest.length ? undefined : Math.min(...known);

    // Nothing after the latest reading can have data, so don't ask for it.
    const chunks =
      lastReadingAt === undefined
        ? []
        : chunkRange(plan.fetchFrom, plan.fetchTo, maxSpan).filter(
            (chunk) => chunk.start <= lastReadingAt,
          );
    const fetch = (id: string) => this.#readings(id, chunks, period, plan.stepMs);
    let samples: Map<number, number | null>;
    let unit: string | undefined;
    if (resourceId === energyId) {
      ({ samples, unit } = await fetch(energyId));
    } else {
      // Cost reads 0, not null, where nothing has arrived (before the first reading too), so a
      // cost interval only counts where the energy interval has data.
      const [cost, energy] = await Promise.all([fetch(resourceId), fetch(energyId)]);
      ({ samples, unit } = cost);
      for (const at of samples.keys()) {
        if (energy.samples.get(at) == null) samples.set(at, null);
      }
    }

    const series = aggregate(plan, samples, {
      unit: unit ?? (query.metric === 'cost' ? 'pence' : 'kWh'),
      interval: query.interval,
      timeZone: query.timeZone,
      lastReadingAt,
    });
    // A range that opens with nothing may start before the meter's data does. Say when the data
    // starts, so an empty start isn't taken for data that is late.
    if (
      lastReadingAt !== undefined &&
      plan.fetchFrom <= lastReadingAt &&
      series.points[0]?.missingIntervals !== undefined
    ) {
      const first = await this.#firstReading(energyId, lastReadingAt).catch((error: unknown) => {
        // Only a hint: the readings stand without it. A failed sign-in still has to surface.
        if (error instanceof ProviderError && error.kind !== 'auth') return undefined;
        throw error;
      });
      if (first !== undefined && first > plan.fetchFrom) {
        series.firstReadingAt = new Date(first).toISOString();
      }
    }
    return series;
  }

  async getDataStatus(meterId: string): Promise<DataStatus> {
    const { energyId } = decodeMeterId(meterId);
    const [first, last] = await Promise.all([
      this.#timestamp(energyId, 'first-time', 'firstTs'),
      this.#timestamp(energyId, 'last-time', 'lastTs'),
    ]);
    const status: DataStatus = {};
    if (last === undefined) return status;
    if (isFirstReading(first, last)) status.firstReadingAt = new Date(first);
    status.lastReadingAt = new Date(last);
    return status;
  }

  /** When a resource's data starts (epoch ms), if Glowmarkt gives a believable answer. */
  async #firstReading(resourceId: string, latest: number): Promise<number | undefined> {
    const first = await this.#timestamp(resourceId, 'first-time', 'firstTs');
    return isFirstReading(first, latest) ? first : undefined;
  }

  async getTariff(meterId: string, options: { history: boolean }): Promise<TariffResult> {
    if (options.history) {
      return { tariffs: await this.#tariffs(meterId, 'tariff-list'), notes: TARIFF_NOTES };
    }
    const [current] = await this.#tariffs(meterId, 'tariff');
    if (current?.type !== 'flat') {
      return { tariffs: current === undefined ? [] : [current], notes: TARIFF_NOTES };
    }
    // `tariff` can show a time of use tariff as flat, with only its first rate. `tariff-list` has
    // every rate, so use its version when it's clearly the same tariff.
    try {
      const recorded = await this.#tariffs(meterId, 'tariff-list');
      const full = recorded.find((tariff) => isFullerVersion(tariff, current));
      return { tariffs: [full ?? current], notes: TARIFF_NOTES };
    } catch (error) {
      if (!(error instanceof ProviderError) || error.kind === 'auth') throw error;
      // No history recorded: nothing to compare. An outage: say what couldn't be checked.
      const notes = error.kind === 'upstream' ? [...TARIFF_NOTES, UNCHECKED_NOTE] : TARIFF_NOTES;
      return { tariffs: [current], notes };
    }
  }

  /** Tariffs from one endpoint, newest first. Throws when there are none. */
  async #tariffs(meterId: string, endpoint: 'tariff' | 'tariff-list'): Promise<Tariff[]> {
    const { energyId, costId } = decodeMeterId(meterId);
    // The spec ties `tariff` to energy resources and `tariff-list` to cost resources; try the
    // other one too, since which one carries data isn't documented.
    const candidates = endpoint === 'tariff-list' ? [costId, energyId] : [energyId, costId];
    let failed = false;
    for (const resourceId of candidates) {
      if (resourceId === undefined) continue;
      const res = await this.#client.tryGet(`resource/${resourceId}/${endpoint}`);
      if (!res.ok) {
        failed ||= isOutage(res.status);
        continue;
      }
      const parsed = TariffBody.safeParse(res.body);
      if (!parsed.success) throw shapeError(endpoint, parsed.error);
      const tariffs = parsed.data.data
        .map(parseTariff)
        .filter((tariff): tariff is Tariff => tariff !== undefined)
        .sort((a, b) => (b.effectiveFrom ?? '').localeCompare(a.effectiveFrom ?? ''));
      if (tariffs.length > 0) return tariffs;
    }
    if (failed) throw new ProviderError('upstream', `Glowmarkt ${endpoint} failed`);
    throw new ProviderError('not_supported', 'No tariff is recorded for this meter.');
  }

  async getMeterReads(meterId: string): Promise<MeterRead[]> {
    const { energyId } = decodeMeterId(meterId);
    const res = await this.#client.tryGet(`resource/${energyId}/meterread`);
    // A 4xx means no display (CAD) is linked; an outage is not a reason to say so.
    if (!res.ok && isOutage(res.status)) {
      throw new ProviderError('upstream', `Glowmarkt meterread failed`);
    }
    const parsed = res.ok ? Readings.safeParse(res.body) : undefined;
    if (parsed?.success === false) throw shapeError('meterread', parsed.error);
    const reads: MeterRead[] = [];
    if (parsed?.success === true) {
      for (const [ts, raw] of parsed.data.data) {
        const value = toNumber(raw);
        const ms = toMs(ts);
        if (value === null || ms === undefined) continue;
        reads.push({
          at: new Date(ms).toISOString(),
          value,
          unit: parsed.data.units ?? 'kWh',
        });
      }
    }
    if (reads.length === 0) {
      throw new ProviderError(
        'not_supported',
        "Cumulative meter reads aren't available for this meter. With Bright they need a Glow " +
          'display (IHD/CAD) linked to the account. Use get_readings for consumption instead.',
      );
    }
    return reads.sort((a, b) => b.at.localeCompare(a.at));
  }

  /** Readings for the given chunks, keyed by interval start (UTC ms). */
  async #readings(
    resourceId: string,
    chunks: { start: number; end: number }[],
    period: 'PT30M' | 'PT1H',
    stepMs: number,
  ): Promise<{ samples: Map<number, number | null>; unit: string | undefined }> {
    const samples = new Map<number, number | null>();
    let unit: string | undefined;
    await inBatches(chunks, 4, async (chunk) => {
      const body = await this.#client.get(`resource/${resourceId}/readings`, {
        period,
        function: 'sum',
        from: glowmarktTime(chunk.start),
        // Glowmarkt's `to` is inclusive; stop just short of the next chunk.
        to: glowmarktTime(chunk.end - 1000),
        offset: '0',
        nulls: '1',
      });
      const parsed = Readings.safeParse(body);
      if (!parsed.success) throw shapeError('readings', parsed.error);
      unit ??= parsed.data.units;
      for (const [rawTs, rawValue] of parsed.data.data) {
        const ms = toMs(rawTs);
        if (ms === undefined) continue;
        const at = Math.floor(ms / stepMs) * stepMs;
        if (at < chunk.start || at >= chunk.end) continue;
        const value = toNumber(rawValue);
        // Keep a real value over a null if a timestamp appears twice.
        if (value !== null || !samples.has(at)) samples.set(at, value);
      }
    });
    return { samples, unit };
  }

  /** first-time / last-time as epoch ms, or undefined when Glowmarkt has no data yet. */
  async #timestamp(
    resourceId: string,
    endpoint: 'first-time' | 'last-time',
    field: 'firstTs' | 'lastTs',
  ): Promise<number | undefined> {
    const body = await this.#client.get(`resource/${resourceId}/${endpoint}`);
    const parsed = z.object({ data: z.record(z.string(), z.unknown()) }).safeParse(body);
    if (!parsed.success) throw shapeError(endpoint, parsed.error);
    const value = toNumber(parsed.data.data[field]);
    return value === null || value <= 0 ? undefined : toMs(value);
  }
}

const HALF_HOUR_MS = 30 * 60_000;

/**
 * With no data yet Glowmarkt answers first-time with the current time, so only a first reading
 * that comes before the latest one is trusted.
 */
function isFirstReading(first: number | undefined, latest: number): first is number {
  return first !== undefined && first <= latest;
}

const TARIFF_NOTES = [
  'This is the tariff recorded on the smart meter, which can be out of date after a supplier ' +
    'or tariff change.',
  'Units are not stated by the source: rates are taken to be pence per kWh and standing ' +
    'charges pence per day. Whether VAT is included is unknown.',
];

const UNCHECKED_NOTE =
  "The source's list of recorded tariffs couldn't be read just now, so a cheaper or dearer rate " +
  'at some times of day may be missing from this tariff.';

/** Whether `tariff` is `flat` with more rates: same start and standing charge, and its rate. */
function isFullerVersion(tariff: Tariff, flat: Tariff): boolean {
  return (
    flat.effectiveFrom !== undefined &&
    tariff.effectiveFrom === flat.effectiveFrom &&
    tariff.standingChargePencePerDay === flat.standingChargePencePerDay &&
    tariff.rates.length > flat.rates.length &&
    flat.rates.every(({ pencePerKwh }) =>
      tariff.rates.some((rate) => rate.pencePerKwh === pencePerKwh),
    )
  );
}

const Value = z.union([z.number(), z.string(), z.null()]);
const Readings = z.object({
  units: z.string().optional(),
  data: z.array(z.tuple([z.union([z.number(), z.string()]), Value]).rest(z.unknown())),
});
const TariffBody = z.object({ data: z.array(z.unknown()) });

/**
 * The cost resource for an energy resource. With one of each they belong together. With more,
 * only a unique match on the unit counts: no cost is better than another meter's cost.
 */
function matchCost(resource: Resource, energy: Resource[], cost: Resource[]): Resource | undefined {
  if (energy.length === 1 && cost.length === 1) return cost[0];
  const shid = resource.dataSourceUnitInfo?.shid;
  if (shid === undefined) return undefined;
  const sameUnit = (other: Resource) => other.dataSourceUnitInfo?.shid === shid;
  const matches = cost.filter(sameUnit);
  return matches.length === 1 && energy.filter(sameUnit).length === 1 ? matches[0] : undefined;
}

/** Rate limited or down: says nothing about whether the data exists. */
function isOutage(status: number): boolean {
  return status === 429 || status >= 500;
}

function shapeError(endpoint: string, error: z.ZodError): ProviderError {
  // Name where the shape broke, never the values (they could be readings or rates).
  const where = error.issues[0]?.path.join('.') ?? '';
  return new ProviderError(
    'upstream',
    `Glowmarkt ${endpoint} returned an unexpected shape${where === '' ? '' : ` at ${where}`}`,
  );
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  return null;
}

/**
 * Glowmarkt timestamps are epoch seconds; accept milliseconds and ISO strings too. Undefined
 * for anything else, so one odd entry is skipped instead of failing the call.
 */
function toMs(value: number | string): number | undefined {
  const number = toNumber(value);
  if (number !== null) return Math.abs(number) > 1e11 ? number : number * 1000;
  if (typeof value !== 'string') return undefined;
  // An ISO string without a zone is taken as UTC, like the readings query times.
  const parsed = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value}Z`);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** `yyyy-mm-ddThh:mm:ss` in UTC, the form the readings endpoint takes. */
function glowmarktTime(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19);
}

async function inBatches<T>(items: T[], size: number, run: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(run));
  }
}

function parseTariff(raw: unknown): Tariff | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const entry = raw as Record<string, unknown>;
  const details: Record<string, unknown>[] = [];
  for (const plan of Array.isArray(entry.plan) ? (entry.plan as unknown[]) : []) {
    const planDetail = (plan as { planDetail?: unknown } | null)?.planDetail;
    for (const detail of Array.isArray(planDetail) ? (planDetail as unknown[]) : []) {
      if (typeof detail === 'object' && detail !== null) {
        details.push(detail as Record<string, unknown>);
      }
    }
  }

  const rates: TariffRate[] = [];
  let standing: number | undefined;
  let dynamicCode: string | undefined;
  for (const detail of details) {
    const standingValue = toNumber(detail.standing);
    if (standingValue !== null) standing = standingValue;
    if (typeof detail.dynamic === 'string' && detail.dynamic !== '') dynamicCode = detail.dynamic;
    const rate = toNumber(detail.rate ?? detail.tourate);
    if (rate === null) continue;
    const item: TariffRate = { pencePerKwh: rate };
    if (typeof detail.tier === 'number' || typeof detail.tier === 'string') {
      item.tier = String(detail.tier);
    }
    if (typeof detail.time === 'string' && detail.time !== '') item.timeWindow = detail.time;
    rates.push(item);
  }
  if (rates.length === 0 && standing === undefined && dynamicCode === undefined) return undefined;

  const tariff: Tariff = {
    type:
      dynamicCode !== undefined
        ? 'dynamic'
        : rates.some((rate) => rate.timeWindow !== undefined)
          ? 'time_of_use'
          : rates.length > 1
            ? 'block'
            : 'flat',
    rates,
  };
  const name = firstString(entry.name, entry.displayName);
  if (name !== undefined) tariff.name = name;
  const from = effectiveFrom(entry.from ?? entry.effectiveDate);
  if (from !== undefined) tariff.effectiveFrom = from;
  if (standing !== undefined) tariff.standingChargePencePerDay = standing;
  if (dynamicCode !== undefined) tariff.dynamicCode = dynamicCode;
  return tariff;
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value !== '');
}

/** "2018-12-12 00:00:00" (zone not stated) becomes "2018-12-12T00:00:00", left as given. */
function effectiveFrom(value: unknown): string | undefined {
  if (typeof value === 'number') {
    const ms = toMs(value);
    return ms === undefined ? undefined : new Date(ms).toISOString();
  }
  if (typeof value !== 'string' || value === '') return undefined;
  return value.replace(' ', 'T');
}

function capitalise(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

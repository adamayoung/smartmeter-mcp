import { z } from 'zod';
import { isValidTimeZone, parseInstant } from '../providers/time.js';
import { isProviderError, ProviderError } from '../providers/types.js';
import { groupByDay } from './compactReadings.js';
import type { ToolModule } from './types.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';

const DEFAULT_TIME_ZONE = 'Europe/London';
const HOUR_MS = 3_600_000;
const NO_DATA_YET =
  'This meter has no readings yet. A newly connected account can take a day or more before ' +
  'its first data arrives; this is not zero usage.';

const meterId = z.string().min(1).max(200).describe('A meterId from list_meters.');

/** Consumption and cost over time, and how fresh each meter's data is. */
export const readingTools: ToolModule = {
  name: 'readings',
  register(server, context) {
    server.registerTool(
      'get_readings',
      {
        title: 'Get readings',
        description:
          'Energy use (kWh) or cost (pence) for one meter over a time range, summed into ' +
          'half_hour, hour, day, week (Monday start) or month buckets in the given time zone. ' +
          'The range is widened to whole buckets; each point has its bucket start and a value, ' +
          'null when there is no data. half_hour and hour results are grouped into days, each ' +
          'with its date, utcOffset, total and points as [local time, value] pairs (a third ' +
          "number is that point's missingIntervals). missingIntervals counts half hours or hours with no " +
          'data or only part of it, so a value with missingIntervals is a partial sum: smart ' +
          'meter data usually lags by a day or more (gas often longer), so treat missing recent ' +
          'data as "not arrived", not zero. When the range starts before the meter has any ' +
          'data, firstReadingAt says when it starts. Cost excludes the standing charge. ' +
          'At most 1000 points and about 2 years per call.',
        inputSchema: z.object({
          meterId,
          from: z
            .string()
            .min(10)
            .max(40)
            .describe(
              'Start, ISO 8601: a date (2026-01-31, local midnight) or a date-time, with or ' +
                'without an offset (without one it is local time in timeZone).',
            ),
          to: z
            .string()
            .min(10)
            .max(40)
            .optional()
            .describe('End (exclusive), same format as from. Defaults to now.'),
          interval: z
            .enum(['half_hour', 'hour', 'day', 'week', 'month'])
            .default('day')
            .describe('Bucket size. Defaults to day.'),
          metric: z
            .enum(['energy', 'cost'])
            .default('energy')
            .describe('energy (kWh) or cost (pence). Check the meter supports it in list_meters.'),
          timeZone: z
            .string()
            .min(1)
            .max(64)
            .default(DEFAULT_TIME_ZONE)
            .describe('IANA time zone for bucket boundaries and times. Defaults to Europe/London.'),
        }),
        annotations: READ_ONLY,
      },
      (args) =>
        runTool(context, 'get_readings', async () => {
          const timeZone = args.timeZone;
          if (!isValidTimeZone(timeZone)) {
            throw new ProviderError('invalid', 'timeZone is not a known IANA time zone.');
          }
          const from = parseInstant(args.from, timeZone);
          const to = args.to === undefined ? Date.now() : parseInstant(args.to, timeZone);
          if (from === undefined || to === undefined) {
            throw new ProviderError(
              'invalid',
              'from and to must be ISO 8601 dates or date-times, e.g. 2026-01-31 or ' +
                '2026-01-31T18:00:00Z.',
            );
          }
          const series = await context.provider.getReadings(args.meterId, {
            from: new Date(from),
            to: new Date(to),
            interval: args.interval,
            metric: args.metric,
            timeZone,
          });
          const note =
            series.lastReadingAt === undefined
              ? NO_DATA_YET
              : series.firstReadingAt !== undefined
                ? `This meter's data starts at ${series.firstReadingAt}. Nothing was recorded ` +
                  'before then, so earlier buckets are empty for good: it is not late data and ' +
                  'not zero usage.'
                : series.total !== null
                  ? undefined
                  : `No data has arrived for this range yet; the latest reading is from ${series.lastReadingAt}.`;
          // Sub-daily ranges run to hundreds of points: group them by day to keep them readable.
          const subDaily = args.interval === 'half_hour' || args.interval === 'hour';
          return jsonResult(
            {
              ...(subDaily ? groupByDay(series) : series),
              ...(note === undefined ? {} : { note }),
            },
            {
              interval: args.interval,
              metric: args.metric,
              rangeDays: Math.round((to - from) / (24 * HOUR_MS)),
              points: series.points.length,
              missing: series.missingIntervals,
            },
          );
        }),
    );

    server.registerTool(
      'get_data_status',
      {
        title: 'Get data status',
        description:
          "When each meter's data starts and ends, and how many hours behind now the latest " +
          'reading is (lagHours). Smart meter data normally arrives hours to a day or more late, ' +
          'gas often later than electricity; use this to tell "no usage" from "not arrived ' +
          'yet". Leave out meterId for every meter.',
        inputSchema: z.object({ meterId: meterId.optional() }),
        annotations: READ_ONLY,
      },
      (args) =>
        runTool(context, 'get_data_status', async () => {
          const now = Date.now();
          const targets =
            args.meterId === undefined
              ? (await context.provider.listMeters()).map((meter) => ({
                  meterId: meter.meterId,
                  fuel: meter.fuel,
                  name: meter.name,
                }))
              : [{ meterId: args.meterId }];

          const meters = await Promise.all(
            targets.map(async (target) => {
              try {
                const status = await context.provider.getDataStatus(target.meterId);
                const last = status.lastReadingAt;
                return {
                  ...target,
                  ...(last === undefined ? { note: NO_DATA_YET } : {}),
                  firstReadingAt: status.firstReadingAt?.toISOString() ?? null,
                  lastReadingAt: last?.toISOString() ?? null,
                  lagHours:
                    last === undefined
                      ? null
                      : Math.max(0, Math.round(((now - last.getTime()) / HOUR_MS) * 10) / 10),
                };
              } catch (error) {
                // One meter failing shouldn't hide the others, unless the sign-in itself failed
                // or the caller asked about just this meter.
                if (args.meterId !== undefined || isProviderError(error, 'auth')) throw error;
                context.logger.warn('data status failed for one meter', { error });
                return { ...target, error: 'Could not read the data status for this meter.' };
              }
            }),
          );
          return jsonResult({ meters }, { meters: meters.length });
        }),
    );
  },
};

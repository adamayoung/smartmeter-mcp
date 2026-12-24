import { z } from 'zod';
import type { ToolModule } from './types.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';

/** The tariff recorded for a meter, now or over time. */
export const tariffTools: ToolModule = {
  name: 'tariff',
  register(server, context) {
    server.registerTool(
      'get_tariff',
      {
        title: 'Get tariff',
        description:
          'The tariff recorded for a meter: unit rates (pence per kWh), standing charge ' +
          '(pence per day) and type (flat, time_of_use with time windows, block, or dynamic ' +
          'with only a code). Set history to true for past tariffs too, newest first. Pass the ' +
          'notes on to the user: units are assumed and the tariff may be out of date.',
        inputSchema: z.object({
          meterId: z.string().min(1).max(200).describe('A meterId from list_meters.'),
          history: z
            .boolean()
            .default(false)
            .describe('true for every recorded tariff, not just the current one.'),
        }),
        annotations: READ_ONLY,
      },
      (args) =>
        runTool(context, 'get_tariff', async () => {
          const result = await context.provider.getTariff(args.meterId, { history: args.history });
          const types = [...new Set(result.tariffs.map((tariff) => tariff.type))].sort().join(',');
          return jsonResult(
            { ...result },
            {
              history: args.history,
              tariffs: result.tariffs.length,
              types,
            },
          );
        }),
    );
  },
};

import { z } from 'zod';
import type { ToolModule } from './types.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';

/** Meter discovery: the entry point every other tool's `meterId` comes from. */
export const meterTools: ToolModule = {
  name: 'meters',
  register(server, context) {
    server.registerTool(
      'list_meters',
      {
        title: 'List meters',
        description:
          'List the electricity and gas meters on the account. Each has a meterId for the other ' +
          'tools, its fuel, units (energy in kWh, cost in pence), which metrics have data and ' +
          'what else it supports. Call this first.',
        inputSchema: z.object({}),
        annotations: READ_ONLY,
      },
      () =>
        runTool(context, 'list_meters', async () => {
          const meters = await context.provider.listMeters();
          const fuels = [...new Set(meters.map((meter) => meter.fuel))].sort().join(',');
          const note =
            meters.length === 0
              ? 'No meters are set up on this account yet. A newly connected account can take a ' +
                'day or more before its meters appear.'
              : undefined;
          return jsonResult(note === undefined ? { meters } : { meters, note }, {
            meters: meters.length,
            fuels,
          });
        }),
    );
  },
};

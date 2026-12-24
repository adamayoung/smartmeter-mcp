import { z } from 'zod';
import { ProviderError } from '../providers/types.js';
import type { ToolModule } from './types.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';

/** Cumulative register reads, where the source and meter support them. */
export const meterReadTools: ToolModule = {
  name: 'meterReads',
  register(server, context) {
    server.registerTool(
      'get_meter_reads',
      {
        title: 'Get meter reads',
        description:
          'Cumulative register readings (the number on the meter display, in kWh), newest ' +
          'first, for checking a bill or giving a supplier a reading. Not every meter supports ' +
          'this; if not, the result says so and get_readings still gives consumption.',
        inputSchema: z.object({
          meterId: z.string().min(1).max(200).describe('A meterId from list_meters.'),
        }),
        annotations: READ_ONLY,
      },
      (args) =>
        runTool(context, 'get_meter_reads', async () => {
          const { provider } = context;
          if (provider.getMeterReads === undefined) {
            throw new ProviderError(
              'not_supported',
              "This energy account doesn't provide cumulative meter reads.",
            );
          }
          const reads = await provider.getMeterReads(args.meterId);
          return jsonResult({ reads }, { reads: reads.length });
        }),
    );
  },
};

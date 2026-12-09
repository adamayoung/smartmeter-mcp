import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import { SourceCredentials } from '../../src/auth/credentials.js';
import type { ToolContext } from '../../src/mcp/context.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { glowmarktFactory } from '../../src/providers/glowmarkt/provider.js';
import { GlowmarktSessions } from '../../src/providers/glowmarkt/sessions.js';
import { ProviderError, type EnergyProvider } from '../../src/providers/types.js';
import { meterTools } from '../../src/tools/meters.js';
import { createLogger } from '../../src/util/logger.js';
import { ELEC, fakeGlowmarkt, PASSWORD, USERNAME } from '../providers/fakeGlowmarkt.js';

async function connect(options: { password?: string; provider?: EnergyProvider } = {}) {
  const fake = fakeGlowmarkt();
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', sink: (line) => lines.push(line) });
  const credentials = new SourceCredentials('glowmarkt', USERNAME, options.password ?? PASSWORD);
  const reportAuthFailure = vi.fn();
  const context: ToolContext = {
    credentials,
    provider:
      options.provider ??
      glowmarktFactory({ sessions: new GlowmarktSessions() }).create(credentials, {
        fetch: fake.fetch,
        logger,
      }),
    logger,
    reportAuthFailure,
    client: { auth: 'basic' },
  };
  const server = createMcpServer(context, [meterTools]);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, lines, reportAuthFailure, fake };
}

const audits = (lines: string[]) =>
  lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.msg === 'audit');

describe('list_meters', () => {
  it('is registered as a read-only tool with a generic name', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['list_meters']);
    expect(tools[0]?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(JSON.stringify(tools)).not.toMatch(/glowmarkt/i);
  });

  it('lists the meters and audits counts only', async () => {
    const { client, lines } = await connect();
    const result = await client.callTool({ name: 'list_meters', arguments: {} });
    expect(result.isError).toBeFalsy();
    const { meters } = result.structuredContent as { meters: { fuel: string }[] };
    expect(meters.map((meter) => meter.fuel)).toEqual(['electricity', 'gas']);

    const [audit] = audits(lines);
    expect(audit).toMatchObject({
      audit: 'tool_call',
      tool: 'list_meters',
      outcome: 'ok',
      source: 'glowmarkt',
      details: { meters: 2, fuels: 'electricity,gas' },
    });
    expect(JSON.stringify(audit)).not.toContain(ELEC);
  });

  it('reports a rejected password, without leaking it', async () => {
    const { client, lines, reportAuthFailure } = await connect({ password: 'wrong-password' });
    const result = await client.callTool({ name: 'list_meters', arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('sign in again');
    expect(reportAuthFailure).toHaveBeenCalledOnce();
    expect(audits(lines)[0]).toMatchObject({ outcome: 'error', errorClass: 'auth' });
    const everything = JSON.stringify(result) + lines.join('\n');
    expect(everything).not.toContain('wrong-password');
    expect(everything).not.toContain(USERNAME);
  });

  it('turns an outage into a generic retry message', async () => {
    const provider = {
      listMeters: () => Promise.reject(new ProviderError('upstream', 'Glowmarkt answered 503')),
    } as unknown as EnergyProvider;
    const { client, lines } = await connect({ provider });
    const result = await client.callTool({ name: 'list_meters', arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('Try again');
    expect(JSON.stringify(result.content)).not.toContain('503');
    expect(audits(lines)[0]).toMatchObject({ errorClass: 'upstream' });
  });
});

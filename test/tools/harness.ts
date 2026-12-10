import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { vi } from 'vitest';
import { SourceCredentials } from '../../src/auth/credentials.js';
import type { ToolContext } from '../../src/mcp/context.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { glowmarktFactory } from '../../src/providers/glowmarkt/provider.js';
import { GlowmarktSessions } from '../../src/providers/glowmarkt/sessions.js';
import type { EnergyProvider } from '../../src/providers/types.js';
import { defaultToolModules } from '../../src/tools/index.js';
import { createLogger } from '../../src/util/logger.js';
import { fakeGlowmarkt, PASSWORD, USERNAME } from '../providers/fakeGlowmarkt.js';

/** An MCP client connected in memory to a server with every tool, over the fake Glowmarkt. */
export async function connect(options: { password?: string; provider?: EnergyProvider } = {}) {
  const fake = fakeGlowmarkt();
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', sink: (line) => lines.push(line) });
  const credentials = new SourceCredentials('glowmarkt', USERNAME, options.password ?? PASSWORD);
  const reportAuthFailure = vi.fn();
  const context: ToolContext = {
    credentials,
    provider:
      options.provider ??
      glowmarktFactory({ sessions: new GlowmarktSessions(), retryDelayMs: 0 }).create(credentials, {
        fetch: fake.fetch,
        logger,
      }),
    logger,
    reportAuthFailure,
    client: { auth: 'basic' },
  };
  const server = createMcpServer(context, defaultToolModules);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, lines, reportAuthFailure, fake, server };
}

export const audits = (lines: string[]) =>
  lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.msg === 'audit');

export const text = (result: unknown) => JSON.stringify(result);

import { describe, expect, it } from 'vitest';
import { SourceCredentials } from '../../src/auth/credentials.js';
import { providerCredentialVerifier } from '../../src/oauth/verify.js';
import { glowmarktFactory } from '../../src/providers/glowmarkt/provider.js';
import { GlowmarktSessions } from '../../src/providers/glowmarkt/sessions.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { createLogger } from '../../src/util/logger.js';
import { fakeGlowmarkt, PASSWORD, USERNAME } from '../providers/fakeGlowmarkt.js';

function setup() {
  const fake = fakeGlowmarkt();
  const registry = new ProviderRegistry([glowmarktFactory({ sessions: new GlowmarktSessions() })]);
  const verify = providerCredentialVerifier(registry, {
    fetch: fake.fetch,
    logger: createLogger({ level: 'silent' }),
  });
  return { fake, verify };
}

describe('providerCredentialVerifier', () => {
  it("signs in to the credentials' source every time, never from the session cache", async () => {
    const { fake, verify } = setup();
    const creds = new SourceCredentials('glowmarkt', USERNAME, PASSWORD);
    expect(await verify(creds)).toBe('ok');
    expect(await verify(creds)).toBe('ok');
    expect(fake.state.calls.filter((call) => call.path === 'auth')).toHaveLength(2);
  });

  it('reuses a session for the same password only when allowed to', async () => {
    const { fake, verify } = setup();
    const creds = new SourceCredentials('glowmarkt', USERNAME, PASSWORD);
    const cached = { allowCached: true };
    expect(await verify(creds, cached)).toBe('ok');
    expect(await verify(creds, cached)).toBe('ok');
    expect(fake.state.calls.filter((call) => call.path === 'auth')).toHaveLength(1);
    const wrong = new SourceCredentials('glowmarkt', USERNAME, 'nope');
    expect(await verify(wrong, cached)).toBe('rejected');
  });

  it('rejects a wrong password or an unknown source', async () => {
    const { verify } = setup();
    expect(await verify(new SourceCredentials('glowmarkt', USERNAME, 'nope'))).toBe('rejected');
    expect(await verify(new SourceCredentials('other', USERNAME, PASSWORD))).toBe('rejected');
  });

  it('throws when the source is unreachable, so sign-in can say "try again"', async () => {
    const { fake, verify } = setup();
    fake.state.down = true;
    await expect(verify(new SourceCredentials('glowmarkt', USERNAME, PASSWORD))).rejects.toThrow();
  });
});

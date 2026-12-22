import { describe, expect, it } from 'vitest';
import { SourceCredentials } from '../../src/auth/credentials.js';
import { BRIGHT_APPLICATION_ID } from '../../src/providers/glowmarkt/client.js';
import {
  decodeMeterId,
  encodeMeterId,
  glowmarktFactory,
} from '../../src/providers/glowmarkt/provider.js';
import { GlowmarktSessions } from '../../src/providers/glowmarkt/sessions.js';
import { isProviderError } from '../../src/providers/types.js';
import { createLogger } from '../../src/util/logger.js';
import { ELEC, ELEC_COST, fakeGlowmarkt, GAS, PASSWORD, USERNAME } from './fakeGlowmarkt.js';

function setup(password = PASSWORD) {
  const fake = fakeGlowmarkt();
  const lines: string[] = [];
  const sessions = new GlowmarktSessions();
  const factory = glowmarktFactory({ sessions });
  const credentials = new SourceCredentials('glowmarkt', USERNAME, password);
  const provider = factory.create(credentials, {
    fetch: fake.fetch,
    logger: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
  });
  return { fake, provider, sessions, lines, factory };
}

describe('Glowmarkt provider', () => {
  it('signs in with the Bright application id and never follows redirects', async () => {
    const { fake, provider } = setup();
    await provider.verifyCredentials();
    const [call] = fake.state.calls;
    expect(call).toMatchObject({ method: 'POST', path: 'auth', redirect: 'error' });
    expect(call?.headers.applicationId).toBe(BRIGHT_APPLICATION_ID);
    expect(JSON.parse(call?.body ?? '{}')).toEqual({ username: USERNAME, password: PASSWORD });
  });

  it('reports a wrong password as an auth error', async () => {
    const { provider } = setup('wrong');
    const error: unknown = await provider.verifyCredentials().catch((e: unknown) => e);
    expect(isProviderError(error, 'auth')).toBe(true);
  });

  it('reports an unreachable Glowmarkt as an upstream error', async () => {
    const { fake, provider } = setup();
    fake.state.down = true;
    const error: unknown = await provider.listMeters().catch((e: unknown) => e);
    expect(isProviderError(error, 'upstream')).toBe(true);
  });

  it('lists one meter per fuel, pairing consumption with cost', async () => {
    const { provider } = setup();
    const meters = await provider.listMeters();
    expect(meters).toEqual([
      {
        meterId: `${ELEC}.${ELEC_COST}`,
        fuel: 'electricity',
        name: 'Home electricity',
        units: { energy: 'kWh', cost: 'pence' },
        metrics: ['energy', 'cost'],
        capabilities: { tariffHistory: true },
      },
      {
        meterId: GAS,
        fuel: 'gas',
        name: 'Home gas',
        units: { energy: 'kWh', cost: 'pence' },
        metrics: ['energy'],
        capabilities: { tariffHistory: true },
      },
    ]);
  });

  describe('with two electricity meters at one site', () => {
    const resource = (resourceId: string, classifier: string, shid?: string) => ({
      resourceId,
      classifier,
      ...(shid === undefined ? {} : { dataSourceUnitInfo: { shid } }),
    });
    const ENERGY = 'electricity.consumption';
    const COST = 'electricity.consumption.cost';
    const ELEC_2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const ELEC_2_COST = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const list = async (resources: unknown) => {
      const { fake, provider } = setup();
      fake.state.resources = resources;
      return (await provider.listMeters()).map(({ meterId, name }) => [name, meterId]);
    };

    it('lists both, each with the cost from its own unit, whatever the order', async () => {
      const resources = [
        resource(ELEC_2_COST, COST, 'two'),
        resource(ELEC_2, ENERGY, 'two'),
        resource(ELEC, ENERGY, 'one'),
        resource(ELEC_COST, COST, 'one'),
      ];
      const expected = [
        ['Home electricity 1', `${ELEC}.${ELEC_COST}`],
        ['Home electricity 2', `${ELEC_2}.${ELEC_2_COST}`],
      ];
      expect(await list(resources)).toEqual(expected);
      expect(await list([...resources].reverse())).toEqual(expected);
    });

    it('leaves cost out when it is unclear which meter it belongs to', async () => {
      const energyOnly = [
        ['Home electricity 1', ELEC],
        ['Home electricity 2', ELEC_2],
      ];
      for (const shid of [undefined, 'same']) {
        const resources = [
          resource(ELEC, ENERGY, shid),
          resource(ELEC_2, ENERGY, shid),
          resource(ELEC_COST, COST, shid),
        ];
        expect(await list(resources), String(shid)).toEqual(energyOnly);
      }
    });

    it('lists a resource once when it is repeated', async () => {
      const resources = [resource(ELEC, ENERGY), resource(ELEC, ENERGY), resource(ELEC_COST, COST)];
      expect(await list(resources)).toEqual([['Home electricity', `${ELEC}.${ELEC_COST}`]]);
    });
  });

  it('signs in once and reuses the session across requests', async () => {
    const { fake, factory, sessions } = setup();
    const again = factory.create(new SourceCredentials('glowmarkt', USERNAME, PASSWORD), {
      fetch: fake.fetch,
      logger: createLogger({ level: 'silent' }),
    });
    await again.listMeters();
    await again.listMeters();
    expect(fake.state.calls.filter((c) => c.path === 'auth')).toHaveLength(1);
    expect(sessions.size).toBe(1);
  });

  it('signs in again once when Glowmarkt rejects a cached token', async () => {
    const { fake, provider } = setup();
    await provider.listMeters();
    fake.state.revoke = 1;
    await provider.listMeters();
    expect(fake.state.calls.filter((c) => c.path === 'auth')).toHaveLength(2);
  });

  it("doesn't blame the password when a fresh token is rejected too", async () => {
    const { fake, provider } = setup();
    fake.state.revoke = 5;
    const error: unknown = await provider.listMeters().catch((e: unknown) => e);
    expect(isProviderError(error, 'upstream')).toBe(true);
    fake.state.revoke = 5;
    const stale: unknown = await provider.getDataStatus(ELEC).catch((e: unknown) => e);
    expect(isProviderError(stale, 'not_found')).toBe(true);
  });

  it('treats an unexpected response shape as upstream trouble', async () => {
    const { fake, provider } = setup();
    fake.state.entities = { not: 'a list' };
    const error: unknown = await provider.listMeters().catch((e: unknown) => e);
    expect(isProviderError(error, 'upstream')).toBe(true);
  });

  it('never logs the password or username', async () => {
    const { fake, provider, lines } = setup();
    fake.state.down = true;
    await provider.listMeters().catch(() => undefined);
    const log = lines.join('\n');
    expect(log).not.toContain(PASSWORD);
    expect(log).not.toContain(USERNAME);
  });
});

describe('meter ids', () => {
  it('round-trips and refuses anything that is not resource ids', () => {
    expect(decodeMeterId(encodeMeterId(ELEC, ELEC_COST))).toEqual({
      energyId: ELEC,
      costId: ELEC_COST,
    });
    expect(decodeMeterId(GAS)).toEqual({ energyId: GAS });
    for (const bad of ['', '../auth', `${GAS}.x`, `${GAS}.${GAS}.${GAS}`, 'https://evil']) {
      expect(() => decodeMeterId(bad), bad).toThrow();
    }
  });
});

describe('GlowmarktSessions', () => {
  const creds = (password = PASSWORD) => new SourceCredentials('glowmarkt', USERNAME, password);

  it('shares one sign-in between concurrent calls', async () => {
    const sessions = new GlowmarktSessions();
    let signIns = 0;
    const signIn = async () => {
      signIns += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { token: 't', expiresAt: Date.now() + 86_400_000 };
    };
    const tokens = await Promise.all([1, 2, 3].map(() => sessions.get(creds(), signIn)));
    expect(tokens).toEqual(['t', 't', 't']);
    expect(signIns).toBe(1);
  });

  it('misses on a different password and expires entries', async () => {
    const clock = { now: 0 };
    const sessions = new GlowmarktSessions({ maxAgeMs: 1000, now: () => clock.now });
    let n = 0;
    const signIn = () => Promise.resolve({ token: `t${++n}`, expiresAt: 86_400_000 });
    expect(await sessions.get(creds(), signIn)).toBe('t1');
    expect(await sessions.get(creds('other'), signIn)).toBe('t2');
    expect(await sessions.get(creds(), signIn)).toBe('t1');
    clock.now = 1001;
    expect(await sessions.get(creds(), signIn)).toBe('t3');
  });

  it("doesn't keep a token that is about to expire, and stays bounded", async () => {
    const sessions = new GlowmarktSessions({ maxEntries: 2 });
    await sessions.get(creds(), () => Promise.resolve({ token: 'x', expiresAt: Date.now() }));
    expect(sessions.size).toBe(0);
    for (const password of ['a', 'b', 'c']) {
      await sessions.get(creds(password), () =>
        Promise.resolve({ token: password, expiresAt: Date.now() + 86_400_000 }),
      );
    }
    expect(sessions.size).toBe(2);
    expect(JSON.stringify(sessions)).toBe('"[GlowmarktSessions]"');
  });

  it("doesn't cache a failed sign-in", async () => {
    const sessions = new GlowmarktSessions();
    await expect(sessions.get(creds(), () => Promise.reject(new Error('no')))).rejects.toThrow();
    expect(
      await sessions.get(creds(), () =>
        Promise.resolve({ token: 'ok', expiresAt: Date.now() + 86_400_000 }),
      ),
    ).toBe('ok');
  });
});

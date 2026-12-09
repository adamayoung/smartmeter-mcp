import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { UsedTokens } from '../../src/oauth/replay.js';
import { TokenSealer } from '../../src/oauth/sealer.js';

const key = randomBytes(32);

describe('TokenSealer', () => {
  it('round-trips a payload without exposing it', () => {
    const sealer = new TokenSealer(key);
    const token = sealer.seal('access', { pwd: 'abcd-efgh-ijkl-mnop', exp: 1 });
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(token).not.toContain('abcd');
    expect(Buffer.from(token, 'base64url').toString('latin1')).not.toContain('abcd-efgh');
    expect(sealer.open('access', token)).toEqual({ pwd: 'abcd-efgh-ijkl-mnop', exp: 1 });
  });

  it('uses a fresh IV for every token', () => {
    const sealer = new TokenSealer(key);
    expect(sealer.seal('code', { a: 1 })).not.toBe(sealer.seal('code', { a: 1 }));
  });

  it('refuses a token of another kind', () => {
    const sealer = new TokenSealer(key);
    const refresh = sealer.seal('refresh', { a: 1 });
    expect(sealer.open('access', refresh)).toBeUndefined();
  });

  it('refuses tampered, foreign-key and junk tokens', () => {
    const sealer = new TokenSealer(key);
    const token = sealer.seal('access', { a: 1 });
    const raw = Buffer.from(token, 'base64url');
    raw[raw.length - 1] = (raw.at(-1) ?? 0) ^ 1;
    expect(sealer.open('access', raw.toString('base64url'))).toBeUndefined();
    expect(new TokenSealer(randomBytes(32)).open('access', token)).toBeUndefined();
    for (const junk of ['', 'abc', 'not a token!', 'A'.repeat(9000)]) {
      expect(sealer.open('access', junk)).toBeUndefined();
    }
  });

  it('rejects keys that are not 32 bytes and never prints the key', () => {
    expect(() => new TokenSealer(randomBytes(16))).toThrow();
    const sealer = new TokenSealer(key);
    expect(JSON.stringify({ sealer })).not.toContain(key.toString('base64'));
    expect(inspect(sealer)).not.toContain(key.toString('hex'));
  });
});

describe('UsedTokens', () => {
  it('lets each id through once until it expires', () => {
    let now = 1_000;
    const used = new UsedTokens({ now: () => now });
    expect(used.consume('a', 2_000)).toBe(true);
    expect(used.consume('a', 2_000)).toBe(false);
    now = 2_001;
    expect(used.consume('a', 3_000)).toBe(true);
  });

  it('stays bounded', () => {
    const used = new UsedTokens({ maxEntries: 3, now: () => 0 });
    for (const id of ['a', 'b', 'c', 'd']) expect(used.consume(id, 10)).toBe(true);
    // 'a' was evicted to make room.
    expect(used.consume('a', 10)).toBe(true);
    expect(used.consume('d', 10)).toBe(false);
  });
});

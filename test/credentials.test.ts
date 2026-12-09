import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { parseBasicAuthorization, SourceCredentials } from '../src/auth/credentials.js';

const basic = (raw: string) => `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`;

describe('parseBasicAuthorization', () => {
  it('parses a username and password', () => {
    expect(parseBasicAuthorization(basic('me@example.com:secret pass'))).toEqual({
      ok: true,
      username: 'me@example.com',
      password: 'secret pass',
    });
  });

  it('accepts the scheme in any case and splits at the first colon', () => {
    const header = basic('me@example.com:pa:ss').replace('Basic', 'bAsIc');
    const result = parseBasicAuthorization(header);
    expect(result.ok && result.password).toBe('pa:ss');
  });

  it.each([undefined, '', '   '])('reports %j as missing', (header) => {
    expect(parseBasicAuthorization(header)).toEqual({ ok: false, reason: 'missing' });
  });

  it.each([
    'Bearer abc',
    'Basic',
    'Basic not*base64',
    'Basic abc', // bad padding
    basic('no-colon'),
    basic(':password-only'),
    basic('me@example.com:'),
  ])('reports %j as malformed', (header) => {
    expect(parseBasicAuthorization(header)).toEqual({ ok: false, reason: 'malformed' });
  });
});

describe('SourceCredentials', () => {
  const creds = new SourceCredentials('glowmarkt', 'Me@Example.com', 'super-secret-pass');

  it('redacts the username and password in JSON, inspect and string form', () => {
    for (const text of [JSON.stringify(creds), inspect(creds), `${creds.toString()}`]) {
      expect(text).not.toContain('super-secret-pass');
      expect(text).not.toContain('Me@Example.com');
      expect(text).toContain('glowmarkt');
    }
    expect(JSON.stringify({ nested: { creds } })).not.toContain('super-secret');
  });

  it('has a lower-cased source:username account key', () => {
    expect(creds.accountKey).toBe('glowmarkt:me@example.com');
  });

  it('is immutable', () => {
    expect(Object.isFrozen(creds)).toBe(true);
  });

  it('rejects empty parts', () => {
    expect(() => new SourceCredentials('glowmarkt', '', 'x')).toThrow();
    expect(() => new SourceCredentials('glowmarkt', 'x', '')).toThrow();
  });
});

import { describe, expect, it } from 'vitest';
import { networkOf, stripPort } from '../src/auth/middleware.js';

describe('stripPort', () => {
  it('drops the port from IPv4 and bracketed IPv6 addresses', () => {
    expect(stripPort('203.0.113.7:50123')).toBe('203.0.113.7');
    expect(stripPort('[2001:db8::1]:443')).toBe('2001:db8::1');
    expect(stripPort('[2001:db8::1]')).toBe('2001:db8::1');
  });

  it('leaves plain addresses alone', () => {
    expect(stripPort('203.0.113.7')).toBe('203.0.113.7');
    expect(stripPort('2001:db8::1')).toBe('2001:db8::1');
    expect(stripPort('::ffff:127.0.0.1')).toBe('::ffff:127.0.0.1');
    expect(stripPort('unknown')).toBe('unknown');
  });
});

describe('networkOf', () => {
  it('groups IPv6 addresses by /56, however they are written', () => {
    expect(networkOf('2001:db8:1:2ff::1')).toBe('2001:db8:1:200::/56');
    expect(networkOf('2001:0DB8:0001:0200:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:200::/56');
    expect(networkOf('2001:db8:1:300::1')).toBe('2001:db8:1:300::/56');
    expect(networkOf('2001:db8::1')).toBe('2001:db8:0:0::/56');
    expect(networkOf('::1')).toBe('0:0:0:0::/56');
    expect(networkOf('fe80::1%eth0')).toBe('fe80:0:0:0::/56');
  });

  it('keeps IPv4 callers apart, including IPv4-mapped ones', () => {
    expect(networkOf('203.0.113.7')).toBe('203.0.113.7');
    expect(networkOf('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(networkOf('::ffff:cb00:7108')).toBe('203.0.113.8');
    expect(networkOf('unknown')).toBe('unknown');
  });
});

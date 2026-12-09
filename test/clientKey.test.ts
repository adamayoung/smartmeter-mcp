import { describe, expect, it } from 'vitest';
import { stripPort } from '../src/auth/middleware.js';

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

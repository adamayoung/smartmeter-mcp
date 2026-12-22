import { describe, expect, it } from 'vitest';
import { FailedAuthLimiter } from '../src/auth/rateLimiter.js';

function limiter(limit = 3, windowMs = 1_000, maxEntries?: number) {
  let now = 0;
  const instance = new FailedAuthLimiter({
    limit,
    windowMs,
    now: () => now,
    ...(maxEntries === undefined ? {} : { maxEntries }),
  });
  return { instance, advance: (ms: number) => (now += ms) };
}

describe('FailedAuthLimiter', () => {
  it('blocks a key once it reaches the limit, until the window ends', () => {
    const { instance, advance } = limiter();
    instance.recordFailure('a');
    instance.recordFailure('a');
    expect(instance.retryAfterMs('a')).toBe(0);
    instance.recordFailure('a');
    expect(instance.retryAfterMs('a')).toBe(1_000);
    advance(400);
    expect(instance.retryAfterMs('a')).toBe(600);
    advance(600);
    expect(instance.retryAfterMs('a')).toBe(0);
  });

  it('counts checks in progress towards the limit', () => {
    const { instance } = limiter(2);
    instance.recordFailure('a');
    const first = instance.begin('a');
    expect(first).toHaveProperty('release');
    expect(instance.begin('a')).toEqual({ retryAfterMs: 1_000 });
    expect(instance.begin('b')).toHaveProperty('release');
    // The check passed: its slot is free again, and releasing twice frees it only once.
    if ('release' in first) {
      first.release();
      first.release();
    }
    expect(instance.begin('a')).toHaveProperty('release');
    expect(instance.begin('a')).toHaveProperty('retryAfterMs');
  });

  it('shares a slot between requests with the same guess until the last one ends', () => {
    const { instance } = limiter(1);
    const one = instance.begin('a', 'x');
    const two = instance.begin('a', 'x');
    expect(two).toHaveProperty('release');
    if ('release' in one) one.release();
    expect(instance.begin('a', 'y')).toHaveProperty('retryAfterMs');
    if ('release' in two) two.release();
    expect(instance.begin('a', 'y')).toHaveProperty('release');
  });

  it('tracks keys independently', () => {
    const { instance } = limiter(1);
    instance.recordFailure('a');
    expect(instance.retryAfterMs('a')).toBeGreaterThan(0);
    expect(instance.retryAfterMs('b')).toBe(0);
  });

  it('stays bounded in size', () => {
    const { instance } = limiter(1, 1_000, 2);
    instance.recordFailure('a');
    instance.recordFailure('b');
    instance.recordFailure('c');
    expect(instance.retryAfterMs('a')).toBe(0); // oldest evicted
    expect(instance.retryAfterMs('c')).toBeGreaterThan(0);
  });
});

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

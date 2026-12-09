import { describe, expect, it } from 'vitest';
import { callRefusalMessage, ToolCallLimiter } from '../src/auth/callLimiter.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function limiter(perMinute = 3) {
  const clock = { now: 0 };
  const instance = new ToolCallLimiter({
    windows: [
      { limit: perMinute, windowMs: MINUTE },
      { limit: perMinute * 2, windowMs: HOUR },
    ],
    now: () => clock.now,
  });
  return { instance, clock };
}

describe('ToolCallLimiter', () => {
  it('allows calls up to the limit, then refuses until the window ends', () => {
    const { instance, clock } = limiter();
    for (let i = 0; i < 3; i++) expect(instance.take('glowmarkt:me@example.com')).toBeUndefined();
    clock.now = 20_000;
    expect(instance.take('glowmarkt:me@example.com')).toEqual({
      limit: 3,
      windowMs: MINUTE,
      retryAfterMs: 40_000,
    });
    clock.now = MINUTE;
    expect(instance.take('glowmarkt:me@example.com')).toBeUndefined();
  });

  it('applies the longer window too, and does not count refused calls', () => {
    const { instance, clock } = limiter();
    for (let minute = 0; minute < 2; minute++) {
      clock.now = minute * MINUTE;
      for (let i = 0; i < 3; i++) expect(instance.take('a')).toBeUndefined();
      expect(instance.take('a')).toBeDefined();
    }
    clock.now = 2 * MINUTE;
    expect(instance.take('a')).toMatchObject({ limit: 6, windowMs: HOUR });
  });

  it('keeps accounts apart, ignoring case', () => {
    const { instance } = limiter(1);
    expect(instance.take('glowmarkt:me@example.com')).toBeUndefined();
    expect(instance.take('GLOWMARKT:ME@example.com')).toBeDefined();
    expect(instance.take('glowmarkt:you@example.com')).toBeUndefined();
  });

  it('explains the refusal without blaming the user', () => {
    const text = callRefusalMessage('list_meters', {
      limit: 120,
      windowMs: MINUTE,
      retryAfterMs: 1500,
    });
    expect(text).toContain('120 tool calls per minute');
    expect(text).toContain('Try again in 2 seconds');
  });
});

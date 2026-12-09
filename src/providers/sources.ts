/**
 * A source id names one energy data provider, e.g. `glowmarkt`. Which ids exist is decided by
 * the provider registry (`registry.ts`); this only fixes their shape, so config and auth can
 * check ids without importing provider code.
 */
export type SourceId = string;

export const DEFAULT_SOURCE: SourceId = 'glowmarkt';

const SOURCE_ID = /^[a-z][a-z0-9-]{1,31}$/;

export function isSourceId(value: unknown): value is SourceId {
  return typeof value === 'string' && SOURCE_ID.test(value);
}

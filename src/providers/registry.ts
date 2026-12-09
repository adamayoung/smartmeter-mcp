import { isSourceId, type SourceId } from './sources.js';
import type { ProviderFactory } from './types.js';

/** The providers this server offers, keyed by source id. Tools never see this; they get one. */
export class ProviderRegistry {
  readonly #factories: ReadonlyMap<SourceId, ProviderFactory>;

  constructor(factories: readonly ProviderFactory[]) {
    if (factories.length === 0) throw new Error('At least one provider is required');
    const map = new Map<SourceId, ProviderFactory>();
    for (const factory of factories) {
      if (map.has(factory.source)) throw new Error(`Duplicate provider: ${factory.source}`);
      map.set(factory.source, factory);
    }
    this.#factories = map;
  }

  /** The factory for `source`, or undefined for anything not registered (including junk). */
  get(source: unknown): ProviderFactory | undefined {
    return isSourceId(source) ? this.#factories.get(source) : undefined;
  }

  get all(): readonly ProviderFactory[] {
    return [...this.#factories.values()];
  }
}

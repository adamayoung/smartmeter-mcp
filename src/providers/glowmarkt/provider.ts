import { z } from 'zod';
import type { SourceId } from '../sources.js';
import {
  type DataStatus,
  type EnergyProvider,
  type Fuel,
  type Meter,
  ProviderError,
  type ProviderFactory,
  type ReadingSeries,
  type Tariff,
} from '../types.js';
import { BRIGHT_APPLICATION_ID, GlowmarktClient } from './client.js';
import { GlowmarktSessions } from './sessions.js';

const RESOURCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VirtualEntities = z.array(z.object({ veId: z.string(), name: z.string().optional() }));
const VirtualEntityResources = z.object({
  veId: z.string(),
  name: z.string().optional(),
  resources: z.array(
    z.object({
      resourceId: z.string(),
      name: z.string().optional(),
      classifier: z.string().optional(),
    }),
  ),
});

/** Glowmarkt classifiers for the resources we expose, by fuel. */
const CLASSIFIERS: Record<Fuel, { energy: string; cost: string }> = {
  electricity: { energy: 'electricity.consumption', cost: 'electricity.consumption.cost' },
  gas: { energy: 'gas.consumption', cost: 'gas.consumption.cost' },
};

/**
 * A meter id packs the Glowmarkt consumption resource id and, when there is one, the matching
 * cost resource id: `<energyId>` or `<energyId>.<costId>`. Opaque to tools and the model.
 */
export function encodeMeterId(energyId: string, costId?: string): string {
  return costId === undefined ? energyId : `${energyId}.${costId}`;
}

export function decodeMeterId(meterId: string): { energyId: string; costId?: string } {
  const [energyId, costId, extra] = meterId.split('.');
  if (
    energyId === undefined ||
    !RESOURCE_ID.test(energyId) ||
    (costId !== undefined && !RESOURCE_ID.test(costId)) ||
    extra !== undefined
  ) {
    throw new ProviderError('not_found', 'That meterId is not valid.');
  }
  return costId === undefined ? { energyId } : { energyId, costId };
}

export interface GlowmarktFactoryOptions {
  applicationId?: string;
  sessions?: GlowmarktSessions;
}

export function glowmarktFactory(options: GlowmarktFactoryOptions = {}): ProviderFactory {
  const applicationId = options.applicationId ?? BRIGHT_APPLICATION_ID;
  const sessions = options.sessions ?? new GlowmarktSessions();
  return {
    source: 'glowmarkt',
    displayName: 'Bright (Glowmarkt)',
    loginForm: {
      intro:
        'Sign in with the email and password you use for the Bright app (Hildebrand Glowmarkt).',
      usernameLabel: 'Bright email',
      usernameType: 'email',
      passwordLabel: 'Bright password',
    },
    create: (credentials, deps) =>
      new GlowmarktProvider(new GlowmarktClient({ credentials, applicationId, sessions, ...deps })),
  };
}

/** The Glowmarkt (Bright) implementation of `EnergyProvider`. */
export class GlowmarktProvider implements EnergyProvider {
  readonly source: SourceId = 'glowmarkt';
  readonly #client: GlowmarktClient;

  constructor(client: GlowmarktClient) {
    this.#client = client;
  }

  async verifyCredentials(): Promise<void> {
    await this.#client.signIn();
  }

  async listMeters(): Promise<Meter[]> {
    const entities = VirtualEntities.safeParse(await this.#client.get('virtualentity'));
    if (!entities.success) {
      throw new ProviderError('upstream', 'Glowmarkt returned an unexpected list of entities');
    }

    const meters: Meter[] = [];
    for (const entity of entities.data) {
      if (!RESOURCE_ID.test(entity.veId)) continue;
      const parsed = VirtualEntityResources.safeParse(
        await this.#client.get(`virtualentity/${entity.veId}/resources`),
      );
      if (!parsed.success) {
        throw new ProviderError('upstream', 'Glowmarkt returned an unexpected list of resources');
      }
      const { resources } = parsed.data;
      const byClassifier = new Map(
        resources
          .filter((resource) => RESOURCE_ID.test(resource.resourceId))
          .map((resource) => [resource.classifier, resource.resourceId]),
      );
      for (const fuel of ['electricity', 'gas'] as const) {
        const energyId = byClassifier.get(CLASSIFIERS[fuel].energy);
        if (energyId === undefined) continue;
        const costId = byClassifier.get(CLASSIFIERS[fuel].cost);
        const site = parsed.data.name ?? entity.name;
        meters.push({
          meterId: encodeMeterId(energyId, costId),
          fuel,
          name: site === undefined || site === '' ? capitalise(fuel) : `${site} ${fuel}`,
          units: { energy: 'kWh', cost: 'pence' },
          metrics: costId === undefined ? ['energy'] : ['energy', 'cost'],
          // Cumulative register reads need a Glow IHD/CAD; phase 2 detects that per meter.
          capabilities: { meterReads: false, tariffHistory: true },
        });
      }
    }
    return meters;
  }

  getReadings(meterId: string): Promise<ReadingSeries> {
    decodeMeterId(meterId);
    return Promise.reject(notYet());
  }

  getDataStatus(meterId: string): Promise<DataStatus> {
    decodeMeterId(meterId);
    return Promise.reject(notYet());
  }

  getTariff(meterId: string): Promise<Tariff[]> {
    decodeMeterId(meterId);
    return Promise.reject(notYet());
  }
}

function notYet(): ProviderError {
  return new ProviderError('not_supported', 'This is not available from this server yet.');
}

function capitalise(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

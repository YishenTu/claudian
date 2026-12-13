import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ProviderId } from '@/core/providers/types';
import { settleFailures, tryPublish } from '@/utils/error';

interface AgentSkillResourceConsumer {
  invalidateProviderResources(providerIds: ProviderId[], generation: number): void;
}

/**
 * Publishes Vault skill changes to every skill-consuming provider. The new
 * generation reaches open chat views synchronously; initialized provider
 * workspaces refresh afterward, and lazy ones are never initialized for it.
 */
export class AgentSkillResources {
  private generation = 0;

  constructor(private readonly getConsumers: () => readonly AgentSkillResourceConsumer[]) {}

  getGeneration(): number {
    return this.generation;
  }

  async notifyChanged(): Promise<void> {
    const providerIds = ProviderWorkspaceRegistry.getAgentSkillProviderIds();
    const generation = ++this.generation;

    const errors: unknown[] = [];
    for (const consumer of this.getConsumers()) {
      tryPublish(errors, () => consumer.invalidateProviderResources(providerIds, generation));
    }

    errors.push(...await settleFailures(providerIds.map(async providerId => {
      await ProviderWorkspaceRegistry.getIfInitialized(providerId)?.onAgentSkillsChanged?.();
    })));
    if (errors.length) throw new AggregateError(errors, 'Skill refresh failed.');
  }
}

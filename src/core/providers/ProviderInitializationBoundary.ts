/**
 * Lazy, memoized initialization boundary for provider workspace services.
 *
 * Providers are initialized only on first use. Each provider owns a single
 * initialization promise so concurrent callers cannot repeat work.
 */

import type { ProviderHost } from './ProviderHost';
import type {
  ProviderId,
  ProviderWorkspaceRegistration,
  ProviderWorkspaceServices,
} from './types';

type WorkspaceState =
  | { phase: 'initializing'; promise: Promise<ProviderWorkspaceServices> }
  | { phase: 'ready'; services: ProviderWorkspaceServices };

export class ProviderInitializationBoundary {
  private registrations: Partial<Record<ProviderId, ProviderWorkspaceRegistration>> = {};
  private workspaces = new Map<ProviderId, WorkspaceState>();
  private owner: ProviderHost | null = null;

  register(
    providerId: ProviderId,
    registration: ProviderWorkspaceRegistration,
  ): void {
    this.registrations[providerId] = registration;
  }

  providesSessionArchive(providerId: ProviderId): boolean {
    return this.registrations[providerId]?.providesSessionArchive === true;
  }

  providesAccountUsage(providerId: ProviderId): boolean {
    return this.registrations[providerId]?.providesAccountUsage === true;
  }

  getAgentSkillProviderIds(): ProviderId[] {
    return Object.entries(this.registrations)
      .filter(([, registration]) => registration?.consumesAgentSkills)
      .map(([providerId]) => providerId);
  }

  async ensureInitialized(
    plugin: ProviderHost,
    providerId: ProviderId,
  ): Promise<ProviderWorkspaceServices> {
    if (this.owner && this.owner !== plugin) {
      throw new Error('Provider workspace host differs from the active owner. Dispose it before replacing the host.');
    }
    this.owner = plugin;
    const existing = this.workspaces.get(providerId);
    if (existing) return existing.phase === 'initializing' ? existing.promise : existing.services;

    const workspaces = this.workspaces;
    const promise = this.#initialize(plugin, providerId, workspaces);
    const attempt: WorkspaceState = { phase: 'initializing', promise };
    workspaces.set(providerId, attempt);
    try {
      return await promise;
    } finally {
      if (workspaces.get(providerId) === attempt) workspaces.delete(providerId);
    }
  }

  getIfInitialized(providerId: ProviderId): ProviderWorkspaceServices | null {
    const state = this.workspaces.get(providerId);
    return state?.phase === 'ready' ? state.services : null;
  }

  async disposeInitialized(): Promise<void> {
    const workspaces = this.workspaces;
    this.workspaces = new Map();
    this.owner = null;
    await Promise.allSettled([...workspaces.values()].map(async state => {
      if (state.phase === 'ready') await state.services.dispose?.();
    }));
  }

  async #initialize(
    plugin: ProviderHost,
    providerId: ProviderId,
    workspaces: Map<ProviderId, WorkspaceState>,
  ): Promise<ProviderWorkspaceServices> {
    const services = await plugin.runProviderExecutionTransition([providerId], async transitionScope => {
      const registration = this.registrations[providerId];
      if (!registration) throw new Error(`Provider workspace "${providerId}" is not registered.`);

      const initialized = await registration.initialize({ plugin, transitionScope });
      if (workspaces === this.workspaces) {
        workspaces.set(providerId, { phase: 'ready', services: initialized });
      } else {
        try { await initialized.dispose?.(); } catch { /* Best effort, as in disposeInitialized. */ }
      }
      return initialized;
    });
    // Disposal can also happen while the transition is releasing its hooks.
    if (workspaces !== this.workspaces) throw new Error(`Provider workspace "${providerId}" initialization was superseded.`);
    return services;
  }
}

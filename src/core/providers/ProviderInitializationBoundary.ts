/**
 * Lazy, memoized initialization boundary for provider workspace services.
 *
 * Providers are initialized only on first use. Each provider owns a single
 * initialization promise so concurrent callers cannot repeat work.
 */

import type { ProviderExecutionTransitionScope } from '../execution';
import type { ProviderHost } from './ProviderHost';
import type {
  ProviderId,
  ProviderWorkspaceInitContext,
  ProviderWorkspaceRegistration,
  ProviderWorkspaceServices,
} from './types';

type WorkspaceState =
  | { phase: 'initializing'; promise: Promise<void> }
  | { phase: 'ready'; services: ProviderWorkspaceServices };

export class ProviderInitializationBoundary {
  private registrations: Partial<Record<ProviderId, ProviderWorkspaceRegistration>> = {};
  private workspaces = new Map<ProviderId, WorkspaceState>();
  private owner: ProviderHost | null = null;

  setServices(
    providerId: ProviderId,
    services: ProviderWorkspaceServices | undefined,
  ): void {
    if (services) this.workspaces.set(providerId, { phase: 'ready', services });
    else this.workspaces.delete(providerId);
  }

  register(
    providerId: ProviderId,
    registration: ProviderWorkspaceRegistration,
  ): void {
    this.registrations[providerId] = registration;
  }

  providesSessionArchive(providerId: ProviderId): boolean {
    return this.registrations[providerId]?.providesSessionArchive === true;
  }

  getAgentSkillProviderIds(): ProviderId[] {
    return Object.entries(this.registrations)
      .filter(([, registration]) => registration?.consumesAgentSkills)
      .map(([providerId]) => providerId);
  }

  async ensureInitialized(
    plugin: ProviderHost,
    providerId: ProviderId,
    _reason: string,
  ): Promise<void> {
    if (this.owner && this.owner !== plugin) {
      throw new Error('Provider workspace host differs from the active owner. Dispose it before replacing the host.');
    }
    this.owner = plugin;
    const existing = this.workspaces.get(providerId);
    if (existing) return existing.phase === 'initializing' ? existing.promise : undefined;

    const workspaces = this.workspaces;
    const promise = plugin.runProviderExecutionTransition(
      [providerId],
      (transitionScope) => this.#runInitialize(
        plugin,
        providerId,
        workspaces,
        transitionScope,
      ),
    );
    const attempt: WorkspaceState = { phase: 'initializing', promise };
    workspaces.set(providerId, attempt);
    try {
      await promise;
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

  async #runInitialize(
    plugin: ProviderHost,
    providerId: ProviderId,
    workspaces: Map<ProviderId, WorkspaceState>,
    transitionScope: ProviderExecutionTransitionScope,
  ): Promise<void> {
    const registration = this.registrations[providerId];
    if (!registration) {
      throw new Error(`Provider workspace "${providerId}" is not registered.`);
    }

    const context: ProviderWorkspaceInitContext = {
      plugin,
      transitionScope,
    };

    const services = await registration.initialize(context);
    if (workspaces !== this.workspaces) {
      if (typeof services.dispose === 'function') {
        await Promise.resolve()
          .then(() => services.dispose?.())
          .catch(() => undefined);
      }
      return;
    }

    workspaces.set(providerId, { phase: 'ready', services });
  }
}

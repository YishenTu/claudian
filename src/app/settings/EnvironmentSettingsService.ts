import type { ProviderExecutionLifecycleRegistry } from '@/core/execution';
import {
  type EnvironmentScopeUpdate,
  getEnvironmentVariablesForScope,
  getRuntimeEnvironmentText,
  setEnvironmentVariablesForScope,
} from '@/core/providers/providerEnvironment';
import type { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { ProviderId } from '@/core/providers/types';
import type { ClaudianSettings } from '@/core/types';
import { type EnvironmentScope, SettingsPostCommitError } from '@/core/types/settings';
import { SerialQueue } from '@/utils/SerialQueue';

import type { RuntimeSettingsCoordinator } from './RuntimeSettingsCoordinator';
import type { SettingsMutation } from './SettingsCoordinator';

export interface EnvironmentSettingsServiceDeps {
  getSettings(): Readonly<ClaudianSettings>;
  readonly runtimeSettings: Pick<RuntimeSettingsCoordinator, 'commit'>;
  readonly executionLifecycle: Pick<ProviderExecutionLifecycleRegistry, 'runTransition'>;
  readonly providers: Pick<typeof ProviderRegistry, 'getRegisteredProviderIds' | 'resolveSettingsProviderId'>;
  readonly providerSettings: Pick<typeof ProviderSettingsCoordinator, 'handleEnvironmentChange'>;
  /** Publishes applied environment changes to provider command caches and chat options. */
  onEnvironmentApplied(providerIds: ProviderId[]): Promise<void>;
}

/**
 * Applies environment and provider runtime settings. Each change quiesces the
 * affected providers, commits settings with their runtime fingerprints, and
 * only then publishes the change; updates are serialized in submission order.
 */
export class EnvironmentSettingsService {
  private readonly updates = new SerialQueue();

  constructor(private readonly deps: EnvironmentSettingsServiceDeps) {}

  /**
   * Returns shared and provider environment text from the current committed
   * settings, read on each call.
   */
  getActiveEnvironmentVariables(
    providerId: ProviderId = this.deps.providers.resolveSettingsProviderId(this.deps.getSettings()),
  ): string {
    return getRuntimeEnvironmentText(this.deps.getSettings(), providerId);
  }

  getEnvironmentVariablesForScope(scope: EnvironmentScope): string {
    return getEnvironmentVariablesForScope(this.deps.getSettings(), scope);
  }

  /**
   * Applies and persists scoped environment changes through the serialized
   * provider transition.
   */
  applyEnvironmentVariables(scope: EnvironmentScope, envText: string): Promise<EnvironmentScope[]> {
    return this.applyEnvironmentVariablesBatch([{ scope, envText }]);
  }

  applyEnvironmentVariablesBatch(updates: readonly EnvironmentScopeUpdate[]): Promise<EnvironmentScope[]> {
    const queuedUpdates = updates.map(update => ({ ...update }));
    return this.updates.run(() => this.#applyEnvironmentVariablesBatchNow(queuedUpdates));
  }

  async applyProviderRuntimeSettings(
    providerIds: ProviderId[],
    mutation: SettingsMutation<ClaudianSettings>,
    onApplied?: () => void | Promise<void>,
  ): Promise<void> {
    await this.#commitInTransition(
      [...new Set(providerIds)], mutation, 'Provider runtime settings change recovery failed.', onApplied,
    );
  }

  async #applyEnvironmentVariablesBatchNow(updates: readonly EnvironmentScopeUpdate[]): Promise<EnvironmentScope[]> {
    const nextEnvironmentByScope = new Map<EnvironmentScope, string>();
    for (const update of updates) {
      nextEnvironmentByScope.set(update.scope, update.envText);
    }

    let changedScopes = this.#getChangedScopes(this.deps.getSettings(), nextEnvironmentByScope);
    if (!changedScopes.length) return [];
    const providersToQuiesce = this.#getAffectedProviders(changedScopes);
    let affectedProviderIds: ProviderId[] = [];
    await this.#commitInTransition(
      providersToQuiesce,
      (settings) => {
        changedScopes = this.#getChangedScopes(settings, nextEnvironmentByScope);
        for (const [scope, envText] of nextEnvironmentByScope) {
          setEnvironmentVariablesForScope(settings, scope, envText);
        }
        affectedProviderIds = this.#getAffectedProviders(changedScopes);
        this.deps.providerSettings.handleEnvironmentChange(settings, affectedProviderIds);
      },
      'Environment change recovery failed.',
      () => {
        if (affectedProviderIds.length) return this.deps.onEnvironmentApplied(affectedProviderIds);
      },
    );
    return changedScopes;
  }

  /** Transition cleanup can fail after the settings owner has already published the new value. */
  async #commitInTransition(
    providerIds: ProviderId[],
    mutation: SettingsMutation<ClaudianSettings>,
    failureMessage: string,
    onApplied?: () => void | Promise<void>,
  ): Promise<void> {
    let committed = false;
    try {
      await this.deps.executionLifecycle.runTransition(providerIds, () => this.deps.runtimeSettings.commit(
        providerIds, mutation, {
          failureMessage,
          onSettingsCommitted: () => {
            committed = true;
            return onApplied?.();
          },
        },
      ));
    } catch (error) {
      if (!committed || error instanceof SettingsPostCommitError) throw error;
      throw new SettingsPostCommitError(error);
    }
  }

  #getChangedScopes(
    settings: Readonly<ClaudianSettings>,
    nextEnvironmentByScope: ReadonlyMap<EnvironmentScope, string>,
  ): EnvironmentScope[] {
    return [...nextEnvironmentByScope].flatMap(([scope, envText]) => (
      getEnvironmentVariablesForScope(settings, scope) === envText ? [] : [scope]
    ));
  }

  #getAffectedProviders(scopes: EnvironmentScope[]): ProviderId[] {
    const registeredProviderIds = new Set(this.deps.providers.getRegisteredProviderIds());
    const affectedProviderIds = new Set<ProviderId>();

    for (const scope of scopes) {
      if (scope === 'shared') {
        for (const providerId of registeredProviderIds) {
          affectedProviderIds.add(providerId);
        }
        continue;
      }

      const providerId = scope.slice('provider:'.length);
      if (registeredProviderIds.has(providerId)) {
        affectedProviderIds.add(providerId);
      }
    }

    return Array.from(affectedProviderIds);
  }
}

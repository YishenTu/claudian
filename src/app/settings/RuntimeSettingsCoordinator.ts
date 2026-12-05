import {
  cachedDefaultWSLDistro,
  invalidateWSLMachineFacts,
  settleDefaultWSLDistro,
} from '@/core/process/execution-target/ExecutionTargetResolver';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator, type SettingsReconciliationResult } from '@/core/providers/ProviderSettingsCoordinator';
import type { ProviderId } from '@/core/providers/types';
import type { ClaudianSettings } from '@/core/types';

import { type SettingsCoordinator, type SettingsMutation, SettingsPostCommitError } from './SettingsCoordinator';

interface RuntimeSettingsCoordinatorOptions {
  readonly settings: SettingsCoordinator<ClaudianSettings>;
  readonly getSettings: () => ClaudianSettings;
  readonly getVaultPath?: () => string | null;
}

/**
 * Commits provider runtime settings with their reconciled runtime fingerprints. A changed
 * fingerprint restarts the provider runtime; conversation bindings are never touched.
 */
export class RuntimeSettingsCoordinator {
  constructor(private readonly options: RuntimeSettingsCoordinatorOptions) {}

  /**
   * Never waits for wsl.exe: a provider whose target needs a default WSL distro that no lookup has found yet
   * is left untouched and reported in `deferredProviderIds`.
   */
  reconcile(
    providerIds: ProviderId[] = ProviderRegistry.getRegisteredProviderIds(),
    settings = this.options.getSettings(),
  ): SettingsReconciliationResult {
    return ProviderSettingsCoordinator.reconcileProviders(settings, providerIds, {
      vaultPath: this.options.getVaultPath?.(),
      resolveDefaultWSLDistro: cachedDefaultWSLDistro,
    });
  }

  /**
   * Commits the reconciliation `reconcile` deferred, for providers still enabled, once the default WSL distro is
   * known. Lookups run outside the settings queue; a provider whose settled answer was invalidated meanwhile waits
   * for another lookup.
   */
  async reconcileDeferred(providerIds: ProviderId[], isCancelled: () => boolean): Promise<void> {
    let pending = providerIds;
    while (pending.length > 0 && !isCancelled()) {
      const resolveDefaultWSLDistro = await settleDefaultWSLDistro();
      if (isCancelled()) return;
      await this.options.settings.mutateConditionally((settings) => {
        if (isCancelled()) return false;
        const { changed, deferredProviderIds } = ProviderSettingsCoordinator.reconcileProviders(
          settings,
          pending.filter(providerId => ProviderRegistry.isEnabled(providerId, settings)),
          { vaultPath: this.options.getVaultPath?.(), resolveDefaultWSLDistro },
        );
        pending = deferredProviderIds;
        return changed;
      });
    }
  }

  async commit(
    providerIds: ProviderId[],
    mutation: SettingsMutation<ClaudianSettings>,
    options: {
      failureMessage: string;
      onSettingsCommitted?: (
        reconciliation: SettingsReconciliationResult,
      ) => void | Promise<void>;
    },
  ): Promise<SettingsReconciliationResult> {
    let reconciliation: SettingsReconciliationResult = {
      changed: false,
      environmentChangedProviderIds: [],
      deferredProviderIds: [],
    };
    let settingsCommitted = false;
    const errors: unknown[] = [];

    try {
      await this.options.settings.mutate(async (settings) => {
        await mutation(settings);
        // A settings change is when the user acts on WSL, so WSL machine facts are read again.
        invalidateWSLMachineFacts();
        reconciliation = await this.#reconcileSettled(providerIds, settings);
      });
      settingsCommitted = true;
    } catch (error) {
      if (error instanceof SettingsPostCommitError) {
        settingsCommitted = true;
        errors.push(error.cause);
      } else {
        errors.push(error);
      }
    }

    if (settingsCommitted) {
      try {
        await options.onSettingsCommitted?.(reconciliation);
      } catch (error) {
        errors.push(error);
      }
    }

    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, options.failureMessage);
    }
    return reconciliation;
  }

  /** Waits for the default-distro lookup only when a provider needs it; a failed lookup means no distro. */
  async #reconcileSettled(
    providerIds: ProviderId[],
    settings: ClaudianSettings,
  ): Promise<SettingsReconciliationResult> {
    const immediate = this.reconcile(providerIds, settings);
    if (immediate.deferredProviderIds.length === 0) return immediate;
    // The transaction holds the settings queue, so no commit can invalidate the settled answer here.
    const settled = ProviderSettingsCoordinator.reconcileProviders(settings, immediate.deferredProviderIds, {
      vaultPath: this.options.getVaultPath?.(),
      resolveDefaultWSLDistro: await settleDefaultWSLDistro(),
    });
    return {
      changed: immediate.changed || settled.changed,
      environmentChangedProviderIds: [...immediate.environmentChangedProviderIds, ...settled.environmentChangedProviderIds],
      deferredProviderIds: [],
    };
  }
}

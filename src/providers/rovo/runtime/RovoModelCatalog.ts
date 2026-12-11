import { getInstallationKey } from '@/core/device/InstallationKey';
import { resolveExecutionTarget } from '@/core/process/execution-target/ExecutionTargetResolver';

import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import type { ProviderModelCatalogRefreshResult } from '../../../core/providers/types';
import type { RovoMetadataProbe } from '../app/RovoMetadataProbe';
import {
  decodeRovoConfig,
  type RovoCatalogSnapshot,
  type RovoProviderSettings,
  updateRovoConfig,
} from '../config';
import type { RovoModel } from '../models';
import { computeRovoRuntimeInputHash } from './RovoRuntimeEnvironment';

/** Live session reports and ACP metadata probes populate the Rovo model catalog. */
export class RovoModelCatalog {
  private disposed = false;
  private liveReport: { contextKey: string; models: RovoModel[]; defaultModelId: string | null } | null = null;

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly metadataProbe: Pick<RovoMetadataProbe, 'loadMetadata'>,
  ) {}

  async refresh(signal: AbortSignal): Promise<ProviderModelCatalogRefreshResult> {
    if (this.disposed || signal.aborted || !decodeRovoConfig(this.host.config, this.host.selection).enabled) {
      return { changed: false };
    }
    const contextKey = this.#getContextKey();
    const cached = this.liveReport;
    if (cached?.contextKey === contextKey) {
      return this.#persist(cached.models, cached.defaultModelId, contextKey, 'live', signal);
    }

    let models: RovoModel[];
    let defaultModelId: string | null;
    try {
      const metadata = await this.metadataProbe.loadMetadata(signal);
      models = metadata.models;
      defaultModelId = metadata.defaultModelId;
    } catch (error) {
      if (signal.aborted) return { changed: false };
      const message = error instanceof Error ? error.message : String(error);
      return {
        changed: false,
        diagnostics: `Could not discover Rovo models via \`rovo acp\`: ${message}`,
      };
    }

    if (signal.aborted) return { changed: false };
    const live = this.liveReport;
    if (live?.contextKey === contextKey) {
      return this.#persist(live.models, live.defaultModelId, contextKey, 'live', signal);
    }
    if (models.length === 0) {
      return { changed: false, diagnostics: 'Rovo reported no available models. Run `rovo auth status` to check sign-in.' };
    }
    return this.#persist(models, defaultModelId, contextKey, 'probe', signal);
  }

  mergeLiveModels(models: RovoModel[], defaultModelId: string | null): Promise<ProviderModelCatalogRefreshResult> {
    if (this.disposed || models.length === 0) return Promise.resolve({ changed: false });
    const contextKey = this.#getContextKey();
    this.liveReport = { contextKey, models, defaultModelId };
    return this.#persist(models, defaultModelId, contextKey, 'live');
  }

  dispose(): void {
    this.disposed = true;
  }

  async #persist(
    models: RovoModel[],
    defaultModelId: string | null,
    contextKey: string,
    source: 'live' | 'probe',
    signal?: AbortSignal,
  ): Promise<ProviderModelCatalogRefreshResult> {
    let result: ProviderModelCatalogRefreshResult = { changed: false };
    await this.host.updateConfig((config, selection) => {
      const current = decodeRovoConfig(config, selection);
      if (this.disposed || signal?.aborted || this.#contextKeyOf(current) !== contextKey) {
        return false;
      }
      if (source === 'probe' && this.liveReport?.contextKey === contextKey) return false;
      const previous = current.currentCatalog;
      const next: RovoCatalogSnapshot = {
        defaultModelId: defaultModelId ?? previous?.defaultModelId ?? null,
        models,
        refreshedAt: Date.now(),
      };
      const changed = JSON.stringify([previous?.defaultModelId, previous?.models]) !== JSON.stringify([next.defaultModelId, next.models]);
      if (!changed) return false;
      updateRovoConfig(config, selection, {
        catalogsByHost: { ...current.catalogsByHost, [getInstallationKey()]: next },
      });
      result = { changed: true };
      return true;
    });
    if (result.changed) this.host.notifyChatOptionsChanged();
    return result;
  }

  #getContextKey(): string {
    return this.#contextKeyOf(decodeRovoConfig(this.host.config, this.host.selection));
  }

  #contextKeyOf(settings: RovoProviderSettings): string {
    return computeRovoRuntimeInputHash(
      settings,
      this.host.environmentText,
      resolveExecutionTarget({ settings, hostVaultPath: this.host.workingDirectory }),
    );
  }
}

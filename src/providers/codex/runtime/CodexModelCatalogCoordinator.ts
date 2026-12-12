/** Provider-owned discovery and generation-fenced catalog publication. */

import { CatalogRefresh } from '@/core/providers/models/CatalogRefresh';
import { AsyncDisposal } from '@/utils/AsyncDisposal';
import { equalSerializedJSON } from '@/utils/plainData';

import { StartupProfiler } from '../../../core/performance/StartupProfiler';
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import type {
  ProviderTransitionOwnerContext
} from '../../../core/providers/types';
import { decodeCodexConfig, updateCodexConfig } from '../config';
import { CodexMetadataTransitionGate } from '../metadata/CodexMetadataTransitionGate';
import type { CodexDiscoveredModel } from '../models';
import {
  computeCodexCatalogFingerprint,
} from './CodexModelCatalogFingerprint';
import type {
  CodexModelDiscoveryServiceLike,
} from './CodexModelDiscoveryService';

export interface CodexCatalogResult {
  kind: 'completed' | 'skipped';
  models: CodexDiscoveredModel[];
  refreshed: boolean;
  diagnostics?: string;
}

/**
 * Codex's part of a catalog commit. It edits a private copy of the stored Codex
 * configuration and resolves to whether it changed it, or to null to reject the
 * commit, in which case nothing is written.
 */
export type CodexCatalogConfigUpdate = (config: Record<string, unknown>) => Promise<boolean | null>;

/**
 * Commits a Codex catalog update together with the application's normalization of
 * every provider's model selections, in one settings transaction. Resolves to null
 * when the update rejected the commit, else to whether normalization changed a selection.
 */
export type CodexModelCatalogCommit = (
  update: CodexCatalogConfigUpdate,
) => Promise<{ selectionChanged: boolean } | null>;

export class CodexModelCatalogCoordinator {
  private readonly refreshes = new CatalogRefresh<CodexCatalogResult>();
  private readonly disposal = new AsyncDisposal();
  // Superseded refreshes are no longer publishable, but quiescence still waits for them to exit.
  private readonly pendingRefreshes = new Set<Promise<CodexCatalogResult>>();

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly discovery: CodexModelDiscoveryServiceLike,
    private readonly commitCatalog: CodexModelCatalogCommit,
    private readonly transitionGate = new CodexMetadataTransitionGate(),
  ) {}

  getCachedCatalog(): CodexDiscoveredModel[] {
    return decodeCodexConfig(this.host.config).discoveredModels;
  }

  async refresh(context?: ProviderTransitionOwnerContext, signal?: AbortSignal): Promise<CodexCatalogResult> {
    if (
      context?.providerTransitionOwner !== true
      && this.transitionGate.isUnavailable()
      && !await this.transitionGate.waitUntilAvailable(signal)
    ) {
      return { kind: 'skipped', models: this.getCachedCatalog(), refreshed: false };
    }
    if (this.disposal.started || signal?.aborted || !decodeCodexConfig(this.host.config).enabled) {
      return { kind: 'skipped', models: this.getCachedCatalog(), refreshed: false };
    }
    return this.refreshes.run({ transitionOwner: context?.providerTransitionOwner === true }, async refreshSignal => {
      const pending = this.#runRefresh(refreshSignal, context);
      this.pendingRefreshes.add(pending);
      try {
        return await pending;
      } finally {
        this.pendingRefreshes.delete(pending);
      }
    }, signal);
  }

  cancel(): void {
    this.refreshes.cancel();
  }

  beginEnvironmentTransition(): void {
    this.transitionGate.beginTransition();
  }

  endEnvironmentTransition(): void {
    this.transitionGate.endTransition();
  }

  async quiesceForEnvironmentChange(): Promise<void> {
    this.cancel();
    await Promise.allSettled(this.pendingRefreshes);
  }

  dispose(): Promise<void> {
    return this.disposal.run(() => {
      this.transitionGate.dispose();
      return this.quiesceForEnvironmentChange();
    });
  }

  async #runRefresh(
    signal: AbortSignal,
    context?: ProviderTransitionOwnerContext,
  ): Promise<CodexCatalogResult> {
    const span = StartupProfiler.start('codex-model-discovery');
    try {
      let catalogFingerprint: string | null = null;
      let catalogFingerprintError: unknown;
      try {
        catalogFingerprint = await computeCodexCatalogFingerprint(this.host, context);
      } catch (error) {
        catalogFingerprintError = error;
      }
      if (signal.aborted) {
        return this.#supersededResult();
      }

      const discoveryResult = await this.discovery.discoverModels(
        signal,
        context,
      );

      if (signal.aborted) {
        return this.#supersededResult();
      }

      if (discoveryResult.kind === 'skipped') {
        const cached = this.getCachedCatalog();
        return { kind: 'skipped', models: cached, refreshed: false };
      }

      if (discoveryResult.diagnostics) {
        return {
          kind: 'completed',
          models: this.getCachedCatalog(),
          refreshed: false,
          diagnostics: discoveryResult.diagnostics ?? 'Codex app-server returned no visible models',
        };
      }

      if (!catalogFingerprint) {
        throw catalogFingerprintError instanceof Error
          ? catalogFingerprintError
          : new Error('Codex catalog fingerprint resolution failed');
      }
      const persistedResult = await this.#persistCatalog(
        discoveryResult.models,
        catalogFingerprint,
        signal,
        context,
      );
      if (signal.aborted) return this.#supersededResult();
      if (!persistedResult.accepted) {
        return {
          kind: 'completed',
          models: discoveryResult.models,
          refreshed: false,
        };
      }
      if (persistedResult.changed) {
        this.host.notifyChatOptionsChanged();
      }
      return {
        kind: 'completed',
        models: discoveryResult.models,
        refreshed: persistedResult.changed,
      };
    } catch (error) {
      if (signal.aborted) {
        return this.#supersededResult();
      }
      const message = error instanceof Error ? error.message : 'Codex model discovery failed';
      return {
        kind: 'completed',
        models: this.getCachedCatalog(),
        refreshed: false,
        diagnostics: message,
      };
    } finally {
      StartupProfiler.finish(span);
    }
  }

  async #persistCatalog(
    models: CodexDiscoveredModel[],
    fingerprint: string,
    signal: AbortSignal,
    context?: ProviderTransitionOwnerContext,
  ): Promise<{
    accepted: boolean;
    changed: boolean;
  }> {
    const timestamp = Date.now();

    let catalogChanged = false;
    const committed = await this.commitCatalog(async (config) => {
      if (signal.aborted) {
        return null;
      }
      let currentFingerprint: string;
      try {
        currentFingerprint = await computeCodexCatalogFingerprint(this.host, context);
      } catch {
        return null;
      }
      if (
        signal.aborted
        || currentFingerprint !== fingerprint
      ) {
        return null;
      }
      const currentSettings = decodeCodexConfig(config);
      const currentModels = currentSettings.discoveredModels;
      catalogChanged = !equalSerializedJSON(currentModels, models);
      const fingerprintChanged = currentSettings.catalogFingerprint !== fingerprint;
      const timestampChanged = currentSettings.catalogTimestamp !== timestamp;
      const configChanged = catalogChanged || fingerprintChanged || timestampChanged;

      if (configChanged) {
        updateCodexConfig(config, {
          discoveredModels: models,
          visibleModels: currentSettings.visibleModels,
          catalogFingerprint: fingerprint,
          catalogTimestamp: timestamp,
        });
      }
      return configChanged;
    });
    if (!committed) {
      return { accepted: false, changed: false };
    }
    return {
      accepted: true,
      changed: catalogChanged || committed.selectionChanged,
    };
  }

  #supersededResult(): CodexCatalogResult {
    return {
      kind: 'skipped',
      models: this.getCachedCatalog(),
      refreshed: false,
    };
  }
}

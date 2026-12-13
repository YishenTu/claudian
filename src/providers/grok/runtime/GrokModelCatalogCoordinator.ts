import { resolveExecutionTarget } from '@/core/process/execution-target/ExecutionTargetResolver';
import { ProviderTransitionFence } from '@/core/providers/metadata/ProviderTransitionFence';
import { CatalogRefresh } from '@/core/providers/models/CatalogRefresh';
import { AsyncDisposal } from '@/utils/AsyncDisposal';
import { equalSerializedJSON } from '@/utils/plainData';

import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import type {
  ProviderModelCatalogRefreshResult,
  ProviderTransitionOwnerContext,
} from '../../../core/providers/types';
import {
  decodeGrokConfig,
  type GrokCatalogSnapshot,
  updateCurrentGrokCatalogConfig,
} from '../config';
import {
  type GrokDiscoveredModel,
  mergeGrokDiscoveredModels,
  normalizeGrokDiscoveredModels,
} from '../models';
import type {
  GrokModelCatalogDiscoveryResult,
  GrokModelDiscoveryServiceLike,
} from './GrokModelDiscoveryService';
import { computeGrokRuntimeInputHash } from './GrokRuntimeEnvironment';

export interface GrokCatalogResult {
  catalog: GrokCatalogSnapshot | null;
  changed: boolean;
  diagnostics?: string;
  kind: 'completed' | 'skipped';
}

interface LiveCatalog {
  readonly key: string;
  readonly models: Map<string, { model: GrokDiscoveredModel; revision: number }>;
  readonly pending: Set<number>;
  revision: number;
  defaultModel?: { id: string; revision: number };
}

export class GrokModelCatalogCoordinator {
  private readonly activeMetadataOperations = new Set<Promise<unknown>>();
  private readonly disposal = new AsyncDisposal();
  private readonly refreshes = new CatalogRefresh<GrokCatalogResult>();
  private readonly transitions = new ProviderTransitionFence();
  // Live session reports can arrive before, during or after native catalog discovery.
  private live: LiveCatalog | null = null;

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly service: GrokModelDiscoveryServiceLike,
  ) {}

  getCachedCatalog(): GrokCatalogSnapshot | null {
    return decodeGrokConfig(this.host.config, this.host.selection).currentCatalog;
  }

  refresh(context?: ProviderTransitionOwnerContext, signal?: AbortSignal): Promise<GrokCatalogResult> {
    if (this.disposal.started || signal?.aborted || !decodeGrokConfig(this.host.config, this.host.selection).enabled) {
      return Promise.resolve(this.#skippedResult());
    }
    return this.runMetadataOperation(
      () => this.#refreshUnfenced(context, signal),
      context?.providerTransitionOwner === true,
      () => this.#skippedResult(),
    );
  }

  async #refreshUnfenced(
    context?: ProviderTransitionOwnerContext,
    signal?: AbortSignal,
  ): Promise<GrokCatalogResult> {
    if (signal?.aborted) return this.#skippedResult();
    const live = this.#prepareLiveContext(this.#getContextKey());
    return this.refreshes.run(
      { contextKey: live.key, transitionOwner: context?.providerTransitionOwner === true },
      refreshSignal => this.#runRefresh(refreshSignal, live, context),
      signal,
    );
  }

  mergeLiveModels(
    liveModels: GrokDiscoveredModel[],
    defaultModelId?: string,
    sourceContextKey?: string,
  ): Promise<ProviderModelCatalogRefreshResult> {
    if (this.disposal.started) {
      return Promise.resolve({ changed: false });
    }
    return this.runMetadataOperation(
      () => this.#mergeLiveModelsUnfenced(
        liveModels,
        defaultModelId,
        sourceContextKey,
      ),
      false,
      () => ({ changed: false }),
    );
  }

  async #mergeLiveModelsUnfenced(
    liveModels: GrokDiscoveredModel[],
    defaultModelId?: string,
    sourceContextKey?: string,
  ): Promise<ProviderModelCatalogRefreshResult> {
    const contextKey = this.#getContextKey();
    if (sourceContextKey && sourceContextKey !== contextKey) {
      return { changed: false };
    }
    const live = this.#prepareLiveContext(contextKey);
    const normalizedLiveModels = normalizeGrokDiscoveredModels(liveModels);
    if (normalizedLiveModels.length === 0) {
      return { changed: false };
    }
    const revision = ++live.revision;
    for (const model of normalizedLiveModels) {
      const currentLive = live.models.get(model.rawId);
      live.models.set(
        model.rawId,
        {
          model: currentLive
            ? mergeGrokDiscoveredModels([currentLive.model], [model])[0]
            : model,
          revision,
        },
      );
    }
    const normalizedDefaultModelId = defaultModelId?.trim() || null;
    if (normalizedDefaultModelId) {
      live.defaultModel = { id: normalizedDefaultModelId, revision };
    }

    live.pending.add(revision);
    let persisted: ProviderModelCatalogRefreshResult;
    try {
      persisted = await this.#persistLiveModels(
        normalizedLiveModels,
        revision,
        contextKey,
      );
    } finally {
      live.pending.delete(revision);
    }
    if (persisted.changed) {
      this.host.notifyChatOptionsChanged();
    }
    return persisted;
  }

  cancel(): void {
    this.refreshes.cancel();
  }

  beginEnvironmentTransition(): void {
    this.transitions.beginTransition();
  }

  endEnvironmentTransition(): void {
    this.transitions.endTransition();
  }

  async quiesceForEnvironmentChange(): Promise<void> {
    this.cancel();
    await Promise.allSettled(this.activeMetadataOperations);
    this.live = null;
  }

  dispose(): Promise<void> {
    return this.disposal.run(() => {
      this.transitions.dispose();
      return this.quiesceForEnvironmentChange();
    });
  }

  private runMetadataOperation<T>(
    operation: () => Promise<T>,
    transitionOwner: boolean,
    disposedResult: () => T,
  ): Promise<T> {
    if (this.disposal.started) return Promise.resolve(disposedResult());
    if (!transitionOwner && this.transitions.isUnavailable()) {
      return this.transitions.waitUntilAvailable().then(() =>
        this.runMetadataOperation(operation, transitionOwner, disposedResult));
    }

    const promise = operation();
    this.activeMetadataOperations.add(promise);
    void promise.then(
      () => this.activeMetadataOperations.delete(promise),
      () => this.activeMetadataOperations.delete(promise),
    );
    return promise;
  }

  async #runRefresh(
    signal: AbortSignal,
    live: LiveCatalog,
    context?: ProviderTransitionOwnerContext,
  ): Promise<GrokCatalogResult> {
    const contextKey = live.key;
    const refreshStartRevision = live.revision;
    const pendingLiveRevisionsAtStart = new Set(live.pending);

    try {
      const discovery = await this.service.discoverCatalog(
        signal,
        context,
      );
      if (signal.aborted) {
        return this.#skippedResult();
      }
      if (contextKey !== this.#getContextKey()) {
        return this.#skippedResult();
      }
      if (discovery.kind === 'skipped') {
        return this.#skippedResult();
      }
      if (discovery.diagnostics) {
        return {
          ...this.#completedResult(),
          diagnostics: discovery.diagnostics ?? 'Grok Build models command returned no available models',
        };
      }

      const persisted = await this.#persistDiscovery(
        discovery,
        refreshStartRevision,
        pendingLiveRevisionsAtStart,
        contextKey,
        signal,
      );
      if (signal.aborted) {
        return this.#skippedResult();
      }
      if (persisted.changed) {
        this.host.notifyChatOptionsChanged();
      }
      return {
        catalog: this.getCachedCatalog(),
        kind: 'completed',
        ...persisted,
      };
    } catch {
      if (signal.aborted) {
        return this.#skippedResult();
      }
      return {
        ...this.#completedResult(),
        diagnostics: 'Grok Build model catalog refresh failed',
      };
    }
  }

  async #persistDiscovery(
    discovery: Extract<GrokModelCatalogDiscoveryResult, { kind: 'completed' }>,
    refreshStartRevision: number,
    pendingLiveRevisionsAtStart: ReadonlySet<number>,
    expectedContextKey: string,
    signal: AbortSignal,
  ): Promise<{ changed: boolean }> {
    return this.#persistCatalog(expectedContextKey, (current) => {
      const isApplicableLiveRevision = (revision: number): boolean => (
        revision > refreshStartRevision
        || pendingLiveRevisionsAtStart.has(revision)
      );
      const live = this.live?.key === expectedContextKey ? this.live : null;
      const liveModels = live
        ? Array.from(live.models.values())
          .filter(entry => isApplicableLiveRevision(entry.revision))
          .map(entry => entry.model)
        : [];
      const liveDefaultModelId = live?.defaultModel && isApplicableLiveRevision(live.defaultModel.revision)
        ? live.defaultModel.id : null;
      return snapshotFromDiscovery(
        discovery,
        current,
        liveModels,
        liveDefaultModelId,
      );
    }, signal);
  }

  async #persistLiveModels(
    liveModels: GrokDiscoveredModel[],
    revision: number,
    expectedContextKey: string,
  ): Promise<{ changed: boolean }> {
    return this.#persistCatalog(expectedContextKey, (current) => {
      const live = this.live?.key === expectedContextKey ? this.live : null;
      const latestModels = liveModels.map((model) => {
        const latest = live?.models.get(model.rawId);
        return latest && latest.revision >= revision ? latest.model : model;
      });
      const latestDefaultModelId = live?.defaultModel && live.defaultModel.revision >= revision
        ? live.defaultModel.id : null;
      return {
        defaultModelId: latestDefaultModelId ?? current?.defaultModelId ?? null,
        fingerprint: current?.fingerprint ?? '',
        models: mergeGrokDiscoveredModels(current?.models ?? [], latestModels),
        refreshedAt: current?.refreshedAt ?? 0,
      };
    });
  }

  async #persistCatalog(
    expectedContextKey: string,
    buildSnapshot: (current: GrokCatalogSnapshot | null) => GrokCatalogSnapshot,
    signal?: AbortSignal,
  ): Promise<{ changed: boolean }> {
    let result = { changed: false };
    await this.host.updateConfig((config, selection) => {
      const settings = decodeGrokConfig(config, selection);
      if (
        this.disposal.started
        || signal?.aborted
        // Settings transactions are serialized, so the committed environment is the draft's.
        || computeGrokRuntimeInputHash(settings, this.host.environmentText, resolveExecutionTarget({ settings, hostVaultPath: this.host.workingDirectory })) !== expectedContextKey
      ) {
        return false;
      }
      const current = settings.currentCatalog;
      const snapshot = buildSnapshot(current);
      const changed = !sameCatalogContent(current, snapshot);
      const persistedSettingsChanged = !equalSerializedJSON(current, snapshot);
      if (persistedSettingsChanged) {
        updateCurrentGrokCatalogConfig(config, selection, snapshot);
      }
      result = { changed };
      return persistedSettingsChanged;
    });
    return result;
  }

  #getContextKey(): string {
    const settings = decodeGrokConfig(this.host.config, this.host.selection);
    return computeGrokRuntimeInputHash(
      settings, this.host.environmentText,
      resolveExecutionTarget({ settings, hostVaultPath: this.host.workingDirectory }),
    );
  }

  #prepareLiveContext(key: string): LiveCatalog {
    if (this.live?.key !== key) {
      this.live = { key, revision: 0, models: new Map(), pending: new Set() };
    }
    return this.live;
  }

  #completedResult(): GrokCatalogResult {
    return {
      catalog: this.getCachedCatalog(),
      changed: false,
      kind: 'completed',
    };
  }

  #skippedResult(): GrokCatalogResult {
    return {
      catalog: this.getCachedCatalog(),
      changed: false,
      kind: 'skipped',
    };
  }
}

function snapshotFromDiscovery(
  discovery: Extract<GrokModelCatalogDiscoveryResult, { kind: 'completed' }>,
  current: GrokCatalogSnapshot | null,
  liveModels: GrokDiscoveredModel[],
  liveDefaultModelId: string | null,
): GrokCatalogSnapshot {
  const currentModelsById = new Map(
    (current?.models ?? []).map(model => [model.rawId, model] as const),
  );
  return {
    defaultModelId: liveDefaultModelId ?? discovery.defaultModelId,
    fingerprint: discovery.fingerprint,
    models: mergeGrokDiscoveredModels(discovery.models.map((discoveredModel) => {
      const currentModel = currentModelsById.get(discoveredModel.rawId);
      return currentModel
        ? mergeGrokDiscoveredModels([currentModel], [discoveredModel])[0]
        : discoveredModel;
    }), liveModels),
    refreshedAt: Date.now(),
  };
}

function sameCatalogContent(
  current: GrokCatalogSnapshot | null,
  next: GrokCatalogSnapshot,
): boolean {
  return current !== null && equalSerializedJSON(
    { defaultModelId: current.defaultModelId, models: current.models },
    { defaultModelId: next.defaultModelId, models: next.models },
  );
}

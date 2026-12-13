import { SettingsPostCommitError } from '@/core/types/settings';
import { AsyncDisposal } from '@/utils/AsyncDisposal';
import { tryPublish } from '@/utils/error';

import { ProviderTransitionFence } from '../metadata/ProviderTransitionFence';
import type { ProviderRuntimeHost, ProviderSelectionInputs } from '../ProviderRuntimeHost';

export interface ProviderCatalogModel {
  id: string;
  name: string;
  description?: string;
  providerKey?: string;
  providerLabel?: string;
  isAvailable?: boolean;
  unavailableMessage?: string;
}

export interface ProviderModelSelection {
  models: ProviderCatalogModel[];
  selectedIds: string[];
  aliases: Record<string, string>;
}

export type ProviderModelCatalogSnapshot = ProviderModelSelection & {
  discoveredCount: number;
  stale: boolean;
} & (
  | { status: 'idle' | 'loading' | 'ready'; error?: never }
  | { status: 'failed'; error: string }
);

export type ProviderModelSelectionChange =
  | { type: 'set'; modelId: string; selected: boolean }
  | { type: 'move'; modelId: string; target: string; placement: 'before' | 'after' }
  | { type: 'move'; modelId: string; target: -1 | 1 }
  | { type: 'clear' };

export interface ProviderModelCatalogRefreshResult {
  /** Whether runtime catalog or persisted selection state changed. */
  changed: boolean;
  diagnostics?: string;
}

export interface ProviderModelCatalog {
  getSnapshot(): ProviderModelCatalogSnapshot;
  refresh(options?: { force?: boolean }): Promise<ProviderModelCatalogRefreshResult>;
  markStale(): void;
  changeSelection(change: ProviderModelSelectionChange): Promise<void>;
  setAlias(modelId: string, alias: string): Promise<void>;
  observe(observer: () => void): () => void;
  dispose(): Promise<void>;
}

export interface ProviderModelCatalogState extends ProviderModelSelection {
  enabled: boolean;
}

export interface ProviderModelCatalogPatch {
  visibleModels?: string[];
  modelAliases?: Record<string, string>;
}

/** Where a provider keeps its selected models and aliases; persistence stays provider-owned. */
export interface ProviderModelCatalogStore {
  read(): ProviderModelCatalogState;
  /** Persists the patch computed from the current state in one transaction. */
  write(change: (current: ProviderModelCatalogState) => ProviderModelCatalogPatch): Promise<void>;
  notifyChatOptionsChanged(): void;
}

export interface ProviderModelCatalogOptions {
  providerName: string;
  store: ProviderModelCatalogStore;
  discover(signal: AbortSignal): Promise<ProviderModelCatalogRefreshResult>;
  afterSelect?(addedIds: string[]): Promise<void>;
  /** A successful discovery has updated the provider-owned model projection. */
  observeChanges?(observer: () => void): () => void;
}

/** A catalog store over the provider's own configuration, decoded and updated by its configuration module. */
export function createConfigCatalogStore(
  host: Pick<ProviderRuntimeHost, 'config' | 'selection' | 'updateConfig' | 'notifyChatOptionsChanged'>,
  codec: {
    read(config: Readonly<Record<string, unknown>>, selection: ProviderSelectionInputs): ProviderModelCatalogState;
    update(config: Record<string, unknown>, selection: ProviderSelectionInputs, patch: ProviderModelCatalogPatch): void;
  },
): ProviderModelCatalogStore {
  return {
    read: () => codec.read(host.config, host.selection),
    async write(change) {
      await host.updateConfig((config, selection) => {
        codec.update(config, selection, change(codec.read(config, selection)));
        return true;
      });
    },
    notifyChatOptionsChanged: () => host.notifyChatOptionsChanged(),
  };
}

export function normalizeSelectedModelIds(ids: readonly string[]): string[] {
  return [...new Set(ids.map(id => id.trim()).filter(Boolean))];
}

type DiscoveryState =
  | { status: 'idle' | 'ready' }
  | { status: 'loading'; controller: AbortController; flight: Promise<ProviderModelCatalogRefreshResult> }
  | { status: 'failed'; error: string };

/** Common settings policy. Providers retain discovery, native metadata and persistence authority. */
export class ProviderModelCatalogController implements ProviderModelCatalog {
  private readonly transitionFence = new ProviderTransitionFence();
  // Background updates can make rows fresh without an explicit attempt. A failed refresh preserves staleness.
  private attempted = false;
  private stale = false;
  private discovery: DiscoveryState = { status: 'idle' };
  private readonly pending = new Set<Promise<ProviderModelCatalogRefreshResult>>();
  private readonly observers = new Set<() => void>();
  private readonly disposal = new AsyncDisposal();

  private readonly unsubscribeChanges: (() => void) | undefined;

  constructor(private readonly options: ProviderModelCatalogOptions) {
    this.unsubscribeChanges = options.observeChanges?.(() => {
      // An older background read must not finish an in-flight explicit refresh.
      if (this.discovery.status === 'loading') this.publish();
      else this.publishReady();
    });
  }

  getSnapshot(): ProviderModelCatalogSnapshot {
    const state = this.options.store.read();
    const selectedIds = normalizeSelectedModelIds(state.selectedIds);
    const models = [...state.models];
    const known = new Set(models.map(model => model.id));
    for (const id of selectedIds) {
      if (!known.has(id)) {
        models.push({
          id,
          name: id,
          isAvailable: false,
          unavailableMessage: `Not currently reported by ${this.options.providerName}`,
        });
      }
    }
    return {
      aliases: state.aliases,
      models,
      selectedIds,
      stale: this.stale,
      ...(this.discovery.status === 'failed' ? this.discovery : { status: this.discovery.status, error: undefined }),
      discoveredCount: state.models.length,
    };
  }

  refresh(options: { force?: boolean } = {}): Promise<ProviderModelCatalogRefreshResult> {
    if (this.transitionFence.isUnavailable()) {
      return this.transitionFence.waitUntilAvailable().then(available => available ? this.refresh(options) : { changed: false });
    }
    if (!this.options.store.read().enabled) {
      return Promise.resolve({ changed: false });
    }
    if (this.discovery.status === 'loading') return this.discovery.flight;
    if (this.attempted && !options.force) return Promise.resolve({ changed: false });
    this.attempted = true;
    const controller = new AbortController();
    const flight = this.discover(controller.signal).then(result => {
      if (controller.signal.aborted) return { changed: false };
      if (result.diagnostics !== undefined) {
        this.discovery = { status: 'failed', error: result.diagnostics };
        this.publish();
      } else {
        this.publishReady();
      }
      return result;
    }).finally(() => this.pending.delete(flight));
    this.discovery = { status: 'loading', controller, flight };
    this.pending.add(flight);
    this.publish();
    return flight;
  }

  private async discover(signal: AbortSignal): Promise<ProviderModelCatalogRefreshResult> {
    try {
      const result = await this.options.discover(signal);
      return result.diagnostics ? { changed: false, diagnostics: result.diagnostics } : { changed: result.changed };
    } catch (error) {
      const diagnostics = error instanceof Error ? error.message : 'Model discovery failed.';
      return { changed: false, diagnostics };
    }
  }

  /** A live session may publish metadata only outside a runtime transition or teardown. */
  get acceptsSessionReports(): boolean { return !this.transitionFence.isUnavailable(); }

  beginTransition(): void {
    this.transitionFence.beginTransition();
    this.markStale();
  }

  async quiesce(): Promise<void> {
    await Promise.allSettled(this.pending);
  }

  endTransition(): void { this.transitionFence.endTransition(); }

  markStale(): void {
    const previous = this.discovery;
    this.stale = true;
    this.discovery = { status: 'idle' };
    if (previous.status === 'loading') previous.controller.abort();
    this.publish();
  }

  changeSelection(change: ProviderModelSelectionChange): Promise<void> {
    let addedIds: string[] = [];
    return this.#commit(current => {
      const previousIds = normalizeSelectedModelIds(current.selectedIds);
      let selectedIds = [...previousIds];
      switch (change.type) {
        case 'clear':
          selectedIds = [];
          break;
        case 'set': {
          const modelId = change.modelId.trim();
          selectedIds = change.selected
            ? normalizeSelectedModelIds([...selectedIds, modelId])
            : selectedIds.filter(id => id !== modelId);
          break;
        }
        case 'move': {
          const index = selectedIds.indexOf(change.modelId);
          if (index < 0) break;
          if (typeof change.target === 'string') {
            if (change.target === change.modelId || !selectedIds.includes(change.target)) break;
            selectedIds.splice(index, 1);
            const target = selectedIds.indexOf(change.target);
            selectedIds.splice(change.placement === 'after' ? target + 1 : target, 0, change.modelId);
          } else {
            const target = index + change.target;
            if (target >= 0 && target < selectedIds.length) {
              selectedIds.splice(index, 1);
              selectedIds.splice(target, 0, change.modelId);
            }
          }
          break;
        }
      }
      addedIds = selectedIds.filter(id => !previousIds.includes(id));
      return { visibleModels: selectedIds };
    }, () => this.options.afterSelect?.(addedIds));
  }

  setAlias(modelId: string, alias: string): Promise<void> {
    return this.#commit(current => {
      const aliases = { ...current.aliases };
      if (alias.trim()) {
        Object.defineProperty(aliases, modelId, { value: alias.trim(), enumerable: true, configurable: true, writable: true });
      }
      else delete aliases[modelId];
      return { modelAliases: aliases };
    });
  }

  async #commit(
    change: (current: ProviderModelCatalogState) => ProviderModelCatalogPatch,
    afterWrite?: () => Promise<void> | undefined,
  ): Promise<void> {
    const errors: unknown[] = [];
    try {
      await this.options.store.write(change);
    } catch (error) {
      if (!(error instanceof SettingsPostCommitError)) throw error;
      errors.push(error.cause);
    }
    if (afterWrite) {
      try { await afterWrite(); } catch (error) { errors.push(error); }
    }
    tryPublish(errors, () => this.options.store.notifyChatOptionsChanged());
    this.publish(errors);
    if (errors.length) throw new SettingsPostCommitError(errors.length === 1 ? errors[0] : new AggregateError(errors));
  }

  observe(observer: () => void): () => void {
    if (this.disposal.started) return () => {};
    this.observers.add(observer);
    return () => { this.observers.delete(observer); };
  }

  private publishReady(): void {
    this.stale = false;
    this.discovery = { status: 'ready' };
    this.publish();
  }

  // Discovery updates are best-effort. A user-initiated edit also reports refresh failures to the caller.
  private publish(errors: unknown[] = []): void {
    if (this.disposal.started) return;
    for (const observer of this.observers) tryPublish(errors, observer);
  }

  dispose(): Promise<void> {
    return this.disposal.run(() => {
      this.transitionFence.dispose();
      this.observers.clear();
      this.unsubscribeChanges?.();
      if (this.discovery.status === 'loading') this.discovery.controller.abort();
      return this.quiesce();
    });
  }
}

import type { ProviderId } from '@/core/providers/types';
import type { ProfileSetup } from '@/core/types/Profile';

export type TabModelTarget =
  | { providerId: ProviderId; model: string }
  | (ProfileSetup & { id: string });

export interface TabModelSelectionRequest {
  readonly revision: number;
}

export type TabModelSelectionResult =
  | {
    status: 'succeeded';
    isCurrent(): boolean;
  }
  | { status: 'superseded' };

export interface TabModelSelectionEffects {
  isOwnerLive(): boolean;
  canSelectDraft(): boolean;
  getProviderId(): ProviderId | null;
  applyTarget(target: TabModelTarget): void;
  captureRollback(providerId: ProviderId): () => void;
  initializeProvider(providerId: ProviderId): Promise<void>;
}

interface PendingProviderTransition {
  promise: Promise<void>;
  providerId: ProviderId;
  rollback(): void;
}

export class TabModelSelectionCoordinator {
  private latestRevision = 0;
  private pendingTransition: PendingProviderTransition | null = null;

  constructor(private readonly effects: TabModelSelectionEffects) {}

  beginRequest(): TabModelSelectionRequest {
    this.latestRevision += 1;
    return { revision: this.latestRevision };
  }

  isCurrent(request: TabModelSelectionRequest): boolean {
    return this.effects.isOwnerLive()
      && request.revision === this.latestRevision;
  }

  async selectBlank(
    request: TabModelSelectionRequest,
    target: TabModelTarget,
  ): Promise<TabModelSelectionResult> {
    const current = () => this.isCurrent(request) && this.effects.canSelectDraft();
    if (!current()) return { status: 'superseded' };

    const pending = this.pendingTransition;
    if (pending) {
      const shared = pending.providerId === target.providerId;
      if (shared) this.effects.applyTarget(target);
      try {
        await pending.promise;
      } catch (error) {
        if (!current()) return { status: 'superseded' };
        pending.rollback();
        if (shared) throw error;
      }
      if (!current()) return { status: 'superseded' };
      if (shared) return this.succeeded(request);
    }

    if (target.providerId === this.effects.getProviderId()) {
      this.effects.applyTarget(target);
      return this.succeeded(request);
    }

    const rollback = this.effects.captureRollback(target.providerId);
    this.effects.applyTarget(target);
    const transition: PendingProviderTransition = {
      promise: this.effects.initializeProvider(target.providerId),
      providerId: target.providerId,
      rollback,
    };
    this.pendingTransition = transition;
    try {
      await transition.promise;
    } catch (error) {
      if (!current()) return { status: 'superseded' };
      rollback();
      throw error;
    } finally {
      if (this.pendingTransition === transition) {
        this.pendingTransition = null;
      }
    }

    return this.succeeded(request);
  }

  private succeeded(request: TabModelSelectionRequest): TabModelSelectionResult {
    return {
      status: 'succeeded',
      isCurrent: () => this.isCurrent(request),
    };
  }
}

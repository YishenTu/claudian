import type { TabId } from '@/features/chat/ChatFeatureHost';

type ActivationStartedCallback = (previousTabId: TabId | null) => void;

type PendingTabSwitchRequest = {
  onActivationStarted?: ActivationStartedCallback;
  promise: Promise<void>;
  reject: (error: unknown) => void;
  requestRevision: number;
  required: boolean;
  resolve: () => void;
  tabId: TabId;
};

type TabSwitchIntent = {
  requestRevision: number;
  tabId: TabId;
};

interface SwitchBatch {
  pending: PendingTabSwitchRequest[];
  readonly idleWaiters: Array<() => void>;
}

export interface TabSwitchSchedulerHost {
  /** Whether the target is a live member right now; checked before a switch claims the slot. */
  canStart(tabId: TabId): boolean;
  isDestroyed(): boolean;
  getActiveTabId(): TabId | null;
  /**
   * Activates the target. Calls `onActivationStarted` synchronously with the previous active
   * tab before its first await, and settles only after its own commit bookkeeping.
   */
  executeSwitch(tabId: TabId, onActivationStarted?: ActivationStartedCallback): Promise<void>;
}

/**
 * Serializes tab activation. One switch runs at a time; optional requests collapse to the
 * latest intent while required admission switches keep their own settlement.
 */
export class TabSwitchScheduler {
  #batch: SwitchBatch | null = null;
  // Intent can precede admission and therefore outlive the current batch.
  #latestIntent: TabSwitchIntent | null = null;

  constructor(private readonly host: TabSwitchSchedulerHost) {}

  /** Records the newest activation intent; a superseded in-flight switch re-queues it. */
  reserveIntent(tabId: TabId): number {
    const requestRevision = (this.#latestIntent?.requestRevision ?? 0) + 1;
    this.#latestIntent = { requestRevision, tabId };
    return requestRevision;
  }

  async request(
    tabId: TabId,
    required: boolean,
    requestRevision: number,
    onActivationStarted?: ActivationStartedCallback,
  ): Promise<void> {
    if (!this.host.canStart(tabId)) return;
    if (this.#batch) {
      return this.#queue(this.#batch, tabId, required, requestRevision, onActivationStarted);
    }

    const batch: SwitchBatch = { pending: [], idleWaiters: [] };
    this.#batch = batch;
    return this.#activate(batch, tabId, requestRevision, onActivationStarted);
  }

  async waitForIdle(): Promise<void> {
    while (this.#batch) {
      const { idleWaiters } = this.#batch;
      await new Promise<void>(resolve => idleWaiters.push(resolve));
    }
  }

  async #activate(
    batch: SwitchBatch,
    tabId: TabId,
    requestRevision: number,
    onActivationStarted?: ActivationStartedCallback,
  ): Promise<void> {
    try {
      await this.host.executeSwitch(tabId, onActivationStarted);
    } finally {
      this.#queueLatestIntent(batch, requestRevision);
      this.#advance(batch);
    }
  }

  #queue(
    batch: SwitchBatch,
    tabId: TabId,
    required: boolean,
    requestRevision: number,
    onActivationStarted?: ActivationStartedCallback,
  ): Promise<void> {
    const existingRequest = batch.pending.find(request => (
      request.requestRevision === requestRevision
      && request.tabId === tabId
      && request.required === required
    ));
    if (existingRequest) return existingRequest.promise;

    if (!required) {
      const newerPendingRequest = batch.pending.find(request => (
        !request.required && request.requestRevision > requestRevision
      ));
      if (newerPendingRequest) return Promise.resolve();

      const retainedRequests: PendingTabSwitchRequest[] = [];
      for (const pendingRequest of batch.pending) {
        if (pendingRequest.required || pendingRequest.requestRevision > requestRevision) {
          retainedRequests.push(pendingRequest);
        } else {
          pendingRequest.resolve();
        }
      }
      batch.pending = retainedRequests;
    }

    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    batch.pending.push({
      onActivationStarted,
      promise,
      reject,
      requestRevision,
      required,
      resolve,
      tabId,
    });
    batch.pending.sort((left, right) => (
      left.requestRevision - right.requestRevision
    ));
    return promise;
  }

  #queueLatestIntent(batch: SwitchBatch, completedRequestRevision: number): void {
    const latestIntent = this.#latestIntent;
    if (
      this.host.isDestroyed()
      || !latestIntent
      || latestIntent.requestRevision <= completedRequestRevision
      || latestIntent.tabId === this.host.getActiveTabId()
    ) {
      return;
    }

    if (!this.host.canStart(latestIntent.tabId)) return;
    if (batch.pending.some(request => (
      request.requestRevision === latestIntent.requestRevision
      && request.tabId === latestIntent.tabId
    ))) {
      return;
    }
    void this.#queue(
      batch,
      latestIntent.tabId,
      false,
      latestIntent.requestRevision,
    ).catch(() => undefined);
  }

  #advance(batch: SwitchBatch): void {
    for (let next = batch.pending.shift(); next; next = batch.pending.shift()) {
      if (next.tabId === this.host.getActiveTabId() || !this.host.canStart(next.tabId)) {
        next.resolve();
        continue;
      }
      void this.#activate(batch, next.tabId, next.requestRevision, next.onActivationStarted)
        .then(next.resolve, next.reject);
      return;
    }
    this.#batch = null;
    for (const resolve of batch.idleWaiters) resolve();
  }
}

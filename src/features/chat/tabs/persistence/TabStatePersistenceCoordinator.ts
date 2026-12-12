import type { AppTabManagerState } from '@/core/bootstrap/tabManagerState';

type TimerHost = Pick<Window, 'clearTimeout' | 'setTimeout'>;

type SaveState =
  | { phase: 'idle' }
  | { phase: 'pending'; latest: string; timer: number | null }
  | { phase: 'writing'; latest: string; promise: Promise<void> };

/**
 * Detects tab-state changes and serializes the writes that persist them. It keeps no snapshot:
 * `write` persists whatever the host currently reports (Obsidian pulls the view's `getState()`),
 * and an update is acknowledged once a write that started after it succeeds.
 */
export class TabStatePersistenceCoordinator {
  private state: SaveState = { phase: 'idle' };
  private acknowledged: string | null = null;
  // Disposal stops updates. A final flush can still join or write the last admitted change.
  private disposed = false;

  constructor(
    private readonly write: () => Promise<void>,
    private readonly timerHost: TimerHost = window,
    private readonly debounceMs = 300,
  ) {}

  update(state: AppTabManagerState): void {
    if (this.disposed) return;
    const latest = JSON.stringify(state);
    if (this.state.phase === 'writing') {
      // Even a return to the previously saved tab must follow the write in progress.
      this.state.latest = latest;
      return;
    }
    this.#cancelTimer();
    if (latest === this.acknowledged) {
      this.state = { phase: 'idle' };
      return;
    }
    this.state = { phase: 'pending', latest, timer: this.#scheduleFlush() };
  }

  /** Writes until the latest recorded change is acknowledged. */
  flush(): Promise<void> {
    if (this.state.phase === 'idle') return Promise.resolve();
    if (this.state.phase === 'writing') return this.state.promise;
    this.#cancelTimer();
    const promise = Promise.resolve().then(() => this.#writeUntilCurrent());
    this.state = { phase: 'writing', latest: this.state.latest, promise };
    return promise;
  }

  dispose(): void {
    this.disposed = true;
    this.#cancelTimer();
  }

  async #writeUntilCurrent(): Promise<void> {
    while (this.state.phase === 'writing') {
      const serialized = this.state.latest;
      try {
        await this.write();
      } catch (error) {
        // A newer change still needs its own save. Don't retry the failed snapshot on a timer.
        const { latest } = this.state;
        const timer = !this.disposed && latest !== serialized ? this.#scheduleFlush() : null;
        this.state = { phase: 'pending', latest, timer };
        throw error;
      }
      this.acknowledged = serialized;
      if (this.state.latest === serialized) this.state = { phase: 'idle' };
    }
  }

  #scheduleFlush(): number {
    return this.timerHost.setTimeout(() => {
      void this.flush().catch(() => undefined);
    }, this.debounceMs);
  }

  #cancelTimer(): void {
    if (this.state.phase !== 'pending' || this.state.timer === null) return;
    this.timerHost.clearTimeout(this.state.timer);
    this.state.timer = null;
  }
}

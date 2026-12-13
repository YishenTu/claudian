/**
 * Publishes the one cleanup promise before invoking teardown. Abort listeners and
 * other synchronous callbacks can immediately see the closed owner and join it.
 */
export class AsyncDisposal {
  #state:
    | { phase: 'open' | 'closing' }
    | { phase: 'disposing'; completion: Promise<void> } = { phase: 'open' };

  get started(): boolean {
    return this.#state.phase !== 'open';
  }

  /** For owners that stop admission before the final drain. Only the first caller closes admission. */
  begin(): boolean {
    if (this.started) return false;
    this.#state = { phase: 'closing' };
    return true;
  }

  run(cleanup: () => Promise<void>): Promise<void> {
    if (this.#state.phase === 'disposing') return this.#state.completion;

    let finish!: (result: Promise<void>) => void;
    let fail!: (error: unknown) => void;
    const completion = new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    this.#state = { phase: 'disposing', completion };
    try {
      finish(cleanup());
    } catch (error) {
      fail(error);
    }
    return completion;
  }
}

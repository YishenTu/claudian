/** Plugin-lifetime admission for the single pending or visible inline edit. */
export class InlineEditSessionOwner {
  private state:
    | { phase: 'idle' | 'disposed' }
    | { phase: 'claimed'; close(): void } = { phase: 'idle' };

  claim(close: () => void): (() => void) | null {
    if (this.state.phase === 'disposed') return null;
    if (this.state.phase === 'claimed') {
      this.state.close();
      return null;
    }
    const operation = { phase: 'claimed' as const, close };
    this.state = operation;
    return () => {
      if (this.state === operation) this.state = { phase: 'idle' };
    };
  }

  dispose(): void {
    const previous = this.state;
    this.state = { phase: 'disposed' };
    if (previous.phase === 'claimed') previous.close();
  }
}

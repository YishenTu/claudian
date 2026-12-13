import type { TabAttention, TabReviewOutcome } from '@/features/chat/state/types';

/** Small session record retained after main transcript eviction. */
export class SessionAttention {
  // A review can arrive or be acknowledged while an action is still hiding it.
  private review: Extract<TabAttention, { kind: 'review' }> | null = null;
  private action: Extract<TabAttention, { kind: 'action-required' }> | null = null;
  private reviewEpochValue = 0;
  private readonly listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get attention(): TabAttention {
    return this.action ?? this.review;
  }

  get requiresAction(): boolean {
    return this.action !== null;
  }

  /** Called by the session interaction store; this is only its attention projection. */
  setActionRequired(required: boolean): void {
    if (required === this.requiresAction) return;
    this.action = required ? { kind: 'action-required', since: Date.now() } : null;
    this.publish();
  }

  markReviewRequired(outcome: TabReviewOutcome = 'completed'): void {
    if (this.review && (this.review.outcome === 'error' || outcome === 'completed')) return;
    this.review = { kind: 'review', outcome, since: this.review?.since ?? Date.now() };
    if (!this.action) this.publish();
  }

  /**
   * Advances on every review acknowledgement (activation, a new turn). A settlement captured in an
   * earlier epoch was already seen by the user and must not request review.
   */
  get reviewEpoch(): number {
    return this.reviewEpochValue;
  }

  acknowledgeReview(): void {
    this.reviewEpochValue += 1;
    if (!this.review) return;
    this.review = null;
    if (!this.action) this.publish();
  }

  private publish(): void {
    for (const listener of this.listeners) listener();
  }
}

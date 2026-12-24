import type { ProviderSessionEvent } from '@/core/execution';
import { withExecutionUsageModel } from '@/features/chat/execution/usageModel';

type BackgroundTurn =
  | { phase: 'running'; sequence: number; model: string | undefined; kind: 'main' | 'child' | 'interaction' }
  | { phase: 'settling'; kind: 'main' | 'child' | 'interaction' }
  | { phase: 'completed' };

/** One native session's ordered event and background-turn identity, reset with that session. */
export class SessionEventStream {
  #sequence = 0;
  readonly #background = new Map<string, BackgroundTurn>();

  constructor(private readonly sessionInstanceId: string) {}

  get hasBackgroundWork(): boolean {
    for (const turn of this.#background.values()) {
      if (turn.phase !== 'completed') return true;
    }
    return false;
  }

  get hasMainBackgroundTurn(): boolean {
    for (const turn of this.#background.values()) {
      if (turn.phase !== 'completed' && turn.kind !== 'child') return true;
    }
    return false;
  }

  /** An interaction can occupy the main session without opening a transcript turn. */
  get writingMainHistory(): boolean {
    for (const turn of this.#background.values()) {
      if (turn.phase !== 'completed' && turn.kind === 'main') return true;
    }
    return false;
  }

  hasBackgroundTurn(turnId: string): boolean {
    return this.#background.get(turnId)?.phase === 'running';
  }

  /** Reject further output at the native terminal event, but stay busy until its consumer is done. */
  settleBackgroundTurn(turnId: string): void {
    this.#background.set(turnId, { phase: 'completed' });
  }

  endBackgroundTurns(): void {
    for (const [id, turn] of this.#background) {
      if (turn.phase !== 'completed') this.settleBackgroundTurn(id);
    }
  }

  accept(event: ProviderSessionEvent, model: string | undefined): ProviderSessionEvent | null {
    if (event.scope.sessionInstanceId !== this.sessionInstanceId) return null;
    let originModel: string | undefined;
    if (event.scope.kind === 'background') {
      const { turnId, sequence } = event.scope;
      const previous = this.#background.get(turnId);
      if (event.type === 'background_turn_started') {
        if (previous || sequence <= 0) return null;
        this.#background.set(turnId, { phase: 'running', sequence, model, kind: event.subagentId !== undefined ? 'child' : event.interactionOnly ? 'interaction' : 'main' });
        originModel = model;
      } else {
        if (previous?.phase !== 'running' || sequence <= previous.sequence) return null;
        previous.sequence = sequence;
        originModel = previous.model;
        if (event.type === 'background_turn_completed') {
          this.#background.set(turnId, { phase: 'settling', kind: previous.kind });
        }
      }
    } else {
      if (event.scope.sequence <= this.#sequence) return null;
      this.#sequence = event.scope.sequence;
    }
    return withExecutionUsageModel(event, originModel);
  }
}

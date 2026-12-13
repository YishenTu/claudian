import type { ProviderToolPolicy, RequestedRunChannel } from '@/core/execution';

export interface TurnCompletion {
  readonly status: 'completed' | 'failed' | 'interrupted';
  readonly errorMessage?: string;
  readonly durationMs?: number | null;
}

export interface BufferedNotification {
  method: string;
  params: unknown;
}

interface BoundTurn {
  readonly threadId: string;
  readonly turnId: string;
  /** Output tokens per native response. Undefined means unreported. */
  readonly responseTokens: Map<string, number | undefined>;
}

type NativeTurn =
  | { phase: 'preparing' }
  // A submitted start may require native cleanup before an acknowledgement arrives.
  | { phase: 'ready' | 'submitted'; threadId: string; pending: BufferedNotification[] }
  | (BoundTurn & { phase: 'bound' })
  | (BoundTurn & { phase: 'completed'; completion: TurnCompletion });

/** One requested run: the neutral stream plus the native turn it is bound to. */
export interface CodexActiveRun {
  readonly run: RequestedRunChannel;
  /** Aborts on cancellation or settlement; owns startup waits and dynamic tool calls. */
  readonly cancellation: AbortController;
  /** The policy native server requests of this run's turn are checked against. */
  readonly toolPolicy: ProviderToolPolicy;
  native: NativeTurn;
}

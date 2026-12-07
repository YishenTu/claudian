import type { ProviderExecutionRequest } from './ProviderExecutionRequest';
import type { ProviderExecutionSession } from './ProviderExecutionSession';

export interface ChatRewindResult {
  readonly canRewind: boolean;
  readonly error?: string;
  readonly filesChanged?: readonly string[];
  readonly insertions?: number;
  readonly deletions?: number;
  readonly sessionStrategy?: ChatRewindSessionStrategy;
}

export interface ChatRewindConflict {
  readonly conflictType: string;
  readonly path: string;
}

export interface ChatRewindPreview {
  readonly canRewind: boolean;
  readonly conflicts?: readonly ChatRewindConflict[];
  readonly error?: string;
  readonly filesChanged?: readonly string[];
}

export type ChatRewindMode = 'conversation' | 'code-and-conversation';

export type ChatRewindSessionStrategy =
  | 'checkpoint-resume'
  | 'preserve-provider-session';

export interface SteerableExecutionSession {
  /**
   * Hands additional input to the active native turn.
   *
   * Resolves `true` only after definite native acceptance. Resolves `false`
   * only when the request was definitely not handed off or was explicitly
   * rejected by the provider. Once handoff may have occurred, a transport
   * close, cancellation, session replacement, timeout, malformed or
   * mismatched acknowledgement, or any otherwise unknown disposition must
   * reject instead of resolving `false`.
   *
   * This distinction lets callers discard durable staged input only after a
   * definite rejection and retain ambiguous input for history reconciliation.
   */
  steer(request: ProviderExecutionRequest): Promise<boolean>;
}

/**
 * Independent capability contracts intentionally omit unsupported operations
 * from base sessions instead of requiring provider parity no-ops.
 * The target is immediately before the selected user prompt. Preview leaves history and files untouched.
 * A successful in-place operation returns preserve-provider-session and exposes its updated binding in getSnapshot().
 */
export interface RewindableExecutionSession {
  previewRewind(
    userMessageId: string,
    assistantMessageId: string | undefined,
    mode?: ChatRewindMode,
  ): Promise<ChatRewindPreview>;
  rewind(
    userMessageId: string,
    assistantMessageId: string | undefined,
    mode?: ChatRewindMode,
  ): Promise<ChatRewindResult>;
}

type UnknownExecutionSession = ProviderExecutionSession & Record<string, unknown>;

export function isSteerableExecutionSession(
  session: ProviderExecutionSession,
): session is ProviderExecutionSession & SteerableExecutionSession {
  return typeof (session as UnknownExecutionSession).steer === 'function';
}

export function isRewindableExecutionSession(
  session: ProviderExecutionSession,
): session is ProviderExecutionSession & RewindableExecutionSession {
  const candidate = session as UnknownExecutionSession;
  return (
    typeof candidate.previewRewind === 'function' &&
    typeof candidate.rewind === 'function'
  );
}

import type { SlashCommand } from '../types';
import type { ProviderId } from '../types/provider';
import type { ProviderBackgroundTask, ProviderBackgroundTaskOutput } from './ProviderBackgroundTask';
import type {
  ProviderExecutionEvent,
  ProviderSessionEvent,
} from './ProviderExecutionEvent';
import type { ProviderExecutionRequest } from './ProviderExecutionRequest';
import type { ProviderActionSummary, ProviderApprovalDecisionOption } from './ProviderInteractionPort';
import type {
  ProviderSessionSnapshot,
  ProviderSessionStatus,
} from './ProviderSessionSnapshot';

export interface ProviderExecutionRun {
  /** Claudian-local identities shared by every requested event envelope. */
  readonly executionId: string;
  readonly turnId: string;
  /**
   * Terminates exactly once with turn_completed, cancelled, or execution_error.
   * Ending iteration early cancels native work and detaches run listeners.
   */
  readonly events: AsyncIterable<ProviderExecutionEvent>;
  /** Idempotently cancels only this requested execution. */
  cancel(): void;
}

/**
 * One independent provider-native session lifecycle. A provider may share its
 * runtime process across sessions while isolating native work and cancellation.
 *
 * Implementations accept at most one requested execution at a time. Expected
 * provider, transport, cancellation, and missing-session failures terminate
 * the run stream; only API misuse fails directly. Disposal is idempotent,
 * cancels native work and pending interactions, fences late events, and
 * prevents later execution. Requested events are never duplicated through
 * the session-level listener channel.
 */
export interface ProviderExecutionSession {
  readonly providerId: ProviderId;
  readonly sessionInstanceId: string;
  execute(request: ProviderExecutionRequest): ProviderExecutionRun;
  cancel(): void;
  getSnapshot(): ProviderSessionSnapshot;
  getStatus(): ProviderSessionStatus;
  /** Native work that outlives a requested turn prevents idle session release. */
  hasBackgroundWork?(): boolean;
  /** Native work that dies with the session, such as a background shell, prevents idle release without making the conversation busy. */
  blocksIdleRelease?(): boolean;
  /** Recent denied actions eligible for an explicit user-approved retry in this session. */
  getReviewDenials?(): readonly (ProviderApprovalDecisionOption & { readonly action: ProviderActionSummary; approve(): Promise<boolean> })[];
  /**
   * Current native query commands; undefined means no authoritative snapshot is available.
   * Reading never starts provider work. Implementations emit commands_changed when it changes or clears.
   */
  getCommandSnapshot?(): readonly SlashCommand[] | undefined;
  /**
   * Live native background tasks (agents, shells, monitors, workflows) of this session's process.
   * Reading never starts provider work. Implementations emit background_tasks_changed when it changes or clears.
   */
  getBackgroundTasks?(): readonly ProviderBackgroundTask[];
  /** Asks the provider to stop one live background task; the task leaves the live set when the provider reports it ended. */
  stopBackgroundTask?(taskId: string): Promise<void>;
  /**
   * Reads the end of a background shell or monitor's output without starting a model turn, while
   * it runs and once after it ends. Null when this task has no readable output.
   */
  readBackgroundTaskOutput?(taskId: string): Promise<ProviderBackgroundTaskOutput | null>;
  onEvent(listener: (event: ProviderSessionEvent) => void): () => void;
  dispose(): Promise<void>;
}

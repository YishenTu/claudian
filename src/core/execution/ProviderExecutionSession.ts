import type { SlashCommand } from '../types';
import type { ProviderId } from '../types/provider';
import type { ProviderBackgroundTask } from './ProviderBackgroundTask';
import type {
  ProviderExecutionEvent,
  ProviderSessionEvent,
} from './ProviderExecutionEvent';
import type { ProviderExecutionRequest } from './ProviderExecutionRequest';
import type { ProviderActionSummary, ProviderApprovalDecisionOption } from './ProviderInteractionPort';
import type { ProviderSessionSnapshot } from './ProviderSessionSnapshot';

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
 * A mutation reported by the execution path that performed it. The request id belongs
 * to Claudian. A native checkpoint, when supplied, belongs to the provider.
 */
export type ProviderNativeHistoryWrite =
  | { readonly kind: 'turn'; readonly turnId: string; readonly nativeCheckpointId?: string }
  | { readonly kind: 'automatic' | 'approval' | 'rewind' | 'branch' };

export type ProviderNativeHistoryChange = 'local' | 'pending' | 'external' | 'unknown';

/** Evidence from one live provider binding, valid only for the duration of a revision read. */
export interface ProviderNativeHistoryCheck {
  /**
   * Identity of an exclusive native writer lease held throughout this read of this store.
   * Issue a new symbol on every acquisition, even if the process and session id are reused.
   * Return undefined if the lease ended or the revision belongs to a different store.
   */
  exclusiveWriter?(revision: string): symbol | undefined;
  /**
   * Only claim a completely local delta. A write identifies the operation being settled
   * or a prior one whose append has not yet been observed. Pending preserves the old
   * checkpoint while an event is in flight. Unknown delegates to the caller's policy
   * for providers that cannot identify the author of this kind of change.
   * Reject a failed lookup. Never return unknown for a transport failure.
   * Inspect the whole range so a known foreign write wins over partial evidence.
   */
  classify(previous: string, current: string, write?: ProviderNativeHistoryWrite, signal?: AbortSignal): ProviderNativeHistoryChange | Promise<ProviderNativeHistoryChange>;
  /** Whether the native session that supplied the evidence is still loaded. */
  isCurrent?(): boolean;
  dispose(): void;
}

export const NO_NATIVE_HISTORY_EVIDENCE: ProviderNativeHistoryCheck = {
  classify: () => 'unknown',
  dispose() {},
};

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
  /** Open before reading native history so a concurrent provider event cannot erase its attribution. */
  beginNativeHistoryCheck?(): ProviderNativeHistoryCheck;
  /** Native work that outlives a requested turn prevents idle session release. */
  hasBackgroundWork?(): boolean;
  /** Temporary native constraint on starting a mailbox turn. Publish a session state change when it clears. */
  blocksSessionMessage?(permissionMode?: string): boolean;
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
  onEvent(listener: (event: ProviderSessionEvent) => void): () => void;
  dispose(): Promise<void>;
}

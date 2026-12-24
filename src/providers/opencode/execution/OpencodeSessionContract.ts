import type { ProviderAsyncSubagentCompletedEvent, ProviderBackgroundOutputEvent, ProviderBackgroundTask, ProviderExecutionRequest, ProviderNativeHistoryCheck, ProviderSessionConfig } from '@/core/execution';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import type { ForkSource, SubagentProgress, TurnStats } from '@/core/types';

import type { OpencodeTurnSelector } from '../history/OpencodeTurnStats';
import type { OpencodeNativeModel } from '../http/OpencodeNativeModelCatalog';
import type { OpencodePrompt } from '../runtime/buildOpencodePrompt';
import type { OpencodeExecutionProfile } from '../runtime/OpencodeExecutionAgents';

type WithoutScope<T> = T extends unknown ? Omit<T, 'scope'> : never;
export type OpencodeNativeOutput = WithoutScope<ProviderBackgroundOutputEvent>;

export interface OpencodeKernelConnectOptions {
  readonly profile: OpencodeExecutionProfile;
  /** Literal instructions, fixed for the kernel's lifetime. */
  readonly systemPrompt: string;
  /** The native session `openSession` resumes; its binding is checked before any server starts. */
  readonly resumeSessionId?: string;
}

export interface OpencodeNativeSessionInfo {
  readonly sessionId: string;
  readonly databasePath: string | null;
  /** The kernel server's enabled native model catalog when the session opened; it may still be populating. */
  readonly models: readonly OpencodeNativeModel[];
}

export interface OpencodeModelLookup {
  /** Undefined when the catalog still lacks the model once the lookup gives up. */
  readonly model?: OpencodeNativeModel;
  /** The re-read catalog, present only when the snapshot lacked the model. */
  readonly models?: readonly OpencodeNativeModel[];
}

export interface OpencodePromptResult {
  readonly stopReason?: 'end_turn' | 'cancelled';
  readonly userMessageId?: string | null;
}

export interface OpencodeSessionKernelOptions {
  readonly onRetired?: () => void;
  /** The kernel's launch is no longer the default, so its metadata cannot be published. */
  readonly onSuperseded?: () => void;
  readonly onNativeWorkChanged?: () => void;
  /** The kernel's live background jobs changed; read them through `backgroundTasks`. */
  readonly onBackgroundTasksChanged?: () => void;
  readonly openNativeInteraction?: () => { turnId: string; close(): void } | undefined;
  readonly onNativeTaskStarted?: (sessionId: string, originatingTurnId: string) => string | undefined;
  /** `childEnded` marks the last completion of a child with no background spawn left. */
  readonly onNativeTaskCompleted?: (event: Omit<ProviderAsyncSubagentCompletedEvent, 'scope'>, childEnded: boolean) => void;
  readonly onNativeOutput?: (event: OpencodeNativeOutput, childSessionId?: string) => void;
  readonly onNativeSubagentProgress?: (progress: SubagentProgress) => void;
  readonly onNativeTurn?: (status: 'started' | 'completed', error?: string, requested?: boolean) => void;
  readonly config: ProviderSessionConfig;
  readonly forkSource?: ForkSource;
  readonly databasePath?: string;
  readonly getActiveTurnId: () => string | null;
  readonly onClosed: (error: Error) => void;
  readonly host: ProviderRuntimeHost;
  readonly sessionInstanceId: string;
}

export interface OpencodePromptRun extends Pick<ProviderExecutionRequest, 'toolPolicy' | 'signal'> {
  /**
   * Replies `once` to managed permission requests of this run and the children it launches,
   * like OpenCode's `--auto`; `deny` rules never ask.
   */
  readonly autoApprove: boolean;
}

export interface OpencodeSessionKernel {
  beginNativeHistoryCheck?(): ProviderNativeHistoryCheck;
  readonly hasNativeWork: boolean;
  /** The submitted prompt's id once OpenCode admitted it, until its user boundary is announced. */
  readonly unannouncedPromptId: string | undefined;
  /** Live subagents and shells of this session's tree, including ones earlier runs left running. */
  readonly backgroundTasks: readonly ProviderBackgroundTask[];
  stopBackgroundTask(taskId: string): Promise<void>;
  whenIdle(): Promise<void>;
  connect(options: OpencodeKernelConnectOptions): Promise<void>;
  openSession(resumeSessionId?: string): Promise<OpencodeNativeSessionInfo>;
  /** Looks up `<providerID>/<id>`, re-reading a snapshot that lacks it while the catalog is empty or briefly after it lists models. */
  findModel(rawModelId: string): Promise<OpencodeModelLookup>;
  /** Selects a Claudian agent profile, or a native agent ID it does not own. */
  setAgent(sessionId: string, agent: string): Promise<void>;
  /** Selects `<providerID>/<id>`; an omitted variant selects the model's native default. */
  setModel(sessionId: string, rawModelId: string, variant?: string): Promise<void>;
  /** Only the prompt's typed input (`userTextLength`) carries native mentions the kernel may resolve. */
  prompt(sessionId: string, input: OpencodePrompt, run?: OpencodePromptRun): Promise<OpencodePromptResult>;
  /** Reads a completed turn's statistics from native history, when it reports them. */
  readTurnStats(sessionId: string, turn: OpencodeTurnSelector): Promise<TurnStats | undefined>;
  /** Hands input to the running requested prompt under the neutral steer contract. */
  steer(sessionId: string, input: OpencodePrompt): Promise<boolean>;
  cancel(sessionId: string): void;
  dispose(): Promise<void>;
}

export class OpencodeSessionMissingError extends Error {
  readonly name = 'OpencodeSessionMissingError';

  constructor(
    readonly sessionId: string,
    readonly providerError: unknown,
  ) {
    super(providerError instanceof Error
      ? providerError.message
      : 'OpenCode session is missing');
  }
}

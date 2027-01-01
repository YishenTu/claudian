import type { ProviderToolPolicy } from '@/core/execution';
import { isSessionToolPolicyAllowed } from '@/core/execution/ProviderSessionToolPort';
import { t } from '@/i18n/i18n';
import type {
  Thread,
  ThreadForkResult,
  ThreadResumeResult,
  ThreadRevertResult,
  ThreadStartResult,
  Turn,
} from '@/providers/codex/runtime/codexAppServerTypes';
import type { CodexRPCTransport } from '@/providers/codex/runtime/CodexRPCTransport';
import type { CodexSessionToolServer } from '@/providers/codex/runtime/CodexSessionToolServer';
import type { CodexThreadScope } from '@/providers/codex/runtime/CodexThreadScope';
import {
  CODEX_WORKSPACE_DEPENDENCY_TOOL_NAME,
  CODEX_WORKSPACE_DEPENDENCY_TOOL_NAMESPACE,
  CODEX_WORKSPACE_DEPENDENCY_TOOL_VERSION,
} from '@/providers/codex/runtime/CodexWorkspaceDependencyTool';
import type { CodexPendingForkTarget, CodexProviderState } from '@/providers/codex/types';
import { trimmedStringOrNull } from '@/utils/plainData';

import type { CodexActiveRun } from './CodexActiveRun';
import type { CodexSessionConnection } from './CodexSessionConnection';
import { type CodexPolicy, sandboxModeOf } from './codexTurnConfig';

const LEGACY_WORKSPACE_DEPENDENCY_INSTRUCTIONS =
  'This thread predates Claudian client-hosted workspace dependency tools. Do not emulate load_workspace_dependencies or install replacement dependencies.';

export type CodexForkSource = NonNullable<CodexProviderState['forkSource']>;

/** The native thread configuration a run requires. */
export interface CodexThreadRequest {
  readonly model: string;
  readonly policy: CodexPolicy;
  readonly serviceTier: string | null;
  readonly baseInstructions: string;
  readonly persistExtendedHistory: boolean;
  readonly toolPolicy: ProviderToolPolicy;
}

/** The session's durable native thread identity when a run starts binding. */
export interface CodexThreadIdentity {
  readonly threadId: string | null;
  readonly sessionFilePath: string | null;
  readonly workspaceDependencyToolVersion: number | null;
  readonly sessionToolVersion: number | null;
}

export interface CodexEnsuredThread {
  threadId: string;
  sessionFilePath: string | null;
}

export interface CodexThreadBinderHost {
  /** An existing thread was resumed into the current process. */
  threadResumed(thread: Thread): void;
  /** thread/start created the session's native thread. */
  threadStarted(run: CodexActiveRun, identity: CodexThreadIdentity & { threadId: string }): void;
  /** A fork child exists; its identity is durable before the child is resumed. */
  forkTargetAdopted(run: CodexActiveRun, target: CodexPendingForkTarget): void;
  /** The pending fork was materialized at its checkpoint. */
  forkConsumed(run: CodexActiveRun): void;
}

type Fork =
  | { phase: 'pending'; source: CodexForkSource }
  | { phase: 'creating'; source: CodexForkSource; identity: Promise<CodexPendingForkTarget> }
  | { phase: 'adopted'; source: CodexForkSource; target: CodexPendingForkTarget };

interface LoadedThread {
  readonly threadId: string;
  readonly baseInstructions: string;
  readonly supportsApprovalReviewer: boolean;
  sandbox: string | null;
}

/**
 * Starts, resumes, or forks the session's native thread through the attached
 * thread scope before a turn targets it, and tracks what that generation has loaded.
 */
export class CodexThreadBinder {
  #fork: Fork | undefined;
  // Setup spans child creation, adoption, resume and revert. Detach only waits for identity.
  #forkSetupPromise: Promise<CodexEnsuredThread> | null = null;
  #loadedThread: LoadedThread | null = null;

  constructor(
    private readonly host: CodexThreadBinderHost,
    private readonly connection: CodexSessionConnection,
    pendingFork: CodexForkSource | undefined,
    pendingForkTarget: CodexPendingForkTarget | undefined,
    private readonly sessionToolServer: CodexSessionToolServer | null = null,
  ) {
    if (pendingFork) {
      this.#fork = pendingForkTarget
        ? { phase: 'adopted', source: pendingFork, target: pendingForkTarget }
        : { phase: 'pending', source: pendingFork };
    }
  }

  get pendingFork(): CodexForkSource | undefined {
    return this.#fork?.source;
  }

  get pendingForkTarget(): CodexPendingForkTarget | undefined {
    return this.#fork?.phase === 'adopted' ? this.#fork.target : undefined;
  }

  get supportsApprovalReviewer(): boolean {
    return this.#loadedThread?.supportsApprovalReviewer ?? false;
  }

  get loadedThreadSandbox(): string | null {
    return this.#loadedThread?.sandbox ?? null;
  }

  get hasForkSetup(): boolean {
    return this.#forkSetupPromise !== null;
  }

  /** An override can take effect without an acknowledgement. Only confirm it on the original load. */
  beginSandboxOverride(mode: string): () => void {
    const loaded = this.#loadedThread;
    if (!loaded) return () => {};
    const pending = { ...loaded, sandbox: null };
    this.#loadedThread = pending;
    return () => {
      if (this.#loadedThread === pending) this.#loadedThread = { ...pending, sandbox: mode };
    };
  }

  unload(): void {
    this.#loadedThread = null;
  }

  /**
   * Resume by id: after a revert the original rollout still exists but is no longer current. A check
   * that fails before the revert declines with its reason; a throw means Codex may have reverted.
   */
  async rewindTurn(
    threadId: string, userId: string, isCurrent: () => boolean,
  ): Promise<{ path: string } | { error: string }> {
    const scope = this.connection.scope!;
    const transport = this.connection.transport!;
    const { thread } = this.#loadedThread?.threadId === threadId
      ? await transport.request<{ thread: Thread }>('thread/read', { threadId, includeTurns: false })
      : await scope.open<ThreadResumeResult>('thread/resume', { threadId, excludeTurns: true });
    if (thread.id !== threadId || !isCurrent()) return { error: t('chat.rewind.targetMissing') };
    if (thread.historyMode !== 'paginated') return { error: t('chat.rewind.legacyCodex') };
    if (thread.status.type === 'active') return { error: t('chat.rewind.busy') };

    let cursor: string | null = null;
    do {
      const page: { data: Turn[]; nextCursor?: string | null } = await transport.request('thread/turns/list', {
        threadId, sortDirection: 'asc', itemsView: 'full', limit: 32, cursor,
      });
      for (const turn of page.data) {
        const users = turn.items.filter(item => item.type === 'userMessage');
        // Live prompts carry item IDs. Earlier saved prompts can carry the enclosing turn ID.
        // A turn ID alone cannot distinguish the original prompt from a steer in that turn.
        if (users[0]?.id === userId || (turn.id === userId && users.length === 1)) {
          if (!isCurrent()) return { error: t('chat.rewind.busy') };
          return { path: await this.#revertBeforeTurn(transport, threadId, turn.id) };
        }
      }
      cursor = page.nextCursor ?? null;
    } while (cursor && isCurrent());
    return { error: t('chat.rewind.targetMissing') };
  }

  async ensureThread(
    run: CodexActiveRun,
    request: CodexThreadRequest,
    identity: CodexThreadIdentity,
    isCurrent: () => boolean,
  ): Promise<CodexEnsuredThread> {
    const scope = this.connection.scope!;
    if (identity.threadId) scope.claim(identity.threadId);
    if (
      this.pendingFork
      && (this.pendingForkTarget !== undefined || !identity.threadId)
    ) {
      return this.#ensureForkThread(run, request, identity, isCurrent);
    }

    if (
      identity.threadId
      && (
        this.#loadedThread?.threadId !== identity.threadId
        || this.#loadedThread.baseInstructions !== request.baseInstructions
      )
    ) {
      if (request.persistExtendedHistory === false) {
        throw new Error('This non-persistent Codex session cannot be restored after its configuration changes. Start a new side chat.');
      }
      const sessionToolConfig = await this.#sessionToolConfig(request, identity, isCurrent);
      const result = await scope.open<ThreadResumeResult>('thread/resume', {
        ...this.#resumeParams(identity.threadId, request, identity.workspaceDependencyToolVersion === null),
        ...sessionToolConfig,
      });
      this.host.threadResumed(result.thread);
      this.#recordLoadedThread(result, request);
      return {
        threadId: result.thread.id,
        sessionFilePath: this.connection.toHostPath(result.thread.path),
      };
    }

    if (identity.threadId) {
      return {
        threadId: identity.threadId,
        sessionFilePath: identity.sessionFilePath,
      };
    }

    const sessionToolConfig = await this.#sessionToolConfig(request, identity, isCurrent);
    // Only provider-default threads get dynamic tools.
    const dynamicTools = shouldExposeDynamicTools(request.toolPolicy)
      ? this.connection.dynamicToolRegistry.getThreadStartSpecs()
      : [];
    const result = await scope.open<ThreadStartResult>(
      'thread/start',
      {
        ...this.#threadConfig(request, request.baseInstructions),
        cwd: this.connection.targetWorkingDirectory(),
        ...(request.persistExtendedHistory === false
          ? { ephemeral: true }
          : {}),
        persistExtendedHistory: request.persistExtendedHistory,
        ...(dynamicTools.length > 0 ? { dynamicTools } : {}),
        ...sessionToolConfig,
      },
    );
    this.#recordLoadedThread(result, request);
    const sessionFilePath = this.connection.toHostPath(result.thread.path);
    this.host.threadStarted(run, {
      threadId: result.thread.id,
      sessionFilePath,
      sessionToolVersion: null,
      workspaceDependencyToolVersion: dynamicTools.some(spec =>
        spec.namespace === CODEX_WORKSPACE_DEPENDENCY_TOOL_NAMESPACE
        && spec.name === CODEX_WORKSPACE_DEPENDENCY_TOOL_NAME
      )
        ? CODEX_WORKSPACE_DEPENDENCY_TOOL_VERSION
        : null,
    });
    return {
      threadId: result.thread.id,
      sessionFilePath,
    };
  }

  /** Settles an in-flight fork request so its child identity is retained. */
  async settleForkIdentity(): Promise<void> {
    if (this.#fork?.phase !== 'creating') return;
    try {
      await this.#fork.identity;
    } catch {
      // A rejected fork request exposes no child identity to retain.
    }
  }

  async settleForkSetup(): Promise<void> {
    const setup = this.#forkSetupPromise;
    if (!setup) return;
    try {
      await setup;
    } catch {
      // The active run owns error or cancellation projection.
    }
  }

  #ensureForkThread(
    run: CodexActiveRun,
    request: CodexThreadRequest,
    identity: CodexThreadIdentity,
    isCurrent: () => boolean,
  ): Promise<CodexEnsuredThread> {
    if (this.#forkSetupPromise) return this.#forkSetupPromise;
    const transport = this.connection.transport;
    const scope = this.connection.scope;
    if (!transport || !scope || !this.pendingFork) {
      return Promise.reject(new Error('Codex fork setup is not available.'));
    }

    const setup = this.#materializeForkThread(run, request, identity, isCurrent, transport, scope);
    this.#forkSetupPromise = setup;
    const clear = () => {
      if (this.#forkSetupPromise === setup) this.#forkSetupPromise = null;
    };
    void setup.then(clear, clear);
    return setup;
  }

  async #materializeForkThread(
    run: CodexActiveRun,
    request: CodexThreadRequest,
    identity: CodexThreadIdentity,
    isCurrent: () => boolean,
    transport: CodexRPCTransport,
    scope: CodexThreadScope,
  ): Promise<CodexEnsuredThread> {
    const fork = this.pendingFork;
    if (!fork) throw new Error('Codex fork source is not available.');

    const sessionToolConfig = await this.#sessionToolConfig(request, identity, isCurrent);
    let target = this.pendingForkTarget;
    if (!target) {
      target = await this.#resolveForkIdentity(run, fork, scope, request, request.persistExtendedHistory === false ? {
        ephemeral: true,
        excludeTurns: true,
        lastTurnId: fork.resumeAt,
        ...this.#threadConfig(request, withLegacyToolInstructions(request.baseInstructions)),
        persistExtendedHistory: false,
        ...sessionToolConfig,
      } : { lastTurnId: fork.resumeAt });
    }

    if (!isCurrent()) {
      throw new Error('Codex fork setup was interrupted after child adoption.');
    }

    if (request.persistExtendedHistory === false) {
      // thread/fork already loaded the ephemeral child at the captured checkpoint.
      this.#loadedThread ??= {
        threadId: target.threadId, baseInstructions: request.baseInstructions, sandbox: null, supportsApprovalReviewer: false,
      };
      this.#consumePendingFork(run);
      return { threadId: target.threadId, sessionFilePath: null };
    }

    const resumeResult = await scope.open<ThreadResumeResult>(
      'thread/resume',
      { ...this.#resumeParams(target.threadId, request, true), ...sessionToolConfig },
    );
    if (!isCurrent()) {
      throw new Error('Codex fork setup was interrupted while resuming the child.');
    }
    if (resumeResult.thread.id !== target.threadId) {
      throw new Error('Codex resumed a different thread than the owned fork target.');
    }

    this.#recordLoadedThread(resumeResult, request);
    const checkpointIndex = resumeResult.thread.turns.findIndex(
      turn => turn.id === fork.resumeAt,
    );
    if (checkpointIndex < 0) {
      throw new Error(`Fork checkpoint not found: ${fork.resumeAt}`);
    }
    // Children adopted before thread/fork received lastTurnId still carry later turns.
    const firstLaterTurn = resumeResult.thread.turns[checkpointIndex + 1];
    let sessionFilePath = this.connection.toHostPath(resumeResult.thread.path) ?? target.sessionFilePath ?? null;
    if (firstLaterTurn) {
      sessionFilePath = await this.#revertBeforeTurn(transport, target.threadId, firstLaterTurn.id);
      if (!isCurrent()) throw new Error('Codex fork setup was interrupted while reverting the child.');
    }

    this.#consumePendingFork(run);
    return {
      threadId: target.threadId,
      sessionFilePath,
    };
  }

  async #revertBeforeTurn(transport: CodexRPCTransport, threadId: string, beforeTurnId: string): Promise<string> {
    const { thread } = await transport.request<ThreadRevertResult>('thread/revert', { threadId, beforeTurnId });
    const path = this.connection.toHostPath(thread.path);
    if (thread.id !== threadId || !path) throw new Error(t('chat.rewind.targetMissing'));
    return path;
  }

  #resolveForkIdentity(
    run: CodexActiveRun,
    fork: CodexForkSource,
    scope: CodexThreadScope,
    request: CodexThreadRequest,
    overrides: Record<string, unknown>,
  ): Promise<CodexPendingForkTarget> {
    if (this.#fork?.phase === 'creating') return this.#fork.identity;

    const pathMapper = this.connection.pathMapper;
    const identity = scope.open<ThreadForkResult>(
      'thread/fork',
      { threadId: fork.sessionId, ...overrides },
    ).then((forkResult) => {
      const threadId = trimmedStringOrNull(forkResult.thread.id);
      if (!threadId) {
        throw new Error('Codex fork did not return a child thread ID.');
      }
      const sessionFilePath = forkResult.thread.path
        ? pathMapper?.toHostPath(forkResult.thread.path) ?? forkResult.thread.path
        : null;
      const target: CodexPendingForkTarget = {
        threadId,
        ...(sessionFilePath
          ? { sessionFilePath }
          : {}),
      };
      if (!request.persistExtendedHistory) this.#recordLoadedThread(forkResult, request);
      this.#fork = { phase: 'adopted', source: fork, target };
      this.host.forkTargetAdopted(run, target);
      return target;
    });
    this.#fork = { phase: 'creating', source: fork, identity };
    void identity.catch(() => {
      if (this.#fork?.phase === 'creating') this.#fork = { phase: 'pending', source: fork };
    });
    return identity;
  }

  #consumePendingFork(run: CodexActiveRun): void {
    this.#fork = undefined;
    this.host.forkConsumed(run);
  }

  /**
   * Codex drops this configuration when it unloads a thread and never copies it to a fork, so every load sends it.
   * A thread with its own session tool specs would offer the model a second copy.
   */
  async #sessionToolConfig(
    request: CodexThreadRequest,
    identity: CodexThreadIdentity,
    isCurrent: () => boolean,
  ): Promise<{ config?: Record<string, unknown> }> {
    const launch = this.connection.launchSpec;
    if (!this.sessionToolServer || !launch || !isSessionToolPolicyAllowed(request.toolPolicy)) return {};
    // Claudian's chat instructions govern delegation, including on threads with legacy tool specs.
    const hint = this.connection.supportsMultiAgentModeHint
      ? { 'features.multi_agent_v2.multi_agent_mode_hint_text': '' }
      : undefined;
    if (identity.sessionToolVersion !== null) return hint ? { config: hint } : {};
    const server = await this.sessionToolServer.threadConfig(launch);
    if (!isCurrent()) throw new Error('Codex thread setup was interrupted.');
    return { config: { ...server, ...hint } };
  }

  /** Thread configuration shared by thread/start, thread/resume, and ephemeral thread/fork. */
  #threadConfig(request: CodexThreadRequest, baseInstructions: string): Record<string, unknown> {
    return {
      model: request.model,
      approvalPolicy: request.policy.approvalPolicy,
      approvalsReviewer: request.policy.approvalsReviewer,
      sandbox: request.policy.sandbox,
      serviceTier: request.serviceTier,
      baseInstructions,
      experimentalRawEvents: true,
    };
  }

  /** Threads that predate client-hosted dependency tools are told not to emulate them. */
  #resumeParams(
    threadId: string,
    request: CodexThreadRequest,
    predatesWorkspaceDependencyTools: boolean,
  ): Record<string, unknown> {
    return {
      threadId,
      ...this.#threadConfig(
        request,
        predatesWorkspaceDependencyTools
          ? withLegacyToolInstructions(request.baseInstructions)
          : request.baseInstructions,
      ),
      persistExtendedHistory: request.persistExtendedHistory,
    };
  }

  #recordLoadedThread(result: ThreadStartResult, request: CodexThreadRequest): void {
    // Older servers may ignore unknown request fields. Verify automatic review in the response.
    this.#loadedThread = {
      threadId: result.thread.id,
      baseInstructions: request.baseInstructions,
      sandbox: sandboxModeOf(result.sandbox),
      supportsApprovalReviewer: typeof result.approvalsReviewer === 'string'
        && (request.policy.approvalsReviewer !== 'auto_review' || result.approvalsReviewer === 'auto_review'),
    };
  }
}

function withLegacyToolInstructions(baseInstructions: string): string {
  return `${baseInstructions}\n\n${LEGACY_WORKSPACE_DEPENDENCY_INSTRUCTIONS}`;
}

function shouldExposeDynamicTools(policy: ProviderToolPolicy): boolean {
  return policy.kind === 'provider-default';
}

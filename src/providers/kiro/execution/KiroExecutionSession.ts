import { randomUUID } from 'node:crypto';

import { t } from '@/i18n/i18n';
import {
  type ACPAvailableCommand,
  ACPInteractionController,
  ACPNativeOwnerSlot,
  type ACPNewSessionRequest,
  type ACPPromptRequest,
  type ACPPromptResponse,
  ACPRequestedTurn,
  type ACPRequestPermissionRequest,
  type ACPRequestPermissionResponse,
  type ACPSessionNotification,
  type ACPUsage,
  allowACPPermission,
  buildACPUsageInfo,
  CANCELLED_ACP_PERMISSION_RESPONSE,
  normalizeACPAvailableCommands,
} from '@/providers/acp';

import {
  type ProviderExecutionErrorCategory,
  type ProviderExecutionRequest,
  type ProviderExecutionRun,
  type ProviderExecutionSession,
  type ProviderInteractionDismissReason,
  type ProviderSessionConfig,
  type ProviderSessionEvent,
  type ProviderSessionInvalidation,
  type ProviderSessionSnapshot,
  type ProviderSessionStatus,
  RequestedRunChannel,
  SessionSnapshotState,
} from '../../../core/execution';
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import type { SlashCommand, TurnStats } from '../../../core/types';
import { decodeKiroConfig } from '../config';
import type { KiroMCPStatus } from '../normalization/KiroMCPStatus';
import { createKiroToolStreamAdapter } from '../normalization/kiroToolNormalization';
import { decideKiroPermission } from '../permissionModes';
import { KIRO_PROVIDER_ID } from '../types';
import {
  type KiroExecutionNativeConnection,
  type KiroExecutionNativeFactory,
} from './KiroExecutionBackend';
import { KiroExecutionNativeConnectionImpl } from './KiroExecutionNativeConnection';

interface KiroExecutionSessionOptions {
  readonly nativeFactory?: KiroExecutionNativeFactory;
}

/** The session a process has loaded, and what it was loaded with. */
interface KiroLoadedSession {
  readonly id: string;
  readonly cwd: string;
}

/** A prompt Kiro received: `settled` once it answers. */
interface SentPrompt {
  readonly settled: Promise<void>;
  response?: ACPPromptResponse;
  answeredCancelled?: boolean;
}

interface ActiveExecution {
  readonly abortController: AbortController;
  readonly promptId: string;
  sent?: SentPrompt;
  readonly request: ProviderExecutionRequest;
  readonly run: RequestedRunChannel;
  readonly turn: ACPRequestedTurn;
  promptUsage: ACPUsage | null;
  observedTurnCompletions: number;
  requiredTurnCompletions: number;
  readonly toolCallIds: Set<string>;
}

interface KiroNativeOwner {
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  closeUnsubscribe: () => void;
  commandsBySession: Map<string, SlashCommand[]>;
  initialized: boolean;
  /** The model id last applied via `setConfigOption`, to avoid resending it unchanged. */
  lastAppliedModelKey: string | null;
  /** Whether this process already applied the Plan permission mode's native `mode` hint. */
  lastAppliedPermissionModeHint: 'plan' | null;
  loaded: KiroLoadedSession | null;
  /**
   * MCP servers waiting for an OAuth sign-in, by server name. The sign-in URL belongs to this process
   * (see `KiroMCPStatus.ts`), so a new process starts empty; `shown` records that a turn displayed it.
   */
  readonly mcpAuthorizations: Map<string, { readonly url: string; shown: boolean }>;
  readonly native: KiroExecutionNativeConnection;
  notificationUnsubscribe: () => void;
  shutdownFlight: Promise<void> | null;
}

/**
 * Kiro execution session.
 *
 * Manages communication with kiro-cli via ACP for a single conversation.
 * Handles process lifecycle, session creation, and prompt execution.
 */
export class KiroExecutionSession implements ProviderExecutionSession {
  readonly providerId = KIRO_PROVIDER_ID;
  readonly sessionInstanceId = randomUUID();

  private active: ActiveExecution | null = null;
  private disposed = false;
  private disposalFlight: Promise<void> | null = null;
  private cancellationFlight: Promise<void> | null = null;
  private providerSessionId: string | undefined;
  private quarantineGeneration = 0;
  private nativeConversationContextEstablished: boolean;

  private readonly nativeSlot = new ACPNativeOwnerSlot<KiroNativeOwner>((owner, wasCurrent) => {
    if (wasCurrent) {
      owner.closeUnsubscribe();
      owner.notificationUnsubscribe();
    }
    owner.shutdownFlight ??= Promise.resolve().then(() => owner.native.shutdown());
    return owner.shutdownFlight;
  });

  private readonly interactionController: ACPInteractionController;
  private readonly state: SessionSnapshotState;
  private readonly nativeFactory: KiroExecutionNativeFactory;

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly config: ProviderSessionConfig,
    private readonly options: KiroExecutionSessionOptions,
  ) {
    this.providerSessionId = config.resumeSeed?.providerSessionId;
    this.nativeConversationContextEstablished = Boolean(this.providerSessionId);

    this.state = new SessionSnapshotState({
      providerId: this.providerId,
      providerState: {},
      readProviderSessionId: () => this.providerSessionId,
      sessionInstanceId: this.sessionInstanceId,
    });

    this.interactionController = new ACPInteractionController({
      getTurnId: () => this.#interactionTurnId(),
      interactionPort: config.interactionPort,
      sessionInstanceId: this.sessionInstanceId,
    });

    this.nativeFactory = options.nativeFactory ?? {
      create: nativeOptions => new KiroExecutionNativeConnectionImpl(nativeOptions),
    };
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.disposed) throw new Error('Kiro execution session is disposed.');
    if (this.active) throw new Error('Kiro execution session is already executing.');

    const run = new RequestedRunChannel({
      onCancel: source => {
        void this.#cancelRun(run, source === 'abort-signal' ? 'aborted' : 'cancelled');
      },
      sessionInstanceId: this.sessionInstanceId,
    });

    const active: ActiveExecution = {
      abortController: new AbortController(),
      promptId: randomUUID(),
      promptUsage: null,
      observedTurnCompletions: 0,
      requiredTurnCompletions: 1,
      request,
      toolCallIds: new Set(),
      run,
      turn: new ACPRequestedTurn({
        onAccept: () => {
          if (this.nativeConversationContextEstablished) return;
          this.nativeConversationContextEstablished = true;
          this.#updateSnapshot('executing');
          this.#emitCurrentSnapshot();
        },
        run,
        toolStreamAdapter: createKiroToolStreamAdapter(),
      }),
    };

    this.active = active;
    this.#updateSnapshot('executing');
    this.#emitCurrentSnapshot();
    run.attachAbortSignal(request.signal);

    if (!run.isCancellationRequested) {
      void this.#performExecution(active);
    }

    return run;
  }

  cancel(): void {
    if (this.active) {
      this.active.run.cancel();
      return;
    }
    const sessionId = this.providerSessionId;
    if (sessionId) {
      this.nativeSlot.current?.native.cancel(sessionId);
    }
  }

  getSnapshot(): ProviderSessionSnapshot {
    return this.state.getSnapshot();
  }

  getStatus(): ProviderSessionStatus {
    return this.state.status;
  }

  onEvent(listener: (event: ProviderSessionEvent) => void): () => void {
    return this.state.onEvent(listener);
  }

  getCommandSnapshot(): readonly SlashCommand[] | undefined {
    const owner = this.nativeSlot.current;
    const sessionId = this.providerSessionId;
    if (!owner || !sessionId) return undefined;
    return owner.commandsBySession.get(sessionId)?.map(command => ({ ...command }));
  }

  dispose(): Promise<void> {
    if (this.disposalFlight) return this.disposalFlight;
    this.disposed = true;
    this.quarantineGeneration += 1;

    this.disposalFlight = (async () => {
      try {
        const active = this.active;
        if (active) await this.#cancelRun(active.run, 'session-disposed');
        if (this.cancellationFlight) await this.cancellationFlight;
        await this.#shutdownNative();
      } finally {
        this.interactionController.dispose();
        this.state.clearListeners();
        this.#updateSnapshot('disposed');
      }
    })();

    return this.disposalFlight;
  }

  // --- Private methods ---

  async #performExecution(active: ActiveExecution): Promise<void> {
    let unsubscribeClose: (() => void) | undefined;

    try {
      if (this.cancellationFlight) await this.cancellationFlight;
      if (this.#isCancellationRequested(active)) return;

      const native = await this.#ensureNative(active);
      if (this.#isCancellationRequested(active)) return;

      const sessionId = await this.#ensureSession(native, active.request, active);
      if (this.#isCancellationRequested(active)) return;

      await this.#applyModelSelection(native, sessionId, active.request, active);
      if (this.#isCancellationRequested(active)) return;

      await this.#applyPermissionModeHint(native, sessionId, active.request);
      if (this.#isCancellationRequested(active)) return;

      active.turn.beginLiveOutput();
      this.#showMCPAuthorizations(this.#getNativeOwner(native));

      const closed = new Promise<never>((_resolve, reject) => {
        unsubscribeClose = native.onClose?.(error => {
          reject(new Error('Kiro CLI transport closed', { cause: error }));
        });
      });

      const promptBlocks = this.#buildPromptBlocks(active.request);
      const prompt = native.prompt({
        _meta: { promptId: active.promptId },
        prompt: promptBlocks,
        sessionId,
      });

      const sent: SentPrompt = {
        settled: prompt.then(
          response => { sent.answeredCancelled = response.stopReason === 'cancelled'; },
          () => {},
        ),
      };
      active.sent = sent;

      const response = await Promise.race([closed, prompt]);
      if (this.#isCancellationRequested(active)) return;

      this.#acceptPrompt(active);
      sent.response = response;
      active.promptUsage = this.#parsePromptUsage(response);
      this.#finishCompletedIfReady(active);

      await Promise.race([closed, active.run.terminated]);
    } catch (error) {
      if (this.#isCancellationRequested(active)) return;

      const category = this.#classifyError(error);
      const message = this.#describeError(error, category);
      this.#updateSnapshot('invalidated', {
        message,
        reason: category === 'provider-session-missing'
          ? 'provider-session-missing'
          : category === 'transport'
            ? 'transport-closed'
            : 'provider-error',
        recoverable: true,
      });
      this.#emitCurrentSnapshot();
      active.abortController.abort();
      this.#endRun(active, {
        category,
        message,
        recoverable: true,
        type: 'execution_error',
      });
    } finally {
      unsubscribeClose?.();
    }
  }

  async #ensureNative(active?: ActiveExecution): Promise<KiroExecutionNativeConnection> {
    const owner = await this.nativeSlot.ensure(
      current => current.initialized && current.native.isAlive?.() !== false,
      () => this.#startNative(this.quarantineGeneration),
    );
    this.#throwIfCancellationRequested(active);
    return owner.native;
  }

  async #startNative(quarantineGeneration: number): Promise<KiroNativeOwner> {
    const previousOwner = this.nativeSlot.current;
    if (previousOwner) await this.nativeSlot.detach(previousOwner);

    const kiroConfig = decodeKiroConfig(this.host.config, this.host.selection);
    const cliPath = await this.host.resolveCliPath();

    if (!cliPath) {
      throw new Error('Kiro CLI not found. Please install kiro-cli or configure a custom path.');
    }

    const args = ['acp'];
    if (kiroConfig.agentEngine === 'v3') {
      args.push('--agent-engine', 'v3');
    }

    const env = { ...process.env };
    // Parse environment variables from settings
    if (kiroConfig.environmentVariables) {
      for (const line of kiroConfig.environmentVariables.split('\n')) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#')) {
          const eqIndex = trimmed.indexOf('=');
          if (eqIndex > 0) {
            env[trimmed.slice(0, eqIndex)] = trimmed.slice(eqIndex + 1);
          }
        }
      }
    }

    if (quarantineGeneration !== this.quarantineGeneration || this.disposed) {
      throw new Error('Kiro native startup was cancelled.');
    }

    const native = this.nativeFactory.create({
      args,
      command: cliPath,
      cwd: this.config.workingDirectory,
      env,
      requestPermission: (request, signal) => this.#decidePermission(request, signal),
      version: this.host.clientVersion ?? '0.0.0',
    });

    const owner: KiroNativeOwner = {
      command: cliPath,
      args,
      cwd: this.config.workingDirectory,
      env,
      initialized: false,
      lastAppliedModelKey: null,
      lastAppliedPermissionModeHint: null,
      loaded: null,
      mcpAuthorizations: new Map(),
      commandsBySession: new Map(),
      closeUnsubscribe: () => {},
      native,
      notificationUnsubscribe: () => {},
      shutdownFlight: null,
    };

    this.nativeSlot.install(owner);

    try {
      const mcpStatusUnsubscribe = native.onMCPStatus((status) => {
        if (this.#isCurrentNativeOwner(owner)) this.#handleMCPStatus(owner, status);
      });
      const sessionNotificationUnsubscribe = native.onNotification((notification) => {
        if (!this.#isCurrentNativeOwner(owner)) return;

        // Track available commands
        if (notification.update.sessionUpdate === 'available_commands_update') {
          const update = notification.update as { availableCommands: ACPAvailableCommand[] };
          const commands = normalizeACPAvailableCommands(update.availableCommands);
          owner.commandsBySession.set(notification.sessionId, commands);
          if (notification.sessionId === this.providerSessionId) {
            this.state.emit({ type: 'commands_changed' });
          }
        }

        this.#handleNotification(notification);
      });
      owner.notificationUnsubscribe = () => {
        sessionNotificationUnsubscribe();
        mcpStatusUnsubscribe();
      };

      owner.closeUnsubscribe = native.onClose?.(() => {
        if (this.#isCurrentNativeOwner(owner)) {
          // Handle process close
        }
      }) ?? (() => {});

      await native.initialize();

      if (
        quarantineGeneration !== this.quarantineGeneration ||
        this.disposed ||
        !this.#isCurrentNativeOwner(owner)
      ) {
        throw new Error('Kiro native startup was cancelled.');
      }

      owner.initialized = true;
      return owner;
    } catch (error) {
      try {
        await this.nativeSlot.detach(owner);
      } catch {
        // Startup cleanup cannot replace the error that initiated quarantine.
      }
      throw error;
    }
  }

  async #ensureSession(
    native: KiroExecutionNativeConnection,
    request: ProviderExecutionRequest,
    active?: ActiveExecution,
  ): Promise<string> {
    const owner = this.#getNativeOwner(native);

    // If this process already has the session loaded, reuse it.
    if (this.providerSessionId && owner.loaded?.id === this.providerSessionId) {
      return this.providerSessionId;
    }

    // A stored session id from an earlier process (or a prior Obsidian session) needs loading
    // into this fresh native process before it can be prompted again.
    if (this.providerSessionId) {
      const sessionId = this.providerSessionId;
      try {
        await native.loadSession({
          cwd: this.config.workingDirectory,
          mcpServers: [],
          sessionId,
        });
        this.#throwIfCancellationRequested(active);
        owner.loaded = { id: sessionId, cwd: this.config.workingDirectory };
        this.#updateSnapshot('executing');
        return sessionId;
      } catch {
        this.#throwIfCancellationRequested(active);
        // The stored session no longer exists on kiro-cli's side; fall through to a fresh one
        // rather than failing the turn outright.
        this.providerSessionId = undefined;
        this.nativeConversationContextEstablished = false;
      }
    }

    // Create a new session
    const sessionRequest: ACPNewSessionRequest = {
      cwd: this.config.workingDirectory,
      mcpServers: [],
      _meta: {
        kiro: {
          modelId: request.configuration.model,
        },
      },
    };

    const response = await native.newSession(sessionRequest);
    this.#throwIfCancellationRequested(active);

    this.providerSessionId = response.sessionId;
    owner.loaded = { id: response.sessionId, cwd: this.config.workingDirectory };
    this.#updateSnapshot('executing');

    return response.sessionId;
  }

  /**
   * Applies the requested model and reasoning effort over ACP's `session/set_model`, the
   * protocol-standard mechanism (not a CLI launch flag), so switching models mid-conversation
   * doesn't require restarting the native process. A no-op when nothing changed since the last
   * applied selection for this process.
   */
  /**
   * Applies the requested model via ACP's `session/set_config_option` with the model's `configId`
   * (verified against real `kiro-cli acp --agent-engine v3` traffic: `session/set_model` exists in
   * the protocol but a real v3.9.0 build rejects it with an internal "no persistence
   * classification" error; the V3 engine instead exposes models as the `model` entry of its
   * `config_option_update` session notifications, changed the same way as any other config
   * option). A no-op when nothing changed since the last applied selection for this process.
   * Failures are swallowed: an unapplied model preference should not fail the whole turn.
   */
  async #applyModelSelection(
    native: KiroExecutionNativeConnection,
    sessionId: string,
    request: ProviderExecutionRequest,
    active: ActiveExecution,
  ): Promise<void> {
    const modelId = request.configuration.model;
    if (!modelId) return;

    const owner = this.#getNativeOwner(native);
    if (owner.lastAppliedModelKey !== modelId) {
      try {
        await native.setConfigOption({ configId: 'model', sessionId, value: modelId });
        this.#throwIfCancellationRequested(active);
        owner.lastAppliedModelKey = modelId;
      } catch {
        this.#throwIfCancellationRequested(active);
        // Best-effort: an older/newer kiro-cli build may expose this differently.
      }
    }

    // Recorded so a saved conversation can recover its model even if it later leaves the
    // visible/default catalog (see KiroConversationHistoryService.recoverConversationModelSelection).
    if (this.state.providerState.model !== modelId) {
      this.state.setProviderStateValue('model', modelId);
      this.state.bumpRevision();
    }
  }

  /**
   * Best-effort nudge into `kiro-cli`'s own "Plan" workflow mode (verified as a real `mode`
   * config-option value, separate from models, named "Plan-only mode that helps break ideas down
   * into an implementation plan without making any changes") when Claudian's Plan permission mode
   * is selected. This is an enhancement, not a safety mechanism: `#decidePermission`'s rejection of
   * mutating tool calls is what actually enforces Plan mode, regardless of whether this call
   * succeeds, so it never leaves the turn in the Plan permission mode without that protection.
   * Deliberately never switches back out of "plan" on its own: `kiro-cli` has several other
   * workflow modes (spec, bug-fix, autonomous, custom agents) the user may have picked, and
   * guessing a mode to restore risks discarding that choice.
   */
  async #applyPermissionModeHint(
    native: KiroExecutionNativeConnection,
    sessionId: string,
    request: ProviderExecutionRequest,
  ): Promise<void> {
    if (request.configuration.permissionMode !== 'plan') return;
    const owner = this.#getNativeOwner(native);
    if (owner.lastAppliedPermissionModeHint === 'plan') return;
    try {
      await native.setConfigOption({ configId: 'mode', sessionId, value: 'plan' });
      owner.lastAppliedPermissionModeHint = 'plan';
    } catch {
      // Best-effort; the client-side rejection in #decidePermission still applies.
    }
  }

  #buildPromptBlocks(request: ProviderExecutionRequest): ACPPromptRequest['prompt'] {
    const blocks: ACPPromptRequest['prompt'] = [];

    for (const block of request.input) {
      if (block.type === 'text') {
        blocks.push({ type: 'text', text: block.text });
      } else if (block.type === 'image' && block.image.mediaType && block.image.data) {
        blocks.push({
          type: 'image',
          data: block.image.data,
          mimeType: block.image.mediaType,
        });
      }
    }

    // Add conversation history context if this is a fresh session
    if (!this.nativeConversationContextEstablished && request.conversationHistory?.length) {
      const historyContext = this.#buildHistoryContext(request);
      if (historyContext) {
        blocks.unshift({ type: 'text', text: historyContext });
      }
    }

    return blocks;
  }

  #buildHistoryContext(request: ProviderExecutionRequest): string | null {
    if (!request.conversationHistory?.length) return null;

    const lines: string[] = ['<conversation_history>'];
    for (const message of request.conversationHistory) {
      const role = message.role === 'user' ? 'Human' : 'Assistant';
      lines.push(`<${role}>${message.content}</${role}>`);
    }
    lines.push('</conversation_history>');
    lines.push('');
    lines.push('Continue the conversation based on the above history.');

    return lines.join('\n');
  }

  #handleNotification(notification: ACPSessionNotification): void {
    if (notification.sessionId !== this.providerSessionId) return;

    const active = this.active;
    if (!active) return;

    // Use ACPRequestedTurn.handleUpdate to normalize the update
    // It handles all the event mapping and emission internally
    active.turn.handleUpdate(notification.update);
  }

  #handleMCPStatus(owner: KiroNativeOwner, status: KiroMCPStatus): void {
    if (status.sessionId && this.providerSessionId && status.sessionId !== this.providerSessionId) return;
    for (const { server, authorizationUrl } of status.servers) {
      if (!authorizationUrl) owner.mcpAuthorizations.delete(server);
      else if (owner.mcpAuthorizations.get(server)?.url !== authorizationUrl) {
        owner.mcpAuthorizations.set(server, { url: authorizationUrl, shown: false });
      }
    }
    this.#showMCPAuthorizations(owner);
  }

  /** Shows each pending sign-in link once, in the turn that is showing output. */
  #showMCPAuthorizations(owner: KiroNativeOwner): void {
    const active = this.active;
    if (!active?.turn.acceptingLiveOutput || !this.#isCurrentNativeOwner(owner)) return;
    for (const [server, authorization] of owner.mcpAuthorizations) {
      if (authorization.shown) continue;
      authorization.shown = true;
      this.#acceptPrompt(active);
      active.run.emit({
        type: 'notice',
        level: 'warning',
        message: t('chat.kiro.mcpAuthorizationRequired', { server, url: authorization.url }),
      });
    }
  }

  async #decidePermission(
    request: ACPRequestPermissionRequest,
    signal?: AbortSignal,
  ): Promise<ACPRequestPermissionResponse> {
    const active = this.active;

    if (!active || signal?.aborted || this.#isCancellationRequested(active)) {
      return CANCELLED_ACP_PERMISSION_RESPONSE;
    }

    // A passive or read-only turn never grants new permissions, regardless of permission mode.
    const toolPolicyKind = active.request.toolPolicy.kind;
    if (toolPolicyKind === 'passive' || toolPolicyKind === 'read-only') {
      return CANCELLED_ACP_PERMISSION_RESPONSE;
    }

    const decision = decideKiroPermission(
      active.request.configuration.permissionMode,
      request.toolCall.kind,
    );
    if (decision === 'allow') return allowACPPermission(request.options);
    if (decision === 'reject') return CANCELLED_ACP_PERMISSION_RESPONSE;

    return this.interactionController.requestPermission(request, signal);
  }

  #acceptPrompt(active: ActiveExecution): void {
    active.turn.accept();
  }

  #finishCompletedIfReady(active: ActiveExecution): void {
    active.observedTurnCompletions += 1;
    if (active.observedTurnCompletions < active.requiredTurnCompletions) return;

    const response = active.sent?.response;
    if (!response) return;

    const stats = this.#buildTurnStats(active, response);
    this.#endRun(active, {
      type: 'turn_completed',
      turnStats: stats,
      reason: this.#mapStopReason(response.stopReason),
    });
  }

  #mapStopReason(stopReason: string): 'completed' | 'max-tokens' | 'tool-ended' | 'provider-ended' {
    switch (stopReason) {
      case 'end_turn':
      case 'completed':
        return 'completed';
      case 'max_tokens':
        return 'max-tokens';
      case 'tool_use':
        return 'tool-ended';
      default:
        return 'provider-ended';
    }
  }

  #buildTurnStats(active: ActiveExecution, response: ACPPromptResponse): TurnStats | undefined {
    const usage = active.promptUsage ?? response.usage;
    const usageInfo = usage ? buildACPUsageInfo({ promptUsage: usage }) : null;
    if (!usageInfo) return undefined;
    return {
      outputTokens: usageInfo.inputTokens ?? 0,
      durationMs: 0, // Not available from ACP
    };
  }

  #parsePromptUsage(response: ACPPromptResponse): ACPUsage | null {
    if (!response.usage) return null;
    return response.usage;
  }

  async #cancelRun(
    run: RequestedRunChannel,
    reason: 'cancelled' | 'aborted' | 'session-disposed',
  ): Promise<void> {
    const active = this.active;
    if (!active || active.run !== run) return;

    if (this.cancellationFlight) {
      await this.cancellationFlight;
      return;
    }

    this.cancellationFlight = (async () => {
      try {
        active.abortController.abort();
        const dismissReason: ProviderInteractionDismissReason =
          reason === 'session-disposed' ? 'session-disposed' : 'cancelled';
        this.interactionController.dismissAll(dismissReason);

        const sessionId = this.providerSessionId;
        if (sessionId) {
          this.nativeSlot.current?.native.cancel(sessionId);
        }

        // Wait for the prompt to settle
        if (active.sent) {
          await Promise.race([
            active.sent.settled,
            new Promise(resolve => window.setTimeout(resolve, 2000)),
          ]);
        }

        if (!active.turn.accepted && !active.sent?.answeredCancelled) {
          this.#endRun(active, { reason, type: 'cancelled' });
        } else {
          this.#endRun(active, {
            type: 'turn_completed',
            turnStats: undefined,
            reason: 'provider-ended',
          });
        }
      } finally {
        this.cancellationFlight = null;
      }
    })();

    await this.cancellationFlight;
  }

  #endRun(
    active: ActiveExecution,
    event:
      | { type: 'cancelled'; reason: string }
      | { type: 'turn_completed'; turnStats?: TurnStats; reason: 'completed' | 'max-tokens' | 'tool-ended' | 'provider-ended' }
      | { type: 'execution_error'; category: ProviderExecutionErrorCategory; message: string; recoverable: boolean },
  ): void {
    if (this.active !== active) return;
    this.active = null;

    active.turn.dispose();

    if (event.type === 'cancelled') {
      active.run.finish({ reason: event.reason, type: 'cancelled' });
    } else if (event.type === 'turn_completed') {
      active.run.finish({
        type: 'turn_completed',
        reason: event.reason,
        turnStats: event.turnStats,
      });
    } else {
      active.run.finish({
        type: 'execution_error',
        category: event.category,
        message: event.message,
        recoverable: event.recoverable,
      });
    }

    this.#updateSnapshot('idle');
    this.#emitCurrentSnapshot();
  }

  async #shutdownNative(): Promise<void> {
    const owner = this.nativeSlot.current;
    if (owner) {
      await this.nativeSlot.detach(owner);
    }
  }

  #isCancellationRequested(active?: ActiveExecution): boolean {
    return !active || active.abortController.signal.aborted || active.run.isCancellationRequested;
  }

  #throwIfCancellationRequested(active?: ActiveExecution): void {
    if (this.#isCancellationRequested(active)) {
      throw new Error('Kiro execution was cancelled.');
    }
  }

  #isCurrentNativeOwner(owner: KiroNativeOwner): boolean {
    return this.nativeSlot.current === owner;
  }

  #getNativeOwner(native: KiroExecutionNativeConnection): KiroNativeOwner {
    const owner = this.nativeSlot.current;
    if (!owner || owner.native !== native) {
      throw new Error('Native connection is not current.');
    }
    return owner;
  }

  #interactionTurnId(): string | null {
    return this.active?.run.turnId ?? null;
  }


  #classifyError(error: unknown): ProviderExecutionErrorCategory {
    const message = error instanceof Error ? error.message : String(error);
    const lower = message.toLowerCase();

    if (lower.includes('kiro cli not found')) return 'configuration';
    if (
      lower.includes('not logged in')
      || lower.includes('not authenticated')
      || lower.includes('unauthorized')
      || lower.includes('authentication')
      || /\b401\b/.test(lower)
    ) return 'authentication';
    if (lower.includes('transport') || lower.includes('closed')) return 'transport';
    if (lower.includes('session') && lower.includes('not found')) return 'provider-session-missing';
    return 'provider';
  }

  /** Adds actionable guidance for categories the base error message doesn't already explain. */
  #describeError(error: unknown, category: ProviderExecutionErrorCategory): string {
    const message = error instanceof Error ? error.message : String(error);
    if (category === 'authentication') {
      return `${message}\n\nRun "kiro-cli login" in a terminal, then try again.`;
    }
    return message;
  }

  #updateSnapshot(
    status: ProviderSessionStatus,
    invalidation?: ProviderSessionInvalidation,
  ): void {
    if (status === 'invalidated' && invalidation) {
      this.state.invalidate(invalidation);
    } else if (status !== 'invalidated') {
      this.state.setStatus(status);
    }
  }

  #emitCurrentSnapshot(): void {
    this.state.emit({ type: 'session_state_changed', snapshot: this.state.getSnapshot() });
  }
}

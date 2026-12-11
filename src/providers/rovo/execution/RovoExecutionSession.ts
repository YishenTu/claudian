import { randomUUID } from 'node:crypto';

import { buildTargetLaunchSpec } from '@/core/process/execution-target/TargetLaunchSpec';
import { appendExecutionContext } from '@/core/prompt/promptContext';
import { invokeSessionTool } from '@/core/session-tools/invokeSessionTool';
import { SESSION_TOOL_ROUTE_HEADER, type SessionToolRoute } from '@/core/session-tools/SessionToolEndpoint';
import { SESSION_TOOL_MCP_SERVER_NAME } from '@/core/session-tools/sessionToolMCP';
import { createWSLSessionToolRelay } from '@/core/session-tools/WSLSessionToolRelay';
import { isSessionTool } from '@/core/tools/toolNames';
import {
  type ACPContentBlock,
  ACPInteractionController,
  type ACPMCPServer,
  ACPNativeOwnerSlot,
  type ACPPromptResponse,
  ACPRequestedTurn,
  type ACPRequestPermissionRequest,
  type ACPRequestPermissionResponse,
  type ACPSessionModelState,
  type ACPSessionNotification,
  allowACPPermission,
  buildACPUsageInfo,
  CANCELLED_ACP_PERMISSION_RESPONSE,
  normalizeACPAvailableCommands,
} from '@/providers/acp';

import {
  type ProviderExecutionRequest,
  type ProviderExecutionRun,
  type ProviderExecutionSession,
  type ProviderSessionConfig,
  type ProviderSessionEvent,
  type ProviderSessionInvalidation,
  type ProviderSessionSnapshot,
  type ProviderSessionStatus,
  RequestedRunChannel,
  SessionSnapshotState,
} from '../../../core/execution';
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import type { SlashCommand } from '../../../core/types';
import { filterRovoCommands } from '../commands/RovoCommandCatalog';
import {
  decodeRovoModelId,
  readRovoSessionModels,
  type RovoModel,
} from '../models';
import {
  resolveRovoNativeMode,
  shouldAutoApproveRovoPermission,
} from '../permissionModes';
import { resolveRovoExecutionContext } from '../runtime/RovoExecutionContext';
import { ROVO_ACP_ARGS, RovoNativeConnection } from './RovoNativeConnection';

export interface RovoLiveModelSink {
  mergeLiveModels(models: RovoModel[], defaultModelId: string | null): Promise<unknown>;
}

export interface RovoExecutionSessionOptions {
  readonly modelSink?: RovoLiveModelSink;
}

interface ActiveExecution {
  readonly abortController: AbortController;
  nativeTouched: boolean;
  promptPromise: Promise<ACPPromptResponse> | null;
  readonly request: ProviderExecutionRequest;
  readonly run: RequestedRunChannel;
  readonly turn: ACPRequestedTurn;
}

interface LoadedNativeSession {
  currentModeId: string | null;
  currentModelId: string | null;
  models: RovoModel[];
  readonly sessionId: string;
}

interface NativeOwner {
  readonly commandsBySession: Map<string, SlashCommand[]>;
  initialized: boolean;
  loaded: LoadedNativeSession | null;
  readonly native: RovoNativeConnection;
  unsubscribe: () => void;
}

const CANCEL_SETTLE_TIMEOUT_MS = 2_000;

const PASSIVE_TOOL_INSTRUCTION = [
  'Do not use any tools for this request.',
  'Answer only from information supplied directly in the prompt.',
].join(' ');

export class RovoExecutionSession implements ProviderExecutionSession {
  readonly providerId = 'rovo' as const;
  readonly sessionInstanceId = randomUUID();

  private active: ActiveExecution | null = null;
  private cancellationFlight: Promise<void> | null = null;
  private disposalFlight: Promise<void> | null = null;
  private disposed = false;
  private readonly nativeSlot = new ACPNativeOwnerSlot<NativeOwner>(async (owner, wasCurrent) => {
    if (wasCurrent) owner.unsubscribe();
    await owner.native.shutdown();
  });
  private providerSessionId: string | undefined;
  private sessionToolRoute: Promise<SessionToolRoute> | null = null;
  private readonly interactionController: ACPInteractionController;
  private readonly state: SessionSnapshotState;

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly config: ProviderSessionConfig,
    private readonly options: RovoExecutionSessionOptions = {},
  ) {
    this.providerSessionId = config.resumeSeed?.providerSessionId;
    this.state = new SessionSnapshotState({
      providerId: this.providerId,
      readProviderSessionId: () => this.providerSessionId,
      sessionInstanceId: this.sessionInstanceId,
    });
    this.interactionController = new ACPInteractionController({
      getTurnId: () => this.active?.run.turnId ?? null,
      interactionPort: config.interactionPort,
      presentPermission: request => ({
        description: request.toolCall.title || request.toolCall.kind || 'Rovo permission request',
        toolName: request.toolCall.title || request.toolCall.kind || 'tool',
      }),
      sessionInstanceId: this.sessionInstanceId,
    });
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.disposed) throw new Error('Rovo execution session is disposed.');
    if (this.active) throw new Error('Rovo execution session is already executing.');
    const run = new RequestedRunChannel({
      onCancel: source => { void this.#cancelRun(run, source === 'abort-signal' ? 'aborted' : 'cancelled'); },
      sessionInstanceId: this.sessionInstanceId,
    });
    const active: ActiveExecution = {
      abortController: new AbortController(),
      nativeTouched: false,
      promptPromise: null,
      request,
      run,
      turn: new ACPRequestedTurn({ run }),
    };
    this.active = active;
    this.#updateSnapshot('executing');
    this.#emitCurrentSnapshot();
    run.attachAbortSignal(request.signal);
    if (!run.isCancellationRequested) void this.#performExecution(active);
    return run;
  }

  cancel(): void {
    if (this.active) this.active.run.cancel();
  }

  getCommandSnapshot(): readonly SlashCommand[] | undefined {
    const sessionId = this.providerSessionId;
    const commands = sessionId ? this.nativeSlot.current?.commandsBySession.get(sessionId) : undefined;
    return commands?.map(command => ({ ...command }));
  }

  getSnapshot(): ProviderSessionSnapshot {
    return this.state.getSnapshot();
  }

  onEvent(listener: (event: ProviderSessionEvent) => void): () => void {
    return this.state.onEvent(listener);
  }

  dispose(): Promise<void> {
    if (this.disposalFlight) return this.disposalFlight;
    this.disposed = true;
    this.disposalFlight = (async () => {
      try {
        const active = this.active;
        if (active) await this.#cancelRun(active.run, 'session-disposed');
        if (this.cancellationFlight) await this.cancellationFlight;
        await this.nativeSlot.shutdown();
      } finally {
        const route = await this.sessionToolRoute?.catch(() => null);
        route?.dispose();
        this.interactionController.dispose();
        this.state.clearListeners();
        this.#updateSnapshot('disposed');
      }
    })();
    return this.disposalFlight;
  }

  async #performExecution(active: ActiveExecution): Promise<void> {
    let unsubscribeClose: (() => void) | undefined;
    try {
      if (this.cancellationFlight) await this.cancellationFlight;
      if (this.#isCancellationRequested(active)) return;
      active.nativeTouched = true;
      const owner = await this.#ensureSession(active);
      if (this.#isCancellationRequested(active)) return;
      await this.#applyConfiguration(owner, active);
      if (this.#isCancellationRequested(active)) return;

      const sessionId = this.providerSessionId!;
      active.turn.beginLiveOutput();
      const closed = new Promise<never>((_resolve, reject) => {
        unsubscribeClose = owner.native.onClose(error => reject(new Error('Rovo transport closed', { cause: error })));
      });

      const blocks = buildPromptBlocks(active.request);
      const promptPromise = owner.native.prompt({ prompt: blocks, sessionId });
      active.promptPromise = promptPromise;
      active.run.emit({ content: getInputText(active.request), type: 'user_message_started' });

      const response = await Promise.race([closed, promptPromise]);
      if (this.#isCancellationRequested(active)) return;
      this.#finishCompleted(owner, active, response);
    } catch (error) {
      if (this.#isCancellationRequested(active)) return;
      this.#failRecoverable(active, error);
    } finally {
      unsubscribeClose?.();
    }
  }

  async #ensureNative(active: ActiveExecution): Promise<NativeOwner> {
    const started = await this.nativeSlot.ensure(
      owner => owner.initialized && owner.native.isAlive(),
      () => this.#startNative(active),
    );
    this.#throwIfCancellationRequested(active);
    return started;
  }

  async #startNative(active: ActiveExecution): Promise<NativeOwner> {
    const previous = this.nativeSlot.current;
    if (previous) await this.nativeSlot.detach(previous);
    const context = await resolveRovoExecutionContext(this.host, this.config.workingDirectory);
    const launch = buildTargetLaunchSpec({ ...context, args: ROVO_ACP_ARGS });
    this.#throwIfCancellationRequested(active);

    const native = new RovoNativeConnection({
      launch,
      requestPermission: request => this.#handlePermission(request),
      version: this.host.clientVersion ?? '0.0.0',
    });
    const owner: NativeOwner = {
      commandsBySession: new Map(),
      initialized: false,
      loaded: null,
      native,
      unsubscribe: () => {},
    };
    this.nativeSlot.install(owner);

    try {
      owner.unsubscribe = native.onNotification(notification => {
        if (this.#isCurrentOwner(owner)) this.#handleNotification(owner, notification);
      });
      await native.initialize();
      if (this.disposed || !this.#isCurrentOwner(owner)) throw new RovoExecutionCancellationError();
      owner.initialized = true;
      return owner;
    } catch (error) {
      await this.nativeSlot.detach(owner).catch(() => undefined);
      throw error;
    }
  }

  async #ensureSession(active: ActiveExecution): Promise<NativeOwner> {
    const owner = await this.#ensureNative(active);
    if (this.providerSessionId && owner.loaded?.sessionId === this.providerSessionId) {
      return owner;
    }

    const mcpServers = await this.#getMCPServers();
    this.#throwIfCancellationRequested(active);
    const cwd = owner.native.launch.targetCwd;

    let sessionId: string;
    let sessionModels: ACPSessionModelState | null | undefined;
    let currentModeId: string | null;

    if (this.providerSessionId) {
      const loaded = await owner.native.loadSession({
        cwd,
        mcpServers,
        sessionId: this.providerSessionId,
      });
      this.#throwIfCancellationRequested(active);
      sessionId = loaded.sessionId ?? this.providerSessionId;
      sessionModels = loaded.models;
      currentModeId = loaded.modes?.currentModeId ?? null;
    } else {
      const created = await owner.native.newSession({ cwd, mcpServers });
      this.#throwIfCancellationRequested(active);
      sessionId = created.sessionId;
      sessionModels = created.models;
      currentModeId = created.modes?.currentModeId ?? null;
    }

    this.providerSessionId = sessionId;
    const { currentModelId, models } = readRovoSessionModels(sessionModels);
    owner.loaded = {
      currentModeId,
      currentModelId,
      models,
      sessionId,
    };
    if (models.length > 0) {
      void this.options.modelSink?.mergeLiveModels(models, currentModelId).catch(() => undefined);
    }
    this.#updateSnapshot(this.active ? 'executing' : 'idle');
    this.#emitCurrentSnapshot();
    return owner;
  }

  async #applyConfiguration(owner: NativeOwner, active: ActiveExecution): Promise<void> {
    const loaded = owner.loaded;
    if (!loaded) return;
    const { configuration } = active.request;

    const rawModel = configuration.model ? decodeRovoModelId(configuration.model) : null;
    if (rawModel && rawModel !== loaded.currentModelId) {
      if (loaded.models.length > 0 && !loaded.models.some(model => model.rawId === rawModel)) {
        throw new Error(`Rovo model "${rawModel}" is not available in this session.`);
      }
      await owner.native.setModel({ modelId: rawModel, sessionId: loaded.sessionId });
      this.#throwIfCancellationRequested(active);
      loaded.currentModelId = rawModel;
    }

    const desiredMode = active.request.toolPolicy.kind === 'read-only'
      ? 'ask'
      : resolveRovoNativeMode(configuration.permissionMode);
    if (desiredMode !== loaded.currentModeId) {
      await owner.native.setMode({ modeId: desiredMode, sessionId: loaded.sessionId });
      this.#throwIfCancellationRequested(active);
      loaded.currentModeId = desiredMode;
    }
  }

  async #getMCPServers(): Promise<ACPMCPServer[]> {
    if (!this.config.sessionTools) return [];
    this.sessionToolRoute ??= this.host.sessionToolEndpoint.registerMCPRoute(call => {
      const active = this.active;
      return invokeSessionTool(call.name, call.args, {
        port: this.config.sessionTools,
        signal: active ? AbortSignal.any([active.abortController.signal, call.signal]) : AbortSignal.abort(),
        toolPolicy: active?.request.toolPolicy,
      });
    }).then(route => {
      if (this.disposed) {
        route.dispose();
        throw new RovoExecutionCancellationError();
      }
      return route;
    }).catch(error => {
      this.sessionToolRoute = null;
      throw error;
    });

    const route = await this.sessionToolRoute;
    const launch = this.nativeSlot.current?.native.launch;
    if (launch?.target.method === 'wsl') {
      const relay = await createWSLSessionToolRelay({
        env: launch.env,
        hostCwd: launch.spawnCwd,
        mode: 'mcp',
        route,
        target: launch.target,
      });
      return [{
        args: relay.args,
        command: relay.command,
        env: Object.entries(relay.env).map(([name, value]) => ({ name, value })),
        name: SESSION_TOOL_MCP_SERVER_NAME,
      }];
    }
    return [{
      headers: [{ name: SESSION_TOOL_ROUTE_HEADER, value: route.routeId }],
      name: SESSION_TOOL_MCP_SERVER_NAME,
      type: 'http',
      url: route.url,
    }];
  }

  #handlePermission(request: ACPRequestPermissionRequest): Promise<ACPRequestPermissionResponse> {
    if (request.sessionId !== this.providerSessionId) return Promise.resolve(CANCELLED_ACP_PERMISSION_RESPONSE);
    const active = this.active;
    if (!active || this.#isCancellationRequested(active)) return Promise.resolve(CANCELLED_ACP_PERMISSION_RESPONSE);

    const policy = active.request.toolPolicy.kind;
    if (policy === 'passive') return Promise.resolve(CANCELLED_ACP_PERMISSION_RESPONSE);
    if (policy === 'read-only') {
      const isRead = request.toolCall.kind === 'read' || request.toolCall.kind === 'search';
      return Promise.resolve(isRead ? allowACPPermission(request.options) : CANCELLED_ACP_PERMISSION_RESPONSE);
    }

    const toolName = request.toolCall.title ?? '';
    if (isSessionTool(toolName)) {
      return Promise.resolve(this.config.sessionTools ? allowACPPermission(request.options) : CANCELLED_ACP_PERMISSION_RESPONSE);
    }

    if (shouldAutoApproveRovoPermission(active.request.configuration.permissionMode, request.toolCall.kind)) {
      return Promise.resolve(allowACPPermission(request.options));
    }

    return this.interactionController.requestPermission(request, active.abortController.signal);
  }

  #handleNotification(owner: NativeOwner, notification: ACPSessionNotification): void {
    if (notification.update.sessionUpdate === 'available_commands_update') {
      owner.commandsBySession.set(
        notification.sessionId,
        filterRovoCommands(normalizeACPAvailableCommands(notification.update.availableCommands)),
      );
      if (notification.sessionId === this.providerSessionId) this.state.emit({ type: 'commands_changed' });
      return;
    }

    if (notification.sessionId !== this.providerSessionId) return;
    if (notification.update.sessionUpdate === 'current_mode_update' && owner.loaded) {
      owner.loaded.currentModeId = notification.update.currentModeId;
      return;
    }
    if (
      notification.update.sessionUpdate === 'user_message_chunk'
      || notification.update.sessionUpdate === 'session_info_update'
    ) {
      return;
    }

    const active = this.active;
    if (!active || this.#isCancellationRequested(active)) return;
    active.turn.handleUpdate(notification.update);
  }

  #finishCompleted(owner: NativeOwner, active: ActiveExecution, response: ACPPromptResponse): void {
    active.turn.accept();
    if (response.usage) {
      const model = (active.request.configuration.model ? decodeRovoModelId(active.request.configuration.model) : null)
        ?? owner.loaded?.currentModelId
        ?? undefined;
      const modelMeta = model ? owner.loaded?.models.find(entry => entry.rawId === model) : undefined;
      const contextUsage = active.turn.contextUsage;
      const size = contextUsage?.size || modelMeta?.contextWindow || 0;
      const used = contextUsage?.used ?? response.usage.totalTokens;
      const usage = buildACPUsageInfo({
        contextWindow: size > 0 ? { size, used } : contextUsage,
        model,
        promptUsage: response.usage,
      });
      if (usage) active.run.emit({ type: 'usage_updated', usage });
    }
    this.#updateSnapshot('idle');
    this.#emitCurrentSnapshot();
    active.abortController.abort();
    this.#endRun(active, {
      providerPayload: response,
      reason: response.stopReason === 'max_tokens'
        ? 'max-tokens'
        : response.stopReason === 'end_turn'
        ? 'completed'
        : 'provider-ended',
      type: 'turn_completed',
    });
  }

  #failRecoverable(active: ActiveExecution, error: unknown): void {
    const message = describeError(error);
    const category = classifyError(error);
    this.#updateSnapshot('invalidated', {
      message,
      reason: category === 'provider-session-missing'
        ? 'provider-session-missing'
        : category === 'transport' ? 'transport-closed' : 'provider-error',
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
  }

  async #cancelRun(run: RequestedRunChannel, reason: string): Promise<void> {
    const active = this.active;
    if (!active || active.run !== run || run.isTerminal) return;
    if (this.cancellationFlight) return this.cancellationFlight;
    this.#updateSnapshot('cancelling');
    this.#emitCurrentSnapshot();
    active.abortController.abort();
    this.interactionController.dismissAll('cancelled');

    const owner = this.nativeSlot.current;
    const sessionId = this.providerSessionId;
    this.cancellationFlight = (async () => {
      try {
        if (owner && sessionId && active.promptPromise) {
          owner.native.cancel(sessionId);
          const settled = await settleWithin(active.promptPromise, CANCEL_SETTLE_TIMEOUT_MS);
          if (!settled) await this.nativeSlot.shutdown();
          else if (await active.promptPromise.then(() => true, () => false)) active.turn.accept();
        } else if (active.nativeTouched) {
          await this.nativeSlot.shutdown();
        }
      } catch {
        // Ignore teardown failures during cancellation.
      } finally {
        if (!this.disposed) {
          this.#updateSnapshot('idle');
          this.#emitCurrentSnapshot();
        }
        this.#endRun(active, { reason, type: 'cancelled' });
      }
    })().finally(() => { this.cancellationFlight = null; });
    return this.cancellationFlight;
  }

  #endRun(active: ActiveExecution, terminal: Parameters<RequestedRunChannel['finish']>[0]): void {
    active.run.finish(terminal);
    active.turn.dispose();
    if (this.active === active) this.active = null;
  }

  #isCancellationRequested(active: ActiveExecution): boolean {
    return this.disposed || active.run.isCancellationRequested || this.active !== active || active.run.isTerminal;
  }

  #throwIfCancellationRequested(active: ActiveExecution): void {
    if (this.#isCancellationRequested(active)) throw new RovoExecutionCancellationError();
  }

  #isCurrentOwner(owner: NativeOwner): boolean {
    return !this.disposed && this.nativeSlot.isCurrent(owner);
  }

  #updateSnapshot(status: ProviderSessionStatus, invalidation?: ProviderSessionInvalidation): void {
    if (status === 'invalidated') this.state.invalidate(invalidation!);
    else this.state.setStatus(status);
  }

  #emitCurrentSnapshot(): void {
    const active = this.active;
    const event = { snapshot: this.state.getSnapshot(), type: 'session_state_changed' as const };
    if (active && !active.run.isTerminal) {
      active.run.emit(event);
      return;
    }
    this.state.emit(event);
  }
}

class RovoExecutionCancellationError extends Error {
  constructor() {
    super('Rovo execution was cancelled.');
    this.name = 'RovoExecutionCancellationError';
  }
}

function getInputText(request: ProviderExecutionRequest): string {
  return request.input.filter(block => block.type === 'text').map(block => block.text).join('\n');
}

function buildPromptBlocks(request: ProviderExecutionRequest): ACPContentBlock[] {
  const blocks: ACPContentBlock[] = [];
  const baseText = appendExecutionContext(getInputText(request), request.context);
  const instructions = request.configuration.systemInstructions;
  let text = baseText;
  if (instructions.kind !== 'main-agent' && instructions.instructions.trim()) {
    const prefix = request.toolPolicy.kind === 'passive'
      ? `${instructions.instructions.trim()}\n\n${PASSIVE_TOOL_INSTRUCTION}`
      : instructions.instructions.trim();
    text = text ? `${prefix}\n\n${text}` : prefix;
  }
  if (text) blocks.push({ text, type: 'text' });
  for (const block of request.input) {
    if (block.type === 'image' && block.image.data) {
      blocks.push({ data: block.image.data, mimeType: block.image.mediaType, type: 'image' });
    }
  }
  return blocks;
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: number | undefined;
  const timeout = new Promise<false>(resolve => { timer = window.setTimeout(() => resolve(false), timeoutMs); });
  try {
    return await Promise.race([promise.then(() => true, () => true), timeout]);
  } finally {
    window.clearTimeout(timer);
  }
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return /auth|oauth|sign[ -]?in|log[ -]?in|credential/i.test(message)
    ? `${message}\nSign in by running \`rovo auth login\` in a terminal.`
    : message;
}

function classifyError(
  error: unknown,
): 'authentication' | 'configuration' | 'provider-session-missing' | 'transport' | 'unknown' {
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  if (/auth|oauth|sign[ -]?in|log[ -]?in|credential/.test(message)) return 'authentication';
  if (message.includes('session') && (message.includes('not found') || message.includes('missing'))) {
    return 'provider-session-missing';
  }
  if (message.includes('transport') || message.includes('closed')) return 'transport';
  if (message.includes('model') || message.includes('mode') || message.includes('config')) return 'configuration';
  return 'unknown';
}

import { assertLinkedContentPath } from '@/core/path/LinkedContentPath';
import {
  findProviderModelOption,
  resolveConversationModel,
  resolveNewConversationModel,
} from '@/core/providers/conversationModel';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderId } from '@/core/providers/types';
import type {
  SessionToolDeliveryStatus,
  SessionToolDestinations,
  SessionToolListDestinationsArgs,
  SessionToolProjectDestination,
  SessionToolProviderDestination,
  SessionToolReadSessionArgs,
  SessionToolReadSessionResult,
  SessionToolReasoningDestination,
  SessionToolSendMessageArgs,
  SessionToolSendMessageResult,
  SessionToolSendMode,
  SessionToolSendStatus,
  SessionToolSessionStatus,
  SessionToolSessionSummary,
} from '@/core/session-tools/sessionToolSpecs';
import type { AskUserAnswers, ChatMessage, Conversation, ConversationMeta, ConversationSummary, StoredChatModelSelection } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import type { SessionToolBinding } from '@/features/chat/ChatSessionHost';
import { getChatSettingsSnapshot } from '@/features/chat/ChatSettings';
import type { PendingInteractionSnapshot } from '@/features/chat/interactions/SessionInteractions';
import { formatLastReply, formatSessionSnapshot } from '@/features/chat/session-messaging/formatSessionSnapshot';
import { setSessionReasoningSelection } from '@/features/chat/sessions/sessionSettings';
import { throwIfAborted } from '@/utils/abort';

interface SessionChoice {
  readonly providerId: ProviderId;
  readonly model: string;
  /** Omission keeps the destination's own reasoning selection. */
  readonly reasoning?: string;
}

export interface ClientSessionOptions {
  readonly providers: readonly SessionToolProviderDestination[];
  readonly projects: readonly Omit<SessionToolProjectDestination, 'current'>[];
}

export interface ClientCreateSessionOptions {
  readonly text: string;
  readonly provider?: string;
  readonly model?: string;
  readonly reasoning?: string;
  readonly projectId?: string;
  readonly linkedContentPath?: string;
}

type SessionStart =
  | { kind: 'plugin'; options: ClientCreateSessionOptions }
  | { kind: 'session'; caller: ConversationSummary; options: SessionToolSendMessageArgs };

export interface ClientCreatedSession {
  readonly sessionId: string;
  readonly status: SessionToolDeliveryStatus;
}

export interface ClientSendOptions {
  /** Required unless `mode` is `interrupt`, which without text only stops the session. */
  readonly text?: string;
  readonly mode?: 'queue' | SessionToolSendMode;
}

/** A listed session for outside clients: the list tool's row without the caller marker. */
export type ClientSessionSummary = Omit<SessionToolSessionSummary, 'self'>;

export interface ClientSessionList {
  readonly sessions: readonly ClientSessionSummary[];
  readonly truncated?: true;
}

const CLIENT_LIST_LIMIT_DEFAULT = 50;
const CLIENT_LIST_LIMIT_MAX = 200;

/** Owns caller-bound tool and outside-client operations; recipient execution belongs to its session runtime. */
export class SessionMessagingService {
  private readonly shutdown = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();

  constructor(private readonly deps: {
    getHost(): ChatFeatureHost;
    getActiveConversationId(): string | null;
    /** Re-renders open model controls after a session's selection is switched. */
    refreshModelControls(providerId: ProviderId): void;
  }) {}

  bindSessionTools(conversationId: string): SessionToolBinding {
    const binding = new AbortController();
    const invoke = <T>(signal: AbortSignal, operation: (signal: AbortSignal) => Promise<T>): Promise<T> =>
      this.track(AbortSignal.any([signal, binding.signal]), operation);
    return {
      port: {
        list: (args, signal) => invoke(signal, current => this.list(conversationId, args, current)),
        send: (args, signal) => invoke(signal, current => this.send(conversationId, args, current)),
        read: (args, signal) => invoke(signal, current => this.read(args, current)),
      },
      dispose: () => binding.abort(new Error('The caller session binding was released')),
    };
  }

  getActiveSessionId(): string | null { return this.deps.getActiveConversationId(); }

  listSessionOptions(): Promise<ClientSessionOptions> {
    return this.track(this.shutdown.signal, async () => {
      const host = this.deps.getHost();
      return { providers: listProviderDestinations(host.settings), projects: listProjectDestinations(host) };
    });
  }

  createSession(options: ClientCreateSessionOptions): Promise<ClientCreatedSession> {
    return this.track(this.shutdown.signal, async signal => {
      const { sessionId, status } = await this.startSession({ kind: 'plugin', options }, signal);
      return { sessionId, status };
    });
  }

  /** An outside client's send: plain user input, or a stop when an interrupt has no text. */
  sendAsUser(sessionId: string, options: ClientSendOptions): Promise<SessionToolSendStatus> {
    const { text, mode = 'queue' } = options;
    if (text === undefined ? mode !== 'interrupt' : typeof text !== 'string' || !text.trim()) {
      return Promise.reject(new Error('"text" is required unless mode is "interrupt"'));
    }
    return this.track(this.shutdown.signal, async signal => {
      const target = await this.resolveRecipient(sessionId, signal);
      const { mailbox } = await this.ensureRecipient(target, signal);
      return mailbox.deliver({ message: text === undefined ? null : { text }, ...(mode === 'queue' ? {} : { mode }), signal });
    });
  }

  /** Sessions most recently active first, like the list tool; archived sessions are omitted. */
  listSessions(options: { limit?: number } = {}): Promise<ClientSessionList> {
    const limit = options.limit ?? CLIENT_LIST_LIMIT_DEFAULT;
    if (!Number.isInteger(limit) || limit < 1 || limit > CLIENT_LIST_LIMIT_MAX) {
      return Promise.reject(new Error(`"limit" must be an integer from 1 to ${CLIENT_LIST_LIMIT_MAX}.`));
    }
    return this.track(this.shutdown.signal, async signal => {
      const candidates = await this.deps.getHost().loadConversationList();
      throwIfAborted(signal, 'Session tool call was cancelled');
      const { records, truncated } = this.recentSessions(candidates, limit);
      return { sessions: records.map(record => this.summarize(record)), ...(truncated ? { truncated } : {}) };
    });
  }

  /** Rejects when the session does not exist or is archived. */
  requireSession(sessionId: string): Promise<void> {
    return this.track(this.shutdown.signal, async signal => { await this.resolve(sessionId, signal); });
  }

  /** Requests awaiting the user in the session's main transcript; empty when none or not loaded. */
  getPendingInteractions(sessionId: string): PendingInteractionSnapshot[] {
    return this.liveModel(sessionId)?.inlinePrompts.listPending() ?? [];
  }

  answerInteraction(sessionId: string, interactionId: string, answers: AskUserAnswers): Promise<void> {
    const model = this.liveModel(sessionId);
    if (!model) return Promise.reject(new Error(`Interaction "${interactionId}" is not awaiting an answer`));
    return model.inlinePrompts.answer(interactionId, answers);
  }

  private liveModel(sessionId: string) {
    const runtime = this.deps.getHost().sessionRuntimes.get(sessionId);
    return runtime?.conversationId === sessionId ? runtime.peekModel : null;
  }

  /** The last finished turn's final reply as Markdown; empty when none has finished. */
  readLastReply(sessionId: string): Promise<string> {
    return this.track(this.shutdown.signal, async signal => {
      const transcript = await this.loadTranscript(sessionId, signal);
      return formatLastReply(transcript.messages, transcript.running);
    });
  }

  private track<T>(signal: AbortSignal, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const combined = AbortSignal.any([signal, this.shutdown.signal]);
    const pending = Promise.resolve().then(() => {
      throwIfAborted(combined, 'Session tool call was cancelled');
      return operation(combined);
    });
    this.pending.add(pending);
    void pending.finally(() => this.pending.delete(pending)).catch(() => undefined);
    return pending;
  }

  beginShutdown(): void { this.shutdown.abort(new Error('Session messaging is shutting down')); }

  async dispose(): Promise<void> {
    this.beginShutdown();
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  private async resolve(id: string, signal: AbortSignal): Promise<ConversationSummary> {
    const host = this.deps.getHost();
    await host.ensureConversationMetadataLoaded([id]);
    throwIfAborted(signal, 'Session tool call was cancelled');
    return this.requireActiveSession(host.getConversationSummary(id));
  }

  private requireActiveSession(record: ConversationSummary | null | undefined): ConversationSummary {
    if (!record || record.isArchived) throw new Error('The session does not exist or is archived');
    return record;
  }

  private async list(
    callerId: string,
    args: SessionToolListDestinationsArgs,
    signal: AbortSignal,
  ): Promise<SessionToolDestinations> {
    const host = this.deps.getHost();
    await host.ensureConversationMetadataLoaded([callerId]);
    throwIfAborted(signal, 'Session tool call was cancelled');
    let candidates = await host.loadConversationList();
    throwIfAborted(signal, 'Session tool call was cancelled');
    const caller = this.requireActiveSession(candidates.find(record => record.id === callerId));
    if (args.project) {
      const project = host.projects.get(caller.projectId);
      if (!project) throw new Error('This session is not in a project.');
      candidates = candidates.filter(record => record.projectId === project.id);
    }
    const { records, truncated } = this.recentSessions(candidates, args.limit);
    const sessions = records.map((record): SessionToolSessionSummary => ({
      ...this.summarize(record),
      ...(record.id === callerId ? { self: true as const } : {}),
    }));
    return {
      sessions,
      ...(truncated ? { truncated } : {}),
      ...(args.includeProviders ? { providers: listProviderDestinations(host.settings) } : {}),
      ...(args.includeProjects ? { projects: listProjectDestinations(host, caller.projectId) } : {}),
    };
  }

  /** Archived sessions and the caller itself are readable: reading changes nothing. */
  private async read(args: SessionToolReadSessionArgs, signal: AbortSignal): Promise<SessionToolReadSessionResult> {
    const { conversation, messages, running } = await this.loadTranscript(args.sessionId, signal);
    const page = formatSessionSnapshot(conversation, messages, running,
      args.beforeTurn !== undefined ? { beforeTurn: args.beforeTurn } : {});
    return {
      sessionId: conversation.id,
      title: conversation.title,
      provider: conversation.providerId,
      status: this.status(conversation.id),
      ...page,
    };
  }

  private async loadTranscript(id: string, signal: AbortSignal): Promise<{
    conversation: Conversation; messages: readonly ChatMessage[]; running: boolean;
  }> {
    const host = this.deps.getHost();
    // Ids can come from earlier messages, before the deferred metadata scan admits them.
    await host.ensureConversationMetadataLoaded([id]);
    throwIfAborted(signal, 'Session tool call was cancelled');
    const conversation = await host.getConversationById(id);
    throwIfAborted(signal, 'Session tool call was cancelled');
    if (!conversation) throw new Error('The session does not exist');
    // A hydrated runtime holds turns storage may not have yet, including headless sessions.
    const runtime = host.sessionRuntimes.get(conversation.id);
    const model = runtime?.conversationId === conversation.id ? runtime.peekModel : null;
    const live = model?.hydrationState === 'ready' ? model.state : null;
    if (!model || !live) return { conversation, messages: conversation.messages, running: false };
    // Running turns' boundaries also cover prompts steered into them; null until a requested submission is placed.
    const end = model.settledTranscriptEnd(live.messages);
    return end === null
      ? { conversation, messages: live.messages, running: live.isStreaming }
      : { conversation, messages: live.messages.slice(0, end), running: false };
  }

  private recentSessions(candidates: readonly ConversationMeta[], limit: number): { records: ConversationMeta[]; truncated?: true } {
    const records = candidates.filter(record => !record.isArchived).sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    return { records: records.slice(0, limit), ...(records.length > limit ? { truncated: true as const } : {}) };
  }

  private summarize(record: ConversationMeta): ClientSessionSummary {
    return {
      sessionId: record.id,
      title: record.title,
      provider: record.providerId,
      status: this.status(record.id),
      active: record.id === this.deps.getActiveConversationId(),
    };
  }

  private status(id: string): SessionToolSessionStatus {
    const runtime = this.deps.getHost().sessionRuntimes.get(id);
    return runtime?.statusAttention?.kind === 'action-required' ? 'awaiting-user'
      : runtime?.isWorking ? 'running' : 'idle';
  }

  /** A published first-turn shell may still be adopting its original runtime. */
  private async resolveRecipient(id: string, signal: AbortSignal): Promise<ConversationSummary> {
    const { sessionRuntimes } = this.deps.getHost();
    if (!sessionRuntimes.get(id)) await sessionRuntimes.awaitConversationCreations();
    return this.resolve(id, signal);
  }

  private async ensureRecipient(target: ConversationSummary, signal: AbortSignal) {
    const { sessionRuntimes } = this.deps.getHost();
    // Check while the recipient is still idle, before the mailbox admits pending work. A recipient open in a
    // tab, even a hidden one, keeps its model: a changed history is loaded again in place before delivery,
    // and messages arriving meanwhile join that refresh.
    const revalidation = sessionRuntimes.revalidate(target.id, sessionRuntimes.getAttachment(target.id) ?? undefined);
    if (revalidation) await revalidation;
    throwIfAborted(signal, 'Session tool call was cancelled');
    const runtime = sessionRuntimes.ensure({ conversationId: target.id, providerId: target.providerId, draftModel: null });
    const mailbox = runtime.mailbox;
    if (!mailbox) throw new Error('The target session cannot receive messages');
    return { runtime, mailbox };
  }

  private async startSession(start: SessionStart, signal: AbortSignal) {
    const args = start.options;
    const { text, projectId } = args;
    if (typeof text !== 'string' || !text.trim()) throw new Error('"text" must be a non-empty string.');
    for (const key of ['provider', 'model', 'reasoning', 'projectId'] as const) {
      const value = args[key];
      if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
        throw new Error(`"${key}" must be a non-empty string.`);
      }
    }
    if (args.provider !== undefined && args.model === undefined) throw new Error('"provider" requires "model".');
    const host = this.deps.getHost();
    const choice = resolveSessionChoice(args, host.settings);
    // Creation drops unavailable projects. Reject an explicit choice before publishing anything.
    if (projectId !== undefined && host.projects.get(projectId)?.isArchived !== false) {
      const live = liveProjects(host).map(project => project.id);
      throw new Error(live.length ? `Unknown project "${projectId}". Available: ${formatOptions(live)}` : 'No project is available');
    }
    const parent = start.kind === 'session' ? start.caller : undefined;
    const destination = projectId ?? parent?.projectId;
    const linkedContentPath = start.kind === 'plugin' && start.options.linkedContentPath !== undefined
      ? assertLinkedContentPath(start.options.linkedContentPath) : undefined;
    if (linkedContentPath && !host.app.vault.getAbstractFileByPath(linkedContentPath)) {
      throw new Error(`Linked content "${linkedContentPath}" does not exist`);
    }
    throwIfAborted(signal, 'Session tool call was cancelled');
    const created = await host.createConversation({
      providerId: choice.providerId,
      selectedModel: choice.model,
      ...(destination ? { projectId: destination } : {}),
      ...(linkedContentPath ? { linkedContentPath } : {}),
      ...(parent ? { origin: { kind: 'session-tool', conversationId: parent.id } } : {}),
    });
    // The session is now published. A failed first delivery must leave it addressable.
    try {
      throwIfAborted(signal, 'Session tool call was cancelled');
      const target = await this.resolveRecipient(created.id, signal);
      // Creation may have queued behind an archive and dropped the requested membership.
      if (start.kind === 'plugin' && projectId !== undefined && target.projectId !== projectId) {
        throw new Error(`Project "${projectId}" became unavailable during session creation`);
      }
      const { runtime, mailbox } = await this.ensureRecipient(target, signal);
      if (choice.reasoning !== undefined) {
        setSessionReasoningSelection(runtime, choice.providerId, choice.model, choice.reasoning);
      }
      const message = parent ? { from: parent.title, sessionId: parent.id, text } : { text };
      const status = await mailbox.deliver({ message, signal });
      return { sessionId: target.id, title: target.title, provider: target.providerId, status };
    } catch (cause) {
      if (start.kind === 'session') throw cause;
      throw Object.assign(new Error('Session created but the first message could not be submitted', { cause }), {
        sessionId: created.id,
      });
    }
  }

  private async send(callerId: string, args: SessionToolSendMessageArgs, signal: AbortSignal): Promise<SessionToolSendMessageResult> {
    const caller = await this.resolve(callerId, signal);
    if (!args.sessionId) return this.startSession({ kind: 'session', caller, options: args }, signal);
    if (args.sessionId === callerId) throw new Error('A session cannot send a message to itself');
    const target = await this.resolveRecipient(args.sessionId, signal);
    const host = this.deps.getHost();
    let choice: SessionChoice | undefined;
    if (args.model !== undefined || args.reasoning !== undefined) {
      // History can supersede a usage hint or default. Validate effort against the recovered model
      // before acquiring a runtime. An explicit model takes precedence without waiting for recovery.
      if (args.model === undefined && !target.selectedModel) {
        return host.withRecoveredModel(target.id, summary => {
          throwIfAborted(signal, 'Session tool call was cancelled');
          const current = this.requireActiveSession(summary);
          return this.deliver(caller, current, args, resolveSessionChoice(args, host.settings, current), signal);
        });
      }
      choice = resolveSessionChoice(args, host.settings, target);
    }
    return this.deliver(caller, target, args, choice, signal);
  }

  private async deliver(
    caller: ConversationSummary,
    target: ConversationSummary,
    args: SessionToolSendMessageArgs,
    choice: SessionChoice | undefined,
    signal: AbortSignal,
  ): Promise<SessionToolSendMessageResult> {
    const host = this.deps.getHost();
    throwIfAborted(signal, 'Session tool call was cancelled');
    const { runtime, mailbox } = await this.ensureRecipient(target, signal);
    const recipient = { sessionId: target.id, title: target.title, provider: target.providerId };
    const message = args.text === undefined ? null : { from: caller.title, sessionId: caller.id, text: args.text };
    if (choice) {
      // Compare explicit intent to the durable choice. Recovery can replace an inferred default.
      const switchModel = args.model !== undefined && choice.model !== target.selectedModel;
      if (switchModel) {
        await host.updateConversation(target.id, { selectedModel: choice.model });
        throwIfAborted(signal, 'Session tool call was cancelled');
      }
      if (choice.reasoning !== undefined) {
        setSessionReasoningSelection(runtime, choice.providerId, choice.model, choice.reasoning);
      }
      if (switchModel || choice.reasoning !== undefined) {
        try { this.deps.refreshModelControls(target.providerId); } catch { /* The switch already committed. */ }
      }
    }
    // As with a user choice, a later switch wins and a failed delivery keeps a committed switch.
    const status = await mailbox.deliver({ message, mode: args.mode, signal });
    return { ...recipient, status };
  }
}

/** The reasoning a new session with this model would carry; null when the model has no reasoning control. */
function resolveReasoningDestination(
  providerId: ProviderId,
  model: string,
  settings: Record<string, unknown>,
): SessionToolReasoningDestination | null {
  if (ProviderRegistry.getCapabilities(providerId).reasoningControl === 'none') return null;
  const snapshot = getChatSettingsSnapshot(settings, providerId, model);
  if (snapshot.reasoning === null) return null;
  const uiConfig = ProviderRegistry.getChatUIConfig(providerId);
  const options = uiConfig.getReasoningOptions(snapshot.model, snapshot).map(option => option.value);
  if (!options.length) return null;
  if (options.includes(snapshot.reasoning)) return { options, default: snapshot.reasoning };
  const preferred = uiConfig.getDefaultReasoningValue(snapshot.model, snapshot);
  return { options, default: options.includes(preferred) ? preferred : options[0] };
}

/** A blank tab can retain unavailable selections. A background prompt needs a runnable model. */
function sessionModels(
  providerId: ProviderId,
  settings: Record<string, unknown>,
  defaults: StoredChatModelSelection | null,
) {
  const ids = ProviderRegistry.getModelPolicy(providerId).getModelOptions(settings)
    .filter(option => option.isAvailable !== false).map(option => option.value);
  const defaultModel = defaults?.providerId === providerId
    ? (ids.includes(defaults.model) ? defaults.model : ids[0])
    : undefined;
  return { ids, defaultModel };
}

function listProviderDestinations(settings: Record<string, unknown>): SessionToolProviderDestination[] {
  const defaults = resolveNewConversationModel(settings);
  return ProviderRegistry.getEnabledProviderIds(settings).map(providerId => {
    const { ids, defaultModel } = sessionModels(providerId, settings, defaults);
    const models = ids.map(id => {
      const reasoning = resolveReasoningDestination(providerId, id, settings);
      return {
        id,
        ...(id === defaultModel ? { default: true as const } : {}),
        ...(reasoning ? { reasoning } : {}),
      };
    });
    return { provider: providerId, ...(defaultModel ? { default: true as const } : {}), models };
  });
}

/** Validate once for the model the recipient will use, retaining its canonical id even without a write. */
function resolveSessionChoice(
  args: SessionToolSendMessageArgs,
  settings: Record<string, unknown>,
  target?: ConversationSummary,
): SessionChoice {
  const defaults = target ? null : resolveNewConversationModel(settings);
  const providerId = target?.providerId ?? args.provider ?? defaults?.providerId;
  if (!providerId) throw new Error('No provider is available for a new session');
  if (!target) {
    const enabled = ProviderRegistry.getEnabledProviderIds(settings);
    if (!enabled.includes(providerId)) {
      throw new Error(`Unknown or disabled provider "${providerId}". Available: ${formatOptions(enabled)}`);
    }
  }
  let model: string | null;
  if (target && args.model === undefined) {
    model = resolveConversationModel(settings, providerId, target).model;
  } else {
    const { ids, defaultModel } = sessionModels(providerId, settings, defaults);
    model = args.model === undefined ? defaultModel ?? null : findProviderModelOption(providerId, args.model, settings);
    if (args.model !== undefined && (!model || !ids.includes(model))) {
      throw new Error(`Unknown model "${args.model}" for ${providerId}. Available: ${formatOptions(ids)}`);
    }
  }
  if (!model) throw new Error(`No model is available for ${providerId}`);
  if (target && args.reasoning === undefined) return { providerId, model };
  const reasoning = resolveReasoningDestination(providerId, model, settings);
  if (args.reasoning === undefined) return { providerId, model, reasoning: reasoning?.default };
  if (!reasoning) throw new Error(`Model ${model} for ${providerId} has no reasoning control.`);
  if (!reasoning.options.includes(args.reasoning)) {
    throw new Error(`Unknown reasoning "${args.reasoning}" for ${providerId} model ${model}. Available: ${formatOptions(reasoning.options)}`);
  }
  return { providerId, model, reasoning: args.reasoning };
}

/** Projects a new session can start in. */
function liveProjects(host: ChatFeatureHost) {
  return host.projects.list().filter(project => !project.isArchived);
}

function listProjectDestinations(host: ChatFeatureHost, currentId?: string): SessionToolProjectDestination[] {
  return liveProjects(host).map(({ id, name }) => ({
    projectId: id, name, ...(id === currentId ? { current: true as const } : {}),
  }));
}

function formatOptions(options: readonly string[]): string {
  return options.length > 0 ? options.join(', ') : 'none';
}

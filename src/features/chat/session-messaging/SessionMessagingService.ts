import type { ProviderId } from '@/core/providers/types';
import type {
  SessionToolCreateSessionArgs,
  SessionToolDeliveryStatus,
  SessionToolDestinations,
  SessionToolListDestinationsArgs,
  SessionToolProjectDestination,
  SessionToolProviderDestination,
  SessionToolReadSessionArgs,
  SessionToolReadSessionResult,
  SessionToolSendMessageArgs,
  SessionToolSendMessageResult,
  SessionToolSendMode,
  SessionToolSendStatus,
  SessionToolSessionStatus,
  SessionToolSessionSummary,
} from '@/core/session-tools/sessionToolSpecs';
import type { AskUserAnswers, ChatMessage, Conversation, ConversationMeta, ConversationSummary } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import type { SessionToolBinding } from '@/features/chat/ChatSessionHost';
import type { PendingInteractionSnapshot } from '@/features/chat/interactions/SessionInteractions';
import { formatLastReply, formatSessionSnapshot } from '@/features/chat/session-messaging/formatSessionSnapshot';
import {
  assertSessionProject,
  listProjectDestinations,
  listProviderDestinations,
  listSessionProfiles,
  type OpenDraftOptions,
  resolveDraftOptions,
  resolveNewSessionOptions,
  resolveSessionChoice,
  type SessionChoice,
  type SessionOptions,
} from '@/features/chat/session-messaging/sessionOptionResolution';
import { throwIfAborted } from '@/utils/abort';

export interface ClientSessionOptions {
  readonly providers: readonly SessionToolProviderDestination[];
  readonly projects: readonly Omit<SessionToolProjectDestination, 'current'>[];
}

export interface ClientCreateSessionOptions extends SessionOptions {
  readonly text: string;
}

type SessionStart =
  | { kind: 'plugin'; options: ClientCreateSessionOptions }
  | { kind: 'session'; caller: ConversationSummary; options: SessionToolCreateSessionArgs };

export interface ClientCreatedSession {
  readonly sessionId: string;
  readonly status: SessionToolDeliveryStatus;
}

export interface ClientSendOptions {
  /** Required unless `mode` is `interrupt`, which without text only stops the session. */
  readonly text?: string;
  readonly mode?: 'queue' | SessionToolSendMode;
}

/** A listed session for outside clients: the original plugin API row. */
export type ClientSessionSummary = Omit<SessionToolSessionSummary, 'self' | 'lastActivityAt' | 'archived'>;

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
  /** A new id can appear in listings during the first metadata write, before it has a mailbox. */
  private readonly firstDeliveries = new Map<string, Promise<unknown>>();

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
        listProfiles: signal => invoke(signal, async () => ({ profiles: listSessionProfiles(this.deps.getHost()) })),
        create: (args, signal) => invoke(signal, current => this.create(conversationId, args, current)),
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

  /** Validate before a companion request can open a view or take focus. */
  resolveDraft(options: OpenDraftOptions) {
    throwIfAborted(this.shutdown.signal, 'Session messaging is shutting down');
    return resolveDraftOptions(this.deps.getHost(), options);
  }

  createSession(options: ClientCreateSessionOptions): Promise<ClientCreatedSession> {
    const start = { kind: 'plugin', options: { ...options } } as const;
    return this.track(this.shutdown.signal, async signal => {
      const { sessionId, status } = await this.startSession(start, signal);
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
      const mailbox = await this.ensureRecipient(target, signal);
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
    let projectId = args.projectId;
    if (projectId !== undefined) {
      assertSessionProject(host, projectId, 'list');
    } else if (args.project) {
      const project = host.projects.get(caller.projectId);
      if (!project) throw new Error('This session is not in a project.');
      projectId = project.id;
    }
    const query = args.query?.trim().toLowerCase();
    if (projectId) candidates = candidates.filter(record => record.projectId === projectId);
    if (query) candidates = candidates.filter(record => record.title.toLowerCase().includes(query));
    const { records, truncated } = this.recentSessions(candidates, args.limit, args.includeArchived);
    const sessions = records.map((record): SessionToolSessionSummary => ({
      ...this.summarize(record),
      lastActivityAt: new Date(record.lastActivityAt).toISOString(),
      ...(record.isArchived ? { archived: true as const } : {}),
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

  private recentSessions(candidates: readonly ConversationMeta[], limit: number, includeArchived = false): { records: ConversationMeta[]; truncated?: true } {
    const records = candidates.filter(record => includeArchived || !record.isArchived).sort((a, b) => b.lastActivityAt - a.lastActivityAt);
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
    const first = this.firstDeliveries.get(id);
    if (first) {
      await first;
      throwIfAborted(signal, 'Session tool call was cancelled');
    } else if (!sessionRuntimes.get(id)) {
      await sessionRuntimes.awaitConversationCreations();
    }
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
    return mailbox;
  }

  private startSession(start: SessionStart, signal: AbortSignal) {
    // Bind the operation before creation can publish its id, even for a synchronous host.
    const delivery = Promise.resolve().then(() => this.createAndDeliver(start, signal, id => {
      this.firstDeliveries.set(id, delivery);
      const release = () => this.firstDeliveries.delete(id);
      void delivery.then(release, release);
    }));
    return delivery;
  }

  private async createAndDeliver(start: SessionStart, signal: AbortSignal, onIdAllocated: (id: string) => void) {
    const args = start.options;
    const { text, projectId } = args;
    if (typeof text !== 'string' || !text.trim()) throw new Error('"text" must be a non-empty string.');
    const host = this.deps.getHost();
    const choice = resolveNewSessionOptions(host, args, start.kind === 'session' ? start.options.profile : undefined);
    const parent = start.kind === 'session' ? start.caller : undefined;
    const destination = projectId ?? parent?.projectId;
    throwIfAborted(signal, 'Session tool call was cancelled');
    const created = await host.createConversation({
      onIdAllocated,
      ...choice,
      ...(destination ? { projectId: destination } : {}),
      ...(parent ? { origin: { kind: 'session-tool', conversationId: parent.id } } : {}),
    });
    // The session is now published. A failed first delivery must leave it addressable.
    try {
      throwIfAborted(signal, 'Session tool call was cancelled');
      const target = await this.resolve(created.id, signal);
      // Creation may have queued behind an archive and dropped the requested membership.
      if (start.kind === 'plugin' && projectId !== undefined && target.projectId !== projectId) {
        throw new Error(`Project "${projectId}" became unavailable during session creation`);
      }
      const mailbox = await this.ensureRecipient(target, signal);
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

  private async create(callerId: string, options: SessionToolCreateSessionArgs, signal: AbortSignal) {
    const caller = await this.resolve(callerId, signal);
    return this.startSession({ kind: 'session', caller, options }, signal);
  }

  private async send(callerId: string, args: SessionToolSendMessageArgs, signal: AbortSignal): Promise<SessionToolSendMessageResult> {
    if (!args.sessionId) {
      // Older Codex threads start a session through send_message.
      if (!args.text) throw new Error('"text" must be a non-empty string.');
      return this.create(callerId, { ...args, text: args.text }, signal);
    }
    const caller = await this.resolve(callerId, signal);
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
    const mailbox = await this.ensureRecipient(target, signal);
    const recipient = { sessionId: target.id, title: target.title, provider: target.providerId };
    const message = args.text === undefined ? null : { from: caller.title, sessionId: caller.id, text: args.text };
    if (choice) {
      // A pending model write can change the recipient after the summary was read.
      await host.updateConversation(target.id, {
        ...(args.model !== undefined && { selectedModel: choice.model }),
        ...(choice.reasoning !== undefined && { selectedReasoning: choice.reasoning }),
      });
      throwIfAborted(signal, 'Session tool call was cancelled');
      try { this.deps.refreshModelControls(target.providerId); } catch { /* The switch already committed. */ }
    }
    // As with a user choice, a later switch wins and a failed delivery keeps a committed switch.
    const status = await mailbox.deliver({ message, mode: args.mode, signal });
    return { ...recipient, status };
  }
}

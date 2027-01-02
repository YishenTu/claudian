import { randomUUID } from 'node:crypto';

import { Notice, TFolder } from 'obsidian';

import { isScheduledTask, type TimedMessage } from '@/core/messaging/MailboxFile';
import type { MessageDeliveryStatus, MessageSendMode, MessageSendStatus } from '@/core/messaging/messageDelivery';
import type { MessageSender } from '@/core/messaging/sessionMessageEnvelope';
import type { ProviderId } from '@/core/providers/types';
import {
  decodeSessionListOptions,
  type SessionListFilters,
  type SessionToolCreateSessionArgs,
  type SessionToolDeletedTask,
  type SessionToolDestinations,
  type SessionToolListDestinationsArgs,
  type SessionToolManageTaskArgs,
  type SessionToolProfile,
  type SessionToolProjectDestination,
  type SessionToolProviderDestination,
  type SessionToolReadSessionArgs,
  type SessionToolReadSessionResult,
  type SessionToolScheduledMessageResult,
  type SessionToolSendMessageArgs,
  type SessionToolSendMessageResult,
  type SessionToolSessionSummary,
  type SessionToolTask,
} from '@/core/session-tools/sessionToolSpecs';
import type { AskUserAnswers, ChatMessage, Conversation, ConversationMeta, ConversationSummary } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import type { SessionToolBinding } from '@/features/chat/ChatSessionHost';
import type { PendingInteractionSnapshot } from '@/features/chat/interactions/SessionInteractions';
import { ChatInbox, type InboxDelivery } from '@/features/chat/session-messaging/ChatInbox';
import { formatLastReply, formatSessionSnapshot } from '@/features/chat/session-messaging/formatSessionSnapshot';
import { runContextTool } from '@/features/chat/session-messaging/runContextTool';
import { isMissed, missedBefore, ScheduledMessages } from '@/features/chat/session-messaging/ScheduledMessages';
import { assertCurrentTask, type ScheduledPromptDraft, type ScheduledPrompts, ScheduledTasks } from '@/features/chat/session-messaging/ScheduledTasks';
import {
  assertResolvedOwner,
  assertSessionPermission,
  assertSessionProject,
  listProjectDestinations,
  listProviderDestinations,
  listSessionProfiles,
  type NewSessionOptions,
  type OpenDraftOptions,
  resolveDraftOptions,
  resolveNewSessionOptions,
  resolveSessionChoice,
  type SessionChoice,
  type SessionOptions,
} from '@/features/chat/session-messaging/sessionOptionResolution';
import { describeTask, draftTask } from '@/features/chat/session-messaging/sessionTaskTools';
import { reportUndeliveredMessages, takeUndeliveredMessages } from '@/features/chat/sessions/undeliveredMessages';
import { sessionStatusKind } from '@/features/chat/state/sessionStatus';
import { defaultChatSeed, sessionToolSeed } from '@/features/chat/utils/chatCreation';
import { t } from '@/i18n/i18n';
import { throwIfAborted } from '@/utils/abort';

export interface ClientSessionOptions {
  readonly providers: readonly SessionToolProviderDestination[];
  readonly projects: readonly Omit<SessionToolProjectDestination, 'current'>[];
}

export interface ClientCreateSessionOptions extends SessionOptions {
  readonly title?: string;
  readonly text: string;
}

/** One message to an existing session, whoever sends it. */
interface SendRequest extends Pick<SessionOptions, 'model' | 'reasoning'> {
  readonly sender: MessageSender;
  readonly sessionId: string;
  /** Omitted only by an interrupt that just stops the session. */
  readonly text?: string;
  readonly mode?: MessageSendMode;
  /** The saved timed message being sent. */
  readonly savedId?: string;
}

/** A new session and its first message. */
type StartRequest = {
  readonly options: NewSessionOptions & Pick<ClientCreateSessionOptions, 'text'>;
} & (
  | { readonly kind: 'inbox'; readonly chat: 'new_chat' | 'quick_chat'; readonly taskFolderPath?: string;
      readonly sender: MessageSender; readonly savedId: string; readonly permissionMode?: string }
  | { readonly kind: 'plugin'; readonly title?: string; onCreated(id: string): void }
  | { readonly kind: 'session-tool'; readonly sender: MessageSender; readonly seed: ReturnType<typeof sessionToolSeed> }
  | { readonly kind: 'scheduled'; readonly sender: MessageSender; readonly savedId: string; readonly permissionMode?: string }
);

const USER: MessageSender = { kind: 'user' };
const fromSession = ({ id, title }: ConversationSummary): MessageSender =>
  ({ kind: 'session', session: { from: title, sessionId: id } });

export interface ClientCreatedSession {
  readonly sessionId: string;
  readonly status: MessageDeliveryStatus;
}

export interface ClientSendOptions {
  /** Required unless `mode` is `interrupt`, which without text only stops the session. */
  readonly text?: string;
  readonly mode?: 'queue' | MessageSendMode;
}

export type ClientSessionListOptions = Partial<SessionListFilters>;

type ClientSessionState =
  | { readonly status: 'idle'; readonly review?: 'unread' | 'error' }
  | { readonly status: 'running' | 'awaiting-user'; readonly review?: never };

export type ClientSessionSummary = Omit<SessionToolSessionSummary, 'self' | 'status'> & ClientSessionState;

export interface ClientSessionList {
  readonly sessions: readonly ClientSessionSummary[];
  readonly truncated?: true;
}

/** Owns the one send path shared by session tools and outside clients, and each one's rules; recipient execution belongs to its session runtime. */
export class SessionMessagingService {
  private readonly shutdown = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  /** A new id can appear in listings during the first metadata write, before it has a mailbox. */
  private readonly firstDeliveries = new Map<string, Promise<unknown>>();
  private readonly scheduled = new ScheduledMessages({
    shutdown: this.shutdown.signal,
    getMailbox: () => this.deps.getHost().storage.mailbox,
    send: message => this.track(this.shutdown.signal, signal => this.sendTimed(message, signal)),
    onChanged: () => this.deps.onScheduledChanged?.(),
  });
  private readonly tasks = new ScheduledTasks(
    () => this.deps.getHost().storage.repeatingTasks, this.scheduled, () => this.deps.onScheduledChanged?.(),
  );
  readonly inbox = new ChatInbox(
    () => this.deps.getHost().storage,
    request => this.track(this.shutdown.signal, signal => this.deliverInbox(request, signal)),
  );
  readonly scheduledPrompts: ScheduledPrompts = {
    list: () => this.tasks.list(),
    save: (draft, original) => this.track(this.shutdown.signal, async signal => {
      const checked = await this.checkTaskRecipient(draft, signal);
      if (original) assertCurrentTask(this.tasks, original);
      return this.tasks.save(checked, original?.id);
    }),
    sendNow: id => this.tasks.sendNow(id),
    setPaused: (id, paused) => this.tasks.setPaused(id, paused),
    remove: id => this.tasks.remove(id),
  };

  constructor(private readonly deps: {
    getHost(): ChatFeatureHost;
    getActiveConversationId(): string | null;
    /** Re-renders open model controls after a session's selection is switched. */
    refreshModelControls(providerId: ProviderId): void;
    /** Lists of scheduled prompts must render again. */
    onScheduledChanged?(): void;
  }) {}

  bindSessionTools(conversationId: string): SessionToolBinding {
    const binding = new AbortController();
    const invoke = <T extends object>(signal: AbortSignal, operation: (signal: AbortSignal) => Promise<T>) =>
      this.track(AbortSignal.any([signal, binding.signal]), async current => {
        const result = await operation(current);
        if (current.aborted) return result;
        const undeliveredMessages = takeUndeliveredMessages(this.deps.getHost().app, conversationId);
        return undeliveredMessages.length ? { ...result, undeliveredMessages } : result;
      });
    return {
      port: {
        inbox: (args, signal) => invoke(signal, async current => {
          const caller = await this.resolve(conversationId, current);
          return this.inbox.forSession(caller, args, current);
        }),
        context: (args, signal) => invoke(signal, async current => {
          const caller = await this.resolve(conversationId, current);
          return runContextTool(this.deps.getHost(), caller, args, current);
        }),
        listProfiles: signal => invoke(signal, async () => ({ profiles: listSessionProfiles(this.deps.getHost()) })),
        create: (args, signal) => invoke(signal, current => this.create(conversationId, args, current)),
        list: (args, signal) => invoke(signal, current => this.list(conversationId, args, current)),
        send: (args, signal) => invoke(signal, current => this.send(conversationId, args, current)),
        listTasks: signal => invoke(signal, async () => ({ tasks: this.tasks.publicTasks().map(task => describeTask(this.deps.getHost(), task)) })),
        manageTask: (args, signal) => invoke(signal, current => this.manageTask(conversationId, args, current)),
        read: (args, signal) => invoke(signal, current => this.read(args, current)),
      },
      dispose: () => binding.abort(new Error('The caller session binding was released')),
    };
  }

  getActiveSessionId(): string | null { return this.deps.getActiveConversationId(); }

  listSessionOptions(): Promise<ClientSessionOptions> {
    return this.track(this.shutdown.signal, async () => {
      const host = this.deps.getHost();
      return { providers: listProviderDestinations(host), projects: listProjectDestinations(host) };
    });
  }

  /** Validate before a companion request can open a view or take focus. */
  resolveDraft(options: OpenDraftOptions) {
    throwIfAborted(this.shutdown.signal, 'Session messaging is shutting down');
    return resolveDraftOptions(this.deps.getHost(), options);
  }

  createSession(options: ClientCreateSessionOptions): Promise<ClientCreatedSession> {
    const { title, ...captured } = options;
    if (title !== undefined && (typeof title !== 'string' || !title.trim())) {
      return Promise.reject(new Error('"title" must be a non-empty string.'));
    }
    return this.track(this.shutdown.signal, async signal => {
      let created: string | undefined;
      try {
        const { target, status } = await this.startSession({
          kind: 'plugin', title: title?.trim(), options: captured, onCreated: id => { created = id; },
        }, signal);
        return { sessionId: target.id, status };
      } catch (cause) {
        if (created === undefined) throw cause;
        throw Object.assign(new Error('Session created but the first message could not be submitted', { cause }), {
          sessionId: created,
        });
      }
    });
  }

  /** An outside client's send: plain user input, or a stop when an interrupt has no text. */
  sendAsUser(sessionId: string, options: ClientSendOptions): Promise<MessageSendStatus> {
    const { text, mode = 'queue' } = options;
    if (text === undefined ? mode !== 'interrupt' : typeof text !== 'string' || !text.trim()) {
      return Promise.reject(new Error('"text" is required unless mode is "interrupt"'));
    }
    return this.track(this.shutdown.signal, async signal => {
      const { status } = await this.sendMessage({ sender: USER, sessionId, text, ...(mode === 'queue' ? {} : { mode }) }, signal);
      return status;
    });
  }

  /** Only a confirmed deletion pauses a series. An unavailable synced record can return by the next run. */
  pauseProfileSchedules(id: string): void {
    try {
      for (const task of this.tasks.list()) {
        if (task.repeat && task.at && 'newSession' in task && 'profileId' in task.newSession && task.newSession.profileId === id) {
          this.tasks.setPaused(task.id, true);
          new Notice(task.title + ' · ' + t('chat.scheduled.paused'));
        }
      }
    } catch {
      // Removal has committed. Delivery still rejects the missing profile.
      new Notice(t('chat.scheduled.unreadable'));
    }
  }

  renameMailFolders(oldPath: string, newPath: string): void {
    this.tasks.renameMailFolders(oldPath, newPath);
  }

  /** Continues delivering messages saved when Claudian last closed, and starts the timer for later ones. */
  async resumeDelivery(): Promise<void> {
    try {
      this.tasks.planMissingRuns();
    } catch { /* A file cannot be read now. The list says so, and what the mailbox has is still sent. */ }
    await Promise.all([this.resumeWaiting(), this.scheduled.sendDue()]);
  }

  private resumeWaiting(): Promise<void> {
    return this.track(this.shutdown.signal, async signal => {
      const host = this.deps.getHost();
      const { recipientIds, discardedMail } = host.storage.mailbox;
      for (const ref of discardedMail) {
        await this.inbox.markFailed(ref).catch(() => new Notice(t('chat.inbox.changeFailed')));
      }
      if (!recipientIds.length) return;
      await host.ensureConversationMetadataLoaded(recipientIds);
      throwIfAborted(signal, 'Session messaging is shutting down');
      await Promise.allSettled(recipientIds.map(async id => {
        const target = host.getConversationSummary(id);
        // Metadata that cannot be read now may be readable at the next launch.
        if (target) (await this.ensureRecipient(target, signal)).wake();
      }));
    });
  }

  /** Refuses a recipient that is unavailable now, whoever saves the task. */
  private async checkTaskRecipient(draft: ScheduledPromptDraft, signal: AbortSignal): Promise<ScheduledPromptDraft> {
    const host = this.deps.getHost();
    if (draft.mail) {
      if (!draft.title.trim() || !draft.text.trim()) throw new Error('Enter a subject and message.');
      await this.inbox.validateQuote(draft.mail, 'recipientId' in draft ? draft.recipientId : undefined);
      throwIfAborted(signal, 'Scheduling cancelled');
    }
    if ('recipientId' in draft) {
      if (draft.mail && !draft.repeat) {
        await host.ensureConversationMetadataLoaded([draft.recipientId]);
        throwIfAborted(signal, 'Scheduling cancelled');
        if (host.getConversationSummary(draft.recipientId)?.isArchived) return draft;
      }
      await this.resolveRecipient(draft.recipientId, signal);
    } else {
      if (draft.mail) this.assertMailFolder(draft.newSession.chat ?? 'new_chat', draft.newSession.taskFolderPath);
      const choice = resolveNewSessionOptions(host, draft.newSession, 'saved');
      assertSessionPermission(choice.providerId, draft.newSession.permissionMode);
      if ('profileId' in draft.newSession && draft.newSession.permissionMode && !draft.newSession.provider) {
        return { ...draft, newSession: { ...draft.newSession, provider: choice.providerId } };
      }
    }
    return draft;
  }

  /** The caller only helps with a task, which is the user's and carries nothing about the caller. */
  private async manageTask(
    callerId: string, { state, ...args }: SessionToolManageTaskArgs, signal: AbortSignal,
  ): Promise<SessionToolTask | SessionToolDeletedTask> {
    const host = this.deps.getHost();
    const caller = await this.resolve(callerId, signal);
    const find = (id: string) => {
      const task = this.tasks.publicTasks().find(item => item.id === id);
      if (!task) throw new Error(`No task has the id "${id}". It may have run or been deleted.`);
      return task;
    };
    const { taskId, ...changes } = args;
    if (taskId === undefined) {
      const draft = draftTask(host, args, undefined, caller);
      await this.checkTaskRecipient(draft, signal);
      return describeTask(host, find(this.tasks.save(draft)));
    }
    if (state === 'deleted') {
      const { title } = find(taskId);
      this.tasks.remove(taskId);
      return { taskId, title, state };
    }
    const draft = () => draftTask(host, args, find(taskId), caller);
    const isChanged = Object.keys(changes).length > 0;
    if (isChanged) await this.checkTaskRecipient(draft(), signal);
    // Another call may have changed the task meanwhile, so the changes apply to what it is now.
    const next = isChanged ? draft() : undefined;
    if (state && !(next ?? find(taskId)).repeat) {
      throw new Error(`Only a repeating task can be ${state === 'paused' ? 'paused' : 'resumed'}.`);
    }
    if (next) this.tasks.save(next, taskId);
    if (state && (state === 'paused') !== (find(taskId).at === null)) this.tasks.setPaused(taskId, state === 'paused');
    return describeTask(host, find(taskId));
  }

  /** Sends a due message or skips it, then plans the run that follows it. */
  private async sendTimed(timed: TimedMessage, signal: AbortSignal): Promise<void> {
    const isRun = timed.taskId !== undefined;
    const missed = isMissed(timed);
    // The run after a missed one may itself be due and not yet too late.
    const after = missed ? missedBefore() : undefined;
    // A repeating task only skips this run, so it needs no notice.
    if (isRun && missed) this.deps.getHost().storage.mailbox.remove([timed.id]);
    else if (missed) this.dropTimed(timed, 'chat.scheduled.skipped');
    else await this.deliverTimed(timed, signal);
    // After shutdown the message may still be saved, so the next launch plans what follows it.
    if (isRun && !signal.aborted) this.tasks.planMissingRuns(after);
  }

  /** A busy session needs the same prompt only once, so runs at a short interval do not pile up in its queue. */
  private isAlreadyWaiting(timed: Extract<TimedMessage, { recipientId: string }>): boolean {
    return timed.taskId !== undefined && this.deps.getHost().storage.mailbox.load(timed.recipientId)
      .some(({ message: { sender, text } }) => {
        if (sender.kind !== 'user') return false;
        if (sender.inboxThreadId) {
          return !!timed.mail && sender.mail?.kind === 'letter' && sender.mail.seriesId === timed.taskId;
        }
        return !timed.mail && text === timed.message.text;
      });
  }

  private async deliverTimed(timed: TimedMessage, signal: AbortSignal): Promise<void> {
    const { id: savedId, message } = timed;
    try {
      if ('recipientId' in timed && this.isAlreadyWaiting(timed)) {
        // Its queue may not have started since the launch, which would hold back every later run too.
        const mailbox = await this.ensureRecipient(await this.resolveRecipient(timed.recipientId, signal), signal);
        this.deps.getHost().storage.mailbox.remove([savedId]);
        mailbox.wake();
      } else if (timed.mail) {
        const result = await this.inbox.sendScheduled(timed);
        if (!result.historySaved) new Notice(t('chat.inbox.historyFailed'));
      } else if ('recipientId' in timed) {
        await this.sendMessage({ ...message, sessionId: timed.recipientId, savedId }, signal);
      } else {
        await this.startSession({
          kind: 'scheduled', sender: message.sender, options: { ...timed.newSession, text: message.text }, savedId,
          permissionMode: 'permissionMode' in timed.newSession ? timed.newSession.permissionMode : undefined,
        }, signal);
      }
    } catch {
      // Shutdown leaves it for the next launch.
      if (signal.aborted) return;
      this.dropTimed(timed, 'chat.scheduled.sendFailed');
    }
  }

  /** Tells the user which task was dropped, or the sending session about its own message. */
  private dropTimed(timed: TimedMessage, taskNotice: 'chat.scheduled.skipped' | 'chat.scheduled.sendFailed'): void {
    const { app, storage } = this.deps.getHost();
    storage.mailbox.remove([timed.id]);
    if (isScheduledTask(timed)) new Notice(t(taskNotice, { title: timed.title }));
    else if ('recipientId' in timed) reportUndeliveredMessages(app, timed.recipientId, [timed.message]);
  }

  /** Sorted by name, as the plugin API documents, whatever order the user keeps. */
  listProfiles(): Promise<readonly SessionToolProfile[]> {
    return this.track(this.shutdown.signal, async () => listSessionProfiles(this.deps.getHost())
      .sort((a, b) => a.name.localeCompare(b.name)));
  }

  listSessions(options: ClientSessionListOptions = {}): Promise<ClientSessionList> {
    const filters = decodeSessionListOptions(options);
    if (typeof filters === 'string') return Promise.reject(new Error(filters));
    return this.track(this.shutdown.signal, signal => this.list(null, { ...filters, includeProviders: false }, signal));
  }

  /** Rejects when the session does not exist or is archived. */
  requireSession(sessionId: string): Promise<void> {
    return this.track(this.shutdown.signal, async signal => { await this.resolve(sessionId, signal); });
  }

  markRead(sessionId: string): Promise<void> {
    return this.track(this.shutdown.signal, async signal => {
      await this.resolve(sessionId, signal);
      this.deps.getHost().sessionRuntimes.get(sessionId)?.attention.acknowledgeReview();
    });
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

  beginShutdown(): void {
    this.shutdown.abort(new Error('Session messaging is shutting down'));
    this.scheduled.stop();
  }

  async dispose(): Promise<void> {
    this.beginShutdown();
    while (this.pending.size) await Promise.allSettled([...this.pending]);
    await this.inbox.settled();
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
    callerId: string | null,
    args: SessionToolListDestinationsArgs,
    signal: AbortSignal,
  ) {
    const host = this.deps.getHost();
    if (callerId !== null) {
      await host.ensureConversationMetadataLoaded([callerId]);
      throwIfAborted(signal, 'Session tool call was cancelled');
    }
    let candidates = await host.loadConversationList();
    throwIfAborted(signal, 'Session tool call was cancelled');
    const caller = callerId === null ? null : this.requireActiveSession(candidates.find(record => record.id === callerId));
    let projectId = args.projectId;
    if (projectId !== undefined) {
      assertSessionProject(host, projectId, 'list');
    } else if (args.project && caller) {
      assertResolvedOwner(caller);
      const project = host.projects.get(caller.projectId);
      if (!project) throw new Error('This session is not in a project.');
      projectId = project.id;
    }
    const query = args.query?.trim().toLowerCase();
    if (projectId) candidates = candidates.filter(record => record.projectId === projectId);
    if (query) candidates = candidates.filter(record => record.title.toLowerCase().includes(query));
    const { records, truncated } = this.recentSessions(candidates, args.limit, args.includeArchived);
    const sessions = records.map(record => ({
      sessionId: record.id,
      title: record.title,
      provider: record.providerId,
      ...this.status(record.id, callerId === null),
      active: record.id === this.deps.getActiveConversationId(),
      lastActivityAt: new Date(record.lastActivityAt).toISOString(),
      ...(record.isArchived ? { archived: true as const } : {}),
      ...(record.id === callerId ? { self: true as const } : {}),
    }));
    return {
      sessions,
      ...(truncated ? { truncated } : {}),
      ...(args.includeProviders ? { providers: listProviderDestinations(host) } : {}),
      ...(args.includeProjects ? { projects: listProjectDestinations(host, caller?.projectId) } : {}),
    } satisfies SessionToolDestinations;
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
      ...this.status(conversation.id),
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

  private status(id: string, includeReview = false): ClientSessionState {
    const runtime = this.deps.getHost().sessionRuntimes.get(id);
    const kind = sessionStatusKind(runtime?.isWorking ?? false, runtime?.statusAttention);
    if (kind === 'action-required') return { status: 'awaiting-user' };
    if (kind === 'running') return { status: 'running' };
    return includeReview && kind ? { status: 'idle', review: kind } : { status: 'idle' };
  }

  /** Only an explicit human send can restore a destination. A recurring run never revives a chat. */
  private async deliverInbox(request: InboxDelivery, signal: AbortSignal): Promise<ClientCreatedSession> {
    const { destination, sender, text, messageId: savedId } = request;
    const host = this.deps.getHost();
    if (destination.kind !== 'existing') {
      const { kind, taskFolderPath, permissionMode, ...options } = destination;
      const { target, status } = await this.startSession({
        kind: 'inbox', chat: kind, taskFolderPath, permissionMode, sender, savedId, options: { ...options, text },
      }, signal);
      return { sessionId: target.id, status };
    }
    const { sessionId } = destination;
    if (request.restore) {
      await host.ensureConversationMetadataLoaded([sessionId]);
      throwIfAborted(signal, 'Inbox delivery cancelled');
      if (host.getConversationSummary(sessionId)?.isArchived) {
        await host.conversationLifecycle.setArchived(sessionId, false);
      }
    }
    const { status } = await this.sendMessage({ sessionId, text, sender, savedId }, signal);
    if (status !== 'started' && status !== 'queued') throw new Error('Expected queued inbox delivery.');
    return { sessionId, status };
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

  private startSession(request: StartRequest, signal: AbortSignal) {
    // Bind the operation before creation can publish its id, even for a synchronous host.
    const delivery = Promise.resolve().then(() => this.createAndDeliver(request, signal, id => {
      this.firstDeliveries.set(id, delivery);
      const release = () => this.firstDeliveries.delete(id);
      void delivery.then(release, release);
    }));
    return delivery;
  }

  private assertMailFolder(chat: 'new_chat' | 'quick_chat', path: string | undefined) {
    const host = this.deps.getHost();
    if (path !== undefined && (chat !== 'new_chat' || !host.settings.enableExperimentalChat
      || !(host.app.vault.getAbstractFileByPath(path) instanceof TFolder))) {
      throw new Error('The task folder is unavailable.');
    }
  }

  private async createAndDeliver(request: StartRequest, signal: AbortSignal, onIdAllocated: (id: string) => void) {
    const { options } = request;
    const { text, projectId } = options;
    if (typeof text !== 'string' || !text.trim()) throw new Error('"text" must be a non-empty string.');
    const host = this.deps.getHost();
    const purpose = request.kind === 'session-tool' && request.seed.origin?.kind === 'session-tool' ? 'delegate'
      : request.kind === 'scheduled' || (request.kind === 'inbox' && options.model !== undefined) ? 'saved' : 'new';
    const choice = resolveNewSessionOptions(host, options, purpose);
    if ('permissionMode' in request) assertSessionPermission(choice.providerId, request.permissionMode);
    throwIfAborted(signal, 'Session tool call was cancelled');
    if (request.kind === 'inbox') this.assertMailFolder(request.chat, request.taskFolderPath);
    const created = await host.createConversation({
      onIdAllocated,
      ...choice,
      ...(request.kind === 'plugin' && request.title ? { title: request.title } : {}),
      ...('permissionMode' in request && request.permissionMode ? { selectedPermissionMode: request.permissionMode } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(request.kind === 'session-tool' && request.seed),
      ...(request.kind === 'inbox' && request.chat === 'new_chat' && {
        ...defaultChatSeed(host.settings),
        ...(request.taskFolderPath && { taskFolderPath: request.taskFolderPath }),
      }),
    });
    // The session is now published. A failed first delivery must leave it addressable.
    if (request.kind === 'plugin') request.onCreated(created.id);
    throwIfAborted(signal, 'Session tool call was cancelled');
    // Resolved directly: `resolveRecipient` would wait for this very delivery.
    const target = await this.resolve(created.id, signal);
    // Creation may have queued behind an archive and dropped the requested membership.
    if (projectId !== undefined && target.projectId !== projectId) {
      throw new Error(`Project "${projectId}" became unavailable during session creation`);
    }
    const mailbox = await this.ensureRecipient(target, signal);
    const sender = 'sender' in request ? request.sender : USER;
    const savedId = 'savedId' in request ? request.savedId : undefined;
    return { target, status: await mailbox.deliver({ message: { sender, text }, id: savedId, signal }) };
  }

  /** Every message to an existing session goes through here. */
  private async sendMessage(request: SendRequest, signal: AbortSignal): Promise<{ target: ConversationSummary; status: MessageSendStatus }> {
    const target = await this.resolveRecipient(request.sessionId, signal);
    const host = this.deps.getHost();
    const { sender, text, mode, savedId, model, reasoning } = request;
    if (text === undefined) {
      throwIfAborted(signal, 'Session tool call was cancelled');
      // Nothing to deliver: stopping is a session operation, and an unloaded session has nothing to stop.
      return { target, status: host.sessionRuntimes.get(target.id)?.stopMainWork() ? 'interrupted' : 'idle' };
    }
    const deliver = async (recipient: ConversationSummary, choice?: SessionChoice) => {
      throwIfAborted(signal, 'Session tool call was cancelled');
      const mailbox = await this.ensureRecipient(recipient, signal);
      if (choice) {
        await this.switchSelection(recipient, request, choice);
        // As with a user choice, a later switch wins and a cancelled or failed delivery keeps a committed switch.
        throwIfAborted(signal, 'Session tool call was cancelled');
      }
      return { target: recipient, status: await mailbox.deliver({ message: { sender, text }, mode, id: savedId, signal }) };
    };
    if (model === undefined && reasoning === undefined) return deliver(target);
    // History can supersede a usage hint or default. Validate effort against the recovered model
    // before acquiring a runtime. An explicit model takes precedence without waiting for recovery.
    if (model === undefined && !target.selectedModel) {
      return host.withRecoveredModel(target.id, summary => {
        throwIfAborted(signal, 'Session tool call was cancelled');
        const current = this.requireActiveSession(summary);
        return deliver(current, resolveSessionChoice(request, host.settings, current));
      });
    }
    return deliver(target, resolveSessionChoice(request, host.settings, target));
  }

  private async switchSelection(target: ConversationSummary, request: SendRequest, choice: SessionChoice): Promise<void> {
    // A pending model write can change the recipient after the summary was read.
    await this.deps.getHost().updateConversation(target.id, {
      ...(request.model !== undefined && { selectedModel: choice.model }),
      ...(choice.reasoning !== undefined && { selectedReasoning: choice.reasoning }),
    });
    try { this.deps.refreshModelControls(target.providerId); } catch { /* The switch already committed. */ }
  }

  private async create(callerId: string, args: SessionToolCreateSessionArgs, signal: AbortSignal): Promise<SessionToolSendMessageResult> {
    const caller = await this.resolve(callerId, signal);
    const { intent = 'delegate', ...options } = args;
    if (intent === 'delegate' || options.projectId === undefined) assertResolvedOwner(caller);
    const { target, status } = await this.startSession({
      kind: 'session-tool', options, sender: fromSession(caller),
      seed: sessionToolSeed(this.deps.getHost().settings, caller, intent),
    }, signal);
    return { sessionId: target.id, title: target.title, provider: target.providerId, status };
  }

  private async send(
    callerId: string, { at, ...args }: SessionToolSendMessageArgs, signal: AbortSignal,
  ): Promise<SessionToolSendMessageResult | SessionToolScheduledMessageResult> {
    const caller = await this.resolve(callerId, signal);
    if (at !== undefined && args.text !== undefined) {
      const { id, title, providerId } = await this.resolveRecipient(args.sessionId, signal);
      this.scheduled.add({
        id: randomUUID(), recipientId: id, at, message: { sender: fromSession(caller), text: args.text },
      });
      return { sessionId: id, title, provider: providerId, status: 'scheduled', at };
    }
    if (args.sessionId === callerId) throw new Error('A session cannot send a message to itself');
    const { target, status } = await this.sendMessage({ sender: fromSession(caller), ...args }, signal);
    return { sessionId: target.id, title: target.title, provider: target.providerId, status };
  }
}

import { Notice } from 'obsidian';

import type { ChatRewindMode, ConversationBranchResult } from '@/core/execution';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type {
  ChatMessage,
  ChatRole,
  Conversation,
  ConversationMutablePatch,
  ConversationSelections,
  ProviderId,
} from '@/core/types';
import type { ChatSessionHost } from '@/features/chat/ChatSessionHost';
import type { ComposerDraftController } from '@/features/chat/composer/ComposerDraftController';
import { getTaskFolder } from '@/features/chat/conversation/ChatArtifacts';
import { ConversationBranching } from '@/features/chat/conversation/ConversationBranching';
import type { TaskGroup } from '@/features/chat/conversation/ConversationLifecycle';
import { ConversationRewind, type ConversationSaveOptions } from '@/features/chat/conversation/ConversationRewind';
import { resolveChatSystemInstructions } from '@/features/chat/execution/chatExecutionConfiguration';
import { type ChatExecutionCoordinator, ChatExecutionPreHandoffError } from '@/features/chat/execution/ChatExecutionCoordinator';
import { reloadWorkerContext, resolveSessionForExecution, resolveSessionInstructions } from '@/features/chat/execution/SessionInstructions';
import type { LinkedContentController, LinkedContentSubmissionToken } from '@/features/chat/linked-content';
import type { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import {
  pickWelcomeGreeting,
  renderWelcomeContent,
} from '@/features/chat/rendering/WelcomeRenderer';
import type { ChatState } from '@/features/chat/state/ChatState';
import { t } from '@/i18n/i18n';
import { rewriteVaultPathAfterRename } from '@/utils/path';

/** Longest a progress-only change waits for its coalesced save. */
const PROGRESS_SAVE_DELAY_MS = 1_000;

export interface ConversationCreationOptions extends ConversationSelections {
  providerId: ProviderId;
  selectedModel?: string;
  /** The frozen draft seed; the repository drops it if it no longer names a live project at creation. */
  projectId?: string;
  profileId?: string;
  chatRole?: 'orchestrator';
  taskFolderPath?: string;
}

type DraftSeedContext = Pick<ConversationCreationOptions, 'projectId' | 'profileId' | 'chatRole' | 'taskFolderPath'>;

interface DraftContext extends DraftSeedContext {
  phase: 'editable' | 'frozen';
}

type ComposerContext = DraftContext | {
  phase: 'bound';
  projectId?: string;
  profileId?: string;
  chatRole?: ChatRole;
  taskFolderPath?: string;
} | {
  phase: 'pending';
  chatRole: 'worker';
  taskFolderPath?: never;
  profileId?: string;
  projectId?: never;
};

export interface ConversationCallbacks {
  onConversationLoaded?: () => void;
}

/** The tab session capabilities conversation transitions coordinate with. */
export interface ConversationSession {
  readonly canNavigateConversation: boolean;
  readonly hasActiveTurn: boolean;
  runConversationNavigation(operation: (signal: AbortSignal) => Promise<unknown>): Promise<void>;
}

export interface ConversationControllerDeps {
  plugin: ChatSessionHost;
  state: ChatState;
  renderer: MessageRenderer | null;
  getWelcomeEl: () => HTMLElement | null;
  setWelcomeEl: (el: HTMLElement | null) => void;
  drafts: ComposerDraftController;
  session: ConversationSession;
  getLinkedContentController: () => LinkedContentController;
  getExecutionCoordinator: () => ChatExecutionCoordinator | null;
  ensureExecutionInitialized?: () => Promise<boolean>;
  getSelectedModel?: () => string | null;
  ensureExecutionForConversation?: (conversation: Conversation | null) => Promise<void>;
  /** True once the owning tab has begun teardown. */
  isClosing?: () => boolean;
  /** The transcript now shows the bound conversation (or the blank entry point) in full. */
  isConversationHydrated?: () => boolean;
  onConversationHydrated?: () => void;
  onPersistenceChanged?: () => void;
  onBranchPreviewCancelled?: () => void;
  /** The draft's context or lock changed. */
  onDraftContextChanged?: () => void;
}

export class ConversationController {
  private deps: ConversationControllerDeps;
  private callbacks: ConversationCallbacks;
  private pendingProgressSave: { supersede: () => void } | null = null;
  private pendingSaves = 0;
  private creation: Promise<void> | null = null;
  /**
   * A draft's project, profile and role have the same lifetime as its Linked content.
   * First-turn admission freezes it against the user's choices until creation settles. A folder rename, or an
   * unavailable project or task, still updates it, so a failed first turn returns a usable seed.
   */
  #draftContext: DraftContext = { phase: 'editable' };
  get hasPendingPersistence(): boolean { return this.pendingSaves > 0 || !!this.pendingProgressSave || !!this.creation; }
  awaitCreation(): Promise<void> { return this.creation ?? Promise.resolve(); }
  readonly #setTransition: ReturnType<ChatState['claimTransitionWriter']>;
  readonly #branching: ConversationBranching;
  readonly #rewind: ConversationRewind;

  constructor(deps: ConversationControllerDeps, callbacks: ConversationCallbacks = {}) {
    this.deps = deps;
    this.callbacks = callbacks;
    this.#setTransition = deps.state.claimTransitionWriter();
    const ensureExecutionInitialized = deps.ensureExecutionInitialized
      && (() => this.deps.ensureExecutionInitialized!());
    const isClosing = (): boolean => this.deps.isClosing?.() ?? false;
    this.#branching = new ConversationBranching({
      state: deps.state,
      setRewinding: value => this.#setTransition('isRewinding', value),
      get renderer() { return deps.renderer; },
      drafts: deps.drafts,
      session: deps.session,
      getExecutionCoordinator: () => this.#getExecutionCoordinator(),
      ensureExecutionInitialized,
      getSelectedModel: () => this.deps.getSelectedModel?.() ?? null,
      getSystemInstructions: async workingDirectory => {
        const { plugin, state } = this.deps;
        const id = state.currentConversationId;
        const conversation = id ? await resolveSessionForExecution(plugin, id) : null;
        if (!conversation) throw new Error('Conversation is missing.');
        const promptSettings = { ...plugin.settings };
        const sessionInstructions = resolveSessionInstructions(plugin, conversation);
        const executionWorkspace = await ProviderRegistry.resolveExecutionWorkspace(plugin.providerHost, conversation.providerId, workingDirectory);
        return resolveChatSystemInstructions(promptSettings, executionWorkspace, sessionInstructions);
      },
      isClosing,
      save: () => this.save(),
      renderTranscript: (messages, syncWelcomeVisibility) => (
        this.#renderTranscript(messages, syncWelcomeVisibility)
      ),
    });
    this.#rewind = new ConversationRewind({
      plugin: deps.plugin,
      state: deps.state,
      setRewinding: value => this.#setTransition('isRewinding', value),
      session: deps.session,
      drafts: deps.drafts,
      getExecutionCoordinator: () => this.#getExecutionCoordinator(),
      ensureExecutionInitialized,
      isClosing,
      save: (updateLastActivity, options) => this.save(updateLastActivity, options),
      renderTranscript: messages => this.#renderTranscript(messages),
    });
  }

  #getExecutionCoordinator(): ChatExecutionCoordinator | null {
    return this.deps.getExecutionCoordinator();
  }

  // ============================================
  // Conversation Lifecycle
  // ============================================

  /**
   * Loads the current tab conversation, or starts at entry point if none.
   *
   * Entry point (no conversation) shows welcome screen without
   * creating a conversation. Conversation is created lazily on first message.
   */
  async loadActive(): Promise<void> {
    const { plugin, state } = this.deps;

    const conversationId = state.currentConversationId;
    const conversation = conversationId ? await plugin.loadConversationForSession(conversationId) : null;

    if (conversationId && !conversation) throw new Error(`Conversation ${conversationId} no longer exists`);

    // No active conversation - start at entry point
    if (!conversation) {
      await this.#resetToEntryState();
      this.deps.getLinkedContentController().resetAutoDraft();
      this.#renderTranscript([]);

      this.callbacks.onConversationLoaded?.();
      return;
    }

    await this.deps.ensureExecutionForConversation?.(conversation);
    this.#restoreConversation(conversation);

    this.callbacks.onConversationLoaded?.();
  }

  rewind(userMessageId: string, mode?: ChatRewindMode): Promise<void> {
    return this.#rewind.run(userMessageId, mode);
  }

  /** Withdraws a stopped prompt that got nothing back; see `ConversationRewind.withdraw`. */
  withdrawStoppedPrompt(userMessageId: string, restoreDraft: () => void): Promise<boolean> {
    return this.#rewind.withdraw(userMessageId, restoreDraft);
  }

  navigateBranch(messageId: string, branchMessageId?: string): Promise<void> {
    return this.#branching.navigate(messageId, branchMessageId);
  }

  cancelBranchDraft(options?: { render?: boolean }): void {
    const hadDraft = this.#branching.hasDraft;
    this.#branching.cancelDraft(options);
    if (hadDraft && !this.#branching.hasDraft) this.deps.onBranchPreviewCancelled?.();
  }

  get visibleMessages(): readonly ChatMessage[] {
    return this.#branching.visibleMessages;
  }

  get hasBranchDraft(): boolean {
    return this.#branching.hasDraft;
  }

  get isPreviewingBranch(): boolean {
    return this.#branching.isPreviewing;
  }

  /** Runs inside the already admitted main turn, without taking a second operation. */
  commitBranchDraft(signal?: AbortSignal): Promise<ConversationBranchResult> {
    return this.#branching.commitDraft(signal);
  }

  /**
   * The composer shows the bound conversation's context or the blank draft's seed. Only a
   * draft's seed can change, and not while first-turn admission holds it for the pending creation. Reads the
   * session's own conversation id, so it is right before any presentation publishes the runtime (draft handoff).
   */
  get context(): ComposerContext {
    const { plugin, state } = this.deps;
    const conversationId = state.currentConversationId;
    if (conversationId) {
      const summary = plugin.getConversationSummary(conversationId);
      if (summary?.chatMembership?.phase === 'pending') {
        return { phase: 'pending', chatRole: 'worker', profileId: summary.profileId };
      }
      return {
        projectId: summary?.projectId, profileId: summary?.profileId, chatRole: summary?.chatMembership?.role,
        phase: 'bound', taskFolderPath: summary?.chatMembership?.taskFolderPath,
      };
    }
    return { ...this.#draftContext };
  }

  /** A worker's project is unknown until its orchestrator loads or is confirmed absent. */
  async retryPendingContext(): Promise<boolean> {
    const { plugin, state } = this.deps;
    const id = state.currentConversationId;
    if (!id || this.context.phase !== 'pending') return true;
    const resolved = await reloadWorkerContext(plugin, id, key => plugin.getConversationSummary(key)).catch(() => null);
    if (state.currentConversationId !== id) return false;
    if (!resolved) new Notice(t('chat.executionNotices.orchestratorUnavailable'));
    return !!resolved;
  }

  selectProfile(profileId: string | undefined): void {
    if (this.context.phase !== 'editable') return;
    this.#setDraftContext({ ...this.#draftContext, profileId });
  }

  #requireTaskFolder(path: string): void {
    if (!getTaskFolder(this.deps.plugin.app, path)) {
      throw new ChatExecutionPreHandoffError('Missing task folder', t('chat.linkedContent.missingNotice', { path }));
    }
  }

  /** Keep the recoverable seed current without changing a first turn already admitted. */
  renameDraftFolder(oldPath: string, newPath: string): void {
    const draft = this.#draftContext;
    if (!draft.taskFolderPath || this.deps.state.currentConversationId) return;
    const path = rewriteVaultPathAfterRename(draft.taskFolderPath, oldPath, newPath, true);
    if (path) this.#setDraftContext({ ...draft, taskFolderPath: path });
  }

  /** Only an explicit new draft opts in. A later settings change leaves admitted work intact. */
  seedExperimentalChat(taskFolderPath?: string): void {
    if (!this.deps.plugin.settings.enableExperimentalChat || this.context.phase !== 'editable') return;
    if (taskFolderPath) this.#requireTaskFolder(taskFolderPath);
    this.#setDraftContext({ ...this.#draftContext, chatRole: 'orchestrator', ...(taskFolderPath && { taskFolderPath }) });
  }

  /**
   * Reseeds the blank draft's project, or clears it with null. Resolved when chosen: the draft may have become a
   * conversation, or frozen its seed, meanwhile; a started session keeps its project here.
   */
  selectProject(projectId: string | null): void {
    if (this.context.phase !== 'editable') return;
    this.seedDraftProject(projectId);
  }

  /**
   * Seeds the project a blank draft joins when its first input creates the Conversation. One archived or deleted
   * while the menu offering it was open leaves the draft without a project.
   */
  seedDraftProject(projectId: string | null): void {
    if (this.deps.state.currentConversationId) throw new Error('Only a blank draft can be seeded with a project');
    if (this.#draftContext.phase === 'frozen') throw new Error('The project seed cannot change while the Conversation is being created');
    this.#setDraftContext({ ...this.#draftContext, projectId: this.#isLiveProject(projectId) ? projectId : undefined });
  }

  #isLiveProject(projectId: string | null | undefined): projectId is string {
    return !!projectId && this.deps.plugin.projects.get(projectId)?.isArchived === false;
  }

  /**
   * Clears the draft's project once it is archived or deleted, so restoring that project does not bring it back. A
   * first turn already admitted keeps its captured seed, and the repository checks that when creating the session.
   */
  leaveUnavailableProject(): void {
    if (this.#isLiveProject(this.#draftContext.projectId)) return;
    this.#setDraftContext({ ...this.#draftContext, projectId: undefined });
  }

  /** Clears the draft's task folder once that task is archived. The chat keeps its kind and project. */
  leaveTask(task: TaskGroup): void {
    const draft = this.#draftContext;
    if (draft.taskFolderPath !== task.taskFolderPath || draft.projectId !== task.projectId) return;
    this.#setDraftContext({ ...draft, taskFolderPath: undefined });
  }

  /** Captures the seed for the first turn's creation; it stays frozen until creation or `releaseDraftContext`. */
  freezeDraftContext(): DraftSeedContext {
    this.#setDraftContext({ ...this.#draftContext, phase: 'frozen' });
    const { projectId, profileId, chatRole, taskFolderPath } = this.#draftContext;
    return {
      ...(projectId && { projectId }),
      ...(profileId && { profileId }),
      ...(chatRole && { chatRole }),
      ...(taskFolderPath && { taskFolderPath }),
    };
  }

  /** Returns the seed to the draft after its first turn failed before creating the Conversation. */
  releaseDraftContext(): void {
    this.#setDraftContext({ ...this.#draftContext, phase: 'editable' });
  }

  #setDraftContext(next: DraftContext): void {
    const current = this.#draftContext;
    if (current.projectId === next.projectId && current.profileId === next.profileId
      && current.chatRole === next.chatRole && current.taskFolderPath === next.taskFolderPath && current.phase === next.phase) return;
    this.#draftContext = next;
    this.deps.onDraftContextChanged?.();
  }

  /** Creates the Conversation with its frozen draft context and any ordinary chat's Linked content. */
  async createConversation(
    token: LinkedContentSubmissionToken | null,
    options: ConversationCreationOptions,
  ): Promise<void> {
    const pending = this.createConversationShell(token, options);
    this.creation = pending;
    try { await pending; }
    finally { if (this.creation === pending) this.creation = null; this.deps.onPersistenceChanged?.(); }
  }

  private async createConversationShell(
    token: LinkedContentSubmissionToken | null,
    options: ConversationCreationOptions,
  ): Promise<void> {
    const { plugin, state } = this.deps;
    if (options.taskFolderPath) this.#requireTaskFolder(options.taskFolderPath);
    const conversation = await plugin.createConversation({
      ...options,
      ...(token?.path ? { linkedContentPath: token.path } : {}),
    });
    state.currentConversationId = conversation.id;
    this.#setDraftContext({ phase: 'editable' });

    const linkedContent = this.deps.getLinkedContentController();
    if (token) linkedContent.commitSubmission(token);
    else linkedContent.lock(undefined);
  }

  /**
   * Saves the current conversation.
   *
   * If we're at an entry point (no conversation yet) and have messages,
   * creates a new conversation first (lazy creation).
   *
   * For native sessions (new conversations with sessionId from SDK),
   * only metadata is saved - the SDK handles message persistence.
   */
  async save(updateLastActivity = false, options?: ConversationSaveOptions): Promise<void> {
    this.pendingSaves++;
    try { await this.persist(updateLastActivity, options); }
    catch (error) {
      // The unsaved state stays dirty so a later save, such as before release, retries it.
      this.deps.state.markConversationDirty();
      throw error;
    } finally { this.pendingSaves--; this.deps.onPersistenceChanged?.(); }
  }

  private async persist(updateLastActivity: boolean, options?: ConversationSaveOptions): Promise<void> {
    // Every save persists the whole current state, including any coalesced progress.
    this.pendingProgressSave?.supersede();
    this.pendingProgressSave = null;
    if (this.deps.isConversationHydrated?.() === false) return;
    const { plugin, state } = this.deps;

    // Entry point with no messages - nothing to save
    if (!state.currentConversationId && state.messages.length === 0) {
      return;
    }

    // Entry point with messages - create conversation lazily
    // New conversations always use SDK-native storage.
    if (!state.currentConversationId && state.messages.length > 0) {
      throw new Error('Cannot save messages before the Conversation shell is created');
    }

    // Changes made while the write is pending are not in this snapshot and stay pending.
    const revision = state.conversationRevision;
    const updates: ConversationMutablePatch = {
      messages: state.messages,
      usage: state.usage ?? undefined,
    };

    if (updateLastActivity) {
      updates.lastActivityAt = Date.now();
    }

    if (options && 'resumeAtMessageId' in options) {
      updates.resumeAtMessageId = options.resumeAtMessageId;
    }
    if (options?.resetProviderSession) {
      updates.sessionId = null;
      updates.providerState = undefined;
    }

    await plugin.updateConversation(state.currentConversationId!, updates);
    state.markConversationSaved(revision);
    await this.#branching.refreshMetadata();
  }

  /**
   * Coalesces display-only progress into one trailing save. The next direct save of any kind,
   * including close, teardown, and navigation saves, supersedes it without another write.
   * `persist` runs the save from its owner's queue; only the scheduling call receives the promise.
   */
  scheduleProgressSave(persist: () => Promise<void> | null | undefined): Promise<void> | undefined {
    if (this.pendingProgressSave) return undefined;
    let pending!: { supersede: () => void };
    const due = new Promise<boolean>((resolve) => {
      const timer = window.setTimeout(() => resolve(true), PROGRESS_SAVE_DELAY_MS);
      pending = {
        supersede: () => {
          window.clearTimeout(timer);
          resolve(false);
        },
      };
    });
    this.pendingProgressSave = pending;
    return due.then(async (isDue) => {
      if (!isDue) return;
      if (this.pendingProgressSave === pending) this.pendingProgressSave = null;
      await persist();
    });
  }

  /**
   * Shared logic for restoring a conversation into the current tab.
   */
  #restoreConversation(conversation: Conversation): void {
    const { state } = this.deps;

    this.#branching.reset();
    state.currentConversationId = conversation.id;
    state.messages = [...conversation.messages];
    state.usage = conversation.usage ?? null;
    state.discardPendingConversationSave();

    this.deps.getLinkedContentController().lock(conversation.linkedContentPath);

    this.#renderTranscript(state.messages);
    this.deps.onConversationHydrated?.();
  }

  /** Clears the tab back to the blank entry point; a conversation is created on first send. */
  async #resetToEntryState(): Promise<void> {
    const { state } = this.deps;
    this.#branching.reset();
    state.currentConversationId = null;
    state.clearMessages();
    state.usage = null;
    state.discardPendingConversationSave();

    await this.#getExecutionCoordinator()?.bindConversation(null);
    this.deps.onConversationHydrated?.();
  }

  /** Replaces the rendered transcript, which recreates the welcome element above it. */
  #renderTranscript(messages: ChatMessage[], syncWelcomeVisibility = true): void {
    this.deps.state.writeEditStates.clear();
    this.deps.setWelcomeEl(this.deps.renderer?.renderMessages(messages, () => this.#greeting()) ?? null);
    if (syncWelcomeVisibility) this.updateWelcomeVisibility();
  }

  // ============================================
  // Welcome & Greeting
  // ============================================

  #greeting(): string {
    return pickWelcomeGreeting(this.deps.plugin.settings.userName?.trim(), new Date(), Math.random());
  }

  /** Updates welcome element visibility based on message count. */
  updateWelcomeVisibility(): void {
    const welcomeEl = this.deps.getWelcomeEl();
    if (!welcomeEl) return;

    if (this.deps.state.messages.length === 0) {
      welcomeEl.removeClass('claudian-hidden');
    } else {
      welcomeEl.addClass('claudian-hidden');
    }
  }

  /**
   * Initializes the welcome greeting for a new tab without a conversation.
   * Called when a new tab is activated and has no conversation loaded.
   */
  initializeWelcome(): void {
    const welcomeEl = this.deps.getWelcomeEl();
    if (!welcomeEl) return;

    // Only add greeting if not already present
    if (!welcomeEl.querySelector('.claudian-welcome-greeting')) {
      renderWelcomeContent(welcomeEl, this.#greeting());
      this.deps.setWelcomeEl(welcomeEl);
    }

    this.updateWelcomeVisibility();
  }

}

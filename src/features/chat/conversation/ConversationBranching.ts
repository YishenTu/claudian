import { Notice } from 'obsidian';

import type { ConversationBranchResult, ProviderSystemInstructions } from '@/core/execution';
import { getUserDisplayText } from '@/core/prompt/promptContext';
import type { ChatMessage } from '@/core/types';
import type { ComposerDraftController } from '@/features/chat/composer/ComposerDraftController';
import type { ConversationSession } from '@/features/chat/conversation/ConversationController';
import { buildChatExecutionConfiguration } from '@/features/chat/execution/chatExecutionConfiguration';
import { type ChatExecutionCoordinator, ChatExecutionPreHandoffError } from '@/features/chat/execution/ChatExecutionCoordinator';
import type { MessageRenderer, ReadingAnchor } from '@/features/chat/rendering/MessageRenderer';
import type { ChatState } from '@/features/chat/state/ChatState';
import { t } from '@/i18n/i18n';

export interface ConversationBranchingDeps {
  state: ChatState;
  setRewinding(value: boolean): void;
  renderer: Pick<MessageRenderer, 'refreshBranchButtons' | 'refreshBranchButtonState' | 'captureReadingAnchor' | 'restoreReadingAnchor'> | null;
  drafts: Pick<ComposerDraftController, 'destination' | 'capture' | 'restore' | 'dropEdit'>;
  session: Pick<ConversationSession, 'canNavigateConversation' | 'runConversationNavigation'>;
  getExecutionCoordinator: () => ChatExecutionCoordinator | null;
  ensureExecutionInitialized?: () => Promise<boolean>;
  getSelectedModel?: () => string | null;
  /** The bound conversation's live project instructions, resolved for each branch operation. */
  getSystemInstructions: (workingDirectory: string) => Promise<ProviderSystemInstructions>;
  isClosing?: () => boolean;
  /** Persists the current conversation state. */
  save: () => Promise<void>;
  /** Replaces the rendered transcript, optionally resyncing welcome visibility to the state. */
  renderTranscript: (messages: ChatMessage[], syncWelcomeVisibility: boolean) => void;
}

type BranchDraft = { conversationId: string; message: ChatMessage; readingAnchor: ReadingAnchor | null };
type BranchState =
  | { kind: 'idle' }
  | { kind: 'preview'; draft: BranchDraft }
  | { kind: 'committing'; draft?: BranchDraft }
  | { kind: 'recovery'; draft?: BranchDraft };

/**
 * Sole owner of the tab's conversation-branch state. Editing an earlier prompt previews the
 * transcript before it and holds the prompt as a draft; the next main turn commits that draft
 * as a provider branch. A branch whose persistence is uncertain stays in recovery and later
 * attempts reconcile instead of replaying the navigation.
 */
export class ConversationBranching {
  #state: BranchState = { kind: 'idle' };

  constructor(private readonly deps: ConversationBranchingDeps) {}

  get hasDraft(): boolean {
    return this.#state.kind !== 'idle';
  }

  /** The composer holds the edit of an earlier prompt; a branch awaiting recovery has already taken it. */
  get isPreviewing(): boolean {
    return this.#state.kind === 'preview';
  }

  /** The transcript the user sees: a preview shows only the messages before the edited prompt. */
  get visibleMessages(): readonly ChatMessage[] {
    const { messages } = this.deps.state;
    if (this.#state.kind !== 'preview') return messages;
    const index = messages.indexOf(this.#state.draft.message);
    return index < 0 ? messages : messages.slice(0, index);
  }

  /** Forgets branch state when the tab loads another conversation or a new chat. */
  reset(): void {
    this.#state = { kind: 'idle' };
  }

  async navigate(messageId: string, branchMessageId?: string): Promise<void> {
    const { state, drafts, session: navigation } = this.deps;
    if (drafts.destination !== 'main') {
      new Notice(t('chat.branching.collapseSide'));
      return;
    }
    if (!navigation.canNavigateConversation) return;
    if (this.#state.kind === 'recovery') {
      await navigation.runConversationNavigation(signal => this.#changeBranch(undefined, undefined, signal));
      return;
    }
    const messages = state.messages;
    const message = messages.find(item => item.id === messageId);
    const conversationId = state.currentConversationId;
    if (!conversationId || !message || message.role !== 'user' || message.isInterrupt) return;
    if (messages.find(item => item.role === 'user' && !item.isInterrupt) === message) return;
    if (!message.userMessageId) {
      new Notice(t('chat.branching.savedRequired'));
      return;
    }
    const unsent = drafts.capture('main');
    if (unsent.content.trim() || unsent.images.length) {
      new Notice(t('chat.branching.clearDraft'));
      return;
    }
    if (!branchMessageId) {
      this.#state = { kind: 'preview', draft: { conversationId, message,
        readingAnchor: this.deps.renderer?.captureReadingAnchor() ?? null } };
      const content = getUserDisplayText(message);
      this.deps.renderTranscript(messages.slice(0, messages.indexOf(message)), false);
      drafts.restore('main', { content, images: message.images, editsPrompt: true }, { focus: true, notify: true });
      return;
    }
    await navigation.runConversationNavigation(signal => this.#changeBranch(message, branchMessageId, signal));
  }

  /**
   * Leaves a branch preview, dropping its unsent edit and, unless the presentation is going away
   * (`render: false`), the full transcript and reading position.
   */
  cancelDraft(options: { render?: boolean } = {}): void {
    if (this.#state.kind !== 'preview') return;
    const { draft } = this.#state;
    this.#state = { kind: 'idle' };
    const { state } = this.deps;
    if (this.deps.isClosing?.() || state.currentConversationId !== draft.conversationId) return;
    this.deps.drafts.dropEdit();
    if (options.render === false) return;
    this.deps.renderTranscript(state.messages, true);
    if (draft.readingAnchor) this.deps.renderer?.restoreReadingAnchor(draft.readingAnchor);
  }

  /** Runs inside the already admitted main turn, without taking a second operation. */
  async commitDraft(signal?: AbortSignal): Promise<ConversationBranchResult> {
    const branch = this.#state;
    if (branch.kind === 'idle') return { status: 'committed', messages: this.deps.state.messages };
    if (branch.kind === 'committing') return { status: 'failed', error: 'Branch navigation is in progress.' };
    if (branch.kind === 'recovery') return this.#changeBranch(undefined, undefined, signal);
    if (this.deps.state.currentConversationId !== branch.draft.conversationId
      || !this.deps.state.messages.includes(branch.draft.message)) return { status: 'failed', error: 'Conversation changed.' };
    return this.#changeBranch(branch.draft.message, undefined, signal);
  }

  /** Refreshes native prompt ids and sibling branches for the saved transcript. */
  async refreshMetadata(): Promise<void> {
    const { state } = this.deps;
    const conversationId = state.currentConversationId;
    const coordinator = this.deps.getExecutionCoordinator();
    if (!coordinator?.supportsConversationBranches || state.isStreaming) return;
    const branchState = await coordinator.getConversationBranches(state.messages).catch(() => null);
    if (!branchState) return;
    const { branches, userMessageIds } = branchState;
    if (state.currentConversationId !== conversationId || coordinator !== this.deps.getExecutionCoordinator()) return;
    for (const message of state.messages) {
      if (!message.userMessageId && userMessageIds[message.id]) message.userMessageId = userMessageIds[message.id];
      if (message.userMessageId && branches[message.userMessageId]) message.treeBranches = branches[message.userMessageId];
    }
    this.deps.renderer?.refreshBranchButtons(state.messages);
  }

  async #changeBranch(message?: ChatMessage, branchMessageId?: string, signal?: AbortSignal): Promise<ConversationBranchResult> {
    const { state, renderer } = this.deps;
    const conversationId = state.currentConversationId;
    if (!conversationId) return { status: 'failed', error: 'Conversation is missing.' };
    const previous = this.#state;
    let draft = previous.kind === 'idle' ? undefined : previous.draft;
    let coordinator: ChatExecutionCoordinator | null = null;
    const isCurrent = () => !this.deps.isClosing?.() && state.currentConversationId === conversationId
      && (!coordinator || coordinator === this.deps.getExecutionCoordinator());
    this.#state = { kind: 'committing', draft };
    this.deps.setRewinding(true);
    let result: ConversationBranchResult = { status: 'failed', error: 'Execution is unavailable.' };
    try {
      if (this.deps.ensureExecutionInitialized && !await this.deps.ensureExecutionInitialized()) return result;
      coordinator = this.deps.getExecutionCoordinator();
      if (!coordinator || !isCurrent()) return result;
      const model = this.deps.getSelectedModel?.() ?? undefined;
      const systemInstructions = await this.deps.getSystemInstructions(coordinator.workingDirectory);
      if (!isCurrent()) return { status: 'cancelled' };
      const configuration = buildChatExecutionConfiguration({ model }, systemInstructions);
      const request = { configuration, signal };
      result = message
        ? await coordinator.navigateConversationBranch({ ...request, userMessageId: message.userMessageId!, branchMessageId })
        : await coordinator.reconcileConversationBranch(request);
      if (!isCurrent()) return { status: 'failed', error: 'Conversation changed.' };
      // Recover once immediately. Further retries use reconciliation, never replay the navigation.
      if (result.status === 'recovery-required') {
        const recovered = await coordinator.reconcileConversationBranch(request);
        result = recovered.status === 'committed' || recovered.status === 'cancelled' ? recovered : { status: 'recovery-required',
          error: 'error' in recovered ? recovered.error : 'Branch recovery was cancelled.' };
      }
      if (!isCurrent()) return { status: 'failed', error: 'Conversation changed.' };
      if ((result.status === 'committed' || result.status === 'cancelled') && result.messages) {
        state.messages = result.messages;
        state.usage = result.usage ?? null;
        if (result.status === 'cancelled' && draft) {
          const restored = state.messages.find(item => item.userMessageId === draft!.message.userMessageId);
          draft = restored ? { ...draft, message: restored } : undefined;
        }
        const messages = state.messages;
        const visible = result.status === 'cancelled' && draft
          ? messages.slice(0, messages.indexOf(draft.message)) : messages;
        this.deps.renderTranscript(visible, true);
        try { await this.deps.save(); }
        catch (error) { result = { status: 'recovery-required', messages: result.messages, error: String(error) }; }
      }
      if (!isCurrent()) return { status: 'failed', error: 'Conversation changed.' };
      if (result.status === 'failed' || result.status === 'recovery-required') new Notice(result.error);
      return result;
    } catch (error) {
      // A failed context read precedes navigation. Retrying the edit must still visit its branch point.
      if (error instanceof ChatExecutionPreHandoffError) {
        result = { status: 'failed', error: error.userMessage ?? error.message };
        new Notice(result.error);
        return result;
      }
      result = { status: 'recovery-required', error: String(error) };
      new Notice(t('chat.branching.reconcileFailed', { error: result.error }));
      return result;
    } finally {
      if (!isCurrent()) this.#state = { kind: 'idle' };
      else if (result.status === 'committed') this.#state = { kind: 'idle' };
      else if (result.status === 'recovery-required' || (previous.kind === 'recovery' && result.status === 'failed')) {
        this.#state = { kind: 'recovery', draft };
      } else {
        // Only an attached presentation can still show the preview.
        this.#state = draft && this.deps.renderer ? { kind: 'preview', draft } : { kind: 'idle' };
      }
      this.deps.setRewinding(false);
      renderer?.refreshBranchButtonState();
    }
  }
}

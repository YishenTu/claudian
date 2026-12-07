import { Notice } from 'obsidian';

import type { ChatRewindConflict, ChatRewindMode, ChatRewindResult } from '@/core/execution';
import { extractUserDisplayContent } from '@/core/prompt/promptContext';
import type { ChatMessage } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import type { ComposerDraftController } from '@/features/chat/composer/ComposerDraftController';
import type { ChatExecutionCoordinator } from '@/features/chat/execution/ChatExecutionCoordinator';
import type { ChatState } from '@/features/chat/state/ChatState';
import { findRewindContext } from '@/features/chat/utils/rewind';
import { t } from '@/i18n/i18n';
import { confirm } from '@/shared/modals/ConfirmModal';

const MAX_REWIND_CONFLICT_PATHS = 5;

/** How a conversation save repositions the provider session. */
export type ConversationSaveOptions = {
  resumeAtMessageId?: string;
  resetProviderSession?: boolean;
};

export interface ConversationRewindDeps {
  plugin: Pick<ChatFeatureHost, 'app'>;
  state: ChatState;
  setRewinding(value: boolean): void;
  session: { readonly hasActiveTurn: boolean };
  drafts: Pick<ComposerDraftController, 'restore'>;
  getExecutionCoordinator: () => ChatExecutionCoordinator | null;
  ensureExecutionInitialized?: () => Promise<boolean>;
  isClosing?: () => boolean;
  save: (updateLastActivity: boolean, options: ConversationSaveOptions) => Promise<void>;
  /** Re-renders the transcript and its welcome element after truncation. */
  renderTranscript: (messages: ChatMessage[]) => void;
}

function buildRewindConflictConfirmation(conflicts: readonly ChatRewindConflict[]): string {
  const visiblePaths = conflicts
    .slice(0, MAX_REWIND_CONFLICT_PATHS)
    .map(conflict => `- ${conflict.path}`);
  const omitted = conflicts.length - visiblePaths.length;
  if (omitted > 0) visiblePaths.push(`- +${omitted} more`);
  return t('chat.rewind.confirmMessageConflicts', {
    count: conflicts.length,
    files: visiblePaths.join('\n'),
  });
}

function failed(error: string): void {
  new Notice(t('chat.rewind.failed', { error }));
}

/** A prompt a rewind can target, with the check that it still can after each await. */
interface RewindTarget {
  readonly userMessage: ChatMessage;
  readonly nativeUserMessageId: string;
  readonly prevAssistantUuid: string | undefined;
  readonly isCurrent: () => boolean;
}

/**
 * Rewinds a conversation to before one of its user prompts, restoring that prompt to the
 * composer. The target is revalidated after every await, so a switch, edit, or execution
 * rebind during preview or confirmation abandons the rewind.
 */
export class ConversationRewind {
  constructor(private readonly deps: ConversationRewindDeps) {}

  async run(
    userMessageId: string,
    mode: ChatRewindMode = 'code-and-conversation',
  ): Promise<void> {
    const { plugin, state } = this.deps;

    if (state.isRewinding) {
      new Notice(t('chat.rewind.inProgress'));
      return;
    }
    if (this.deps.session.hasActiveTurn) {
      new Notice(t('chat.rewind.unavailableStreaming'));
      return;
    }

    const target = this.#resolveTarget(userMessageId);
    if (target === 'missing') {
      failed('Message not found');
      return;
    }
    if (!target) {
      new Notice(t('chat.rewind.unavailableNoUuid'));
      return;
    }
    const { userMessage: userMsg, nativeUserMessageId, prevAssistantUuid } = target;

    this.deps.setRewinding(true);
    try {
      const coordinator = await this.#prepareExecution(failed);
      if (!coordinator) return;
      if (!target.isCurrent()) {
        failed('Conversation changed while rewinding.');
        return;
      }
      /** True while the tab is idle and both the target and its execution are unchanged. */
      const canProceed = (): boolean => {
        if (this.deps.session.hasActiveTurn) {
          new Notice(t('chat.rewind.unavailableStreaming'));
          return false;
        }
        if (!target.isCurrent() || this.deps.getExecutionCoordinator() !== coordinator) {
          failed('Conversation changed while rewinding.');
          return false;
        }
        return true;
      };

      let confirmationMessage = mode === 'conversation'
        ? t('chat.rewind.confirmMessageConversationOnly')
        : t('chat.rewind.confirmMessage');
      if (mode === 'code-and-conversation') {
        let preview;
        try {
          preview = await coordinator.previewRewind(nativeUserMessageId, prevAssistantUuid, mode);
        } catch (e) {
          failed(e instanceof Error ? e.message : 'Unknown error');
          return;
        }
        if (!preview.canRewind) {
          new Notice(t('chat.rewind.cannot', { error: preview.error ?? 'Unknown error' }));
          return;
        }
        if (preview.conflicts && preview.conflicts.length > 0) {
          confirmationMessage = buildRewindConflictConfirmation(preview.conflicts);
        }
        if (!canProceed()) return;
      }

      const confirmed = await confirm(
        plugin.app,
        confirmationMessage,
        t('chat.rewind.confirmButton')
      );
      if (!confirmed) return;
      if (!canProceed()) return;

      let result;
      try {
        result = await coordinator.rewind(nativeUserMessageId, prevAssistantUuid, mode);
      } catch (e) {
        failed(e instanceof Error ? e.message : 'Unknown error');
        return;
      }
      if (!result.canRewind) {
        new Notice(t('chat.rewind.cannot', { error: result.error ?? 'Unknown error' }));
        return;
      }
      if (!target.isCurrent() || this.deps.getExecutionCoordinator() !== coordinator) {
        failed('Conversation changed while rewinding.');
        return;
      }

      const restoredContent = userMsg.displayContent
        ?? extractUserDisplayContent(userMsg.content)
        ?? userMsg.content;
      const saveError = await this.#truncate(target, result, () => {
        this.deps.drafts.restore('main', { content: restoredContent, images: userMsg.images }, { focus: true, notify: true });
      });

      const filesChanged = result.filesChanged?.length ?? 0;
      if (saveError) {
        new Notice(
          mode === 'conversation'
            ? t('chat.rewind.noticeConversationOnlySaveFailed', { error: saveError })
            : t('chat.rewind.noticeSaveFailed', { count: String(filesChanged), error: saveError })
        );
        return;
      }

      new Notice(
        mode === 'conversation'
          ? t('chat.rewind.noticeConversationOnly')
          : t('chat.rewind.notice', { count: String(filesChanged) })
      );
    } finally {
      this.deps.setRewinding(false);
    }
  }

  /**
   * Withdraws a just-stopped prompt that got nothing back: a conversation-only rewind without
   * confirmation, so the provider drops the prompt too. The stopped turn calls this while it
   * settles, so neither another turn nor an interactive rewind can start meanwhile, and input sent
   * meanwhile queues as usual. `restoreDraft` runs once the transcript no longer holds the prompt.
   * Returns false, leaving everything as it was, when the prompt cannot be withdrawn alone. Only a
   * rewind that fails outright is reported.
   */
  async withdraw(userMessageId: string, restoreDraft: () => void): Promise<boolean> {
    if (this.deps.state.isRewinding) return false;
    const target = this.#resolveTarget(userMessageId);
    if (!target || target === 'missing') return false;

    const coordinator = await this.#prepareExecution(() => {});
    if (!coordinator || !target.isCurrent()) return false;
    let result: ChatRewindResult;
    try {
      result = await coordinator.rewind(target.nativeUserMessageId, target.prevAssistantUuid, 'conversation');
    } catch (e) {
      // The provider may have dropped the prompt before failing, so its fate is reported, not hidden.
      failed(e instanceof Error ? e.message : 'Unknown error');
      return false;
    }
    if (!result.canRewind || !target.isCurrent() || this.deps.getExecutionCoordinator() !== coordinator) return false;
    const saveError = await this.#truncate(target, result, restoreDraft);
    if (saveError) new Notice(t('chat.rewind.noticeConversationOnlySaveFailed', { error: saveError }));
    return true;
  }

  /** The rewindable prompt with this id, null when it is not rewindable, or `missing`. */
  #resolveTarget(userMessageId: string): RewindTarget | null | 'missing' {
    const { state } = this.deps;
    const msgs = state.messages;
    const userIdx = msgs.findIndex(m => m.id === userMessageId);
    if (userIdx === -1) return 'missing';
    const userMessage = msgs[userIdx];
    const nativeUserMessageId = userMessage.userMessageId;
    if (!nativeUserMessageId) return null;
    const rewindCtx = findRewindContext(msgs, userIdx);
    if (!rewindCtx.hasResponse) return null;
    const { prevAssistantUuid } = rewindCtx;
    const conversationId = state.currentConversationId;
    return {
      userMessage,
      nativeUserMessageId,
      prevAssistantUuid,
      isCurrent: () => {
        if (state.currentConversationId !== conversationId) return false;
        const currentMessages = state.messages;
        const currentUserIdx = currentMessages.findIndex(message => message.id === userMessageId);
        if (currentUserIdx < 0) return false;
        if (currentMessages[currentUserIdx].userMessageId !== nativeUserMessageId) return false;
        const currentContext = findRewindContext(currentMessages, currentUserIdx);
        return currentContext.hasResponse
          && currentContext.prevAssistantUuid === prevAssistantUuid;
      },
    };
  }

  /** The bound execution coordinator once execution is initialized; null after reporting why not. */
  async #prepareExecution(report: (error: string) => void): Promise<ChatExecutionCoordinator | null> {
    if (this.deps.ensureExecutionInitialized) {
      let initialized: boolean;
      try {
        initialized = await this.deps.ensureExecutionInitialized();
      } catch (e) {
        report(e instanceof Error ? e.message : 'Failed to initialize agent service');
        return null;
      }
      if (this.deps.isClosing?.()) return null;
      if (!initialized) {
        report('Agent service not available');
        return null;
      }
    }
    const coordinator = this.deps.getExecutionCoordinator();
    if (!coordinator) report('Agent execution not available');
    return coordinator;
  }

  /** Drops the rewound prompt and everything after it, then saves; returns the save error, if any. */
  async #truncate(target: RewindTarget, result: ChatRewindResult, restoreDraft: () => void): Promise<string | null> {
    const { state } = this.deps;
    state.truncateAt(target.userMessage.id);
    state.usage = null;
    restoreDraft();
    this.deps.renderTranscript(state.messages);
    try {
      await this.deps.save(
        true,
        result.sessionStrategy === 'checkpoint-resume'
          ? {
            resumeAtMessageId: result.resumeAtMessageId ?? undefined,
            resetProviderSession: !result.resumeAtMessageId,
          }
          : { resumeAtMessageId: undefined },
      );
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : 'Failed to save';
    }
  }
}

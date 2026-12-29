import type { TitleGenerationService } from '@/core/providers/types';
import { type ChatMessage, hasChosenTitle, isCanonicalUserMessage } from '@/core/types';
import type { ChatSessionHost } from '@/features/chat/ChatSessionHost';
import type { ConversationController, ConversationCreationOptions } from '@/features/chat/conversation/ConversationController';
import { ConversationTitleGeneration } from '@/features/chat/conversation/ConversationTitleGeneration';
import type { LinkedContentController } from '@/features/chat/linked-content';
import type { ChatState } from '@/features/chat/state/ChatState';
import type { ChatTurnRequest } from '@/features/chat/state/types';

export interface FirstTurnAdmissionDeps {
  host: ChatSessionHost;
  state: ChatState;
  conversationController: Pick<
    ConversationController, 'createConversation' | 'freezeDraftContext' | 'releaseDraftContext'
  >;
  getLinkedContentController: () => LinkedContentController;
  getTitleGenerationService: () => TitleGenerationService | null;
}

/** One main turn's admission into its Conversation, from creation through Linked content binding. */
export interface TurnAdmission {
  /**
   * Creates the Conversation this turn starts using the draft context captured at begin.
   * The target is resolved only when a Conversation must be created.
   */
  ensureConversation(resolveTarget: () => ConversationCreationOptions): Promise<void>;
  /** Titles a Conversation after its first user message is admitted. */
  titleFirstTurn(): Promise<void>;
  /** Returns the captured Linked content draft and draft context when this turn never created its Conversation. */
  rollbackIfUncreated(): void;
  /** Binds the Linked content this turn carries to the provider. */
  bind(request: ChatTurnRequest): ChatTurnRequest;
}

/**
 * Owns the first-turn policy of a Conversation: creation with frozen Linked content, its
 * title, and which admitted input carries that Linked content to the provider.
 */
export class FirstTurnAdmission {
  private readonly titles: ConversationTitleGeneration;

  constructor(private readonly deps: FirstTurnAdmissionDeps) {
    this.titles = new ConversationTitleGeneration({
      host: deps.host, getService: () => this.deps.getTitleGenerationService(),
    });
  }

  /** Freeze the draft before publishing the first user message. Only ordinary chats bind a primary path. */
  begin(transcriptBeforeTurn: readonly ChatMessage[], isCompact: boolean): TurnAdmission {
    const { state } = this.deps;
    const linkedContent = this.deps.getLinkedContentController();
    const context = state.currentConversationId ? null : this.deps.conversationController.freezeDraftContext();
    const link = context && !context.chatRole ? linkedContent.beginSubmission() : null;
    const firstInput = !isCompact && !transcriptBeforeTurn.some(isCanonicalUserMessage);

    return {
      ensureConversation: async resolveTarget => {
        if (state.currentConversationId) return;
        if (!context) {
          throw new Error('Missing draft context for new Conversation');
        }
        await this.deps.conversationController.createConversation(link, {
          ...resolveTarget(),
          ...context,
        });
      },
      titleFirstTurn: async () => {
        if (state.messages.length !== 1 || !state.currentConversationId) return;
        if (hasChosenTitle(this.deps.host.getConversationSummary(state.currentConversationId)?.titleGenerationStatus)) return;
        const firstUserMessage = state.messages.find(message => message.role === 'user');
        if (!firstUserMessage) return;
        await this.titles.titleFirstTurn(state.currentConversationId, firstUserMessage);
      },
      rollbackIfUncreated: () => {
        if (context && !state.currentConversationId) {
          if (link) linkedContent.rollbackSubmission(link);
          this.deps.conversationController.releaseDraftContext();
        }
      },
      bind: request => {
        // A new draft uses only its captured path. A retry after creation uses the locked conversation path.
        const path = context ? link?.path : linkedContent.getSnapshot().path ?? undefined;
        return this.#bindLinkedContent(request, firstInput ? path : undefined);
      },
    };
  }

  #bindLinkedContent(request: ChatTurnRequest, linkedContentPath: string | undefined): ChatTurnRequest {
    if (request.linkedContentPath === linkedContentPath) return request;

    const admittedRequest = { ...request };
    if (linkedContentPath) {
      admittedRequest.linkedContentPath = linkedContentPath;
    } else {
      delete admittedRequest.linkedContentPath;
    }
    return admittedRequest;
  }
}

import { Notice } from 'obsidian';

import { type BuiltInCommand, isBuiltInCommandSupported } from '@/core/commands/builtInCommands';
import type { ProviderCapabilities } from '@/core/providers/types';
import type { NewChatKind } from '@/features/chat/ChatFeatureHost';
import type { ChatSessionHost } from '@/features/chat/ChatSessionHost';
import { ResumeSessionDropdown } from '@/features/chat/input/ResumeSessionDropdown';
import type { SideChatController } from '@/features/chat/side-chat/SideChatController';
import { t } from '@/i18n/i18n';
import type { ComposerInputElement } from '@/shared/composer-dropdown/types';

export interface BuiltInCommandControllerDeps {
  plugin: Pick<ChatSessionHost, 'getConversationList'>;
  getCurrentConversationId: () => string | null;
  getInputContainerEl: () => HTMLElement;
  getInputEl: () => ComposerInputElement;
  getSideChatController?: () => SideChatController | null;
  /** Opens a picked session under the tab manager's layout policy, bound to this tab. */
  openConversation: (conversationId: string) => Promise<void>;
  /** Starts a new conversation under the tab manager's layout policy, bound to this tab. */
  startNewConversation: (kind: NewChatKind) => Promise<void>;
  /** Toggles the active provider's fast service tier when available. */
  toggleFastMode?: () => Promise<boolean>;
  approveRecentDenial?: () => Promise<'approved' | 'empty' | 'dismissed'>;
  /** Runs after the resume picker opens or closes. */
  onResumeDropdownVisibilityChange?: () => void;
}

/** Runs main-chat built-in commands and owns the resume picker they open. */
export class BuiltInCommandController {
  private activeResumeDropdown: ResumeSessionDropdown | null = null;

  constructor(private readonly deps: BuiltInCommandControllerDeps) {}

  /** `capabilities` are the destination provider's, resolved when the command was submitted. */
  async execute(command: BuiltInCommand, capabilities: ProviderCapabilities): Promise<void> {
    if (!isBuiltInCommandSupported(command, capabilities)) {
      new Notice(`/${command.name} is not supported by this provider.`);
      return;
    }

    switch (command.action) {
      case 'clear':
      case 'quick-chat':
        await this.deps.startNewConversation(command.action === 'quick-chat' ? 'quick' : 'default');
        break;
      case 'approve': {
        try {
          const result = await this.deps.approveRecentDenial?.() ?? 'empty';
          if (result === 'approved') new Notice(t('chat.approval.review.retryRecorded'));
          if (result === 'empty') new Notice(t('chat.approval.review.noDenials'));
        } catch (error) {
          new Notice(error instanceof Error ? error.message : String(error));
        }
        break;
      }
      case 'resume':
        this.#showResumeDropdown();
        break;
      case 'fast': {
        try {
          const toggled = await this.deps.toggleFastMode?.() ?? false;
          if (!toggled) {
            new Notice(t('chat.commands.fastUnavailable'));
          }
        } catch {
          new Notice(t('chat.commands.fastFailed'));
        }
        break;
      }
      case 'side': {
        const sideChat = this.deps.getSideChatController?.() ?? null;
        if (!sideChat) {
          new Notice(t('chat.sideChat.unsupportedProvider'));
          return;
        }
        await sideChat.handleCommandSubmission('', []);
        break;
      }
      default: {
        // Unknown command - notify user
        const unknownAction = typeof (command as { action?: unknown }).action === 'string'
          ? (command as { action: string }).action
          : 'unknown';
        new Notice(t('chat.commands.unknown', { command: unknownAction }));
        break;
      }
    }
  }

  // ============================================
  // Resume Session Dropdown
  // ============================================

  handleResumeKeydown(e: KeyboardEvent): boolean {
    if (!this.activeResumeDropdown?.isVisible()) return false;
    return this.activeResumeDropdown.handleKeydown(e);
  }

  isResumeDropdownVisible(): boolean {
    return this.activeResumeDropdown?.isVisible() ?? false;
  }

  destroyResumeDropdown(): void {
    if (this.activeResumeDropdown) {
      this.activeResumeDropdown.destroy();
      this.activeResumeDropdown = null;
      this.deps.onResumeDropdownVisibilityChange?.();
    }
  }

  #showResumeDropdown(): void {
    // Clean up any existing dropdown
    this.destroyResumeDropdown();

    const conversations = this.deps.plugin.getConversationList().filter(conversation => !conversation.isArchived);
    if (conversations.length === 0) {
      new Notice(t('chat.sessions.empty'));
      return;
    }

    this.activeResumeDropdown = new ResumeSessionDropdown(
      this.deps.getInputContainerEl(),
      this.deps.getInputEl(),
      conversations,
      this.deps.getCurrentConversationId(),
      {
        onSelect: (id) => {
          this.destroyResumeDropdown();
          this.deps.openConversation(id).catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            new Notice(t('chat.commands.openFailed', { error: msg }));
          });
        },
        onDismiss: () => {
          this.destroyResumeDropdown();
        },
      }
    );
    this.deps.onResumeDropdownVisibilityChange?.();
  }
}

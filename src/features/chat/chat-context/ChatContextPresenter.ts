import { setIcon } from 'obsidian';

import { ChatContextRow, type ChatFilesControl } from '@/features/chat/chat-context/ChatContextRow';
import { chatFileText, linkedFileName, renderChatFileRows } from '@/features/chat/chat-context/chatFileRows';
import { type ChatFiles, readArtifactFiles, readLinkedFiles } from '@/features/chat/chat-context/ChatFiles';
import type { ChatFeatureHost, NewChatKind } from '@/features/chat/ChatFeatureHost';
import type { ConversationController } from '@/features/chat/conversation/ConversationController';
import type { LinkedContentController } from '@/features/chat/linked-content';
import { LinkedContentPicker } from '@/features/chat/linked-content/LinkedContentPicker';
import { openVaultContent } from '@/features/chat/linked-content/openVaultContent';
import { ContextPopover, type ContextPopoverOptions } from '@/features/chat/utils/ContextPopover';
import { t } from '@/i18n/i18n';

/**
 * Where a chat's project and files show. A single pane has one row, above the transcript or under the composer.
 * In wide mode the sidebar lists the files. Drafts show their choices above the editor.
 */
export type ChatContextPlacement =
  | { readonly kind: 'header'; readonly hostEl: HTMLElement }
  | { readonly kind: 'footer' }
  | { readonly kind: 'zen' }
  | { readonly kind: 'sidebar' };

export interface ChatContextPresenterDeps {
  readonly plugin: Pick<ChatFeatureHost,
    'app' | 'settings' | 'projects' | 'conversationLifecycle' | 'getConversationSummary'>;
  readonly conversation: Pick<ConversationController, 'context' | 'selectProject'>;
  readonly linkedContent: LinkedContentController;
  getConversationId(): string | null;
  readonly rowEl: HTMLElement;
  /** The composer container hosts the wide draft row or the narrow footer. */
  readonly footerEl: HTMLElement;
  /** The files or the draft's identity may have changed; the sidebar shows the same chat. */
  onChanged(): void;
}

/** Shows one chat's project, kind and files. It reads them from their owners and keeps no copy. */
export class ChatContextPresenter {
  readonly #row: ChatContextRow;
  #placement: ChatContextPlacement = { kind: 'footer' };
  #welcome: HTMLElement | null = null;
  #popover: ContextPopover | null = null;

  constructor(private readonly deps: ChatContextPresenterDeps) {
    const { plugin, conversation } = deps;
    this.#row = new ChatContextRow(deps.rowEl, {
      projects: plugin.projects,
      // Read on use: a host can supply the lifecycle after its tabs.
      lifecycle: { setPlacement: (ids, placement) => plugin.conversationLifecycle.setPlacement(ids, placement) },
      conversation,
      getConversationId: () => deps.getConversationId(),
      togglePopover: options => this.#togglePopover(options),
    }, () => this.#activateFiles());
    this.#row.setPlacement('footer');
    deps.linkedContent.attachPresentation(() => {
      this.refresh();
      deps.onChanged();
    });
  }

  setPlacement(placement: ChatContextPlacement): void {
    const { rowEl, footerEl } = this.deps;
    const current = this.#placement;
    if (current.kind !== placement.kind || (placement.kind === 'header' && rowEl.parentElement !== placement.hostEl)) {
      this.closePopover();
      this.#placement = placement;
      if (placement.kind === 'zen') rowEl.remove();
      else if (placement.kind === 'sidebar') this.#row.setPlacement('draft');
      else {
        (placement.kind === 'header' ? placement.hostEl : footerEl).appendChild(rowEl);
        this.#row.setPlacement(placement.kind);
      }
    }
    this.refresh();
  }

  /** Zen keeps its picker in the welcome area, which is rebuilt with the transcript. */
  mountWelcome(slotEl: HTMLElement | null): void {
    this.#welcome = slotEl;
    this.#refreshWelcome();
  }

  /** Re-reads the project, title, kind and files from their owners. */
  refresh(): void {
    const { conversation, footerEl, rowEl } = this.deps;
    if (conversation.context.phase === 'frozen') this.closePopover();
    this.#refreshWelcome();
    if (this.#placement.kind === 'zen') return;
    if (this.#placement.kind === 'sidebar') {
      if (conversation.context.phase !== 'editable') {
        rowEl.remove();
        return;
      }
      if (footerEl.firstElementChild !== rowEl) footerEl.prepend(rowEl);
    }
    this.#row.render({ title: this.#title, isQuick: this.#isQuick, files: this.#filesControl() });
  }

  fit(): void {
    if (this.#placement.kind === 'header') this.#row.fit();
  }

  /** The files of the chat shown. Agents working for a chat share its task folder. */
  readFiles(): ChatFiles {
    const { plugin, conversation, linkedContent } = this.deps;
    if (!conversation.context.chatRole) return readLinkedFiles(plugin.app, linkedContent.getSnapshot().path);
    const conversationId = this.deps.getConversationId();
    const membership = conversationId ? plugin.getConversationSummary(conversationId)?.chatMembership : undefined;
    return readArtifactFiles(plugin.app, membership?.taskFolderPath);
  }

  /** The file a draft can still relink; null offers to link one. Undefined once nothing can change. */
  get editableLink(): string | null | undefined {
    return this.deps.linkedContent.isEditable ? this.deps.linkedContent.getSnapshot().path : undefined;
  }

  openFile(path: string): void {
    void openVaultContent(this.deps.plugin.app, path);
  }

  /** The compact New conversation button replaces the current chat with either kind of draft. */
  toggleNewChatMenu(button: HTMLButtonElement, choose: (kind: NewChatKind) => void): void {
    const popover = this.#togglePopover({
      role: 'menu', label: t('chat.tabNavigation.newConversation'), cls: 'claudian-new-chat-menu', anchor: () => button,
    });
    if (!popover) return;
    const choice = (kind: NewChatKind, label: string, icon: string) => {
      const item = popover.el.createEl('button', {
        cls: 'claudian-context-popover-item',
        attr: { type: 'button', role: 'menuitem', tabindex: '-1' },
      });
      setIcon(item.createSpan({ cls: 'claudian-context-popover-icon', attr: { 'aria-hidden': 'true' } }), icon);
      item.createSpan({ cls: 'claudian-context-popover-label', text: label });
      item.addEventListener('click', () => {
        popover.close(true);
        choose(kind);
      });
      return item;
    };
    popover.showMenu([
      choice('default', t('chat.context.newChat'), 'square-pen'),
      choice('quick', t('chat.context.quickChat'), 'feather'),
    ]);
  }

  /** Opens the link picker beside `anchor`, or closes the one it opened. */
  toggleLinkPicker(anchor: () => HTMLElement | null): void {
    const linkedPath = this.editableLink;
    if (linkedPath === undefined) return;
    const popover = this.#togglePopover({
      role: 'dialog', label: t('chat.context.link'), cls: 'claudian-linked-content-picker', anchor,
    });
    if (!popover) return;
    new LinkedContentPicker(popover, {
      items: this.deps.linkedContent.listChoices(),
      linkedPath,
      // The first turn can freeze the choice while the picker is open.
      onSelect: path => { if (this.deps.linkedContent.isEditable) this.deps.linkedContent.selectExplicit(path); },
    });
  }

  /** A second press closes the same picker. A different trigger switches in one press. */
  #togglePopover(options: ContextPopoverOptions): ContextPopover | null {
    const anchor = options.anchor();
    if (!anchor) return null;
    const same = this.#popover?.isOpen && this.#popover.anchor === anchor;
    this.closePopover(same);
    if (same) return null;
    this.#popover = new ContextPopover(anchor, { aboveComposer: this.#placement.kind === 'sidebar', ...options });
    return this.#popover;
  }

  /** Returns whether one was open. */
  closePopover(restoreFocus = false): boolean {
    const wasOpen = this.#popover?.isOpen ?? false;
    this.#popover?.close(restoreFocus);
    this.#popover = null;
    return wasOpen;
  }

  destroy(): void {
    this.closePopover();
    this.mountWelcome(null);
    this.deps.rowEl.remove();
  }

  /** The mark only tells kinds apart while the user can start both. */
  get #isQuick(): boolean {
    return this.deps.plugin.settings.enableExperimentalChat && !this.deps.conversation.context.chatRole;
  }

  get #title(): string {
    const conversationId = this.deps.getConversationId();
    if (conversationId) return this.deps.plugin.getConversationSummary(conversationId)?.title ?? '';
    return t(this.#isQuick ? 'chat.context.quickChat' : 'chat.context.newChat');
  }

  #refreshWelcome(): void {
    if (!this.#welcome) return;
    this.#welcome.hidden = this.#placement.kind !== 'zen' || !this.deps.linkedContent.isEditable;
    if (this.#welcome.hidden) return;
    if (this.#row.filesEl.parentElement !== this.#welcome) this.#welcome.appendChild(this.#row.filesEl);
    this.#row.renderFiles(this.#filesControl());
  }

  #filesControl(): ChatFilesControl | null {
    const { kind, files } = this.readFiles();
    if (kind === 'artifacts') {
      const label = t('chat.context.artifacts');
      return files.length > 0 ? { icon: 'files', label, name: label, opens: 'menu' } : null;
    }
    const { isEditable } = this.deps.linkedContent;
    const linked = files.at(0);
    if (this.#placement.kind === 'sidebar' && isEditable) {
      return {
        icon: 'link',
        label: linked ? chatFileText(linked) : t('common.none'),
        name: linked ? linkedFileName(linked) : t('chat.context.link'),
        missing: linked?.missing,
        opens: 'dialog',
      };
    }
    if (!linked) {
      const name = t('chat.context.link');
      return isEditable ? { icon: 'file-plus', name, label: this.#placement.kind === 'zen' ? name : undefined, opens: 'dialog' } : null;
    }
    return {
      icon: linked.icon, label: chatFileText(linked), name: linkedFileName(linked), missing: linked.missing,
      ...(isEditable ? { opens: 'dialog' as const } : {}),
    };
  }

  #activateFiles(): void {
    const files = this.readFiles();
    if (files.kind === 'artifacts') this.#toggleArtifacts(files);
    else if (this.deps.linkedContent.isEditable) this.toggleLinkPicker(() => this.#row.filesEl);
    else if (files.files[0]) this.openFile(files.files[0].path);
  }

  #toggleArtifacts(files: ChatFiles): void {
    const popover = this.#togglePopover({
      aboveComposer: true, role: 'menu', label: t('chat.context.artifacts'), cls: 'claudian-chat-files-menu', anchor: () => this.#row.filesEl,
    });
    if (!popover) return;
    const items = renderChatFileRows(popover.el, files, {
      role: 'menuitem',
      onOpen: path => {
        popover.close(true);
        this.openFile(path);
      },
    });
    popover.showMenu(items);
  }
}

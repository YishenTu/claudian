import { setIcon } from 'obsidian';

import { ChatContextRow, type ChatFilesControl } from '@/features/chat/chat-context/ChatContextRow';
import { chatFileText, linkedFileName, renderChatFileRows } from '@/features/chat/chat-context/chatFileRows';
import { type ChatFiles, hasChatFiles, readArtifactFiles, readLinkedFiles } from '@/features/chat/chat-context/ChatFiles';
import type { ChatFeatureHost, NewChatKind } from '@/features/chat/ChatFeatureHost';
import { hasChatArtifacts } from '@/features/chat/conversation/ChatArtifacts';
import type { ConversationController } from '@/features/chat/conversation/ConversationController';
import type { LinkedContentController, LinkedContentPickerSource } from '@/features/chat/linked-content';
import { LinkedContentPicker } from '@/features/chat/linked-content/LinkedContentPicker';
import { openVaultContent } from '@/features/chat/linked-content/openVaultContent';
import { ContextPopover, type ContextPopoverOptions } from '@/features/chat/utils/ContextPopover';
import { t } from '@/i18n/i18n';
import { equalPlainData } from '@/utils/plainData';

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
  readonly conversation: Pick<ConversationController, 'context' | 'selectProject' | 'retryPendingContext'>;
  readonly linkedContent: LinkedContentController;
  readonly pickerSource: Pick<LinkedContentPickerSource, 'list'>;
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
  #popover: { panel: ContextPopover; files?: ChatFiles } | null = null;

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
      const focused = rowEl.querySelector<HTMLElement>(':focus');
      this.#placement = placement;
      if (placement.kind === 'zen') rowEl.remove();
      else if (placement.kind === 'sidebar') this.#row.setPlacement('draft');
      else {
        (placement.kind === 'header' ? placement.hostEl : footerEl).appendChild(rowEl);
        this.#row.setPlacement(placement.kind);
      }
      if (focused?.isConnected) focused.focus({ preventScroll: true });
    }
    this.refresh();
  }

  /** Re-reads the project, title, kind and files from their owners. */
  refresh(): void {
    const { conversation, footerEl, rowEl } = this.deps;
    if (conversation.context.phase === 'frozen') this.closePopover();
    if (this.#placement.kind === 'zen') return;
    // Open pickers and menus capture the paths and the selection they displayed.
    const shown = this.#popover?.files;
    if (shown) {
      const files = this.readFiles();
      if (!equalPlainData(shown, files)) {
        this.closePopover(files.kind === 'context' ? this.deps.linkedContent.isEditable : hasChatFiles(files));
      }
    }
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
    return readArtifactFiles(plugin.app, this.#taskFolderPath);
  }

  get #taskFolderPath(): string | undefined {
    const id = this.deps.getConversationId();
    return id ? this.deps.plugin.getConversationSummary(id)?.chatMembership?.taskFolderPath : undefined;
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
    }, this.readFiles());
    if (!popover) return;
    new LinkedContentPicker(popover, {
      items: this.deps.pickerSource.list(),
      linkedPath,
      // The first turn can freeze the choice while the picker is open.
      onSelect: path => { if (this.deps.linkedContent.isEditable) this.deps.linkedContent.selectExplicit(path); },
    });
  }

  /** A second press closes the same picker. A different trigger switches in one press. */
  #togglePopover(options: ContextPopoverOptions, files?: ChatFiles): ContextPopover | null {
    const anchor = options.anchor();
    if (!anchor) return null;
    const same = this.#popover?.panel.anchor === anchor;
    this.closePopover(same);
    if (same) return null;
    const panel = new ContextPopover(anchor, { aboveComposer: this.#placement.kind === 'sidebar', ...options }, () => {
      this.#popover = null;
    });
    this.#popover = { panel, files };
    return panel;
  }

  /** Returns whether one was open. */
  closePopover(restoreFocus = false): boolean {
    if (!this.#popover) return false;
    this.#popover.panel.close(restoreFocus);
    return true;
  }

  destroy(): void {
    this.closePopover();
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

  #filesControl(): ChatFilesControl | null {
    if (this.deps.conversation.context.chatRole) {
      const folder = this.#taskFolderPath;
      if (!folder || !hasChatArtifacts(this.deps.plugin.app, folder)) return null;
      const label = t('chat.context.artifacts');
      return { icon: 'files', label, name: label, opens: 'menu' };
    }
    const { isEditable } = this.deps.linkedContent;
    const linked = this.readFiles().files.at(0);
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
      return isEditable ? { icon: 'file-plus', name, opens: 'dialog' } : null;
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
    }, files);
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

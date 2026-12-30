import { setIcon } from 'obsidian';

import type { ChatFile, ChatFiles } from '@/features/chat/chat-context/ChatFiles';
import { t } from '@/i18n/i18n';

export function chatFileText(file: ChatFile): string {
  return file.missing ? `${file.label} · ${t('chat.linkedContent.missing')}` : file.label;
}

export function linkedFileName({ path, missing }: ChatFile): string {
  return t(missing ? 'chat.linkedContent.missingPath' : 'chat.linkedContent.path', { path });
}

export interface ChatFileRowsOptions {
  /** The link a draft can still change, null while it has none. Omitted when nothing can change. */
  readonly editableLink?: string | null;
  readonly role?: 'menuitem';
  readonly onOpen: (path: string) => void;
  readonly onLink?: () => void;
}

/**
 * One button per file, for the sidebar and the narrow list. A draft's link is chosen from its own row, or from an
 * offer to link something while there is none.
 */
export function renderChatFileRows(
  parentEl: HTMLElement,
  { kind, files }: ChatFiles,
  { editableLink, role, onOpen, onLink }: ChatFileRowsOptions,
): HTMLButtonElement[] {
  const addRow = (row: { icon: string; text: string; name: string; path?: string; isLink: boolean }): HTMLButtonElement => {
    const rowEl = parentEl.createEl('button', {
      cls: 'claudian-context-popover-item claudian-chat-file',
      attr: {
        type: 'button', 'aria-label': row.name,
        ...(role ? { role, tabindex: '-1' } : {}),
        ...(row.isLink ? { 'aria-haspopup': 'dialog' } : {}),
        ...(row.path ? { 'data-path': row.path } : {}),
      },
    });
    setIcon(rowEl.createSpan({ cls: 'claudian-context-popover-icon', attr: { 'aria-hidden': 'true' } }), row.icon);
    rowEl.createSpan({ cls: 'claudian-context-popover-label', text: row.text });
    const { path } = row;
    rowEl.addEventListener('click', () => { if (row.isLink || !path) onLink?.(); else onOpen(path); });
    return rowEl;
  };
  const rows = files.map(file => {
    const { path, missing } = file;
    const isLink = path === editableLink;
    const rowEl = addRow({
      icon: kind === 'context' && !missing ? 'link' : file.icon,
      text: chatFileText(file),
      name: isLink || kind === 'context' ? linkedFileName(file) : path,
      path, isLink,
    });
    rowEl.toggleClass('claudian-chat-file--linked', kind === 'context');
    rowEl.toggleClass('claudian-chat-file--missing', missing);
    return rowEl;
  });
  if (editableLink === null) {
    const text = t('chat.context.link');
    const rowEl = addRow({ icon: 'link', text, name: text, isLink: true });
    rowEl.addClass('claudian-chat-file--empty');
    rows.push(rowEl);
  }
  return rows;
}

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
  readonly headerEl?: HTMLElement;
  readonly expanded?: boolean;
  readonly onOpen: (path: string) => void;
  readonly onLink?: () => void;
}

/**
 * One button per file, for the sidebar and the narrow list. A draft's link is chosen from its own row, or from an
 * offer to link something while there is none.
 */
export function renderChatFileRows(
  parentEl: HTMLElement,
  list: ChatFiles,
  { editableLink, role, headerEl, expanded = false, onOpen, onLink }: ChatFileRowsOptions,
): HTMLButtonElement[] {
  const rows: HTMLButtonElement[] = [];
  const { kind, files } = list;
  const buttonAttrs = { type: 'button', ...(role ? { role, tabindex: '-1' } : {}) };
  const header = headerEl ?? parentEl.createDiv({ cls: 'claudian-chat-files-header', attr: { role: 'none' } });
  header.empty();
  header.createSpan({ text: t(kind === 'artifacts' ? 'chat.context.artifacts' : 'chat.context.title'), attr: { 'aria-hidden': 'true' } });
  if (list.kind === 'artifacts' && list.taskPath) {
    const path = list.taskPath;
    const task = header.createEl('button', {
      cls: 'claudian-chat-files-task', attr: { ...buttonAttrs, 'aria-label': path, 'data-path': path },
    });
    setIcon(task, 'list-checks');
    task.addEventListener('click', () => onOpen(path));
    rows.push(task);
  }

  const addRow = (row: { icon: string; text: string; name: string; path?: string; isLink: boolean }): HTMLButtonElement => {
    const rowEl = parentEl.createEl('button', {
      cls: 'claudian-context-popover-item claudian-chat-file',
      attr: {
        ...buttonAttrs, 'aria-label': row.name,
        ...(row.isLink ? { 'aria-haspopup': 'dialog' } : {}),
        ...(row.path ? { 'data-path': row.path } : {}),
      },
    });
    setIcon(rowEl.createSpan({ cls: 'claudian-context-popover-icon', attr: { 'aria-hidden': 'true' } }), row.icon);
    rowEl.createSpan({ cls: 'claudian-context-popover-label', text: row.text });
    rows.push(rowEl);
    return rowEl;
  };
  const addFile = (file: ChatFile) => {
    const { path, missing, alias } = file;
    const isLink = path === editableLink;
    const rowEl = addRow({
      icon: kind === 'context' && !missing ? 'link' : file.icon,
      text: alias ?? chatFileText(file),
      name: kind === 'context' ? linkedFileName(file) : alias ? `${alias} · ${path}` : path,
      path, isLink,
    });
    rowEl.toggleClass('claudian-chat-file--linked', kind === 'context');
    rowEl.toggleClass('claudian-chat-file--missing', missing);
    rowEl.addEventListener('click', () => { if (isLink) onLink?.(); else onOpen(path); });
    return rowEl;
  };
  files.forEach(addFile);
  if (list.kind === 'artifacts' && list.otherFiles.length) {
    const text = t('chat.context.otherFiles');
    const toggle = addRow({ icon: 'chevron-right', text, name: text, isLink: false });
    toggle.addClass('claudian-chat-file--other');
    const others = list.otherFiles.map(addFile);
    const setExpanded = (open: boolean) => {
      toggle.setAttribute('aria-expanded', String(open));
      for (const row of others) row.hidden = !open;
    };
    setExpanded(expanded);
    toggle.addEventListener('click', () => setExpanded(toggle.getAttribute('aria-expanded') !== 'true'));
  }
  if (editableLink === null) {
    const text = t('chat.context.link');
    const rowEl = addRow({ icon: 'link', text, name: text, isLink: true });
    rowEl.addClass('claudian-chat-file--empty');
    rowEl.addEventListener('click', () => onLink?.());
  }
  return rows;
}

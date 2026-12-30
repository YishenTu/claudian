import { setIcon } from 'obsidian';

import type { ProviderIconSvg } from '@/core/providers/types';
import type { ConversationMeta } from '@/core/types';
import { lineageCount, lineageIcon, type SessionLineage } from '@/features/chat/session-manager/SessionLineage';
import { getLinkedContentTitle, isLegacyProvisionalLinkedContent } from '@/features/chat/session-manager/SessionListOrganizer';
import { getDateLocale, t } from '@/i18n/i18n';
import { createProviderIconSvg } from '@/shared/icons';

/** Presentation inputs the popover reads from the current list render. */
export interface SessionMetadataOptions {
  language?: string;
  contentExists?: (contentPath: string) => boolean;
  contentIsNote?: (contentPath: string) => boolean;
  getProviderIcon?: (conversation: ConversationMeta) => ProviderIconSvg | null | undefined;
  getModelLabel?: (conversation: ConversationMeta) => string;
  /** Which session started this one and which it started; omitted rows show none. */
  getLineage?: (conversation: ConversationMeta) => SessionLineage;
  /** Closes the popover when the render that attached it is superseded. */
  signal?: AbortSignal;
}

interface LineageRow {
  row: HTMLElement;
  icon: HTMLElement;
  label: HTMLElement;
  value: HTMLElement;
  iconId: string;
}

interface SessionMetadataView {
  el: HTMLElement;
  linkedContent: HTMLElement;
  provider: HTMLElement;
  profile: HTMLElement;
  created: HTMLElement;
  lastActive: HTMLElement;
  parent: LineageRow;
  started: HTMLElement;
  forked: HTMLElement;
  providerIcon: SVGElement | null;
  providerIconKey: string;
}

export function formatSessionCreatedDate(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString(getDateLocale(), {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export function formatSessionLastActive(timestamp: number): string {
  return new Date(timestamp).toLocaleString(getDateLocale(), {
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

/**
 * The single hover/focus tooltip describing a session row. One reusable element per
 * document is moved between rows; its rows and icon are updated in place.
 */
export class SessionMetadataPopover {
  private open: {
    el: HTMLElement;
    target: HTMLElement;
    cleanup: () => void;
    closeTimer?: number;
  } | null = null;
  // The rendered row elements are reused across openings in the same document.
  private sequence = 0;
  private view: SessionMetadataView | null = null;

  /** `isSuppressed` keeps the popover closed, such as while a session is being dragged. */
  constructor(
    private readonly profileName: (id: string) => string | undefined,
    private readonly isSuppressed: () => boolean,
  ) {}

  dispose(): void {
    this.close();
    this.view = null;
  }

  /** Closes the popover when it describes `item`, such as a row about to be replaced. */
  closeFor(item: HTMLElement): void {
    if (this.open?.target === item) this.close();
  }

  /** Shows the session's metadata while the row is hovered or its focus target is focused. */
  attach(
    item: HTMLElement,
    focusTarget: HTMLElement,
    conversation: ConversationMeta,
    options: SessionMetadataOptions,
  ): void {
    item.addEventListener('mouseenter', () => {
      this.#show(item, focusTarget, conversation, options);
    });
    item.addEventListener('mouseleave', () => {
      this.#scheduleClose(item);
    });
    focusTarget.addEventListener('focusin', () => {
      this.#show(item, focusTarget, conversation, options);
    });
    focusTarget.addEventListener('focusout', () => {
      queueMicrotask(() => {
        const activeElement = item.ownerDocument.activeElement;
        if (activeElement && focusTarget.contains(activeElement)) return;
        if (typeof item.matches === 'function' && item.matches(':hover')) return;
        if (this.open?.target === item) {
          this.#scheduleClose(item);
        }
      });
    });
    focusTarget.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || this.open?.target !== item) return;
      event.stopPropagation();
      this.close();
    });
  }

  #show(
    item: HTMLElement,
    descriptionTarget: HTMLElement,
    conversation: ConversationMeta,
    options: SessionMetadataOptions,
  ): void {
    if (this.isSuppressed()) return;
    if (this.open?.target === item) {
      this.#cancelClose();
      return;
    }
    // Measure the anchor before removing/inserting popover DOM.
    const targetRect = item.getBoundingClientRect();
    this.close();

    const document = item.ownerDocument;
    if (!document.body) return;
    const view = this.#getView(document);
    const hoverEl = view.el;

    const popoverId = `claudian-session-metadata-${++this.sequence}`;
    hoverEl.setAttribute('id', popoverId);
    descriptionTarget.setAttribute('aria-describedby', popoverId);

    const language = options.language ?? 'en';
    const linkedContentPath = conversation.linkedContentPath;
    const hasLinkedContent = !!linkedContentPath
      && !isLegacyProvisionalLinkedContent(linkedContentPath, {
        contentExists: options.contentExists,
        contentIsNote: options.contentIsNote,
        language,
      });
    view.linkedContent.parentElement!.classList.toggle('claudian-hidden', !hasLinkedContent);
    view.linkedContent.textContent = hasLinkedContent ? getLinkedContentTitle(linkedContentPath) : '';
    view.linkedContent.title = hasLinkedContent ? linkedContentPath : '';
    view.provider.textContent = options.getModelLabel?.(conversation) ?? conversation.selectedModel ?? '';
    const profileName = conversation.profileId && this.profileName(conversation.profileId);
    view.profile.parentElement!.toggleClass('claudian-hidden', !profileName);
    view.profile.textContent = profileName ?? '';
    view.created.textContent = formatSessionCreatedDate(conversation.createdAt);
    view.lastActive.textContent = formatSessionLastActive(conversation.lastActivityAt);
    const lineage = options.getLineage?.(conversation);
    const { parent } = view;
    parent.row.classList.toggle('claudian-hidden', !lineage?.parent);
    if (lineage?.parent) {
      const iconId = lineageIcon(lineage.parent.kind);
      if (parent.iconId !== iconId) {
        parent.icon.empty();
        setIcon(parent.icon, iconId);
        parent.iconId = iconId;
      }
      parent.label.textContent = t(lineage.parent.kind === 'fork' ? 'chat.lineage.forkedFrom' : 'chat.lineage.startedBy');
      parent.value.textContent = lineage.parent.title;
    }
    const count = (kind: string): number => lineage?.children.filter(child => child.origin?.kind === kind).length ?? 0;
    const showCount = (value: HTMLElement, total: number, kind: 'sessions' | 'agentSessions'): void => {
      value.parentElement!.classList.toggle('claudian-hidden', total === 0);
      value.textContent = lineageCount(kind, total);
    };
    showCount(view.started, count('session-tool'), 'agentSessions');
    showCount(view.forked, count('fork'), 'sessions');

    const icon = options.getProviderIcon?.(conversation);
    const iconKey = JSON.stringify([conversation.providerId, icon ?? null]);
    if (view.providerIconKey !== iconKey) {
      view.providerIcon?.remove();
      const row = view.provider.parentElement!;
      row.classList.toggle('claudian-session-metadata-row--provider-no-icon', !icon);
      view.providerIcon = icon ? createProviderIconSvg(icon, {
        className: 'claudian-session-metadata-provider-icon', dataProvider: conversation.providerId,
        height: 14, width: 14, parent: row,
      }) : null;
      if (view.providerIcon) row.prepend(view.providerIcon);
      view.providerIconKey = iconKey;
    }
    hoverEl.removeClass('claudian-hidden');
    document.body.appendChild(hoverEl);
    this.#position(targetRect, hoverEl);
    const cancelClose = (): void => this.#cancelClose();
    const scheduleClose = (): void => this.#scheduleClose(item);
    const closeForViewportChange = (): void => this.closeFor(item);
    const closeForExternalScroll = (event: Event): void => {
      if (event.composedPath().includes(hoverEl)) return;
      closeForViewportChange();
    };
    hoverEl.addEventListener('mouseenter', cancelClose);
    hoverEl.addEventListener('mouseleave', scheduleClose);
    document.addEventListener('scroll', closeForExternalScroll, true);
    document.defaultView?.addEventListener('resize', closeForViewportChange);

    const signal = options.signal;
    signal?.addEventListener('abort', closeForViewportChange, { once: true });
    const cleanup = () => {
      hoverEl.removeEventListener('mouseenter', cancelClose);
      hoverEl.removeEventListener('mouseleave', scheduleClose);
      document.removeEventListener('scroll', closeForExternalScroll, true);
      document.defaultView?.removeEventListener('resize', closeForViewportChange);
      signal?.removeEventListener('abort', closeForViewportChange);
      if (descriptionTarget.getAttribute('aria-describedby') === popoverId) {
        descriptionTarget.removeAttribute('aria-describedby');
      }
    };
    this.open = { el: hoverEl, target: item, cleanup };
  }

  #position(targetRect: DOMRect, popover: HTMLElement): void {
    const document = popover.ownerDocument;
    const popoverRect = popover.getBoundingClientRect();
    const viewportWidth = document.defaultView?.innerWidth
      ?? document.documentElement?.clientWidth
      ?? 1024;
    const viewportHeight = document.defaultView?.innerHeight
      ?? document.documentElement?.clientHeight
      ?? 768;
    const gap = 8;
    const viewportMargin = 8;

    let left = targetRect.right + gap;
    if (left + popoverRect.width > viewportWidth - viewportMargin) {
      left = targetRect.left - popoverRect.width - gap;
    }
    left = Math.min(
      Math.max(viewportMargin, left),
      Math.max(viewportMargin, viewportWidth - popoverRect.width - viewportMargin),
    );

    const top = Math.min(
      Math.max(viewportMargin, targetRect.top),
      Math.max(viewportMargin, viewportHeight - popoverRect.height - viewportMargin),
    );
    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
  }

  #scheduleClose(target: HTMLElement): void {
    if (this.open?.target !== target) return;
    this.#cancelClose();
    const window = target.ownerDocument.defaultView;
    if (!window) {
      this.close();
      return;
    }
    this.open.closeTimer = window.setTimeout(() => this.closeFor(target), 120);
  }

  #cancelClose(): void {
    if (this.open?.closeTimer === undefined) return;
    this.open.target.ownerDocument.defaultView?.clearTimeout(this.open.closeTimer);
    delete this.open.closeTimer;
  }

  #renderRow(
    parent: HTMLElement,
    icon: string | null,
    label: string | null,
    value: string,
    options: { className?: string; title?: string } = {},
  ): HTMLElement {
    const row = parent.createDiv({
      cls: [
        'claudian-session-metadata-row',
        label ? '' : 'claudian-session-metadata-row--unlabeled',
      ].filter(Boolean).join(' '),
    });
    const iconEl = row.createSpan({ cls: 'claudian-session-metadata-icon' });
    if (icon) setIcon(iconEl, icon);
    if (label) {
      row.createSpan({ cls: 'claudian-session-metadata-label', text: label });
    }
    const valueEl = row.createSpan({
      cls: [
        'claudian-session-metadata-value',
        options.className ?? '',
      ].filter(Boolean).join(' '),
      text: value,
    });
    if (options.title) valueEl.setAttribute('title', options.title);
    return valueEl;
  }

  #renderLineageRow(parent: HTMLElement): LineageRow {
    const value = this.#renderRow(parent, 'bot', t('chat.lineage.startedBy'), '');
    const row = value.parentElement!;
    return {
      row,
      icon: row.querySelector<HTMLElement>('.claudian-session-metadata-icon')!,
      label: row.querySelector<HTMLElement>('.claudian-session-metadata-label')!,
      value,
      iconId: 'bot',
    };
  }

  #getView(document: Document) {
    if (this.view?.el.ownerDocument === document) return this.view;
    const el = document.body.createDiv({ cls: 'claudian-session-metadata-popover' });
    el.setAttribute('role', 'tooltip');
    const linkedContent = this.#renderRow(el, 'file-text', null, '', {
      className: 'claudian-session-metadata-value--content',
    });
    const providerRow = el.createDiv({ cls: 'claudian-session-metadata-row claudian-session-metadata-row--provider' });
    const provider = providerRow.createSpan({ cls: 'claudian-session-metadata-value claudian-session-metadata-value--provider' });
    this.view = {
      el, linkedContent, provider,
      profile: this.#renderRow(el, null, t('settings.profiles.label'), ''),
      created: this.#renderRow(el, 'calendar-days', t('chat.lineage.created'), '', { className: 'claudian-session-metadata-value--date' }),
      lastActive: this.#renderRow(el, 'clock-3', t('chat.lineage.lastActive'), '', { className: 'claudian-session-metadata-value--date' }),
      parent: this.#renderLineageRow(el),
      started: this.#renderRow(el, 'bot', t('chat.lineage.started'), ''),
      forked: this.#renderRow(el, 'git-branch', t('chat.lineage.forked'), ''),
      providerIcon: null, providerIconKey: '',
    };
    return this.view;
  }

  close(): void {
    this.#cancelClose();
    if (!this.open) return;
    const { el, cleanup } = this.open;
    this.open = null;
    cleanup();
    el.addClass('claudian-hidden');
    el.remove();
  }
}

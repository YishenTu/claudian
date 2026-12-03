import { setIcon } from 'obsidian';

import type { SideChatStatus } from '@/features/chat/side-chat/SideChatTypes';
import { FullHeightLease } from '@/features/chat/state/FullHeightLease';
import { t } from '@/i18n/i18n';

export interface SideChatPanelCallbacks {
  onExpand(): void;
  onCollapse(): void;
  onDiscard(): void;
}

let panelSequence = 0;

/**
 * Side chat presentation above the shared composer. Expanded, the composer root
 * carries one side-colored outer border around the panel and the composer;
 * collapsed, a compact status chip provides access to the side conversation.
 */
export class SideChatPanel {
  readonly rootEl: HTMLElement;
  readonly messagesEl: HTMLElement;
  readonly promptsEl: HTMLElement;
  readonly #panelEl: HTMLElement;
  readonly #statusEl: HTMLElement;
  readonly #statusToggleEl: HTMLButtonElement;
  readonly #statusIconEl: HTMLElement;
  readonly #titleEl: HTMLElement;
  readonly #collapseEl: HTMLButtonElement;
  readonly #fullHeightEl: HTMLButtonElement;
  #collapsedHost: HTMLElement | null = null;
  #expanded = true;
  readonly #unregister: () => void;

  /** `lease` is the tab's; without one the panel keeps its full-height choice to itself. */
  constructor(
    private readonly hostEl: HTMLElement,
    private readonly callbacks: SideChatPanelCallbacks,
    private readonly lease: FullHeightLease = new FullHeightLease(),
  ) {
    panelSequence += 1;
    const panelId = `claudian-side-chat-panel-${panelSequence}`;

    this.rootEl = hostEl.createDiv({ cls: 'claudian-side-chat' });

    this.#statusEl = this.rootEl.createDiv({ cls: 'claudian-side-chat-status' });
    this.#statusToggleEl = this.#statusEl.createEl('button', {
      attr: { 'aria-controls': panelId, 'aria-expanded': 'false', type: 'button' },
      cls: 'claudian-side-chat-status-toggle',
    });
    this.#statusIconEl = this.#statusToggleEl.createSpan({ cls: 'claudian-side-chat-status-icon' });
    this.#statusIconEl.setAttribute('aria-hidden', 'true');
    setIcon(this.#statusIconEl, 'chevron-right');
    // The collapsed chip stays short; its tooltip carries the title.
    this.#statusToggleEl.createSpan({ cls: 'claudian-side-chat-status-text', text: t('chat.sideChat.title') });
    this.#statusToggleEl.addEventListener('click', () => this.callbacks.onExpand());

    this.#panelEl = this.rootEl.createDiv({
      attr: { id: panelId },
      cls: 'claudian-side-chat-panel',
    });
    const headerEl = this.#panelEl.createDiv({ cls: 'claudian-side-chat-header' });
    this.#titleEl = headerEl.createEl('h3', {
      cls: 'claudian-side-chat-title',
      text: t('chat.sideChat.title'),
    });
    const actionsEl = headerEl.createDiv({ cls: 'claudian-side-chat-actions' });

    this.#fullHeightEl = actionsEl.createEl('button', {
      attr: {
        'aria-controls': panelId, 'aria-pressed': 'false', type: 'button',
        'aria-label': t('chat.sideChat.fullHeight'),
      },
      cls: 'claudian-side-chat-icon-button claudian-side-chat-full-height',
    });
    this.#fullHeightEl.addEventListener('click', () => {
      this.lease.setFullHeight('side-chat', !this.lease.isFullHeight('side-chat'));
    });

    this.#collapseEl = actionsEl.createEl('button', {
      attr: {
        'aria-controls': panelId, 'aria-expanded': 'true', type: 'button',
        'aria-label': t('chat.sideChat.collapse'),
      },
      cls: 'claudian-side-chat-icon-button',
    });
    setIcon(this.#collapseEl, 'minimize-2');
    this.#collapseEl.addEventListener('click', () => this.callbacks.onCollapse());

    const discardEl = actionsEl.createEl('button', {
      attr: {
        type: 'button', 'aria-label': t('chat.sideChat.discard'),
      },
      cls: 'claudian-side-chat-icon-button',
    });
    setIcon(discardEl, 'x');
    discardEl.addEventListener('click', () => this.callbacks.onDiscard());

    this.messagesEl = this.#panelEl.createDiv({ cls: 'claudian-side-chat-messages' });
    this.promptsEl = this.#panelEl.createDiv({ cls: 'claudian-side-chat-prompts' });

    // Another lower surface opening collapses this one.
    this.#unregister = lease.register('side-chat', { yield: () => this.callbacks.onCollapse(), changed: () => this.#renderFullHeight() });
    this.#renderFullHeight();
    this.setExpanded(true);
  }

  get isExpanded(): boolean {
    return this.#expanded;
  }

  /** The view supplies a chip slot above compact navigation for its active tab. */
  setCollapsedHost(host: HTMLElement | null): void {
    this.#collapsedHost = host;
    this.#updateLocation();
  }

  setExpanded(expanded: boolean): void {
    const hadFocus = this.rootEl.contains(this.rootEl.ownerDocument.activeElement);
    this.#expanded = expanded;
    this.rootEl.toggleClass('claudian-side-chat--expanded', expanded);
    this.#panelEl.toggleClass('claudian-hidden', !expanded);
    this.#statusEl.toggleClass('claudian-hidden', expanded);
    this.#statusToggleEl.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    this.#collapseEl.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    this.lease.setOpen('side-chat', expanded);
    this.#renderFullHeight();
    this.#updateLocation();
    if (hadFocus) this.focusToggle();
  }

  update(status: SideChatStatus, options: { title?: string | null; error?: string | null; queuedCount?: number }): void {
    const label = status === 'working' && options.queuedCount
      ? t('chat.sideChat.statusQueued', { count: options.queuedCount })
      : describeStatus(status, options.error);
    const title = options.title ?? t('chat.sideChat.title');
    this.#titleEl.setText(title);
    this.#titleEl.setAttribute('title', title);
    this.#statusToggleEl.setAttribute('title', label ? `${title} · ${label}` : title);
    if (this.rootEl.getAttribute('data-side-chat-status') !== status) {
      setIcon(this.#statusIconEl, status === 'working' || status === 'preparing'
        ? 'loader-circle'
        : status === 'action-required' || status === 'error'
          ? 'circle-alert'
          : 'chevron-right');
    }
    this.rootEl.setAttribute('data-side-chat-status', status);
  }

  focusToggle(): void {
    (this.#expanded ? this.#collapseEl : this.#statusToggleEl).focus();
  }

  destroy(): void {
    this.lease.setOpen('side-chat', false);
    this.#unregister();
    this.rootEl.remove();
  }

  /**
   * Full height gives the main transcript's space to the expanded panel; the destination is unchanged.
   * The tab's lease keeps the choice across collapse and applies it only while the panel is expanded.
   */
  #renderFullHeight(): void {
    const fullHeight = this.lease.isFullHeight('side-chat');
    if (this.#fullHeightEl.getAttribute('aria-pressed') !== String(fullHeight) || !this.#fullHeightEl.firstChild) {
      this.#fullHeightEl.setAttribute('aria-pressed', String(fullHeight));
      setIcon(this.#fullHeightEl, fullHeight ? 'fold-vertical' : 'unfold-vertical');
    }
    this.rootEl.toggleClass('claudian-side-chat--full-height', this.lease.isApplied('side-chat'));
  }

  #updateLocation(): void {
    const parent = !this.#expanded && this.#collapsedHost ? this.#collapsedHost : this.hostEl;
    if (this.rootEl.parentElement !== parent) parent.insertBefore(this.rootEl, parent.firstChild);
  }
}

function describeStatus(status: SideChatStatus, error?: string | null): string {
  switch (status) {
    case 'preparing':
      return t('chat.sideChat.statusPreparing');
    case 'working':
      return t('chat.sideChat.statusWorking');
    case 'action-required':
      return t('chat.sideChat.statusActionRequired');
    case 'error':
      return error ?? t('chat.sideChat.statusError');
    case 'idle':
      return '';
  }
}

import { type Keymap, Scope } from 'obsidian';

import type { ProviderId } from '@/core/providers/types';
import type { ZenModePosition } from '@/core/types';
import { setToolIcon } from '@/features/chat/rendering/tools/toolContentPrimitives';
import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  type ScheduledAnimationFrame,
} from '@/features/chat/utils/animationFrame';
import { formatActivityPreview } from '@/features/chat/zen/activityPreview';
import type { ZenModeSlots, ZenPresentationPort } from '@/features/chat/zen/types';
import { ZenNewChatDrag } from '@/features/chat/zen/ZenNewChatDrag';
import { ZenPanelDock } from '@/features/chat/zen/ZenPanelDock';
import { t } from '@/i18n/i18n';

export interface ZenModePanelOptions {
  readonly keymap: Pick<Keymap, 'pushScope' | 'popScope'> | null;
  readonly parentScope: Scope;
  readonly historyExpanded: boolean;
  onHistoryExpandedChange(expanded: boolean): void;
  readonly position: ZenModePosition | null;
  onPositionChange(position: ZenModePosition | null): void;
  readonly historyHeight: number | null;
  onHistoryHeightChange(height: number | null): void;
  /** The user dropped the preview line into the composer. */
  onNewConversation(): void;
}

const HOST_CLASS = 'claudian-zen-host';
// Body-level surfaces that zen controls open; interacting with them is not leaving zen.
const OWNED_OVERLAY_SELECTOR = '.menu, .modal-container, .suggestion-container';
// Embedded documents consume their own pointer events and report entry through window blur.
const EMBEDDED_FRAME_SELECTOR = 'iframe, webview';

let panelSequence = 0;

/**
 * Compact presentation for one attached runtime: a state-driven activity line,
 * the moved transcript behind a disclosure, and the moved composer, which keeps
 * its own send and cancel keys, shows its model, effort and fast mode controls inline,
 * and keeps the context gauge in its info row below. The view's session history
 * control sits at the composer's leading corner.
 * It holds presentation state only; chat owners keep drafts, queues and turns.
 */
export class ZenModePanel {
  readonly slots: ZenModeSlots;
  readonly #rootEl: HTMLElement;
  readonly #drawerEl: HTMLElement;
  readonly #historyEl: HTMLElement;
  readonly #disclosureEl: HTMLButtonElement;
  readonly #previewEl: HTMLElement;
  readonly #previewIconEl: HTMLElement;
  #previewIconTool: string | null = null;
  readonly #statusEl: HTMLElement;
  // Inherit global commands without inheriting the active note's view hotkeys.
  readonly #keyScope: Scope;
  // Focus and the remembered disclosure choice survive a change of runtime.
  #scopePushed = false;
  #binding:
    | { phase: 'unbound' | 'destroyed' }
    | { phase: 'bound'; runtime: ZenPresentationPort; unsubscribe: () => void; frame: ScheduledAnimationFrame | null }
    = { phase: 'unbound' };
  #historyExpanded: boolean;
  #hasHistory = false;
  readonly #resizeHandleEl: HTMLButtonElement;
  readonly #dock: ZenPanelDock;
  readonly #newChatDrag: ZenNewChatDrag;

  constructor(
    private readonly hostEl: HTMLElement,
    private readonly options: ZenModePanelOptions,
  ) {
    this.#keyScope = new Scope(options.parentScope);
    this.#historyExpanded = options.historyExpanded;
    const historyId = `claudian-zen-history-${++panelSequence}`;
    hostEl.addClass(HOST_CLASS);

    this.#rootEl = hostEl.createDiv({
      cls: 'claudian-container claudian-zen',
      attr: { role: 'region', 'aria-label': t('chat.zen.regionLabel') },
    });
    // The drawer groups the transcript and its preview line so expansion can open into the composer.
    const drawerEl = this.#rootEl.createDiv({ cls: 'claudian-zen-drawer' });
    this.#drawerEl = drawerEl;
    this.#resizeHandleEl = drawerEl.createEl('button', {
      cls: 'claudian-zen-resize-handle',
      attr: { type: 'button', 'aria-label': t('chat.zen.resizeHeight') },
    });
    this.#historyEl = drawerEl.createDiv({
      cls: 'claudian-zen-history', attr: { id: historyId, tabindex: '-1' },
    });

    const previewId = `claudian-zen-preview-${panelSequence}`;
    const barEl = drawerEl.createDiv({ cls: 'claudian-zen-bar' });
    // The whole preview line opens the transcript; its label names the action, the preview describes it.
    // Expanded, the line steps aside; a click or focus move outside zen collapses it again.
    this.#disclosureEl = barEl.createEl('button', {
      cls: 'claudian-zen-disclosure',
      attr: {
        type: 'button',
        'aria-controls': historyId,
        'aria-describedby': previewId,
        'aria-label': t('chat.zen.showHistory'),
      },
    });

    this.#previewIconEl = this.#disclosureEl.createSpan({
      cls: 'claudian-zen-preview-icon claudian-hidden',
      attr: { 'aria-hidden': 'true' },
    });
    this.#previewEl = this.#disclosureEl.createSpan({ cls: 'claudian-zen-preview', attr: { id: previewId } });

    // The frame anchors history at the leading corner. Its slot comes first for keyboard navigation
    // and stays outside the composer slot, which is emptied on tab switches.
    const composerFrameEl = this.#rootEl.createDiv({ cls: 'claudian-zen-composer-frame' });
    const sessionsEl = composerFrameEl.createDiv({ cls: 'claudian-zen-sessions-slot' });
    const composerEl = composerFrameEl.createDiv({ cls: 'claudian-zen-composer' });
    // Shares the sidebar slot class so it collapses while empty.
    const sideChatChipEl = this.#rootEl.createDiv({
      cls: 'claudian-zen-side-chat-chip-slot claudian-side-chat-chip-slot',
    });
    // Under the composer, shown on hover or keyboard focus, so the chat controls keep their own clicks.
    const gripEl = this.#rootEl.createEl('button', {
      cls: 'claudian-zen-grip',
      attr: { type: 'button', tabindex: '-1', 'aria-label': t('chat.zen.move') },
    });

    this.#statusEl = this.#rootEl.createDiv({ cls: 'claudian-zen-status', attr: { role: 'status' } });

    this.#rootEl.addEventListener('focusin', () => this.#pushKeyScope());
    this.#rootEl.addEventListener('focusout', (event) => {
      const next = event.relatedTarget as Node | null;
      if (!next || !this.#rootEl.contains(next)) this.#popKeyScope();
      // Leaving the window reports no target and keeps the transcript open.
      if (next) this.#collapseOnLeave(next);
    });

    hostEl.ownerDocument.addEventListener('pointerdown', this.#handleOutsidePointerDown, true);
    hostEl.ownerDocument.defaultView?.addEventListener('blur', this.#handleWindowBlur);

    // Before the click listener, so a drag's release never opens the transcript.
    this.#newChatDrag = new ZenNewChatDrag(
      { rootEl: this.#rootEl, lineEl: this.#disclosureEl, previewEl: this.#previewEl, composerFrameEl },
      { keymap: options.keymap, parentScope: options.parentScope, onDrop: () => options.onNewConversation() },
    );
    this.#disclosureEl.addEventListener('click', () => this.toggleHistoryExpanded());

    this.slots = { historyEl: this.#historyEl, composerEl, sideChatChipEl, sessionsEl };
    this.#applyHistoryExpanded();
    this.#dock = new ZenPanelDock(
      {
        hostEl,
        rootEl: this.#rootEl,
        gripEl,
        drawerEl,
        historyEl: this.#historyEl,
        composerEl,
        resizeHandleEl: this.#resizeHandleEl,
      },
      {
        position: options.position,
        onPositionChange: position => options.onPositionChange(position),
        historyHeight: options.historyHeight,
        onHistoryHeightChange: height => options.onHistoryHeightChange(height),
      },
    );
  }

  get runtime(): ZenPresentationPort | null {
    return this.#binding.phase === 'bound' ? this.#binding.runtime : null;
  }

  bind(runtime: ZenPresentationPort | null, providerId: ProviderId | null): void {
    if (this.#binding.phase === 'destroyed') return;
    this.#dock.refresh();
    if (providerId) this.#rootEl.dataset.provider = providerId;
    else delete this.#rootEl.dataset.provider;
    if (runtime === this.runtime) {
      this.#scheduleRender();
      return;
    }
    this.#unbind('unbound');
    if (!runtime) return;

    this.#binding = {
      phase: 'bound',
      runtime,
      unsubscribe: runtime.subscribeActivity(() => this.#scheduleRender()),
      frame: null,
    };
    if (this.#historyExpanded) runtime.restoreScroll();
    this.#render();
  }

  toggleHistoryExpanded(): void {
    this.setHistoryExpanded(!this.#historyExpanded);
  }

  setHistoryExpanded(expanded: boolean): void {
    if (this.#binding.phase === 'destroyed' || expanded === this.#historyExpanded) return;
    this.#historyExpanded = expanded;
    this.#applyHistoryExpanded();
    if (expanded) this.runtime?.restoreScroll();
    this.options.onHistoryExpandedChange(expanded);
  }

  destroy(): void {
    if (this.#binding.phase === 'destroyed') return;
    this.#unbind('destroyed');
    this.#popKeyScope();
    this.#newChatDrag.destroy();
    this.#dock.destroy();
    this.hostEl.ownerDocument.removeEventListener('pointerdown', this.#handleOutsidePointerDown, true);
    this.hostEl.ownerDocument.defaultView?.removeEventListener('blur', this.#handleWindowBlur);
    this.#rootEl.remove();
    this.hostEl.removeClass(HOST_CLASS);
  }

  #applyHistoryExpanded(): void {
    // The line is about to hide or return under a drag of it.
    this.#newChatDrag.cancel();
    const expanded = this.#historyExpanded;
    const active = this.hostEl.ownerDocument.activeElement;
    // A new conversation shows only the composer; the remembered choice waits for messages.
    this.#drawerEl.toggleClass('claudian-hidden', !this.#hasHistory);
    this.#historyEl.toggleClass('claudian-hidden', !expanded || !this.#hasHistory);
    // Transfer focus before CSS hides the disclosure, keeping the zen keyboard scope active.
    if (expanded && this.#hasHistory && active === this.#disclosureEl) {
      this.#historyEl.focus({ preventScroll: true });
    }
    this.#rootEl.toggleClass('claudian-zen--expanded', expanded);
    this.#disclosureEl.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    this.#resizeHandleEl.hidden = !expanded || !this.#hasHistory;
    if (!expanded && this.#hasHistory && this.#drawerEl.contains(active)) {
      this.#disclosureEl.focus({ preventScroll: true });
    }
  }

  readonly #handleOutsidePointerDown = (event: PointerEvent): void => {
    const target = event.target as Node | null;
    if (target) this.#collapseOnLeave(target);
  };

  readonly #handleWindowBlur = (): void => {
    const active = this.hostEl.ownerDocument.activeElement;
    if (active?.matches(EMBEDDED_FRAME_SELECTOR)) this.#collapseOnLeave(active);
  };

  /** Collapses visible history when interaction moves outside zen and the overlays its controls open. */
  #collapseOnLeave(node: Node): void {
    if (!this.#historyExpanded || !this.#hasHistory || this.#rootEl.contains(node)) return;
    const element = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
    if (element?.closest(OWNED_OVERLAY_SELECTOR)) return;
    this.setHistoryExpanded(false);
  }

  #unbind(phase: 'unbound' | 'destroyed'): void {
    const binding = this.#binding;
    this.#binding = { phase };
    // The lifted line describes the runtime that is leaving.
    this.#newChatDrag.cancel();
    if (binding.phase !== 'bound') return;
    if (binding.frame) cancelScheduledAnimationFrame(binding.frame);
    binding.unsubscribe();
  }

  #scheduleRender(): void {
    const binding = this.#binding;
    if (binding.phase !== 'bound' || binding.frame) return;
    binding.frame = scheduleAnimationFrame(
      () => this.#render(),
      this.#rootEl.ownerDocument.defaultView,
    );
  }

  #render(): void {
    const binding = this.#binding;
    if (binding.phase !== 'bound') return;
    if (binding.frame) cancelScheduledAnimationFrame(binding.frame);
    binding.frame = null;
    const { runtime } = binding;

    // The drawer always follows the main chat; a side chat reports in its own panel.
    const preview = formatActivityPreview(runtime.state);

    this.#previewEl.setText(preview.text);
    this.#renderPreviewIcon(preview.toolName ?? null);
    this.#rootEl.dataset.tone = preview.tone;

    const hasHistory = runtime.state.messages.length > 0;
    if (hasHistory !== this.#hasHistory) {
      this.#hasHistory = hasHistory;
      this.#applyHistoryExpanded();
      if (hasHistory && this.#historyExpanded) runtime.restoreScroll();
    }

    const status = preview.tone === 'action-required' || preview.tone === 'error' ? preview.text : '';
    if (this.#statusEl.textContent !== status) this.#statusEl.setText(status);
  }

  #renderPreviewIcon(toolName: string | null): void {
    this.#previewIconEl.toggleClass('claudian-hidden', toolName === null);
    if (toolName === null || toolName === this.#previewIconTool) return;
    this.#previewIconTool = toolName;
    this.#previewIconEl.empty();
    setToolIcon(this.#previewIconEl, toolName);
  }

  #pushKeyScope(): void {
    if (this.#scopePushed || this.#binding.phase === 'destroyed' || !this.options.keymap) return;
    this.options.keymap.pushScope(this.#keyScope);
    this.#scopePushed = true;
  }

  #popKeyScope(): void {
    if (!this.#scopePushed) return;
    this.#scopePushed = false;
    this.options.keymap?.popScope(this.#keyScope);
  }
}

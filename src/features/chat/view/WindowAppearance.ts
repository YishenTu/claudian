import type { EventRef, Workspace } from 'obsidian';

import type { ClaudianSettings } from '@/core/types';
import { CHAT_FONT_SCALE_CHANGE } from '@/features/chat/utils/ownerDocument';

const SCALE_PROPERTY = '--claudian-font-scale';
const PALETTE_CLASS = 'claudian-color-blind-friendly';

type AppearanceSettings = Pick<ClaudianSettings, 'chatFontScale' | 'colorBlindFriendlyColors'>;

interface WindowAppearanceDeps {
  workspace: Pick<Workspace, 'containerEl' | 'iterateAllLeaves' | 'on' | 'offref'>;
  getSettings(): Readonly<AppearanceSettings>;
}

/** Body-mounted menus, modals and editor widgets inherit the same settings as the chat view. */
export class WindowAppearance {
  readonly #bodies = new Set<HTMLElement>();
  #eventRefs: EventRef[] = [];

  constructor(private readonly deps: WindowAppearanceDeps) {}

  start(): void {
    const { workspace } = this.deps;
    this.#attach(workspace.containerEl.ownerDocument.body);
    // Popouts already open when the plugin loads; every popout holds at least one leaf.
    workspace.iterateAllLeaves(leaf => this.#attach(leaf.view.containerEl.ownerDocument.body));
    this.#eventRefs = [
      workspace.on('window-open', (_window, win) => this.#attach(win.document.body)),
      workspace.on('window-close', (_window, win) => this.#detach(win.document.body)),
    ];
  }

  reconcile(previous: Readonly<AppearanceSettings>): void {
    const current = this.deps.getSettings();
    const scaleChanged = current.chatFontScale !== previous.chatFontScale;
    if (!scaleChanged && current.colorBlindFriendlyColors === previous.colorBlindFriendlyColors) return;
    for (const body of this.#bodies) {
      this.#apply(body);
      if (!scaleChanged) continue;
      const doc = body.ownerDocument;
      const win = doc.defaultView;
      if (win) doc.dispatchEvent(new win.Event(CHAT_FONT_SCALE_CHANGE));
    }
  }

  dispose(): void {
    for (const ref of this.#eventRefs) this.deps.workspace.offref(ref);
    this.#eventRefs = [];
    for (const body of this.#bodies) this.#detach(body);
  }

  #attach(body: HTMLElement): void {
    this.#bodies.add(body);
    this.#apply(body);
  }

  #detach(body: HTMLElement): void {
    this.#bodies.delete(body);
    body.style.removeProperty(SCALE_PROPERTY);
    body.classList.remove(PALETTE_CLASS);
  }

  #apply(body: HTMLElement): void {
    const settings = this.deps.getSettings();
    body.style.setProperty(SCALE_PROPERTY, String(settings.chatFontScale / 100));
    body.classList.toggle(PALETTE_CLASS, settings.colorBlindFriendlyColors);
  }
}

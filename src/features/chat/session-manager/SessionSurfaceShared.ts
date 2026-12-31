import type { InboxPanel } from '@/features/chat/session-manager/inbox/InboxPanel';
import type { SessionBrowser } from '@/features/chat/session-manager/SessionBrowser';
import type { HistoryConversationStatus } from '@/features/chat/session-manager/SessionStatusPresentation';
import type { DraftSeed } from '@/features/chat/tabs/types';
import { scheduleAnimationFrame } from '@/features/chat/utils/animationFrame';
import { t } from '@/i18n/i18n';

/** The session-opening policy the session manager presentations delegate to. */
export interface SessionSurfaceNavigation {
  getConversationStatus(conversationId: string): HistoryConversationStatus;
  openConversation(
    conversationId: string,
    options?: { preferNewTab: true; activate: boolean },
  ): Promise<void>;
  startDraft(seed: DraftSeed): Promise<void>;
  contentExists(contentPath: string): boolean;
}

/** What both presentations list: active sessions, archived ones, or prompts waiting for their time. */
export type SessionListView = 'sessions' | 'archived' | 'scheduled' | 'inbox';

/**
 * What the history dropdown and the session sidebar share: one session browser
 * (selection, inline rename, metadata popover), the list they show, re-rendering
 * after the user changes a list, and first-render profiling. `SessionManagerSurface` owns it.
 */
export interface SessionSurfaceShared {
  readonly browser: SessionBrowser;
  readonly inbox: InboxPanel;
  getView(): SessionListView;
  /** Switches both presentations to another list. */
  setView(view: SessionListView): void;
  /**
   * Marks both presentations stale and re-renders whichever is showing now, for a change the user just made in
   * the list (a group expanded, a rename finished). Changes from elsewhere go through the surface's coalesced
   * `invalidate()`.
   */
  rerender(): void;
  /** Runs a list render, profiling it when it is the first in either presentation. */
  profileListRender(render: () => void): void;
}

/**
 * A stale list can still handle input until replaced. Cancelling the list also retires its
 * handlers, so the next presentation must render even when the conversations haven't changed.
 */
export class SessionListRender {
  #list: { phase: 'stale' | 'current'; controller: AbortController } | null = null;

  get dirty(): boolean {
    return this.#list?.phase !== 'current';
  }

  invalidate(): void {
    if (this.#list) this.#list.phase = 'stale';
  }

  render(render: (signal: AbortSignal) => void): void {
    this.cancel();
    const controller = new AbortController();
    this.#list = { phase: 'stale', controller };
    render(controller.signal);
    if (this.#list?.controller === controller) this.#list.phase = 'current';
  }

  cancel(): void {
    const list = this.#list;
    this.#list = null;
    list?.controller.abort();
  }
}

export interface InlineRenameRequest {
  beginRename: (item: HTMLElement) => void;
  conversationId: string;
}

/** List options that follow the archive view in both presentations. */
export function archiveScopeOptions(isArchiveView: boolean) {
  return {
    sessionScope: isArchiveView ? 'archived' : 'active',
    sessionActionMode: isArchiveView ? 'archived' : 'active',
    historyHeaderLabel: t(isArchiveView ? 'chat.sessions.archived' : 'chat.sessions.title'),
    allowConversationSelection: !isArchiveView,
  } as const;
}

/**
 * Begins inline rename on the next frame, after the re-render the request
 * triggered, against the row that render produced for the conversation.
 */
export function beginInlineRenameNextFrame(
  container: HTMLElement,
  { beginRename, conversationId }: InlineRenameRequest,
  options: { isCurrent?: () => boolean; reveal?: () => void } = {},
): void {
  scheduleAnimationFrame(() => {
    if (options.isCurrent && !options.isCurrent()) return;
    const targetItem = Array.from(
      container.querySelectorAll<HTMLElement>('.claudian-history-item'),
    ).find(item => item.getAttribute('data-conversation-id') === conversationId);
    if (!targetItem) return;

    options.reveal?.();
    beginRename(targetItem);
  }, container.ownerDocument.defaultView);
}

/**
 * Search-field IME lifecycle. `committed` holds the text a composition just committed until the
 * trailing `input` event that repeats it (or a microtask) returns the field to `idle`.
 */
export type SessionSearchComposition =
  | { readonly phase: 'idle' }
  | { readonly phase: 'composing' }
  | { readonly phase: 'committed'; readonly value: string };

export const IDLE_SEARCH_COMPOSITION: SessionSearchComposition = { phase: 'idle' };

/**
 * Reports `input`'s query to `onQuery` once per committed change. IME composition holds the query until it commits,
 * and a `composing` phase tells Escape and re-rendering that the composition owns the field.
 */
export function bindSessionSearchInput(
  input: HTMLInputElement,
  state: { composition: SessionSearchComposition },
  onQuery: (query: string) => void,
): void {
  input.addEventListener('compositionstart', () => {
    state.composition = { phase: 'composing' };
  });
  input.addEventListener('compositionend', () => {
    const committed: SessionSearchComposition = { phase: 'committed', value: input.value };
    state.composition = committed;
    onQuery(input.value);
    queueMicrotask(() => {
      // A composition that started since then owns the field.
      if (state.composition === committed) state.composition = IDLE_SEARCH_COMPOSITION;
    });
  });
  input.addEventListener('input', (event) => {
    const { composition } = state;
    if (composition.phase === 'composing' || (event as InputEvent | undefined)?.isComposing) return;
    state.composition = IDLE_SEARCH_COMPOSITION;
    // The input event that follows compositionend repeats the committed text.
    if (composition.phase === 'committed' && composition.value === input.value) return;
    onQuery(input.value);
  });
}

import type { ComposerDrafts } from '@/features/chat/composer/ComposerDraftController';
import type { ChatSessionRuntime } from '@/features/chat/sessions/ChatSessionRuntime';
import type { AssembledTabRuntime } from '@/features/chat/tabs/types';

const DESTINATIONS = ['main', 'side'] as const;

function captureDrafts(tab: AssembledTabRuntime): ComposerDrafts | null {
  const { drafts } = tab.controllers;
  const held = { main: drafts.capture('main'), side: drafts.capture('side') };
  return DESTINATIONS.some(destination => held[destination].content.trim() || held[destination].images.length > 0)
    ? held : null;
}

/**
 * Unsent composer text held while no presentation shows its session, so whichever presentation
 * shows the session next takes it. In memory only; everything else a draft carries (selections,
 * Linked content) belongs to the session itself.
 */
export class ParkedDrafts {
  readonly #byConversation = new Map<string, ComposerDrafts>();
  /** A draft session's text, kept after it creates its conversation and dropped with the session. */
  readonly #byDraftSession = new WeakMap<ChatSessionRuntime, ComposerDrafts>();

  hasInput(tab: AssembledTabRuntime): boolean {
    return captureDrafts(tab) !== null;
  }

  hasParkedInput(runtime: ChatSessionRuntime): boolean {
    return this.#byDraftSession.has(runtime);
  }

  /** Holds `tab`'s unsent text for its session, replacing what was held for it. */
  park(tab: AssembledTabRuntime): void {
    const held = captureDrafts(tab);
    const { conversationId, session: { runtime } } = tab;
    if (conversationId) {
      if (held) this.#byConversation.set(conversationId, held);
      else this.#byConversation.delete(conversationId);
    } else if (held) {
      this.#byDraftSession.set(runtime, held);
    } else {
      this.#byDraftSession.delete(runtime);
    }
  }

  /** Show the input immediately, but keep it available if the new presentation rolls back. */
  restoreInto(tab: AssembledTabRuntime): void {
    const { conversationId, session: { runtime } } = tab;
    const held = [
      conversationId ? this.#byConversation.get(conversationId) : undefined,
      this.#byDraftSession.get(runtime),
    ];
    for (const drafts of held) {
      if (!drafts) continue;
      for (const destination of DESTINATIONS) {
        tab.controllers.drafts.restore(destination, drafts[destination], { merge: true });
      }
    }
  }

  /** A successful admission takes ownership of input parked before or after promotion. */
  commit(tab: AssembledTabRuntime): void {
    if (tab.conversationId) this.#byConversation.delete(tab.conversationId);
    this.#byDraftSession.delete(tab.session.runtime);
  }
}

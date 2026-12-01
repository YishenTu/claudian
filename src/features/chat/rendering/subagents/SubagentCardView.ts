import type { SubagentInfo, ToolCallInfo } from '@/core/types';
import { renderAgentToolCard, updateAgentToolCard } from '@/features/chat/rendering/subagents/AgentToolCard';

/** Disposable card presentation. Task identity and lifecycle stay with SubagentManager. */
export class SubagentCardView {
  /** The transcript call a card shows; absent until the owner can read its transcript. */
  toolCallOf: (id: string) => ToolCallInfo | undefined = () => undefined;
  private readonly cards = new Map<string, HTMLElement>();
  private readonly pendingParents = new Map<string, HTMLElement>();

  reserve(id: string, parent: HTMLElement | null): void {
    if (parent) this.pendingParents.set(id, parent);
  }

  getElement(id: string): HTMLElement | undefined { return this.cards.get(id); }

  render(info: SubagentInfo, parentEl?: HTMLElement | null, previousEl?: HTMLElement): void {
    const existing = this.cards.get(info.id);
    if (existing && (!previousEl || previousEl === existing)) {
      updateAgentToolCard(existing, info, this.toolCallOf(info.id));
      return;
    }
    const previous = previousEl ?? existing;
    const parent = previous?.parentElement ?? parentEl ?? this.pendingParents.get(info.id);
    if (!parent) return;
    // A failed card must not prevent recording the task or its children.
    try {
      const cardEl = renderAgentToolCard(parent, info, 'live', this.toolCallOf(info.id));
      if (previous?.parentElement === parent) parent.insertBefore(cardEl, previous);
      previous?.remove();
      this.cards.set(info.id, cardEl);
      this.pendingParents.delete(info.id);
    } catch { /* A later presentation can render the retained model. */ }
  }

  clear(): void {
    this.cards.clear();
    this.pendingParents.clear();
  }
}

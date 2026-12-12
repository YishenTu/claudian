import type { StreamingThinkingBlock } from '@/features/chat/state/types';

export type ResponseTextSource = 'text' | 'notice' | 'error';

type OpenBlock =
  | { kind: 'empty' }
  | { kind: 'text'; content: string; endsWithNotice: boolean }
  | { kind: 'thinking'; block: StreamingThinkingBlock };

/** One response cursor. Foreground and background responses keep separate open blocks. */
export class ResponseModel {
  // A message spans blocks. The timer spans every message of a requested turn.
  messageId: string | null = null;
  startedAt: number | null = null;
  #block: OpenBlock = { kind: 'empty' };

  get text(): string {
    return this.#block.kind === 'text' ? this.#block.content : '';
  }

  get thinking(): StreamingThinkingBlock | null {
    return this.#block.kind === 'thinking' ? this.#block.block : null;
  }

  appendText(text: string, source: ResponseTextSource = 'text'): void {
    if (!text) return;
    const previous = this.#block.kind === 'text' ? this.#block : null;
    // Only a continuation of this notice needs a paragraph break.
    const separator = previous?.endsWithNotice && source === 'text' ? '\n\n' : '';
    this.#block = {
      kind: 'text',
      content: (previous?.content ?? '') + separator + text,
      endsWithNotice: source === 'notice',
    };
  }

  appendThinking(content: string): StreamingThinkingBlock {
    const block = this.thinking ?? { content: '', startTime: Date.now() };
    block.content += content;
    this.#block = { kind: 'thinking', block };
    return block;
  }

  clearBlock(): void {
    this.#block = { kind: 'empty' };
  }

  reset(): void {
    this.messageId = null;
    this.clearBlock();
    this.startedAt = null;
  }
}

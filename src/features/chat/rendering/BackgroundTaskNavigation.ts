import type { ProviderBackgroundTask, ProviderBackgroundTaskOutput } from '@/core/execution';
import type { ChatMessage } from '@/core/types';
import type { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { TranscriptTaskFocus } from '@/features/chat/rendering/TranscriptTaskFocus';

export interface BackgroundTaskNavigationOptions {
  readonly renderer: MessageRenderer;
  /** The conversation's messages, rendered or not. */
  readonly getMessages: () => readonly ChatMessage[];
  readonly messagesEl: HTMLElement;
  /** The task view's back bar goes right above the transcript in this element. */
  readonly barParentEl: HTMLElement;
  /** The live set the provider session owns. */
  readonly getTasks: () => readonly ProviderBackgroundTask[];
  readonly readOutput: (taskId: string) => Promise<ProviderBackgroundTaskOutput | null>;
  /** Gives keyboard focus a home when the task view that held it closes. */
  readonly returnFocus: (taskId: string) => void;
}

/**
 * Finds where a background task runs in one transcript presentation, the card of the tool call
 * that launched it or, for a call a subagent made, that subagent's card, and owns the view that
 * shows one task on its own.
 */
export class BackgroundTaskNavigation {
  #focus: TranscriptTaskFocus | null = null;

  constructor(private readonly options: BackgroundTaskNavigationOptions) {}

  /** The task shown on its own, if any. */
  get focusedTaskId(): string | null { return this.#focus?.taskId ?? null; }

  /** Brings the task's card into view in the whole conversation; false when this transcript has none. */
  reveal(toolCallId: string): boolean {
    this.exit();
    return this.#candidates(toolCallId).some(id => this.options.renderer.revealToolCall(id));
  }

  /** Shows the task on its own; false when this transcript has no card for it. */
  enter(task: ProviderBackgroundTask): boolean {
    const { renderer } = this.options;
    // Captured before the card opens, which can render earlier messages above the reader.
    const restoreReading = this.#focus ? null : renderer.captureReadingPosition();
    const findTarget = (): HTMLElement | null => {
      for (const id of task.toolCallId ? this.#candidates(task.toolCallId) : []) {
        const card = renderer.openToolCall(id);
        if (card) return card;
      }
      return null;
    };
    const target = findTarget();
    if (!target) return false;
    const readable = task.kind === 'shell' || task.kind === 'monitor';
    const focus: TranscriptTaskFocus = new TranscriptTaskFocus({
      messagesEl: this.options.messagesEl,
      barParentEl: this.options.barParentEl,
      follow: renderer.follow,
      target,
      findTarget,
      task,
      restoreReading: this.#focus?.handOff() ?? restoreReading ?? (() => undefined),
      ...(readable ? { readOutput: () => this.options.readOutput(task.id) } : {}),
      isLive: () => this.options.getTasks().some(live => live.id === task.id),
      onExit: (hadFocus) => {
        if (this.#focus === focus) this.#focus = null;
        if (hadFocus) this.options.returnFocus(task.id);
      },
    });
    this.#focus = focus;
    return true;
  }

  /** Goes back to the whole conversation. */
  exit(): void {
    this.#focus?.exit();
  }

  /**
   * Hears every session change by name. A response that starts, or another conversation, belongs
   * to the whole transcript, which a single task's view would hide.
   */
  noteSessionChange(change: string, isStreaming: boolean): void {
    if (change === 'conversation' || (change === 'streaming' && isStreaming)) this.exit();
  }

  #candidates(toolCallId: string): string[] {
    for (const message of this.options.getMessages()) {
      for (const tool of message.toolCalls ?? []) {
        if (tool.subagent?.toolCalls.some(inner => inner.id === toolCallId)) return [toolCallId, tool.id];
      }
    }
    return [toolCallId];
  }
}

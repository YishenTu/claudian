import type {
  ProviderExecutionEvent,
  ProviderTurnEventScope,
} from '@/core/execution';
import type { ChatMessage } from '@/core/types';
import type { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { getResponseSegments } from '@/features/chat/rendering/NotificationBoundaries';
import { providerOutputEventToStreamChunk } from '@/features/chat/rendering/providerOutputChunks';
import { hasResponseOutput, isStandaloneTaskNotification } from '@/features/chat/rendering/ResponseLayout';
import type { ChatState } from '@/features/chat/state/ChatState';
import {
  continueResponseAfterNotification,
  getTurnIdentity,
  markStoppedTurn,
  type StoppedTurnEvents,
} from '@/features/chat/turns/ResponseContinuation';
import type { StreamController } from '@/features/chat/turns/StreamController';
import type { TurnCoordinator } from '@/features/chat/turns/TurnCoordinator';

interface ResponseStreamHost {
  readonly state: ChatState;
  readonly renderer: MessageRenderer | null;
  readonly stream: StreamController;
  /** The turn whose streaming presentation this response ends. */
  readonly turns: Pick<TurnCoordinator, 'settle'>;
  createMessageId(): string;
}

interface OpenResponse {
  message: ChatMessage;
  phase: 'placeholder' | 'announced';
  // The initial user echo is per run. Assistant boundaries restart after each steer.
  promptEchoed: boolean;
  onDelivery?: (accepted: boolean) => void;
  received?: StoppedTurnEvents;
}

/** Requested-response presentation, independent of durable or temporary conversation ownership. */
export class ResponseStream {
  #response: OpenResponse | null = null;

  constructor(private readonly host: ResponseStreamHost) {}

  get active(): ChatMessage | null {
    return this.#response?.message ?? null;
  }

  get awaitingAssistant(): boolean {
    return this.#response?.phase === 'placeholder';
  }

  start(onDelivery?: (accepted: boolean) => void): ChatMessage {
    const message = this.#addMessage();
    this.#response = { message, phase: 'placeholder', promptEchoed: false, onDelivery };
    return message;
  }

  /** The first user echo is already in the transcript. Later echoes identify steered input. */
  acceptUserStart(event: Extract<ProviderExecutionEvent, { type: 'user_message_started' }>): 'prompt' | 'steer' {
    const response = this.#response;
    if (!response) return 'prompt';
    this.#observe(response, event);
    if (response.promptEchoed) return 'steer';
    response.promptEchoed = true;
    return 'prompt';
  }

  startAfterSteer(scope: ProviderTurnEventScope): void {
    if (!this.#response) return;
    this.#response.message = this.#addMessage(scope);
    this.#response.phase = 'placeholder';
  }

  /** Returns true when an additional assistant boundary opened a new message. */
  async acceptAssistantStart(event: Extract<ProviderExecutionEvent, { type: 'assistant_message_started' }>): Promise<boolean> {
    const response = this.#response;
    if (!response) return false;
    this.#observe(response, event);
    if (response.phase === 'placeholder') {
      response.phase = 'announced';
      return false;
    }
    await this.flush(response.message);
    response.message = this.#addMessage(event.scope);
    return true;
  }

  #addMessage(scope?: ProviderTurnEventScope): ChatMessage {
    const { state, renderer } = this.host;
    const message: ChatMessage = {
      id: this.host.createMessageId(), role: 'assistant', content: '', timestamp: Date.now(),
      toolCalls: [], contentBlocks: [], ...(scope ? { turnId: getTurnIdentity(scope) } : {}),
    };
    state.addMessage(message);
    state.response.messageId = message.id;
    const element = renderer?.addMessage(message);
    const contentEl = element?.querySelector<HTMLElement>('.claudian-message-content') ?? null;
    state.currentContentEl = contentEl;
    state.currentTextEl = null;
    state.response.clearBlock();
    state.currentThinkingState = null;
    return message;
  }

  clear(): void {
    this.#response = null;
    this.host.state.response.messageId = null;
  }

  /** Records an event of the run, including the message boundaries the turn's owner handles itself. */
  #observe(response: OpenResponse, event: ProviderExecutionEvent): void {
    if (event.type !== 'turn_completed' && event.type !== 'cancelled' && event.type !== 'execution_error') {
      response.received = { scope: event.scope, through: event.scope.sequence };
    }
    // Each message takes the native turn of the events it renders, whichever message boundaries split it.
    response.message.turnId = getTurnIdentity(event.scope);
  }

  async handleEvent(event: ProviderExecutionEvent): Promise<void> {
    const response = this.#response;
    if (!response) return;
    this.#observe(response, event);
    if (event.type === 'turn_started' && event.accepted) response.onDelivery?.(true);
    const assistant = response.message;
    if (event.type === 'turn_completed') {
      assistant.turnStats = event.turnStats;
      return;
    }
    const chunk = providerOutputEventToStreamChunk(event);
    if (!chunk) return;
    response.message = await continueResponseAfterNotification(this.host, assistant, chunk, event.scope);
    response.message.turnId = assistant.turnId;
    await this.host.stream.handleStreamChunk(chunk, response.message);
  }

  async flush(message: ChatMessage): Promise<void> {
    await this.host.stream.finalizeCurrentThinkingBlock(message);
    await this.host.stream.finalizeCurrentTextBlock(message);
  }

  async finish(message: ChatMessage, outcome: 'interrupted' | 'failed' | 'completed'): Promise<void> {
    const { state, renderer, stream } = this.host;
    stream.thinkingIndicator.hide();
    let last = message;
    if (outcome === 'interrupted') {
      const received = this.#response?.received;
      // Buffered text and thinking are output too, before the stop decides what the turn showed.
      await this.flush(message);
      // Segments of this response no event reached yet belong to the turn too.
      const turnId = message.turnId ?? (received ? getTurnIdentity(received.scope) : message.id);
      for (const segment of getResponseSegments(message, state.messages)) segment.turnId ??= turnId;
      const reply = this.#dropOutputFreeTail(message);
      const replyContentEl = reply === message ? state.currentContentEl : renderer?.getMessageContentEl(reply.id) ?? null;
      // A turn stopped before any output shows only the indicator, as replay renders it.
      if (!hasResponseOutput(reply)) replyContentEl?.empty();
      last = markStoppedTurn(renderer, reply, replyContentEl, state.messages, received);
    }
    const successful = outcome === 'completed';
    // Compaction continues the turn, so its time belongs to the completed response.
    if (successful && message.completedAt !== undefined) {
      message.durationSeconds = state.responseStartTime !== null
        ? Math.floor((performance.now() - state.responseStartTime) / 1000) : 0;
    }
    state.responseStartTime = null;
    this.host.turns.settle();
    state.currentContentEl = null;
    await this.flush(message);
    state.response.messageId = null;
    this.host.renderer?.finalizeResponse(last, state.messages, successful);
    stream.subagents.releaseManaged();
  }

  /**
   * A stopped turn ends at its last output, before the notifications it received: the
   * output-free messages a new boundary or blank output started after it show nothing
   * and are dropped. A turn with no output ends at its first message, the response's anchor.
   */
  #dropOutputFreeTail(message: ChatMessage): ChatMessage {
    const { state, renderer } = this.host;
    const tail: ChatMessage[] = [];
    let reply: ChatMessage | undefined;
    for (let index = state.messages.indexOf(message); index >= 0 && !reply; index--) {
      const item = state.messages[index];
      // The guard's false branch would narrow every message away.
      const notification: boolean = isStandaloneTaskNotification(item);
      if (notification) continue;
      if (item.role !== 'assistant' || item.turnId !== message.turnId) break;
      if (hasResponseOutput(item)) reply = item;
      else tail.push(item);
    }
    reply ??= tail.pop() ?? message;
    state.messages = state.messages.filter(candidate => !tail.includes(candidate));
    for (const dropped of tail) renderer?.removeMessage(dropped.id);
    return reply;
  }
}

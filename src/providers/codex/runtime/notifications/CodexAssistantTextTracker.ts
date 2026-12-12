import type { CitationGroup, StreamChunk } from '@/core/types';
import {
  normalizeCodexMemoryCitation,
  stripCodexMemoryCitationMarkup,
} from '@/providers/codex/normalization/CodexMemoryCitation';
import type { AgentMessageItem } from '@/providers/codex/runtime/codexAppServerTypes';
import { asRecord } from '@/utils/plainData';

import { firstString } from './codexNotificationValues';

/**
 * Deduplicates assistant text that arrives as deltas, completed agent messages,
 * raw response messages, and legacy agent_message events.
 *
 * Completion text is compared against what already streamed for the same message,
 * or the current segment (text since the last tool boundary).
 */
export class CodexAssistantTextTracker {
  #startedMessageIds = new Set<string>();
  #streamedTextByMessageId = new Map<string, string>();
  #emittedCitationIds = new Set<string>();
  #emittedCitationKeys = new Set<string>();
  // Raw completions can supply text before a message ID exists.
  #segment: { id?: string; text: string } = { text: '' };

  constructor(private readonly emit: (chunk: StreamChunk) => void) {}

  reset(): void {
    this.#startedMessageIds.clear();
    this.#streamedTextByMessageId.clear();
    this.#emittedCitationIds.clear();
    this.#emittedCitationKeys.clear();
    this.endSegment();
  }

  /** A visible tool card separates assistant text segments. */
  endSegment(): void {
    this.#segment = { text: '' };
  }

  appendDelta(itemId: string, delta: string): void {
    const previousText = this.#streamedTextByMessageId.get(itemId) ?? '';
    this.#streamedTextByMessageId.set(itemId, previousText + delta);
    if (delta) {
      this.#claimSegment(itemId);
      this.#segment.text += delta;
    }
    this.emit({ type: 'text', content: delta });
  }

  startMessage(itemId: string): void {
    if (this.#startedMessageIds.has(itemId)) {
      return;
    }

    this.#startedMessageIds.add(itemId);
    this.#claimSegment(itemId);
    this.emit({ type: 'assistant_message_start', itemId });
  }

  completeMessage(item: AgentMessageItem): void {
    this.startMessage(item.id);

    const visibleText = stripCodexMemoryCitationMarkup(item.text);
    if (visibleText) {
      this.#emitMissingMessageText(visibleText, item.id);
    }

    this.#emitMemoryCitation(item.memoryCitation, item.id);
  }

  /** Raw response messages carry no item ID; they complete the current segment. */
  completeRawMessage(item: Record<string, unknown>): void {
    const rawText = item.type === 'message'
      ? readAssistantMessageText(item)
      : firstString(item.text, item.message);
    const text = stripCodexMemoryCitationMarkup(rawText);
    const missingText = normalizeCompletionText(text, this.#segment.text);
    if (text) {
      this.#segment.text = text;
      if (this.#segment.id) {
        this.#streamedTextByMessageId.set(this.#segment.id, text);
      }
    }
    if (!missingText) {
      return;
    }

    this.emit({ type: 'text', content: missingText });
  }

  /** Legacy agent_message events repeat one assistant message, not the whole turn. */
  completeLegacyMessage(rawText: string, memoryCitation: unknown): void {
    this.completeRawMessage({ text: rawText });
    this.#emitMemoryCitation(memoryCitation);
  }

  /** Message IDs split segments; text without one joins the current segment. */
  #claimSegment(itemId: string): void {
    if (!itemId || this.#segment.id === itemId) {
      return;
    }
    this.#segment = { id: itemId, text: this.#segment.id ? '' : this.#segment.text };
  }

  #emitMissingMessageText(text: string, itemId: string): void {
    const streamedText = this.#streamedTextByMessageId.get(itemId) ?? '';
    const missingText = normalizeCompletionText(text, streamedText);
    if (text) {
      this.#streamedTextByMessageId.set(itemId, text);
    }
    if (!missingText) {
      return;
    }

    this.#claimSegment(itemId);
    this.#segment.text = text;
    this.emit({ type: 'text', content: missingText });
  }

  #emitMemoryCitation(value: unknown, itemId?: string): void {
    if (itemId && this.#emittedCitationIds.has(itemId)) {
      return;
    }
    const citations = normalizeCodexMemoryCitation(value);
    if (!citations) {
      return;
    }

    if (itemId) {
      this.#emittedCitationIds.add(itemId);
    }
    const citationKey = buildMemoryCitationKey(citations);
    if (this.#emittedCitationKeys.has(citationKey)) {
      return;
    }

    this.#emittedCitationKeys.add(citationKey);
    this.emit({ type: 'citations', citations });
  }
}

function buildMemoryCitationKey(citations: CitationGroup): string {
  return citations.entries
    .map(entry => [entry.path, entry.lineStart, entry.lineEnd, entry.note].join('\0'))
    .join('\u0001');
}

function readAssistantMessageText(item: Record<string, unknown>): string {
  if (firstString(item.role) !== 'assistant') {
    return '';
  }
  if (!Array.isArray(item.content)) {
    return '';
  }

  return item.content
    .map((entry) => firstString(asRecord(entry)?.text))
    .join('');
}

function normalizeCompletionText(text: string, streamedText: string): string {
  if (!text) {
    return '';
  }
  if (!streamedText) {
    return text;
  }
  if (text.startsWith(streamedText)) {
    return text.slice(streamedText.length);
  }
  return text;
}

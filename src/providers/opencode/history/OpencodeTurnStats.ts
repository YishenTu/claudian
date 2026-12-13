import { createTurnStats, isTokenCount, type TurnStats } from '@/core/types';
import { finiteNumberOrNull } from '@/utils/plainData';

import { readOpencodeHTTPMessagesBackward } from '../http/OpencodeHTTPHistory';
import type { OpencodeServerLease } from '../http/OpencodeServerService';

/** A native message record, as stored or as served by the native message API. */
type NativeRecord = Record<string, unknown>;

/** Accumulates native metadata from a user entry through its assistant steps. */
export class OpencodeTurnStats {
  #turn: { startedAt: number; outputTokens: number | undefined } | null = null;

  reset(): void { this.#turn = null; }

  add(info: NativeRecord): TurnStats | undefined {
    if (info.role === 'user') {
      const startedAt = getMessageCreatedAt(info);
      this.#turn = startedAt === null ? null : { startedAt, outputTokens: 0 };
      return undefined;
    }
    if (info.role !== 'assistant') {
      this.reset();
      return undefined;
    }
    const turn = this.#turn;
    if (!turn) return undefined;
    const tokens = object(info.tokens);
    const output = tokens?.output;
    const reasoning = tokens?.reasoning;
    if (!isTokenCount(output) || !isTokenCount(reasoning) || info.error) turn.outputTokens = undefined;
    else if (turn.outputTokens !== undefined) turn.outputTokens += output + reasoning;
    const completedAt = getMessageCompletedAt(info);
    return (info.finish === 'stop' || info.finish === 'length') && completedAt !== null
      ? createTurnStats(turn.outputTokens, completedAt - turn.startedAt) : undefined;
  }
}

/** Selects a turn by its admitted user message, else the latest user entry since the prompt started. */
export interface OpencodeTurnSelector {
  userMessageId?: string | null;
  startedAt: number;
}

function isTurnStart(message: NativeRecord, selector: OpencodeTurnSelector): boolean {
  return selector.userMessageId
    ? message.id === selector.userMessageId
    : message.type === 'user' && (getMessageCreatedAt(message) ?? -Infinity) >= selector.startedAt;
}

/** Statistics for the selected turn of a native session's ordered messages. */
export function selectOpencodeTurnStats(messages: readonly NativeRecord[], selector: OpencodeTurnSelector): TurnStats | undefined {
  let start = messages.length - 1;
  while (start >= 0 && !isTurnStart(messages[start], selector)) start -= 1;
  if (start === -1) return undefined;
  const stats = new OpencodeTurnStats();
  let result: TurnStats | undefined;
  for (const [index, message] of messages.slice(start).entries()) {
    if (index > 0 && message.type === 'user') break;
    // Compaction preserves the selected turn's accumulated statistics.
    if (message.type === 'compaction') continue;
    if (message.type !== 'user' && message.type !== 'assistant') break;
    result = stats.add({ ...message, role: message.type });
  }
  return result;
}

/**
 * Reads the selected turn's statistics backward from the newest native message,
 * stopping at the turn's user boundary. Only selectors without a native ID use
 * the host start time as a cutoff; native and host clocks can differ.
 */
export async function readOpencodeTurnStats(
  client: Pick<OpencodeServerLease, 'request'>,
  sessionId: string,
  selector: OpencodeTurnSelector,
): Promise<TurnStats | undefined> {
  const newestFirst: NativeRecord[] = [];
  for await (const message of readOpencodeHTTPMessagesBackward(client, sessionId)) {
    newestFirst.push(message);
    if (isTurnStart(message, selector)) return selectOpencodeTurnStats(newestFirst.reverse(), selector);
    if (!selector.userMessageId && (getMessageCreatedAt(message) ?? Infinity) < selector.startedAt) return undefined;
  }
  return undefined;
}

export function getMessageCreatedAt(info: NativeRecord): number | null {
  return finiteNumberOrNull(object(info.time)?.created) ?? finiteNumberOrNull(info.time_created);
}

export function getMessageCompletedAt(info: NativeRecord): number | null {
  return finiteNumberOrNull(object(info.time)?.completed);
}

function object(value: unknown): NativeRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as NativeRecord : undefined;
}

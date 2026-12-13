import * as fs from 'node:fs/promises';

import { createTurnStats, isTokenCount, type TurnStats } from '@/core/types';

import type { ClaudeConfigDirContext } from '../config/ClaudeConfigDir';
import { resolveSDKSessionFilePath } from './ClaudeHistoryPathResolver';
import { filterActiveBranch } from './sdkBranchFilter';
import type { SDKNativeMessage } from './sdkHistoryTypes';
import {
  getSDKUserMessageTimestamp,
  isCanonicalSDKUserMessage,
  isQueuedPromptAttachment,
  isSystemInjectedMessage,
} from './sdkMessageParsing';
import { readSDKRecordsBackwards } from './sdkSessionReverseReader';

/** Finalized JSONL response IDs may occur in several content-block records. */
export class ClaudeTurnStats {
  // Any missing usage invalidates the total. A later terminal stop reason cannot repair it.
  private tokens: Map<string, number> | null = new Map();
  private stopReason: string | null | undefined;

  add(record: SDKNativeMessage): void {
    const id = record.message?.id;
    const output = record.message?.usage?.output_tokens;
    if (!id || !isTokenCount(output)) this.tokens = null;
    else this.tokens?.set(id, output);
    this.stopReason = record.message?.stop_reason;
  }

  finish(startedAt: number | undefined, completedAt: number | undefined): TurnStats | undefined {
    if (!this.tokens?.size
      || !['end_turn', 'max_tokens', 'stop_sequence'].includes(this.stopReason ?? '')) return undefined;
    return createTurnStats([...this.tokens.values()].reduce((sum, count) => sum + count, 0),
      startedAt !== undefined && completedAt !== undefined ? completedAt - startedAt : undefined);
  }
}

type StatsSearch =
  | { phase: 'seeking' }
  | { phase: 'collecting'; records: SDKNativeMessage[] }
  | { phase: 'following'; queued: SDKNativeMessage[]; stats: ClaudeTurnStats; completedAt?: number };

/** A folded queued prompt is timed from the record it follows, through any consecutive folds. */
function measureFoldedTurn(search: Extract<StatsSearch, { phase: 'following' }>, startedAt?: string): TurnStats | undefined {
  for (const queued of search.queued.reverse()) startedAt = getSDKUserMessageTimestamp(queued, startedAt);
  return search.stats.finish(timestamp(startedAt), search.completedAt);
}

/** Read backwards only to this turn's user; never hydrate messages or subagents. */
export async function loadClaudeTurnStats(
  vaultPath: string,
  sessionId: string,
  assistantId: string,
  context?: ClaudeConfigDirContext,
): Promise<TurnStats | undefined> {
  const file = await fs.open(await resolveSDKSessionFilePath(vaultPath, sessionId, context), 'r');
  try {
    let search: StatsSearch = { phase: 'seeking' };
    for await (const record of readSDKRecordsBackwards(file)) {
      if (record.isSidechain) continue;
      if (search.phase === 'following') {
        if (record.uuid !== search.queued.at(-1)?.parentUuid) continue;
        if (isQueuedPromptAttachment(record) && record.parentUuid) {
          search.queued.push(record);
          continue;
        }
        return measureFoldedTurn(search, record.timestamp);
      }
      if (search.phase === 'seeking' && record.uuid === assistantId) search = { phase: 'collecting', records: [] };
      const isUser = (record.type === 'user' && !isSystemInjectedMessage(record))
        || (record.type === 'attachment' && record.attachment?.commandMode === 'prompt');
      if (search.phase === 'collecting') search.records.push(record);
      if (isUser) {
        if (search.phase !== 'collecting' || !isCanonicalSDKUserMessage(record)) return undefined;
        const branch = filterActiveBranch(search.records.reverse(), assistantId);
        if (!branch.includes(record)) return undefined;
        const stats = new ClaudeTurnStats();
        let completedAt: number | undefined;
        for (const entry of branch) {
          if (entry.type === 'system' && entry.subtype === 'compact_boundary') return undefined;
          if (entry.type !== 'assistant' || entry.message?.model === '<synthetic>') continue;
          stats.add(entry);
          completedAt = timestamp(entry.timestamp);
        }
        if (!isQueuedPromptAttachment(record) || !record.parentUuid) return stats.finish(timestamp(record.timestamp), completedAt);
        search = { phase: 'following', queued: [record], stats, completedAt };
      }
    }
    return search.phase === 'following' ? measureFoldedTurn(search) : undefined;
  } finally {
    await file.close();
  }
}

function timestamp(value: string | undefined): number | undefined {
  const parsed = value === undefined ? NaN : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

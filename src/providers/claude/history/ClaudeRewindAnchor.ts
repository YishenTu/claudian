import * as fs from 'node:fs/promises';

import type { ClaudeConfigDirContext } from '../config/ClaudeConfigDir';
import { resolveClaudeHistoryContext } from './ClaudeHistoryContext';
import { resolveSDKSessionFilePath } from './ClaudeHistoryPathResolver';
import { isQueuedPromptAttachment } from './sdkMessageParsing';
import { readSDKRecordsBackwards } from './sdkSessionReverseReader';

/**
 * The entry a rewind of this prompt resumes at: the one before it in the session's chain, so every
 * earlier record stays, including a stopped turn's partial reply and interrupt record that never
 * reached chat with an id. Null for a session's first prompt; undefined when the session file does
 * not hold the prompt. A prompt queued during a turn is the attachment carrying the id it was sent
 * with, as the history loader reads it. A prompt following a progress record, or written before a
 * compaction, has no anchor: Claude Code rebuilds a session from its latest compaction and cannot
 * resume before it.
 */
export async function findClaudePromptParent(
  vaultPath: string,
  sessionId: string,
  promptId: string,
  context?: ClaudeConfigDirContext,
): Promise<string | null | undefined> {
  const store = await resolveClaudeHistoryContext(context, vaultPath);
  let file: fs.FileHandle;
  try {
    file = await fs.open(await resolveSDKSessionFilePath(vaultPath, sessionId, store), 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    let wanted: string | null | undefined;
    for await (const record of readSDKRecordsBackwards(file)) {
      if (record.isSidechain || !record.uuid) continue;
      if (wanted === undefined) {
        if (record.type === 'system' && record.subtype === 'compact_boundary' && !record.parentUuid) return undefined;
        if (record.uuid === promptId || (isQueuedPromptAttachment(record) && record.attachment?.source_uuid === promptId)) wanted = record.parentUuid ?? null;
        if (wanted === null) return null;
        continue;
      }
      if (record.uuid !== wanted) continue;
      // Older Claude Code hung a prompt off a progress chain beside its turn's final records, whose
      // order that chain loses; no entry there resumes the turn whole.
      return record.type === 'progress' ? undefined : wanted;
    }
    return undefined;
  } finally {
    await file.close();
  }
}

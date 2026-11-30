import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';

import { parseClaudeTaskNotification } from '../normalization/claudeTaskNotification';
import { extractClaudeTextContent } from '../normalization/claudeTextContent';
import type { SDKNativeMessage } from './sdkHistoryTypes';
import { getStopHookFeedback, isQueuedPromptAttachment } from './sdkMessageParsing';

const REVISION_READ_CHUNK_BYTES = 64 * 1024;
const MAX_REVISION_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_SKIPPED_PRELUDE_LINES = 512;

type SDKRevisionRecord = SDKNativeMessage & {
  origin?: unknown;
};

function isAutomaticTurnPrelude(parsed: unknown): boolean {
  if (typeof parsed !== 'object' || parsed === null) return false;
  const record = parsed as SDKRevisionRecord;
  if (record.isSidechain === true) return true;
  if (record.type === 'progress') return true;
  if (record.type === 'queue-operation') {
    if (record.operation !== 'enqueue') return true;
    // Enqueued notifications carrying a `<result>` payload hydrate async subagents on reload.
    return !parseClaudeTaskNotification(record.content)?.hasResult;
  }
  if (record.type === 'attachment') {
    return typeof record.attachment !== 'object' || record.attachment === null || !isQueuedPromptAttachment(record);
  }
  if (record.type !== 'user') return false;
  if (getStopHookFeedback(record) !== null) return false;
  const originKind = typeof record.origin === 'object' && record.origin !== null
    ? (record.origin as { kind?: unknown }).kind
    : undefined;
  if (originKind === 'task-notification') return true;
  const content = typeof record.message === 'object' && record.message !== null
    ? record.message.content
    : undefined;
  if (parseClaudeTaskNotification(content) !== null) return true;
  if (record.isMeta === true && !('toolUseResult' in record) && !('sourceToolUseID' in record)) {
    const text = extractClaudeTextContent(content).trimStart();
    return text.startsWith('<task-notification>') || text.startsWith('<local-command-caveat>');
  }
  return false;
}

function settledLineRevision(rawLine: Buffer, rawEndOffset: number, isUnterminatedEof: boolean): string | null {
  let line = rawLine;
  let endOffset = rawEndOffset;
  if (line.length > 0 && line[line.length - 1] === 0x0d) {
    line = line.subarray(0, line.length - 1);
    endOffset -= 1;
  }
  if (line.length === 0) return null;
  const text = line.toString('utf8');
  if (!text.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return isUnterminatedEof ? null : `${endOffset}:${createHash('sha256').update(line).digest('base64url')}`;
  }
  if (isAutomaticTurnPrelude(parsed)) return null;
  return `${endOffset}:${createHash('sha256').update(line).digest('base64url')}`;
}

/**
 * Reads a revision token for the last settled record in a Claude session JSONL transcript.
 *
 * Claude Code appends queue bookkeeping and synthetic wakeup records (`queue-operation`,
 * `progress`, non-prompt attachments, and `<task-notification>` preludes) to the transcript
 * before its execution stream announces or answers an automatic background turn, and also when
 * withdrawn notifications start no turn at all. Ignoring trailing prelude records and an
 * unterminated JSON fragment at EOF keeps the session's revision stable until settled turn
 * output or an external entry lands.
 */
export async function readSDKSessionRevision(sessionPath: string): Promise<string | null> {
  let file: fs.FileHandle;
  try {
    file = await fs.open(sessionPath, 'r');
  } catch {
    return null;
  }
  try {
    const stats = await file.stat();
    if (!stats.isFile()) return null;
    if (stats.size === 0) return '0:';

    let position = stats.size;
    let lineEndOffset = stats.size;
    let bytesScanned = 0;
    let skippedLines = 0;
    let fragments: Buffer[] = [];

    while (position > 0) {
      if (bytesScanned >= MAX_REVISION_SCAN_BYTES) return null;
      const length = Math.min(position, REVISION_READ_CHUNK_BYTES, MAX_REVISION_SCAN_BYTES - bytesScanned);
      position -= length;
      bytesScanned += length;
      const chunk = Buffer.allocUnsafe(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await file.read(chunk, filled, length - filled, position + filled);
        if (bytesRead === 0) return null;
        filled += bytesRead;
      }

      let end = length;
      for (
        let index = chunk.lastIndexOf(0x0a, end - 1);
        index >= 0;
        index = end > 0 ? chunk.lastIndexOf(0x0a, end - 1) : -1
      ) {
        const tail = chunk.subarray(index + 1, end);
        const rawLine = fragments.length === 0 ? tail : Buffer.concat([tail, ...fragments.reverse()]);
        fragments = [];
        const revision = settledLineRevision(rawLine, lineEndOffset, lineEndOffset === stats.size);
        if (revision !== null) return revision;
        if (rawLine.length > 0 && ++skippedLines >= MAX_SKIPPED_PRELUDE_LINES) return null;
        end = index;
        lineEndOffset = position + index;
      }
      if (end > 0) fragments.push(chunk.subarray(0, end));
    }

    const firstLine = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments.reverse());
    return settledLineRevision(firstLine, lineEndOffset, lineEndOffset === stats.size) ?? '0:';
  } catch {
    return null;
  } finally {
    await file.close().catch(() => undefined);
  }
}

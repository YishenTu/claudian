import { readFileRevision } from '@/utils/fileRevision';
import { findLastJSONLLine } from '@/utils/jsonlTail';
import { isRecord } from '@/utils/plainData';

import { parseClaudeTaskPrompt } from '../normalization/claudeTaskNotification';

/** Only identifiers, never hook output or task content, travel with a revision. */
type NotificationRevision = {
  /** This notification and its linked hooks, newest first. */
  entries: string[];
  base: string;
  sessionId: string;
  taskId: string;
} & (
  | { kind: 'completion'; runId: string }
  | { kind: 'event'; runId?: string }
);

function notificationRevision(record: Record<string, unknown>, entries: string[]): NotificationRevision | null {
  if (record.type !== 'user' || typeof record.sessionId !== 'string' || !isRecord(record.message)
    || !isRecord(record.origin) || record.origin.kind !== 'task-notification') return null;
  const prompt = parseClaudeTaskPrompt(record.message.content);
  if (!prompt) return null;
  const { runId, producer } = record.origin;
  const group = { entries, base: '', sessionId: record.sessionId, taskId: prompt.taskId };
  if (prompt.kind === 'completion') {
    return typeof runId === 'string' ? { ...group, kind: 'completion', runId } : null;
  }
  if (producer !== 'session-task' || (runId !== undefined && typeof runId !== 'string')) return null;
  return { ...group, kind: 'event', runId };
}

/**
 * Ordinary revisions are the last main entry's offset and uuid. For a notification
 * tail, retain each contiguous prompt with its own hooks and immediate predecessor.
 * An unrelated entry or broken parent link stops the walk.
 */
export async function readSDKSessionRevision(sessionPath: string): Promise<string | null> {
  const groups: NotificationRevision[] = [];
  let parent: string | undefined;
  let entries: string[] = [];
  const finish = () => {
    // A prompt without its predecessor cannot establish an append.
    if (groups.at(-1)?.base === '') {
      const orphan = groups.pop()!;
      if (!groups.length) return orphan.entries[0];
    }
    return groups.length ? JSON.stringify(groups) : entries[0] ?? null;
  };
  const search = await findLastJSONLLine(sessionPath, (line, end) => {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      // Ignore a partial last line, but never prove a chain through malformed data.
      return line.trim() ? finish() : null;
    }
    if (!isRecord(record) || typeof record.uuid !== 'string' || record.isSidechain === true) return null;
    const revision = `${end}:${record.uuid}`;
    if (parent && parent !== record.uuid) return finish();
    const group = groups.at(-1);
    if (group?.base === '') group.base = revision;
    entries.push(revision);
    if (typeof record.parentUuid !== 'string') return finish();
    parent = record.parentUuid;
    if (record.type === 'attachment' && isRecord(record.attachment)
      && typeof record.attachment.type === 'string' && record.attachment.type.startsWith('hook_')) return null;
    const notification = notificationRevision(record, entries);
    if (!notification) return finish();
    groups.push(notification);
    entries = [];
    return null;
  });
  if (!search) return null;
  if (search.kind === 'found') return search.value;
  return finish() ?? (search.kind === 'absent' ? '0:' : await readFileRevision(sessionPath));
}

/** The previous sample may itself have ended partway through a notification's hooks. */
export function getAppendedNotifications(previous: string, current: string): NotificationRevision[] | null {
  if (!current.startsWith('[')) return null;
  const groups = JSON.parse(current) as NotificationRevision[];
  const prior = previous.startsWith('[') ? (JSON.parse(previous) as NotificationRevision[])[0].entries[0] : previous;
  const last = groups.findIndex(group => group.base === prior || group.entries.includes(prior, 1));
  return last === -1 ? null : groups.slice(0, last + 1);
}

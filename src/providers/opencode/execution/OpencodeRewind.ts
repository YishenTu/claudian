import type { ChatRewindMode, ChatRewindResult } from '@/core/execution';
import { t } from '@/i18n/i18n';

import { readOpencodeCheckpoint } from '../history/OpencodeSessionFork';
import { isRecord } from '../http/OpencodeHTTPClient';
import { readOpencodeHTTPMessages } from '../http/OpencodeHTTPHistory';
import type { OpencodeServerLease } from '../http/OpencodeServerService';

/** Staging with files changes the workspace immediately, so only execution may stage. */
export async function rewindOpencodeSession(
  client: OpencodeServerLease,
  sessionId: string,
  userMessageId: string,
  mode: ChatRewindMode,
  preview: boolean,
  isIdle: () => boolean,
): Promise<ChatRewindResult & { emptied?: boolean }> {
  const route = `/api/session/${encodeURIComponent(sessionId)}`;
  const session = await client.request<{ data: { id: string; revert?: unknown } }>(route);
  if (session.data.id !== sessionId) throw new Error(t('chat.rewind.targetMissing'));
  if (session.data.revert) throw new Error(t('chat.rewind.existingStage'));
  const { rows, index } = await readOpencodeCheckpoint(client, sessionId, userMessageId, 'user');
  const messageID = rows[index].id;
  if (typeof messageID !== 'string' || !messageID) throw new Error(t('chat.rewind.targetMissing'));
  const files = mode === 'code-and-conversation';
  const replies = rows.slice(index).filter(row => row.type === 'assistant');
  if (files && (!replies.length || replies.some(row => !isRecord(row.snapshot) || !row.snapshot.start))) {
    return { canRewind: false, error: t('chat.rewind.missingSnapshot') };
  }
  if (!isIdle()) return { canRewind: false, error: t('chat.rewind.busy') };
  if (preview) return { canRewind: true };

  let stage: { messageID: string; files?: { file: string }[] } | undefined;
  try {
    const response = await client.request<{ data: NonNullable<typeof stage> }>(
      route + '/revert/stage', { method: 'POST', body: { messageID, files } },
    );
    stage = response.data;
    if (stage?.messageID !== messageID) throw new Error(t('chat.rewind.stageChanged'));
    await client.request(route + '/revert/commit', { method: 'POST' });
  } catch (error) {
    // Stage can change files before its acknowledgement. Clear our boundary if either request failed.
    const current = await client.request<{ data: { revert?: { messageID: string } } }>(route);
    if (current.data.revert?.messageID === messageID) {
      await client.request(route + '/revert', { method: 'DELETE' });
      throw error;
    }
    if (stage?.messageID !== messageID || current.data.revert) throw error;
    // A lost commit acknowledgement can follow a successful rewind.
    const remaining = await readOpencodeHTTPMessages(client, sessionId);
    if (remaining.some(row => row.id === messageID)) throw error;
  }
  return {
    canRewind: true, sessionStrategy: 'preserve-provider-session',
    filesChanged: files ? (stage.files ?? []).map(row => row.file) : [],
    emptied: !rows.slice(0, index).some(row => row.type === 'user'),
  };
}

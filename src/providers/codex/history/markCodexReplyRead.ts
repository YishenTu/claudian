import type { ProviderSessionBinding } from '@/core/providers/types';

import type { CodexAppServerRuntime } from '../runtime/CodexAppServerRuntime';
import type { ThreadReadResult, Turn } from '../runtime/codexAppServerTypes';
import { getCodexState } from '../types';

export async function markCodexReplyRead(
  runtime: CodexAppServerRuntime,
  binding: ProviderSessionBinding,
  turnId: string,
): Promise<void> {
  const threadId = getCodexState(binding.providerState).threadId ?? binding.sessionId;
  if (!threadId || !turnId) return;

  const lease = await runtime.acquire({ readiness: 'initialized' });
  const { transport } = lease.connection;
  try {
    const { thread, readState } = await transport.request<ThreadReadResult>('thread/read', { threadId, includeTurns: false });
    // A threadStart mark is a deliberate user action. Leave it alone.
    if (thread.id !== threadId || readState?.firstUnread?.type !== 'turn' || !readState.revision) return;

    // The first unread turn can precede the latest one. Read the revision first so any result
    // arriving during or after this check invalidates the update. Never retry a conflict.
    const { data } = await transport.request<{ data: Turn[] }>('thread/turns/list', {
      threadId, sortDirection: 'desc', limit: 1, itemsView: 'notLoaded',
    });
    if (data[0]?.id !== turnId || data[0].status !== 'completed') return;

    await transport.request('thread/readState/update', {
      threadId, expectedRevision: readState.revision, operation: { type: 'read' },
    });
  } finally {
    await lease.release();
  }
}

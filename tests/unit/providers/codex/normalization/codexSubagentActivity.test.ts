import { applyCodexSubagentActivity } from '@/providers/codex/normalization/codexSubagentActivity';

it('settles an interrupted agent as cancelled and keeps a failed one an error', () => {
  const item = { type: 'subAgentActivity' as const, id: 'item', agentThreadId: 'thread', agentPath: 'explorer' };
  expect(applyCodexSubagentActivity({ ...item, kind: 'interrupted' }).status).toBe('cancelled');
  const failed = { ...applyCodexSubagentActivity({ ...item, kind: 'started' }), status: 'error' as const };
  expect(applyCodexSubagentActivity({ ...item, kind: 'completed' }, failed).status).toBe('error');
});

it('keeps a cancelled agent cancelled when the parent later reports it completed', () => {
  const item = { type: 'subAgentActivity' as const, id: 'item', agentThreadId: 'thread', agentPath: 'explorer' };
  const cancelled = applyCodexSubagentActivity({ ...item, kind: 'interrupted' });
  expect(applyCodexSubagentActivity({ ...item, kind: 'completed' }, cancelled).status).toBe('cancelled');
  // A new invocation starts over.
  expect(applyCodexSubagentActivity({ ...item, kind: 'started' }, cancelled).status).toBe('running');
});

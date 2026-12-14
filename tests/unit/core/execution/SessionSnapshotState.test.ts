import {
  type ProviderSessionEvent,
  SessionSnapshotState,
} from '@/core/execution';

describe('SessionSnapshotState', () => {
  it('advances one revision per status change and clears invalidation on recovery', () => {
    const state = new SessionSnapshotState({
      providerId: 'claude',
      readProviderSessionId: () => 'native-1',
      sessionInstanceId: 'session-1',
    });

    expect(state.getSnapshot()).toEqual({ providerId: 'claude', providerSessionId: 'native-1', revision: 0, status: 'idle' });
    state.setStatus('executing');
    state.invalidate({ message: 'gone', reason: 'process-exited', recoverable: true });
    const invalidated = state.getSnapshot();
    state.bumpRevision();
    state.setStatus('idle');

    expect(invalidated).toMatchObject({
      invalidation: { message: 'gone', reason: 'process-exited', recoverable: true },
      revision: 2,
      status: 'invalidated',
    });
    expect(state.getSnapshot()).toEqual({ providerId: 'claude', providerSessionId: 'native-1', revision: 4, status: 'idle' });
    expect(state.getSnapshot().invalidation).toBeUndefined();
  });

  it('settles activity to idle or executing while keeping an invalidation once work ends', () => {
    const state = new SessionSnapshotState({
      providerId: 'claude',
      readProviderSessionId: () => null,
      sessionInstanceId: 'session-1',
    });
    state.setStatus('executing');
    state.settleActivity(false);
    expect(state.status).toBe('idle');

    state.invalidate({ reason: 'process-exited', recoverable: true });
    const revision = state.revision;
    state.settleActivity(false);
    expect(state.getSnapshot()).toMatchObject({ status: 'invalidated', invalidation: { reason: 'process-exited' } });
    expect(state.revision).toBe(revision + 1);

    state.settleActivity(true);
    expect(state.status).toBe('executing');
    expect(state.getSnapshot().invalidation).toBeUndefined();
  });

  it('owns nested seed and update values without adding revisions for each edit', () => {
    const seed = { cursor: { leafId: 'original' } };
    const state = new SessionSnapshotState({
      providerId: 'pi',
      providerState: seed,
      readProviderSessionId: () => null,
      sessionInstanceId: 'session-1',
    });
    const fork = { checkpoint: { sessionId: 'parent' } };
    state.setProviderStateValue('forkSource', fork);
    expect(state.revision).toBe(0);
    state.bumpRevision();
    const before = state.getSnapshot();
    seed.cursor.leafId = 'mutated';
    fork.checkpoint.sessionId = 'other';
    expect(state.getSnapshot()).toEqual(before);
    expect(before).toMatchObject({
      revision: 1,
      providerState: { cursor: { leafId: 'original' }, forkSource: { checkpoint: { sessionId: 'parent' } } },
    });
  });

  it('publishes immutable provider-state copies with recorded deletions', () => {
    const state = new SessionSnapshotState({
      providerId: 'pi',
      providerState: { cursor: { leafId: 'leaf-1' }, forkSource: { sessionId: 'source' } },
      readProviderSessionId: () => undefined,
      sessionInstanceId: 'session-1',
    });

    state.deleteProviderStateValue('forkSource');
    state.deleteProviderStateValue('stale');
    state.setProviderStateValue('stale', 'restored');
    const snapshot = state.getSnapshot();
    (state.providerState.cursor as { leafId: string }).leafId = 'leaf-2';

    expect(snapshot.providerState).toEqual({ cursor: { leafId: 'leaf-1' }, stale: 'restored' });
    expect(snapshot.providerStateDeletes).toEqual(['forkSource']);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.providerState)).toBe(true);
  });

  it('applies recorded deletions after projecting provider-owned fields', () => {
    const provider: { nativeVersion?: number } = {};
    const state = new SessionSnapshotState({
      providerId: 'opencode',
      providerState: { seeded: true },
      projectProviderState: stored => ({
        ...stored,
        ...(provider.nativeVersion ? { nativeVersion: provider.nativeVersion } : {}),
        pendingFork: 'target',
      }),
      readProviderSessionId: () => null,
      sessionInstanceId: 'session-1',
    });
    state.deleteProviderStateValue('pendingFork');
    provider.nativeVersion = 2;

    expect(state.getSnapshot().providerState).toEqual({ nativeVersion: 2, seeded: true });
  });

  it('delivers session events in increasing sequence despite failing listeners', () => {
    const state = new SessionSnapshotState({
      providerId: 'grok',
      readProviderSessionId: () => undefined,
      sessionInstanceId: 'session-1',
    });
    const received: ProviderSessionEvent[] = [];
    state.onEvent(() => {
      throw new Error('listener failure');
    });
    const unsubscribe = state.onEvent(event => received.push(event));

    state.emit({ type: 'commands_changed' });
    state.emit({ permissionMode: 'yolo', snapshot: state.getSnapshot(), type: 'permission_mode_changed' });
    unsubscribe();
    state.emit({ type: 'commands_changed' });

    expect(received.map(event => event.scope)).toEqual([1, 2].map(sequence => ({
      kind: 'session',
      sequence,
      sessionInstanceId: 'session-1',
    })));
  });
});

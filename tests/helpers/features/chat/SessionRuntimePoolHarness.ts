import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { createChatSessionRuntime } from '@/features/chat/sessions/createChatSessionRuntime';
import { SessionRuntimePool } from '@/features/chat/sessions/SessionRuntimePool';

const pools: SessionRuntimePool[] = [];

export type RuntimePoolFixtureOptions = Partial<Pick<
  ConstructorParameters<typeof SessionRuntimePool>[0],
  'onChanged' | 'onStatusChanged' | 'onSessionSettled' | 'onSessionSignal' | 'releaseHistory' | 'readNativeHistoryRevision' | 'onError' | 'retainedDetachedSessions'
>>;

/** Real session ownership for view fixtures; persistence remains their supplied application port. */
export function createSessionRuntimePool(
  getHost: () => ChatFeatureHost,
  options: RuntimePoolFixtureOptions = {},
): SessionRuntimePool {
  const pool = new SessionRuntimePool({
    createRuntime: (identity, claim) => createChatSessionRuntime(getHost(), identity, claim),
    releaseHistory: options.releaseHistory ?? (async (_id, canRelease) => canRelease()),
    retainedDetachedSessions: options.retainedDetachedSessions,
    onChanged: options.onChanged ?? (() => undefined),
    onStatusChanged: options.onStatusChanged ?? (() => undefined),
    ...(options.onSessionSettled ? { onSessionSettled: options.onSessionSettled } : {}),
    ...(options.readNativeHistoryRevision ? { readNativeHistoryRevision: options.readNativeHistoryRevision } : {}),
    ...(options.onSessionSignal ? { onSessionSignal: options.onSessionSignal } : {}),
    onError: options.onError ?? (() => undefined),
  });
  pools.push(pool);
  return pool;
}

afterEach(async () => {
  await Promise.allSettled(pools.splice(0).map(pool => pool.dispose()));
});

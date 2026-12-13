import { deferred } from '@test/helpers/async';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';

import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ProviderWorkspaceServices } from '@/core/providers/types';

async function createProviderHost() { return (await createProviderHostFixture()).host; }

describe('ProviderWorkspaceRegistry', () => {
  afterEach(async () => {
    await ProviderWorkspaceRegistry.disposeInitialized();
    ProviderWorkspaceRegistry.clear();
  });

  it('rejects a different workspace host until disposal', async () => {
    const initialize = vi.fn(async () => ({}));
    ProviderWorkspaceRegistry.register('claude', { initialize });
    const owner = await createProviderHost();
    const other = await createProviderHost();
    await ProviderWorkspaceRegistry.ensureInitialized(owner, 'claude');
    await expect(ProviderWorkspaceRegistry.ensureInitialized(other, 'claude'))
      .rejects.toThrow('workspace host');
    expect(initialize).toHaveBeenCalledTimes(1);
    await ProviderWorkspaceRegistry.disposeInitialized();
    await ProviderWorkspaceRegistry.ensureInitialized(other, 'claude');
    expect(initialize).toHaveBeenCalledTimes(2);
  });

  it('shares the published services between concurrent, warm and passive callers', async () => {
    const starting = deferred();
    const pending = deferred<ProviderWorkspaceServices>();
    const initialize = vi.fn(() => {
      starting.resolve();
      return pending.promise;
    });
    ProviderWorkspaceRegistry.register('codex', { initialize });
    const host = await createProviderHost();
    const first = ProviderWorkspaceRegistry.ensureInitialized(host, 'codex');
    const second = ProviderWorkspaceRegistry.ensureInitialized(host, 'codex');
    await starting.promise;
    expect(ProviderWorkspaceRegistry.getIfInitialized('codex')).toBeNull();

    const services = { startRuntime: vi.fn() };
    pending.resolve(services);
    await expect(first).resolves.toBe(services);
    await expect(second).resolves.toBe(services);
    expect(ProviderWorkspaceRegistry.getIfInitialized('codex')).toBe(services);
    await expect(ProviderWorkspaceRegistry.ensureInitialized(host, 'codex')).resolves.toBe(services);
    expect(initialize).toHaveBeenCalledTimes(1);
  });

  it('allows provider initialization to retry after failure', async () => {
    const initialize = vi.fn()
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValueOnce({});
    ProviderWorkspaceRegistry.register('codex', { initialize });
    const host = await createProviderHost();

    await expect(
      ProviderWorkspaceRegistry.ensureInitialized(host, 'codex'),
    ).rejects.toThrow('temporary failure');
    await expect(
      ProviderWorkspaceRegistry.ensureInitialized(host, 'codex'),
    ).resolves.toEqual({});

    expect(initialize).toHaveBeenCalledTimes(2);
    expect(ProviderWorkspaceRegistry.getIfInitialized('codex')).not.toBeNull();
  });

  it('keeps registrations available after disposing initialized services', async () => {
    const dispose = vi.fn();
    const initialize = vi.fn(async () => ({ dispose }));
    ProviderWorkspaceRegistry.register('codex', { initialize });
    const host = await createProviderHost();

    await ProviderWorkspaceRegistry.ensureInitialized(host, 'codex');
    await ProviderWorkspaceRegistry.disposeInitialized();
    await ProviderWorkspaceRegistry.ensureInitialized(host, 'codex');

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(initialize).toHaveBeenCalledTimes(2);
  });

  it.each(['throw', 'reject'])('disposes every initialized provider when one cleanup fails via %s', async failure => {
    const disposeClaude = vi.fn(() => {
      const error = new Error('cleanup failed');
      if (failure === 'throw') throw error;
      return Promise.reject(error);
    });
    const disposeCodex = vi.fn().mockResolvedValue(undefined);
    ProviderWorkspaceRegistry.register('claude', { initialize: async () => ({ dispose: disposeClaude }) });
    ProviderWorkspaceRegistry.register('codex', { initialize: async () => ({ dispose: disposeCodex }) });
    const host = await createProviderHost();
    await ProviderWorkspaceRegistry.ensureInitialized(host, 'claude');
    await ProviderWorkspaceRegistry.ensureInitialized(host, 'codex');

    await expect(ProviderWorkspaceRegistry.disposeInitialized()).resolves.toBeUndefined();

    expect(disposeClaude).toHaveBeenCalledTimes(1);
    expect(disposeCodex).toHaveBeenCalledTimes(1);
    expect(ProviderWorkspaceRegistry.getIfInitialized('claude')).toBeNull();
    expect(ProviderWorkspaceRegistry.getIfInitialized('codex')).toBeNull();
    await expect(ProviderWorkspaceRegistry.ensureInitialized(await createProviderHost(), 'codex'))
      .resolves.toEqual({ dispose: disposeCodex });
  });

  it('rejects a superseded start, disposes its late result and preserves the new owner', async () => {
    const starting = deferred();
    const pending = deferred<ProviderWorkspaceServices>();
    const dispose = vi.fn();
    ProviderWorkspaceRegistry.register('codex', { initialize: () => {
      starting.resolve();
      return pending.promise;
    } });
    const host = await createProviderHost();
    const initialization = ProviderWorkspaceRegistry.ensureInitialized(host, 'codex');
    await starting.promise;
    await ProviderWorkspaceRegistry.disposeInitialized();
    const replacement = { dispose: vi.fn() };
    ProviderWorkspaceRegistry.register('codex', { initialize: async () => replacement });
    await ProviderWorkspaceRegistry.ensureInitialized(await createProviderHost(), 'codex');

    pending.resolve({ dispose });
    await expect(initialization).rejects.toThrow('superseded');
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(ProviderWorkspaceRegistry.getIfInitialized('codex')).toBe(replacement);
    expect(replacement.dispose).not.toHaveBeenCalled();
  });

  it('runs cold provider initialization inside the execution lifecycle transition', async () => {
    const host = await createProviderHost();
    const events: string[] = [];
    host.executionLifecycleRegistry.registerTransitionHook('grok', {
      beforeTransition: () => {
        events.push('before');
      },
      afterTransition: () => {
        events.push('after');
      },
    });
    ProviderWorkspaceRegistry.register('grok', {
      initialize: vi.fn(async () => {
        events.push('initialize');
        return {};
      }),
    });

    await ProviderWorkspaceRegistry.ensureInitialized(host, 'grok');

    expect(events).toEqual(['before', 'initialize', 'after']);
    expect(host.executionLifecycleRegistry.getProviderGeneration('grok')).toBe(1);
  });

  it('rejects a nested transition started by async provider initialization', async () => {
    const host = await createProviderHost();
    const nestedMutation = vi.fn(async () => undefined);
    ProviderWorkspaceRegistry.register('grok', {
      initialize: vi.fn(async (context) => {
        await Promise.resolve();
        await context.plugin.runProviderExecutionTransition(
          ['grok'],
          nestedMutation,
          context.transitionScope,
        );
        return {};
      }),
    });

    const initialization = ProviderWorkspaceRegistry.ensureInitialized(
      host,
      'grok',
    );
    const outcome = await Promise.race([
      initialization.then(
        () => ({ kind: 'resolved' as const }),
        (error: unknown) => ({ kind: 'rejected' as const, error }),
      ),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        setTimeout(() => resolve({ kind: 'timeout' }), 100);
      }),
    ]);

    expect(outcome).toMatchObject({
      kind: 'rejected',
      error: {
        providerId: 'grok',
        retryable: true,
      },
    });
    expect(nestedMutation).not.toHaveBeenCalled();
  });
});

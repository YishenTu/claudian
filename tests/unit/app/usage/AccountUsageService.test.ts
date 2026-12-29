import { deferred } from '@test/helpers/async';

import { AccountUsageService } from '@/app/usage/AccountUsageService';
import { ProviderExecutionLifecycleRegistry } from '@/core/execution';
import type { AccountUsageReport } from '@/core/providers/AccountUsage';

const report = (name: string): AccountUsageReport => ({ kind: 'limits', groups: [{ name, limits: [] }], credits: null });

function createService() {
  const lifecycle = new ProviderExecutionLifecycleRegistry();
  const reads: Array<ReturnType<typeof deferred<AccountUsageReport>> & { signal: AbortSignal }> = [];
  const service = new AccountUsageService({
    getProviderIds: () => ['claude'],
    getReader: async () => ({
      read: signal => {
        const read = { ...deferred<AccountUsageReport>(), signal };
        reads.push(read);
        return read.promise;
      },
    }),
    executionLifecycle: lifecycle,
  });
  onTestFinished(async () => {
    for (const read of reads) read.resolve(report('late'));
    await service.dispose();
    await lifecycle.dispose();
  });
  const phase = () => service.getState('claude').phase;
  /** The name given to the report that shows. */
  const shown = () => {
    const current = service.getState('claude').snapshot?.report;
    return current?.kind === 'limits' ? current.groups[0].name : undefined;
  };
  /** The read the service starts once the provider's workspace is ready. */
  const readAt = async (index: number) => {
    await vi.waitFor(() => expect(reads.length).toBeGreaterThan(index));
    return reads[index];
  };
  return { service, lifecycle, reads, readAt, phase, shown };
}

afterEach(() => { vi.restoreAllMocks(); });

it('shares one read, then reuses its report until it is old or a refresh is forced', async () => {
  const { service, reads, readAt, phase, shown } = createService();
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  service.refresh('claude');
  service.refresh('claude', { force: true });
  (await readAt(0)).resolve(report('first'));
  await vi.waitFor(() => expect(phase()).toBe('ready'));
  expect(reads).toHaveLength(1);

  clock.mockReturnValue(now + 59_000);
  service.refresh('claude');
  expect(phase()).toBe('ready');
  clock.mockReturnValue(now + 61_000);
  service.refresh('claude');
  expect(phase()).toBe('loading');
  expect(shown()).toBe('first');
  (await readAt(1)).resolve(report('second'));
  await vi.waitFor(() => expect(shown()).toBe('second'));

  service.refresh('claude', { force: true });
  expect(phase()).toBe('loading');
});

it('keeps the last report when a later read fails, and can be retried', async () => {
  const { service, readAt, phase, shown } = createService();
  service.refresh('claude');
  (await readAt(0)).resolve(report('first'));
  await vi.waitFor(() => expect(phase()).toBe('ready'));
  service.refresh('claude', { force: true });
  (await readAt(1)).reject(new Error('offline'));
  await vi.waitFor(() => expect(phase()).toBe('failed'));
  expect(shown()).toBe('first');
  service.refresh('claude');
  expect(phase()).toBe('loading');
});

it('drops the report, and the answer of a running read, when the provider\'s runtime inputs change', async () => {
  const { service, lifecycle, readAt, phase, shown } = createService();
  service.refresh('claude');
  (await readAt(0)).resolve(report('old account'));
  await vi.waitFor(() => expect(phase()).toBe('ready'));
  await lifecycle.runTransition(['claude'], async () => undefined);
  expect(phase()).toBe('unread');

  service.refresh('claude');
  (await readAt(1)).resolve(report('second account'));
  await vi.waitFor(() => expect(phase()).toBe('ready'));
  service.refresh('claude', { force: true });
  const superseded = await readAt(2);
  expect(shown()).toBe('second account');
  await lifecycle.runTransition(['claude'], async () => undefined);
  expect(phase()).toBe('loading');
  expect(shown()).toBeUndefined();
  superseded.resolve(report('old account'));
  await vi.waitFor(() => expect(phase()).toBe('unread'));

  service.refresh('claude');
  (await readAt(3)).resolve(report('new account'));
  await vi.waitFor(() => expect(shown()).toBe('new account'));
});

it('does not keep a first read that answers while the runtime inputs are changing', async () => {
  const { service, lifecycle, readAt, phase } = createService();
  const change = deferred<void>();
  const transition = lifecycle.runTransition(['claude'], () => change.promise);
  service.refresh('claude');
  (await readAt(0)).resolve(report('old account'));
  await vi.waitFor(() => expect(phase()).not.toBe('loading'));
  change.resolve();
  await transition;
  expect(phase()).toBe('unread');
});

it('stops a running read when it is disposed', async () => {
  const { service, readAt } = createService();
  service.refresh('claude');
  const read = await readAt(0);
  const disposal = service.dispose();
  expect(read.signal.aborted).toBe(true);
  read.reject(new Error('aborted'));
  await disposal;
});

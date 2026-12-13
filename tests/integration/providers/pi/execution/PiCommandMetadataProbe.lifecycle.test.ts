import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';

import { PiCommandMetadataProbe } from '@/providers/pi/execution/PiCommandMetadataProbe';

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;

  constructor() {
    this.promise = new Promise<T>((resolve) => {
      this.resolve = resolve;
    });
  }
}

describe('PiCommandMetadataProbe', () => {
  it('rechecks availability when another transition starts as a waiter resumes', async () => {
    const { host } = await createProviderHostFixture({
      overrides: { workingDirectory: '/vault', getResolvedProviderCliPath: async () => '/configured/pi' },
    });
    const launched = new Error('Reached the native factory');
    const create = vi.fn(() => { throw launched; });
    const probe = new PiCommandMetadataProbe(host.getRuntimeHost('pi'), create);
    onTestFinished(() => probe.dispose());
    probe.beginEnvironmentTransition();
    const load = probe.load('/vault').catch(error => error);
    probe.endEnvironmentTransition();
    // The fence wakes its waiter first. Close it again before the probe can register.
    await new Promise<void>(resolve => queueMicrotask(() => { probe.beginEnvironmentTransition(); resolve(); }));
    await probe.quiesceForEnvironmentChange();
    expect(create).not.toHaveBeenCalled();
    probe.endEnvironmentTransition();
    expect(await load).toBe(launched);
    expect(create).toHaveBeenCalledOnce();
  });

  it('registers a load before a synchronously started transition quiesces', async () => {
    const cliResolution = new Deferred<string | null>();
    const createKernel = vi.fn(() => { throw new Error('Unexpected kernel creation'); });
    const { host } = await createProviderHostFixture({ overrides: { getResolvedProviderCliPath: () => cliResolution.promise } });
    const probe = new PiCommandMetadataProbe(host.getRuntimeHost('pi'), createKernel);

    const load = probe.load('/vault');
    probe.beginEnvironmentTransition();
    let quiesced = false;
    const quiescence = probe.quiesceForEnvironmentChange().then(() => {
      quiesced = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(quiesced).toBe(false);
    cliResolution.resolve('/configured/pi');
    await expect(load).rejects.toThrow();
    await quiescence;
    expect(createKernel).not.toHaveBeenCalled();

    probe.endEnvironmentTransition();
    await probe.dispose();
  });

  it('normalizes a non-Error abort reason while waiting behind a transition fence', async () => {
    const createKernel = vi.fn();
    const probe = new PiCommandMetadataProbe(
      (await createProviderHostFixture()).host.getRuntimeHost('pi'),
      createKernel,
    );
    const controller = new AbortController();
    probe.beginEnvironmentTransition();

    const load = probe.load('/vault', controller.signal);
    controller.abort('caller cancelled');

    await expect(load).rejects.toMatchObject({
      cause: 'caller cancelled',
      message: 'Pi command metadata probe aborted',
    });
    expect(createKernel).not.toHaveBeenCalled();
    await probe.dispose();
  });
});

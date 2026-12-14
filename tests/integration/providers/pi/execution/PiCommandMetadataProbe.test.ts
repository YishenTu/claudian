import { once } from 'node:events';
import { setImmediate as nextTask } from 'node:timers/promises';

import { deferred } from '@test/helpers/async';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { PiNativeProcess } from '@test/helpers/providers/pi/PiNativeProcess';
import spawn from 'cross-spawn';

import { resolveCommandDiscoveryTimeoutMs } from '@/core/providers/commands/catalogCommandDiscovery';
import { ProviderCommandDiscoveryStore } from '@/core/providers/commands/ProviderCommandDiscoveryStore';
import { PiCommandLoader } from '@/providers/pi/app/PiCommandLoader';
import { PiCommandCatalog } from '@/providers/pi/commands/PiCommandCatalog';
import { PiCommandMetadataProbe } from '@/providers/pi/execution/PiCommandMetadataProbe';

vi.mock('cross-spawn', () => ({ default: vi.fn() }));

it('loads pushed commands through the loader after the provider-owned RPC deadline', async () => {
  vi.useFakeTimers();
  const native = new PiNativeProcess({}, new Map(), () => new Promise(() => undefined));
  const { stdin, stdout } = native.child;
  vi.mocked(spawn).mockReturnValue(native.child);
  const { host: plugin } = await createProviderHostFixture({
    overrides: { workingDirectory: '/vault', getResolvedProviderCliPath: async () => '/bin/pi' },
    settings: { providerConfigs: { pi: { enabled: true } } },
  });
  const probe = new PiCommandMetadataProbe(plugin.getRuntimeHost('pi'));
  const loader = new PiCommandLoader(probe);
  const store = new ProviderCommandDiscoveryStore(signal => loader.loadCommands({
    allowIsolatedMetadataCreation: true,
    conversation: null,
    plugin,
    signal,
  }), {
    resolveTimeoutMs: () => resolveCommandDiscoveryTimeoutMs(new PiCommandCatalog().getDropdownConfig()),
  });
  try {
    const requestWritten = once(stdin, 'data');
    const load = store.load();
    const [chunk] = await requestWritten;
    expect(JSON.parse(chunk.toString())).toEqual({ id: expect.any(String), type: 'get_commands' });
    expect(spawn).toHaveBeenCalledWith('/bin/pi', ['--mode', 'rpc', '--no-session'], expect.objectContaining({ cwd: '/vault' }));
    stdout.push(JSON.stringify({
      type: 'available_commands_update',
      commands: [
        { name: 'skill:project-probe', source: 'skill' },
        { description: 'Run tests', name: 'test', source: 'runtime' },
      ],
    }) + '\n');

    await vi.advanceTimersByTimeAsync(8_000);
    expect(store.getSnapshot()).toEqual({ status: 'loading' });
    expect(native.child.exitCode).toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);

    const expected = {
      status: 'ready',
      items: [
        { content: '', description: undefined, id: 'pi:skill:skill:project-probe',
          kind: 'skill', name: 'skill:project-probe', source: 'sdk' },
        { content: '', description: 'Run tests', id: 'pi:runtime:test',
          kind: 'command', name: 'test', source: 'sdk' },
      ],
    };
    await expect(load).resolves.toEqual(expected);
    expect(store.getSnapshot()).toEqual(expected);
    expect(native.child.stdin.writableEnded).toBe(true);
    expect(native.child.exitCode).toBe(0);
    expect(stdout.listenerCount('data')).toBe(0);
  } finally {
    store.dispose();
    await probe.dispose();
    stdin.destroy();
    stdout.destroy();
    vi.mocked(spawn).mockReset();
    vi.useRealTimers();
  }
});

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
    const cliResolution = deferred<string | null>();
    const createKernel = vi.fn(() => { throw new Error('Unexpected kernel creation'); });
    const { host } = await createProviderHostFixture({ overrides: { getResolvedProviderCliPath: () => cliResolution.promise } });
    const probe = new PiCommandMetadataProbe(host.getRuntimeHost('pi'), createKernel);

    const load = probe.load('/vault');
    probe.beginEnvironmentTransition();
    let quiesced = false;
    const quiescence = probe.quiesceForEnvironmentChange().then(() => {
      quiesced = true;
    });
    // Keep CLI resolution pending across the task boundary so an early drain is observable.
    await nextTask();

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

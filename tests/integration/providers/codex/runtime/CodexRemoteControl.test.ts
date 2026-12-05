import { TEST_CODEX_CATALOG } from '@test/helpers/codexModels';
import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { CodexRuntimeHarness } from '@test/helpers/providers/codex/CodexRuntimeHarness';

import type { ProviderHost } from '@/core/providers/ProviderHost';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { codexProviderRegistration } from '@/providers/codex/registration';
import { CodexAppServerRuntime } from '@/providers/codex/runtime/CodexAppServerRuntime';
import { updateCodexProviderSettings } from '@/providers/codex/settings';

registerProviderModules([claudeProviderRegistration, codexProviderRegistration]);

const mockNative = new CodexRuntimeHarness();

vi.mock('cross-spawn', () => ({ default: vi.fn(() => mockNative.createProcess()) }));

const scoped = (host: ProviderHost): ProviderRuntimeHost => host.getRuntimeHost('codex');

type RemoteControlRuntime = CodexAppServerRuntime & {
  getRemoteControlStatus(): {
    status: string;
    serverName: string;
    installationId: string;
    environmentId: string | null;
  } | null;
  onRemoteControlStatusChanged(listener: (status: unknown) => void): () => void;
  setRemoteControlEnabled(enabled: boolean): Promise<unknown>;
  startRemoteControlPairing(options?: { manualCode?: boolean }): Promise<{
    environmentId: string;
    expiresAt: number;
    pairingCode: string;
    manualPairingCode: string | null;
  }>;
};

describe('Codex remote control runtime', () => {
  let vault: DesktopVault;
  const runtimes: CodexAppServerRuntime[] = [];
  let plugin: ProviderHost;

  beforeAll(async () => {
    vault = await DesktopVault.create();
  });

  function createRuntime(warn = vi.fn()): RemoteControlRuntime {
    const runtime = new CodexAppServerRuntime(scoped(plugin), warn) as RemoteControlRuntime;
    runtimes.push(runtime);
    return runtime;
  }

  beforeEach(async () => {
    mockNative.reset();
    mockNative.autoReconcile = true;
    plugin = (await createProviderHostFixture({
      vault,
      overrides: { getResolvedProviderCliPath: async () => '/native/codex' },
      settings: { providerConfigs: { codex: { enabled: true, discoveredModels: TEST_CODEX_CATALOG } } },
    })).host;
  });

  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map(runtime => runtime.dispose()));
  });

  afterAll(async () => {
    await vault?.dispose();
  });

  it('does not enable remote control on startup by default', async () => {
    const runtime = createRuntime();
    await runtime.start();
    const process = mockNative.processes[0];
    expect(process.requests.filter(rpc => rpc.method === 'remoteControl/enable')).toEqual([]);
    expect(runtime.getRemoteControlStatus()).toBeNull();
  });

  it('auto-enables remote control on startup when enabled in config and clears status on stop', async () => {
    await plugin.mutateSettings((settings) => {
      updateCodexProviderSettings(settings, { enableRemoteControl: true } as Record<string, unknown>);
    });
    const runtime = createRuntime();
    const observed: unknown[] = [];
    const unsubscribe = runtime.onRemoteControlStatusChanged(status => observed.push(status));

    await runtime.start();
    expect(mockNative.processes[0].requests.filter(rpc => rpc.method === 'remoteControl/enable')).toHaveLength(1);
    expect(runtime.getRemoteControlStatus()).toMatchObject({
      status: 'connected',
      serverName: 'test-server',
      environmentId: 'env-test-1',
    });
    expect(observed.at(-1)).toMatchObject({ status: 'connected' });

    await runtime.stop();
    expect(runtime.getRemoteControlStatus()).toBeNull();
    expect(observed.at(-1)).toBeNull();
    unsubscribe();
  });

  it('toggles remote control and requests pairing codes without spawning on disable when stopped', async () => {
    const runtime = createRuntime();
    await expect(runtime.setRemoteControlEnabled(false)).resolves.toBeNull();
    expect(mockNative.processes).toHaveLength(0);

    const enabledStatus = await runtime.setRemoteControlEnabled(true);
    expect(enabledStatus).toMatchObject({ status: 'connected', serverName: 'test-server' });

    const pairing = await runtime.startRemoteControlPairing({ manualCode: true });
    expect(pairing).toMatchObject({
      pairingCode: 'PAIR-TEST-CODE',
      manualPairingCode: 'ABCD-1234',
    });

    const disabledStatus = await runtime.setRemoteControlEnabled(false);
    expect(disabledStatus).toMatchObject({ status: 'disabled', environmentId: null });
  });

  it('continues startup when older Codex CLIs reject remoteControl/enable as unsupported', async () => {
    await plugin.mutateSettings((settings) => {
      updateCodexProviderSettings(settings, { enableRemoteControl: true } as Record<string, unknown>);
    });
    mockNative.requestOverride = (process, rpc) => {
      if (rpc.method !== 'remoteControl/enable') return false;
      process.respondError(rpc.id, 'Method not found', -32601);
      return true;
    };
    const warn = vi.fn();
    const runtime = createRuntime(warn);
    await expect(runtime.start()).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });
});

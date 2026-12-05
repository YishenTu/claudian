// @test-ci {"native":true}
import '@/providers';

import { DEFAULT_CLAUDIAN_SETTINGS } from '@test/helpers/defaultSettings';
import { createWSLDistroFixture } from '@test/helpers/WSLProcessFixture';

import { RuntimeSettingsCoordinator } from '@/app/settings/RuntimeSettingsCoordinator';
import { SettingsCoordinator } from '@/app/settings/SettingsCoordinator';
import { getInstallationKey } from '@/core/device/InstallationKey';
import { resolveExecutionTargetAsync } from '@/core/process/execution-target/ExecutionTargetResolver';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';

// The distro fixture is a POSIX executable standing in for wsl.exe.
it.skipIf(process.platform === 'win32').each([
  ['codex', 'UNC vault', '\\\\wsl$\\Ubuntu\\home\\linux\\vault', false],
  ['codex', 'drive vault', 'C:\\Vault', true],
  ['claude', 'UNC vault', '\\\\wsl$\\Ubuntu\\home\\linux\\vault', false],
  ['claude', 'drive vault', 'C:\\Vault', true],
] as const)('uses the effective distro for %s when committing with a %s', async (providerId, _name, vaultPath, restarts) => {
  const distros = await createWSLDistroFixture(Buffer.from('* Debian  Running  2', 'utf16le'));
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const settings = structuredClone(DEFAULT_CLAUDIAN_SETTINGS);
    const key = getInstallationKey();
    settings.providerConfigs[providerId] = { ...settings.providerConfigs[providerId],
      installationMethodsByHost: { [key]: 'wsl' }, wslDistroOverridesByHost: {},
    };
    const coordinator = new SettingsCoordinator(settings, async () => {}, () => {});
    const runtime = new RuntimeSettingsCoordinator({
      settings: coordinator, getSettings: () => coordinator.getCommittedSettings() as typeof settings, getVaultPath: () => vaultPath,
    });
    const commit = (mutation: (next: typeof settings) => void = () => {}) => runtime.commit([providerId], mutation, { failureMessage: 'failed' });
    await commit();
    // A commit re-reads the default distro, so `wsl --set-default` made outside Claudian reaches the fingerprint.
    await distros.setOutput(Buffer.from('* Fedora  Running  2', 'utf16le'));
    expect((await commit()).environmentChangedProviderIds).toEqual(restarts ? [providerId] : []);
    expect((await commit(next => {
      next.providerConfigs[providerId]!.wslDistroOverridesByHost = { [key]: 'Ubuntu' };
    })).environmentChangedProviderIds).toEqual(restarts ? [providerId] : []);
  } finally { Object.defineProperty(process, 'platform', { value: platform }); }
});

describe.skipIf(process.platform === 'win32')('deferred default-distro reconciliation', () => {
  async function deferredCodex() {
    const distros = await createWSLDistroFixture(Buffer.from('* Ubuntu  Running  2', 'utf16le'));
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    onTestFinished(() => { Object.defineProperty(process, 'platform', { value: platform }); });
    const settings = structuredClone(DEFAULT_CLAUDIAN_SETTINGS);
    settings.providerConfigs.codex = {
      ...settings.providerConfigs.codex,
      enabled: true, environmentHash: 'old', installationMethodsByHost: { [getInstallationKey()]: 'wsl' },
    };
    const codexHash = (from: typeof settings) => from.providerConfigs.codex?.environmentHash;
    // Every save and publication, as the Codex fingerprint it carried.
    const persisted: unknown[] = [];
    const published: unknown[] = [];
    const store = new SettingsCoordinator(
      settings,
      async (draft) => { persisted.push(codexHash(draft)); },
      (committed) => { published.push(codexHash(committed as typeof settings)); },
    );
    const runtime = new RuntimeSettingsCoordinator({
      settings: store, getSettings: () => store.getCommittedSettings() as typeof settings, getVaultPath: () => 'C:\\Vault',
    });
    const { deferredProviderIds } = runtime.reconcile(['codex']);
    expect(deferredProviderIds).toEqual(['codex']);
    // Resolves once the deferred pass has queued its settings transaction.
    let markQueued!: () => void;
    const queued = new Promise<void>(resolve => { markQueued = resolve; });
    const enqueue = store.mutateConditionally.bind(store);
    vi.spyOn(store, 'mutateConditionally').mockImplementation((...args) => {
      const result = enqueue(...args);
      markQueued();
      return result;
    });
    /** Holds the settings queue until the returned release runs. */
    const holdQueue = () => {
      let release!: () => void;
      const done = store.mutate(() => new Promise<void>(resolve => { release = resolve; }));
      return { release: async () => { release(); await done; } };
    };
    return { distros, store, runtime, queued, holdQueue, persisted, published, committedHash: () => codexHash(store.getCommittedSettings() as typeof settings) };
  }

  it('keeps the fingerprint of a commit that re-read the default distro while the deferred write waited', async () => {
    const { distros, runtime, queued } = await deferredCodex();
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const deferred = runtime.reconcileDeferred(['codex'], () => false);
    const commit = runtime.commit(['codex'], async () => { await released; }, { failureMessage: 'failed' });
    await queued;
    // The commit re-reads the default distro after the deferred lookup answered Ubuntu.
    await distros.setOutput(Buffer.from('* Fedora  Running  2', 'utf16le'));
    release();
    await Promise.all([commit, deferred]);

    const repeat = await runtime.commit(['codex'], () => {}, { failureMessage: 'failed' });
    expect(repeat.environmentChangedProviderIds).toEqual([]);
  });

  it('uses the distro answered after its lookup was invalidated while held', async () => {
    const { distros, runtime } = await deferredCodex();
    await distros.hold();
    const deferred = runtime.reconcileDeferred(['codex'], () => false);
    await vi.waitFor(async () => expect(await distros.invocations()).toBe(1));
    // A host-native commit re-reads WSL machine facts while the first lookup is still running.
    await runtime.commit(['claude'], () => {}, { failureMessage: 'failed' });
    await distros.setOutput(Buffer.from('* Fedora  Running  2', 'utf16le'));
    await distros.release();
    await deferred;

    const repeat = await runtime.commit(['codex'], () => {}, { failureMessage: 'failed' });
    expect(repeat.environmentChangedProviderIds).toEqual([]);
  });

  it('prefers a default distro another caller recovered over its own failed lookup', async () => {
    const { distros, runtime, holdQueue, queued } = await deferredCodex();
    await distros.fail();
    const ahead = holdQueue();
    const deferred = runtime.reconcileDeferred(['codex'], () => false);
    await queued;
    await distros.succeed();
    const target = await resolveExecutionTargetAsync({ settings: { installationMethod: 'wsl', wslDistroOverride: '' }, hostVaultPath: 'C:\\Vault' });
    expect(target.distroName).toBe('Ubuntu');
    await ahead.release();
    await deferred;

    const repeat = await runtime.commit(['codex'], () => {}, { failureMessage: 'failed' });
    expect(repeat.environmentChangedProviderIds).toEqual([]);
  });

  it('retries a lookup invalidated meanwhile outside the settings queue, and stops at unload', async () => {
    const { distros, store, runtime, queued, persisted, published, committedHash } = await deferredCodex();
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const ahead = runtime.commit(['claude'], async () => { await released; }, { failureMessage: 'failed' });
    let unloading = false;
    const deferred = runtime.reconcileDeferred(['codex'], () => unloading);
    await queued;
    await distros.hold();
    release();
    await ahead;
    await vi.waitFor(async () => expect(await distros.invocations()).toBe(2));

    // The retried lookup is pending, yet an unrelated edit is admitted and committed.
    await store.mutate(next => { next.locale = 'de'; });
    expect(store.getCommittedSettings().locale).toBe('de');
    unloading = true;
    await distros.release();
    await deferred;

    expect(committedHash()).toBe('old');
    // Only the runtime commit and the edit wrote; the invalidated pass and the unloaded retry did not.
    expect(persisted).toEqual(['old', 'old']);
    expect(published).toEqual(['old', 'old']);
  });

  it('starts no lookup after unload discards a queued pass whose lookup failed', async () => {
    const { distros, runtime, holdQueue, queued, persisted } = await deferredCodex();
    await distros.fail();
    const ahead = holdQueue();
    let unloading = false;
    const deferred = runtime.reconcileDeferred(['codex'], () => unloading);
    await queued;
    unloading = true;
    await ahead.release();
    await deferred;

    expect(persisted).toEqual(['old']);
    expect(await distros.invocations()).toBe(1);
  });

  it('writes nothing when unloading before its transaction starts', async () => {
    const { runtime, holdQueue, queued, persisted, published } = await deferredCodex();
    const ahead = holdQueue();
    let unloading = false;
    const deferred = runtime.reconcileDeferred(['codex'], () => unloading);
    await queued;
    unloading = true;
    await ahead.release();
    await deferred;

    expect(persisted).toEqual(['old']);
    expect(published).toEqual(['old']);
  });

  it('skips a provider disabled while its startup lookup was pending', async () => {
    const { distros, store, runtime, persisted } = await deferredCodex();
    await distros.hold();
    const deferred = runtime.reconcileDeferred(['codex'], () => false);
    await vi.waitFor(async () => expect(await distros.invocations()).toBe(1));
    await store.mutate(next => { expect(ProviderSettingsCoordinator.applyProviderEnablement(next, 'codex', false)).toBe(true); });
    await distros.release();
    await deferred;

    expect(store.getCommittedSettings().providerConfigs.codex?.enabled).toBe(false);
    expect(persisted).toEqual(['old']);
  });
});

import { SettingsCoordinator } from '@/app/settings/SettingsCoordinator';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import type { ProviderId } from '@/core/providers/types';
import type { ClaudianSettings } from '@/core/types';

export interface ProviderHostFixtureOptions {
  /** Overrides application defaults; the fixture owns the resulting mutable document. */
  settings?: Partial<ClaudianSettings>;
  /** Reuse a caller-owned vault; only a vault created by this fixture is removed by dispose. */
  vault?: import('@test/helpers/core/DesktopVault').DesktopVault;
  app?: import('obsidian').App;
  /** A fault/observation hook before the real settings write. */
  beforePersist?: (settings: ClaudianSettings) => void | Promise<void>;
  /** Runs after durable commit with the real coordinator's publication-error semantics. */
  afterPublish?: (settings: Readonly<ClaudianSettings>, previous: Readonly<ClaudianSettings>) => void | Promise<void>;
  /** Replace a host capability for a test-specific external response or fault. */
  overrides?: Partial<ProviderHost>;
}

/**
 * Complete provider host over the real settings, environment, lifecycle and storage owners.
 * Native CLI lookup defaults to unavailable; inject that external result through overrides.
 * The endpoint binds only when used. dispose is idempotent and also runs at test completion.
 */
export async function createProviderHostFixture(options: ProviderHostFixtureOptions = {}) {
  const [
    { DesktopVault }, { DEFAULT_CLAUDIAN_SETTINGS }, { ClaudianSettingsStorage },
    { ClaudianProviderHost }, { ProviderExecutionLifecycleRegistry }, { LoopbackSessionToolServer },
    { getInstallationKey }, { EnvironmentSettingsService }, { RuntimeSettingsCoordinator },
    { ProviderRegistry }, { ProviderSettingsCoordinator }, { InboxFiles }, { MailboxFile }, { openRepeatingTasks }, { getVaultPath },
  ] = await Promise.all([
    import('@test/helpers/core/DesktopVault'), import('@test/helpers/defaultSettings'),
    import('@/app/settings/ClaudianSettingsStorage'), import('@/composition/ClaudianProviderHost'),
    import('@/core/execution'), import('@/core/session-tools/LoopbackSessionToolServer'),
    import('@/core/device/InstallationKey'), import('@/app/settings/EnvironmentSettingsService'),
    import('@/app/settings/RuntimeSettingsCoordinator'), import('@/core/providers/ProviderRegistry'),
    import('@/core/providers/ProviderSettingsCoordinator'), import('@/core/messaging/InboxFiles'), import('@/core/messaging/MailboxFile'),
    import('@/core/messaging/RepeatingTask'), import('@/utils/path'),
  ]);
  const vault = options.vault ?? await DesktopVault.create();
  const settings = Object.assign(structuredClone(DEFAULT_CLAUDIAN_SETTINGS), options.settings);
  const settingsStorage = new ClaudianSettingsStorage(vault.files, DEFAULT_CLAUDIAN_SETTINGS);
  const coordinator = new SettingsCoordinator(settings, async draft => {
    await options.beforePersist?.(draft);
    await settingsStorage.save(draft);
  }, options.afterPublish);
  const lifecycle = new ProviderExecutionLifecycleRegistry();
  const endpoint = new LoopbackSessionToolServer();
  const storage = {
    installationKey: getInstallationKey(), getAdapter: () => vault.files,
    inbox: new InboxFiles(vault.files, getInstallationKey()),
    mailbox: new MailboxFile(getVaultPath(vault.app), getInstallationKey()),
    repeatingTasks: openRepeatingTasks(getVaultPath(vault.app), getInstallationKey()),
  };
  const notifications: ProviderId[] = [];
  let environmentService: InstanceType<typeof EnvironmentSettingsService> | undefined;
  function environment() {
    if (environmentService) return environmentService;
    const runtimeSettings = new RuntimeSettingsCoordinator({
      settings: coordinator, getSettings: () => settings,
    });
    environmentService = new EnvironmentSettingsService({
      getSettings: () => settings, runtimeSettings, executionLifecycle: lifecycle,
      providers: ProviderRegistry, providerSettings: ProviderSettingsCoordinator,
      onEnvironmentApplied: async ids => { notifications.push(...ids); },
    });
    return environmentService;
  }
  const host: ProviderHost = new ClaudianProviderHost({
    app: options.app ?? vault.app, settings: coordinator, executionLifecycleRegistry: lifecycle,
    storage, sessionToolEndpoint: endpoint,
    environment: {
      getEnvironmentVariablesForScope: scope => environment().getEnvironmentVariablesForScope(scope),
      applyEnvironmentVariables: (scope, value) => environment().applyEnvironmentVariables(scope, value),
      applyEnvironmentVariablesBatch: updates => environment().applyEnvironmentVariablesBatch(updates),
      applyProviderRuntimeSettings: (ids, mutation, applied) => environment().applyProviderRuntimeSettings(ids, mutation, applied),
    },
    notifyProviderChatOptionsChanged: async id => { notifications.push(id); },
  });
  Object.defineProperties(host, Object.getOwnPropertyDescriptors({
    getResolvedProviderCliPath: async () => null,
    ...options.overrides,
  } satisfies Partial<ProviderHost>));
  let disposal: Promise<void> | undefined;
  function dispose(): Promise<void> {
    disposal ??= (async () => {
      try { await lifecycle.dispose(); }
      finally {
        await coordinator.mutateConditionally(() => false);
        try { await endpoint.close(); }
        finally { if (!options.vault) await vault.dispose(); }
      }
    })();
    return disposal;
  }
  onTestFinished(dispose);
  return {
    host, settings, coordinator, lifecycle, vault, settingsStorage, storage, notifications,
    getActiveEnvironmentVariables: (id?: string) => environment().getActiveEnvironmentVariables(id),
    dispose,
  };
}

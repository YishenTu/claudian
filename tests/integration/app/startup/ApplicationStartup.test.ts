import { TEST_CODEX_CATALOG, TEST_CODEX_MODEL } from '@test/helpers/codexModels';
import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { DEFAULT_CLAUDIAN_SETTINGS } from '@test/helpers/defaultSettings';
import { createObsidianPlugin } from '@test/helpers/ObsidianSettingsHost';
import { RUNTIME_INPUT_FINGERPRINT_PATTERN } from '@test/helpers/runtimeInputFingerprint';
import { createWSLDistroFixture } from '@test/helpers/WSLProcessFixture';
import { App } from 'obsidian';

import { SettingsCoordinator } from '@/app/settings/SettingsCoordinator';
import { type ApplicationDomains, startApplication } from '@/app/startup/ApplicationStartup';
import { getInstallationKey } from '@/core/device/InstallationKey';
import { resolveExecutionTarget } from '@/core/process/execution-target/ExecutionTargetResolver';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { ClaudianSettings } from '@/core/types';
import * as sdkSession from '@/providers/claude/history/ClaudeHistoryStore';
import { getClaudeProviderSettings } from '@/providers/claude/settings';
import { getCodexProviderSettings } from '@/providers/codex/settings';

// Provider history readers touch the filesystem through Node's fs.
vi.mock('fs');

import '@/providers';




describe('startApplication', () => {
  let mockApp: ReturnType<typeof createApp>;
  let plugin: ReturnType<typeof createPlugin>;
  function createPlugin() {
    const plugin = createObsidianPlugin(mockApp);
    return Object.assign(plugin, { loadData: vi.fn<() => Promise<unknown>>().mockResolvedValue({}), saveData: vi.fn<(data: unknown) => Promise<void>>().mockResolvedValue(undefined) });
  }
  const disposals: Array<() => Promise<void>> = [];

  function createApp() {
    const app = new App();
    return Object.assign(app, {
      vault: Object.assign(app.vault, {
        adapter: Object.assign(app.vault.adapter, {
          basePath: '/test/vault',
          exists: vi.fn<import('obsidian').DataAdapter['exists']>().mockResolvedValue(false),
          read: vi.fn<import('obsidian').DataAdapter['read']>().mockResolvedValue(''),
          write: vi.fn<import('obsidian').DataAdapter['write']>().mockResolvedValue(undefined),
          remove: vi.fn<import('obsidian').DataAdapter['remove']>().mockResolvedValue(undefined),
          mkdir: vi.fn<import('obsidian').DataAdapter['mkdir']>().mockResolvedValue(undefined),
          list: vi.fn<import('obsidian').DataAdapter['list']>().mockResolvedValue({ files: [], folders: [] }),
          stat: vi.fn<import('obsidian').DataAdapter['stat']>().mockResolvedValue(null),
          rename: vi.fn<import('obsidian').DataAdapter['rename']>().mockResolvedValue(undefined),
        }),
      }),
      workspace: Object.assign(app.workspace, {
        layoutReady: true,
        onLayoutReady: vi.fn((callback: () => void) => callback()),
      }),
    });
  }

  async function loadApplication(
    overrides: {
      providers?: typeof ProviderRegistry;
      onAllMetadataLoaded?: () => void;
      publishCommittedSettings?: (settings: Readonly<ClaudianSettings>) => void;
    } = {},
  ): Promise<ApplicationDomains> {
    const domains = await startApplication({
      plugin,
      defaultSettings: DEFAULT_CLAUDIAN_SETTINGS,
      providers: overrides.providers ?? ProviderRegistry,
      providerSettings: ProviderSettingsCoordinator,
      isUnloading: () => false,
      publishCommittedSettings: async settings => overrides.publishCommittedSettings?.(settings),
      onConversationDeleted: async () => undefined,
      onConversationListChanged: () => undefined,
      onAllMetadataLoaded: overrides.onAllMetadataLoaded ?? (() => undefined),
      ensureProviderWorkspace: async () => undefined,
      getSessionArchive: async () => null,
    });
    disposals.push(async () => {
      await domains.sessionMetadata.dispose();
      await domains.nativeSessionArchives.dispose();
      await domains.projects?.dispose();
    });
    return domains;
  }

  /** Starts the application and runs the deferred background metadata scan to completion. */
  async function loadApplicationWithMetadata(): Promise<ApplicationDomains> {
    let markLoaded!: () => void;
    const loaded = new Promise<void>(resolve => { markLoaded = resolve; });
    const domains = await loadApplication({ onAllMetadataLoaded: markLoaded });
    domains.sessionMetadata.scheduleRemainingLoad();
    await loaded;
    return domains;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.spyOn(sdkSession, 'locateSDKSession').mockImplementation(async (_vaultPath, sessionId) => ({
      availability: 'available',
      sessionPath: `/test/claude-project/${sessionId}.jsonl`,
    }));
    vi.spyOn(sdkSession, 'locateSDKSessions').mockImplementation(async (_vaultPath, sessionIds) => new Map(
      sessionIds.map(sessionId => [sessionId, {
        availability: 'available' as const,
        sessionPath: `/test/claude-project/${sessionId}.jsonl`,
      }]),
    ));
    mockApp = createApp();
    plugin = createPlugin();
  });

  afterEach(async () => {
    await Promise.allSettled(disposals.splice(0).map(dispose => dispose()));
  });

  describe('settings', () => {
    it('should merge saved data with defaults', async () => {
      // Mock claudian-settings.json exists with custom values (Claudian-specific settings)
      mockApp.vault.adapter.exists.mockImplementation(async (path: string) => {
        return path === '.claudian/claudian-settings.json';
      });
      mockApp.vault.adapter.read.mockImplementation(async (path: string) => {
        if (path === '.claudian/claudian-settings.json') {
          return JSON.stringify({
            userName: 'TestUser',
          });
        }
        return '';
      });

      const domains = await loadApplication();

      expect(domains.settings.getCommittedSettings().userName).toBe('TestUser');
      expect(domains.settings.getCommittedSettings().hiddenCommands).toEqual(DEFAULT_CLAUDIAN_SETTINGS.hiddenCommands);
    });

    it('should use defaults when no saved data', async () => {
      // No settings file exists
      mockApp.vault.adapter.exists.mockResolvedValue(false);
      plugin.loadData.mockResolvedValue(null);

      const domains = await loadApplication();

      // Compare persisted values; provider discovery may attach transient symbol metadata.
      expect(JSON.parse(JSON.stringify(domains.settings.getCommittedSettings()))).toEqual(DEFAULT_CLAUDIAN_SETTINGS);
    });

    it('should use defaults when loadData returns empty object', async () => {
      // No settings file exists
      mockApp.vault.adapter.exists.mockResolvedValue(false);
      plugin.loadData.mockResolvedValue({});

      const domains = await loadApplication();

      // Compare persisted values; provider discovery may attach transient symbol metadata.
      expect(JSON.parse(JSON.stringify(domains.settings.getCommittedSettings()))).toEqual(DEFAULT_CLAUDIAN_SETTINGS);
    });

    it('preserves the saved model while applying environment configuration', async () => {
      // Mock claudian-settings.json with environment variables
      mockApp.vault.adapter.exists.mockImplementation(async (path: string) => {
        return path === '.claudian/claudian-settings.json';
      });
      mockApp.vault.adapter.read.mockImplementation(async (path: string) => {
        if (path === '.claudian/claudian-settings.json') {
          return JSON.stringify({
            providerConfigs: { claude: { environmentVariables: 'ANTHROPIC_MODEL=custom-model' } },
            lastEnvHash: '',
          });
        }
        return '';
      });

      const saveSpy = vi.spyOn(SettingsCoordinator.prototype, 'persistCurrent');
      const domains = await loadApplication();

      expect(domains.settings.getCommittedSettings().model).toBe(DEFAULT_CLAUDIAN_SETTINGS.model);
      expect(saveSpy).toHaveBeenCalled();
    });

    function loadSettingsFile(settingsFile: Record<string, unknown>): void {
      mockApp.vault.adapter.exists.mockImplementation(async (path: string) => path === '.claudian/claudian-settings.json');
      mockApp.vault.adapter.read.mockImplementation(async (path: string) => (
        path === '.claudian/claudian-settings.json' ? JSON.stringify(settingsFile) : ''
      ));
    }

    function lastWrittenSettings(): Record<string, unknown> | undefined {
      return mockApp.vault.adapter.write.mock.calls
        .filter(([path]) => path === '.claudian/claudian-settings.json')
        .map(([, content]) => JSON.parse(content) as Record<string, unknown>)
        .at(-1);
    }

    // A stale top-level mode must not reach the saved preference through any startup step that saves.
    it.each([
      {
        name: 'a malformed Claude mode while applying environment configuration',
        settingsFile: {
          settingsProvider: 'claude', permissionMode: 'yolo', savedProviderPermissionMode: { claude: false },
          providerConfigs: { claude: { environmentHash: 'old-hash', environmentVariables: 'ANTHROPIC_MODEL=custom-model' } },
        },
        providerId: 'claude', expected: 'manual',
      },
      {
        name: 'a saved Codex mode while qualifying the model ID',
        settingsFile: {
          settingsProvider: 'codex', model: TEST_CODEX_MODEL, permissionMode: 'yolo', savedProviderPermissionMode: { codex: 'normal' },
          providerConfigs: { codex: { enabled: true, discoveredModels: TEST_CODEX_CATALOG } },
        },
        providerId: 'codex', expected: 'normal',
      },
      {
        name: 'a malformed Codex mode while qualifying the model ID',
        settingsFile: {
          settingsProvider: 'codex', model: TEST_CODEX_MODEL, permissionMode: 'yolo', savedProviderPermissionMode: { codex: false },
          providerConfigs: { codex: { enabled: true, discoveredModels: TEST_CODEX_CATALOG } },
        },
        providerId: 'codex', expected: 'normal',
      },
    ])('keeps $name instead of a stale YOLO', async ({ settingsFile, providerId, expected }) => {
      loadSettingsFile(settingsFile);

      const domains = await loadApplication();

      expect(domains.settings.getCommittedSettings().permissionMode).toBe(expected);
      // The step under test changed settings, so startup saved the settings document.
      expect(lastWrittenSettings()).toMatchObject({
        permissionMode: expected,
        savedProviderPermissionMode: { [providerId]: expected },
      });
    });
  });

  describe('runtime reconciliation', () => {
    function loadSettingsFile(settingsFile: Record<string, unknown>): void {
      mockApp.vault.adapter.exists.mockImplementation(async (path: string) => path === '.claudian/claudian-settings.json');
      mockApp.vault.adapter.read.mockImplementation(async (path: string) => (
        path === '.claudian/claudian-settings.json' ? JSON.stringify(settingsFile) : ''
      ));
    }

    function onWindows(): void {
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      onTestFinished(() => { Object.defineProperty(process, 'platform', platform); });
    }

    // The distro fixture is a POSIX executable standing in for wsl.exe.
    it.skipIf(process.platform === 'win32')('settles a default-distro WSL fingerprint after startup without waiting for wsl.exe', async () => {
      const distros = await createWSLDistroFixture(Buffer.from('* Ubuntu  Running  2', 'utf16le'));
      await distros.hold();
      onWindows();
      const key = getInstallationKey();
      loadSettingsFile({ providerConfigs: {
        codex: { enabled: true, environmentHash: 'old-hash', installationMethodsByHost: { [key]: 'wsl' } },
        // An explicit distro needs no lookup, so this later provider is reconciled during startup.
        claude: { environmentHash: 'old-hash', installationMethodsByHost: { [key]: 'wsl' }, wslDistroOverridesByHost: { [key]: 'Ubuntu' } },
      } });
      let settled!: () => void;
      const published = new Promise<void>(resolve => { settled = resolve; });

      const domains = await loadApplication({ publishCommittedSettings: (committed) => {
        if (getCodexProviderSettings(committed).environmentHash !== 'old-hash') settled();
      } });

      // Startup returned while the list command was still held, so it did not wait for the distro.
      expect(getCodexProviderSettings(domains.settings.getCommittedSettings()).environmentHash).toBe('old-hash');
      expect(getClaudeProviderSettings(domains.settings.getCommittedSettings()).environmentHash).not.toBe('old-hash');
      // The pending lookup does not hold the settings queue: other writes commit meanwhile.
      await domains.settings.mutate(next => { next.userName = 'During lookup'; });
      expect(domains.settings.getCommittedSettings().userName).toBe('During lookup');
      expect(domains.deferredReconciliation).not.toBeNull();
      await distros.release();
      // Startup exposes the reconciliation it deferred; it settles once the deferred fingerprint is committed.
      await domains.deferredReconciliation;
      const settledHash = getCodexProviderSettings(domains.settings.getCommittedSettings()).environmentHash;
      await published;
      expect(settledHash).not.toBe('old-hash');
      expect(lastWrittenCodexHash()).toBe(settledHash);
      // Synchronous target resolution after it (e.g. model metadata migration) reads the cached distro, not wsl.exe.
      expect(resolveExecutionTarget({
        settings: getCodexProviderSettings(domains.settings.getCommittedSettings()), hostVaultPath: '/test/vault',
      })).toMatchObject({ method: 'wsl', distroName: 'Ubuntu' });
      expect(await distros.invocations()).toBe(1);
    });

    it('leaves a disabled provider fingerprint to the reconciliation after it is enabled', async () => {
      loadSettingsFile({ providerConfigs: {
        codex: { enabled: false, environmentHash: 'old-hash', environmentVariables: 'OPENAI_BASE_URL=https://api.example.com' },
        claude: { environmentHash: 'old-hash', environmentVariables: 'ANTHROPIC_BASE_URL=https://api.example.com' },
      } });

      const domains = await loadApplication();

      const committed = domains.settings.getCommittedSettings();
      expect(getCodexProviderSettings(committed).environmentHash).toBe('old-hash');
      // The same startup reconciled the enabled provider whose inputs changed.
      expect(getClaudeProviderSettings(committed).environmentHash).not.toBe('old-hash');
    });

    it.skipIf(process.platform === 'win32')('settles every provider on the implicit default distro with one lookup after startup', async () => {
      const distros = await createWSLDistroFixture(Buffer.from('* Ubuntu  Running  2', 'utf16le'));
      await distros.hold();
      onWindows();
      const providerIds = ProviderRegistry.getRegisteredProviderIds();
      expect(providerIds).toHaveLength(7);
      loadSettingsFile({ providerConfigs: Object.fromEntries(providerIds.map(providerId => [providerId, {
        enabled: true, environmentHash: 'old-hash', installationMethodsByHost: { [getInstallationKey()]: 'wsl' },
      }])) });
      const hashOf = (settings: ClaudianSettings, providerId: string) => settings.providerConfigs[providerId]?.environmentHash;
      let settled!: () => void;
      const published = new Promise<void>(resolve => { settled = resolve; });

      const domains = await loadApplication({ publishCommittedSettings: (committed) => {
        if (providerIds.every(providerId => hashOf(committed, providerId) !== 'old-hash')) settled();
      } });

      expect(providerIds.filter(providerId => hashOf(domains.settings.getCommittedSettings(), providerId) !== 'old-hash')).toEqual([]);
      await distros.release();
      await published;
      expect(await distros.invocations()).toBe(1);
      // The deferred fingerprints are the ones a commit computes with the discovered distro.
      const next = await domains.runtimeSettings.commit(providerIds, () => {}, { failureMessage: 'failed' });
      expect(next.environmentChangedProviderIds).toEqual([]);
    });

    function lastWrittenCodexHash(): unknown {
      const written = mockApp.vault.adapter.write.mock.calls
        .filter(([path]) => path === '.claudian/claudian-settings.json')
        .map(([, content]) => JSON.parse(content) as { providerConfigs?: { codex?: { environmentHash?: unknown } } })
        .at(-1);
      return written?.providerConfigs?.codex?.environmentHash;
    }
  });

  describe('session metadata', () => {
    it('keeps persisted Codex sessions when startup records a new runtime fingerprint', async () => {
      const timestamp = Date.now();
      const metadataPath = '.claudian/sessions/conv-codex-legacy.meta.json';
      const sessionMetadata = {
        id: 'conv-codex-legacy',
        providerId: 'codex',
        title: 'Legacy Codex Chat',
        createdAt: timestamp,
        lastActivityAt: timestamp,
        sessionId: 'codex-thread-123',
        selectedModel: 'openai-codex/gpt-5',
        providerState: {
          threadId: 'codex-thread-123',
          sessionFilePath: 'C:\\Users\\tester\\.codex\\sessions\\codex-thread-123.jsonl',
        },
      };

      mockApp.vault.adapter.exists.mockImplementation(async (path: string) => (
        path === '.claudian/claudian-settings.json'
        || path === '.claudian/sessions'
        || path === metadataPath
      ));
      mockApp.vault.adapter.list.mockImplementation(async (path: string) => (
        path === '.claudian/sessions'
          ? { files: [metadataPath], folders: [] }
          : { files: [], folders: [] }
      ));
      mockApp.vault.adapter.read.mockImplementation(async (path: string) => {
        if (path === '.claudian/claudian-settings.json') {
          return JSON.stringify({
            providerConfigs: {
              codex: {
                cliPathsByHost: { [getInstallationKey()]: 'C:\\Users\\tester\\codex.exe' },
                enabled: true,
                environmentHash: '',
                environmentVariables: '',
              },
            },
          });
        }
        if (path === metadataPath) {
          return JSON.stringify(sessionMetadata);
        }
        return '';
      });

      const domains = await loadApplicationWithMetadata();

      expect(domains.conversations.getConversationMetadata(sessionMetadata.id)).toMatchObject({
        sessionId: sessionMetadata.sessionId,
        providerState: sessionMetadata.providerState,
      });
      expect(getCodexProviderSettings(domains.settings.getCommittedSettings()).environmentHash).toMatch(RUNTIME_INPUT_FINGERPRINT_PATTERN);
      expect(mockApp.vault.adapter.write).not.toHaveBeenCalledWith(
        metadataPath,
        expect.any(String),
      );
    });

    it('should preserve Claude metadata during startup when local native history is missing', async () => {
      const timestamp = Date.now();
      const sessionMeta = JSON.stringify({
        id: 'conv-stale-1',
        providerId: 'claude',
        title: 'Stale Chat',
        createdAt: timestamp,
        lastActivityAt: timestamp,
        sessionId: 'missing-session',
      });

      mockApp.vault.adapter.exists.mockImplementation(async (path: string) => {
        return path === '.claudian/claudian-settings.json'
          || path === '.claudian/sessions'
          || path === '.claudian/sessions/conv-stale-1.meta.json';
      });
      mockApp.vault.adapter.list.mockImplementation(async (path: string) => {
        if (path === '.claudian/sessions') {
          return { files: ['.claudian/sessions/conv-stale-1.meta.json'], folders: [] };
        }
        return { files: [], folders: [] };
      });
      mockApp.vault.adapter.read.mockImplementation(async (path: string) => {
        if (path === '.claudian/sessions/conv-stale-1.meta.json') {
          return sessionMeta;
        }
        if (path === '.claudian/claudian-settings.json') {
          return JSON.stringify({});
        }
        return '';
      });

      const domains = await loadApplicationWithMetadata();

      expect(domains.conversations.getConversationList()).toHaveLength(1);
      expect(mockApp.vault.adapter.remove).not.toHaveBeenCalledWith(
        '.claudian/sessions/conv-stale-1.meta.json',
      );
    });

    it('should load saved conversations from metadata files', async () => {
      const timestamp = Date.now();
      const sessionMeta = JSON.stringify({
        id: 'conv-saved-1',
        title: 'Saved Chat',
        createdAt: timestamp,
        lastActivityAt: timestamp,
        sessionId: 'saved-session',
      });

      // Mock files exist
      mockApp.vault.adapter.exists.mockImplementation(async (path: string) => {
        // Session files
        if (path === '.claudian/sessions' || path === '.claudian/sessions/conv-saved-1.meta.json') {
          return true;
        }
        // claudian-settings.json exists
        if (path === '.claudian/claudian-settings.json') {
          return true;
        }
        return false;
      });
      mockApp.vault.adapter.list.mockImplementation(async (path: string) => {
        if (path === '.claudian/sessions') {
          return { files: ['.claudian/sessions/conv-saved-1.meta.json'], folders: [] };
        }
        return { files: [], folders: [] };
      });
      mockApp.vault.adapter.read.mockImplementation(async (path: string) => {
        if (path === '.claudian/sessions/conv-saved-1.meta.json') {
          return sessionMeta;
        }
        if (path === '.claudian/claudian-settings.json') {
          return JSON.stringify({});
        }
        return '';
      });

      // data.json is minimal (no state - already migrated)
      plugin.loadData.mockResolvedValue({});

      const domains = await loadApplicationWithMetadata();

      const loaded = await domains.conversations.getConversationById('conv-saved-1');
      expect(loaded?.id).toBe('conv-saved-1');
      expect(loaded?.title).toBe('Saved Chat');
    });

    it('keeps session IDs when the provider base URL changes', async () => {
      const timestamp = Date.now();
      const sessionMeta = JSON.stringify({
        id: 'conv-saved-1',
        title: 'Saved Chat',
        createdAt: timestamp,
        lastActivityAt: timestamp,
        sessionId: 'saved-session',
      });

      mockApp.vault.adapter.exists.mockImplementation(async (path: string) => {
        return path === '.claudian/claudian-settings.json' ||
          path === '.claudian/sessions' ||
          path === '.claudian/sessions/conv-saved-1.meta.json';
      });
      mockApp.vault.adapter.list.mockImplementation(async (path: string) => {
        if (path === '.claudian/sessions') {
          return { files: ['.claudian/sessions/conv-saved-1.meta.json'], folders: [] };
        }
        return { files: [], folders: [] };
      });
      mockApp.vault.adapter.read.mockImplementation(async (path: string) => {
        if (path === '.claudian/claudian-settings.json') {
          // All these fields are now in claudian-settings.json
          return JSON.stringify({
            providerConfigs: { claude: { environmentHash: 'old-hash', environmentVariables: 'ANTHROPIC_BASE_URL=https://api.example.com' } },
          });
        }
        if (path === '.claudian/sessions/conv-saved-1.meta.json') {
          return sessionMeta;
        }
        return '';
      });

      // data.json is minimal (already migrated)
      plugin.loadData.mockResolvedValue({});

      const domains = await loadApplicationWithMetadata();

      const loaded = await domains.conversations.getConversationById('conv-saved-1');
      // The changed environment reached reconciliation and replaced the runtime fingerprint.
      expect(getClaudeProviderSettings(domains.settings.getCommittedSettings()).environmentHash).not.toBe('old-hash');
      expect(loaded?.sessionId).toBe('saved-session');
      expect(mockApp.vault.adapter.write).not.toHaveBeenCalledWith(
        '.claudian/sessions/conv-saved-1.meta.json',
        expect.any(String),
      );
    });

    it('should ignore legacy activeConversationId when no sessions exist', async () => {
      // No sessions exist
      mockApp.vault.adapter.exists.mockResolvedValue(false);
      mockApp.vault.adapter.list.mockResolvedValue({ files: [], folders: [] });

      plugin.loadData.mockResolvedValue({
        activeConversationId: 'non-existent',
        migrationVersion: 2,
      });

      const domains = await loadApplicationWithMetadata();

      expect(domains.conversations.getConversationList()).toHaveLength(0);
    });

    it('should load messages from previousProviderSessionIds when present', async () => {
      const timestamp = Date.now();

      // Setup conversation with previousProviderSessionIds
      const sessionMeta = JSON.stringify({
        type: 'meta',
        id: 'conv-multi-session',
        title: 'Multi Session Chat',
        createdAt: timestamp,
        lastActivityAt: timestamp,
        providerState: {
          providerSessionId: 'session-B',
          previousProviderSessionIds: ['session-A'],
        },
      });

      mockApp.vault.adapter.exists.mockImplementation(async (path: string) => {
        return path === '.claudian/claudian-settings.json' ||
          path === '.claudian/sessions' ||
          path === '.claudian/sessions/conv-multi-session.meta.json';
      });
      mockApp.vault.adapter.list.mockImplementation(async (path: string) => {
        if (path === '.claudian/sessions') {
          return { files: ['.claudian/sessions/conv-multi-session.meta.json'], folders: [] };
        }
        return { files: [], folders: [] };
      });
      mockApp.vault.adapter.read.mockImplementation(async (path: string) => {
        if (path === '.claudian/sessions/conv-multi-session.meta.json') {
          return sessionMeta;
        }
        if (path === '.claudian/claudian-settings.json') {
          return JSON.stringify({});
        }
        return '';
      });

      plugin.loadData.mockResolvedValue({});

      const domains = await loadApplicationWithMetadata();

      const loaded = await domains.conversations.getConversationById('conv-multi-session');
      expect((loaded?.providerState)?.previousProviderSessionIds).toEqual(['session-A']);
      expect((loaded?.providerState)?.providerSessionId).toBe('session-B');
    });
  });
  describe('projects', () => {
    it('loads project records before startup completes and keeps member metadata, preserving unparsable files', async () => {
      const timestamp = Date.now();
      const vault = await DesktopVault.create();
      disposals.push(() => vault.dispose());
      await vault.write('.claudian/projects/project-a.json', JSON.stringify({
        id: 'project-a', name: 'Launch', instructions: 'Ship.', memoryPath: '.claudian/projects/launch-project.md',
        isPinned: true, createdAt: timestamp,
      }));
      await vault.write('.claudian/projects/broken.json', '{"id": "broken"');
      await vault.write('.claudian/sessions/conv-member.meta.json', JSON.stringify({
        id: 'conv-member', title: 'Member', createdAt: timestamp, lastActivityAt: timestamp,
        sessionId: null, projectId: 'project-a',
      }));
      plugin.app.vault = vault.app.vault;
      const projectFiles = async () => new Map([...await vault.snapshot()].filter(([path]) => (
        path.startsWith('.claudian/projects/')
      )));
      const projectsBefore = await projectFiles();

      let markLoaded!: () => void;
      const metadataLoaded = new Promise<void>(resolve => { markLoaded = resolve; });
      const domains = await loadApplication({ onAllMetadataLoaded: markLoaded });

      expect(domains.projects.list()).toEqual([expect.objectContaining({ id: 'project-a', name: 'Launch' })]);
      domains.sessionMetadata.scheduleRemainingLoad();
      await metadataLoaded;
      expect(domains.conversations.getConversationList()).toEqual([
        expect.objectContaining({ id: 'conv-member', projectId: 'project-a' }),
      ]);
      expect(await projectFiles()).toEqual(projectsBefore);
    });
  });
});

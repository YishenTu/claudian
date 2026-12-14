/** @vitest-environment jsdom */
import '@/providers';

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';

import { deferred } from '@test/helpers/async';
import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { DEFAULT_CLAUDIAN_SETTINGS as DEFAULT_SETTINGS } from '@test/helpers/defaultSettings';
import { ControlledIntersectionObserver, resetIntersectionObservers, triggerIntersection } from '@test/helpers/dom/IntersectionObserver';
import { FakeSideBackend } from '@test/helpers/features/chat/SideChatSessionHarness';
import { renderFencesAsHost } from '@test/helpers/obsidianFenceRendering';
import { grokEnvironmentHash, writeGrokCatalog } from '@test/helpers/providers/grokSettings';
import { RUNTIME_INPUT_FINGERPRINT_PATTERN } from '@test/helpers/runtimeInputFingerprint';
import { testClock } from '@test/helpers/testClock';
import { createWSLDistroFixture } from '@test/helpers/WSLProcessFixture';
import { within } from '@testing-library/dom';
import { statSync } from 'fs';
import { App, Component, Events, MarkdownRenderer, Notice, type PluginManifest, TFile, TFolder, WorkspaceLeaf } from 'obsidian';

import type { ConversationRepository } from '@/app/conversations/ConversationRepository';
import { ProjectStore } from '@/app/projects/ProjectStore';
import { PinnedLinkedContentPathCoordinator } from '@/app/settings/PinnedLinkedContentPathCoordinator';
import * as metadataMigration from '@/app/settings/SelectedModelMetadataMigration';
import { ConversationPersistenceStore } from '@/app/storage/ConversationPersistenceStore';
import type { SessionMetadataReadResult } from '@/app/storage/SessionStorage';
import { SessionStorage } from '@/app/storage/SessionStorage';
import { SharedStorageService } from '@/app/storage/SharedStorageService';
import type { ClaudianChatFeatureHost } from '@/composition/ClaudianFeatureHosts';
import type { ClaudianViews } from '@/composition/ClaudianViews';
import { getDeviceSessionsPath } from '@/core/bootstrap/storagePaths';
import { getInstallationKey as getHostnameKey } from '@/core/device/InstallationKey';
import { endWithApp } from '@/core/process/appLifetimeProcesses';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { LoopbackSessionToolServer } from '@/core/session-tools/LoopbackSessionToolServer';
import { TOOL_SUBAGENT } from '@/core/tools/toolNames';
import { type ClaudianSettings, type Conversation, type SessionMetadata, VIEW_TYPE_CLAUDIAN } from '@/core/types';
import { ClaudianView } from '@/features/chat/ClaudianView';
import { resolveSessionMentions } from '@/features/chat/composer/resolveSessionMentions';
import { ConversationTitleGeneration } from '@/features/chat/conversation/ConversationTitleGeneration';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { SessionMessagingService } from '@/features/chat/session-messaging/SessionMessagingService';
import { SessionRuntimePool } from '@/features/chat/sessions/SessionRuntimePool';
import { ZenModeController } from '@/features/chat/zen/ZenModeController';
import { claudeWorkspaceRegistration, createClaudeWorkspaceServices } from '@/providers/claude/app/ClaudeWorkspaceServices';
import * as sdkSession from '@/providers/claude/history/ClaudeHistoryStore';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { createCodexModelCatalogCommit } from '@/providers/codex/app/CodexWorkspaceServices';
import { codexProviderRegistration } from '@/providers/codex/registration';
import { CodexModelCatalogCoordinator } from '@/providers/codex/runtime/CodexModelCatalogCoordinator';
import {
  getCodexProviderSettings,
  updateCodexProviderSettings,
} from '@/providers/codex/settings';
import { grokProviderRegistration } from '@/providers/grok/registration';
import { GrokCLIResolver } from '@/providers/grok/runtime/GrokCLIResolver';
import { GrokModelCatalogCoordinator } from '@/providers/grok/runtime/GrokModelCatalogCoordinator';
import { GrokModelDiscoveryService } from '@/providers/grok/runtime/GrokModelDiscoveryService';
import {
  getGrokProviderSettings,
  updateGrokProviderSettings,
} from '@/providers/grok/settings';

// Mock fs for ClaudianService
vi.mock('fs');

// Now import the plugin after mocking
import type { Mock, MockInstance } from 'vitest';

import ClaudianPlugin from '@/main';

describe('ClaudianPlugin', () => {
  let plugin: ClaudianPlugin;
  let pluginInstances: ClaudianPlugin[];
  let mockApp: ReturnType<typeof createApp>;
  let mockManifest: PluginManifest;

  function createApp() {
    const app = new App();
    return Object.assign(app, {
      vault: Object.assign(app.vault, {
        on: vi.fn().mockReturnValue({ id: 'vault-event' }),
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
        detachLeavesOfType: vi.fn(),
        on: vi.fn().mockReturnValue({ id: 'workspace-event' }),
        offref: vi.fn(),
        trigger: vi.fn(),
        onLayoutReady: vi.fn(),
        getLeavesOfType: vi.fn().mockReturnValue([]),
        getMostRecentLeaf: vi.fn().mockReturnValue(null),
        getActiveViewOfType: vi.fn().mockReturnValue(null),
        getRightLeaf: vi.fn().mockReturnValue({
          setViewState: vi.fn().mockResolvedValue(undefined),
        }),
        getLeftLeaf: vi.fn().mockReturnValue({
          setViewState: vi.fn().mockResolvedValue(undefined),
        }),
        getLeaf: vi.fn().mockReturnValue({
          setViewState: vi.fn().mockResolvedValue(undefined),
        }),
        setActiveLeaf: vi.fn(),
        revealLeaf: vi.fn(),
      }),
    });
  }

  function createUnopenedView<T extends Partial<ClaudianView>>(overrides: T) {
    return Object.assign(new ClaudianView(new WorkspaceLeaf(), chatHostOf()), overrides);
  }

  function createPlugin(): ClaudianPlugin {
    const instance = new ClaudianPlugin(mockApp, mockManifest);
    pluginInstances.push(instance);
    return instance;
  }

  // The awaited work stays pending, so any completion proves onload does not await it.
  // The bound only limits how long a regression takes to report, not how fast onload runs.
  async function completesWhilePending(promise: Promise<unknown>): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise.then(() => true),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 2_000); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function waitForCondition(condition: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 50 && !condition(); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    expect(condition()).toBe(true);
  }

  function getRegisteredCommand(commandId: string) {
    const call = (plugin.addCommand as Mock).mock.calls.find(
      ([config]) => config.id === commandId,
    );

    if (!call) {
      throw new Error(`Command ${commandId} was not registered`);
    }

    return call[0];
  }

  function chatHostOf(target: ClaudianPlugin = plugin): ClaudianChatFeatureHost {
    return (target as unknown as { chatHost: ClaudianChatFeatureHost }).chatHost;
  }

  function viewsOf(target: ClaudianPlugin = plugin): ClaudianViews {
    return (target as unknown as { views: ClaudianViews }).views;
  }

  function storageOf(target: ClaudianPlugin = plugin): SharedStorageService {
    return (target as unknown as { storage: SharedStorageService }).storage;
  }

  function repositoryOf(target: ClaudianPlugin = plugin): ConversationRepository {
    return chatHostOf(target).executionPersistence;
  }

  async function createBoundConversation(providerId: string, providerSessionId: string) {
    const { id } = await chatHostOf().createConversation({ providerId });
    const repository = repositoryOf();
    const generation = plugin.executionLifecycleRegistry.getProviderGeneration(providerId);
    repository.registerExecutionBinding(id, 'test-binding', generation);
    try {
      await expect(repository.persistExecutionSnapshot(id, 'test-binding', generation, {
        providerId, providerSessionId, status: 'idle', revision: 1,
      })).resolves.toBe(true);
    } finally {
      repository.releaseExecutionBinding(id, 'test-binding');
    }
    return { id };
  }

  function getConversationPersistence(
    target: ClaudianPlugin,
  ): ConversationPersistenceStore {
    return (
      storageOf(target) as SharedStorageService & {
        conversationPersistence: ConversationPersistenceStore;
      }
    ).conversationPersistence;
  }

  function mockMetadataSources(
    ...metadata: Array<{
      id: string;
      providerId: 'claude' | 'codex';
      title: string;
      createdAt: number;
      lastActivityAt: number;
      [key: string]: unknown;
    }>
  ): MockInstance {
    const metadataById = new Map(metadata.map(item => [item.id, item]));
    return vi.spyOn(SessionStorage.prototype, 'load')
      .mockImplementation(async (id) => {
        const item = metadataById.get(id);
        return item
          ? { metadata: item, needsMigration: false, source: 'device' as const }
          : null;
      });
  }

  function deviceMetadataRecords(
    ...metadata: SessionMetadata[]
  ): SessionMetadataReadResult[] {
    return metadata.map(item => ({
      metadata: item,
      needsMigration: false,
      source: 'device',
    }));
  }

  function installVaultFiles(initialFiles: Record<string, string>): Map<string, string> {
    const files = new Map(Object.entries(initialFiles));
    const folders = new Set<string>(['.claudian']);
    mockApp.vault.adapter.exists.mockImplementation(async (path: string) => (
      files.has(path) || folders.has(path)
    ));
    mockApp.vault.adapter.read.mockImplementation(async (path: string) => {
      const content = files.get(path);
      if (content === undefined) {
        throw new Error(`Missing test file: ${path}`);
      }
      return content;
    });
    mockApp.vault.adapter.write.mockImplementation(async (path: string, content: string) => {
      files.set(path, content);
    });
    mockApp.vault.adapter.remove.mockImplementation(async (path: string) => {
      files.delete(path);
    });
    mockApp.vault.adapter.mkdir.mockImplementation(async (path: string) => {
      folders.add(path);
    });
    return files;
  }

  beforeEach(() => {
    // A relative SHELL means no login-shell executable is configured.
    vi.stubEnv('SHELL', 'unconfigured-test-shell');
    pluginInstances = [];
    // Reset mocks
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.spyOn(sdkSession, 'locateSDKSessions').mockImplementation(async (_vaultPath, sessionIds) => new Map(
      sessionIds.map(sessionId => [sessionId, {
        availability: 'available' as const,
        sessionPath: `/test/claude-project/${sessionId}.jsonl`,
      }]),
    ));

    mockApp = createApp();

    mockManifest = {
      id: 'claudian',
      name: 'Claudian',
      version: '0.1.0', minAppVersion: '1.0.0', author: 'Test', description: '',
    };

    // Create plugin instance with mocked app
    plugin = createPlugin();
    (plugin.loadData as Mock).mockResolvedValue({});
  });

  it('ends launched processes when Obsidian hides its window or quits, not on a navigation it cancels', async () => {
    const launched = () => {
      const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, pid: 1, kill: vi.fn() });
      endWithApp(child as unknown as ChildProcess);
      return child;
    };
    const workspaceEvents = new Events();
    Object.assign(mockApp.workspace, {
      on: vi.fn(workspaceEvents.on.bind(workspaceEvents)),
      offref: vi.fn(workspaceEvents.offref.bind(workspaceEvents)),
    });
    await plugin.onload();

    const hidden = launched();
    // Obsidian fires `beforeunload` for an external link it then opens elsewhere, keeping the window.
    window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    expect(hidden.kill).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('pagehide'));
    expect(hidden.kill).toHaveBeenCalledWith('SIGTERM');

    // A quit whose save task never settles never hides the page.
    const quitting = launched();
    workspaceEvents.trigger('quit', {});
    expect(quitting.kill).toHaveBeenCalledWith('SIGTERM');

    plugin.onunload();
    const afterUnload = launched();
    window.dispatchEvent(new Event('pagehide'));
    workspaceEvents.trigger('quit', {});
    expect(afterUnload.kill).not.toHaveBeenCalled();
    afterUnload.emit('exit');
  });

  it('owns the chat font scale on the window body from load until unload', async () => {
    const scale = () => mockApp.workspace.containerEl.ownerDocument.body.style.getPropertyValue('--claudian-font-scale');
    await plugin.onload();
    expect(scale()).toBe('1');
    await chatHostOf(plugin).mutateSettings(settings => { settings.chatFontScale = 90; });
    expect(scale()).toBe('0.9');
    plugin.onunload();
    expect(scale()).toBe('');
  });

  it('publishes committed presentation settings to every view after persistence', async () => {
    await plugin.onload();
    const views = createPublishedViews();
    const viewsSpy = vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue(views as never);
    const zenReconcile = vi.spyOn(ZenModeController.prototype, 'reconcile');
    let finish!: () => void;
    let started!: () => void;
    const writing = new Promise<void>(resolve => { started = resolve; });
    const persist = vi.spyOn(storageOf(plugin), 'saveClaudianSettings').mockImplementationOnce(async () => {
      started();
      await new Promise<void>(resolve => { finish = resolve; });
    });
    try {
      const change = chatHostOf(plugin).mutateSettings(settings => {
        settings.enableDualPane = !settings.enableDualPane;
        settings.hiddenCommands = ['test-command'];
        settings.enableZenMode = !settings.enableZenMode;
        settings.requireCommandOrControlEnterToSend = !settings.requireCommandOrControlEnterToSend;
      });
      await writing;
      for (const view of views) {
        for (const refresh of Object.values(view)) expect(refresh).not.toHaveBeenCalled();
      }
      expect(zenReconcile).not.toHaveBeenCalled();
      finish();
      await change;
      for (const view of views) {
        const { notifyConversationListChanged, ...presentationRefreshes } = view;
        for (const refresh of Object.values(presentationRefreshes)) expect(refresh).toHaveBeenCalledTimes(1);
        expect(notifyConversationListChanged).not.toHaveBeenCalled();
      }
      expect(zenReconcile).toHaveBeenCalledTimes(1);
      persist.mockRejectedValueOnce(new Error('disk unavailable'));
      await expect(chatHostOf(plugin).mutateSettings(settings => {
        settings.enableDualPane = !settings.enableDualPane;
      })).rejects.toThrow('disk unavailable');
      for (const view of views) expect(view.refreshDualPaneLayout).toHaveBeenCalledTimes(1);
      persist.mockResolvedValueOnce(undefined);
      views[0].updateHiddenCommands.mockImplementationOnce(() => { throw new Error('view detached'); });
      await expect(chatHostOf(plugin).mutateSettings(settings => { settings.hiddenCommands = ['other-command']; }))
        .rejects.toThrow('post-commit');
      expect(views[1].updateHiddenCommands).toHaveBeenCalledTimes(2);
      expect(chatHostOf(plugin).settings.hiddenCommands).toEqual(['other-command']);
    } finally {
      viewsSpy.mockRestore();
      zenReconcile.mockRestore();
      persist.mockRestore();
    }
  });

  function createPublishedViews() {
    return [0, 1].map(() => ({
      refreshDualPaneLayout: vi.fn(),
      updateHiddenCommands: vi.fn(),
      refreshSendKeyHints: vi.fn(),
      notifyConversationListChanged: vi.fn(),
    }));
  }

  it.each([
    ['organization', (settings: ClaudianSettings) => { settings.sessionManagerOrganization = 'linked-content'; }],
    ['sort', (settings: ClaudianSettings) => { settings.sessionManagerSort = 'created'; }],
    ['project order', (settings: ClaudianSettings) => { settings.projectOrder = ['research', 'launch']; }],
  ])('refreshes every view\'s session list when only session %s changes', async (_name, mutation) => {
    await plugin.onload();
    const views = createPublishedViews();
    const viewsSpy = vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue(views as never);
    const persist = vi.spyOn(storageOf(plugin), 'saveClaudianSettings').mockResolvedValueOnce(undefined);
    try {
      await chatHostOf(plugin).mutateSettings(mutation);
      for (const view of views) {
        const { notifyConversationListChanged, ...presentationRefreshes } = view;
        expect(notifyConversationListChanged).toHaveBeenCalledTimes(1);
        for (const refresh of Object.values(presentationRefreshes)) expect(refresh).not.toHaveBeenCalled();
      }
    } finally {
      viewsSpy.mockRestore();
      persist.mockRestore();
    }
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const instance of pluginInstances) {
      instance.onunload();
    }
    await Promise.allSettled(pluginInstances.map(instance => (
      (instance as unknown as { applicationShutdownPromise?: Promise<void> })
        .applicationShutdownPromise
    )));
  });

  describe('onload', () => {
    async function loadWithIncompleteModel(enabled: boolean, deferWSL = false) {
      const settingsPath = '.claudian/claudian-settings.json';
      const files = installVaultFiles({ [settingsPath]: JSON.stringify({ providerConfigs: {
        claude: { enabled, visibleModels: ['sonnet'], selectedModels: [] },
        ...(deferWSL ? {
          codex: { enabled: true, environmentHash: 'old-hash', installationMethodsByHost: { [getHostnameKey()]: 'wsl' } },
        } : {}),
      } }) });
      const catalogProbe = vi.fn(async () => ({
        models: [{ value: 'sonnet', label: 'Sonnet', description: '', supportedEffortLevels: ['high' as const] }],
        outputStyles: [],
      }));
      const initialize = vi.spyOn(claudeWorkspaceRegistration, 'initialize')
        .mockImplementation(({ plugin: host }) => createClaudeWorkspaceServices(host, { catalogProbe }));
      const migration = vi.spyOn(metadataMigration, 'migrateSelectedModelMetadata');
      await plugin.onload();
      expect(ProviderWorkspaceRegistry.getIfInitialized('claude')).toBeNull();
      expect(initialize).not.toHaveBeenCalled();
      expect(catalogProbe).not.toHaveBeenCalled();
      expect(ProviderRegistry.getSettingsStorageAdapter('claude').needsReasoningMetadata!(plugin.settings)).toBe(true);
      const selected = () => JSON.parse(files.get(settingsPath)!).providerConfigs.claude.selectedModels;
      const layoutReady = () => {
        for (const [ready] of mockApp.workspace.onLayoutReady.mock.calls) ready();
        expect(migration).toHaveBeenCalledTimes(1);
        return migration.mock.results[0].value;
      };
      return { initialize, catalogProbe, selected, layoutReady };
    }

    it('publishes the workspace at layout and persists missing selected effort metadata', async () => {
      const { initialize, catalogProbe, selected, layoutReady } = await loadWithIncompleteModel(true);
      await layoutReady();

      expect(initialize).toHaveBeenCalledTimes(1);
      expect(ProviderWorkspaceRegistry.getIfInitialized('claude')?.modelCatalog).toBeDefined();
      expect(catalogProbe).toHaveBeenCalledTimes(1);
      expect(selected()).toMatchObject([{ value: 'sonnet', supportedEffortLevels: ['high'] }]);
    });

    it('leaves an incomplete disabled provider cold after layout', async () => {
      const { initialize, catalogProbe, layoutReady } = await loadWithIncompleteModel(false);
      await layoutReady();

      expect(ProviderWorkspaceRegistry.getIfInitialized('claude')).toBeNull();
      expect(initialize).not.toHaveBeenCalled();
      expect(catalogProbe).not.toHaveBeenCalled();
    });

    // The distro fixture is a POSIX executable standing in for wsl.exe.
    it.skipIf(process.platform === 'win32')('defers discovery until the default WSL distro lookup completes', async () => {
      const distros = await createWSLDistroFixture(Buffer.from('* Ubuntu  Running  2', 'utf16le'));
      await distros.hold();
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      onTestFinished(() => { Object.defineProperty(process, 'platform', platform); });
      const { initialize, catalogProbe, selected, layoutReady } = await loadWithIncompleteModel(true, true);
      const migration = layoutReady();
      try {
        await vi.waitFor(async () => expect(await distros.invocations()).toBe(1));
        expect(initialize).not.toHaveBeenCalled();
        expect(catalogProbe).not.toHaveBeenCalled();
      } finally {
        await distros.release();
      }
      await migration;
      expect(catalogProbe).toHaveBeenCalledTimes(1);
      expect(selected()).toMatchObject([{ value: 'sonnet', supportedEffortLevels: ['high'] }]);
      expect(await distros.invocations()).toBe(1);
    });

    it('applies the committed widget setting to running and off-screen frames without reopening chat', async () => {
      const events = new Events();
      Object.assign(mockApp.workspace, {
        on: events.on.bind(events), offref: events.offref.bind(events), trigger: events.trigger.bind(events),
      });
      await plugin.onload();
      vi.stubGlobal('IntersectionObserver', ControlledIntersectionObserver);
      const root = document.body.createDiv();
      const chat = chatHostOf(plugin);
      const renderer = new MessageRenderer(chat, new Component(), root);
      onTestFinished(() => {
        renderer.dispose();
        root.remove();
        resetIntersectionObservers();
        vi.unstubAllGlobals();
      });
      vi.spyOn(MarkdownRenderer, 'render').mockImplementation(async (_app, text, el) => renderFencesAsHost(text, el as HTMLElement));
      const source = '~~~claudian-widget\nChart\n~~~';
      await renderer.renderContent(root, source + '\n\n' + source, { widgets: true });
      const [visible, unseen] = root.querySelectorAll('iframe');
      const pending = unseen.closest('.claudian-widget')!;
      triggerIntersection(visible.closest('.claudian-widget')!, true);
      expect(visible.hasAttribute('srcdoc')).toBe(true);
      expect(unseen.hasAttribute('srcdoc')).toBe(false);

      await chat.mutateSettings(settings => { settings.enableWidgets = false; });
      triggerIntersection(pending, true);
      expect(unseen.hasAttribute('srcdoc')).toBe(false);
      expect(root.querySelector('iframe')).toBeNull();
      expect(within(root).getAllByRole('button', { name: 'Copy claudian-widget code' })).toHaveLength(2);

      await chat.mutateSettings(settings => { settings.enableWidgets = true; });
      const restored = root.querySelector('iframe')!;
      triggerIntersection(restored.closest('.claudian-widget')!, true);
      expect(restored.hasAttribute('srcdoc')).toBe(true);
    });

    it('writes the widget guide after layout while widgets are on, and again when they are turned back on', async () => {
      await plugin.onload();
      const ensure = vi.spyOn(plugin['storage'].widgetGuide, 'ensure').mockResolvedValue(undefined);
      await chatHostOf(plugin).mutateSettings(settings => { settings.enableWidgets = false; });
      for (const [ready] of mockApp.workspace.onLayoutReady.mock.calls) ready();
      expect(ensure).not.toHaveBeenCalled();

      await chatHostOf(plugin).mutateSettings(settings => { settings.enableWidgets = true; });
      expect(ensure).toHaveBeenCalledTimes(1);
      await chatHostOf(plugin).mutateSettings(settings => { settings.chatFontScale = 90; });
      expect(ensure).toHaveBeenCalledTimes(1);
      for (const [ready] of mockApp.workspace.onLayoutReady.mock.calls) ready();
      expect(ensure).toHaveBeenCalledTimes(2);
    });

    it.each(['run', 'before-layout', 'before-timer'])('defers obsolete input cleanup until after layout and respects unload: %s', async mode => {
      const inputPath = '.claudian/sessions/old.inputs.json';
      const files = installVaultFiles({ [inputPath]: '{}' });
      await mockApp.vault.adapter.mkdir('.claudian/sessions');
      mockApp.vault.adapter.list.mockResolvedValue({ files: [inputPath], folders: [] });
      await plugin.onload();
      expect(files.has(inputPath)).toBe(true);
      vi.useFakeTimers();
      try {
        if (mode === 'before-layout') plugin.onunload();
        for (const [ready] of mockApp.workspace.onLayoutReady.mock.calls) { ready(); ready(); }
        if (mode === 'before-timer') plugin.onunload();
        await vi.advanceTimersByTimeAsync(0);
      } finally {
        vi.useRealTimers();
      }
      expect(files.has(inputPath)).toBe(mode !== 'run');
    });

    it('joins an admitted input deletion on unload and leaves remaining inputs for the next launch', async () => {
      const inputs = ['.claudian/sessions/first.inputs.json', '.claudian/sessions/second.inputs.json'];
      const files = installVaultFiles(Object.fromEntries(inputs.map(file => [file, '{}'])));
      await mockApp.vault.adapter.mkdir('.claudian/sessions');
      mockApp.vault.adapter.list.mockResolvedValue({ files: inputs, folders: [] });
      let entered!: () => void;
      const deleting = new Promise<void>(resolve => { entered = resolve; });
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      mockApp.vault.adapter.remove.mockImplementation(async (file: string) => {
        entered();
        await gate;
        files.delete(file);
      });
      await plugin.onload();
      for (const [ready] of mockApp.workspace.onLayoutReady.mock.calls) ready();
      await deleting;
      plugin.onunload();
      let stopped = false;
      const shutdown = plugin['applicationShutdownPromise']!.then(() => { stopped = true; });
      try {
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(stopped).toBe(false);
      } finally {
        release();
        await shutdown;
      }
      expect(files.has(inputs[0])).toBe(false);
      expect(files.has(inputs[1])).toBe(true);
      expect(mockApp.vault.adapter.remove).toHaveBeenCalledTimes(1);
    });

    it('retries a failed deferred input cleanup on the next launch', async () => {
      async function deliverLayout(): Promise<void> {
        vi.useFakeTimers();
        try {
          for (const [ready] of mockApp.workspace.onLayoutReady.mock.calls) ready();
          await vi.advanceTimersByTimeAsync(0);
        } finally {
          vi.useRealTimers();
        }
      }
      const inputPath = '.claudian/sessions/old.inputs.json';
      const files = installVaultFiles({ [inputPath]: '{}' });
      await mockApp.vault.adapter.mkdir('.claudian/sessions');
      mockApp.vault.adapter.list.mockResolvedValue({ files: [inputPath], folders: [] });
      mockApp.vault.adapter.remove.mockRejectedValueOnce(new Error('Storage unavailable'));
      await plugin.onload();
      await deliverLayout();
      expect(files.has(inputPath)).toBe(true);
      expect(Notice).toHaveBeenCalledWith('Failed to clean up obsolete session files; will retry next launch');
      plugin.onunload();
      await plugin['applicationShutdownPromise'];
      mockApp.workspace.onLayoutReady.mockClear();
      const nextPlugin = createPlugin();
      await nextPlugin.onload();
      await deliverLayout();
      expect(files.has(inputPath)).toBe(false);
    });

    it('should initialize settings with defaults', async () => {
      await plugin.onload();

      expect(plugin.settings).toBeDefined();
      // A fresh install starts Claude on Auto, which carries to an unsaved provider as Safe.
      expect(plugin.settings.permissionMode).toBe('auto');
      expect(ProviderSettingsCoordinator.getProviderSettingsSnapshot(plugin.settings, 'codex').permissionMode)
        .toBe('auto-review');
      expect(plugin.settings.hiddenCommands).toEqual(DEFAULT_SETTINGS.hiddenCommands);
    });

    // Note: With multi-tab, agentService is per-tab via TabManager, not on plugin

    it('should register the view', async () => {
      await plugin.onload();

      expect((plugin.registerView as Mock)).toHaveBeenCalledWith(
        VIEW_TYPE_CLAUDIAN,
        expect.any(Function)
      );
    });

    it('registers nothing and shuts down the late domains when unloaded while loading', async () => {
      const storageReady = deferred<void>();
      const initialize = SharedStorageService.prototype.initialize;
      const held = vi.spyOn(SharedStorageService.prototype, 'initialize').mockImplementation(async function (this: SharedStorageService) {
        await storageReady.promise;
        return initialize.call(this);
      });
      try {
        const loading = plugin.onload();
        await vi.waitFor(() => expect(held).toHaveBeenCalled());
        plugin.onunload();
        storageReady.resolve();
        await loading;
        await plugin['applicationShutdownPromise'];

        expect(plugin.registerView as Mock).not.toHaveBeenCalled();
        expect(plugin.addCommand as Mock).not.toHaveBeenCalled();
        expect(plugin.addSettingTab as Mock).not.toHaveBeenCalled();
        expect(() => chatHostOf(plugin).sessionRuntimes.ensure({ conversationId: 'late', providerId: 'claude', draftModel: null }))
          .toThrow('Session runtime pool is shutting down');
      } finally {
        held.mockRestore();
      }
    });

    it('registers the file explorer context menu', async () => {
      await plugin.onload();

      expect(mockApp.workspace.on).toHaveBeenCalledWith(
        'file-menu',
        expect.any(Function),
      );
      expect(plugin.registerEvent).toHaveBeenCalledWith({ id: 'workspace-event' });
    });

    it('completes onload without waiting for the history scan or loading session metadata', async () => {
      type EmptyMetadataScan = {
        records: [];
        complete: true;
        invalidMetadataCount: 0;
      };
      let finishHistoryScan!: (value: EmptyMetadataScan) => void;
      const historyScan = new Promise<EmptyMetadataScan>((resolve) => {
        finishHistoryScan = resolve;
      });
      const restoredMetadata = {
        id: 'restored-conversation',
        providerId: 'claude' as const,
        title: 'Restored conversation',
        createdAt: 1,
        lastActivityAt: 2,
      };
      const listSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockReturnValue(historyScan);
      const loadSourceSpy = vi.spyOn(SessionStorage.prototype, 'load')
        .mockResolvedValue({
          metadata: restoredMetadata,
          needsMigration: false,
          source: 'device',
        });

      const onloadPromise = plugin.onload();
      const completedBeforeHistoryScan = await completesWhilePending(onloadPromise);
      finishHistoryScan({ records: [], complete: true, invalidMetadataCount: 0 });
      await onloadPromise;
      const cachedConversation = chatHostOf(plugin).getConversationMetadata(restoredMetadata.id);
      const didLoadRestoredMetadata = loadSourceSpy.mock.calls.some(
        ([id]) => id === restoredMetadata.id,
      );
      listSpy.mockRestore();
      loadSourceSpy.mockRestore();

      expect(completedBeforeHistoryScan).toBe(true);
      expect(didLoadRestoredMetadata).toBe(false);
      expect(cachedConversation).toBeNull();
    });

    it('loads metadata requested by a view-scoped tab workspace', async () => {
      const restoredMetadata = {
        id: 'view-restored-conversation',
        providerId: 'claude' as const,
        title: 'View restored conversation',
        createdAt: 1,
        lastActivityAt: 2,
      };
      const loadSourceSpy = mockMetadataSources(restoredMetadata);

      await plugin.onload();
      expect(chatHostOf(plugin).getConversationMetadata(restoredMetadata.id)).toBeNull();

      await chatHostOf(plugin).ensureConversationMetadataLoaded([restoredMetadata.id]);

      expect(chatHostOf(plugin).getConversationMetadata(restoredMetadata.id)?.title)
        .toBe(restoredMetadata.title);
      expect(loadSourceSpy).toHaveBeenCalledWith(restoredMetadata.id);
      loadSourceSpy.mockRestore();
    });

    it('publishes the remaining conversation metadata after layout readiness', async () => {
      const layoutCallbacks: Array<() => void> = [];
      const backgroundMetadata = {
        id: 'background-conversation',
        providerId: 'claude' as const,
        title: 'Background conversation',
        createdAt: 1,
        lastActivityAt: 2,
      };
      mockApp.workspace.onLayoutReady = vi.fn((callback: () => void) => {
        layoutCallbacks.push(callback);
      });
      const listSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockResolvedValue({
          records: deviceMetadataRecords(backgroundMetadata),
          complete: true,
          invalidMetadataCount: 0,
        });
      const loadSourceSpy = mockMetadataSources(backgroundMetadata);

      await plugin.onload();
      const beforeLayoutReady = chatHostOf(plugin).getConversationMetadata(backgroundMetadata.id);
      for (const ready of layoutCallbacks) ready();
      for (let attempt = 0; attempt < 10; attempt += 1) {
        if (chatHostOf(plugin).getConversationMetadata(backgroundMetadata.id)) break;
        await new Promise(resolve => setTimeout(resolve, 1));
      }
      const afterBackgroundLoad = chatHostOf(plugin).getConversationMetadata(backgroundMetadata.id);
      const listCallCount = listSpy.mock.calls.length;
      listSpy.mockRestore();
      loadSourceSpy.mockRestore();

      expect(beforeLayoutReady).toBeNull();
      expect(listCallCount).toBe(1);
      expect(afterBackgroundLoad?.title).toBe(backgroundMetadata.title);
    });

    it('does not start the background metadata scan when unloaded before the scheduled load runs', async () => {
      const layoutCallbacks: Array<() => void> = [];
      mockApp.workspace.onLayoutReady = vi.fn((callback: () => void) => {
        layoutCallbacks.push(callback);
      });
      const scanSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockResolvedValue({ records: [], complete: true, invalidMetadataCount: 0 });

      await plugin.onload();
      for (const ready of layoutCallbacks) ready();
      plugin.onunload();
      await new Promise(resolve => setTimeout(resolve, 5));
      const scanCallCount = scanSpy.mock.calls.length;
      scanSpy.mockRestore();

      expect(scanCallCount).toBe(0);
    });

    it('publishes an unavailable Claude selection without silently persisting a fallback', async () => {
      const deferredMetadata = {
        id: 'deferred-retired-model',
        providerId: 'claude' as const,
        title: 'Deferred retired model',
        createdAt: 1,
        lastActivityAt: 2,
        selectedModel: 'claude-code/retired-model',
      };
      await plugin.onload();
      const scanSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockImplementation(async (options) => {
          options?.onBatch?.(deviceMetadataRecords(deferredMetadata));
          return {
            records: deviceMetadataRecords(deferredMetadata),
            complete: true,
            invalidMetadataCount: 0,
          };
        });
      const loadSourceSpy = mockMetadataSources(deferredMetadata);
      const notifyConversationListChanged = vi.fn();
      vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue([createUnopenedView({
        notifyConversationListChanged,
      })]);
      const saveSpy = vi.spyOn(getConversationPersistence(plugin), 'saveMetadata');
      await plugin['sessionMetadata'].ensureAllLoaded();
      expect(chatHostOf(plugin).getConversationMetadata(deferredMetadata.id)?.selectedModel).toBe('claude-code/retired-model');
      expect(saveSpy).not.toHaveBeenCalled();
      expect(notifyConversationListChanged).toHaveBeenCalledTimes(1);
      scanSpy.mockRestore();
      loadSourceSpy.mockRestore();
      saveSpy.mockRestore();
    });

    it('joins one startup scan for the first client list and a project list requested between batches', async () => {
      const now = testClock()().getTime();
      const rows = ['caller', 'member', 'outside'].map((id, index) => ({
        id, title: id, providerId: 'claude' as const, createdAt: now, lastActivityAt: now + index,
        sessionId: null, projectId: id === 'outside' ? undefined : 'ongoing',
      }));
      vi.spyOn(ProjectStore.prototype, 'load').mockResolvedValue({
        records: [{
          id: 'ongoing', name: 'Ongoing', instructions: '', memoryPath: 'Ongoing.md',
          isPinned: false, isArchived: false, createdAt: now,
        }], invalidCount: 0,
      });
      const entered = deferred<void>();
      const release = deferred<void>();
      const scan = vi.spyOn(SessionStorage.prototype, 'scan').mockImplementation(async options => {
        const records = deviceMetadataRecords(...rows);
        options?.onBatch?.(records.slice(0, 1));
        entered.resolve();
        await release.promise;
        options?.onBatch?.(records.slice(1));
        return { records, complete: true, invalidMetadataCount: 0 };
      });
      mockMetadataSources(...rows);
      await plugin.onload();
      expect(scan).not.toHaveBeenCalled();
      const client = plugin.api!.listSessions({ limit: 1 });
      const binding = chatHostOf().bindSessionTools('caller');
      try {
        await Promise.race([entered.promise, client]);
        expect(chatHostOf().getConversationList().map(row => row.id)).toEqual(['caller']);
        const scoped = binding.port.list({ project: true, limit: 1, includeProviders: false }, new AbortController().signal);
        // The live view can still read the first batch, while lists wait for membership.
        await new Promise<void>(resolve => setImmediate(resolve));
        release.resolve();
        await expect(client).resolves.toMatchObject({ sessions: [{ sessionId: 'outside' }], truncated: true });
        await expect(scoped).resolves.toMatchObject({ sessions: [{ sessionId: 'member' }], truncated: true });
        expect(scan).toHaveBeenCalledTimes(1);
      } finally {
        release.resolve();
        binding.dispose();
      }
    });

    it('releases client lists once membership is complete while shutdown still joins compaction', async () => {
      const now = testClock()().getTime();
      const row = { id: 'known', providerId: 'claude' as const, title: 'Known', createdAt: now, lastActivityAt: now, sessionId: null };
      mockMetadataSources(row);
      vi.spyOn(SessionStorage.prototype, 'scan').mockResolvedValue({
        records: deviceMetadataRecords(row), complete: true, invalidMetadataCount: 0,
      });
      await plugin.onload();
      const compacting = deferred<void>();
      const release = deferred<void>();
      vi.spyOn(repositoryOf(plugin), 'compactPersistedProviderState').mockImplementation(async () => {
        compacting.resolve();
        await release.promise;
        return 0;
      });
      const ids = async () => (await plugin.api!.listSessions()).sessions.map(session => session.sessionId);
      const listed = vi.fn();
      const early = ids().then(listed);
      try {
        await compacting.promise;
        expect(await ids()).toEqual(['known']);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(listed).toHaveBeenCalledWith(['known']);
        const disposed = vi.fn();
        const shutdown = plugin['sessionMetadata'].dispose().then(disposed);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(disposed).not.toHaveBeenCalled();
        release.resolve();
        await shutdown;
      } finally {
        release.resolve();
        await early;
      }
    });

    it('returns known sessions on a read failure and retries the next one-shot list', async () => {
      const now = testClock()().getTime();
      const rows = ['known', 'later'].map((id, index) => ({
        id, title: id, providerId: 'claude' as const, createdAt: now, lastActivityAt: now + index, sessionId: null,
      }));
      mockMetadataSources(...rows);
      vi.spyOn(SessionStorage.prototype, 'scan')
        .mockRejectedValueOnce(new Error('Listing failed'))
        .mockResolvedValueOnce({ records: deviceMetadataRecords(...rows), complete: true, invalidMetadataCount: 0 });
      await plugin.onload();
      await chatHostOf().ensureConversationMetadataLoaded(['known']);
      const ids = async () => (await plugin.api!.listSessions()).sessions.map(row => row.sessionId);
      expect(await ids()).toEqual(['known']);
      expect(await ids()).toEqual(['later', 'known']);
    });

    it('recovers missing model metadata after the background session scan', async () => {
      await plugin.onload();
      const scanSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockResolvedValue({
          records: [],
          complete: true,
          invalidMetadataCount: 0,
        });
      const repository = repositoryOf(plugin);
      const recoverySpy = vi.spyOn(repository, 'recoverMissingSelectedModels')
        .mockResolvedValue([]);

      await plugin['sessionMetadata'].ensureAllLoaded();

      expect(recoverySpy).toHaveBeenCalledTimes(1);

      scanSpy.mockRestore();
      recoverySpy.mockRestore();
    });

    it('recovers models from the scanned metadata session state', async () => {
      const metadata = {
        id: 'codex-model-recovery-source',
        providerId: 'codex' as const,
        title: 'Codex model recovery source',
        createdAt: 1,
        lastActivityAt: 2,
        sessionId: 'thread-recovery-source',
        providerState: { threadId: 'thread-recovery-source' },
      };
      await plugin.onload();
      const scanSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockResolvedValue({
          records: deviceMetadataRecords(metadata),
          complete: true,
          invalidMetadataCount: 0,
        });
      const loadSpy = mockMetadataSources(metadata);
      const repository = repositoryOf(plugin);
      const registeredSources: Conversation[] = [];
      const originalRegister = repository.registerHistoricalModelRecoverySources
        .bind(repository);
      const registerSpy = vi.spyOn(repository, 'registerHistoricalModelRecoverySources')
        .mockImplementation((...args: unknown[]) => {
          const sources = args[0] as readonly Conversation[];
          registeredSources.push(...sources);
          originalRegister(sources);
        });
      const recoverySources: unknown[] = [];
      const recoverySpy = vi.spyOn(repository, 'recoverMissingSelectedModels')
        .mockImplementation(async () => {
          recoverySources.push(repository.getMetadataSync(metadata.id)?.modelRecoverySource);
          return [];
        });

      await plugin['sessionMetadata'].ensureAllLoaded();

      expect(registeredSources).toContainEqual(expect.objectContaining({
        id: metadata.id,
        sessionId: 'thread-recovery-source',
        providerState: { threadId: 'thread-recovery-source' },
      }));
      // Recovery reads the scanned metadata's original session state.
      expect(recoverySources).toEqual([{
        sessionId: 'thread-recovery-source',
        providerState: { threadId: 'thread-recovery-source' },
      }]);

      scanSpy.mockRestore();
      loadSpy.mockRestore();
      registerSpy.mockRestore();
      recoverySpy.mockRestore();
    });

    it('keeps restored and deferred bindings when upgraded settings carry a changed environment', async () => {
      const restoredMetadata = {
        id: 'restored-environment-session',
        providerId: 'claude' as const,
        title: 'Restored environment session',
        createdAt: 1,
        lastActivityAt: 3,
        sessionId: 'restored-session-id',
        providerState: { providerSessionId: 'restored-provider-session-id' },
        resumeAtMessageId: 'restored-message-id',
      };
      const deferredMetadata = {
        id: 'deferred-environment-session',
        providerId: 'claude' as const,
        title: 'Deferred environment session',
        createdAt: 1,
        lastActivityAt: 2,
        sessionId: 'deferred-session-id',
        providerState: { providerSessionId: 'deferred-provider-session-id' },
        resumeAtMessageId: 'deferred-message-id',
      };
      mockApp.vault.adapter.exists.mockImplementation(async (path: string) => (
        path === '.claudian/claudian-settings.json'
      ));
      mockApp.vault.adapter.read.mockImplementation(async (path: string) => {
        if (path === '.claudian/claudian-settings.json') {
          // Pre-#1024 fingerprint, a scoped session fingerprint and a pending invalidation, all
          // written by earlier versions, beside a moved native store.
          return JSON.stringify({
            pendingProviderSessionInvalidations: { claude: 1 },
            providerConfigs: {
              claude: {
                environmentHash: 'CLAUDE_CONFIG_DIR=/old/claude-home',
                sessionEnvironmentHash: 'runtime-input:v1:0000000000000000000000000000000000000000000000000000000000000000',
                environmentVariables: 'CLAUDE_CONFIG_DIR=/new/claude-home',
              },
            },
          });
        }
        return '';
      });
      const loadSpy = vi.spyOn(SessionStorage.prototype, 'loadMetadata')
        .mockResolvedValue(restoredMetadata);
      const listSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockImplementation(async (options) => {
          options?.onBatch?.(deviceMetadataRecords(restoredMetadata, deferredMetadata));
          return {
            records: deviceMetadataRecords(restoredMetadata, deferredMetadata),
            complete: true,
            invalidMetadataCount: 0,
          };
        });
      const loadSourceSpy = mockMetadataSources(
        restoredMetadata,
        deferredMetadata,
      );

      await plugin.onload();
      await plugin['sessionMetadata'].ensureAllLoaded();

      const restored = chatHostOf(plugin).getConversationMetadata(restoredMetadata.id);
      const deferred = chatHostOf(plugin).getConversationMetadata(deferredMetadata.id);
      loadSpy.mockRestore();
      listSpy.mockRestore();
      loadSourceSpy.mockRestore();

      expect(restored).toEqual(expect.objectContaining({
        sessionId: 'restored-session-id',
        providerState: { providerSessionId: 'restored-provider-session-id' },
        resumeAtMessageId: 'restored-message-id',
      }));
      expect(deferred).toEqual(expect.objectContaining({
        sessionId: 'deferred-session-id',
        providerState: { providerSessionId: 'deferred-provider-session-id' },
        resumeAtMessageId: 'deferred-message-id',
      }));
    });

    it('suppresses metadata tombstoned after scanning but before source resolution', async () => {
      const tombstonedMetadata = {
        id: 'tombstoned-during-source-resolution',
        providerId: 'claude' as const,
        title: 'Tombstoned during source resolution',
        createdAt: 1,
        lastActivityAt: 2,
      };

      await plugin.onload();
      const scanSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockImplementation(async (options) => {
          options?.onBatch?.(deviceMetadataRecords(tombstonedMetadata));
          return {
            records: deviceMetadataRecords(tombstonedMetadata),
            complete: true,
            invalidMetadataCount: 0,
          };
        });
      const loadSpy = vi.spyOn(SessionStorage.prototype, 'load')
        .mockResolvedValue(null);

      await plugin['sessionMetadata'].ensureAllLoaded();

      expect(loadSpy).toHaveBeenCalledWith(tombstonedMetadata.id);
      expect(chatHostOf(plugin).getConversationMetadata(tombstonedMetadata.id)).toBeNull();

      scanSpy.mockRestore();
      loadSpy.mockRestore();
    });

    it('suppresses an already cached shell tombstoned during source resolution', async () => {
      const tombstonedMetadata = {
        id: 'cached-shell-tombstoned-during-source-resolution',
        providerId: 'claude' as const,
        title: 'Cached shell tombstoned during source resolution',
        createdAt: 1,
        lastActivityAt: 2,
      };

      await plugin.onload();
      await repositoryOf(plugin).adoptStoredMetadata(deviceMetadataRecords(tombstonedMetadata));
      expect(chatHostOf(plugin).getConversationMetadata(tombstonedMetadata.id)).toBeTruthy();
      const scanSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockImplementation(async (options) => {
          options?.onBatch?.(deviceMetadataRecords(tombstonedMetadata));
          return {
            records: deviceMetadataRecords(tombstonedMetadata),
            complete: true,
            invalidMetadataCount: 0,
          };
        });
      const loadSpy = vi.spyOn(SessionStorage.prototype, 'load')
        .mockResolvedValue(null);

      await plugin['sessionMetadata'].ensureAllLoaded();

      expect(chatHostOf(plugin).getConversationMetadata(tombstonedMetadata.id)).toBeNull();

      scanSpy.mockRestore();
      loadSpy.mockRestore();
    });

  });

  describe('history retention after reads', () => {
    async function setupHistoryReads() {
      await plugin.onload();
      const host = chatHostOf();
      const repository = repositoryOf();
      const at = testClock()().getTime();
      const messages: Conversation['messages'] = [
        { id: 'prompt', role: 'user', content: 'Inspect the note', timestamp: at },
        { id: 'reply', role: 'assistant', content: 'Finished', timestamp: at, toolCalls: [
          { id: 'tool', name: 'shell', input: {}, status: 'completed', result: 'Full tool output' },
        ] },
      ];
      const hydrate = vi.fn(async () => ({ messages: structuredClone(messages) }));
      vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
        hydrateConversationHistory: hydrate,
        readNativeHistoryRevision: async () => null,
        resolveSessionIdForConversation: conversation => conversation?.sessionId ?? null,
        buildForkProviderState: () => ({}),
      });
      const ids = Array.from({ length: 5 }, (_, index) => `history-read-${index}`);
      repository.replaceAll(ids.map(id => ({
        id, providerId: 'codex', title: id, sessionId: id, messages: [], createdAt: at, lastActivityAt: at,
      })));
      return { host, repository, ids, hydrate, messages };
    }

    it.each(['read', 'last reply', 'mention', 'title'])('keeps no history after %s access', async kind => {
      const { host, repository, ids, hydrate } = await setupHistoryReads();
      const service = new SessionMessagingService({ getHost: () => host, getActiveConversationId: () => null, refreshModelControls: () => {} });
      await host.mutateSettings(settings => { settings.enableAutoTitleGeneration = true; });
      vi.spyOn(ProviderRegistry, 'resolveTitleGenerationSelection').mockReturnValue({ providerId: 'claude', model: 'haiku' });
      const titles = new ConversationTitleGeneration({ host, getService: () => ({
        generateTitle: async (id, _content, callback) => { await callback(id, { success: true, title: 'Generated' }); },
        cancel() {},
      }) });
      try {
        for (const id of ids) {
          let result: string;
          if (kind === 'read') {
            const binding = service.bindSessionTools('caller');
            result = (await binding.port.read({ sessionId: id }, new AbortController().signal)).content;
            binding.dispose();
          } else if (kind === 'last reply') {
            result = await service.readLastReply(id);
          } else if (kind === 'mention') {
            result = (await resolveSessionMentions(host, `@[session](claudian-session:${id})`, new AbortController().signal)).references[0].id;
          } else {
            await titles.regenerate(id);
            result = repository.getSummary(id)?.title ?? '';
          }
          expect(result).toContain(kind === 'mention' ? id : kind === 'title' ? 'Generated' : 'Finished');
          expect(host.sessionRuntimes.get(id)).toBeNull();
        }
        // Each read hydrates storage again; a mention resolves from metadata and leaves the transcript to the agent.
        expect(hydrate).toHaveBeenCalledTimes(kind === 'mention' ? 0 : ids.length);
      } finally { await service.dispose(); }
    });

    it.each(['empty history', 'metadata the deferred scan has not admitted'])(
      'resolves a mention of a session with %s and rejects an unknown session', async variant => {
        const { host, ids, hydrate } = await setupHistoryReads();
        hydrate.mockResolvedValue({ messages: [] });
        const at = testClock()().getTime();
        const pending = { id: 'history-unadmitted', providerId: 'codex' as const, title: 'Unadmitted', createdAt: at, lastActivityAt: at };
        mockMetadataSources(pending);
        const target = variant === 'empty history' ? { id: ids[0], title: ids[0] } : pending;
        expect(host.getConversationMetadata(pending.id)).toBeNull();
        const signal = new AbortController().signal;

        await expect(resolveSessionMentions(host, `Use @[Old](claudian-session:${target.id})`, signal)).resolves.toEqual({
          text: `Use @"${target.title}"`,
          references: [{ id: target.id, title: target.title, providerId: 'codex', updatedAt: new Date(at).toISOString() }],
        });
        await expect(resolveSessionMentions(host, '@[Gone](claudian-session:history-missing)', signal))
          .rejects.toThrow('Could not mention session "Gone": That session no longer exists.');
      },
    );

    it('reads an open session from its model and reads storage once it is evicted', async () => {
      const { host, ids, hydrate, messages } = await setupHistoryReads();
      const runtime = host.sessionRuntimes.ensure({ conversationId: ids[0], providerId: 'codex', draftModel: null });
      const model = await runtime.ensureModel();
      expect(model.state.messages).toEqual(messages);
      hydrate.mockClear();
      expect((await host.getConversationById(ids[0]))?.messages).toEqual(messages);
      expect(hydrate).not.toHaveBeenCalled();
      runtime.notifyChanged();
      await waitForCondition(() => runtime.peekModel === null);
      expect(host.sessionRuntimes.get(ids[0])).toBe(runtime);
      expect((await host.getConversationById(ids[0]))?.messages).toEqual(messages);
      expect(hydrate).toHaveBeenCalledOnce();
    });

    it('reloads a retained session whose native history revision changed before it is shown again', async () => {
      const { host, ids, hydrate, messages } = await setupHistoryReads();
      let revision = 'before';
      const service = ProviderRegistry.getConversationHistoryService('codex');
      vi.spyOn(service, 'readNativeHistoryRevision').mockImplementation(async () => revision);
      const pool = host.sessionRuntimes;
      const identity = { conversationId: ids[0], providerId: 'codex', draftModel: null } as const;
      const first = pool.acquire(identity, { reveal() {} }).attachment;
      const model = await first.runtime.ensureModel();
      pool.release(first);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(first.runtime.peekModel === model).toBe(true);

      const external = { id: 'external', role: 'assistant' as const, content: 'Reply from the CLI', timestamp: messages[0].timestamp };
      hydrate.mockImplementation(async () => ({ messages: [...structuredClone(messages), external] }));
      revision = 'after';
      // A recorded baseline is what makes the return checkable at all.
      const revalidation = pool.revalidate(ids[0]);
      expect(revalidation).not.toBeNull();
      await revalidation;
      expect(first.runtime.peekModel).toBeNull();
      const second = pool.acquire(identity, { reveal() {} }).attachment;
      expect((await second.runtime.ensureModel()).state.messages.at(-1)).toEqual(external);
      pool.release(second);
    });

    async function prepareHeldHistoryRelease() {
      const fixture = await setupHistoryReads();
      const pool = fixture.host.sessionRuntimes;
      if (!(pool instanceof SessionRuntimePool)) throw new Error('Expected the composed session runtime pool');
      const id = fixture.ids[0];
      const runtime = pool.ensure({ conversationId: id, providerId: 'codex', draftModel: null });
      const model = await runtime.ensureModel();
      const started = deferred<void>();
      const finish = deferred<void>();
      const released = deferred<boolean>();
      const release = fixture.repository.releaseHistory.bind(fixture.repository);
      vi.spyOn(fixture.repository, 'releaseHistory').mockImplementationOnce(async (conversationId, eligible) => {
        started.resolve();
        await finish.promise;
        const result = await release(conversationId, eligible);
        released.resolve(result);
        return result;
      });
      return { ...fixture, pool, id, runtime, model, started, finish, released };
    }

    it.each(['reattach', 'work'] as const)('preserves the model when %s interrupts a held release', async action => {
      const h = await prepareHeldHistoryRelease();
      const finishWork = deferred<void>();
      let attachment: ReturnType<typeof h.pool.acquire>['attachment'] | undefined;
      let work: Promise<void> | undefined;
      try {
        h.runtime.notifyChanged();
        await h.started.promise;
        if (action === 'reattach') {
          attachment = h.pool.acquire({ conversationId: h.id, providerId: 'codex', draftModel: null }, { reveal() {} }).attachment;
        } else {
          work = h.runtime.turns.run(() => finishWork.promise);
        }
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(h.runtime.peekModel === h.model).toBe(true);

        h.finish.resolve();
        await expect(h.released.promise).resolves.toBe(false);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(h.runtime.peekModel === h.model).toBe(true);
        expect(h.model.state.messages).toEqual(h.messages);

        if (attachment) h.pool.release(attachment);
        finishWork.resolve();
        await work;
        await new Promise<void>(resolve => setImmediate(resolve));
        // A viewed session enters the retention budget; a headless settled session can release again.
        expect(h.runtime.peekModel === h.model).toBe(action === 'reattach');
      } finally {
        h.finish.resolve();
        finishWork.resolve();
        if (attachment) h.pool.release(attachment);
        await work;
      }
    });

    it.each(['retire', 'shutdown'] as const)('joins an in-flight history release before %s completes', async action => {
      const h = await prepareHeldHistoryRelease();
      let completion: Promise<void> | undefined;
      let completed = false;
      try {
        h.runtime.notifyChanged();
        await h.started.promise;
        completion = (action === 'retire' ? h.pool.retire(h.id) : h.pool.dispose())
          .then(() => { completed = true; });
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(completed).toBe(false);
        expect(h.runtime.peekModel === h.model).toBe(true);

        h.finish.resolve();
        await h.released.promise;
        await completion;
        expect(completed).toBe(true);
        expect(h.runtime.peekModel).toBeNull();
        expect(h.pool.get(h.id)).toBeNull();
      } finally {
        h.finish.resolve();
        await completion;
      }
    });

    it('returns both overlapping read snapshots and keeps no history', async () => {
      const { host, ids, hydrate, messages } = await setupHistoryReads();
      const started = deferred<void>();
      const finish = deferred<void>();
      hydrate.mockImplementationOnce(async () => { started.resolve(); await finish.promise; return { messages }; });
      const first = host.getConversationById(ids[0]);
      await started.promise;
      const second = host.getConversationById(ids[0]);
      finish.resolve();
      const snapshots = await Promise.all([first, second]);
      expect(snapshots.map(snapshot => snapshot?.messages)).toEqual([messages, messages]);
    });

    it('preserves a runtime that starts hydrating during an unowned history read', async () => {
      const { host, ids, hydrate, messages } = await setupHistoryReads();
      const started = deferred<void>();
      const finish = deferred<void>();
      hydrate.mockImplementationOnce(async () => { started.resolve(); await finish.promise; return { messages }; });
      const reading = host.getConversationById(ids[0]);
      await started.promise;
      const { attachment } = host.sessionRuntimes.acquire({ conversationId: ids[0], providerId: 'codex', draftModel: null }, { reveal() {} });
      const loading = attachment.runtime.ensureModel();
      finish.resolve();
      const [snapshot, model] = await Promise.all([reading, loading]);
      expect(snapshot?.messages).toEqual(messages);
      expect(model.state.messages).toEqual(messages);
      // The reader and the session each own their copy.
      expect(snapshot?.messages).not.toBe(model.state.messages);
    });

    it('publishes a pooled session attention change to views as status, not as a list change', async () => {
      const { host, ids } = await setupHistoryReads();
      const { attachment } = host.sessionRuntimes.acquire({ conversationId: ids[0], providerId: 'codex', draftModel: null }, { reveal() {} });
      const view = createUnopenedView({ notifyConversationListChanged: vi.fn(), notifySessionStatusChanged: vi.fn() });
      vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue([view]);
      attachment.runtime.attention.setActionRequired(true);
      expect(view.notifySessionStatusChanged).toHaveBeenCalledTimes(1);
      expect(view.notifyConversationListChanged).not.toHaveBeenCalled();
    });

    it("releases a detached model after another reader's hydration fails without reporting its error again", async () => {
      const { host, repository, ids } = await setupHistoryReads();
      const pool = host.sessionRuntimes;
      if (!(pool instanceof SessionRuntimePool)) throw new Error('Expected the composed session runtime pool');
      await repository.update(ids[0], { usage: {
        model: 'gpt-5.4', inputTokens: 1, contextTokens: 1, contextWindow: 200_000, percentage: 1,
      } });
      const attachments = ids.slice(0, 4).map(conversationId => pool.acquire(
        { conversationId, providerId: 'codex', draftModel: null }, { reveal() {} },
      ).attachment);
      const runtime = attachments[0].runtime;
      const model = runtime.model;
      // The first presentation has reserved a model while another reader starts its history load.
      // Three more recently viewed models fill the configured retention budget when detached.
      for (const attachment of attachments.slice(1)) await attachment.runtime.ensureModel();
      const writeStarted = deferred<void>();
      const failWrite = deferred<void>();
      const failure = new Error('Model metadata write failed');
      const write = mockApp.vault.adapter.write as Mock;
      const originalWrite = write.getMockImplementation()!;
      write.mockImplementationOnce(async () => {
        writeStarted.resolve();
        await failWrite.promise;
        throw failure;
      });
      const reading = repository.loadHistory(ids[0]).then(() => null, (error: unknown) => error);
      const releaseStarted = deferred<void>();
      const releaseFinished = deferred<{ released: boolean } | { error: unknown }>();
      const releaseHistory = repository.releaseHistory.bind(repository);
      vi.spyOn(repository, 'releaseHistory').mockImplementation((id, canRelease) => {
        const result = releaseHistory(id, canRelease);
        if (id === ids[0]) {
          releaseStarted.resolve();
          void result.then(released => releaseFinished.resolve({ released }), error => releaseFinished.resolve({ error }));
        }
        return result;
      });
      try {
        expect(await Promise.race([writeStarted.promise.then(() => 'writing'), reading.then(() => 'read finished')])).toBe('writing');
        for (const attachment of attachments) pool.release(attachment);
        await releaseStarted.promise;
        expect(runtime.peekModel === model).toBe(true);
        failWrite.resolve();
        expect(await reading).toBe(failure);
        const outcome = await releaseFinished.promise;
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(Notice).not.toHaveBeenCalledWith('Session state could not be saved. It remains in memory.');
        expect(outcome).toEqual({ released: true });
        expect(runtime.peekModel).toBeNull();
      } finally {
        failWrite.resolve();
        await reading;
        write.mockImplementation(originalWrite);
      }
    });

  });

  describe('onunload', () => {
    it('disposes the application execution lifecycle registry', async () => {
      await plugin.onload();
      const disposeSpy = vi.spyOn(
        plugin.executionLifecycleRegistry,
        'dispose',
      );

      plugin.onunload();
      await plugin['applicationShutdownPromise'];

      expect(disposeSpy).toHaveBeenCalledTimes(1);
    });

    it('fences session tools synchronously and joins the service before provider teardown', async () => {
      await plugin.onload();
      const host = (plugin as unknown as { chatHost: ClaudianChatFeatureHost }).chatHost;
      const binding = host.bindSessionTools('caller');
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const dispose = vi.spyOn(SessionMessagingService.prototype, 'dispose').mockReturnValueOnce(pending);
      const disposeWorkspaces = vi.spyOn(ProviderWorkspaceRegistry, 'disposeInitialized');
      plugin.onunload();
      try {
        await expect(binding.port.list({ includeProviders: false, limit: 50 }, new AbortController().signal)).rejects.toThrow('shutting down');
        await waitForCondition(() => dispose.mock.calls.length > 0);
        expect(disposeWorkspaces).not.toHaveBeenCalled();
      } finally {
        release();
        await plugin['applicationShutdownPromise'];
        dispose.mockRestore();
        disposeWorkspaces.mockRestore();
      }
    });

    it.each([false, true])('closes the session endpoint after workspace cleanup settles (failure: %s)', async fails => {
      await plugin.onload();
      expect(plugin.providerHost.sessionToolEndpoint).toBeInstanceOf(LoopbackSessionToolServer);
      let finishWorkspace!: () => void;
      const workspaceCleanup = new Promise<void>((resolve, reject) => {
        finishWorkspace = () => fails ? reject(new Error('workspace cleanup failed')) : resolve();
      });
      const disposeWorkspaces = vi.spyOn(ProviderWorkspaceRegistry, 'disposeInitialized')
        .mockReturnValueOnce(workspaceCleanup);
      let finishClose!: () => void;
      const close = vi.spyOn(LoopbackSessionToolServer.prototype, 'close')
        .mockImplementationOnce(() => new Promise<void>(resolve => { finishClose = resolve; }));
      let stopped = false;
      plugin.onunload();
      const shutdown = plugin['applicationShutdownPromise']!.then(() => { stopped = true; });
      try {
        await waitForCondition(() => disposeWorkspaces.mock.calls.length > 0);
        expect(close).not.toHaveBeenCalled();
        finishWorkspace();
        await waitForCondition(() => close.mock.calls.length > 0);
        expect(stopped).toBe(false);
        finishClose();
        await shutdown;
        expect(stopped).toBe(true);
        expect(close).toHaveBeenCalledTimes(1);
      } finally {
        finishWorkspace();
        finishClose?.();
        close.mockRestore();
        disposeWorkspaces.mockRestore();
      }
    });

    it('releases workspaces and the endpoint when native archive cleanup fails', async () => {
      await plugin.onload();
      const failure = new Error('archive cleanup failed');
      vi.spyOn(plugin['nativeSessionArchives'], 'dispose').mockRejectedValueOnce(failure);
      const disposeWorkspaces = vi.spyOn(ProviderWorkspaceRegistry, 'disposeInitialized');
      const close = vi.spyOn(LoopbackSessionToolServer.prototype, 'close');

      plugin.onunload();
      await expect(plugin['applicationShutdownPromise']).rejects.toBe(failure);

      expect(disposeWorkspaces).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      expect(disposeWorkspaces.mock.invocationCallOrder[0]).toBeLessThan(close.mock.invocationCallOrder[0]);
    });

    it('drains views and detached sessions before disposing execution and workspace resources', async () => {
      await plugin.onload();
      const pool = chatHostOf().sessionRuntimes;
      const { attachment } = pool.acquire({ conversationId: 'detached', providerId: 'claude', draftModel: null }, { reveal: () => undefined });
      let finishSession!: () => void;
      let turnSignal!: AbortSignal;
      const turn = attachment.runtime.turns.run(signal => {
        turnSignal = signal;
        return new Promise<void>(resolve => { finishSession = resolve; });
      });
      pool.release(attachment);
      const disposeSession = vi.spyOn(attachment.runtime, 'dispose');
      let resolveViewDrain!: () => void;
      const viewDrain = new Promise<void>((resolve) => {
        resolveViewDrain = resolve;
      });
      const prepareForPluginUnload = vi.fn(() => viewDrain);
      mockApp.workspace.getLeavesOfType.mockImplementation((type: string) => type === VIEW_TYPE_CLAUDIAN ? [{
        view: {
          prepareForPluginUnload,
          getTabManager: vi.fn(),
        },
      }] : []);
      const disposeExecution = vi.spyOn(
        plugin.executionLifecycleRegistry,
        'dispose',
      ).mockResolvedValue(undefined);
      const disposeWorkspaces = vi.spyOn(
        ProviderWorkspaceRegistry,
        'disposeInitialized',
      ).mockResolvedValue(undefined);

      plugin.onunload();
      expect(turnSignal.aborted).toBe(true);
      expect(attachment.runtime.acceptsIntents).toBe(false);
      await Promise.resolve();

      expect(prepareForPluginUnload).toHaveBeenCalledTimes(1);
      expect(disposeExecution).not.toHaveBeenCalled();
      expect(disposeWorkspaces).not.toHaveBeenCalled();

      resolveViewDrain();
      await waitForCondition(() => disposeSession.mock.calls.length > 0);
      expect(disposeExecution).not.toHaveBeenCalled();
      expect(disposeWorkspaces).not.toHaveBeenCalled();
      finishSession();
      await turn;
      await plugin['applicationShutdownPromise'];

      expect(disposeExecution).toHaveBeenCalledTimes(1);
      expect(disposeWorkspaces).toHaveBeenCalledTimes(1);
      expect(disposeExecution.mock.invocationCallOrder[0]).toBeLessThan(
        disposeWorkspaces.mock.invocationCallOrder[0],
      );
    });
  });

  describe('activateView', () => {
    it('should reveal existing leaf if view already exists', async () => {
      const focusActiveInput = vi.fn();
      const mockLeaf = {
        id: 'existing-leaf',
        view: {
          getTabManager: vi.fn(),
          focusActiveInput,
        },
      };
      mockApp.workspace.getLeavesOfType.mockReturnValue([mockLeaf]);

      await plugin.onload();
      await viewsOf(plugin).activateView();

      expect(mockApp.workspace.revealLeaf).toHaveBeenCalledWith(mockLeaf);
      expect(focusActiveInput).toHaveBeenCalledTimes(1);
    });

    it('focuses a newly revealed right-sidebar chat even when the root editor stays most recent', async () => {
      const focusActiveInput = vi.fn();
      const mockRightLeaf = {
        setViewState: vi.fn().mockResolvedValue(undefined),
        view: {
          getTabManager: vi.fn(),
          focusActiveInput,
        },
      };
      mockApp.workspace.getLeavesOfType.mockReturnValue([]);
      mockApp.workspace.getRightLeaf.mockReturnValue(mockRightLeaf);
      mockApp.workspace.getMostRecentLeaf.mockReturnValue({ id: 'previous-editor-leaf' });

      await plugin.onload();
      await viewsOf(plugin).activateView();

      expect(mockApp.workspace.getRightLeaf).toHaveBeenCalledWith(false);
      expect(mockRightLeaf.setViewState).toHaveBeenCalledWith({
        type: VIEW_TYPE_CLAUDIAN,
        active: true,
      });
      expect(mockApp.workspace.revealLeaf).toHaveBeenCalledWith(mockRightLeaf);
      expect(focusActiveInput).toHaveBeenCalledTimes(1);
      expect(mockApp.workspace.revealLeaf.mock.invocationCallOrder[0]).toBeLessThan(
        focusActiveInput.mock.invocationCallOrder[0],
      );
    });

    it('does not reclaim focus when another leaf activates during cold view setup', async () => {
      let resolveViewSetup!: () => void;
      const focusActiveInput = vi.fn();
      const mockRightLeaf = {
        setViewState: vi.fn().mockImplementation(() => new Promise<void>((resolve) => {
          resolveViewSetup = resolve;
        })),
        view: {
          getTabManager: vi.fn(),
          focusActiveInput,
        },
      };
      const activeLeafListeners = new Map<object, (leaf: unknown) => void>();
      mockApp.workspace.getLeavesOfType.mockReturnValue([]);
      mockApp.workspace.getRightLeaf.mockReturnValue(mockRightLeaf);
      mockApp.workspace.on.mockImplementation((event: string, listener: (leaf: unknown) => void) => {
        const eventRef = { event, listener };
        if (event === 'active-leaf-change') {
          activeLeafListeners.set(eventRef, listener);
        }
        return eventRef;
      });
      mockApp.workspace.offref = vi.fn((eventRef: object) => {
        activeLeafListeners.delete(eventRef);
      });

      await plugin.onload();
      const activation = viewsOf(plugin).activateView();
      for (const listener of activeLeafListeners.values()) {
        listener({ id: 'newer-editor-leaf' });
      }
      resolveViewSetup();
      await activation;

      expect(mockApp.workspace.revealLeaf).toHaveBeenCalledWith(mockRightLeaf);
      expect(focusActiveInput).not.toHaveBeenCalled();
      expect(activeLeafListeners.size).toBe(0);
    });

    it('should create new leaf in left sidebar when chatViewPlacement is left-sidebar', async () => {
      const mockLeftLeaf = {
        setViewState: vi.fn().mockResolvedValue(undefined),
      };
      mockApp.workspace.getLeavesOfType.mockReturnValue([]);
      mockApp.workspace.getLeftLeaf.mockReturnValue(mockLeftLeaf);

      await plugin.onload();
      (plugin.settings as ClaudianSettings).chatViewPlacement = 'left-sidebar';
      await viewsOf(plugin).activateView();

      expect(mockApp.workspace.getLeftLeaf).toHaveBeenCalledWith(false);
      expect(mockApp.workspace.getRightLeaf).not.toHaveBeenCalled();
      expect(mockApp.workspace.getLeaf).not.toHaveBeenCalled();
      expect(mockLeftLeaf.setViewState).toHaveBeenCalledWith({
        type: VIEW_TYPE_CLAUDIAN,
        active: true,
      });
    });

    it('should handle null right leaf gracefully', async () => {
      mockApp.workspace.getLeavesOfType.mockReturnValue([]);
      mockApp.workspace.getRightLeaf.mockReturnValue(null);

      await plugin.onload();

      // Should not throw
      await expect(viewsOf(plugin).activateView()).resolves.not.toThrow();
    });

    it('should create new leaf in main editor area when chatViewPlacement is main-tab', async () => {
      const mockMainLeaf = {
        setViewState: vi.fn().mockResolvedValue(undefined),
      };
      mockApp.workspace.getLeavesOfType.mockReturnValue([]);
      mockApp.workspace.getLeaf.mockReturnValue(mockMainLeaf);

      await plugin.onload();
      (plugin.settings as ClaudianSettings).chatViewPlacement = 'main-tab';
      await viewsOf(plugin).activateView();

      expect(mockApp.workspace.getLeaf).toHaveBeenCalledWith('tab');
      expect(mockApp.workspace.getRightLeaf).not.toHaveBeenCalled();
      expect(mockApp.workspace.getLeftLeaf).not.toHaveBeenCalled();
      expect(mockMainLeaf.setViewState).toHaveBeenCalledWith({
        type: VIEW_TYPE_CLAUDIAN,
        active: true,
      });
    });

    it('should handle null main leaf gracefully when chatViewPlacement is main-tab', async () => {
      mockApp.workspace.getLeavesOfType.mockReturnValue([]);
      mockApp.workspace.getLeaf.mockReturnValue(null);

      await plugin.onload();
      (plugin.settings as ClaudianSettings).chatViewPlacement = 'main-tab';

      await expect(viewsOf(plugin).activateView()).resolves.not.toThrow();
    });
  });

  describe('settings persistence', () => {
    it('should save settings to file', async () => {
      await plugin.onload();

      await chatHostOf(plugin).mutateSettings(() => undefined);

      // Claudian-specific settings should be written to .claudian/claudian-settings.json
      expect(mockApp.vault.adapter.write).toHaveBeenCalledWith(
        '.claudian/claudian-settings.json',
        expect.any(String)
      );

      // The written content should include state fields
      const writeCall = mockApp.vault.adapter.write.mock.calls.find(
        ([path]) => path === '.claudian/claudian-settings.json'
      );
      expect(writeCall).toBeDefined();
      const content = JSON.parse(writeCall![1]);
      expect(content).not.toHaveProperty('activeConversationId');
      expect(content).toHaveProperty('providerConfigs.claude.environmentHash');
      expect(content).not.toHaveProperty('enableBlocklist');
      expect(content).not.toHaveProperty('blockedCommands');
      // Permissions are now in .claude/settings.json (CC format), not claudian-settings.json
      expect(content).not.toHaveProperty('permissions');
    });
  });

  describe('notifyProviderChatOptionsChanged', () => {
    it('reconciles durable conversation models before refreshing views', async () => {
      await plugin.onload();
      const events: string[] = [];
      const repository = repositoryOf(plugin);
      vi.spyOn(repository, 'reconcileSelectedModels').mockImplementation(async () => {
        events.push('reconcile');
        return [];
      });
      vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue([createUnopenedView({
        refreshModelSelector: vi.fn(() => events.push('refresh')),
      })]);

      chatHostOf(plugin).notifyProviderChatOptionsChanged('claude');
      await plugin['providerChatOptions']['queue'].settled();

      expect(events).toEqual(['reconcile', 'refresh']);
    });

    it('does not refresh model selectors when durable reconciliation fails', async () => {
      await plugin.onload();
      const repository = repositoryOf(plugin);
      vi.spyOn(repository, 'reconcileSelectedModels')
        .mockRejectedValue(new Error('disk full'));
      const refreshModelSelector = vi.fn();
      vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue([createUnopenedView({
        refreshModelSelector,
      })]);

      chatHostOf(plugin).notifyProviderChatOptionsChanged('claude');
      await plugin['providerChatOptions']['queue'].settled();

      expect(refreshModelSelector).not.toHaveBeenCalled();
    });
  });

  describe('applyEnvironmentVariables', () => {
    it('refreshes other command and model controls after a view fails during an environment change', async () => {
      await plugin.onload();
      const events: string[] = [];
      vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue([
        createUnopenedView({
          invalidateProviderCommandCaches: () => { throw new Error('Command view closed'); },
          refreshModelSelector: () => { throw new Error('Selector closed'); },
        }),
        createUnopenedView({
          invalidateProviderCommandCaches: () => { events.push('invalidate'); },
          refreshModelSelector: () => { events.push('refresh'); },
        }),
      ]);
      await expect(plugin.providerHost.applyEnvironmentVariables('provider:claude', 'MODEL=changed'))
        .rejects.toMatchObject({ committed: true });
      expect(events).toEqual(['invalidate', 'refresh']);
      expect(plugin.providerHost.getEnvironmentVariablesForScope('provider:claude')).toBe('MODEL=changed');
    });

    it('holds the execution lifecycle transition across the environment settings commit', async () => {
      await plugin.onload();
      const events: string[] = [];
      const unregister = plugin.executionLifecycleRegistry.registerTransitionHook('grok', {
        beforeTransition: () => {
          events.push('before');
        },
        afterTransition: () => {
          events.push('after');
        },
      });
      mockApp.vault.adapter.write.mockImplementation(async () => {
        events.push('write');
      });

      await plugin.providerHost.applyEnvironmentVariables('provider:grok', 'GROK_PROFILE=new');

      expect(events).toEqual(['before', 'write', 'after']);
      expect(plugin.providerHost.getEnvironmentVariablesForScope('provider:grok')).toBe('GROK_PROFILE=new');
      unregister();
    });

    it('reconciles affected conversation models before refreshing after environment changes', async () => {
      await plugin.onload();
      const events: string[] = [];
      const repository = repositoryOf(plugin);
      vi.spyOn(repository, 'reconcileSelectedModels').mockImplementation(async () => {
        events.push('reconcile');
        return [];
      });
      vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue([createUnopenedView({
        invalidateProviderCommandCaches: vi.fn(() => events.push('invalidate')),
        refreshModelSelector: vi.fn(() => events.push('refresh')),
      })]);

      await plugin.providerHost.applyEnvironmentVariables(
        'provider:claude',
        'ANTHROPIC_MODEL=claude-sonnet-enterprise',
      );

      expect(events).toEqual(['invalidate', 'reconcile', 'refresh']);
      expect(repository.reconcileSelectedModels).toHaveBeenCalledWith('claude');
    });

    it('lets an initialized transition owner resolve CLI without reinitializing services', async () => {
      await plugin.onload();
      const cliResolver = {
        reset: vi.fn(),
        resolveFromSettings: vi.fn().mockReturnValue('/owned/codex'),
      };
      vi.spyOn(codexProviderRegistration.workspace, 'initialize').mockResolvedValue({ cliResolver });
      await ProviderWorkspaceRegistry.ensureInitialized(plugin.providerHost, 'codex');

      await expect(plugin.providerHost.getResolvedProviderCliPath('codex', {
        providerTransitionOwner: true,
      })).resolves.toBe('/owned/codex');
      expect(cliResolver.resolveFromSettings).toHaveBeenCalledWith(
        plugin.settings,
        { providerTransitionOwner: true },
      );
    });

    it('does not initialize a cold provider for transition-owner CLI resolution', async () => {
      await plugin.onload();
      const initialize = vi.spyOn(grokProviderRegistration.workspace, 'initialize').mockResolvedValue({
        cliResolver: {
          reset: vi.fn(),
          resolveFromSettings: vi.fn().mockReturnValue('/cold/grok'),
        },
      });

      await expect(plugin.providerHost.getResolvedProviderCliPath('grok', {
        providerTransitionOwner: true,
      })).rejects.toThrow('requires initialized workspace services');
      expect(initialize).not.toHaveBeenCalled();
    });

    it('discovers the Grok catalog through the configured workspace CLI', async () => {
      await plugin.onload();
      updateGrokProviderSettings(plugin.settings, {
        cliPathsByHost: { [getHostnameKey()]: process.execPath },
        enabled: true,
      });
      const runner = {
        run: vi.fn(async ({ args }: { args: string[] }) => (
          args[0] === '--version'
            ? { exitCode: 0, stdout: 'grok 1.0' }
            : {
              exitCode: 0,
              stdout: 'Default model: grok-4.5\nAvailable models:\n  grok-4.5\n',
            }
        )),
      };
      const service = new GrokModelDiscoveryService(plugin.providerHost.getRuntimeHost('grok'), {
        runner,
        probe: { discover: async () => { throw new Error('Method not found'); } },
      });
      const coordinator = new GrokModelCatalogCoordinator(plugin.providerHost.getRuntimeHost('grok'), service);
      const cliResolver = new GrokCLIResolver();
      vi.spyOn(grokProviderRegistration.workspace, 'initialize').mockResolvedValue({ cliResolver });
      onTestFinished(() => coordinator.dispose());

      // The CLI resolver verifies the configured executable even when the command runner is a fake.
      const fs = await vi.importActual<typeof import('fs')>('fs');
      await vi.mocked(statSync).withImplementation(fs.statSync, async () => {
        await expect(coordinator.refresh()).resolves.toMatchObject({ kind: 'completed' });
      });
      expect(runner.run).toHaveBeenCalledWith(expect.objectContaining({ command: process.execPath, args: ['models'] }));
    });

    describe('Codex catalog commits', () => {
      const settingsPath = '.claudian/claudian-settings.json';
      const discoveredModel = {
        defaultReasoningEffort: 'medium',
        defaultServiceTier: null,
        description: 'Committed model',
        displayName: 'Committed model',
        inputModalities: ['text' as const],
        isDefault: true,
        model: 'committed-model',
        serviceTiers: [],
        supportedReasoningEfforts: [{ value: 'medium', description: 'Balanced' }],
      };

      async function prepareCodexCatalog(beforeResult?: () => void) {
        const files = installVaultFiles({});
        await plugin.onload();
        // Only selected models persist, so select the model the catalog will list.
        updateCodexProviderSettings(plugin.settings, { enabled: true, visibleModels: ['committed-model'] });
        // A raw runtime ID that model normalization encodes once the catalog lists it.
        Object.assign(plugin.settings, { settingsProvider: 'codex', model: 'committed-model' });
        const resolveFromSettings = vi.fn().mockReturnValue('/configured/codex');
        vi.spyOn(codexProviderRegistration.workspace, 'initialize').mockResolvedValue({
          cliResolver: { reset: vi.fn(), resolveFromSettings },
        });
        const coordinator = new CodexModelCatalogCoordinator(
          plugin.providerHost.getRuntimeHost('codex'),
          {
            discoverModels: vi.fn(async () => {
              beforeResult?.();
              return { kind: 'completed' as const, models: [discoveredModel] };
            }),
          },
          createCodexModelCatalogCommit(plugin.providerHost),
        );
        const writes = () => mockApp.vault.adapter.write.mock.calls
          .filter(([path]) => path === settingsPath);
        return { coordinator, files, writes, writesBefore: writes().length, resolveFromSettings };
      }

      it.each(['environment', 'CLI path'])('rejects a catalog when its %s changes during discovery', async change => {
        const { coordinator, files, writes, writesBefore, resolveFromSettings } = await prepareCodexCatalog(() => {
          if (change === 'CLI path') resolveFromSettings.mockReturnValue('/replacement/codex');
          else updateCodexProviderSettings(plugin.settings, { environmentVariables: 'OPENAI_API_KEY=rotated' });
        });
        const persistedBefore = files.get(settingsPath);

        await expect(coordinator.refresh()).resolves.toMatchObject({ refreshed: false });

        expect(writes()).toHaveLength(writesBefore);
        expect(files.get(settingsPath)).toBe(persistedBefore);
        expect(getCodexProviderSettings(plugin.settings).discoveredModels).toEqual([]);
        expect(plugin.settings.model).toBe('committed-model');
        await coordinator.dispose();
      });

      it('persists an accepted catalog and the selection normalization it enables in one write', async () => {
        const { coordinator, files, writes, writesBefore } = await prepareCodexCatalog();

        await expect(coordinator.refresh()).resolves.toMatchObject({ refreshed: true });

        expect(writes()).toHaveLength(writesBefore + 1);
        const persisted = JSON.parse(files.get(settingsPath)!);
        expect(persisted.model).toBe('openai-codex/committed-model');
        expect(persisted.providerConfigs.codex.selectedModels.map((model: { model: string }) => model.model))
          .toEqual(['committed-model']);
        expect(plugin.settings.model).toBe('openai-codex/committed-model');
        expect(getCodexProviderSettings(plugin.settings).discoveredModels.map(model => model.model))
          .toEqual(['committed-model']);
        await coordinator.dispose();
      });
    });

    it('recovers the committed environment before surfacing a post-commit publication failure', async () => {
      await plugin.onload();
      updateGrokProviderSettings(plugin.settings, {
        enabled: true,
        environmentVariables: 'GROK_PROFILE=old',
      });
      const publicationError = new Error('post-commit publication failed');
      const publishSpy = vi.spyOn(plugin['chatViews'], 'publishSettings')
        .mockRejectedValueOnce(publicationError);
      const { modelCatalog } = await ProviderWorkspaceRegistry.ensureInitialized(plugin.providerHost, 'grok');
      const markStale = vi.spyOn(modelCatalog!, 'markStale');
      const invalidateProviderCommandCaches = vi.fn();
      const refreshModelSelector = vi.fn();
      vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue([createUnopenedView({
        invalidateProviderCommandCaches,
        refreshModelSelector,
      })]);
      const initialGeneration = plugin.executionLifecycleRegistry
        .getProviderGeneration('grok');

      try {
        const firstError = await plugin.providerHost.applyEnvironmentVariables(
          'provider:grok',
          'GROK_PROFILE=committed',
        ).catch(error => error);

        expect(plugin.providerHost.getEnvironmentVariablesForScope('provider:grok'))
          .toBe('GROK_PROFILE=committed');
        expect(markStale).toHaveBeenCalledTimes(1);
        expect(markStale).toHaveBeenCalledWith();
        expect(invalidateProviderCommandCaches).toHaveBeenCalledWith(['grok']);
        expect(refreshModelSelector).toHaveBeenCalledTimes(1);
        expect(plugin.executionLifecycleRegistry.getProviderGeneration('grok'))
          .toBe(initialGeneration + 1);
        expect(firstError).toMatchObject({ committed: true, cause: publicationError });

        await plugin.providerHost.applyEnvironmentVariables('provider:grok', 'GROK_PROFILE=next');

        expect(plugin.providerHost.getEnvironmentVariablesForScope('provider:grok')).toBe('GROK_PROFILE=next');
        expect(markStale).toHaveBeenCalledTimes(2);
        expect(plugin.executionLifecycleRegistry.getProviderGeneration('grok'))
          .toBe(initialGeneration + 2);
      } finally {
        markStale.mockRestore();
        publishSpy.mockRestore();
      }
    });

    it('restores the committed Grok context before releasing a failed settings transition', async () => {
      await plugin.onload();
      updateGrokProviderSettings(plugin.settings, {
        enabled: true,
        environmentVariables: 'GROK_PROFILE=old',
      });
      writeGrokCatalog(plugin.settings, {
        defaultModelId: 'old-model',
        fingerprint: 'old-catalog',
        models: [{
          displayName: 'Old model',
          rawId: 'old-model',
          reasoningEfforts: [],
          supportsReasoning: false,
        }],
        refreshedAt: 1,
      });
      updateGrokProviderSettings(plugin.settings, {
        environmentHash: grokEnvironmentHash(plugin.settings),
      });
      const committed = structuredClone(getGrokProviderSettings(plugin.settings));
      let contextAtRelease: ReturnType<typeof getGrokProviderSettings> | null = null;
      const unregister = plugin.executionLifecycleRegistry.registerTransitionHook('grok', {
        afterTransition() {
          contextAtRelease = structuredClone(getGrokProviderSettings(plugin.settings));
        },
      });
      const writeError = new Error('settings write failed');
      mockApp.vault.adapter.write.mockRejectedValueOnce(writeError);

      await expect(plugin.providerHost.applyEnvironmentVariables(
        'provider:grok',
        'GROK_PROFILE=new',
      )).rejects.toBe(writeError);

      expect(mockApp.vault.adapter.write).toHaveBeenCalledTimes(1);
      expect(contextAtRelease).toEqual(committed);
      expect(getGrokProviderSettings(plugin.settings)).toEqual(committed);
      expect(plugin.providerHost.getEnvironmentVariablesForScope('provider:grok')).toBe('GROK_PROFILE=old');
      expect(getGrokProviderSettings(plugin.settings).currentCatalog).toEqual(
        committed.currentCatalog,
      );

      expect(plugin.providerHost.getEnvironmentVariablesForScope('provider:grok')).toBe('GROK_PROFILE=old');

      await plugin.providerHost.applyEnvironmentVariables('provider:grok', 'GROK_PROFILE=new');

      expect(mockApp.vault.adapter.write).toHaveBeenCalledTimes(2);
      expect(plugin.providerHost.getEnvironmentVariablesForScope('provider:grok')).toBe('GROK_PROFILE=new');
      expect(getGrokProviderSettings(plugin.settings).environmentHash)
        .not.toBe(committed.environmentHash);
      expect(getGrokProviderSettings(plugin.settings).currentCatalog?.models[0].rawId).toBe('old-model');
      unregister();
    });

    it('updates runtime env vars when changed', async () => {
      await plugin.onload();

      await expect(plugin.providerHost.applyEnvironmentVariables('shared', 'A=2')).resolves.toEqual(['shared']);
      expect(plugin.providerHost.getEnvironmentVariablesForScope('shared')).toBe('A=2');

      await plugin.providerHost.applyEnvironmentVariables('shared', 'A=3');
      expect(plugin.providerHost.getEnvironmentVariablesForScope('shared')).toBe('A=3');

      // No change - should not update
      const currentEnv = plugin.providerHost.getEnvironmentVariablesForScope('shared');
      await expect(plugin.providerHost.applyEnvironmentVariables('shared', 'A=3')).resolves.toEqual([]);
      expect(plugin.providerHost.getEnvironmentVariablesForScope('shared')).toBe(currentEnv);
    });

    it('keeps session bindings when an environment change moves the native store', async () => {
      await plugin.onload();

      const conv = await createBoundConversation('claude', 'session-123');
      await chatHostOf(plugin).updateConversation(conv.id, { providerState: { providerSessionId: 'session-123' } });

      await plugin.providerHost.applyEnvironmentVariables('provider:claude', 'CLAUDE_CONFIG_DIR=/moved/claude-home');

      const updated = await chatHostOf(plugin).getConversationById(conv.id);
      expect(updated).toEqual(expect.objectContaining({
        sessionId: 'session-123',
        providerState: { providerSessionId: 'session-123' },
      }));
    });

    it('serializes overlapping environment writes', async () => {
      await plugin.onload();
      const settingsPath = '.claudian/claudian-settings.json';
      let finishFirstWrite!: () => void;
      const firstWriteRelease = new Promise<void>((resolve) => {
        finishFirstWrite = resolve;
      });
      let markFirstWriteStarted!: () => void;
      const firstWriteStarted = new Promise<void>((resolve) => {
        markFirstWriteStarted = resolve;
      });
      const settingsWrites: string[] = [];
      mockApp.vault.adapter.write.mockImplementation(async (path: string, content: string) => {
        if (path !== settingsPath) return;
        settingsWrites.push(JSON.parse(content).providerConfigs.claude.environmentVariables);
        if (settingsWrites.length === 1) {
          markFirstWriteStarted();
          await firstWriteRelease;
        }
      });

      const firstUpdate = plugin.providerHost.applyEnvironmentVariables(
        'provider:claude',
        'ANTHROPIC_BASE_URL=https://first-overlap.example.com',
      );
      await firstWriteStarted;
      let secondUpdateSettled = false;
      const secondUpdate = plugin.providerHost.applyEnvironmentVariables(
        'provider:claude',
        'ANTHROPIC_BASE_URL=https://second-overlap.example.com',
      ).finally(() => {
        secondUpdateSettled = true;
      });
      await new Promise(resolve => setTimeout(resolve, 1));
      const writesWhileFirstWritePending = [...settingsWrites];
      const secondSettledWhileFirstWritePending = secondUpdateSettled;

      finishFirstWrite();
      await Promise.all([firstUpdate, secondUpdate]);

      expect(writesWhileFirstWritePending).toEqual(['ANTHROPIC_BASE_URL=https://first-overlap.example.com']);
      expect(secondSettledWhileFirstWritePending).toBe(false);
      expect(settingsWrites).toEqual([
        'ANTHROPIC_BASE_URL=https://first-overlap.example.com',
        'ANTHROPIC_BASE_URL=https://second-overlap.example.com',
      ]);
      expect(plugin.providerHost.getEnvironmentVariablesForScope('provider:claude'))
        .toBe('ANTHROPIC_BASE_URL=https://second-overlap.example.com');
    });

    it('restarts provider executions through the lifecycle registry when env changes', async () => {
      await plugin.onload();
      const initialGeneration = plugin.executionLifecycleRegistry
        .getProviderGeneration('claude');

      const mockView = createUnopenedView({
        getTabManager: vi.fn(),
        invalidateProviderCommandCaches: vi.fn(),
        refreshModelSelector: vi.fn(),
      });
      vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue([createUnopenedView(mockView)]);

      // Change env but not in a way that affects model
      await plugin.providerHost.applyEnvironmentVariables('shared', 'SOME_VAR=value');

      expect(plugin.executionLifecycleRegistry.getProviderGeneration('claude'))
        .toBe(initialGeneration + 1);
      expect(mockView.getTabManager).not.toHaveBeenCalled();
    });

    it('does not inspect open tab execution state during provider transitions', async () => {
      await plugin.onload();

      const createView = () => {
        const getTabManager = vi.fn();
        return {
          getTabManager,
          view: {
            getTabManager,
            invalidateProviderCommandCaches: vi.fn(),
            refreshModelSelector: vi.fn(),
          },
        };
      };
      const first = createView();
      const second = createView();
      vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue([
        createUnopenedView(first.view),
        createUnopenedView(second.view),
      ]);

      await plugin.providerHost.applyEnvironmentVariables('shared', 'SOME_VAR=value');

      expect(first.getTabManager).not.toHaveBeenCalled();
      expect(second.getTabManager).not.toHaveBeenCalled();
    });

    it('does not touch an initialized blank Grok tab during an environment transition', async () => {
      await plugin.onload();
      const initialGeneration = plugin.executionLifecycleRegistry
        .getProviderGeneration('grok');

      const mockView = createUnopenedView({
        getTabManager: vi.fn(),
        invalidateProviderCommandCaches: vi.fn(),
        refreshModelSelector: vi.fn(),
      });
      vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue([createUnopenedView(mockView)]);

      await plugin.providerHost.applyEnvironmentVariables(
        'provider:grok',
        'GROK_PROFILE=first-turn-reload',
      );

      expect(plugin.executionLifecycleRegistry.getProviderGeneration('grok'))
        .toBe(initialGeneration + 1);
      expect(mockView.getTabManager).not.toHaveBeenCalled();
    });

    it('does not coordinate environment changes through open Grok tabs', async () => {
      await plugin.onload();
      const conversation = await chatHostOf(plugin).createConversation({ providerId: 'grok' });
      const initialGeneration = plugin.executionLifecycleRegistry
        .getProviderGeneration('grok');
      const mockView = createUnopenedView({
        getTabManager: vi.fn(),
        invalidateProviderCommandCaches: vi.fn(),
        refreshModelSelector: vi.fn(),
      });
      vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue([createUnopenedView(mockView)]);

      await plugin.providerHost.applyEnvironmentVariables(
        'provider:grok',
        'GROK_PROFILE=streaming-first-turn',
      );

      expect(plugin.executionLifecycleRegistry.getProviderGeneration('grok'))
        .toBe(initialGeneration + 1);
      expect(mockView.getTabManager).not.toHaveBeenCalled();
      expect(chatHostOf(plugin).getConversationMetadata(conversation.id)?.sessionId).toBeNull();
    });
  });

  describe('applyProviderRuntimeSettings', () => {
    it('persists the runtime fingerprint with runtime settings and keeps bindings across restart', async () => {
      const settingsPath = '.claudian/claudian-settings.json';
      const deferredMetadata = {
        id: 'runtime-settings-restart-session',
        providerId: 'codex' as const,
        title: 'Runtime settings restart session',
        createdAt: 1,
        lastActivityAt: 2,
        sessionId: 'codex-thread-id',
        providerState: { threadId: 'codex-thread-id' },
      };
      const files = installVaultFiles({
        [settingsPath]: JSON.stringify({
          model: '',
          providerConfigs: {
            codex: {
              enabled: true,
              environmentHash: '',
              environmentVariables: '',
            },
          },
          settingsProvider: 'codex',
        }),
      });

      await plugin.onload();
      const hostnameKey = getHostnameKey();
      await plugin.providerHost.applyProviderRuntimeSettings(['codex'], (settings) => {
        updateCodexProviderSettings(settings, {
          cliPathsByHost: { [hostnameKey]: '/custom/codex' },
          environmentVariables: 'OPENAI_BASE_URL=https://restart.example.test',
        });
      });

      const firstRunSettings = JSON.parse(files.get(settingsPath) ?? '{}');
      const fingerprint = firstRunSettings.providerConfigs.codex.environmentHash;
      expect(firstRunSettings.providerConfigs.codex.cliPathsByHost).toEqual({
        [hostnameKey]: '/custom/codex',
      });
      expect(fingerprint).toMatch(RUNTIME_INPUT_FINGERPRINT_PATTERN);

      plugin.onunload();
      const restartedPlugin = createPlugin();
      (restartedPlugin.loadData as Mock).mockResolvedValue({});
      const saveMetadataSpy = vi.spyOn(
        ConversationPersistenceStore.prototype,
        'saveMetadata',
      );
      const listSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockImplementation(async (options) => {
          options?.onBatch?.(deviceMetadataRecords(deferredMetadata));
          return {
            records: deviceMetadataRecords(deferredMetadata),
            complete: true,
            invalidMetadataCount: 0,
          };
        });
      const loadSourceSpy = mockMetadataSources(deferredMetadata);

      await restartedPlugin.onload();
      await restartedPlugin['sessionMetadata'].ensureAllLoaded();

      const restartedConversation = chatHostOf(restartedPlugin).getConversationMetadata(deferredMetadata.id);
      const restartedSettings = JSON.parse(files.get(settingsPath) ?? '{}');
      const deferredWrites = saveMetadataSpy.mock.calls.filter(
        ([metadata]) => metadata.id === deferredMetadata.id,
      );
      listSpy.mockRestore();
      loadSourceSpy.mockRestore();
      saveMetadataSpy.mockRestore();

      expect(restartedConversation).toEqual(expect.objectContaining({
        sessionId: 'codex-thread-id',
        providerState: { threadId: 'codex-thread-id' },
      }));
      expect(restartedSettings.providerConfigs.codex.environmentHash).toBe(fingerprint);
      expect(deferredWrites).toEqual([]);
    });

    it('advances the Grok fingerprint while keeping session bindings', async () => {
      await plugin.onload();
      const conversation = await createBoundConversation('grok', 'grok-session-id');
      await chatHostOf(plugin).updateConversation(conversation.id, {
        providerState: { sessionDirectory: '/tmp/grok/session-id' },
      });
      const hostnameKey = getHostnameKey();

      await plugin.providerHost.applyProviderRuntimeSettings(['grok'], (settings) => {
        updateGrokProviderSettings(settings, {
          cliPathsByHost: { [hostnameKey]: '/custom/grok' },
          enabled: true,
        });
      });

      const grokSettings = getGrokProviderSettings(plugin.settings);
      expect(grokSettings.environmentHash).toBe(grokEnvironmentHash(plugin.settings));
      expect(chatHostOf(plugin).getConversationMetadata(conversation.id)).toEqual(expect.objectContaining({
        sessionId: 'grok-session-id',
        providerState: { sessionDirectory: '/tmp/grok/session-id' },
      }));
      expect(ProviderSettingsCoordinator.reconcileProviders(plugin.settings, ['grok']).changed).toBe(false);
    });

    it.each(['apply', 'cleanup'])('commits runtime settings before surfacing a failed %s hook', async phase => {
      await plugin.onload();
      const hostnameKey = getHostnameKey();
      const fail = () => { throw new Error('resolver reset failed'); };
      if (phase === 'cleanup') {
        onTestFinished(plugin.executionLifecycleRegistry.registerTransitionHook('codex', { afterTransition: fail }));
      }

      await expect(plugin.providerHost.applyProviderRuntimeSettings(
        ['codex'],
        (settings) => {
          updateCodexProviderSettings(settings, {
            cliPathsByHost: { [hostnameKey]: '/custom/post-commit-codex' },
            environmentVariables: 'OPENAI_BASE_URL=https://post-commit.example.test',
          });
        },
        phase === 'apply' ? fail : undefined,
      )).rejects.toMatchObject({ committed: true, cause: new Error('resolver reset failed') });

      const codexSettings = getCodexProviderSettings(plugin.settings);
      expect(codexSettings.cliPathsByHost).toEqual({
        [hostnameKey]: '/custom/post-commit-codex',
      });
      expect(codexSettings.environmentHash).toMatch(RUNTIME_INPUT_FINGERPRINT_PATTERN);
    });
  });

  describe('ribbon icon callback', () => {
    it('reveals existing view when ribbon icon is clicked', async () => {
      await plugin.onload();
      const mockLeaf = { id: 'existing' };
      mockApp.workspace.getLeavesOfType.mockReturnValue([mockLeaf]);

      expect(plugin.addRibbonIcon).toHaveBeenCalledWith(
        'bot',
        'Open Claudian',
        expect.any(Function),
      );
      const ribbonCallback = (plugin.addRibbonIcon as Mock).mock.calls[0][2];
      await ribbonCallback();

      expect(mockApp.workspace.revealLeaf).toHaveBeenCalledWith(mockLeaf);
    });
  });

  describe('toggle chat view command', () => {
    async function runToggle() {
      const command = getRegisteredCommand('open-view');
      expect(command.name).toBe('Toggle chat view');
      await command.callback();
    }

    it('reveals and focuses a chat in the main area instead of closing it', async () => {
      await plugin.onload();
      const rootSplit = {};
      Object.assign(mockApp.workspace, { leftSplit: { collapsed: false }, rightSplit: { collapsed: false }, rootSplit });
      const leaf = {
        getRoot: () => rootSplit,
        view: { getTabManager: vi.fn(), focusActiveInput: vi.fn(), containerEl: { isShown: () => true } },
      };
      mockApp.workspace.getLeavesOfType.mockReturnValue([leaf]);

      await runToggle();

      expect(mockApp.workspace.revealLeaf).toHaveBeenCalledWith(leaf);
      expect(leaf.view.focusActiveInput).toHaveBeenCalledTimes(1);
      expect(mockApp.workspace.detachLeavesOfType).not.toHaveBeenCalled();
    });

    it('opens a chat when none exists', async () => {
      await plugin.onload();
      const rightLeaf = { setViewState: vi.fn().mockResolvedValue(undefined) };
      mockApp.workspace.getRightLeaf.mockReturnValue(rightLeaf);

      await runToggle();

      expect(rightLeaf.setViewState).toHaveBeenCalledWith({ type: VIEW_TYPE_CLAUDIAN, active: true });
      expect(mockApp.workspace.revealLeaf).toHaveBeenCalledWith(rightLeaf);
    });
  });

  it.each([
    ['focus-zen-mode-input', 'Toggle chat input focus'],
    ['toggle-zen-mode-history', 'Toggle zen mode history'],
  ])('registers %s for hotkey assignment', async (id, name) => {
    await plugin.onload();
    const command = getRegisteredCommand(id);
    expect(command.name).toBe(name);
    expect(command.checkCallback(true)).toBe(false);
  });

  describe('new-tab command', () => {
    it('routes current-tab commands to the focused view when several leaves exist', async () => {
      await plugin.onload();
      const makeView = (id: string) => {
        const manager = {
          getActiveTab: () => ({ state: { isStreaming: false } }),
          getActiveTabId: () => id,
          createNewConversation: vi.fn().mockResolvedValue(undefined),
        };
        return {
          getTabManager: () => manager,
          getCompactTabManager: () => manager,
          closeActiveTab: vi.fn(),
          prepareForPluginUnload: async () => undefined,
          manager,
        };
      };
      const first = { view: makeView('first-tab') };
      const focused = { view: makeView('focused-tab') };
      mockApp.workspace.getLeavesOfType.mockReturnValue([first, focused]);
      mockApp.workspace.getActiveViewOfType.mockReturnValue(focused.view);
      expect(getRegisteredCommand('close-current-tab').checkCallback(false)).toBe(true);
      expect(getRegisteredCommand('new-session').checkCallback(false)).toBe(true);
      expect(focused.view.closeActiveTab).toHaveBeenCalledTimes(1);
      expect(focused.view.manager.createNewConversation).toHaveBeenCalledTimes(1);
      expect(first.view.closeActiveTab).not.toHaveBeenCalled();
      expect(first.view.manager.createNewConversation).not.toHaveBeenCalled();
      mockApp.workspace.getActiveViewOfType.mockReturnValue(null);
      expect(chatHostOf(plugin).getView()).toBe(first.view);
    });

    it('delegates New to the focused view layout', async () => {
      await plugin.onload();

      const startNewConversation = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(viewsOf(plugin), 'getView').mockReturnValue(createUnopenedView({
        getTabManager: vi.fn().mockReturnValue({}),
        startNewConversation,
      }));

      const command = getRegisteredCommand('new-tab');
      expect(command.name).toBe('New');
      expect(command.checkCallback(false)).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(startNewConversation).toHaveBeenCalledTimes(1);
    });

    it('keeps replace and close tab commands out of dual mode', async () => {
      await plugin.onload();

      vi.spyOn(viewsOf(plugin), 'getView').mockReturnValue(createUnopenedView({
        getCompactTabManager: () => null,
        getTabManager: vi.fn().mockReturnValue({
          getActiveTab: vi.fn().mockReturnValue({ state: { isStreaming: false } }),
        }),
      }));

      const replaceCommand = getRegisteredCommand('new-session');
      const closeCommand = getRegisteredCommand('close-current-tab');
      expect(replaceCommand.name).toBe('Replace current conversation');
      expect(replaceCommand.checkCallback(true)).toBe(false);
      expect(closeCommand.checkCallback(true)).toBe(false);
    });

    it('offers tab renaming only while the compact tab bar is visible', async () => {
      await plugin.onload();

      const renameActiveTab = vi.fn().mockReturnValue(true);
      const view = {
        isTabBarVisible: vi.fn().mockReturnValue(true),
        renameActiveTab,
        getTabManager: vi.fn().mockReturnValue({}),
      };
      vi.spyOn(viewsOf(plugin), 'getView').mockReturnValue(createUnopenedView(view));
      const command = getRegisteredCommand('rename-current-tab');

      expect(command.name).toBe('Rename current tab');
      expect(command.checkCallback(true)).toBe(true);
      expect(renameActiveTab).not.toHaveBeenCalled();
      expect(command.checkCallback(false)).toBe(true);
      expect(renameActiveTab).toHaveBeenCalledTimes(1);

      view.isTabBarVisible.mockReturnValue(false);
      expect(command.checkCallback(true)).toBe(false);
      expect(renameActiveTab).toHaveBeenCalledTimes(1);
    });

    it('opens the view without creating a duplicate tab when no tab layout is persisted', async () => {
      await plugin.onload();

      const createNewTab = vi.fn().mockResolvedValue(undefined);
      const focusActiveInput = vi.fn();
      const mockView = createUnopenedView({
        createNewTab,
        focusActiveInput,
      });

      let viewOpened = false;
      vi.spyOn(viewsOf(plugin), 'activateView').mockImplementation(async () => {
        viewOpened = true;
      });
      vi.spyOn(viewsOf(plugin), 'getView').mockImplementation(() => (
        viewOpened ? mockView : null
      ));

      const command = getRegisteredCommand('new-tab');

      expect(command.checkCallback(true)).toBe(true);
      expect(command.checkCallback(false)).toBe(true);

      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(viewsOf(plugin).activateView).toHaveBeenCalledTimes(1);
      expect(createNewTab).not.toHaveBeenCalled();
      expect(focusActiveInput).toHaveBeenCalledTimes(1);
    });

    it('starts from the fresh runtime tab after reopening a persisted layout', async () => {
      (plugin.loadData as Mock).mockResolvedValue({
        tabManagerState: {
          openTabs: [
            { tabId: 'tab-1', conversationId: null },
          ],
          activeTabId: 'tab-1',
        },
      });

      await plugin.onload();

      const createNewTab = vi.fn().mockResolvedValue(undefined);
      const focusActiveInput = vi.fn();
      const mockView = createUnopenedView({
        createNewTab,
        focusActiveInput,
      });

      let viewOpened = false;
      vi.spyOn(viewsOf(plugin), 'activateView').mockImplementation(async () => {
        viewOpened = true;
      });
      vi.spyOn(viewsOf(plugin), 'getView').mockImplementation(() => (
        viewOpened ? mockView : null
      ));

      const command = getRegisteredCommand('new-tab');

      expect(command.checkCallback(true)).toBe(true);
      expect(command.checkCallback(false)).toBe(true);

      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(viewsOf(plugin).activateView).toHaveBeenCalledTimes(1);
      expect(createNewTab).not.toHaveBeenCalled();
      expect(focusActiveInput).toHaveBeenCalledTimes(1);
    });

    it('stays available regardless of the former tab limit', async () => {
      await plugin.onload();

      const mockView = createUnopenedView({
        getTabManager: vi.fn().mockReturnValue({
          canCreateTab: vi.fn().mockReturnValue(false),
        }),
      });

      vi.spyOn(viewsOf(plugin), 'getView').mockReturnValue(createUnopenedView(mockView));

      const command = getRegisteredCommand('new-tab');

      expect(command.checkCallback(true)).toBe(true);
    });

    it('keeps tab commands unavailable while a Claudian leaf view is not initialized', async () => {
      await plugin.onload();

      mockApp.workspace.getLeavesOfType.mockReturnValue([{ view: {} }]);

      for (const commandId of ['new-tab', 'new-session', 'close-current-tab']) {
        const command = getRegisteredCommand(commandId);

        expect(() => command.checkCallback(true)).not.toThrow();
        expect(command.checkCallback(true)).toBe(false);
      }
    });

    it('ignores the persisted runtime layout when checking new-tab availability', async () => {
      (plugin.loadData as Mock).mockResolvedValue({
        tabManagerState: {
          openTabs: [
            { tabId: 'tab-1', conversationId: null },
            { tabId: 'tab-2', conversationId: null },
            { tabId: 'tab-3', conversationId: null },
          ],
          activeTabId: 'tab-3',
        },
      });

      await plugin.onload();

      vi.spyOn(viewsOf(plugin), 'getView').mockReturnValue(null);

      const command = getRegisteredCommand('new-tab');

      expect(command.checkCallback(true)).toBe(true);
    });
  });

  describe('createConversation', () => {
    it('creates a retrievable blank conversation with a default title', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();

      expect(conv.id).toMatch(/^conv-\d+-[a-z0-9]+$/);
      expect(conv.messages).toEqual([]);
      expect(conv.sessionId).toBeNull();
      expect(conv.title).toBeTruthy();
      expect(conv.title.length).toBeGreaterThan(0);
      const fetched = await chatHostOf(plugin).getConversationById(conv.id);
      expect(fetched?.id).toBe(conv.id);
    });

    it('should store the selected model in conversation metadata', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation({ selectedModel: 'opus' });
      const fetched = await chatHostOf(plugin).getConversationById(conv.id);

      expect(conv.selectedModel).toBe('opus');
      expect(fetched?.selectedModel).toBe('opus');
    });

    it('should preserve custom selected models that are not in picker options', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation({
        providerId: 'codex',
        selectedModel: 'gpt-5.4-experimental',
      });
      const fetched = await chatHostOf(plugin).getConversationById(conv.id);

      expect(conv.selectedModel).toBe('gpt-5.4-experimental');
      expect(fetched?.selectedModel).toBe('gpt-5.4-experimental');
    });

    it('should lazily migrate missing selected model from usage metadata', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      delete (conv as { selectedModel?: string }).selectedModel;
      conv.usage = {
        model: 'opus',
        inputTokens: 1,
        contextTokens: 1,
        contextWindow: 200000,
        percentage: 1,
      };
      repositoryOf(plugin).replaceAll([conv]);
      const saveMetadataSpy = vi.spyOn(getConversationPersistence(plugin), 'saveMetadata');
      saveMetadataSpy.mockClear();

      const fetched = await chatHostOf(plugin).getConversationById(conv.id);

      expect(fetched?.selectedModel).toBe('opus');
      expect(saveMetadataSpy).toHaveBeenCalledWith(expect.objectContaining({
        selectedModel: 'opus',
      }));
    });

    it('should not permanently default legacy conversations with unknown model metadata', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      delete (conv as { selectedModel?: string }).selectedModel;
      repositoryOf(plugin).replaceAll([conv]);
      const saveMetadataSpy = vi.spyOn(getConversationPersistence(plugin), 'saveMetadata');
      saveMetadataSpy.mockClear();

      const fetched = await chatHostOf(plugin).getConversationById(conv.id);

      expect(fetched?.selectedModel).toBeUndefined();
      expect(saveMetadataSpy).not.toHaveBeenCalled();
    });

    // Note: Session management is now per-tab via TabManager
  });

  describe('switchConversation', () => {
    it('should switch to existing conversation', async () => {
      await plugin.onload();

      const conv1 = await chatHostOf(plugin).createConversation();
      await chatHostOf(plugin).createConversation(); // Create second conversation to switch from

      const result = await chatHostOf(plugin).getConversationById(conv1.id);

      expect(result?.id).toBe(conv1.id);
    });

    // Note: Session ID restoration is now handled per-tab via TabManager

    it('should return null for non-existent conversation', async () => {
      await plugin.onload();

      const result = await chatHostOf(plugin).getConversationById('non-existent-id');

      expect(result).toBeNull();
    });

    it('should preserve a conversation when local Claude history is missing', async () => {
      await plugin.onload();
      const conversation = await createBoundConversation('claude', 'session-removed-after-startup');
      const availabilitySpy = vi.mocked(sdkSession.locateSDKSessions)
        .mockImplementation(async (_vaultPath, sessionIds) => new Map(
          sessionIds.map(sessionId => [sessionId, { availability: 'missing' as const }]),
        ));

      const result = await chatHostOf(plugin).getConversationById(conversation.id);

      expect(availabilitySpy.mock.calls.some(([, ids]) => ids.includes('session-removed-after-startup'))).toBe(true);
      expect(result?.id).toBe(conversation.id);
      expect(chatHostOf(plugin).getConversationList()).toHaveLength(1);
      expect(mockApp.vault.adapter.remove).not.toHaveBeenCalledWith(
        `${getDeviceSessionsPath(getHostnameKey())}/${conversation.id}.meta.json`,
      );
      availabilitySpy.mockRestore();
    });

    it('keeps the binding of a Claude session found under a previous vault path', async () => {
      await plugin.onload();
      const conversation = await createBoundConversation('claude', 'session-from-previous-vault-path');
      const availabilitySpy = vi.mocked(sdkSession.locateSDKSessions)
        .mockImplementation(async (_vaultPath, sessionIds) => new Map(sessionIds.map(sessionId => [sessionId, {
          availability: 'relocated' as const,
          sessionPath: '/old-project/session-from-previous-vault-path.jsonl',
        }])));
      const loadSpy = vi.spyOn(sdkSession, 'loadSDKSessionMessages')
        .mockResolvedValue({ messages: [], skippedLines: 0 });

      const result = await chatHostOf(plugin).getConversationById(conversation.id);

      expect(availabilitySpy.mock.calls.some(([, ids]) => ids.includes('session-from-previous-vault-path'))).toBe(true);
      expect(result?.id).toBe(conversation.id);
      expect(chatHostOf(plugin).getConversationList()).toHaveLength(1);
      // A vault move keeps the binding: Claude Code resumes a session saved under another project directory.
      expect(result?.sessionId).toBe('session-from-previous-vault-path');
      expect(result?.providerState?.previousProviderSessionIds).toBeUndefined();
      expect(mockApp.vault.adapter.remove).not.toHaveBeenCalledWith(
        `${getDeviceSessionsPath(getHostnameKey())}/${conversation.id}.meta.json`,
      );
      availabilitySpy.mockRestore();
      loadSpy.mockRestore();
    });

  });

  describe('deleteConversation', () => {
    it('should delete conversation by ID', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      const convId = conv.id;

      // Create another so we have at least one left
      await chatHostOf(plugin).createConversation();

      await chatHostOf(plugin).deleteConversation(convId);

      const list = chatHostOf(plugin).getConversationList();
      expect(list.find(c => c.id === convId)).toBeUndefined();
    });

    it('should allow deleting last conversation without recreating', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      await chatHostOf(plugin).deleteConversation(conv.id);

      const list = chatHostOf(plugin).getConversationList();
      expect(list).toEqual([]);
    });

    it('does not expose or invoke provider-native session deletion', async () => {
      await plugin.onload();
      const conv = await createBoundConversation('claude', 'provider-session-1');

      await chatHostOf(plugin).deleteConversation(conv.id);

      expect('deleteSDKSession' in sdkSession).toBe(false);
      expect(chatHostOf(plugin).getConversationList().find(item => item.id === conv.id)).toBeUndefined();
    });

    it('resets each view through its tab owner when deleting a conversation', async () => {
      await plugin.onload();
      const conv = await chatHostOf(plugin).createConversation();
      const resetConversationTabs = vi.fn().mockResolvedValue(undefined);
      mockApp.workspace.getLeavesOfType.mockReturnValue([{
        view: { notifyConversationListChanged: vi.fn(), getTabManager: () => ({ resetConversationTabs }) },
      }]);
      await chatHostOf(plugin).deleteConversation(conv.id);
      expect(resetConversationTabs).toHaveBeenCalledWith(conv.id);
    });

    it('attempts every view and retries failed deletion associations', async () => {
      await plugin.onload();
      const conv = await chatHostOf(plugin).createConversation();
      const first = vi.fn().mockRejectedValueOnce(new Error('first tab failed')).mockResolvedValue(undefined);
      const second = vi.fn().mockResolvedValue(undefined);
      mockApp.workspace.getLeavesOfType.mockReturnValue([first, second].map(resetConversationTabs => ({
        view: { notifyConversationListChanged: vi.fn(), getTabManager: () => ({ resetConversationTabs }) },
      })));
      await expect(chatHostOf(plugin).deleteConversation(conv.id)).rejects.toThrow('first tab failed');
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(1);
      expect(chatHostOf(plugin).getConversationList().find(item => item.id === conv.id)).toBeUndefined();
      await expect(chatHostOf(plugin).deleteConversation(conv.id)).resolves.toBeUndefined();
      expect(first).toHaveBeenCalledTimes(2);
      expect(second).toHaveBeenCalledTimes(2);
    });

    it('deletes an idle session whose detached model is being evicted', async () => {
      await plugin.onload();
      const conv = await chatHostOf(plugin).createConversation();
      const pool = chatHostOf(plugin).sessionRuntimes;
      const { attachment } = pool.acquire({ conversationId: conv.id, providerId: conv.providerId, draftModel: null }, { reveal: () => undefined });
      const runtime = attachment.runtime;
      await runtime.ensureModel();
      const resetConversationTabs = vi.fn(async () => {
        // The tab owner detaches the session, then yields while tearing down its presentation.
        pool.release(attachment);
        for (let tick = 0; tick < 5; tick++) await new Promise(resolve => setTimeout(resolve, 0));
      });
      mockApp.workspace.getLeavesOfType.mockReturnValue([{
        view: { notifyConversationListChanged: vi.fn(), getTabManager: () => ({ resetConversationTabs }) },
      }]);

      const settled = vi.fn();
      void chatHostOf(plugin).deleteConversation(conv.id).then(settled, settled);
      await waitForCondition(() => settled.mock.calls.length > 0);

      expect(settled).toHaveBeenCalledWith(undefined);
      expect(pool.get(conv.id)).toBeNull();
      expect(runtime.isDisposed).toBe(true);
      expect(chatHostOf(plugin).getConversationList().find(item => item.id === conv.id)).toBeUndefined();
    });
  });

  describe('renameConversation', () => {
    it('should rename conversation', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();

      await chatHostOf(plugin).renameConversation(conv.id, 'New Title');

      const updated = await chatHostOf(plugin).getConversationById(conv.id);
      expect(updated?.title).toBe('New Title');
    });

    it('should use default title if empty string provided', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();

      await chatHostOf(plugin).renameConversation(conv.id, 'Before whitespace rename');
      await chatHostOf(plugin).renameConversation(conv.id, '   ');

      const updated = await chatHostOf(plugin).getConversationById(conv.id);
      expect(updated?.title.trim()).toBeTruthy();
      expect(updated?.title).toBe(updated?.title.trim());
      expect(updated?.title).not.toBe('Before whitespace rename');
    });

    it('notifies every open view after conversation list mutations', async () => {
      await plugin.onload();
      const firstView = {
        getTabManager: vi.fn().mockReturnValue(null),
        notifyConversationListChanged: vi.fn(),
      };
      const secondView = {
        getTabManager: vi.fn().mockReturnValue(null),
        notifyConversationListChanged: vi.fn(),
      };
      vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue([
        createUnopenedView(firstView),
        createUnopenedView(secondView),
      ]);

      const conversation = await chatHostOf(plugin).createConversation();
      const other = await chatHostOf(plugin).createConversation();
      await chatHostOf(plugin).renameConversation(conversation.id, 'Renamed');
      // Batch mutations refresh once regardless of how many sessions they change.
      const batch = [conversation.id, other.id];
      await chatHostOf(plugin).conversationLifecycle.setPinned(batch, true);
      await expect(chatHostOf(plugin).conversationLifecycle.archiveIf(batch, () => true)).resolves.toBe(2);
      await chatHostOf(plugin).conversationLifecycle.restore(batch);
      await chatHostOf(plugin).deleteConversation(conversation.id);

      expect(chatHostOf(plugin).getConversationList().find(({ id }) => id === other.id)).toMatchObject({ isArchived: false });
      expect(firstView.notifyConversationListChanged).toHaveBeenCalledTimes(7);
      expect(secondView.notifyConversationListChanged).toHaveBeenCalledTimes(7);
    });

    it('keeps a committed Conversation when an open view projection fails', async () => {
      await plugin.onload();
      const healthyView = {
        getTabManager: vi.fn().mockReturnValue(null),
        notifyConversationListChanged: vi.fn(),
      };
      const failingView = {
        getTabManager: vi.fn().mockReturnValue(null),
        notifyConversationListChanged: vi.fn(() => {
          throw new Error('detached view');
        }),
      };
      vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue([
        createUnopenedView(failingView),
        createUnopenedView(healthyView),
      ]);

      const conversation = await chatHostOf(plugin).createConversation({
        linkedContentPath: 'Projects/Plan.md',
      });

      const { messages: _messages, ...metadata } = conversation;
      expect(chatHostOf(plugin).getConversationMetadata(conversation.id)).toEqual(metadata);
      expect(healthyView.notifyConversationListChanged).toHaveBeenCalledTimes(1);
    });
  });

  describe('setConversationArchived', () => {
    const archivedFlags = (mock: Mock) => mock.mock.calls.map(
      ([changes]) => changes.map((change: { isArchived: boolean }) => change.isArchived),
    );

    it('mirrors archive and restore onto the native Codex thread', async () => {
      await plugin.onload();
      const setSessionsArchived = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(codexProviderRegistration.workspace, 'initialize').mockResolvedValue({ sessionArchive: { setSessionsArchived } });
      const conversation = await createBoundConversation('codex', 'thread-1');

      await chatHostOf(plugin).conversationLifecycle.setArchived(conversation.id, true);
      await chatHostOf(plugin).conversationLifecycle.setArchived(conversation.id, true);
      await chatHostOf(plugin).conversationLifecycle.setArchived(conversation.id, false);

      expect(setSessionsArchived.mock.calls).toEqual([
        [[{ conversation: expect.objectContaining({ sessionId: 'thread-1' }), isArchived: true }]],
        [[{ conversation: expect.objectContaining({ sessionId: 'thread-1' }), isArchived: false }]],
      ]);
    });

    it('mirrors bulk archive and restore in one native batch', async () => {
      await plugin.onload();
      const setSessionsArchived = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(codexProviderRegistration.workspace, 'initialize').mockResolvedValue({ sessionArchive: { setSessionsArchived } });
      const first = await createBoundConversation('codex', 'thread-1');
      const second = await createBoundConversation('codex', 'thread-2');

      await expect(chatHostOf(plugin).conversationLifecycle.archiveIf([first.id, second.id], () => true)).resolves.toBe(2);
      await chatHostOf(plugin).conversationLifecycle.restore([first.id, second.id]);

      expect(archivedFlags(setSessionsArchived)).toEqual([[true, true], [false, false]]);
    });

    it('applies native archive operations in local commit order', async () => {
      await plugin.onload();
      let releaseArchive!: () => void;
      const setSessionsArchived = vi.fn()
        .mockImplementationOnce(() => new Promise<void>((resolve) => { releaseArchive = resolve; }))
        .mockResolvedValue(undefined);
      vi.spyOn(codexProviderRegistration.workspace, 'initialize').mockResolvedValue({ sessionArchive: { setSessionsArchived } });
      const conversation = await createBoundConversation('codex', 'thread-1');

      const archive = chatHostOf(plugin).conversationLifecycle.setArchived(conversation.id, true);
      await waitForCondition(() => setSessionsArchived.mock.calls.length === 1);
      const restore = chatHostOf(plugin).conversationLifecycle.setArchived(conversation.id, false);
      await waitForCondition(() => chatHostOf(plugin).getConversationMetadata(conversation.id)?.isArchived === false);
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(setSessionsArchived).toHaveBeenCalledTimes(1);
      releaseArchive();
      await Promise.all([archive, restore]);
      expect(archivedFlags(setSessionsArchived)).toEqual([[true], [false]]);
    });

    it('finishes admitted native archive work before disposing provider services', async () => {
      await plugin.onload();
      let releaseArchive!: () => void;
      const setSessionsArchived = vi.fn(() => new Promise<void>((resolve) => { releaseArchive = resolve; }));
      vi.spyOn(codexProviderRegistration.workspace, 'initialize').mockResolvedValue({ sessionArchive: { setSessionsArchived } });
      const disposeWorkspaces = vi.spyOn(ProviderWorkspaceRegistry, 'disposeInitialized');
      const conversation = await createBoundConversation('codex', 'thread-1');
      const archive = chatHostOf(plugin).conversationLifecycle.setArchived(conversation.id, true);
      await waitForCondition(() => setSessionsArchived.mock.calls.length === 1);

      plugin.onunload();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(disposeWorkspaces).not.toHaveBeenCalled();

      releaseArchive();
      await Promise.all([archive, plugin['applicationShutdownPromise']]);
      expect(disposeWorkspaces).toHaveBeenCalledTimes(1);
      expect(Notice).not.toHaveBeenCalledWith(expect.stringContaining('could not archive or restore'));
    });

    it('keeps the local archive when the native archive fails', async () => {
      await plugin.onload();
      vi.spyOn(codexProviderRegistration.workspace, 'initialize').mockResolvedValue({
        sessionArchive: { setSessionsArchived: vi.fn().mockRejectedValue(new Error('codex unavailable')) },
      });
      const conversation = await createBoundConversation('codex', 'thread-1');

      await chatHostOf(plugin).conversationLifecycle.setArchived(conversation.id, true);

      expect(chatHostOf(plugin).getConversationMetadata(conversation.id)?.isArchived).toBe(true);
      expect(Notice).toHaveBeenCalledWith('Codex could not archive or restore its sessions: codex unavailable');
    });

    it('does not initialize providers without native session archive', async () => {
      await plugin.onload();
      const ensureInitialized = vi.spyOn(ProviderWorkspaceRegistry, 'ensureInitialized');
      const conversation = await createBoundConversation('claude', 'session-1');
      ensureInitialized.mockClear();

      await chatHostOf(plugin).conversationLifecycle.setArchived(conversation.id, true);

      expect(chatHostOf(plugin).getConversationMetadata(conversation.id)?.isArchived).toBe(true);
      expect(ensureInitialized).not.toHaveBeenCalled();
    });
  });

  describe('Linked content path events', () => {
    async function detachedLinkedContentSession() {
      mockApp.vault.getAbstractFileByPath = vi.fn().mockReturnValue(null);
      const host = chatHostOf();
      const conversation = await host.createConversation({ linkedContentPath: 'Projects/Old/Plan.md' });
      const { attachment } = host.sessionRuntimes.acquire({ conversationId: conversation.id, providerId: conversation.providerId, draftModel: null }, { reveal: () => undefined });
      const model = attachment.runtime.model;
      await model.hydrate();
      void attachment.runtime.turns.run(signal => new Promise<void>(resolve => signal.addEventListener('abort', () => resolve())));
      host.sessionRuntimes.release(attachment);
      const linked = model.linkedContentController;
      vi.spyOn(linked, 'handleCreated');
      vi.spyOn(linked, 'handleDeleted');
      vi.spyOn(linked, 'handleRenamed');
      return linked;
    }

    it('coalesces vault refreshes while delivering every path event immediately', async () => {
      await plugin.onload();
      const linked = await detachedLinkedContentSession();
      const second = await detachedLinkedContentSession();
      const view = { notifyConversationListChanged: vi.fn() };
      vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue([createUnopenedView(view)]);
      const listener = mockApp.vault.on.mock.calls.find((call: unknown[]) => call[0] === 'create')![1];
      for (let index = 0; index < 20; index++) listener(Object.assign(new TFile(), { path: `note-${index}.md` }));
      expect(linked.handleCreated).toHaveBeenCalledTimes(20);
      expect(second.handleCreated).toHaveBeenCalledTimes(20);
      expect(view.notifyConversationListChanged).not.toHaveBeenCalled();
      await new Promise(resolve => window.setTimeout(resolve, 75));
      expect(view.notifyConversationListChanged).toHaveBeenCalledTimes(1);
    });

    it('registers Vault create, rename, and delete listeners', async () => {
      await plugin.onload();

      expect(mockApp.vault.on).toHaveBeenCalledWith('create', expect.any(Function));
      expect(mockApp.vault.on).toHaveBeenCalledWith('rename', expect.any(Function));
      expect(mockApp.vault.on).toHaveBeenCalledWith('delete', expect.any(Function));
    });

    it('rewrites linked file and folder paths without changing activity timestamps', async () => {
      await plugin.onload();
      const fileConversation = await chatHostOf(plugin).createConversation({
        linkedContentPath: 'Notes/Old.md',
      });
      const folderConversation = await chatHostOf(plugin).createConversation({
        linkedContentPath: 'Projects/Old/Plan.md',
      });
      const fileUpdatedAt = fileConversation.lastActivityAt;
      const folderUpdatedAt = folderConversation.lastActivityAt;
      await chatHostOf(plugin).setLinkedContentPinned('Notes/Old.md', true);
      await chatHostOf(plugin).setLinkedContentPinned('Projects/Old/Plan.md', true);

      await plugin['vaultContentEvents'].handleRename(
        Object.assign(new TFile(), { path: 'Notes/New.md' }),
        'Notes/Old.md',
      );
      await plugin['vaultContentEvents'].handleRename(
        Object.assign(new TFolder(), { path: 'Projects/New' }),
        'Projects/Old',
      );

      expect(chatHostOf(plugin).getConversationMetadata(fileConversation.id)).toMatchObject({
        linkedContentPath: 'Notes/New.md',
        lastActivityAt: fileUpdatedAt,
      });
      expect(chatHostOf(plugin).getConversationMetadata(folderConversation.id)).toMatchObject({
        linkedContentPath: 'Projects/New/Plan.md',
        lastActivityAt: folderUpdatedAt,
      });
      expect(plugin.settings.pinnedLinkedContentPaths).toEqual([
        'Notes/New.md',
        'Projects/New/Plan.md',
      ]);
    });

    it.each(['queued', 'persisting'] as const)('applies a rename during %s creation once, preserving a later conversation at the reused path', async phase => {
      await plugin.onload();
      mockApp.workspace.getActiveFile = vi.fn().mockReturnValue(null);
      mockApp.vault.getAbstractFileByPath = vi.fn().mockReturnValue(null);
      const host = chatHostOf();
      const { attachment } = host.sessionRuntimes.acquire(
        { conversationId: null, providerId: 'claude', draftModel: null },
        { reveal: () => undefined },
      );
      const model = attachment.runtime.model;
      await model.hydrate();
      const linked = model.linkedContentController;
      linked.selectExplicit('Notes/Old.md');
      const token = linked.beginSubmission();
      const persistence = getConversationPersistence(plugin);
      const save = persistence.saveMetadata.bind(persistence);
      let releaseWrite!: () => void;
      const saveSpy = vi.spyOn(persistence, 'saveMetadata').mockImplementationOnce(async (...args) => {
        await new Promise<void>(resolve => { releaseWrite = resolve; });
        await save(...args);
      });
      const blocking = phase === 'queued' ? host.createConversation() : undefined;
      if (blocking) await waitForCondition(() => Boolean(releaseWrite));
      const creating = model.conversationController.createConversation(token, { providerId: 'claude' });
      if (!blocking) await waitForCondition(() => Boolean(releaseWrite));
      const renaming = plugin['vaultContentEvents'].handleRename(
        Object.assign(new TFile(), { path: 'Notes/New.md' }), 'Notes/Old.md',
      );
      // A separate new file/conversation can reuse the old path after the Vault event.
      const laterCreation = host.createConversation({ linkedContentPath: 'Notes/Old.md' });
      releaseWrite();
      const [, , , later] = await Promise.all([blocking, creating, renaming, laterCreation]);

      const createdId = attachment.runtime.conversationId!;
      expect(host.getConversationMetadata(createdId)?.linkedContentPath).toBe('Notes/New.md');
      expect(linked.getSnapshot()).toEqual({ mode: 'locked', path: 'Notes/New.md' });
      expect(token.path).toBe('Notes/Old.md');
      expect(host.getConversationMetadata(later.id)?.linkedContentPath).toBe('Notes/Old.md');
      expect(saveSpy.mock.calls.filter(([metadata]) => metadata.id === createdId).at(-1)?.[0].linkedContentPath)
        .toBe('Notes/New.md');
      expect(saveSpy.mock.calls.filter(([metadata]) => metadata.id === later.id).at(-1)?.[0].linkedContentPath)
        .toBe('Notes/Old.md');
      host.sessionRuntimes.release(attachment);
    });

    it('removes deleted file and folder paths from pinned Linked content', async () => {
      await plugin.onload();
      await chatHostOf(plugin).setLinkedContentPinned('Notes/Plan.md', true);
      await chatHostOf(plugin).setLinkedContentPinned('Projects/Archive/One.md', true);
      await chatHostOf(plugin).setLinkedContentPinned('Projects/Archive/Two.md', true);

      await plugin['vaultContentEvents'].handleDelete(
        Object.assign(new TFile(), { path: 'Notes/Plan.md' }),
      );
      await plugin['vaultContentEvents'].handleDelete(
        Object.assign(new TFolder(), { path: 'Projects/Archive' }),
      );

      expect(plugin.settings.pinnedLinkedContentPaths).toEqual([]);
    });

    it('invalidates open history projections when unpinned targets disappear or reappear', async () => {
      await plugin.onload();
      const linked = await detachedLinkedContentSession();
      const view = {
        notifyConversationListChanged: vi.fn(),
      };
      vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue([createUnopenedView(view)]);

      await plugin['vaultContentEvents'].handleDelete(
        Object.assign(new TFile(), { path: 'Notes/Unpinned.md' }),
      );

      expect(linked.handleDeleted).toHaveBeenCalledWith(
        'Notes/Unpinned.md',
        false,
      );
      await new Promise(resolve => window.setTimeout(resolve, 75));
      expect(view.notifyConversationListChanged).toHaveBeenCalledTimes(1);

      const createListener = mockApp.vault.on.mock.calls.find(
        (call: unknown[]) => call[0] === 'create',
      )?.[1];
      expect(createListener).toEqual(expect.any(Function));
      createListener(Object.assign(new TFile(), { path: 'Notes/Unpinned.md' }));

      expect(linked.handleCreated).toHaveBeenCalledWith('Notes/Unpinned.md');
      await new Promise(resolve => window.setTimeout(resolve, 75));
      expect(view.notifyConversationListChanged).toHaveBeenCalledTimes(2);
    });

    it('refreshes a committed rename even when pinned-settings cleanup fails', async () => {
      await plugin.onload();
      const conversation = await chatHostOf(plugin).createConversation({ linkedContentPath: 'Notes/Old.md' });
      const view = { handleLinkedContentRenamed: vi.fn(), notifyConversationListChanged: vi.fn() };
      vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue([createUnopenedView(view)]);
      vi.spyOn(PinnedLinkedContentPathCoordinator.prototype, 'rewritePaths')
        .mockRejectedValueOnce(new Error('settings unavailable'));
      await expect(plugin['vaultContentEvents'].handleRename(Object.assign(new TFile(), { path: 'Notes/New.md' }), 'Notes/Old.md'))
        .rejects.toThrow('settings unavailable');
      expect(chatHostOf(plugin).getConversationMetadata(conversation.id)?.linkedContentPath).toBe('Notes/New.md');
      await new Promise(resolve => window.setTimeout(resolve, 75));
      expect(view.notifyConversationListChanged).toHaveBeenCalledTimes(1);
    });

    it('invalidates deleted targets even when pinned-settings cleanup fails', async () => {
      await plugin.onload();
      const linked = await detachedLinkedContentSession();
      const view = {
        notifyConversationListChanged: vi.fn(),
      };
      vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue([createUnopenedView(view)]);
      vi.spyOn(PinnedLinkedContentPathCoordinator.prototype, 'removePaths')
        .mockRejectedValueOnce(new Error('settings unavailable'));

      await expect(plugin['vaultContentEvents'].handleDelete(
        Object.assign(new TFile(), { path: 'Notes/Unpinned.md' }),
      )).rejects.toThrow('settings unavailable');

      expect(linked.handleDeleted).toHaveBeenCalledWith(
        'Notes/Unpinned.md',
        false,
      );
      await new Promise(resolve => window.setTimeout(resolve, 75));
      expect(view.notifyConversationListChanged).toHaveBeenCalledTimes(1);
    });
  });

  describe('updateConversation', () => {
    it('keeps Linked content creation-only and routes Vault renames explicitly', async () => {
      await plugin.onload();
      const notifyConversationListChanged = vi.fn();
      vi.spyOn(viewsOf(plugin), 'getAllViews').mockReturnValue([createUnopenedView({
        notifyConversationListChanged,
      })]);

      const conv = await chatHostOf(plugin).createConversation({
        linkedContentPath: 'Projects/Initial.md',
      });

      expect(chatHostOf(plugin).getConversationList().find(({ id }) => id === conv.id)?.linkedContentPath)
        .toBe('Projects/Initial.md');
      notifyConversationListChanged.mockClear();

      await expect((chatHostOf(plugin).updateConversation)(conv.id, {
        linkedContentPath: 'Projects/Updated.md',
      } as unknown as Parameters<ClaudianChatFeatureHost['updateConversation']>[1])).rejects.toThrow('immutable fields');

      await plugin['vaultContentEvents'].handleRename(
        Object.assign(new TFile(), { path: 'Projects/Updated.md' }), 'Projects/Initial.md',
      );
      await new Promise(resolve => window.setTimeout(resolve, 75));

      expect(chatHostOf(plugin).getConversationList().find(({ id }) => id === conv.id)?.linkedContentPath)
        .toBe('Projects/Updated.md');
      expect(notifyConversationListChanged).toHaveBeenCalledTimes(1);

      notifyConversationListChanged.mockClear();
      await chatHostOf(plugin).updateConversation(conv.id, {
        lastActivityAt: 1234,
        titleGenerationStatus: 'failed',
      });

      expect(chatHostOf(plugin).getConversationList().find(({ id }) => id === conv.id)).toMatchObject({
        lastActivityAt: 1234,
        titleGenerationStatus: 'failed',
      });
      expect(notifyConversationListChanged).toHaveBeenCalledTimes(1);
    });

    it('should preserve image data in retained conversation history', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      const messages = [
        { id: 'msg-plain', role: 'user' as const, content: 'Hello', timestamp: Date.now() },
        {
          id: 'msg-1',
          role: 'user' as const,
          content: 'See attached image',
          timestamp: Date.now(),
          images: [
            {
              id: 'img-1',
              name: 'pasted.png',
              mediaType: 'image/png' as const,
              data: 'YmFzZTY0',
              size: 10,
              source: 'paste' as const,
            },
          ],
        },
      ];

      // History kept for a conversation no session has loaded, such as a new fork.
      await chatHostOf(plugin).updateConversation(conv.id, { messages }, { retainHistory: true });

      const updated = await chatHostOf(plugin).getConversationById(conv.id);
      expect(updated?.messages).toEqual(messages);
      expect(updated?.messages[1].images?.[0].data).toBe('YmFzZTY0');
    });

    it('should update conversation sessionId', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();

      await chatHostOf(plugin).updateConversation(conv.id, { sessionId: 'new-session-id' });

      const updated = await chatHostOf(plugin).getConversationById(conv.id);
      expect(updated?.sessionId).toBe('new-session-id');
    });

    it('should preserve lastActivityAt for metadata-only updates', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      const originalLastActivityAt = conv.lastActivityAt;

      await chatHostOf(plugin).updateConversation(conv.id, { title: 'Changed' });

      const updated = await chatHostOf(plugin).getConversationById(conv.id);
      expect(updated?.lastActivityAt).toBe(originalLastActivityAt);
    });
  });

  describe('auto-archive inactive sessions', () => {
    const clock = testClock();
    const inactiveFor = (days: number): number => clock().getTime() - days * 86_400_000;
    const sessions = [
      { id: 'stale-session', providerId: 'claude' as const, title: 'Stale', createdAt: inactiveFor(21), lastActivityAt: inactiveFor(20) },
      { id: 'recent-session', providerId: 'claude' as const, title: 'Recent', createdAt: inactiveFor(3), lastActivityAt: inactiveFor(2) },
      { id: 'pinned-stale-session', providerId: 'claude' as const, title: 'Pinned', createdAt: inactiveFor(21), lastActivityAt: inactiveFor(20), isPinned: true },
      { id: 'second-stale-session', providerId: 'claude' as const, title: 'Second stale', createdAt: inactiveFor(31), lastActivityAt: inactiveFor(30) },
    ];

    async function loadAllSessions(
      settings: Record<string, unknown>,
      seeded: ReadonlyArray<(typeof sessions)[number] & { projectId?: string }> = sessions,
    ): Promise<Map<string, string>> {
      const files = installVaultFiles({ '.claudian/claudian-settings.json': JSON.stringify(settings) });
      vi.spyOn(SessionStorage.prototype, 'scan').mockImplementation(async (options) => {
        options?.onBatch?.(deviceMetadataRecords(...seeded));
        return { records: deviceMetadataRecords(...seeded), complete: true, invalidMetadataCount: 0 };
      });
      mockMetadataSources(...seeded);
      await plugin.onload();
      await plugin['sessionMetadata'].ensureAllLoaded();
      await new Promise(resolve => setImmediate(resolve));
      return files;
    }

    const archivedIds = (): string[] => chatHostOf(plugin).getConversationList()
      .filter(conversation => conversation.isArchived)
      .map(conversation => conversation.id);

    it('archives unpinned sessions past the threshold once all metadata has loaded', async () => {
      const files = await loadAllSessions({ sessionAutoArchiveAfter: '14d' });

      expect(archivedIds()).toEqual(['stale-session', 'second-stale-session']);
      const persisted = JSON.parse(
        files.get(`${getDeviceSessionsPath(getHostnameKey())}/stale-session.meta.json`) ?? '{}',
      );
      expect(persisted.isArchived).toBe(true);
      expect(Notice).toHaveBeenCalledWith('Auto-archived 2 inactive sessions');
    });

    it('skips sessions held by a deferred chat pane that has not mounted its view', async () => {
      mockApp.workspace.getLeavesOfType.mockImplementation((type: string) => (
        type === VIEW_TYPE_CLAUDIAN
          ? [{
              view: {},
              getViewState: () => ({
                type: VIEW_TYPE_CLAUDIAN,
                state: {
                  tabWorkspace: {
                    version: 1,
                    openTabs: [{ tabId: 'deferred-tab', conversationId: 'stale-session' }],
                    activeTabId: 'deferred-tab',
                  },
                },
              }),
            }]
          : []
      ));

      await loadAllSessions({ sessionAutoArchiveAfter: '14d' });

      // The unheld stale session proves the scan ran.
      expect(archivedIds()).toEqual(['second-stale-session']);
    });

    it('does not archive a session whose pin was still being saved when the scan ran', async () => {
      const files = await loadAllSessions({});
      const stalePath = `${getDeviceSessionsPath(getHostnameKey())}/stale-session.meta.json`;
      let releasePinWrite!: () => void;
      const pinWriteGate = new Promise<void>((resolve) => { releasePinWrite = resolve; });
      const write = mockApp.vault.adapter.write.getMockImplementation()!;
      let isFirstStaleWrite = true;
      mockApp.vault.adapter.write.mockImplementation(async (path: string, content: string) => {
        if (path === stalePath && isFirstStaleWrite) {
          isFirstStaleWrite = false;
          await pinWriteGate;
        }
        return write(path, content);
      });

      const pin = chatHostOf(plugin).conversationLifecycle.setPinned(['stale-session'], true);
      await chatHostOf(plugin).mutateSettings((settings) => { settings.sessionAutoArchiveAfter = '7d'; });
      await new Promise(resolve => setImmediate(resolve));
      releasePinWrite();
      await pin;
      await new Promise(resolve => setImmediate(resolve));

      const stale = chatHostOf(plugin).getConversationList().find(({ id }) => id === 'stale-session');
      expect(stale).toMatchObject({ isPinned: true });
      expect(stale?.isArchived).not.toBe(true);
      // The unheld stale session proves the scan ran.
      expect(archivedIds()).toEqual(['second-stale-session']);
      expect(JSON.parse(files.get(stalePath) ?? '{}')).toMatchObject({ isPinned: true });
    });

    it('leaves sessions alone while off and archives when the setting is enabled', async () => {
      await loadAllSessions({});
      expect(archivedIds()).toEqual([]);

      await chatHostOf(plugin).mutateSettings((settings) => { settings.sessionAutoArchiveAfter = '7d'; });
      await new Promise(resolve => setImmediate(resolve));

      expect(archivedIds()).toEqual(['stale-session', 'second-stale-session']);
    });

    it('skips sessions in a project unless project sessions are included', async () => {
      vi.spyOn(ProjectStore.prototype, 'load').mockResolvedValue({
        records: [{
          id: 'ongoing', name: 'Ongoing', instructions: '', memoryPath: 'Ongoing.md',
          isPinned: false, isArchived: false, createdAt: inactiveFor(40),
        }],
        invalidCount: 0,
      });
      await loadAllSessions({ sessionAutoArchiveAfter: '14d' }, sessions.map(session => (
        session.id === 'stale-session' ? { ...session, projectId: 'ongoing' } : session
      )));

      expect(archivedIds()).toEqual(['second-stale-session']);

      await chatHostOf(plugin).mutateSettings((settings) => { settings.sessionAutoArchiveProjectSessions = true; });
      await new Promise(resolve => setImmediate(resolve));

      expect(archivedIds()).toEqual(['stale-session', 'second-stale-session']);
    });
  });

  describe('Multi-session message loading', () => {
    it('should preserve previousProviderSessionIds through conversation updates', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      await chatHostOf(plugin).updateConversation(conv.id, {
        providerState: {
          providerSessionId: 'session-B',
          previousProviderSessionIds: ['session-A'],
        },
      });

      const updated = await chatHostOf(plugin).getConversationById(conv.id);
      expect((updated?.providerState)?.previousProviderSessionIds).toEqual(['session-A']);
      expect((updated?.providerState)?.providerSessionId).toBe('session-B');

      // Further update should preserve previousProviderSessionIds
      await chatHostOf(plugin).updateConversation(conv.id, {
        title: 'Updated Title',
      });

      const afterTitleUpdate = await chatHostOf(plugin).getConversationById(conv.id);
      expect((afterTitleUpdate?.providerState)?.previousProviderSessionIds).toEqual(['session-A']);
    });

    it('should handle empty previousProviderSessionIds array', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      await chatHostOf(plugin).updateConversation(conv.id, {
        providerState: {
          providerSessionId: 'session-A',
          previousProviderSessionIds: [],
        },
      });

      const updated = await chatHostOf(plugin).getConversationById(conv.id);
      expect((updated?.providerState)?.previousProviderSessionIds).toEqual([]);
    });
  });

  describe('loadSdkMessagesForConversation - fork branch', () => {
    it('should repair blank image data from Claude SDK history during hydration', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      await chatHostOf(plugin).updateConversation(conv.id, {
        messages: [
          {
            id: 'user-with-image',
            role: 'user',
            content: 'See attached image',
            timestamp: 1000,
            images: [{
              id: 'img-blank',
              name: 'pasted.png',
              mediaType: 'image/png',
              data: '',
              size: 0,
              source: 'paste',
            }],
          },
        ],
      }, { retainHistory: true });
      await chatHostOf(plugin).updateConversation(conv.id, {
        providerState: {
          providerSessionId: 'session-with-image',
        },
      });

      const loadSpy = vi.spyOn(sdkSession, 'loadSDKSessionMessages').mockResolvedValue({
        messages: [
          {
            id: 'user-with-image',
            role: 'user',
            content: 'See attached image',
            timestamp: 1000,
            images: [{
              id: 'sdk-img-user-with-image-0',
              name: 'image-1',
              mediaType: 'image/png',
              data: 'aGVsbG8=',
              size: 5,
              source: 'paste',
            }],
          },
        ],
        skippedLines: 0,
      });

      const loaded = await chatHostOf(plugin).getConversationById(conv.id);

      expect(loadSpy).toHaveBeenCalledWith(
        expect.any(String),
        'session-with-image',
        undefined,
        undefined,
        expect.any(Object),
        'latest-branch',
      );
      expect(loaded?.messages[0].images?.[0]).toMatchObject({
        id: 'img-blank',
        data: 'aGVsbG8=',
        mediaType: 'image/png',
        size: 5,
      });

      loadSpy.mockRestore();
    });

    it('should load from forkSource.sessionId and truncate at forkSource.resumeAt for pending fork', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      await chatHostOf(plugin).updateConversation(conv.id, {
        providerState: {
          forkSource: { sessionId: 'source-session-abc', resumeAt: 'asst-uuid-cutoff' },
          // No providerSessionId → isPendingFork returns true
          providerSessionId: undefined,
        },
        sessionId: null,
      });

      const loadSpy = vi.spyOn(sdkSession, 'loadSDKSessionMessages').mockResolvedValue({
        messages: [
          { id: 'sdk-msg-1', role: 'user', content: 'Hello', timestamp: 1000 },
          { id: 'sdk-msg-2', role: 'assistant', content: 'Hi', timestamp: 1001 },
        ],
        skippedLines: 0,
      });

      // Trigger loadSdkMessagesForConversation via public API
      const loaded = await chatHostOf(plugin).getConversationById(conv.id);

      // Should load from forkSource.sessionId with forkSource.resumeAt as truncation point
      expect(loadSpy).toHaveBeenCalledWith(
        expect.any(String),
        'source-session-abc',
        'asst-uuid-cutoff',
        undefined,
        expect.any(Object),
        'exact',
      );

      // Messages should be loaded
      expect(loaded?.messages).toBeDefined();

      loadSpy.mockRestore();
    });

    it('should NOT use fork path when conversation has its own providerSessionId', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      await chatHostOf(plugin).updateConversation(conv.id, {
        providerState: {
          forkSource: { sessionId: 'source-session', resumeAt: 'asst-uuid' },
          providerSessionId: 'own-session-id',
        },
      });

      const loadSpy = vi.spyOn(sdkSession, 'loadSDKSessionMessages').mockResolvedValue({
        messages: [],
        skippedLines: 0,
      });

      await chatHostOf(plugin).getConversationById(conv.id);

      // Should load from own session, not forkSource session
      expect(loadSpy).toHaveBeenCalledWith(
        expect.any(String),
        'own-session-id',
        undefined,
        undefined,
        expect.any(Object),
        expect.any(String),
      );

      loadSpy.mockRestore();
    });
  });

  describe('loadSdkMessagesForConversation - subagent recovery', () => {
    it('restores subagent data when Agent tool exists but subagent content block is missing', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      await chatHostOf(plugin).updateConversation(conv.id, {
        messages: [
          {
            id: 'assistant-1',
            role: 'assistant',
            content: '',
            timestamp: 1000,
            toolCalls: [
              {
                id: 'task-1',
                name: 'Agent',
                input: { description: 'Do sub task' },
                status: 'completed',
                result: 'Task completed',
              },
            ],
            // Simulate partial persisted blocks that lost the task tool block.
            contentBlocks: [{ type: 'text', content: 'Done' }],
          },
        ],
      }, { retainHistory: true });
      await chatHostOf(plugin).updateConversation(conv.id, {
        providerState: {
          providerSessionId: 'session-subagent-recovery',
          subagentData: {
            'task-1': {
              id: 'task-1',
              description: 'Recovered subagent',
              status: 'completed',
              result: 'Recovered result',
              toolCalls: [
                {
                  id: 'sub-tool-1',
                  name: 'Read',
                  input: { file_path: 'README.md' },
                  status: 'completed',
                  result: 'content',
                },
              ],
              isExpanded: false,
            },
          },
        },
      });

      const loadSpy = vi.spyOn(sdkSession, 'loadSDKSessionMessages').mockResolvedValue({
        messages: [],
        skippedLines: 0,
      });

      const loaded = await chatHostOf(plugin).getConversationById(conv.id);
      expect(loadSpy).toHaveBeenCalledWith(
        expect.any(String),
        'session-subagent-recovery',
        undefined,
        undefined,
        expect.any(Object),
        'latest-branch',
      );
      expect(loaded?.messages[0].toolCalls?.find(tc => tc.id === 'task-1')).toEqual(
        expect.objectContaining({
          subagent: expect.objectContaining({
            id: 'task-1',
            description: 'Recovered subagent',
            result: 'Recovered result',
          }),
        })
      );
      expect(loaded?.messages[0].contentBlocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'subagent', subagentId: 'task-1' }),
        ])
      );

      loadSpy.mockRestore();
    });

    it('prefers richer SDK task result over stale cached subagent result', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      await chatHostOf(plugin).updateConversation(conv.id, {
        messages: [
          {
            id: 'assistant-merge',
            role: 'assistant',
            content: '',
            timestamp: 1000,
            toolCalls: [
              {
                id: 'task-merge-1',
                name: 'Agent',
                input: { description: 'Do sub task', run_in_background: true },
                status: 'completed',
                result: 'Full SDK result from queue-operation',
              },
            ],
            contentBlocks: [{ type: 'subagent', subagentId: 'task-merge-1', mode: 'async' }],
          },
        ],
      }, { retainHistory: true });
      await chatHostOf(plugin).updateConversation(conv.id, {
        providerState: {
          providerSessionId: 'session-subagent-merge',
          subagentData: {
            'task-merge-1': {
              id: 'task-merge-1',
              description: 'Recovered subagent',
              mode: 'async',
              asyncStatus: 'completed',
              status: 'completed',
              result: 'Short stale result',
              toolCalls: [],
              isExpanded: false,
            },
          },
        },
      });

      const loadSpy = vi.spyOn(sdkSession, 'loadSDKSessionMessages').mockResolvedValue({
        messages: [],
        skippedLines: 0,
      });

      const loaded = await chatHostOf(plugin).getConversationById(conv.id);
      const taskTool = loaded?.messages[0].toolCalls?.find(tc => tc.id === 'task-merge-1');

      expect(loadSpy).toHaveBeenCalledWith(
        expect.any(String),
        'session-subagent-merge',
        undefined,
        undefined,
        expect.any(Object),
        'latest-branch',
      );
      expect(taskTool?.result).toBe('Full SDK result from queue-operation');
      expect(taskTool?.subagent?.result).toBe('Full SDK result from queue-operation');

      loadSpy.mockRestore();
    });

    it('keeps the richer cached async result when both SDK and cache are terminal', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      await chatHostOf(plugin).updateConversation(conv.id, {
        messages: [],
      }, { retainHistory: true });
      await chatHostOf(plugin).updateConversation(conv.id, {
        providerState: {
          providerSessionId: 'session-subagent-cache-richer',
          subagentData: {
            'task-merge-2': {
              id: 'task-merge-2',
              description: 'Recovered subagent',
              mode: 'async',
              asyncStatus: 'completed',
              status: 'completed',
              result: 'Recovered final result with full details',
              toolCalls: [],
              isExpanded: false,
              agentId: 'agent-cache-richer',
            },
          },
        },
      });

      const loadSpy = vi.spyOn(sdkSession, 'loadSDKSessionMessages').mockResolvedValue({
        messages: [
          {
            id: 'assistant-cache-richer',
            role: 'assistant',
            content: '',
            timestamp: 1000,
            toolCalls: [
              {
                id: 'task-merge-2',
                name: 'Agent',
                input: { description: 'SDK async subagent', run_in_background: true },
                status: 'completed',
                result: 'Short SDK result',
                subagent: {
                  id: 'task-merge-2',
                  description: 'SDK async subagent',
                  mode: 'async',
                  asyncStatus: 'completed',
                  status: 'completed',
                  result: 'Short SDK result',
                  toolCalls: [],
                  isExpanded: false,
                  agentId: 'agent-cache-richer',
                },
              },
            ],
            contentBlocks: [{ type: 'subagent', subagentId: 'task-merge-2', mode: 'async' }],
          },
        ],
        skippedLines: 0,
      });

      const loaded = await chatHostOf(plugin).getConversationById(conv.id);
      const taskTool = loaded?.messages[0].toolCalls?.find(tc => tc.id === 'task-merge-2');

      expect(taskTool?.status).toBe('completed');
      expect(taskTool?.result).toBe('Recovered final result with full details');
      expect(taskTool?.subagent?.result).toBe('Recovered final result with full details');

      loadSpy.mockRestore();
    });

    it('drops stale asyncStatus from cached sync subagents during recovery', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      await chatHostOf(plugin).updateConversation(conv.id, {
        messages: [
          {
            id: 'assistant-sync',
            role: 'assistant',
            content: '',
            timestamp: 1000,
            toolCalls: [
              {
                id: 'task-sync-1',
                name: 'Agent',
                input: { description: 'Do sync task' },
                status: 'completed',
                result: 'Sync result',
              },
            ],
            contentBlocks: [{ type: 'subagent', subagentId: 'task-sync-1', mode: 'sync' }],
          },
        ],
      }, { retainHistory: true });
      await chatHostOf(plugin).updateConversation(conv.id, {
        providerState: {
          providerSessionId: 'session-sync-subagent-cleanup',
          subagentData: {
            'task-sync-1': {
              id: 'task-sync-1',
              description: 'Recovered sync subagent',
              mode: 'sync',
              asyncStatus: 'completed',
              status: 'completed',
              result: 'Recovered sync result',
              toolCalls: [],
              isExpanded: false,
            },
          },
        },
      });

      const loadSpy = vi.spyOn(sdkSession, 'loadSDKSessionMessages').mockResolvedValue({
        messages: [],
        skippedLines: 0,
      });

      const loaded = await chatHostOf(plugin).getConversationById(conv.id);
      const taskTool = loaded?.messages[0].toolCalls?.find(tc => tc.id === 'task-sync-1');

      expect(taskTool?.subagent?.mode).toBe('sync');
      expect(taskTool?.subagent?.asyncStatus).toBeUndefined();

      loadSpy.mockRestore();
    });

    it('prefers terminal SDK async status over stale cached running state', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      await chatHostOf(plugin).updateConversation(conv.id, {
        messages: [],
      }, { retainHistory: true });
      await chatHostOf(plugin).updateConversation(conv.id, {
        providerState: {
          providerSessionId: 'session-async-sdk-terminal',
          subagentData: {
            'task-async-sdk-terminal': {
              id: 'task-async-sdk-terminal',
              description: 'Cached async subagent',
              mode: 'async',
              asyncStatus: 'running',
              status: 'running',
              result: 'Still running',
              toolCalls: [],
              isExpanded: false,
            },
          },
        },
      });

      const loadSpy = vi.spyOn(sdkSession, 'loadSDKSessionMessages').mockResolvedValue({
        messages: [
          {
            id: 'assistant-sdk-terminal',
            role: 'assistant',
            content: '',
            timestamp: 1000,
            toolCalls: [
              {
                id: 'task-async-sdk-terminal',
                name: 'Agent',
                input: { description: 'SDK async subagent', run_in_background: true },
                status: 'completed',
                result: 'Full SDK final result',
                subagent: {
                  id: 'task-async-sdk-terminal',
                  description: 'SDK async subagent',
                  mode: 'async',
                  asyncStatus: 'completed',
                  status: 'completed',
                  result: 'Full SDK final result',
                  toolCalls: [],
                  isExpanded: false,
                  agentId: 'agent-sdk-terminal',
                },
              },
            ],
            contentBlocks: [{ type: 'subagent', subagentId: 'task-async-sdk-terminal', mode: 'async' }],
          },
        ],
        skippedLines: 0,
      });

      const loaded = await chatHostOf(plugin).getConversationById(conv.id);
      const taskTool = loaded?.messages[0].toolCalls?.find(tc => tc.id === 'task-async-sdk-terminal');

      expect(taskTool?.status).toBe('completed');
      expect(taskTool?.result).toBe('Full SDK final result');
      expect(taskTool?.subagent?.status).toBe('completed');
      expect(taskTool?.subagent?.asyncStatus).toBe('completed');
      expect(taskTool?.subagent?.result).toBe('Full SDK final result');

      loadSpy.mockRestore();
    });

    it('prefers cached terminal async status over SDK launch-only running state', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      await chatHostOf(plugin).updateConversation(conv.id, {
        messages: [],
      }, { retainHistory: true });
      await chatHostOf(plugin).updateConversation(conv.id, {
        providerState: {
          providerSessionId: 'session-async-cache-terminal',
          subagentData: {
            'task-async-cache-terminal': {
              id: 'task-async-cache-terminal',
              description: 'Cached async subagent',
              mode: 'async',
              asyncStatus: 'completed',
              status: 'completed',
              result: 'Recovered final result',
              toolCalls: [],
              isExpanded: false,
              agentId: 'agent-cache-terminal',
            },
          },
        },
      });

      const loadSpy = vi.spyOn(sdkSession, 'loadSDKSessionMessages').mockResolvedValue({
        messages: [
          {
            id: 'assistant-sdk-running',
            role: 'assistant',
            content: '',
            timestamp: 1000,
            toolCalls: [
              {
                id: 'task-async-cache-terminal',
                name: 'Agent',
                input: { description: 'SDK async subagent', run_in_background: true },
                status: 'running',
                result: 'Task launched in background.',
                subagent: {
                  id: 'task-async-cache-terminal',
                  description: 'SDK async subagent',
                  mode: 'async',
                  asyncStatus: 'running',
                  status: 'running',
                  result: 'Task launched in background.',
                  toolCalls: [],
                  isExpanded: false,
                  agentId: 'agent-cache-terminal',
                },
              },
            ],
            contentBlocks: [{ type: 'subagent', subagentId: 'task-async-cache-terminal', mode: 'async' }],
          },
        ],
        skippedLines: 0,
      });

      const loaded = await chatHostOf(plugin).getConversationById(conv.id);
      const taskTool = loaded?.messages[0].toolCalls?.find(tc => tc.id === 'task-async-cache-terminal');

      expect(taskTool?.status).toBe('completed');
      expect(taskTool?.result).toBe('Recovered final result');
      expect(taskTool?.subagent?.status).toBe('completed');
      expect(taskTool?.subagent?.asyncStatus).toBe('completed');
      expect(taskTool?.subagent?.result).toBe('Recovered final result');

      loadSpy.mockRestore();
    });

    it('restores async subagent data and mode when Agent tool exists but async block is missing', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      await chatHostOf(plugin).updateConversation(conv.id, {
        messages: [
          {
            id: 'assistant-1',
            role: 'assistant',
            content: '',
            timestamp: 1000,
            toolCalls: [
              {
                id: 'task-async-1',
                name: 'Agent',
                input: { description: 'Do background task', run_in_background: true },
                status: 'completed',
                result: 'Task started',
              },
            ],
            contentBlocks: [{ type: 'text', content: 'Started' }],
          },
        ],
      }, { retainHistory: true });
      await chatHostOf(plugin).updateConversation(conv.id, {
        providerState: {
          providerSessionId: 'session-async-subagent-recovery',
          subagentData: {
            'task-async-1': {
              id: 'task-async-1',
              description: 'Recovered async subagent',
              mode: 'async',
              asyncStatus: 'completed',
              status: 'completed',
              result: 'Recovered async result',
              toolCalls: [],
              isExpanded: false,
            },
          },
        },
      });

      const loadSpy = vi.spyOn(sdkSession, 'loadSDKSessionMessages').mockResolvedValue({
        messages: [],
        skippedLines: 0,
      });

      const loaded = await chatHostOf(plugin).getConversationById(conv.id);
      const block = loaded?.messages[0].contentBlocks?.find(
        (b) => b.type === 'subagent' && b.subagentId === 'task-async-1'
      );

      expect(loaded?.messages[0].toolCalls?.find(tc => tc.id === 'task-async-1')).toEqual(
        expect.objectContaining({
          id: 'task-async-1',
          subagent: expect.objectContaining({
            id: 'task-async-1',
            mode: 'async',
            asyncStatus: 'completed',
          }),
        })
      );
      expect(block).toEqual(
        expect.objectContaining({ type: 'subagent', subagentId: 'task-async-1', mode: 'async' })
      );

      loadSpy.mockRestore();
    });

    it('hydrates async subagent tool calls from SDK subagent files on reload', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      await chatHostOf(plugin).updateConversation(conv.id, {
        messages: [
          {
            id: 'assistant-1',
            role: 'assistant',
            content: '',
            timestamp: 1000,
            toolCalls: [
              {
                id: 'task-async-tools',
                name: 'Agent',
                input: { description: 'Do background task', run_in_background: true },
                status: 'completed',
                result: 'Task started',
              },
            ],
            contentBlocks: [{ type: 'subagent', subagentId: 'task-async-tools', mode: 'async' }],
          },
        ],
      }, { retainHistory: true });
      await chatHostOf(plugin).updateConversation(conv.id, {
        providerState: {
          providerSessionId: 'session-async-subagent-tools',
          subagentData: {
            'task-async-tools': {
              id: 'task-async-tools',
              description: 'Recovered async subagent',
              mode: 'async',
              asyncStatus: 'completed',
              status: 'completed',
              result: 'Recovered async result',
              agentId: 'agent-a123',
              toolCalls: [],
              isExpanded: false,
            },
          },
        },
      });

      const loadSpy = vi.spyOn(sdkSession, 'loadSDKSessionMessages').mockResolvedValue({
        messages: [],
        skippedLines: 0,
      });
      const loadSubagentToolsSpy = vi.spyOn(sdkSession, 'loadSubagentSidecar').mockResolvedValue({
        toolCalls: [{
          id: 'sub-tool-1',
          name: 'Bash',
          input: { command: 'ls' },
          status: 'completed',
          result: 'ok',
          isExpanded: false,
        }],
        finalResult: null,
      });

      const loaded = await chatHostOf(plugin).getConversationById(conv.id);
      const taskTool = loaded?.messages[0].toolCalls?.find(tc => tc.id === 'task-async-tools');

      expect(loadSubagentToolsSpy).toHaveBeenCalledWith(
        expect.any(String),
        'session-async-subagent-tools',
        'agent-a123',
        undefined,
        expect.any(Object),
        { toolCalls: true, finalResult: false },
      );
      expect(taskTool?.subagent?.toolCalls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'sub-tool-1',
            name: 'Bash',
            result: 'ok',
          }),
        ])
      );

      loadSpy.mockRestore();
      loadSubagentToolsSpy.mockRestore();
    });

    it('keeps async subagent renderer visible when task block and task tool call are both missing', async () => {
      await plugin.onload();

      const conv = await chatHostOf(plugin).createConversation();
      await chatHostOf(plugin).updateConversation(conv.id, {
        messages: [
          {
            id: 'assistant-1',
            role: 'assistant',
            content: 'Background work started',
            timestamp: 1000,
            contentBlocks: [{ type: 'text', content: 'Background work started' }],
          },
        ],
      }, { retainHistory: true });
      await chatHostOf(plugin).updateConversation(conv.id, {
        providerState: {
          providerSessionId: 'session-async-subagent-fallback',
          subagentData: {
            'task-async-orphan': {
              id: 'task-async-orphan',
              description: 'Recovered async orphan subagent',
              mode: 'async',
              asyncStatus: 'running',
              status: 'running',
              result: 'Running in background',
              toolCalls: [],
              isExpanded: false,
            },
          },
        },
      });

      const loadSpy = vi.spyOn(sdkSession, 'loadSDKSessionMessages').mockResolvedValue({
        messages: [],
        skippedLines: 0,
      });

      const loaded = await chatHostOf(plugin).getConversationById(conv.id);
      const assistant = loaded?.messages.find(m => m.id === 'assistant-1');
      const block = assistant?.contentBlocks?.find(
        (b) => b.type === 'subagent' && b.subagentId === 'task-async-orphan'
      );

      expect(assistant?.toolCalls?.find((tc) => tc.id === 'task-async-orphan')).toEqual(
        expect.objectContaining({
          id: 'task-async-orphan',
          name: TOOL_SUBAGENT,
          subagent: expect.objectContaining({
            id: 'task-async-orphan',
            mode: 'async',
            asyncStatus: 'running',
          }),
        })
      );
      expect(block).toEqual(
        expect.objectContaining({
          type: 'subagent',
          subagentId: 'task-async-orphan',
          mode: 'async',
        })
      );

      loadSpy.mockRestore();
    });
  });

  describe('session tool model selection', () => {
    const opus = 'claude-opus-4-6';
    const sonnet = 'claude-sonnet-4-5';
    const haiku = 'claude-haiku-4-5';

    async function setupRecipient({ selected, usage, native }: {
      selected?: string;
      usage?: string;
      native?: string | null;
    }) {
      const backend = new FakeSideBackend();
      vi.spyOn(ProviderRegistry, 'createExecutionBackend').mockReturnValue(backend);
      const files = installVaultFiles({});
      await plugin.onload();
      const host = chatHostOf();
      await host.mutateSettings(settings => {
        const catalog = claudeCatalogFixture([opus, sonnet, haiku], ['low', 'high']);
        delete catalog.discoveredModels[2].supportedEffortLevels;
        settings.providerConfigs.claude = catalog;
        settings.model = opus;
        settings.lastSelectedChatModel = { providerId: 'claude', model: opus };
        settings.effortLevel = 'high';
        settings.enableAutoTitleGeneration = false;
      });
      vi.spyOn(claudeProviderRegistration.workspace, 'initialize').mockResolvedValue({});
      const { id: caller } = await host.createConversation({ providerId: 'claude', selectedModel: opus });
      const id = 'recipient';
      const now = testClock()().getTime();
      vi.spyOn(sdkSession, 'loadSDKSessionModel').mockResolvedValue(native ?? null);
      vi.spyOn(sdkSession, 'loadSDKSessionMessages').mockResolvedValue({
        messages: [
          { id: 'question', role: 'user', content: 'Earlier question', timestamp: now - 2500 },
          { id: 'reply', role: 'assistant', content: 'Earlier answer', timestamp: now - 2000, assistantMessageId: 'prior-assistant' },
        ],
        skippedLines: 0,
      });
      files.set(`${getDeviceSessionsPath(getHostnameKey())}/${id}.meta.json`, JSON.stringify({
        id, providerId: 'claude', title: 'Recipient', createdAt: now, lastActivityAt: now,
        sessionId: native === undefined ? null : 'native-session', selectedModel: selected,
        ...(usage ? { usage: { model: usage, inputTokens: 19, contextWindow: 200000, contextTokens: 19, percentage: 0.01 } } : {}),
      }));
      const binding = host.bindSessionTools(caller);
      onTestFinished(() => binding.dispose());
      const sendTurn = async (message: { text: string; model?: string; reasoning?: string }) => {
        const next = backend.nextRequest(() => true);
        await binding.port.send({ sessionId: id, ...message }, new AbortController().signal);
        const { configuration } = await next;
        backend.latest.complete();
        await host.sessionRuntimes.get(id)!.turns.drain();
        return configuration;
      };
      return { host, backend, port: binding.port, id, sendTurn };
    }

    it.each([
      { source: 'saved selection', record: { selected: sonnet, usage: sonnet }, expected: sonnet },
      { source: 'usage alone', record: { usage: sonnet }, expected: sonnet },
      { source: 'usage with native history', record: { usage: sonnet, native: sonnet }, expected: sonnet },
      { source: 'native history over a stale usage hint', record: { usage: opus, native: sonnet }, expected: sonnet },
      { source: 'native history alone', record: { native: sonnet }, expected: sonnet },
      { source: 'explicit default', record: { native: sonnet }, model: opus, expected: opus },
      { source: 'explicit non-default', record: { native: sonnet }, model: sonnet, expected: sonnet },
      { source: 'history without a model', record: { native: null }, expected: opus },
    ])('applies reasoning to the model from $source on delivery and later turns', async ({ record, model, expected }) => {
      const { host, sendTurn } = await setupRecipient(record);
      const selection = { model: `claude-code/${expected}`, reasoning: 'low' };
      expect(await sendTurn({ text: 'Review', model, reasoning: 'low' })).toMatchObject(selection);
      expect(await sendTurn({ text: 'Follow up' })).toMatchObject(selection);
      expect(host.settings.effortLevel).toBe('high');
    });

    it('uses the same model for validation and delivery when native history initially has no model', async () => {
      const { sendTurn } = await setupRecipient({ native: sonnet });
      vi.mocked(sdkSession.loadSDKSessionModel).mockResolvedValueOnce(null);
      const configuration = await sendTurn({ text: 'Review', reasoning: 'low' });
      expect(configuration).toMatchObject({ model: `claude-code/${opus}`, reasoning: 'low' });
      expect(sdkSession.loadSDKSessionModel).toHaveBeenCalledTimes(1);
    });

    it('allows the next delivery to retry recovery after a rejected switch', async () => {
      const { port, id, sendTurn } = await setupRecipient({ native: null });
      await expect(port.send({ sessionId: id, text: 'Review', reasoning: 'invalid' }, new AbortController().signal))
        .rejects.toThrow('Unknown reasoning');
      vi.mocked(sdkSession.loadSDKSessionModel).mockResolvedValue(sonnet);
      expect(await sendTurn({ text: 'Try again' })).toMatchObject({ model: `claude-code/${sonnet}`, reasoning: 'high' });
    });

    it('does not admit a recipient if the sender cancels during native recovery', async () => {
      const { host, backend, port, id } = await setupRecipient({ native: null });
      const started = deferred<void>();
      const recovery = deferred<string | null>();
      vi.mocked(sdkSession.loadSDKSessionModel).mockImplementationOnce(() => {
        started.resolve();
        return recovery.promise;
      });
      const sender = new AbortController();
      const send = port.send({ sessionId: id, text: 'Review', reasoning: 'low' }, sender.signal);
      await started.promise;
      sender.abort(new Error('Sender cancelled'));
      recovery.resolve(null);
      await expect(send).rejects.toThrow('Sender cancelled');
      expect(host.sessionRuntimes.get(id)).toBeNull();
      expect(backend.sessions).toHaveLength(0);
    });

    it('rejects reasoning unsupported by the recovered model before admitting a recipient', async () => {
      const { host, backend, port, id } = await setupRecipient({ native: haiku });
      await expect(port.send({ sessionId: id, text: 'Review', reasoning: 'low' }, new AbortController().signal))
        .rejects.toThrow('has no reasoning control');
      expect(host.sessionRuntimes.get(id)).toBeNull();
      expect(backend.sessions).toHaveLength(0);
    });
  });

  describe('outside-client API', () => {
    it('publishes the API and fires the turn-ended workspace event once a session settles', async () => {
      await plugin.onload();
      expect(plugin.api.version).toBe(1);
      expect(plugin.api.getActiveSessionId()).toBeNull();
      const host = chatHostOf();
      const conversation = await host.createConversation();
      const runtime = host.sessionRuntimes.ensure({ conversationId: conversation.id, providerId: conversation.providerId, draftModel: null });
      let finish!: () => void;
      const turn = runtime.turns.run(() => new Promise<void>(resolve => { finish = resolve; }));
      await Promise.resolve();
      expect(runtime.isWorking).toBe(true);
      expect(mockApp.workspace.trigger).not.toHaveBeenCalled();
      finish();
      await turn;
      expect(mockApp.workspace.trigger).toHaveBeenCalledTimes(1);
      expect(mockApp.workspace.trigger).toHaveBeenCalledWith('claudian:turn-ended', { sessionId: conversation.id });
    });

    it.each(['composer', 'mailbox'])('lets a turn-ended listener read each reply once across the %s queue', async route => {
      const backend = new FakeSideBackend();
      vi.spyOn(ProviderRegistry, 'createExecutionBackend').mockReturnValue(backend);
      await plugin.onload();
      const host = chatHostOf();
      await host.mutateSettings(settings => {
        settings.providerConfigs.claude = claudeCatalogFixture(['claude-sonnet-4-5'], ['low', 'high']);
        settings.model = 'claude-sonnet-4-5';
        settings.lastSelectedChatModel = { providerId: 'claude', model: settings.model };
        settings.allowPluginAPIActions = true;
        settings.enableAutoTitleGeneration = false;
      });
      vi.spyOn(claudeProviderRegistration.workspace, 'initialize').mockResolvedValue({});
      const { id } = await host.createConversation({ providerId: 'claude', selectedModel: host.settings.model });
      const runtime = host.sessionRuntimes.ensure({ conversationId: id, providerId: 'claude', draftModel: null });
      // Delivery and receipt reads address one session even when the vault contains many.
      const lists = vi.spyOn(repositoryOf(), 'list');
      const reads: Promise<string>[] = [];
      mockApp.workspace.trigger.mockImplementation((name: string, payload: { sessionId: string }) => {
        if (name === 'claudian:turn-ended' && payload.sessionId === id) reads.push(plugin.api.read(id));
      });
      await runtime.withModel(async model => {
        const submit = (content: string) => route === 'mailbox'
          ? plugin.api.send(id, { text: content, mode: 'queue' })
          : model.inputController.sendMessage({ content });
        const firstRequest = backend.nextRequest(() => true);
        const first = submit('First');
        await firstRequest;
        await submit('Second');
        // Another queued composer submission merges into the same follow-up.
        if (route === 'composer') await submit('More detail');
        const next = backend.nextRequest(() => true);
        backend.latest.emitText('First reply');
        backend.latest.complete();
        await first;
        await next;
        const beforeSecondReply = reads.slice();
        backend.latest.emitText('Second reply');
        backend.latest.complete();
        await runtime.turns.drain();
        expect(await Promise.all(beforeSecondReply)).toEqual(['First reply']);
        expect(await Promise.all(reads)).toEqual(['First reply', 'Second reply']);
        expect(lists).not.toHaveBeenCalled();
      });
    });

    it('publishes session progress and interaction changes as workspace events', async () => {
      await plugin.onload();
      const host = chatHostOf();
      const conversation = await host.createConversation();
      const runtime = host.sessionRuntimes.ensure({ conversationId: conversation.id, providerId: conversation.providerId, draftModel: null });
      runtime.signal({ type: 'progress', progress: { kind: 'text', messageId: 'm', blockIndex: 0, text: 'Hi' } });
      runtime.signal({ type: 'interaction', interactionId: 'ask', pending: true });
      runtime.signal({ type: 'interaction', interactionId: 'ask', pending: false });
      expect(mockApp.workspace.trigger.mock.calls).toEqual([
        ['claudian:turn-progress', { sessionId: conversation.id, kind: 'text', messageId: 'm', blockIndex: 0, text: 'Hi' }],
        ['claudian:interaction-requested', { sessionId: conversation.id, interactionId: 'ask' }],
        ['claudian:interaction-settled', { sessionId: conversation.id, interactionId: 'ask' }],
      ]);
    });

    it('routes openSession through the workspace chat views once the user allows actions, refusing sessions that do not exist', async () => {
      // A placement leaf whose view never mounts: reaching it proves the API opened through the workspace views.
      const rightLeaf = { setViewState: vi.fn().mockResolvedValue(undefined) };
      mockApp.workspace.getLeavesOfType.mockReturnValue([]);
      mockApp.workspace.getRightLeaf.mockReturnValue(rightLeaf);
      await plugin.onload();
      // Acting members are off by default and follow the committed setting without republishing the API.
      await expect(plugin.api.openSession('missing')).rejects.toThrow('Other plugins are not allowed to act through the Claudian API');
      await chatHostOf().mutateSettings(settings => { settings.allowPluginAPIActions = true; });
      await expect(plugin.api.openSession('missing')).rejects.toThrow('The session does not exist or is archived');
      expect(rightLeaf.setViewState).not.toHaveBeenCalled();
      const conversation = await chatHostOf().createConversation();
      await expect(plugin.api.openSession(conversation.id)).rejects.toThrow('The chat view is not ready');
      expect(rightLeaf.setViewState).toHaveBeenCalledWith({ type: VIEW_TYPE_CLAUDIAN, active: false });
    });
  });

});

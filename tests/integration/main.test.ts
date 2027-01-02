/** @vitest-environment jsdom */
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';

import { axe } from '@test/helpers/accessibility';
import { deferred } from '@test/helpers/async';
import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import {
  type ClaudianPluginFixture,
  createPluginFixture,
  deviceMetadataRecords,
  mockMetadataSources,
  waitForCondition,
} from '@test/helpers/ClaudianPluginFixture';
import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { DEFAULT_CLAUDIAN_SETTINGS as DEFAULT_SETTINGS } from '@test/helpers/defaultSettings';
import { holdAnimationFrames } from '@test/helpers/dom/animationFrames';
import {
  ControlledIntersectionObserver,
  resetIntersectionObservers,
  triggerIntersection,
} from '@test/helpers/dom/IntersectionObserver';
import { createClaudianView } from '@test/helpers/features/chat/ClaudianViewHarness';
import { projectRecord } from '@test/helpers/features/chat/ProjectsFake';
import { FakeSideBackend } from '@test/helpers/features/chat/SideChatSessionHarness';
import { renderFencesAsHost } from '@test/helpers/obsidianFenceRendering';
import { testClock, testDate, testTime } from '@test/helpers/testClock';
import { createFolder } from '@test/helpers/vaultEntries';
import { createWSLDistroFixture } from '@test/helpers/WSLProcessFixture';
import { fireEvent, within } from '@testing-library/dom';
import { Component, Events, MarkdownRenderer, Notice, TFile } from 'obsidian';
import type { Mock } from 'vitest';

import { ProfileStore } from '@/app/profiles/ProfileStore';
import { ProjectStore } from '@/app/projects/ProjectStore';
import * as metadataMigration from '@/app/settings/SelectedModelMetadataMigration';
import { SessionStorage } from '@/app/storage/SessionStorage';
import { SharedStorageService } from '@/app/storage/SharedStorageService';
import { getDeviceSessionsPath } from '@/core/bootstrap/storagePaths';
import { getInstallationKey as getHostnameKey } from '@/core/device/InstallationKey';
import { decodeSessionMessage } from '@/core/messaging/sessionMessageEnvelope';
import { endWithApp } from '@/core/process/appLifetimeProcesses';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { LoopbackSessionToolServer } from '@/core/session-tools/LoopbackSessionToolServer';
import {
  type ClaudianSettings,
  type Conversation,
  VIEW_TYPE_CLAUDIAN,
} from '@/core/types';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { SessionMessagingService } from '@/features/chat/session-messaging/SessionMessagingService';
import { ZenModeController } from '@/features/chat/zen/ZenModeController';
import ClaudianPlugin from '@/main';
import { claudeWorkspaceRegistration, createClaudeWorkspaceServices } from '@/providers/claude/app/ClaudeWorkspaceServices';
import * as sdkSession from '@/providers/claude/history/ClaudeHistoryStore';
import { claudeProviderRegistration } from '@/providers/claude/registration';


describe('ClaudianPlugin', () => {
  let fixture: ClaudianPluginFixture;

  beforeEach(() => {
    fixture = createPluginFixture(ClaudianPlugin);
    return fixture.dispose;
  });

  const allowPluginAPI = () => fixture.host.mutateSettings(settings => { settings.allowPluginAPIActions = true; });

  function getRegisteredCommand(commandId: string) {
    const call = (fixture.plugin.addCommand as Mock).mock.calls.find(
      ([config]) => config.id === commandId,
    );

    if (!call) {
      throw new Error(`Command ${commandId} was not registered`);
    }

    return call[0];
  }

  it('ends launched processes when Obsidian hides its window or quits, not on a navigation it cancels', async () => {
    const launched = () => {
      const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, pid: 1, kill: vi.fn() });
      endWithApp(child as unknown as ChildProcess);
      return child;
    };
    const workspaceEvents = new Events();
    Object.assign(fixture.app.workspace, {
      on: vi.fn(workspaceEvents.on.bind(workspaceEvents)),
      offref: vi.fn(workspaceEvents.offref.bind(workspaceEvents)),
    });
    await fixture.plugin.onload();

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

    fixture.plugin.onunload();
    const afterUnload = launched();
    window.dispatchEvent(new Event('pagehide'));
    workspaceEvents.trigger('quit', {});
    expect(afterUnload.kill).not.toHaveBeenCalled();
    afterUnload.emit('exit');
  });

  it('owns the chat font scale on the window body from load until unload', async () => {
    const scale = () => fixture.app.workspace.containerEl.ownerDocument.body.style.getPropertyValue('--claudian-font-scale');
    await fixture.plugin.onload();
    expect(scale()).toBe('1');
    await fixture.host.mutateSettings(settings => { settings.chatFontScale = 90; });
    expect(scale()).toBe('0.9');
    fixture.plugin.onunload();
    expect(scale()).toBe('');
  });

  it('keeps the opted-in palette on the window body only until unload', async () => {
    const { body } = fixture.app.workspace.containerEl.ownerDocument;
    const enabled = () => body.classList.contains('claudian-color-blind-friendly');
    await fixture.plugin.onload();
    expect(fixture.plugin.settings.colorBlindFriendlyColors).toBe(false);
    expect(enabled()).toBe(false);
    await fixture.host.mutateSettings(settings => { settings.colorBlindFriendlyColors = true; });
    expect(enabled()).toBe(true);
    fixture.plugin.onunload();
    expect(enabled()).toBe(false);
  });

  it('publishes committed presentation settings to every view after persistence', async () => {
    await fixture.plugin.onload();
    const views = createPublishedViews();
    const viewsSpy = vi.spyOn(fixture.views, 'getAllViews').mockReturnValue(views as never);
    const zenReconcile = vi.spyOn(ZenModeController.prototype, 'reconcile');
    let finish!: () => void;
    let started!: () => void;
    const writing = new Promise<void>(resolve => { started = resolve; });
    const persist = vi.spyOn(fixture.storage, 'saveClaudianSettings').mockImplementationOnce(async () => {
      started();
      await new Promise<void>(resolve => { finish = resolve; });
    });
    try {
      const change = fixture.host.mutateSettings(settings => {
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
      await expect(fixture.host.mutateSettings(settings => {
        settings.enableDualPane = !settings.enableDualPane;
      })).rejects.toThrow('disk unavailable');
      for (const view of views) expect(view.refreshDualPaneLayout).toHaveBeenCalledTimes(1);
      persist.mockResolvedValueOnce(undefined);
      views[0].updateHiddenCommands.mockImplementationOnce(() => { throw new Error('view detached'); });
      await expect(fixture.host.mutateSettings(settings => { settings.hiddenCommands = ['other-command']; }))
        .rejects.toThrow('post-commit');
      expect(views[1].updateHiddenCommands).toHaveBeenCalledTimes(2);
      expect(fixture.host.settings.hiddenCommands).toEqual(['other-command']);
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
    await fixture.plugin.onload();
    const views = createPublishedViews();
    const viewsSpy = vi.spyOn(fixture.views, 'getAllViews').mockReturnValue(views as never);
    const persist = vi.spyOn(fixture.storage, 'saveClaudianSettings').mockResolvedValueOnce(undefined);
    try {
      await fixture.host.mutateSettings(mutation);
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

  describe('onload', () => {
    async function loadWithIncompleteModel(enabled: boolean, deferWSL = false) {
      const settingsPath = '.claudian/claudian-settings.json';
      const files = fixture.installVaultFiles({ [settingsPath]: JSON.stringify({ providerConfigs: {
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
      await fixture.plugin.onload();
      expect(ProviderWorkspaceRegistry.getIfInitialized('claude')).toBeNull();
      expect(initialize).not.toHaveBeenCalled();
      expect(catalogProbe).not.toHaveBeenCalled();
      expect(ProviderRegistry.getSettingsStorageAdapter('claude').needsReasoningMetadata!(fixture.plugin.settings)).toBe(true);
      const selected = () => JSON.parse(files.get(settingsPath)!).providerConfigs.claude.selectedModels;
      const layoutReady = () => {
        for (const [ready] of fixture.app.workspace.onLayoutReady.mock.calls) ready();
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

    function getNoteWidgetProcessor() {
      const registration = vi.mocked(fixture.plugin.registerMarkdownCodeBlockProcessor).mock.calls
        .find(([language]) => language === 'claudian-widget');
      if (!registration) throw new Error('Missing widget code block processor');
      return registration[1];
    }

    it('copies a chat widget into a live note even when an older installation disabled widgets', async () => {
      fixture.installVaultFiles({ '.claudian/claudian-settings.json': JSON.stringify({ enableWidgets: false }) });
      const events = new Events();
      Object.assign(fixture.app.workspace, {
        on: events.on.bind(events), offref: events.offref.bind(events), trigger: events.trigger.bind(events),
      });
      await fixture.plugin.onload();
      const chat = document.body.createDiv();
      const note = document.body.createDiv();
      const section = new Component();
      section.load();
      const renderer = new MessageRenderer(fixture.host, new Component(), chat);
      const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      const writeText = vi.fn<Clipboard['writeText']>().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      onTestFinished(() => {
        if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
        else Reflect.deleteProperty(navigator, 'clipboard');
        renderer.dispose();
        section.unload();
        chat.remove();
        note.remove();
      });
      vi.spyOn(MarkdownRenderer, 'render').mockImplementation(async (_app, text, el) => renderFencesAsHost(text, el as HTMLElement));
      const body = '<canvas></canvas>\n<script>draw()</script>\n<!--\n```\n-->';
      await renderer.renderContent(chat, `~~~claudian-widget title="My chart" libs="chartjs"\n${body}\n~~~`, { widgets: true });
      fireEvent.click(within(chat).getByRole('button', { name: 'Copy for note' }));
      const [[markdown]] = writeText.mock.calls;
      // Leaving the cursor on the closing fence keeps Live Preview in source mode.
      expect(markdown.endsWith('\n')).toBe(true);
      renderer.dispose();
      renderFencesAsHost(markdown, note);
      const code = note.querySelector('code.language-claudian-widget')!;
      expect(code.textContent).toBe(body);
      const processBlock = getNoteWidgetProcessor();
      const el = note.createDiv();
      code.closest('pre')!.remove();
      await processBlock(code.textContent!, el, {
        docId: 'test', sourcePath: 'Example.md', frontmatter: null,
        getSectionInfo: () => ({
          text: `Intro\n\n${markdown}\nAfter`, lineStart: 2, lineEnd: 2 + markdown.trimEnd().split('\n').length - 1,
        }),
        addChild: child => { section.addChild(child); },
      });
      const frame = within(el).getByTitle<HTMLIFrameElement>('My chart');
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
      const controls = within(el).getAllByRole('button').map(button => button.getAttribute('aria-label'));
      expect(controls).toEqual(['Reset widget', ...(typeof el.showPopover === 'function' ? ['Expand widget'] : [])]);
      const post = vi.spyOn(frame.contentWindow!, 'postMessage');
      window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow, data: { claudianWidget: 1, type: 'ready' },
      }));
      expect(post).toHaveBeenCalledWith(expect.objectContaining({
        html: body, final: true, libraries: [expect.stringContaining('Chart.js')],
      }), '*');
      expect((await axe(el)).violations).toEqual([]);
      section.unload();
      expect(el.querySelector('iframe')).toBeNull();
    });

    it('refreshes a reused note section when its fence changes and removes the widget on plugin unload', async () => {
      const events = new Events();
      Object.assign(fixture.app.workspace, { on: events.on.bind(events), offref: events.offref.bind(events) });
      await fixture.plugin.onload();
      const section = new Component();
      section.load();
      const el = document.body.createDiv();
      onTestFinished(() => {
        section.unload();
        el.remove();
      });
      const file = Object.assign(new TFile(), { path: 'Example.md' });
      const source = '<div>Example</div>';
      const open = '```claudian-widget title="First"\n' + source;
      const closed = open + '\n```';
      const frames = holdAnimationFrames();
      let text = open;
      const change = (markdown: string) => {
        // Reading view can update its section info after the metadata notification.
        fixture.app.metadataCache.trigger('changed', file, markdown, {});
        text = markdown;
        frames.release();
      };
      await getNoteWidgetProcessor()(source, el, {
        docId: 'test', sourcePath: file.path, frontmatter: null,
        getSectionInfo: () => ({ text, lineStart: 0, lineEnd: text.split('\n').length - 1 }),
        addChild: child => { section.addChild(child); },
      });
      expect(el.querySelector('code')?.textContent).toBe(source);
      expect(el.querySelector('iframe')).toBeNull();
      change(closed);
      const first = within(el).getByTitle('First');
      change(closed + '\n');
      expect(within(el).getByTitle('First')).toBe(first);
      change(closed.replace('First', 'Second'));
      expect(within(el).getByTitle('Second')).toBeDefined();
      change(open);
      expect(el.querySelector('iframe')).toBeNull();
      expect(within(el).getByRole('button', { name: 'Copy claudian-widget code' })).toBeDefined();
      change(closed);
      expect(within(el).getByTitle('First')).toBeDefined();
      fixture.app.metadataCache.trigger('changed', file, open, {});
      text = open;
      fixture.plugin.onunload();
      expect(el.querySelector('iframe')).toBeNull();
      frames.release();
      expect(el.querySelector('code')).toBeNull();
      change(closed.replace('First', 'Third'));
      expect(el.querySelector('iframe')).toBeNull();
    });

    it('keeps quoted widgets and Markdown without a note section as copyable code', async () => {
      await fixture.plugin.onload();
      const processBlock = getNoteWidgetProcessor();
      for (const info of [null, { text: '> ```claudian-widget\n> <script>draw()</script>\n> ```', lineStart: 0, lineEnd: 2 }]) {
        const el = document.createElement('div');
        await processBlock('<script>draw()</script>', el, {
          docId: 'test', sourcePath: 'Example.md', frontmatter: null,
          getSectionInfo: () => info,
          addChild: () => { throw new Error('Unexpected widget'); },
        });
        expect(el.querySelector('code')?.textContent).toBe('<script>draw()</script>');
        expect(el.querySelector('iframe, script')).toBeNull();
        expect(within(el).getByRole('button', { name: 'Copy claudian-widget code' })).toBeDefined();
      }
    });

    it('keeps a running widget mounted when another widget enters the viewport', async () => {
      const events = new Events();
      Object.assign(fixture.app.workspace, {
        on: events.on.bind(events), offref: events.offref.bind(events), trigger: events.trigger.bind(events),
      });
      await fixture.plugin.onload();
      vi.stubGlobal('IntersectionObserver', ControlledIntersectionObserver);
      const root = document.body.createDiv();
      const chat = fixture.host;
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
      const [visible, pending] = root.querySelectorAll('.claudian-widget');
      triggerIntersection(visible, true);
      expect(visible.querySelector('iframe[srcdoc]')).not.toBeNull();
      expect(pending.querySelector('iframe')).toBeNull();

      const original = visible.querySelector('iframe');
      triggerIntersection(pending, true);
      expect(visible.querySelector('iframe')).toBe(original);
      expect(pending.querySelector('iframe[srcdoc]')).not.toBeNull();
    });

    it('writes the widget guide after layout even with a legacy widget opt-out', async () => {
      fixture.installVaultFiles({ '.claudian/claudian-settings.json': JSON.stringify({ enableWidgets: false }) });
      await fixture.plugin.onload();
      const ensure = vi.spyOn(fixture.storage.widgetGuide, 'ensure').mockResolvedValue(undefined);
      for (const [ready] of fixture.app.workspace.onLayoutReady.mock.calls) ready();
      expect(ensure).toHaveBeenCalledTimes(1);
      await fixture.host.mutateSettings(settings => { settings.chatFontScale = 90; });
      expect(ensure).toHaveBeenCalledTimes(1);
    });

    it.each(['run', 'before-layout', 'before-timer'])('defers obsolete input cleanup until after layout and respects unload: %s', async mode => {
      const inputPath = '.claudian/sessions/old.inputs.json';
      const files = fixture.installVaultFiles({ [inputPath]: '{}' });
      await fixture.app.vault.adapter.mkdir('.claudian/sessions');
      fixture.app.vault.adapter.list.mockResolvedValue({ files: [inputPath], folders: [] });
      await fixture.plugin.onload();
      expect(files.has(inputPath)).toBe(true);
      vi.useFakeTimers();
      try {
        if (mode === 'before-layout') fixture.plugin.onunload();
        for (const [ready] of fixture.app.workspace.onLayoutReady.mock.calls) { ready(); ready(); }
        if (mode === 'before-timer') fixture.plugin.onunload();
        await vi.advanceTimersByTimeAsync(0);
      } finally {
        vi.useRealTimers();
      }
      expect(files.has(inputPath)).toBe(mode !== 'run');
    });

    it('joins an admitted input deletion on unload and leaves remaining inputs for the next launch', async () => {
      const inputs = ['.claudian/sessions/first.inputs.json', '.claudian/sessions/second.inputs.json'];
      const files = fixture.installVaultFiles(Object.fromEntries(inputs.map(file => [file, '{}'])));
      await fixture.app.vault.adapter.mkdir('.claudian/sessions');
      fixture.app.vault.adapter.list.mockResolvedValue({ files: inputs, folders: [] });
      let entered!: () => void;
      const deleting = new Promise<void>(resolve => { entered = resolve; });
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      fixture.app.vault.adapter.remove.mockImplementation(async (file: string) => {
        entered();
        await gate;
        files.delete(file);
      });
      await fixture.plugin.onload();
      for (const [ready] of fixture.app.workspace.onLayoutReady.mock.calls) ready();
      await deleting;
      fixture.plugin.onunload();
      let stopped = false;
      const shutdown = fixture.plugin['applicationShutdownPromise']!.then(() => { stopped = true; });
      try {
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(stopped).toBe(false);
      } finally {
        release();
        await shutdown;
      }
      expect(files.has(inputs[0])).toBe(false);
      expect(files.has(inputs[1])).toBe(true);
      expect(fixture.app.vault.adapter.remove).toHaveBeenCalledTimes(1);
    });

    it('retries a failed deferred input cleanup on the next launch', async () => {
      async function deliverLayout(): Promise<void> {
        vi.useFakeTimers();
        try {
          for (const [ready] of fixture.app.workspace.onLayoutReady.mock.calls) ready();
          await vi.advanceTimersByTimeAsync(0);
        } finally {
          vi.useRealTimers();
        }
      }
      const inputPath = '.claudian/sessions/old.inputs.json';
      const files = fixture.installVaultFiles({ [inputPath]: '{}' });
      await fixture.app.vault.adapter.mkdir('.claudian/sessions');
      fixture.app.vault.adapter.list.mockResolvedValue({ files: [inputPath], folders: [] });
      fixture.app.vault.adapter.remove.mockRejectedValueOnce(new Error('Storage unavailable'));
      await fixture.plugin.onload();
      await deliverLayout();
      expect(files.has(inputPath)).toBe(true);
      expect(Notice).toHaveBeenCalledWith('Failed to clean up obsolete session files; will retry next launch');
      fixture.plugin.onunload();
      await fixture.plugin['applicationShutdownPromise'];
      fixture.app.workspace.onLayoutReady.mockClear();
      const nextPlugin = fixture.createPlugin();
      await nextPlugin.onload();
      await deliverLayout();
      expect(files.has(inputPath)).toBe(false);
    });

    it('should initialize settings with defaults', async () => {
      await fixture.plugin.onload();

      expect(fixture.plugin.settings).toBeDefined();
      // A fresh install starts Claude on Auto, which carries to an unsaved provider as Safe.
      expect(fixture.plugin.settings.permissionMode).toBe('auto');
      expect(ProviderSettingsCoordinator.getProviderSettingsSnapshot(fixture.plugin.settings, 'codex').permissionMode)
        .toBe('auto-review');
      expect(fixture.plugin.settings.hiddenCommands).toEqual(DEFAULT_SETTINGS.hiddenCommands);
    });

    // Note: With multi-tab, agentService is per-tab via TabManager, not on plugin

    it('should register the view', async () => {
      await fixture.plugin.onload();

      expect((fixture.plugin.registerView as Mock)).toHaveBeenCalledWith(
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
        const loading = fixture.plugin.onload();
        await vi.waitFor(() => expect(held).toHaveBeenCalled());
        fixture.plugin.onunload();
        storageReady.resolve();
        await loading;
        await fixture.plugin['applicationShutdownPromise'];

        expect(fixture.plugin.registerView as Mock).not.toHaveBeenCalled();
        expect(fixture.plugin.addCommand as Mock).not.toHaveBeenCalled();
        expect(fixture.plugin.addSettingTab as Mock).not.toHaveBeenCalled();
        expect(() => fixture.host.sessionRuntimes.ensure({ conversationId: 'late', providerId: 'claude', draftModel: null }))
          .toThrow('Session runtime pool is shutting down');
      } finally {
        held.mockRestore();
      }
    });

    it('registers the file explorer context menu', async () => {
      await fixture.plugin.onload();

      expect(fixture.app.workspace.on).toHaveBeenCalledWith(
        'file-menu',
        expect.any(Function),
      );
      expect(fixture.plugin.registerEvent).toHaveBeenCalledWith({ id: 'workspace-event' });
    });

    it('completes onload without waiting for the history scan or loading session metadata', async () => {
      type EmptyMetadataScan = {
        records: [];
        complete: true;
        invalidMetadataIds: [];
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

      // Keep the scan blocked until onload resolves. Awaiting it during startup would deadlock.
      try { await fixture.plugin.onload(); }
      finally { finishHistoryScan({ records: [], complete: true, invalidMetadataIds: [] }); }
      const cachedConversation = fixture.host.getConversationMetadata(restoredMetadata.id);
      const didLoadRestoredMetadata = loadSourceSpy.mock.calls.some(
        ([id]) => id === restoredMetadata.id,
      );
      listSpy.mockRestore();
      loadSourceSpy.mockRestore();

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

      await fixture.plugin.onload();
      expect(fixture.host.getConversationMetadata(restoredMetadata.id)).toBeNull();

      await fixture.host.ensureConversationMetadataLoaded([restoredMetadata.id]);

      expect(fixture.host.getConversationMetadata(restoredMetadata.id)?.title)
        .toBe(restoredMetadata.title);
      expect(loadSourceSpy.mock.calls.map(([id]) => id)).toContain(restoredMetadata.id);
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
      fixture.app.workspace.onLayoutReady = vi.fn((callback: () => void) => {
        layoutCallbacks.push(callback);
      });
      const listSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockResolvedValue({
          records: deviceMetadataRecords(backgroundMetadata),
          complete: true,
          invalidMetadataIds: [],
        });
      const loadSourceSpy = mockMetadataSources(backgroundMetadata);

      await fixture.plugin.onload();
      const beforeLayoutReady = fixture.host.getConversationMetadata(backgroundMetadata.id);
      for (const ready of layoutCallbacks) ready();
      await waitForCondition(() => Boolean(fixture.host.getConversationMetadata(backgroundMetadata.id)));
      const afterBackgroundLoad = fixture.host.getConversationMetadata(backgroundMetadata.id);
      const listCallCount = listSpy.mock.calls.length;
      listSpy.mockRestore();
      loadSourceSpy.mockRestore();

      expect(beforeLayoutReady).toBeNull();
      expect(listCallCount).toBe(1);
      expect(afterBackgroundLoad?.title).toBe(backgroundMetadata.title);
    });

    it('does not start the background metadata scan when unloaded before the scheduled load runs', async () => {
      const layoutCallbacks: Array<() => void> = [];
      fixture.app.workspace.onLayoutReady = vi.fn((callback: () => void) => {
        layoutCallbacks.push(callback);
      });
      const scanSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockResolvedValue({ records: [], complete: true, invalidMetadataIds: [] });

      await fixture.plugin.onload();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        for (const ready of layoutCallbacks) ready();
        fixture.plugin.onunload();
        await vi.runOnlyPendingTimersAsync();
      } finally { vi.useRealTimers(); }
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
      await fixture.plugin.onload();
      const scanSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockImplementation(async (options) => {
          options?.onBatch?.(deviceMetadataRecords(deferredMetadata));
          return {
            records: deviceMetadataRecords(deferredMetadata),
            complete: true,
            invalidMetadataIds: [],
          };
        });
      const loadSourceSpy = mockMetadataSources(deferredMetadata);
      const notifyConversationListChanged = vi.fn();
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([fixture.createUnopenedView({
        notifyConversationListChanged,
      })]);
      const saveSpy = vi.spyOn(fixture.storage.conversationPersistence, 'saveMetadata');
      await fixture.plugin['sessionMetadata'].ensureAllLoaded();
      expect(fixture.host.getConversationMetadata(deferredMetadata.id)?.selectedModel).toBe('claude-code/retired-model');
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
        return { records, complete: true, invalidMetadataIds: [] };
      });
      mockMetadataSources(...rows);
      await fixture.plugin.onload();
      expect(scan).not.toHaveBeenCalled();
      await allowPluginAPI();
      const client = fixture.plugin.api!.listSessions({ limit: 1 });
      const binding = fixture.host.bindSessionTools('caller');
      try {
        await Promise.race([entered.promise, client]);
        expect(fixture.host.getConversationList().map(row => row.id)).toEqual(['caller']);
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
        records: deviceMetadataRecords(row), complete: true, invalidMetadataIds: [],
      });
      await fixture.plugin.onload();
      const compacting = deferred<void>();
      const release = deferred<void>();
      vi.spyOn(fixture.repository, 'compactPersistedProviderState').mockImplementation(async () => {
        compacting.resolve();
        await release.promise;
        return 0;
      });
      await allowPluginAPI();
      const ids = async () => (await fixture.plugin.api!.listSessions()).sessions.map(session => session.sessionId);
      const listed = vi.fn();
      const early = ids().then(listed);
      try {
        await compacting.promise;
        expect(await ids()).toEqual(['known']);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(listed).toHaveBeenCalledWith(['known']);
        const disposed = vi.fn();
        const shutdown = fixture.plugin['sessionMetadata'].dispose().then(disposed);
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
        .mockResolvedValueOnce({ records: deviceMetadataRecords(...rows), complete: true, invalidMetadataIds: [] });
      await fixture.plugin.onload();
      await fixture.host.ensureConversationMetadataLoaded(['known']);
      await allowPluginAPI();
      const ids = async () => (await fixture.plugin.api!.listSessions()).sessions.map(row => row.sessionId);
      expect(await ids()).toEqual(['known']);
      expect(await ids()).toEqual(['later', 'known']);
    });

    it('retries incomplete discovery of workers and related chats before folder registration', async () => {
      const now = testClock()().getTime();
      const common = { providerId: 'claude', selectedModel: 'sonnet', createdAt: now, lastActivityAt: now, sessionId: null } as const;
      const owner = { ...common, id: 'owner', title: 'Plan', collaborationRole: 'orchestrator' } as const;
      const worker = {
        ...common, id: 'worker', title: 'Research', collaborationRole: 'worker', orchestratorId: owner.id,
        origin: { kind: 'session-tool', conversationId: owner.id }, isArchived: true,
      } as const;
      const related = { ...owner, id: 'peer', title: 'Second plan', taskFolderPath: 'Trip' };
      vi.spyOn(fixture.app.vault, 'getAllLoadedFiles').mockReturnValue([createFolder('Trip')]);
      mockMetadataSources(owner, worker, related);
      vi.spyOn(SessionStorage.prototype, 'scan')
        .mockResolvedValueOnce({ records: deviceMetadataRecords(owner), complete: false, invalidMetadataIds: [] })
        .mockResolvedValueOnce({ records: deviceMetadataRecords(owner, worker, related), complete: true, invalidMetadataIds: [] });
      await fixture.plugin.onload();
      const binding = fixture.host.bindSessionTools(owner.id);
      onTestFinished(() => binding.dispose());
      const participants = () => binding.port.context({ action: 'participants', path: 'Trip' }, new AbortController().signal);
      const self = expect.objectContaining({ sessionId: owner.id, role: 'orchestrator', self: true });
      await expect(participants()).resolves.toEqual({ folderPath: 'Trip', participants: [self], relatedChats: [], incomplete: true });
      await expect(participants()).resolves.toEqual({
        folderPath: 'Trip',
        relatedChats: [expect.objectContaining({ sessionId: related.id, title: related.title, running: false })],
        participants: expect.arrayContaining([
          self, expect.objectContaining({ sessionId: worker.id, role: 'worker', archived: true, parentSessionId: owner.id }),
        ]),
      });
    });

    it.each(['repaired', 'removed'])('retries a malformed participant file until it is %s', async outcome => {
      const now = testClock()().getTime();
      const common = { providerId: 'claude', selectedModel: 'sonnet', createdAt: now, lastActivityAt: now, sessionId: null };
      const owner = { ...common, id: 'owner', title: 'Plan', collaborationRole: 'orchestrator' };
      const worker = {
        ...common, id: 'worker', title: 'Research', collaborationRole: 'worker', orchestratorId: owner.id,
        origin: { kind: 'session-tool', conversationId: owner.id },
      };
      const dir = getDeviceSessionsPath(getHostnameKey());
      const ownerPath = `${dir}/owner.meta.json`;
      const workerPath = `${dir}/worker.meta.json`;
      const files = fixture.installVaultFiles({ [dir]: '', [ownerPath]: JSON.stringify(owner), [workerPath]: '{"id":' });
      fixture.app.vault.adapter.list.mockImplementation(async (path: string) => ({
        files: path === dir ? [ownerPath, workerPath] : [], folders: [],
      }));
      await fixture.plugin.onload();
      const binding = fixture.host.bindSessionTools(owner.id);
      onTestFinished(() => binding.dispose());
      const participants = () => binding.port.context({ action: 'participants' }, new AbortController().signal);
      const self = expect.objectContaining({ sessionId: owner.id, self: true });
      await expect(participants()).resolves.toEqual({ folderPath: null, participants: [self], relatedChats: [], incomplete: true });
      // Valid records remain available to ordinary consumers while the file is incomplete.
      await fixture.plugin['sessionMetadata'].ensureAllLoaded();
      expect(fixture.host.getConversationSummary(owner.id)?.title).toBe('Plan');
      if (outcome === 'repaired') files.set(workerPath, JSON.stringify(worker));
      else files.delete(workerPath);
      const repaired = expect.arrayContaining([self, expect.objectContaining({ sessionId: worker.id })]);
      await expect(participants()).resolves.toEqual({ folderPath: null, participants: outcome === 'repaired' ? repaired : [self], relatedChats: [] });
    });

    it('recovers missing model metadata after the background session scan', async () => {
      await fixture.plugin.onload();
      const scanSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockResolvedValue({
          records: [],
          complete: true,
          invalidMetadataIds: [],
        });
      const repository = fixture.repository;
      const recoverySpy = vi.spyOn(repository, 'recoverMissingSelectedModels')
        .mockResolvedValue([]);

      await fixture.plugin['sessionMetadata'].ensureAllLoaded();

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
      await fixture.plugin.onload();
      const scanSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockResolvedValue({
          records: deviceMetadataRecords(metadata),
          complete: true,
          invalidMetadataIds: [],
        });
      const loadSpy = mockMetadataSources(metadata);
      const repository = fixture.repository;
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

      await fixture.plugin['sessionMetadata'].ensureAllLoaded();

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
      fixture.app.vault.adapter.exists.mockImplementation(async (path: string) => (
        path === '.claudian/claudian-settings.json'
      ));
      fixture.app.vault.adapter.read.mockImplementation(async (path: string) => {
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
      const listSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockImplementation(async (options) => {
          options?.onBatch?.(deviceMetadataRecords(restoredMetadata, deferredMetadata));
          return {
            records: deviceMetadataRecords(restoredMetadata, deferredMetadata),
            complete: true,
            invalidMetadataIds: [],
          };
        });
      const loadSourceSpy = mockMetadataSources(
        restoredMetadata,
        deferredMetadata,
      );

      await fixture.plugin.onload();
      await fixture.plugin['sessionMetadata'].ensureAllLoaded();

      const restored = fixture.host.getConversationMetadata(restoredMetadata.id);
      const deferred = fixture.host.getConversationMetadata(deferredMetadata.id);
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

      await fixture.plugin.onload();
      const scanSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockImplementation(async (options) => {
          options?.onBatch?.(deviceMetadataRecords(tombstonedMetadata));
          return {
            records: deviceMetadataRecords(tombstonedMetadata),
            complete: true,
            invalidMetadataIds: [],
          };
        });
      const loadSpy = vi.spyOn(SessionStorage.prototype, 'load')
        .mockResolvedValue(null);

      await fixture.plugin['sessionMetadata'].ensureAllLoaded();

      expect(loadSpy.mock.calls.map(([id]) => id)).toContain(tombstonedMetadata.id);
      expect(fixture.host.getConversationMetadata(tombstonedMetadata.id)).toBeNull();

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

      await fixture.plugin.onload();
      await fixture.repository.adoptStoredMetadata(deviceMetadataRecords(tombstonedMetadata));
      expect(fixture.host.getConversationMetadata(tombstonedMetadata.id)).toBeTruthy();
      const scanSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockImplementation(async (options) => {
          options?.onBatch?.(deviceMetadataRecords(tombstonedMetadata));
          return {
            records: deviceMetadataRecords(tombstonedMetadata),
            complete: true,
            invalidMetadataIds: [],
          };
        });
      const loadSpy = vi.spyOn(SessionStorage.prototype, 'load')
        .mockResolvedValue(null);

      await fixture.plugin['sessionMetadata'].ensureAllLoaded();

      expect(fixture.host.getConversationMetadata(tombstonedMetadata.id)).toBeNull();

      scanSpy.mockRestore();
      loadSpy.mockRestore();
    });

  });

  describe('onunload', () => {
    it('disposes the application execution lifecycle registry', async () => {
      await fixture.plugin.onload();
      const disposeSpy = vi.spyOn(
        fixture.plugin.executionLifecycleRegistry,
        'dispose',
      );

      fixture.plugin.onunload();
      await fixture.plugin['applicationShutdownPromise'];

      expect(disposeSpy).toHaveBeenCalledTimes(1);
    });

    it('fences session tools synchronously and joins the service before provider teardown', async () => {
      await fixture.plugin.onload();
      const host = fixture.host;
      const binding = host.bindSessionTools('caller');
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const dispose = vi.spyOn(SessionMessagingService.prototype, 'dispose').mockReturnValueOnce(pending);
      const disposeWorkspaces = vi.spyOn(ProviderWorkspaceRegistry, 'disposeInitialized');
      fixture.plugin.onunload();
      try {
        await expect(binding.port.list({ includeProviders: false, limit: 50 }, new AbortController().signal)).rejects.toThrow('shutting down');
        await waitForCondition(() => dispose.mock.calls.length > 0);
        expect(disposeWorkspaces).not.toHaveBeenCalled();
      } finally {
        release();
        await fixture.plugin['applicationShutdownPromise'];
        dispose.mockRestore();
        disposeWorkspaces.mockRestore();
      }
    });

    it.each([false, true])('closes the session endpoint after workspace cleanup settles (failure: %s)', async fails => {
      await fixture.plugin.onload();
      expect(fixture.plugin.providerHost.sessionToolEndpoint).toBeInstanceOf(LoopbackSessionToolServer);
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
      fixture.plugin.onunload();
      const shutdown = fixture.plugin['applicationShutdownPromise']!.then(() => { stopped = true; });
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
      await fixture.plugin.onload();
      const failure = new Error('archive cleanup failed');
      vi.spyOn(fixture.plugin['nativeSessionArchives'], 'dispose').mockRejectedValueOnce(failure);
      const disposeWorkspaces = vi.spyOn(ProviderWorkspaceRegistry, 'disposeInitialized');
      const close = vi.spyOn(LoopbackSessionToolServer.prototype, 'close');

      fixture.plugin.onunload();
      await expect(fixture.plugin['applicationShutdownPromise']).rejects.toBe(failure);

      expect(disposeWorkspaces).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      expect(disposeWorkspaces.mock.invocationCallOrder[0]).toBeLessThan(close.mock.invocationCallOrder[0]);
    });

    it('drains views and detached sessions before disposing execution and workspace resources', async () => {
      await fixture.plugin.onload();
      const pool = fixture.host.sessionRuntimes;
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
      fixture.app.workspace.getLeavesOfType.mockImplementation((type: string) => type === VIEW_TYPE_CLAUDIAN ? [{
        view: {
          prepareForPluginUnload,
          getTabManager: vi.fn(),
        },
      }] : []);
      const disposeExecution = vi.spyOn(
        fixture.plugin.executionLifecycleRegistry,
        'dispose',
      ).mockResolvedValue(undefined);
      const disposeWorkspaces = vi.spyOn(
        ProviderWorkspaceRegistry,
        'disposeInitialized',
      ).mockResolvedValue(undefined);

      fixture.plugin.onunload();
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
      await fixture.plugin['applicationShutdownPromise'];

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
      fixture.app.workspace.getLeavesOfType.mockReturnValue([mockLeaf]);

      await fixture.plugin.onload();
      await fixture.views.activateView();

      expect(fixture.app.workspace.revealLeaf).toHaveBeenCalledWith(mockLeaf);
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
      fixture.app.workspace.getLeavesOfType.mockReturnValue([]);
      fixture.app.workspace.getRightLeaf.mockReturnValue(mockRightLeaf);
      fixture.app.workspace.getMostRecentLeaf.mockReturnValue({ id: 'previous-editor-leaf' });

      await fixture.plugin.onload();
      await fixture.views.activateView();

      expect(fixture.app.workspace.getRightLeaf).toHaveBeenCalledWith(false);
      expect(mockRightLeaf.setViewState).toHaveBeenCalledWith({
        type: VIEW_TYPE_CLAUDIAN,
        active: true,
      });
      expect(fixture.app.workspace.revealLeaf).toHaveBeenCalledWith(mockRightLeaf);
      expect(focusActiveInput).toHaveBeenCalledTimes(1);
      expect(fixture.app.workspace.revealLeaf.mock.invocationCallOrder[0]).toBeLessThan(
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
      fixture.app.workspace.getLeavesOfType.mockReturnValue([]);
      fixture.app.workspace.getRightLeaf.mockReturnValue(mockRightLeaf);
      fixture.app.workspace.on.mockImplementation((event: string, listener: (leaf: unknown) => void) => {
        const eventRef = { event, listener };
        if (event === 'active-leaf-change') {
          activeLeafListeners.set(eventRef, listener);
        }
        return eventRef;
      });
      fixture.app.workspace.offref = vi.fn((eventRef: object) => {
        activeLeafListeners.delete(eventRef);
      });

      await fixture.plugin.onload();
      const activation = fixture.views.activateView();
      for (const listener of activeLeafListeners.values()) {
        listener({ id: 'newer-editor-leaf' });
      }
      resolveViewSetup();
      await activation;

      expect(fixture.app.workspace.revealLeaf).toHaveBeenCalledWith(mockRightLeaf);
      expect(focusActiveInput).not.toHaveBeenCalled();
      expect(activeLeafListeners.size).toBe(0);
    });

    it('should create new leaf in left sidebar when chatViewPlacement is left-sidebar', async () => {
      const mockLeftLeaf = {
        setViewState: vi.fn().mockResolvedValue(undefined),
      };
      fixture.app.workspace.getLeavesOfType.mockReturnValue([]);
      fixture.app.workspace.getLeftLeaf.mockReturnValue(mockLeftLeaf);

      await fixture.plugin.onload();
      (fixture.plugin.settings as ClaudianSettings).chatViewPlacement = 'left-sidebar';
      await fixture.views.activateView();

      expect(fixture.app.workspace.getLeftLeaf).toHaveBeenCalledWith(false);
      expect(fixture.app.workspace.getRightLeaf).not.toHaveBeenCalled();
      expect(fixture.app.workspace.getLeaf).not.toHaveBeenCalled();
      expect(mockLeftLeaf.setViewState).toHaveBeenCalledWith({
        type: VIEW_TYPE_CLAUDIAN,
        active: true,
      });
    });

    it('should handle null right leaf gracefully', async () => {
      fixture.app.workspace.getLeavesOfType.mockReturnValue([]);
      fixture.app.workspace.getRightLeaf.mockReturnValue(null);

      await fixture.plugin.onload();

      // Should not throw
      await expect(fixture.views.activateView()).resolves.not.toThrow();
    });

    it('should create new leaf in main editor area when chatViewPlacement is main-tab', async () => {
      const mockMainLeaf = {
        setViewState: vi.fn().mockResolvedValue(undefined),
      };
      fixture.app.workspace.getLeavesOfType.mockReturnValue([]);
      fixture.app.workspace.getLeaf.mockReturnValue(mockMainLeaf);

      await fixture.plugin.onload();
      (fixture.plugin.settings as ClaudianSettings).chatViewPlacement = 'main-tab';
      await fixture.views.activateView();

      expect(fixture.app.workspace.getLeaf).toHaveBeenCalledWith('tab');
      expect(fixture.app.workspace.getRightLeaf).not.toHaveBeenCalled();
      expect(fixture.app.workspace.getLeftLeaf).not.toHaveBeenCalled();
      expect(mockMainLeaf.setViewState).toHaveBeenCalledWith({
        type: VIEW_TYPE_CLAUDIAN,
        active: true,
      });
    });

    it('should handle null main leaf gracefully when chatViewPlacement is main-tab', async () => {
      fixture.app.workspace.getLeavesOfType.mockReturnValue([]);
      fixture.app.workspace.getLeaf.mockReturnValue(null);

      await fixture.plugin.onload();
      (fixture.plugin.settings as ClaudianSettings).chatViewPlacement = 'main-tab';

      await expect(fixture.views.activateView()).resolves.not.toThrow();
    });
  });

  describe('ribbon icon callback', () => {
    it('reveals existing view when ribbon icon is clicked', async () => {
      await fixture.plugin.onload();
      const mockLeaf = { id: 'existing' };
      fixture.app.workspace.getLeavesOfType.mockReturnValue([mockLeaf]);

      expect(fixture.plugin.addRibbonIcon).toHaveBeenCalledWith(
        'bot',
        'Open Claudian',
        expect.any(Function),
      );
      const ribbonCallback = (fixture.plugin.addRibbonIcon as Mock).mock.calls[0][2];
      await ribbonCallback();

      expect(fixture.app.workspace.revealLeaf).toHaveBeenCalledWith(mockLeaf);
    });
  });

  describe('toggle chat view command', () => {
    async function runToggle() {
      const command = getRegisteredCommand('open-view');
      expect(command.name).toBe('Toggle chat view');
      await command.callback();
    }

    it('reveals and focuses a chat in the main area instead of closing it', async () => {
      await fixture.plugin.onload();
      const rootSplit = {};
      Object.assign(fixture.app.workspace, { leftSplit: { collapsed: false }, rightSplit: { collapsed: false }, rootSplit });
      const leaf = {
        getRoot: () => rootSplit,
        view: { getTabManager: vi.fn(), focusActiveInput: vi.fn(), containerEl: { isShown: () => true } },
      };
      fixture.app.workspace.getLeavesOfType.mockReturnValue([leaf]);

      await runToggle();

      expect(fixture.app.workspace.revealLeaf).toHaveBeenCalledWith(leaf);
      expect(leaf.view.focusActiveInput).toHaveBeenCalledTimes(1);
      expect(fixture.app.workspace.detachLeavesOfType).not.toHaveBeenCalled();
    });

    it('opens a chat when none exists', async () => {
      await fixture.plugin.onload();
      const rightLeaf = { setViewState: vi.fn().mockResolvedValue(undefined) };
      fixture.app.workspace.getRightLeaf.mockReturnValue(rightLeaf);

      await runToggle();

      expect(rightLeaf.setViewState).toHaveBeenCalledWith({ type: VIEW_TYPE_CLAUDIAN, active: true });
      expect(fixture.app.workspace.revealLeaf).toHaveBeenCalledWith(rightLeaf);
    });
  });

  it.each([
    ['focus-zen-mode-input', 'Toggle chat input focus'],
    ['toggle-zen-mode-history', 'Toggle zen mode history'],
  ])('registers %s for hotkey assignment', async (id, name) => {
    await fixture.plugin.onload();
    const command = getRegisteredCommand(id);
    expect(command.name).toBe(name);
    expect(command.checkCallback(true)).toBe(false);
  });

  describe('new-tab command', () => {
    it('routes current-tab commands to the focused view when several leaves exist', async () => {
      await fixture.plugin.onload();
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
      fixture.app.workspace.getLeavesOfType.mockReturnValue([first, focused]);
      fixture.app.workspace.getActiveViewOfType.mockReturnValue(focused.view);
      expect(getRegisteredCommand('close-current-tab').checkCallback(false)).toBe(true);
      expect(getRegisteredCommand('new-session').checkCallback(false)).toBe(true);
      expect(focused.view.closeActiveTab).toHaveBeenCalledTimes(1);
      expect(focused.view.manager.createNewConversation).toHaveBeenCalledTimes(1);
      expect(first.view.closeActiveTab).not.toHaveBeenCalled();
      expect(first.view.manager.createNewConversation).not.toHaveBeenCalled();
      fixture.app.workspace.getActiveViewOfType.mockReturnValue(null);
      expect(fixture.host.getView()).toBe(first.view);
    });

    it('delegates New to the focused view layout', async () => {
      await fixture.plugin.onload();

      const startNewConversation = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(fixture.views, 'getView').mockReturnValue(fixture.createUnopenedView({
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
      await fixture.plugin.onload();

      vi.spyOn(fixture.views, 'getView').mockReturnValue(fixture.createUnopenedView({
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
      await fixture.plugin.onload();

      const renameActiveTab = vi.fn().mockReturnValue(true);
      const view = {
        isTabBarVisible: vi.fn().mockReturnValue(true),
        renameActiveTab,
        getTabManager: vi.fn().mockReturnValue({}),
      };
      vi.spyOn(fixture.views, 'getView').mockReturnValue(fixture.createUnopenedView(view));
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
      await fixture.plugin.onload();

      const createNewTab = vi.fn().mockResolvedValue(undefined);
      const focusActiveInput = vi.fn();
      const mockView = fixture.createUnopenedView({
        createNewTab,
        focusActiveInput,
      });

      let viewOpened = false;
      vi.spyOn(fixture.views, 'activateView').mockImplementation(async () => {
        viewOpened = true;
      });
      vi.spyOn(fixture.views, 'getView').mockImplementation(() => (
        viewOpened ? mockView : null
      ));

      const command = getRegisteredCommand('new-tab');

      expect(command.checkCallback(true)).toBe(true);
      expect(command.checkCallback(false)).toBe(true);

      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(fixture.views.activateView).toHaveBeenCalledTimes(1);
      expect(createNewTab).not.toHaveBeenCalled();
      expect(focusActiveInput).toHaveBeenCalledTimes(1);
    });

    it('starts from the fresh runtime tab after reopening a persisted layout', async () => {
      (fixture.plugin.loadData as Mock).mockResolvedValue({
        tabManagerState: {
          openTabs: [
            { tabId: 'tab-1', conversationId: null },
          ],
          activeTabId: 'tab-1',
        },
      });

      await fixture.plugin.onload();

      const createNewTab = vi.fn().mockResolvedValue(undefined);
      const focusActiveInput = vi.fn();
      const mockView = fixture.createUnopenedView({
        createNewTab,
        focusActiveInput,
      });

      let viewOpened = false;
      vi.spyOn(fixture.views, 'activateView').mockImplementation(async () => {
        viewOpened = true;
      });
      vi.spyOn(fixture.views, 'getView').mockImplementation(() => (
        viewOpened ? mockView : null
      ));

      const command = getRegisteredCommand('new-tab');

      expect(command.checkCallback(true)).toBe(true);
      expect(command.checkCallback(false)).toBe(true);

      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(fixture.views.activateView).toHaveBeenCalledTimes(1);
      expect(createNewTab).not.toHaveBeenCalled();
      expect(focusActiveInput).toHaveBeenCalledTimes(1);
    });

    it('stays available regardless of the former tab limit', async () => {
      await fixture.plugin.onload();

      const mockView = fixture.createUnopenedView({
        getTabManager: vi.fn().mockReturnValue({
          canCreateTab: vi.fn().mockReturnValue(false),
        }),
      });

      vi.spyOn(fixture.views, 'getView').mockReturnValue(fixture.createUnopenedView(mockView));

      const command = getRegisteredCommand('new-tab');

      expect(command.checkCallback(true)).toBe(true);
    });

    it('keeps tab commands unavailable while a Claudian leaf view is not initialized', async () => {
      await fixture.plugin.onload();

      fixture.app.workspace.getLeavesOfType.mockReturnValue([{ view: {} }]);

      for (const commandId of ['new-tab', 'new-session', 'close-current-tab']) {
        const command = getRegisteredCommand(commandId);

        expect(() => command.checkCallback(true)).not.toThrow();
        expect(command.checkCallback(true)).toBe(false);
      }
    });

    it('ignores the persisted runtime layout when checking new-tab availability', async () => {
      (fixture.plugin.loadData as Mock).mockResolvedValue({
        tabManagerState: {
          openTabs: [
            { tabId: 'tab-1', conversationId: null },
            { tabId: 'tab-2', conversationId: null },
            { tabId: 'tab-3', conversationId: null },
          ],
          activeTabId: 'tab-3',
        },
      });

      await fixture.plugin.onload();

      vi.spyOn(fixture.views, 'getView').mockReturnValue(null);

      const command = getRegisteredCommand('new-tab');

      expect(command.checkCallback(true)).toBe(true);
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
      const files = fixture.installVaultFiles({});
      await fixture.plugin.onload();
      const host = fixture.host;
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

  it('registers a task folder and chat title through the bound session without enabling the plugin API', async () => {
    fixture.installVaultFiles({});
    await fixture.plugin.onload();
    const { host, app } = fixture;
    vi.spyOn(app.vault, 'getAllLoadedFiles').mockReturnValue([createFolder('Research')]);
    const root = await host.createConversation({ chatRole: 'orchestrator' });
    const binding = host.bindSessionTools(root.id);
    onTestFinished(() => binding.dispose());
    const signal = new AbortController().signal;
    await binding.port.context({ action: 'set_folder', path: 'Research' }, signal);
    await binding.port.context({ action: 'rename', title: 'Wildflowers' }, signal);
    expect(host.getConversationSummary(root.id)).toMatchObject({ title: 'Wildflowers', chatMembership: { taskFolderPath: 'Research' } });
    await host.renameConversation(root.id, 'My garden');
    await expect(binding.port.context({ action: 'rename', title: 'Plants' }, signal)).rejects.toThrow(/user/i);
    expect(host.getConversationSummary(root.id)?.title).toBe('My garden');
  });

  it('reports the reserved project memory path once if a rename displaces a task folder', async () => {
    const project = projectRecord({ id: 'planning', memoryPath: 'Research/Task.md', isArchived: true });
    vi.spyOn(ProjectStore.prototype, 'load').mockResolvedValue({ records: [project], invalidCount: 0 });
    await fixture.plugin.onload();
    const root = await fixture.host.createConversation({ chatRole: 'orchestrator' });
    await fixture.host.updateChatContext(root.id, { taskFolderPath: 'Draft' });
    vi.mocked(Notice).mockClear();
    await fixture.plugin['vaultContentEvents'].handleRename(createFolder('Research'), 'Draft');
    expect(Notice).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(project.memoryPath));
    expect(fixture.host.getConversationSummary(root.id)?.chatMembership?.taskFolderPath).toBeUndefined();
  });

  it('reserves the task note of an orchestrator repaired after the startup scan', async () => {
    const vault = await DesktopVault.create();
    const { adapter } = fixture.app.vault;
    Object.assign(fixture.app.vault, { adapter: vault.app.vault.adapter });
    onTestFinished(async () => {
      Object.assign(fixture.app.vault, { adapter });
      await vault.dispose();
    });
    const path = `${getDeviceSessionsPath(getHostnameKey())}/owner.meta.json`;
    await vault.mkdir('Research');
    await vault.write(path, '{"id":');
    await fixture.plugin.onload();
    await fixture.plugin['sessionMetadata'].ensureAllLoaded();
    await vault.write(path, JSON.stringify({
      id: 'owner', title: 'Fieldwork', providerId: 'claude', sessionId: null, selectedModel: 'sonnet',
      createdAt: testDate().getTime(), lastActivityAt: testDate().getTime(), collaborationRole: 'orchestrator',
      taskFolderPath: 'Research',
    }));
    const memoryPath = 'Research/Task.md';
    await expect(fixture.host.projects.create({ name: 'Launch', instructions: '', memoryPath }))
      .rejects.toThrow(memoryPath);
    expect(fixture.host.getConversationSummary('owner')?.chatMembership?.taskFolderPath).toBe('Research');
    expect(await vault.files.exists(memoryPath)).toBe(false);
  });

  it.each(['create', 'move'])('protects a registered task note before it exists when projects %s a memory file', async operation => {
    const project = projectRecord({ id: 'planning', memoryPath: 'Planning.md' });
    vi.spyOn(ProjectStore.prototype, 'load').mockResolvedValue({ records: [project], invalidCount: 0 });
    const owner = {
      id: 'owner', title: 'Fieldwork', providerId: 'claude', sessionId: null, selectedModel: 'sonnet',
      createdAt: testDate().getTime(), lastActivityAt: testDate().getTime(), collaborationRole: 'orchestrator', isArchived: true,
      taskFolderPath: 'Research',
    } as const;
    const scan = vi.spyOn(SessionStorage.prototype, 'scan').mockImplementation(async options => {
      const records = deviceMetadataRecords(owner);
      options?.onBatch?.(records);
      return { records, complete: true, invalidMetadataIds: [] };
    });
    mockMetadataSources(owner);
    const vault = await DesktopVault.create();
    const { adapter } = fixture.app.vault;
    Object.assign(fixture.app.vault, { adapter: vault.app.vault.adapter });
    try {
      await vault.mkdir('Research');
      await vault.write('Planning.md', 'Shared decisions');
      await fixture.plugin.onload();
      const { projects } = fixture.host;
      expect(scan).not.toHaveBeenCalled();
      const memoryPath = 'Research/task.md';
      const claiming = operation === 'create'
        ? projects.create({ name: 'Launch', instructions: '', memoryPath })
        : projects.update(project.id, { memoryPath });
      await expect(claiming).rejects.toThrow(/Research\/task.md/i);
      expect(projects.list()).toEqual([project]);
      expect(await vault.files.exists(memoryPath)).toBe(false);
      expect(await vault.read('Planning.md')).toBe('Shared decisions');
    } finally {
      Object.assign(fixture.app.vault, { adapter });
      await vault.dispose();
    }
  });

  describe('outside-client API', () => {
    it('publishes the API and fires the turn-ended workspace event once a session settles', async () => {
      await fixture.plugin.onload();
      await allowPluginAPI();
      expect(fixture.plugin.api.version).toBe(1);
      expect(fixture.plugin.api.getActiveSessionId()).toBeNull();
      const host = fixture.host;
      const conversation = await host.createConversation();
      const runtime = host.sessionRuntimes.ensure({ conversationId: conversation.id, providerId: conversation.providerId, draftModel: null });
      let finish!: () => void;
      const turn = runtime.turns.run(() => new Promise<void>(resolve => { finish = resolve; }));
      await Promise.resolve();
      expect(runtime.isWorking).toBe(true);
      expect(fixture.app.workspace.trigger).not.toHaveBeenCalled();
      finish();
      await turn;
      expect(fixture.app.workspace.trigger).toHaveBeenCalledTimes(1);
      expect(fixture.app.workspace.trigger).toHaveBeenCalledWith('claudian:turn-ended', { sessionId: conversation.id });
    });

    async function setupClientBackend() {
      const backend = new FakeSideBackend();
      vi.spyOn(ProviderRegistry, 'createExecutionBackend').mockReturnValue(backend);
      await fixture.plugin.onload();
      const host = fixture.host;
      await host.mutateSettings(settings => {
        settings.providerConfigs.claude = claudeCatalogFixture(['claude-sonnet-4-5'], ['low', 'high']);
        settings.model = 'claude-sonnet-4-5';
        settings.lastSelectedChatModel = { providerId: 'claude', model: settings.model };
        settings.allowPluginAPIActions = true;
        settings.enableAutoTitleGeneration = false;
      });
      vi.spyOn(claudeProviderRegistration.workspace, 'initialize').mockResolvedValue({});
      return backend;
    }

    /** A reload destroys the old window without calling onunload or waiting for promises. */
    async function restart() {
      // Module state goes with the window.
      await ProviderWorkspaceRegistry.disposeInitialized();
      fixture.app.workspace.onLayoutReady.mockClear();
      const restarted = fixture.createPlugin();
      await restarted.onload();
      onTestFinished(() => restarted.onunload());
      for (const [ready] of fixture.app.workspace.onLayoutReady.mock.calls) ready();
      return restarted['chatHost'];
    }

    it.each(['preparing', 'running'])('delivers waiting messages once after a reload while %s without plugin unload', async phase => {
      fixture.installVaultFiles({});
      const backend = await setupClientBackend();
      const { host } = fixture;
      const sender = await host.createConversation();
      const recipient = await host.createConversation();
      const binding = host.bindSessionTools(sender.id);
      const signal = new AbortController().signal;
      const send = (text: string) => binding.port.send({ sessionId: recipient.id, text }, signal);
      const preparing = deferred<void>();
      const release = deferred<void>();
      if (phase === 'preparing') {
        vi.spyOn(host.executionPersistence, 'assertConversationExecutionAuthority').mockImplementationOnce(() => {
          preparing.resolve();
          return release.promise;
        });
      }
      const first = phase === 'preparing' ? preparing.promise : backend.nextRequest(() => true);
      expect((await send('First')).status).toBe('started');
      await first;
      expect((await send('Waiting one')).status).toBe('queued');
      expect((await send('Waiting two')).status).toBe('queued');
      binding.dispose();
      window.dispatchEvent(new Event('pagehide'));
      // The old window's preparation can still unwind; it must neither send nor drop what the next one owns.
      release.resolve();
      const sentBefore = backend.sessions.flatMap(session => session.requests).length;

      const resumed = await restart();
      const expected = phase === 'preparing' ? ['First', 'Waiting one', 'Waiting two'] : ['Waiting one', 'Waiting two'];
      const requests = () => backend.sessions.flatMap(session => session.requests).slice(sentBefore)
        .map(request => decodeSessionMessage(request.input.map(block => block.type === 'text' ? block.text : '').join('')));
      for (const [index] of expected.entries()) {
        await waitForCondition(() => requests().length === index + 1);
        backend.latest.complete();
        await resumed.sessionRuntimes.get(recipient.id)!.turns.drain();
      }
      expect(requests()).toEqual(expected.map(text => ({ from: sender.title, sessionId: sender.id, text })));
      expect(await resumed.bindSessionTools(sender.id).port.listProfiles(signal)).not.toHaveProperty('undeliveredMessages');

      window.dispatchEvent(new Event('pagehide'));
      const again = await restart();
      await again.loadConversationList();
      expect(again.sessionRuntimes.get(recipient.id)).toBeNull();
      expect(requests()).toHaveLength(expected.length);
    });

    it('sends a scheduled message once when Obsidian starts again within minutes of its time', async () => {
      fixture.installVaultFiles({});
      const backend = await setupClientBackend();
      const { host } = fixture;
      const sender = await host.createConversation();
      const recipient = await host.createConversation();
      const at = testTime({ hours: 1 });
      const signal = new AbortController().signal;
      expect(await host.bindSessionTools(sender.id).port.send({ sessionId: recipient.id, text: 'Morning check', at }, signal))
        .toMatchObject({ status: 'scheduled', at });
      window.dispatchEvent(new Event('pagehide'));

      const early = await restart();
      await early.loadConversationList();
      expect(early.sessionRuntimes.get(recipient.id)).toBeNull();
      window.dispatchEvent(new Event('pagehide'));

      vi.useFakeTimers({ toFake: ['Date'], now: testDate({ minutes: 65 }) });
      onTestFinished(() => { vi.useRealTimers(); });
      const sent = backend.nextRequest(() => true);
      const resumed = await restart();
      await sent;
      backend.latest.complete();
      await resumed.sessionRuntimes.get(recipient.id)!.turns.drain();
      window.dispatchEvent(new Event('pagehide'));

      const again = await restart();
      await again.loadConversationList();
      expect(again.sessionRuntimes.get(recipient.id)).toBeNull();
      expect(backend.sessions.flatMap(session => session.requests)).toHaveLength(1);
    });

    it('starts a scheduled session once when Obsidian starts again within minutes of its time', async () => {
      fixture.installVaultFiles({});
      const backend = await setupClientBackend();
      const { host } = fixture;
      const sender = await host.createConversation();
      const signal = new AbortController().signal;
      await host.bindSessionTools(sender.id).port.manageTask({
        title: 'Plan', text: 'Plan the day', at: testTime({ hours: 1 }), permissionMode: 'yolo',
      }, signal);
      expect(await host.loadConversationList()).toHaveLength(1);
      window.dispatchEvent(new Event('pagehide'));

      vi.useFakeTimers({ toFake: ['Date'], now: testDate({ minutes: 65 }) });
      onTestFinished(() => { vi.useRealTimers(); });
      const sent = backend.nextRequest(() => true);
      const resumed = await restart();
      await sent;
      const started = (await resumed.loadConversationList()).filter(conversation => conversation.id !== sender.id);
      expect(started).toHaveLength(1);
      expect(started[0].origin).toBeUndefined();
      expect(backend.latest.requests[0].configuration.permissionMode).toBe('yolo');
      backend.latest.complete();
      await resumed.sessionRuntimes.get(started[0].id)!.turns.drain();
      window.dispatchEvent(new Event('pagehide'));

      const again = await restart();
      await again.loadConversationList();
      expect(again.storage.mailbox.scheduled).toEqual([]);
      expect(backend.sessions.flatMap(session => session.requests)).toHaveLength(1);
    });

    it('saves and sends a scheduled prompt, updating other views, when one view fails to update', async () => {
      const backend = await setupClientBackend();
      const { host } = fixture;
      const { id } = await host.createConversation({ providerId: 'claude', selectedModel: host.settings.model });
      const healthy = { notifyConversationListChanged: vi.fn() };
      const failing = { notifyConversationListChanged: vi.fn(() => { throw new Error('detached view'); }) };
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([fixture.createUnopenedView(failing), fixture.createUnopenedView(healthy)]);
      await host.scheduledPrompts.save({ title: 'Task', recipientId: id, text: 'Later', at: testTime({ days: 1 }) });
      expect(healthy.notifyConversationListChanged).toHaveBeenCalled();
      const sent = backend.nextRequest(() => true);
      host.scheduledPrompts.sendNow(host.scheduledPrompts.list()[0].id);
      expect((await sent).input).toEqual([{ type: 'text', text: 'Later' }]);
      expect(host.scheduledPrompts.list()).toEqual([]);
      backend.latest.complete();
      await host.sessionRuntimes.get(id)!.turns.drain();
    });

    async function setupDraftView(width: number) {
      const project = projectRecord({ id: 'research', instructions: 'Use footnotes.' });
      vi.spyOn(ProjectStore.prototype, 'load').mockResolvedValue({ records: [project], invalidCount: 0 });
      const backend = await setupClientBackend();
      const { host, plugin, app } = fixture;
      await host.mutateSettings(settings => {
        settings.providerConfigs.claude = claudeCatalogFixture(['claude-sonnet-4-5', 'claude-haiku-4-5'], ['low', 'high']);
        settings.lastSelectedChatModel = { providerId: 'claude', model: 'claude-haiku-4-5' };
      });
      const note = Object.assign(new TFile(), { path: 'Notes/Topic.md' });
      vi.spyOn(app.vault, 'getAllLoadedFiles').mockReturnValue([note]);
      const events = new Events();
      Object.assign(app.workspace, { on: events.on.bind(events), offref: events.offref.bind(events) });
      const contentEl = document.body.createDiv();
      contentEl.getBoundingClientRect = () => new DOMRect(0, 0, width, 0);
      const view = await createClaudianView({ host, contentEl });
      view.load();
      onTestFinished(async () => { await view.onClose(); view.unload(); });
      await view.onOpen();
      await view.setState({}, { history: false });
      const leaf = { view, loadIfDeferred: vi.fn(async () => undefined), getViewState: () => ({ state: view.getState() }) };
      Object.assign(view, { leaf });
      app.workspace.getLeavesOfType.mockReturnValue([leaf]);
      return { view, plugin, host, backend, project, note };
    }

    it('keeps a new API turn detached while its background tab receives the unread badge', async () => {
      const { view, plugin, host, backend } = await setupDraftView(400);
      const original = view.getActiveTab();
      const first = backend.nextRequest(() => true);
      const { sessionId } = await plugin.api.createSession({ text: 'Summarize', title: 'Digest' });
      await first;
      await plugin.api.openSession(sessionId, { background: true });
      expect(view.getActiveTab()).toBe(original);
      expect(host.sessionRuntimes.getAttachment(sessionId)).toBeNull();
      expect(view.getTabManager()!.getTabIdentities().some(tab => tab.conversationId === sessionId)).toBe(true);
      backend.latest.emitText('Summary');
      backend.latest.complete();
      await host.sessionRuntimes.get(sessionId)!.turns.drain();
      const tabs = within(view.contentEl);
      await tabs.findByRole('button', { name: 'Digest, finished, ready to review' });
      await plugin.api.markRead(sessionId);
      await tabs.findByRole('button', { name: 'Digest, idle' });
    });

    it('opens a separate draft and submits the selected model, project and note only on manual send', async () => {
      const { view, plugin, host, backend, project, note } = await setupDraftView(400);
      const original = view.getTabManager()!.getActiveTab()!;
      original.controllers.drafts.restore('main', { content: 'keep' });
      const before = await plugin.api.listSessionOptions();
      await plugin.api.openDraft({
        text: 'Summarize', provider: 'claude', model: 'claude-sonnet-4-5', reasoning: 'low',
        projectId: project.id, linkedContentPath: 'Notes/./Topic.md',
      });
      const draft = view.getTabManager()!.getActiveTab()!;
      expect(draft.conversationId).toBeNull();
      expect(draft.id).not.toBe(original.id);
      expect(original.controllers.drafts.capture('main').content).toBe('keep');
      expect(draft.controllers.drafts.capture('main').content).toBe('Summarize');
      expect(host.getConversationList()).toHaveLength(0);
      expect(backend.sessions).toHaveLength(0);
      expect(await plugin.api.listSessionOptions()).toEqual(before);
      const request = backend.nextRequest(() => true);
      const sending = draft.controllers.inputController.sendMessage();
      const first = await request;
      backend.latest.complete();
      await sending;
      expect(first.configuration).toMatchObject({
        model: 'claude-code/claude-sonnet-4-5', reasoning: 'low',
        systemInstructions: { instructions: expect.stringContaining('Use footnotes.') },
      });
      expect(first.context?.linkedContent).toEqual({ path: note.path });
      expect(first.input).toEqual([{ type: 'text', text: 'Summarize' }]);
      expect(host.getConversationList()).toHaveLength(1);
    });

    it('leaves an unavailable new-chat profile unresolved instead of silently switching providers', async () => {
      const profile = {
        id: 'offline', name: 'Review', prompt: '', description: '', providerId: 'opencode',
        model: 'opencode:anthropic/unavailable', reasoning: null, permissionMode: null,
      };
      vi.spyOn(ProfileStore.prototype, 'load').mockResolvedValue({ records: [profile], invalidCount: 0 });
      const { host, view } = await setupDraftView(400);
      const draft = view.getTabManager()!.getActiveTab()!;
      expect(host.settings.newChatProfileId).toBe(profile.id);
      expect(draft.controllers.conversationController.context.profileId).toBe(profile.id);
      expect(draft.providerId).toBeNull();
    });

    it('pauses only repeating starts for an explicitly removed profile', async () => {
      vi.spyOn(ProfileStore.prototype, 'load').mockResolvedValue({ records: [], invalidCount: 0 });
      vi.spyOn(ProfileStore.prototype, 'save').mockResolvedValue(undefined);
      vi.spyOn(ProfileStore.prototype, 'remove').mockResolvedValue(undefined);
      const { host } = await setupDraftView(400);
      const profile = host.profiles.get(host.settings.newChatProfileId ?? undefined)!;
      const repeat = { everyMinutes: 60, start: new Date(Date.now() + 3600000).toISOString() };
      const draft = { title: 'Check', text: 'Start', repeat };
      const scheduled = host.scheduledPrompts;
      const id = await scheduled.save({ ...draft, newSession: { profileId: profile.id } });
      const raw = await scheduled.save({ ...draft, newSession: { provider: 'claude', model: 'claude-sonnet-4-5' } });
      await host.profiles.remove(profile.id);
      expect(scheduled.list().find(task => task.id === id)?.at).toBeNull();
      expect(scheduled.list().find(task => task.id === raw)?.at).toBe(repeat.start);
    });

    it.each([['compact', 400], ['wide', 640]] as const)('opens an editable profile in a fresh %s draft and uses it on first send', async (layout, width) => {
      const profile = {
        id: 'profile-1', name: 'Reviewer', prompt: 'Check the evidence.', description: '', providerId: 'claude',
        model: 'claude-code/claude-sonnet-4-5', reasoning: 'low', permissionMode: 'yolo',
      };
      vi.spyOn(ProfileStore.prototype, 'load').mockResolvedValue({ records: [profile], invalidCount: 0 });
      const { view, plugin, host, backend, project } = await setupDraftView(width);
      const defaults = structuredClone(host.settings);
      expect(defaults.newChatProfileId).toBe(profile.id);
      expect(view.getTabManager()!.getActiveTab()!.controllers.conversationController.context.profileId).toBe(profile.id);
      await plugin.api.openDraft({ text: 'Summarize', projectId: project.id });
      const draft = view.getTabManager()!.getActiveTab()!;
      expect(draft.lifecycleState).toBe(layout === 'wide' ? 'provisional' : 'open');
      expect(host.getConversationList()).toHaveLength(0);
      expect(backend.sessions).toHaveLength(0);
      const ui = within(draft.dom.inputComposerEl);
      expect(ui.getByRole('button', { name: 'Permission mode: YOLO' })).toBeDefined();
      fireEvent.click(ui.getByRole('button', { name: /^Model:/ }));
      expect(ui.getByRole('option', { name: /^Reviewer/, selected: true })).toBeDefined();
      fireEvent.click(ui.getByRole('button', { name: /^Model:/ }));
      expect(host.settings).toEqual(defaults);

      const request = backend.nextRequest(() => true);
      const sending = draft.controllers.inputController.sendMessage();
      const first = await request;
      backend.latest.complete();
      await sending;
      expect(first.configuration).toMatchObject({ model: profile.model, reasoning: 'low', permissionMode: 'yolo' });
      expect(first.configuration.systemInstructions.instructions).toContain(profile.prompt);
      expect(first.configuration.systemInstructions.instructions).toContain(project.instructions);
      expect(host.getConversationSummary(draft.conversationId!)?.profileId).toBe(profile.id);
    });

    it('refuses delivery if the project is archived while session creation waits for the archive write', async () => {
      const project = projectRecord({ id: 'research' });
      vi.spyOn(ProjectStore.prototype, 'load').mockResolvedValue({ records: [project], invalidCount: 0 });
      const backend = await setupClientBackend();
      const { host, plugin } = fixture;
      const saving = deferred<void>();
      const release = deferred<void>();
      vi.spyOn(ProjectStore.prototype, 'save').mockImplementationOnce(async () => {
        saving.resolve();
        await release.promise;
      });
      const create = vi.spyOn(host, 'createConversation');
      const archiving = host.conversationLifecycle.archiveProject(project.id);
      await saving.promise;
      const starting = plugin.api.createSession({ text: 'Summarize', projectId: project.id });
      try {
        await waitForCondition(() => create.mock.calls.length > 0);
      } finally {
        release.resolve();
      }
      await archiving;
      const created = await create.mock.results[0].value;
      await expect(starting).rejects.toMatchObject({ sessionId: created.id, cause: expect.any(Error) });
      expect(host.getConversationMetadata(created.id)?.projectId).toBeUndefined();
      expect(host.sessionRuntimes.get(created.id)).toBeNull();
      expect(backend.sessions).toHaveLength(0);
      // A failed initial delivery must not leave the id reserved.
      await expect(plugin.api.send(created.id, { mode: 'interrupt' })).resolves.toBe('idle');
    });

    it.each(['plugin', 'tool'])('admits the creator before a competing %s send during metadata persistence', async route => {
      const backend = await setupClientBackend();
      const { plugin, host, app, storage } = fixture;
      const caller = await host.createConversation();
      const binding = host.bindSessionTools(caller.id);
      onTestFinished(() => binding.dispose());
      const note = Object.assign(new TFile(), { path: 'Notes/Topic.md' });
      vi.spyOn(app.vault, 'getAllLoadedFiles').mockReturnValue([note]);
      const saving = deferred<void>();
      const release = deferred<void>();
      const persistence = storage.conversationPersistence;
      const save = persistence.saveMetadata.bind(persistence);
      vi.spyOn(persistence, 'saveMetadata').mockImplementationOnce(async (...args) => {
        saving.resolve();
        await release.promise;
        return save(...args);
      });
      const first = backend.nextRequest(() => true);
      const starting = plugin.api.createSession({ text: 'Original', linkedContentPath: note.path });
      await saving.promise;
      let competing;
      try {
        const listed = await plugin.api.listSessions();
        const id = listed.sessions.find(session => session.sessionId !== caller.id)!.sessionId;
        competing = route === 'plugin'
          ? plugin.api.send(id, { text: 'Competing' })
          : binding.port.send({ sessionId: id, text: 'Competing' }, new AbortController().signal).then(result => result.status);
        // A send to an unrelated session must still complete while this save is blocked.
        await expect(plugin.api.send(caller.id, { mode: 'interrupt' })).resolves.toBe('idle');
      } finally {
        release.resolve();
      }
      const [created, status] = await Promise.all([starting, competing]);
      const request = await first;
      const second = backend.nextRequest(() => true);
      backend.latest.complete();
      const followUp = await second;
      backend.latest.complete();
      await host.sessionRuntimes.get(created.sessionId)!.turns.drain();
      expect([created.status, status]).toEqual(['started', 'queued']);
      expect(request.input).toEqual([{ type: 'text', text: 'Original' }]);
      expect(request.context?.linkedContent).toEqual({ path: note.path });
      expect(followUp.context?.linkedContent).toBeUndefined();
    });

    it('starts one headless user turn with the requested project, linked note and model selection', async () => {
      const project = projectRecord({ id: 'research', instructions: 'Use footnotes.' });
      vi.spyOn(ProjectStore.prototype, 'load').mockResolvedValue({ records: [project], invalidCount: 0 });
      const backend = await setupClientBackend();
      const { host, plugin, app } = fixture;
      await host.mutateSettings(settings => {
        settings.providerConfigs.claude = claudeCatalogFixture(['claude-sonnet-4-5', 'claude-haiku-4-5'], ['low', 'high']);
        settings.lastSelectedChatModel = { providerId: 'claude', model: 'claude-haiku-4-5' };
        settings.effortLevel = 'high';
      });
      const defaults = await plugin.api.listSessionOptions();
      const note = Object.assign(new TFile(), { path: 'Notes/Topic.md' });
      vi.spyOn(app.vault, 'getAllLoadedFiles').mockReturnValue([note]);
      const first = backend.nextRequest(() => true);
      const { sessionId, status } = await plugin.api.createSession({
        text: 'Summarize', provider: 'claude', model: 'claude-sonnet-4-5', reasoning: 'low',
        projectId: project.id, linkedContentPath: 'Notes/./Topic.md',
      });
      expect(status).toBe('started');
      const request = await first;
      expect(request.configuration).toMatchObject({
        model: 'claude-code/claude-sonnet-4-5', reasoning: 'low',
        systemInstructions: { instructions: expect.stringContaining('Use footnotes.') },
      });
      expect(request.input).toEqual([{ type: 'text', text: 'Summarize' }]);
      expect(request.context?.linkedContent).toEqual({ path: note.path });
      const record = host.getConversationMetadata(sessionId);
      expect(record).toMatchObject({ projectId: project.id, linkedContentPath: note.path });
      expect(record?.origin).toBeUndefined();
      expect(host.sessionRuntimes.getAttachment(sessionId)).toBeNull();
      backend.latest.complete();
      await host.sessionRuntimes.get(sessionId)!.turns.drain();
      expect(backend.latest.requests).toHaveLength(1);
      expect(await plugin.api.listSessionOptions()).toEqual(defaults);
    });

    it.each(['composer', 'mailbox'])('lets a turn-ended listener read each reply once across the %s queue', async route => {
      const backend = await setupClientBackend();
      const host = fixture.host;
      const { id } = await host.createConversation({ providerId: 'claude', selectedModel: host.settings.model });
      const runtime = host.sessionRuntimes.ensure({ conversationId: id, providerId: 'claude', draftModel: null });
      // Delivery and receipt reads address one session even when the vault contains many.
      const lists = vi.spyOn(fixture.repository, 'list');
      const reads: Promise<string>[] = [];
      fixture.app.workspace.trigger.mockImplementation((name: string, payload: { sessionId: string }) => {
        if (name === 'claudian:turn-ended' && payload.sessionId === id) reads.push(fixture.plugin.api.read(id));
      });
      await runtime.withModel(async model => {
        const submit = (content: string) => route === 'mailbox'
          ? fixture.plugin.api.send(id, { text: content, mode: 'queue' })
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

    it('publishes workspace events only while the plugin API is allowed', async () => {
      await fixture.plugin.onload();
      const host = fixture.host;
      const conversation = await host.createConversation();
      const runtime = host.sessionRuntimes.ensure({ conversationId: conversation.id, providerId: conversation.providerId, draftModel: null });
      runtime.signal({ type: 'progress', progress: { kind: 'text', messageId: 'm', blockIndex: 0, text: 'Private' } });
      runtime.signal({ type: 'interaction', interactionId: 'early', pending: true });
      await runtime.turns.run(async () => undefined);
      expect(fixture.app.workspace.trigger).not.toHaveBeenCalled();
      await allowPluginAPI();
      runtime.signal({ type: 'progress', progress: { kind: 'text', messageId: 'm', blockIndex: 0, text: 'Hi' } });
      runtime.signal({ type: 'interaction', interactionId: 'ask', pending: true });
      runtime.signal({ type: 'interaction', interactionId: 'ask', pending: false });
      expect(fixture.app.workspace.trigger.mock.calls).toEqual([
        ['claudian:turn-progress', { sessionId: conversation.id, kind: 'text', messageId: 'm', blockIndex: 0, text: 'Hi' }],
        ['claudian:interaction-requested', { sessionId: conversation.id, interactionId: 'ask' }],
        ['claudian:interaction-settled', { sessionId: conversation.id, interactionId: 'ask' }],
      ]);
    });

    it('routes openSession through the workspace chat views once the user allows the API, refusing sessions that do not exist', async () => {
      // A placement leaf whose view never mounts: reaching it proves the API opened through the workspace views.
      const rightLeaf = { setViewState: vi.fn().mockResolvedValue(undefined) };
      fixture.app.workspace.getLeavesOfType.mockReturnValue([]);
      fixture.app.workspace.getRightLeaf.mockReturnValue(rightLeaf);
      await fixture.plugin.onload();
      // The API is off by default and follows the committed setting without being republished.
      await expect(fixture.plugin.api.openDraft()).rejects.toThrow('Other plugins are not allowed');
      await expect(fixture.plugin.api.openSession('missing')).rejects.toThrow('Other plugins are not allowed to use the Claudian API');
      await allowPluginAPI();
      await expect(fixture.plugin.api.openDraft({ projectId: 'missing' })).rejects.toThrow(/project/i);
      await expect(fixture.plugin.api.openSession('missing')).rejects.toThrow('The session does not exist or is archived');
      expect(rightLeaf.setViewState).not.toHaveBeenCalled();
      const conversation = await fixture.host.createConversation();
      await expect(fixture.plugin.api.openSession(conversation.id)).rejects.toThrow('The chat view is not ready');
      expect(rightLeaf.setViewState).toHaveBeenCalledWith({ type: VIEW_TYPE_CLAUDIAN, active: false });
    });
  });
});

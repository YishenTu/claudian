/** @vitest-environment jsdom */
import '@/providers';

import { axe } from '@test/helpers/accessibility';
import { deferred } from '@test/helpers/async';
import { createHarness as createExecutionHarness } from '@test/helpers/ChatExecutionHarness';
import { nextAnimationFrame, useNextTaskAnimationFrames } from '@test/helpers/dom/animationFrames';
import { triggerResize } from '@test/helpers/dom/ResizeObserver';
import { createFeatureHostFixture } from '@test/helpers/FeatureHostFixture';
import { registerChatTestProvider } from '@test/helpers/features/chat/ChatProviderFixture';
import { createClaudianView } from '@test/helpers/features/chat/ClaudianViewHarness';
import { conversationRecord } from '@test/helpers/features/chat/ConversationFixture';
import { createRolesFake, roleRecord } from '@test/helpers/features/chat/RolesFake';
import { createSessionBrowserHost } from '@test/helpers/features/chat/SessionBrowserTestHarness';
import { fireEvent, waitFor, within } from '@testing-library/dom';

import { ChatModelSelectionCoordinator } from '@/app/settings/ChatModelSelectionCoordinator';
import type { Conversation } from '@/core/types';
import { SessionMessagingService } from '@/features/chat/session-messaging/SessionMessagingService';
import type { TabManager } from '@/features/chat/tabs/TabManager';
import { createWorkbenchCommand } from '@/features/chat/workspace/WorkbenchCommand';
import { setLocale, t } from '@/i18n/i18n';

beforeEach(() => {
  useNextTaskAnimationFrames();
  registerChatTestProvider('claude');
});

const openedViews: Awaited<ReturnType<typeof createClaudianView>>[] = [];
const { Scope: HostScope } = await vi.importActual<typeof import('@test/__mocks__/obsidian')>('obsidian');

afterEach(async () => {
  for (const view of openedViews.splice(0)) {
    await view.onClose();
    view.unload();
  }
  document.body.replaceChildren();
  vi.restoreAllMocks();
  setLocale('en');
});

async function setupWorkbenchView(options: {
  width?: number;
  initialState?: Record<string, unknown>;
} = {}) {
  const ideator = roleRecord({
    id: 'role-ideator',
    name: '点子王',
    providerId: 'claude',
    model: 'claude-sonnet-4-5',
    color: 'blue',
  });
  const reviewer = roleRecord({
    id: 'role-reviewer',
    name: 'X交叉验证',
    providerId: 'claude',
    model: 'claude-opus-4-5',
    color: 'green',
  });
  const roles = createRolesFake([ideator, reviewer]);

  const records: Conversation[] = [
    {
      ...conversationRecord('conv-one'),
      title: 'Bar plan',
      providerId: 'claude',
      selectedModel: 'claude-sonnet-4-5',
      roleId: ideator.id,
      linkedContentPath: 'Notes/Bar.md',
      messages: [
        { id: 'u1', role: 'user', content: 'hi', timestamp: 1 },
        { id: 'a1', role: 'assistant', content: 'hello', timestamp: 2 },
      ],
      segments: [
        {
          providerId: 'codex',
          sessionId: 'seg-1',
          selectedModel: 'gpt-5',
          roleId: reviewer.id,
          endedAt: 1,
        },
      ],
    },
    {
      ...conversationRecord('conv-two'),
      title: 'Menu review',
      providerId: 'claude',
      selectedModel: 'claude-sonnet-4-5',
      messages: [],
    },
  ];

  const fixture = await createFeatureHostFixture({
    settings: {
      restoreTabsOnStartup: true,
      enableAutoTitleGeneration: false,
      modelNotes: { 'claude:claude-sonnet-4-5': 'gateway -> kimi' },
      providerConfigs: {
        claude: {
          enabled: true,
          visibleModels: ['claude-sonnet-4-5', 'claude-opus-4-5'],
          discoveredModels: [
            { value: 'claude-sonnet-4-5', label: 'Sonnet', supportedEffortLevels: ['low', 'high'] },
            { value: 'claude-opus-4-5', label: 'Opus', supportedEffortLevels: ['low', 'high'] },
          ],
        },
      },
    },
  });

  let publishStatus = (): void => undefined;
  const { plugin } = await createSessionBrowserHost({
    onSessionStatusChanged: () => publishStatus(),
    conversations: records.map(record => ({
      ...record,
      messageCount: record.messages.length,
      preview: '',
    })),
    host: {
      fixture,
      roles,
      chatModelSelection: new ChatModelSelectionCoordinator(fixture.coordinator),
      executionPersistence: createExecutionHarness().repository,
      getConversationById: async id => records.find(r => r.id === id) ?? null,
      getConversationMetadata: id => records.find(r => r.id === id) ?? null,
      getConversationSummary: id => records.find(r => r.id === id) ?? null,
      ensureConversationMetadataLoaded: async () => undefined,
      setConversationRole: async (id, roleId) => {
        const target = records.find(r => r.id === id);
        if (!target) return;
        const idx = records.indexOf(target);
        records[idx] = { ...target, roleId: roleId ?? undefined };
      },
      updateConversation: async (id, updates) => {
        const target = records.find(r => r.id === id);
        if (target) Object.assign(target, updates);
      },
      registerZenModeSource: vi.fn(() => vi.fn()),
    },
  });

  const messaging = new SessionMessagingService({
    getHost: () => plugin,
    getActiveConversationId: () => null,
    refreshModelControls: () => undefined,
  });
  plugin.bindSessionTools = id => messaging.bindSessionTools(id);
  onTestFinished(() => messaging.dispose());

  const contentEl = document.body.createDiv();
  const width = options.width ?? 480;
  contentEl.getBoundingClientRect = () => new DOMRect(0, 0, width, 600);
  const view = await createClaudianView({ host: plugin, contentEl });
  publishStatus = () => view.notifySessionStatusChanged();
  view.load();
  openedViews.push(view);

  await view.onOpen();
  const chatPanelEl = contentEl.querySelector<HTMLElement>('.claudian-chat-panel')!;
  const resizeChatPanel = (panelWidth: number) => {
    const rect = new DOMRect(0, 0, panelWidth, 600);
    chatPanelEl.getBoundingClientRect = () => rect;
    triggerResize(chatPanelEl, {
      contentRect: rect,
      borderBoxSize: [],
      contentBoxSize: [],
      devicePixelContentBoxSize: [],
    });
  };
  resizeChatPanel(width);

  await view.setState(options.initialState ?? {
    tabWorkspace: {
      version: 1,
      activeTabId: 'tab-1',
      openTabs: [
        { tabId: 'tab-1', conversationId: 'conv-one' },
        { tabId: 'tab-2', conversationId: 'conv-two' },
      ],
    },
  }, { history: false });

  const manager = view.getTabManager() as TabManager;
  if (width >= 600) {
    await waitFor(() => {
      expect(contentEl.classList.contains('claudian-wide-session-layout')).toBe(true);
      expect(manager.getActiveTab()?.lifecycleState).toBe('provisional');
    });
    await nextAnimationFrame();
  }
  return { view, manager, plugin, roles, contentEl, chatPanelEl, resizeChatPanel };
}

describe('WorkbenchDrawer integration', () => {
  it('toggles from the nav button, command, and collapse button, persisting workbenchOpen only when open', async () => {
    const { view, contentEl } = await setupWorkbenchView({ width: 480 });
    expect(view.isWorkbenchOpen()).toBe(false);
    expect(view.getState()).not.toHaveProperty('workbenchOpen');

    const navToggle = contentEl.querySelector<HTMLButtonElement>('.claudian-workbench-btn')!;
    expect(navToggle.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(navToggle);
    expect(view.isWorkbenchOpen()).toBe(true);
    expect(navToggle.getAttribute('aria-expanded')).toBe('true');
    expect(view.getState()).toMatchObject({ workbenchOpen: true });

    const drawerEl = contentEl.querySelector<HTMLElement>('.claudian-workbench-drawer')!;
    expect(drawerEl.classList.contains('claudian-hidden')).toBe(false);
    expect(await axe(drawerEl)).toHaveNoViolations();

    const closeBtn = within(drawerEl).getByRole('button', { name: t('chat.workbench.collapse') });
    fireEvent.click(closeBtn);
    expect(view.isWorkbenchOpen()).toBe(false);
    expect(view.getState()).not.toHaveProperty('workbenchOpen');

    const cmd = createWorkbenchCommand({ views: { getView: () => view } });
    expect(cmd.checkCallback?.(true)).toBe(true);
    cmd.checkCallback?.(false);
    expect(view.isWorkbenchOpen()).toBe(true);
  });

  it('switches between overlay and docked layout on resize and dismisses overlay on Escape without cancelling turns', async () => {
    const { view, manager, chatPanelEl, resizeChatPanel } = await setupWorkbenchView({
      width: 480,
      initialState: {
        workbenchOpen: true,
        tabWorkspace: {
          version: 1,
          activeTabId: 'tab-1',
          openTabs: [{ tabId: 'tab-1', conversationId: 'conv-one' }],
        },
      },
    });
    expect(view.isWorkbenchOpen()).toBe(true);
    expect(chatPanelEl.dataset.workbench).toBe('overlay');

    const tab = manager.getActiveTab()!;
    const cancelSpy = vi.spyOn(tab.controllers.inputController, 'cancelStreaming');

    // Invoke active view scope Escape handler directly via Obsidian mock handler list
    assert(view.scope instanceof HostScope);
    const escapeHandler = view.scope.handlers.find(entry => entry.key === 'Escape');
    expect(escapeHandler).toBeDefined();
    escapeHandler?.func(new KeyboardEvent('keydown', { key: 'Escape' }), {} as never);
    expect(view.isWorkbenchOpen()).toBe(false);
    expect(cancelSpy).not.toHaveBeenCalled();

    // Reopen and resize past 680px -> switches cleanly to docked grid mode
    view.toggleWorkbench();
    resizeChatPanel(760);
    expect(chatPanelEl.dataset.workbench).toBe('docked');
    expect(chatPanelEl.querySelector('.claudian-workbench-drawer')!.classList.contains('is-docked')).toBe(true);
  });

  it('renders live environment, relay trail, context telemetry, and runs /compact without clearing composer draft', async () => {
    const { view, manager, chatPanelEl, resizeChatPanel } = await setupWorkbenchView({
      width: 760,
      initialState: {
        workbenchOpen: true,
        tabWorkspace: {
          version: 1,
          activeTabId: 'tab-1',
          openTabs: [{ tabId: 'tab-1', conversationId: 'conv-one' }],
        },
      },
    });
    resizeChatPanel(760);
    const tab = manager.getActiveTab()!;
    tab.state.usage = {
      model: 'claude-sonnet-4-5',
      inputTokens: 50000,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 8200,
      contextTokens: 58200,
      contextWindow: 750000,
      percentage: 8,
    };

    const drawerEl = chatPanelEl.querySelector<HTMLElement>('.claudian-workbench-drawer')!;
    await waitFor(() => {
      expect(drawerEl.textContent).toContain('gateway -> kimi');
      expect(drawerEl.textContent).toContain('58.2k / 750k');
      expect(drawerEl.textContent).toContain('Used 8%');
      expect(drawerEl.textContent).toContain('Notes/Bar.md');
      expect(drawerEl.textContent).toContain('X交叉验证');
    });

    tab.dom.inputEl.value = 'Keep my draft safe';
    const sendSpy = vi.spyOn(tab.controllers.inputController, 'sendMessage').mockResolvedValue(undefined);
    const compactBtn = within(drawerEl).getByRole('button', { name: t('chat.workbench.compactAction') });
    fireEvent.click(compactBtn);

    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({
      destination: 'main',
      content: '/compact',
      images: [],
    }));
    expect(tab.dom.inputEl.value).toBe('Keep my draft safe');
    expect(view.isWorkbenchOpen()).toBe(true);
  });

  it('switches roles in-place and inserts @Role pipeline tokens cleanly into the composer', async () => {
    const { view, manager, chatPanelEl } = await setupWorkbenchView({
      width: 760,
      initialState: {
        workbenchOpen: true,
        tabWorkspace: {
          version: 1,
          activeTabId: 'tab-1',
          openTabs: [{ tabId: 'tab-1', conversationId: 'conv-one' }],
        },
      },
    });

    const tab = manager.getActiveTab()!;
    const drawerEl = chatPanelEl.querySelector<HTMLElement>('.claudian-workbench-drawer')!;
    const applySpy = vi.spyOn(tab.ui, 'applyUnifiedSelection').mockResolvedValue(true);

    const switchBtn = within(drawerEl).getByRole('button', {
      name: t('chat.workbench.switchRoleAction', { name: 'X交叉验证' }),
    });
    fireEvent.click(switchBtn);
    await waitFor(() => {
      expect(applySpy).toHaveBeenCalledWith(expect.objectContaining({
        providerId: 'claude',
        roleId: 'role-reviewer',
      }));
    });

    const insertFirst = within(drawerEl).getByRole('button', {
      name: t('chat.workbench.insertRoleAction', { name: '点子王' }),
    });
    const insertSecond = within(drawerEl).getByRole('button', {
      name: t('chat.workbench.insertRoleAction', { name: 'X交叉验证' }),
    });
    tab.dom.inputEl.value = '';
    fireEvent.click(insertFirst);
    expect(tab.dom.inputEl.value).toBe('@点子王 ');
    fireEvent.click(insertSecond);
    expect(tab.dom.inputEl.value).toBe('@点子王 -> @X交叉验证 ');

    // Opening the workbench enables Multi-Agent Mode (role badge inside ModelSelector, zero separate bottom RoleChip).
    expect(within(tab.dom.infoRowEl).queryByRole('button', { name: t('chat.roles.chipLabel', { name: '点子王' }) })).toBeNull();
    const roleBadge = tab.dom.inputWrapper.querySelector<HTMLElement>('.claudian-model-role-badge')!;
    expect(roleBadge.classList.contains('claudian-hidden')).toBe(false);
    expect(roleBadge.textContent).toContain('点子王');

    // Closing the workbench returns cleanly to pure Single-Agent Mode.
    const collapseBtn = within(drawerEl).getByRole('button', { name: t('chat.workbench.collapse') });
    fireEvent.click(collapseBtn);
    await waitFor(() => {
      expect(view.isWorkbenchOpen()).toBe(false);
      expect(roleBadge.classList.contains('claudian-hidden')).toBe(true);
      expect(tab.dom.inputEl.placeholder).toBe(t('chat.composer.placeholder'));
    });
  });

  it('shows pending auto-relay stages, open tabs, and allows switching tabs or stopping active turns', async () => {
    const { manager, chatPanelEl } = await setupWorkbenchView({
      width: 480,
      initialState: {
        workbenchOpen: true,
        tabWorkspace: {
          version: 1,
          activeTabId: 'tab-1',
          openTabs: [
            { tabId: 'tab-1', conversationId: 'conv-one' },
            { tabId: 'tab-2', conversationId: 'conv-two' },
          ],
        },
      },
    });

    const tab1 = manager.getActiveTab()!;
    const drawerEl = chatPanelEl.querySelector<HTMLElement>('.claudian-workbench-drawer')!;

    tab1.controllers.inputController.queue.enqueuePipeline([
      { roleId: 'role-reviewer', roleName: 'X交叉验证', prompt: 'Audit API schema', rawStageText: '@X交叉验证 Audit API schema' },
    ]);
    await waitFor(() => {
      expect(drawerEl.textContent).toContain('Auto-relay (1)');
      expect(drawerEl.textContent).toContain('Audit API schema');
      expect(drawerEl.textContent).toContain('Menu review');
    });

    const gate = deferred<void>();
    const runningTurn = tab1.session.runtime.turns.run(() => gate.promise);
    try {
      await waitFor(() => {
        expect(within(drawerEl).queryByRole('button', { name: t('chat.workbench.stopTurnAction') })).not.toBeNull();
      });

      const stopBtn = within(drawerEl).getByRole('button', { name: t('chat.workbench.stopTurnAction') });
      const cancelSpy = vi.spyOn(tab1.controllers.inputController, 'cancelStreaming');
      fireEvent.click(stopBtn);
      expect(cancelSpy).toHaveBeenCalledTimes(1);

      const withdrawBtn = within(drawerEl).getByRole('button', { name: t('chat.workbench.withdrawAction') });
      fireEvent.click(withdrawBtn);
      await waitFor(() => {
        expect(tab1.dom.inputEl.value).toContain('@X交叉验证 Audit API schema');
      });

      const switchTabBtn = within(drawerEl).getByRole('button', { name: /^Menu review/ });
      fireEvent.click(switchTabBtn);
      await waitFor(() => {
        expect(manager.getActiveTab()?.id).toBe('tab-2');
      });
    } finally {
      gate.resolve();
      await runningTurn;
    }
  });

  it('closes session rows in compact mode and deduplicates + closes extra New Chat tabs in wide mode', async () => {
    const { manager: compactManager, chatPanelEl: compactPanel } = await setupWorkbenchView({
      width: 480,
      initialState: {
        workbenchOpen: true,
        tabWorkspace: {
          version: 1,
          activeTabId: 'tab-1',
          openTabs: [
            { tabId: 'tab-1', conversationId: 'conv-one' },
            { tabId: 'tab-2', conversationId: 'conv-two' },
          ],
        },
      },
    });
    const compactDrawer = compactPanel.querySelector<HTMLElement>('.claudian-workbench-drawer')!;
    await waitFor(() => {
      expect(compactDrawer.querySelectorAll('.claudian-workbench-session-row')).toHaveLength(2);
    });
    fireEvent.click(within(compactDrawer).getByRole('button', {
      name: `${t('chat.tabNavigation.closeTab')}: Menu review`,
    }));
    await waitFor(() => {
      expect(compactManager.getTabIdentities()).toHaveLength(1);
      expect(compactDrawer.querySelectorAll('.claudian-workbench-session-row')).toHaveLength(1);
    });

    const { manager, chatPanelEl } = await setupWorkbenchView({
      width: 760,
      initialState: {
        workbenchOpen: true,
        tabWorkspace: {
          version: 1,
          activeTabId: 'tab-1',
          openTabs: [{ tabId: 'tab-1', conversationId: null }],
        },
      },
    });
    const drawerEl = chatPanelEl.querySelector<HTMLElement>('.claudian-workbench-drawer')!;

    // Entering wide mode holds the narrow blank draft twin cleanly, showing only 1 row without a close button.
    await waitFor(() => {
      const rows = drawerEl.querySelectorAll('.claudian-workbench-session-row');
      expect(rows).toHaveLength(1);
      expect(drawerEl.querySelectorAll('.claudian-workbench-close-tab-btn')).toHaveLength(0);
    });

    // Opening extra blank tabs via New tab enables closing each extra New Chat cleanly back down to 1.
    const newTabBtn = within(drawerEl).getByRole('button', { name: t('chat.workbench.newTabAction') });
    fireEvent.click(newTabBtn);
    await waitFor(() => {
      expect(drawerEl.querySelectorAll('.claudian-workbench-session-row')).toHaveLength(2);
    });
    fireEvent.click(newTabBtn);
    await waitFor(() => {
      expect(drawerEl.querySelectorAll('.claudian-workbench-session-row')).toHaveLength(3);
      expect(drawerEl.querySelectorAll('.claudian-workbench-close-tab-btn')).toHaveLength(3);
    });
    expect(await axe(drawerEl)).toHaveNoViolations();

    // Closing the active row switches to another live row and removes both the row and its unloaded twin if any.
    for (let remaining = 3; remaining > 1; remaining--) {
      const activeCloseBtn = drawerEl.querySelector<HTMLButtonElement>(
        '.claudian-workbench-session-row.is-active .claudian-workbench-close-tab-btn',
      ) ?? drawerEl.querySelector<HTMLButtonElement>('.claudian-workbench-close-tab-btn')!;
      fireEvent.click(activeCloseBtn);
      await waitFor(() => {
        expect(drawerEl.querySelectorAll('.claudian-workbench-session-row')).toHaveLength(remaining - 1);
      });
    }

    await waitFor(() => {
      expect(drawerEl.querySelectorAll('.claudian-workbench-session-row')).toHaveLength(1);
      expect(drawerEl.querySelectorAll('.claudian-workbench-close-tab-btn')).toHaveLength(0);
      expect(manager.getActiveTab()).not.toBeNull();
    });
  });
});

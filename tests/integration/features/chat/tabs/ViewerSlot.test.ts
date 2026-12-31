/** @vitest-environment jsdom */
import { deferred } from '@test/helpers/async';
import { useNextTaskAnimationFrames } from '@test/helpers/dom/animationFrames';
import { approvalDecisionOptions } from '@test/helpers/features/chat/approvalDecisionOptions';
import type { ChatFeatureHostOverrides } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { registerChatTestProvider } from '@test/helpers/features/chat/ChatProviderFixture';
import { conversationRecord, createManager, createPlugin, holdHistory } from '@test/helpers/features/chat/TabManagerIntegrationHarness';
import { createFolder } from '@test/helpers/vaultEntries';
import { App, TFile } from 'obsidian';

import { BUILT_IN_COMMANDS } from '@/core/commands/builtInCommands';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { TabManager } from '@/features/chat/tabs/TabManager';
import type { AssembledTabRuntime } from '@/features/chat/tabs/types';
import { VaultContentEvents } from '@/features/chat/workspace/VaultContentEvents';

let provider: ReturnType<typeof registerChatTestProvider>;
beforeEach(() => {
  useNextTaskAnimationFrames();
  provider = registerChatTestProvider('claude', { models: [{ value: 'claude-default', label: 'Claude' }] });
});
const conversationPlugin = createPlugin;
const shownDraft = (manager: TabManager) => manager.getActiveTab()!.controllers.drafts.capture('main').content;
async function linkedContentPlugin(paths: string[], overrides: ChatFeatureHostOverrides = {}) {
  const files = new Set(paths);
  const app = new App();
  app.vault.getAbstractFileByPath = path => files.has(path) ? Object.assign(new TFile(), { path }) : null;
  return { files, plugin: await createPlugin({ app, ...overrides }) };
}
async function runNew(tab: AssembledTabRuntime) {
  await tab.controllers.builtInCommandController.execute(BUILT_IN_COMMANDS.find(command => command.action === 'clear')!, ProviderRegistry.getCapabilities(tab.providerId!));
}

it('discards inactive previews without removing open runtime tabs', async () => {
    const getConversationMetadata = vi.fn((id: string) => (conversationRecord(id, { providerId: 'claude' })));
    const { manager } = await createManager(await createPlugin({ getConversationMetadata }));
    const first = await manager.createTab('conversation-1');
    const second = await manager.createTab('conversation-2', undefined, { activate: false });
    await manager.viewerSlot.show('conversation-3');
    await manager.switchToTab(first!.id);

    await manager.viewerSlot.release();

    expect(manager.getAllTabs()).toEqual([first, second]);
    expect(manager.getAllTabs().every(tab => tab.dom.contentEl.isConnected)).toBe(true);
  });

it('retains the active preview when it is the only tab', async () => {
    const { manager } = await createManager(await createPlugin({
      getConversationMetadata: (id: string) => (conversationRecord(id, { providerId: 'claude' })),
    }));
    await manager.viewerSlot.show('conversation-1');
    const preview = manager.getActiveTab()!;
    expect(preview.lifecycleState).toBe('provisional');

    await manager.viewerSlot.release();

    expect(manager.getAllTabs()).toEqual([preview]);
    expect(preview.lifecycleState).toBe('open');
    expect(preview.dom.contentEl.isConnected).toBe(true);
  });

it('keeps the shown preview as a tab when leaving wide', async () => {
    const { manager } = await createManager(await conversationPlugin());
    const retained = await manager.createTab('conversation-1');
    await manager.viewerSlot.show('conversation-2');
    const preview = manager.getActiveTab()!;
    expect(preview.lifecycleState).toBe('provisional');

    await manager.viewerSlot.release();

    expect(manager.getAllTabs()).toEqual([retained, preview]);
    expect(preview.lifecycleState).toBe('open');
    expect(manager.getActiveTabId()).toBe(preview.id);
  });

it('returns to the last active retained tab when the active preview closes', async () => {
    const { manager } = await createManager(await conversationPlugin());
    const lastActive = await manager.createTab('conversation-1');
    const neighbour = await manager.createTab('conversation-2', undefined, { activate: false });
    await manager.viewerSlot.show('conversation-3');
    const preview = manager.getActiveTab()!;

    await manager.closeTab(preview.id);

    expect(manager.getAllTabs()).toEqual([lastActive, neighbour]);
    expect(manager.getActiveTabId()).toBe(lastActive!.id);
  });

it("returns a new session's unsent text when another draft starts", async () => {
    const { manager } = await createManager(await conversationPlugin());
    await manager.viewerSlot.startDraft();
    manager.getActiveTab()!.controllers.drafts.restore('main', { content: 'new idea' });

    await manager.viewerSlot.show('conversation-1');
    expect(manager.getActiveTab()!.controllers.drafts.capture('main').content).toBe('');
    manager.getActiveTab()!.controllers.drafts.restore('main', { content: 'conversation idea' });
    await manager.viewerSlot.startDraft();

    const draft = manager.getActiveTab()!;
    expect(draft.conversationId).toBeNull();
    expect(draft.controllers.drafts.capture('main').content).toBe('new idea');
    expect(manager.getAllTabs()).toEqual([draft]);
    await manager.viewerSlot.show('conversation-1');
    expect(manager.getActiveTab()!.controllers.drafts.capture('main').content).toBe('conversation idea');
  });

it('replaces a closed active preview with a draft instead of a narrow tab', async () => {
      const { manager } = await createManager(await conversationPlugin(), {}, {}, { showsPreviews: () => true });
      const narrow = await manager.createTab('conversation-1');
      await manager.viewerSlot.enter();
      await manager.viewerSlot.show('conversation-2');

      await manager.closeTab(manager.getActiveTabId()!);

      expect(manager.getTab(narrow!.id)).toBeNull();
      expect(manager.getAllTabs()).toEqual([manager.getActiveTab()]);
      expect(manager.getActiveTab()).toEqual(expect.objectContaining({ conversationId: null, lifecycleState: 'provisional' }));
    });

it('accepts project New while the previous wide session is closing', async () => {
  const { manager } = await createManager(await createPlugin(), {}, {}, { showsPreviews: () => true });
  await manager.openConversation('original');
  const closing = manager.closeTab(manager.getActiveTabId()!);
  const opening = manager.createNewConversation({ kind: 'replace', seed: { projectId: 'project-2' } });
  await Promise.all([closing, opening]);
  const shown = manager.getActiveTab()!;
  expect(shown.controllers.conversationController.context.projectId).toBe('project-2');
  expect(shown.composer.isFocused()).toBe(true);
  expect(manager.getAllTabs()).toEqual([shown]);
});

it('enters wide again after a release that overlapped the request', async () => {
      const { manager } = await createManager(await conversationPlugin());
      const narrow = await manager.createTab('conversation-1');
      await manager.viewerSlot.enter();

      await Promise.all([manager.viewerSlot.release(), manager.viewerSlot.enter()]);

      expect(manager.getTab(narrow!.id)).toBeNull();
      expect(manager.getActiveTab()).toEqual(expect.objectContaining({
        conversationId: 'conversation-1', lifecycleState: 'provisional',
      }));
    });

it('stays in the narrow layout when the pane widens and narrows again before the first release finishes', async () => {
  const { manager } = await createManager(await conversationPlugin());
  const other = (await manager.createTab('conversation-1'))!;
  const narrow = (await manager.createTab('conversation-2'))!;
  const slot = manager.viewerSlot;
  await slot.enter();

  await Promise.all([slot.release(), slot.enter(), slot.release()]);

  expect(manager.getTabIdentities().map(tab => tab.id)).toEqual([other.id, narrow.id]);
  expect(manager.getActiveTab()).toMatchObject({ id: narrow.id, lifecycleState: 'open' });

  await slot.enter();
  await Promise.all([slot.release(), slot.enter(), slot.release(), slot.enter()]);
  expect(manager.getActiveTab()).toMatchObject({ conversationId: 'conversation-2', lifecycleState: 'provisional' });
  expect(manager.getAllTabs()).toHaveLength(1);
});

it("seeds a cold wide restore's new session from the saved blank tab selection", async () => {
      const { manager } = await createManager(await conversationPlugin(), {}, {}, { showsPreviews: () => true });

      await manager.restoreState({
        openTabs: [{ tabId: 'draft', conversationId: null, draftModel: 'codex:gpt-5', providerId: 'codex' }],
        activeTabId: 'draft',
      });

      const preview = manager.getActiveTab()!;
      expect([preview.lifecycleState, preview.draftModel, preview.providerId]).toEqual(['provisional', 'codex:gpt-5', 'codex']);
    });

it('keeps unsent text with a draft session that creates its conversation while unloaded', async () => {
      const { manager } = await createManager(await conversationPlugin());
      const blank = await manager.createTab(null);
      await manager.viewerSlot.enter();
      const session = manager.getActiveTab()!.session.runtime;
      manager.getActiveTab()!.controllers.drafts.restore('main', { content: 'follow-up' });
      await manager.viewerSlot.show('conversation-1');

      session.setConversationId('created');
      manager.reconcileUnloadedSessions();
      await manager.viewerSlot.release();
      await manager.switchToTab(blank!.id);

      expect(manager.getActiveTab()!.session.runtime).toBe(session);
      expect(shownDraft(manager)).toBe('follow-up');
    });

it('keeps Experimental Chat drafts distinct from ordinary New in both layouts', async () => {
  const { manager, plugin } = await createManager();
  const role = () => manager.getActiveTab()!.controllers.conversationController.context.chatRole;
  const seed = { chatRole: 'orchestrator' } as const;
  await manager.createTab(null);
  await manager.createNewConversation({ kind: 'replace', seed });
  expect(role()).toBeUndefined();
  await plugin.mutateSettings(settings => { settings.enableExperimentalChat = true; });
  await manager.createNewConversation({ kind: 'replace', seed });
  expect(role()).toBe('orchestrator');
  await manager.viewerSlot.enter();
  await manager.viewerSlot.startDraft();
  expect(role()).toBeUndefined();
  await manager.viewerSlot.startDraft(seed);
  expect(role()).toBe('orchestrator');
  const projectSeed = { ...seed, projectId: 'project-1' };
  await manager.viewerSlot.startDraft(projectSeed);
  const draft = manager.getActiveTab()!.controllers.conversationController;
  expect(draft.context).toMatchObject(projectSeed);
  draft.selectProject(null);
  expect(draft.context.projectId).toBeUndefined();
  expect(role()).toBe('orchestrator');
  await manager.viewerSlot.release();
  await manager.createNewConversation({ kind: 'replace', seed: projectSeed });
  expect(manager.getActiveTab()!.controllers.conversationController.context).toMatchObject(projectSeed);
});

it.each(['editable', 'frozen'] as const)('follows folder renames in the %s task draft before the next send', async phase => {
  const { manager, plugin } = await createManager();
  await plugin.mutateSettings(settings => { settings.enableExperimentalChat = true; });
  const folder = createFolder('Work/Trip');
  plugin.app.vault.getAbstractFileByPath = path => path === folder.path ? folder : null;
  const tab = await manager.viewerSlot.startDraft({ chatRole: 'orchestrator', taskFolderPath: folder.path });
  const events = new VaultContentEvents({
    sessions: { getAll: () => [tab!.session.runtime] }, vault: plugin.app.vault,
    renameMailFolders: vi.fn(),
    conversations: { applyVaultRename: vi.fn(), applyVaultDeletion: vi.fn() },
    notifyConversationListChanged: vi.fn(),
  });
  onTestFinished(() => events.dispose());
  const controller = tab!.controllers.conversationController;
  const captured = phase === 'frozen' ? controller.freezeDraftContext() : null;
  folder.path = 'Travel/Trip';
  await events.handleRename(createFolder('Travel'), 'Work');
  expect(captured?.taskFolderPath).toBe(phase === 'frozen' ? 'Work/Trip' : undefined);
  if (captured) controller.releaseDraftContext();
  expect(controller.freezeDraftContext().taskFolderPath).toBe('Travel/Trip');
});

it('rejects a task start if the folder disappeared after the sidebar was rendered', async () => {
  const { manager, plugin } = await createManager();
  await plugin.mutateSettings(settings => { settings.enableExperimentalChat = true; });
  plugin.app.vault.getAbstractFileByPath = () => null;
  await manager.viewerSlot.show('conversation-1');
  await expect(manager.viewerSlot.startDraft({ chatRole: 'orchestrator', taskFolderPath: 'Gone' }))
    .rejects.toThrow('Missing task folder');
  expect(manager.getActiveTab()!.conversationId).toBe('conversation-1');
});

it.each(['task', 'link'] as const)('resumes a matching wide %s draft in place and after browsing', async kind => {
  const { manager, plugin } = await createManager(await conversationPlugin());
  await plugin.mutateSettings(settings => { settings.enableExperimentalChat = true; });
  const folder = createFolder('Trip');
  const note = Object.assign(new TFile(), { path: 'Plan.md', extension: 'md' });
  plugin.app.vault.getAbstractFileByPath = path => [folder, note].find(file => file.path === path) ?? null;
  const seed = kind === 'task'
    ? { chatRole: 'orchestrator' as const, taskFolderPath: folder.path }
    : { linkedContentPath: note.path };
  const first = await manager.viewerSlot.startDraft(seed);
  first!.controllers.drafts.restore('main', { content: 'unsent directions' });
  const check = async () => {
    const current = await manager.viewerSlot.startDraft(seed);
    expect(shownDraft(manager)).toBe('unsent directions');
    expect(current!.session.runtime).toBe(first!.session.runtime);
    expect(current!.session.runtime.model.linkedContentController.getSnapshot().path).toBe(kind === 'link' ? note.path : null);
  };
  await check();
  await manager.viewerSlot.show('conversation-1');
  await check();
});

it('publishes a wide project draft already seeded, so a first input cannot outrun the seed', async () => {
      const seedsWhenActivated: unknown[] = [];
      const { manager } = await createManager(await conversationPlugin(), {
        onActiveTabChanged: () => {
          const tab = manager.getActiveTab();
          if (tab && !tab.conversationId) {
            seedsWhenActivated.push((tab.controllers.conversationController).context.projectId);
          }
        },
      });
      await manager.createTab(null);
      await manager.viewerSlot.enter();
      seedsWhenActivated.length = 0;

      await manager.viewerSlot.startDraft({ projectId: 'project-1' });
      expect(seedsWhenActivated).toEqual(['project-1']);
    });

it('starts a project-seeded draft in the compact active tab, as New does there', async () => {
      const { manager } = await createManager(await conversationPlugin());
      const bound = await manager.createTab('conversation-1');
      const draftProject = () => (manager.getActiveTab()!.controllers.conversationController).context.projectId;

      await manager.createNewConversation({ kind: 'replace', seed: { projectId: 'project-1' } });
      const tab = manager.getActiveTab()!;
      expect([manager.getTabCount(), tab.conversationId, draftProject()]).toEqual([1, null, 'project-1']);
      expect(tab.session.runtime === bound!.session.runtime).toBe(false);
    });

it('publishes a compact project draft already seeded, so a first input cannot outrun the seed', async () => {
      const seedsWhenActivated: unknown[] = [];
      const { manager } = await createManager(await conversationPlugin(), {
        onActiveTabChanged: () => {
          const tab = manager.getActiveTab();
          if (tab && !tab.conversationId) {
            seedsWhenActivated.push((tab.controllers.conversationController).context.projectId);
          }
        },
      });
      await manager.createTab('conversation-1');

      await manager.createNewConversation({ kind: 'replace', seed: { projectId: 'project-1' } });
      expect(seedsWhenActivated).toEqual(['project-1']);
    });

it('returns to a blank draft only for the same project, and the seed follows its session leaving wide', async () => {
      const { manager } = await createManager(await conversationPlugin());
      await manager.createTab(null);
      await manager.viewerSlot.enter();
      const blankSession = manager.getActiveTab()!.session.runtime;
      const draftProject = () => (manager.getActiveTab()!.controllers.conversationController).context.projectId;

      await manager.viewerSlot.startDraft({ projectId: 'project-1' });
      const session = manager.getActiveTab()!.session.runtime;
      expect([session === blankSession, draftProject()]).toEqual([false, 'project-1']);

      // New for the same project returns to its blank draft; New outside it never brings that draft back.
      await manager.viewerSlot.show('conversation-1');
      await manager.viewerSlot.startDraft();
      expect([manager.getActiveTab()!.session.runtime === session, draftProject()]).toEqual([false, undefined]);
      await manager.viewerSlot.startDraft({ projectId: 'project-1' });
      expect([manager.getActiveTab()!.session.runtime === session, draftProject()]).toEqual([true, 'project-1']);

      await manager.viewerSlot.release();
      const narrow = manager.getActiveTab()!;
      expect([narrow.lifecycleState, narrow.session.runtime === session, draftProject()]).toEqual(['open', true, 'project-1']);
    });

it('returns to the same new session when New follows browsing another session', async () => {
      const { manager } = await createManager(await conversationPlugin());
      await manager.viewerSlot.startDraft();
      const session = manager.getActiveTab()!.session.runtime;
      manager.getActiveTab()!.controllers.drafts.restore('main', { content: 'new idea' });

      await manager.viewerSlot.show('conversation-1');
      await manager.viewerSlot.startDraft();

      expect(manager.getActiveTab()!.session.runtime).toBe(session);
      expect(shownDraft(manager)).toBe('new idea');
    });

it('re-links the focused Note whenever New returns to the new session, keeping its text', async () => {
      let activeFile: TFile | null = Object.assign(new TFile(), { path: 'Notes/A.md', extension: 'md' });
      const focus = (path: string) => { activeFile = Object.assign(new TFile(), { path, extension: 'md' }); };
      const plugin = await conversationPlugin();
      plugin.app.workspace.getActiveFile = () => activeFile;
      const { manager } = await createManager(plugin);
      const shownLink = () => manager.getActiveTab()!.session.runtime.model.linkedContentController.getSnapshot();

      await manager.viewerSlot.startDraft();
      const session = manager.getActiveTab()!.session.runtime;
      manager.getActiveTab()!.controllers.drafts.restore('main', { content: 'new idea' });
      expect(shownLink()).toEqual({ mode: 'auto-draft', path: 'Notes/A.md' });

      // Shown draft: a removed link follows focus again.
      manager.getActiveTab()!.linkedContent.selectExplicit(null);
      focus('Notes/B.md');
      await manager.viewerSlot.startDraft();
      expect([manager.getActiveTab()!.session.runtime === session, shownLink()])
        .toEqual([true, { mode: 'auto-draft', path: 'Notes/B.md' }]);

      // Held draft: an explicit pick is replaced by the Note focused while it was detached.
      manager.getActiveTab()!.linkedContent.selectExplicit('Projects');
      await manager.viewerSlot.show('conversation-1');
      focus('Notes/C.md');
      await manager.viewerSlot.startDraft();
      expect([manager.getActiveTab()!.session.runtime === session, shownLink()])
        .toEqual([true, { mode: 'auto-draft', path: 'Notes/C.md' }]);

      // Held auto draft: it missed focus changes while detached.
      await manager.viewerSlot.show('conversation-1');
      focus('Notes/D.md');
      await manager.viewerSlot.startDraft();
      expect([manager.getActiveTab()!.session.runtime === session, shownLink(), shownDraft(manager)])
        .toEqual([true, { mode: 'auto-draft', path: 'Notes/D.md' }, 'new idea']);
    });

it('starts a fresh new session when the remembered one created its conversation while browsing', async () => {
      const { manager } = await createManager(await conversationPlugin());
      await manager.viewerSlot.startDraft();
      const session = manager.getActiveTab()!.session.runtime;

      await manager.viewerSlot.show('conversation-1');
      session.setConversationId('created');
      await manager.viewerSlot.startDraft();

      expect(manager.getActiveTab()!.session.runtime).not.toBe(session);
      expect(manager.getActiveTab()!.conversationId).toBeNull();
    });

it("returns a blank tab's text after wide browsed another session", async () => {
      const { manager } = await createManager(await conversationPlugin());
      const blank = await manager.createTab(null);
      blank!.controllers.drafts.restore('main', { content: 'new idea' });

      await manager.viewerSlot.enter();
      await manager.viewerSlot.show('conversation-1');
      await manager.viewerSlot.release();
      await manager.switchToTab(blank!.id);

      expect(shownDraft(manager)).toBe('new idea');
    });

it('restores a narrow workspace in wide without assembling its tabs', async () => {
      const { manager } = await createManager(await conversationPlugin(), {}, {}, { showsPreviews: () => true });

      await manager.restoreState({
        openTabs: [{ tabId: 'one', conversationId: 'conversation-1' }, { tabId: 'two', conversationId: 'conversation-2' }],
        activeTabId: 'two',
      });

      const preview = manager.getActiveTab()!;
      expect(manager.getAllTabs()).toEqual([preview]);
      expect(preview).toEqual(expect.objectContaining({ conversationId: 'conversation-2', lifecycleState: 'provisional' }));
      expect(manager.getPersistedState()).toEqual({
        openTabs: [
          { tabId: 'one', conversationId: 'conversation-1' },
          { tabId: 'two', conversationId: 'conversation-2' },
          { tabId: preview.id, conversationId: 'conversation-2', preview: true },
        ],
        activeTabId: preview.id,
      });
    });

it('returns a saved preview to its narrow tab when restoring narrow', async () => {
      const { manager } = await createManager(await conversationPlugin());

      await manager.restoreState({
        openTabs: [
          { tabId: 'one', conversationId: 'conversation-1' },
          { tabId: 'shown', conversationId: 'conversation-1', preview: true },
        ],
        activeTabId: 'shown',
      });

      expect(manager.getTabIdentities().map(tab => tab.id)).toEqual(['one']);
      expect(manager.getActiveTabId()).toBe('one');
    });

it('replaces the preview with a focused Linked content draft', async () => {
      const { plugin } = await linkedContentPlugin(['Projects/Plan.md']);
      const { manager } = await createManager(plugin, {}, {}, { showsPreviews: () => true });
      const retained = await manager.createTab('retained-conversation');
      await manager.viewerSlot.show('conversation-1');
      const preview = manager.getActiveTab()!;

      await manager.createNewConversation({ kind: 'replace', seed: { linkedContentPath: 'Projects/Plan.md' } });

      const draft = manager.getActiveTab()!;
      expect(manager.getAllTabs()).toEqual([retained, draft]);
      expect(preview.dom.contentEl.isConnected).toBe(false);
      expect(draft.conversationId).toBeNull();
      expect(draft.lifecycleState).toBe('provisional');
      expect(draft.session.runtime.model.linkedContentController.getSnapshot()).toEqual({ mode: 'explicit-draft', path: 'Projects/Plan.md' });
      expect(draft.composer.isFocused()).toBe(true);
    });

it('shows the new draft without passing through the last retained tab', async () => {
      const activations: string[] = [];
      const { manager } = await createManager(await conversationPlugin(), {
        onActiveTabChanged: (_from: string | null, to: string) => { activations.push(to); },
      });
      const retained = await manager.createTab('retained-conversation');
      await manager.viewerSlot.show('conversation-1');
      const preview = manager.getActiveTab()!;
      expect(preview.lifecycleState).toBe('provisional');
      activations.length = 0;

      await manager.viewerSlot.startDraft();

      const draft = manager.getActiveTab()!;
      expect(manager.getAllTabs()).toEqual([retained, draft]);
      expect(draft.lifecycleState).toBe('provisional');
      expect(activations).toEqual([draft.id]);
    });

it('does not create a draft for Linked content that no longer exists', async () => {
      const { plugin } = await linkedContentPlugin([]);
      const { manager } = await createManager(plugin);

      await expect(manager.viewerSlot.startDraft({ linkedContentPath: 'Gone/Plan.md' }))
        .rejects.toThrow('Linked content is no longer available');

      expect(manager.getAllTabs()).toEqual([]);
    });

it('keeps the latest provisional selection during overlapping preview hydration', async () => {
  const { manager, plugin } = await createManager();
  await manager.viewerSlot.show('conversation-1');
  const hydration = holdHistory(plugin, 'conversation-2');
  const first = manager.viewerSlot.show('conversation-2');
  await hydration.started;
  const superseded = manager.viewerSlot.show('conversation-3');
  const latest = manager.viewerSlot.show('conversation-4');
  hydration.release();
  await Promise.all([first, superseded, latest]);
  expect(hydration.read.mock.calls.map(([id]) => id)).toEqual(['conversation-2', 'conversation-4']);
  expect(manager.getActiveTab()).toMatchObject({ conversationId: 'conversation-4', lifecycleState: 'provisional' });
});

it('does not demote a preview retained while its conversation switch is pending', async () => {
  const { manager, plugin } = await createManager();
  await manager.viewerSlot.show('conversation-1');
  const preview = manager.getActiveTab()!;
  const hydration = holdHistory(plugin, 'conversation-2');
  const navigation = manager.viewerSlot.show('conversation-2');
  await hydration.started;
  preview.session.claimUserOwnership();
  preview.session.commitAdmission();
  hydration.release();
  await navigation;
  expect(manager.getActiveTab()?.lifecycleState).toBe('open');
});

it('keeps a stale provisional target retained by the user during initial hydration', async () => {
  const { manager, plugin } = await createManager();
  await manager.createTab();
  const hydration = holdHistory(plugin, 'conversation-1');
  const stale = manager.viewerSlot.show('conversation-1');
  await hydration.started;
  const retained = manager.getActiveTab()!;
  expect(retained.conversationId).toBe('conversation-1');
  const latest = manager.viewerSlot.show('conversation-2');
  retained.session.claimUserOwnership();
  retained.session.commitAdmission();
  hydration.release();
  await Promise.all([stale, latest]);
  expect(manager.getAllTabs()).toContain(retained);
  expect(retained.lifecycleState).toBe('open');
  expect(retained.dom.contentEl.isConnected).toBe(true);
  expect(manager.getActiveTab()?.conversationId).toBe('conversation-2');
});

it('lets an immediate retained-tab selection supersede an in-flight preview', async () => {
  const { manager, plugin } = await createManager();
  const retained = (await manager.createTab('retained'))!;
  await manager.viewerSlot.show('conversation-1');
  const hydration = holdHistory(plugin, 'conversation-2');
  const previewSelection = manager.viewerSlot.show('conversation-2');
  await hydration.started;
  const retainedSelection = manager.openConversation('retained');
  hydration.release();
  await Promise.all([previewSelection, retainedSelection]);
  expect(manager.getActiveTab()).toBe(retained);
});

it('drains and invalidates preview navigation before provisional cleanup', async () => {
  const { manager, plugin } = await createManager();
  await manager.viewerSlot.show('conversation-1');
  const hydration = holdHistory(plugin, 'conversation-2');
  const previewSelection = manager.viewerSlot.show('conversation-2');
  await hydration.started;
  const cleanup = manager.viewerSlot.release();
  const late = manager.viewerSlot.show('conversation-3');
  hydration.release();
  await Promise.all([previewSelection, late, cleanup]);
  expect(manager.getAllTabs().every(tab => tab.lifecycleState !== 'provisional')).toBe(true);
  expect(manager.getActiveTab()?.conversationId).toBe('conversation-1');
  expect(hydration.read.mock.calls.map(([id]) => id)).toEqual(['conversation-2']);
});

it('prevents queued preview navigation from creating tabs after destroy', async () => {
  const { manager, plugin, root } = await createManager();
  await manager.viewerSlot.show('conversation-1');
  const hydration = holdHistory(plugin, 'conversation-2');
  const first = manager.viewerSlot.show('conversation-2');
  await hydration.started;
  const queued = manager.viewerSlot.show('conversation-3');
  const destruction = manager.destroy();
  hydration.release();
  await Promise.all([first, queued, destruction]);
  expect(manager.getAllTabs()).toEqual([]);
  expect(root.childElementCount).toBe(0);
  expect(hydration.read.mock.calls.map(([id]) => id)).toEqual(['conversation-2']);
});

it('keeps a wide selection out of retained tabs when its owner closes during reveal', async () => {
  const { manager, plugin } = await createManager();
  const retained = (await manager.createTab('retained'))!;
  const target = (await manager.createTab('conversation-1', undefined, { activate: false }))!;
  const revealing = deferred<void>();
  const revealed = deferred<void>();
  vi.spyOn(plugin.app.workspace, 'revealLeaf').mockImplementationOnce(() => { revealing.resolve(); return revealed.promise; });
  const opening = manager.viewerSlot.show('conversation-1');
  await revealing.promise;
  await manager.closeTab(target.id);
  revealed.resolve();
  await opening;
  expect(retained.conversationId).toBe('retained');
  expect(manager.getTab(retained.id)).toBe(retained);
  expect(manager.getActiveTab()).toMatchObject({ conversationId: 'conversation-1', lifecycleState: 'provisional' });
});

it('creates a fresh provisional target when a reused preview closes during switching', async () => {
  const { manager, plugin } = await createManager();
  const source = (await manager.createTab())!;
  await manager.viewerSlot.show('conversation-1');
  const preview = manager.getActiveTab()!;
  const hydration = holdHistory(plugin, 'conversation-2');
  const navigation = manager.viewerSlot.show('conversation-2');
  await hydration.started;
  await manager.closeTab(preview.id);
  hydration.release();
  await navigation;
  expect(manager.getAllTabs()).toEqual(expect.arrayContaining([source, expect.objectContaining({ conversationId: 'conversation-2', lifecycleState: 'provisional' })]));
  expect(preview.dom.contentEl.isConnected).toBe(false);
});

it('seeds the draft its request created even when another tab becomes active before rebind commits', async () => {
  const { manager } = await createManager();
  const bound = (await manager.createTab('conversation-1'))!;
  const other = (await manager.createTab(null, undefined, { activate: false }))!;
  const starting = manager.createNewConversation({ kind: 'replace', seed: { projectId: 'project-1' } });
  const switching = manager.switchToTab(other.id);
  await Promise.all([starting, switching]);
  const draft = manager.getTab(bound.id)!;
  expect([draft.conversationId, draft.controllers.conversationController.context.projectId]).toEqual([null, 'project-1']);
  expect(manager.getActiveTab()?.controllers.conversationController.context.projectId).toBeUndefined();
});

it('reattaches a remembered project draft without reseeding its frozen first-turn choice', async () => {
  const { manager } = await createManager();
  await manager.createTab();
  await manager.viewerSlot.enter();
  await manager.viewerSlot.startDraft({ projectId: 'project-1' });
  const session = manager.getActiveTab()!.session.runtime;
  expect(session.model.conversationController.freezeDraftContext()).toEqual({ projectId: 'project-1' });
  await manager.viewerSlot.show('conversation-1');
  await manager.viewerSlot.startDraft({ projectId: 'project-1' });
  expect(manager.getActiveTab()!.session.runtime).toBe(session);
  expect(session.model.conversationController.context).toMatchObject({ projectId: 'project-1', phase: 'frozen' });
  session.model.conversationController.releaseDraftContext();
});

it('keeps focus on the same tab when narrowing interrupts unloading for wide mode', async () => {
  const { manager } = await createManager();
  const narrow = (await manager.createTab('conversation-1'))!;
  narrow.composer.focus();
  const unloading = deferred<void>();
  const remove = narrow.dom.contentEl.remove.bind(narrow.dom.contentEl);
  vi.spyOn(narrow.dom.contentEl, 'remove').mockImplementationOnce(() => { unloading.resolve(); remove(); });
  const entering = manager.viewerSlot.enter();
  await unloading.promise;
  const releasing = manager.viewerSlot.release();
  await Promise.all([entering, releasing]);
  expect(manager.getActiveTab()).toMatchObject({ id: narrow.id, conversationId: 'conversation-1', lifecycleState: 'open' });
  expect(manager.getActiveTab()?.dom.contentEl.isConnected).toBe(true);
  expect(manager.getActiveTab()?.composer.isFocused()).toBe(true);
});

it('returns the same tab and caret when narrowing during the wide preview history check', async () => {
  const readRevision = vi.fn(async () => 'initial');
  const plugin = await createPlugin({}, { readNativeHistoryRevision: readRevision, retainedDetachedSessions: 1 });
  const { manager } = await createManager(plugin, {}, {}, { showsPreviews: () => true });
  const narrow = (await manager.createTab('first'))!;
  await narrow.session.runtime.history.drain();
  narrow.controllers.drafts.restore('main', { content: 'hello' });
  narrow.composer.focus();
  narrow.dom.inputEl.selectionStart = narrow.dom.inputEl.selectionEnd = 2;
  const checking = deferred<void>();
  const resume = deferred<string>();
  readRevision.mockImplementationOnce(() => { checking.resolve(); return resume.promise; });

  const entering = manager.viewerSlot.enter();
  await checking.promise;
  const releasing = manager.viewerSlot.release();
  resume.resolve('initial');
  await Promise.all([entering, releasing]);

  expect(manager.getTabIdentities().map(tab => tab.id)).toEqual([narrow.id]);
  const shown = manager.getActiveTab()!;
  expect(shown.conversationId).toBe('first');
  expect(shown.composer.isFocused()).toBe(true);
  const { value, selectionStart, selectionEnd } = shown.dom.inputEl;
  expect([value, selectionStart, selectionEnd]).toEqual(['hello', 2, 2]);
});

it('closes a draft whose Linked content disappears while it is created', async () => {
  const { files, plugin } = await linkedContentPlugin(['Projects/Plan.md']);
  const { manager, root } = await createManager(plugin);
  const retained = (await manager.createTab())!;
  const create = root.createDiv.bind(root);
  vi.spyOn(root, 'createDiv').mockImplementationOnce((...args) => { files.delete('Projects/Plan.md'); return create(...args); });
  await expect(manager.viewerSlot.startDraft({ linkedContentPath: 'Projects/Plan.md' })).rejects.toThrow('Linked content is no longer available');
  expect(manager.getAllTabs()).toEqual([retained]);
  expect(root.querySelectorAll('.claudian-tab-content')).toHaveLength(1);
});

it('cleans up the draft when selecting malformed Linked content fails', async () => {
  const { plugin } = await linkedContentPlugin(['../outside.md']);
  const { manager, root } = await createManager(plugin);
  const retained = (await manager.createTab())!;
  await expect(manager.viewerSlot.startDraft({ linkedContentPath: '../outside.md' })).rejects.toThrow();
  expect(manager.getAllTabs()).toEqual([retained]);
  expect(root.querySelectorAll('.claudian-tab-content')).toHaveLength(1);
});
it('starts /new from a wide-layout tab as a slot draft, leaving the source tab as it was', async () => {
      const { manager } = await createManager(await conversationPlugin(), {}, {}, { showsPreviews: () => true });
      const source = (await manager.createTab('conversation-1'))!;

      await runNew(source!);

      const draft = manager.getActiveTab()!;
      expect(draft).not.toBe(source);
      expect(draft.conversationId).toBeNull();
      expect(draft.lifecycleState).toBe('provisional');
      expect(source.conversationId).toBe('conversation-1');
    });

it.each([
      ['wide', true],
      ['compact', false],
    ])('starts /new in the source session\'s project, or in none (%s)', async (_layout, wide) => {
      const { manager } = await createManager(await conversationPlugin(), {}, {}, { showsPreviews: () => wide });
      const draftProject = () => (manager.getActiveTab()!.controllers.conversationController).context.projectId;
      const source = (await manager.createTab(null))!;
      source.controllers.conversationController.seedDraftProject('project-1');

      await runNew(source!);
      const projectDraft = manager.getActiveTab()!;
      expect([projectDraft.session.runtime === source.session.runtime, draftProject()]).toEqual([false, 'project-1']);

      projectDraft.controllers.conversationController.seedDraftProject(null);
      await runNew(projectDraft);
      expect([manager.getActiveTab()!.session.runtime === projectDraft.session.runtime, draftProject()])
        .toEqual([wide, undefined]);
    });

it('clears the source tab in place for /new in the compact layout', async () => {
      const { manager } = await createManager(await conversationPlugin());
      const source = (await manager.createTab('conversation-1'))!;

      await runNew(source!);

      expect(manager.getAllTabs()).toHaveLength(1);
      expect(manager.getActiveTab()).toEqual(expect.objectContaining({ id: source.id, conversationId: null }));
      expect(source.conversationId).toBe('conversation-1');
    });


async function makeBusy(tab: AssembledTabRuntime, kind: 'turn' | 'background' | 'interaction'): Promise<() => Promise<void>> {
  if (kind === 'turn') {
    const release = deferred<void>();
    const pending = tab.session.runtime.turns.run(() => release.promise);
    return async () => { release.resolve(); await pending; };
  }
  if (kind === 'interaction') {
    const abort = new AbortController();
    const pending = tab.session.runtime.model.inlinePrompts.requestApproval({
      interactionId: 'waiting', toolName: 'Read', description: 'Read note', decisionOptions: approvalDecisionOptions(),
    }, abort.signal);
    expect(tab.session.runtime.hasPendingInteraction).toBe(true);
    return async () => { abort.abort(); await pending; };
  }
  expect(await tab.session.runtime.model.ensureExecutionInitialized()).toBe(true);
  const native = provider.sessions.at(-1)!;
  let busy = true;
  Object.assign(native, { hasBackgroundWork: () => busy });
  const notify = (sequence: number) => native.emit({ type: 'session_state_changed', scope: { kind: 'session', sessionInstanceId: native.sessionInstanceId, sequence }, snapshot: native.getSnapshot() });
  notify(1);
  expect(tab.executionCoordinator.publishedBackgroundWork).toBe(true);
  return async () => { busy = false; notify(2); await tab.session.runtime.awaitBackgroundWork(); };
}

it.each(['turn', 'background', 'interaction'] as const)('rebinds a preview holding %s without retaining its old presentation', async kind => {
  const { manager } = await createManager();
  await manager.viewerSlot.show('conversation-1');
  const preview = manager.getActiveTab()!;
  const release = await makeBusy(preview, kind);
  try {
    await manager.viewerSlot.show('conversation-2');
    expect(manager.getAllTabs()).not.toContain(preview);
    expect(preview.conversationId).toBe('conversation-1');
    expect(preview.dom.contentEl.isConnected).toBe(false);
    expect(manager.getAllTabs()).toEqual([expect.objectContaining({ id: preview.id, conversationId: 'conversation-2', lifecycleState: 'provisional' })]);
    expect(manager.getActiveTabId()).toBe(preview.id);
    expect(preview.session.runtime.isDisposed).toBe(false);
  } finally { await release(); }
});

it.each(['turn', 'background', 'interaction'] as const)('detaches a preview holding %s when leaving wide', async kind => {
  const { manager } = await createManager();
  const retained = (await manager.createTab('conversation-1'))!;
  await manager.viewerSlot.show('conversation-2');
  const preview = manager.getActiveTab()!;
  const release = await makeBusy(preview, kind);
  try {
    await manager.viewerSlot.show('conversation-1');
    await manager.viewerSlot.release();
    expect(manager.getAllTabs()).toEqual([retained]);
    expect(preview.dom.contentEl.isConnected).toBe(false);
    expect(preview.session.runtime.isDisposed).toBe(false);
  } finally { await release(); }
});

it('keeps parked input when activation rolls back and consumes it once on retry', async () => {
  let reject = false;
  const { manager } = await createManager(await createPlugin(), {
    onActiveTabChanged: () => {
      if (!reject) return;
      reject = false;
      throw new Error('activation failed');
    },
  });
  const slot = manager.viewerSlot;
  await slot.show('first');
  manager.getActiveTab()!.controllers.drafts.restore('main', { content: 'first draft' });
  await slot.show('second');
  manager.getActiveTab()!.controllers.drafts.restore('main', { content: 'second draft' });
  reject = true;
  await expect(slot.show('first')).rejects.toThrow('activation failed');
  expect(shownDraft(manager)).toBe('second draft');
  await slot.show('first');
  expect(shownDraft(manager)).toBe('first draft');
  await slot.show('second');
  expect(shownDraft(manager)).toBe('second draft');
});

it('starts the requested project even when New replaces a wide draft still being activated', async () => {
  const activated = deferred<void>();
  const { manager } = await createManager(await createPlugin(), {
    onActiveTabChanged: () => {
      if (manager.getActiveTab()?.controllers.conversationController.context.projectId === 'project-1') activated.resolve();
    },
  }, {}, { showsPreviews: () => true });
  await manager.openConversation('original');
  const first = manager.createNewConversation({ kind: 'replace', seed: { projectId: 'project-1' } });
  await activated.promise;
  const latest = manager.createNewConversation({ kind: 'replace', seed: { projectId: 'project-2' } });
  await Promise.all([first, latest]);
  expect(manager.getAllTabs()).toHaveLength(1);
  const shown = manager.getActiveTab()!;
  expect(shown.controllers.conversationController.context.projectId).toBe('project-2');
  expect(shown.composer.isFocused()).toBe(true);
});

it.each(['enter', 'resume'] as const)('retains both inputs when navigation supersedes wide %s', async action => {
  const activated = deferred<void>();
  let watch = false;
  const { manager } = await createManager(await createPlugin(), {
    onActiveTabChanged: () => { if (watch) activated.resolve(); },
  }, {}, { showsPreviews: () => true });
  const slot = manager.viewerSlot;
  if (action === 'enter') await manager.createTab('first');
  else await slot.startDraft();
  const source = manager.getActiveTab()!;
  source.controllers.drafts.restore('main', { content: 'main draft' });
  source.controllers.drafts.restore('side', { content: 'side draft' });
  if (action === 'resume') await slot.show('other');
  watch = true;
  const opening = action === 'enter' ? slot.enter() : slot.startDraft();
  await activated.promise;
  expect(shownDraft(manager)).toBe('main draft');
  await Promise.all([opening, slot.show('second')]);
  expect(manager.getAllTabs().map(tab => tab.conversationId)).toEqual(['second']);
  expect(manager.getActiveTab()?.conversationId).toBe('second');
  expect(shownDraft(manager)).toBe('');
  if (action === 'enter') await slot.show('first');
  else await slot.startDraft();
  expect(shownDraft(manager)).toBe('main draft');
  expect(manager.getActiveTab()!.controllers.drafts.capture('side').content).toBe('side draft');
});

it('retains detached recovery through a superseded rebind without carrying unrelated input into recovery', async () => {
  const { manager, plugin } = await createManager();
  await manager.viewerSlot.show('first');
  const target = plugin.pool.ensure({ conversationId: 'recover', providerId: 'claude', draftModel: null });
  target.drafts.restore('main', { content: 'unsent' });
  const hydration = holdHistory(plugin, 'recover');
  const opening = manager.viewerSlot.show('recover');
  await hydration.started;
  const next = manager.viewerSlot.show('second');
  hydration.release();
  await Promise.all([opening, next]);
  expect(shownDraft(manager)).toBe('');
  await manager.viewerSlot.show('recover');
  expect(shownDraft(manager)).toBe('unsent');
});

it('keeps a resumed draft reachable when the user types before a newer selection wins', async () => {
  const activated = deferred<void>();
  let watch = false;
  const { manager } = await createManager(await createPlugin(), {
    onActiveTabChanged: () => { if (watch) activated.resolve(); },
  }, {}, { showsPreviews: () => true });
  const slot = manager.viewerSlot;
  await slot.startDraft();
  await slot.show('first');
  watch = true;
  const resume = slot.startDraft();
  await activated.promise;
  manager.getActiveTab()!.controllers.drafts.restore('main', { content: 'typed', images: [] }, { notify: true });
  await Promise.all([resume, slot.show('second')]);
  expect(manager.getActiveTab()?.conversationId).toBe('second');
  await slot.startDraft();
  expect(shownDraft(manager)).toBe('typed');
  expect(manager.getAllTabs()).toHaveLength(1);
});

describe('returning wide drafts to compact tabs', () => {
  it('keeps a hidden draft and its context in an inactive tab when narrowing', async () => {
    let wide = true;
    const { plugin } = await linkedContentPlugin(['Topic.md']);
    const { manager } = await createManager(plugin, {}, {}, { showsPreviews: () => wide });
    const slot = manager.viewerSlot;
    await slot.startDraft({ projectId: 'project-1', linkedContentPath: 'Topic.md' });
    const source = manager.getActiveTab()!;
    const image = { id: 'img', name: 'a.png', mediaType: 'image/png', data: 'abc', size: 3, source: 'paste' } as const;
    source.controllers.drafts.restore('main', { content: 'unfinished' }, { notify: true });
    source.controllers.drafts.restore('side', { content: '', images: [image] });
    await slot.show('other');
    wide = false;
    await slot.release();
    expect(manager.getActiveTab()?.conversationId).toBe('other');
    const drafts = manager.getTabIdentities().filter(tab => !tab.conversationId);
    expect(drafts).toHaveLength(1);
    expect(manager.getTab(drafts[0].id)).toBeNull();
    expect(JSON.stringify(manager.getPersistedState())).not.toContain('unfinished');
    await manager.switchToTab(drafts[0].id);
    const restored = manager.getActiveTab()!;
    expect(restored.session.runtime).toBe(source.session.runtime);
    expect(shownDraft(manager)).toBe('unfinished');
    expect(restored.controllers.drafts.capture('side').images).toEqual([image]);
    expect(restored.controllers.conversationController.context.projectId).toBe('project-1');
    expect(restored.session.runtime.model.linkedContentController.getSnapshot().path).toBe('Topic.md');
    expect(plugin.createConversation).not.toHaveBeenCalled();
  });

  it('preserves both edited projects when browsing displaces an earlier held draft', async () => {
    let wide = true;
    const { manager } = await createManager(await createPlugin(), {}, {}, { showsPreviews: () => wide });
    const slot = manager.viewerSlot;
    for (const id of ['project-1', 'project-2']) {
      await slot.startDraft({ projectId: id });
      manager.getActiveTab()!.controllers.drafts.restore('main', { content: id });
    }
    await slot.show('other');
    await slot.startDraft({ projectId: 'project-2' });
    expect(shownDraft(manager)).toBe('project-2');
    wide = false;
    await slot.release();
    const drafts = manager.getTabIdentities().filter(tab => !tab.conversationId);
    expect(drafts).toHaveLength(2);
    const contents = [];
    for (const draft of drafts) {
      await manager.switchToTab(draft.id);
      contents.push(shownDraft(manager));
    }
    expect(contents.sort()).toEqual(['project-1', 'project-2']);
  });

  it('neither duplicates a compact owner nor creates a tab for an untouched wide draft', async () => {
    const { manager } = await createManager();
    const original = (await manager.createTab())!;
    original.controllers.drafts.restore('main', { content: 'one' });
    await manager.viewerSlot.enter();
    await manager.viewerSlot.startDraft({ projectId: 'project-2' });
    await manager.viewerSlot.show('other');
    await manager.viewerSlot.release();
    expect(manager.getTabIdentities().filter(tab => !tab.conversationId).map(tab => tab.id)).toEqual([original.id]);
    await manager.switchToTab(original.id);
    expect(shownDraft(manager)).toBe('one');
  });
});

it('returns a promoted wide draft to its original compact tab before the identity refresh', async () => {
  const { manager } = await createManager();
  const original = (await manager.createTab())!;
  await manager.viewerSlot.enter();
  const preview = manager.getActiveTab()!;
  preview.session.runtime.setConversationId('created');
  preview.controllers.drafts.restore('main', { content: 'next question' });
  await manager.viewerSlot.release();
  expect(manager.getTabIdentities().map(tab => tab.id)).toEqual([original.id]);
  expect(manager.getActiveTab()?.conversationId).toBe('created');
  expect(shownDraft(manager)).toBe('next question');
});

describe('fresh plugin drafts', () => {
  const wide = { showsPreviews: () => true };
  it('returns a prefilled wide draft to compact without losing edits or switching focus', async () => {
    let isWide = true;
    const { manager } = await createManager(await createPlugin(), {}, {}, { showsPreviews: () => isWide });
    await manager.openDraft({ text: 'prefill', projectId: 'project-1' });
    const original = manager.getActiveTab()!;
    original.controllers.drafts.restore('main', { content: 'prefill with edits' }, { notify: true });
    await manager.viewerSlot.show('another');
    isWide = false;
    await manager.viewerSlot.release();
    expect(manager.getActiveTab()?.conversationId).toBe('another');
    const saved = manager.getTabIdentities().find(tab => !tab.conversationId);
    expect(saved).toBeDefined();
    await manager.switchToTab(saved!.id);
    expect(manager.getActiveTab()!.session.runtime).toBe(original.session.runtime);
    expect(shownDraft(manager)).toBe('prefill with edits');
    expect(manager.getActiveTab()!.controllers.conversationController.context.projectId).toBe('project-1');
  });

  it('does not cancel a pending session selection when a draft conflict is already known', async () => {
    const { manager, plugin } = await createManager(await createPlugin(), {}, {}, wide);
    await manager.viewerSlot.startDraft();
    manager.getActiveTab()!.controllers.drafts.restore('main', { content: 'keep me' });
    const hydration = holdHistory(plugin, 'selected');
    const selection = manager.viewerSlot.show('selected');
    await hydration.started;
    const rejected = await expect(manager.openDraft({ text: 'new' })).rejects.toMatchObject({ code: 'draft-conflict' });
    hydration.release();
    await Promise.all([selection, rejected]);
    expect(manager.getActiveTab()?.conversationId).toBe('selected');
    await manager.viewerSlot.startDraft();
    expect(shownDraft(manager)).toBe('keep me');
  });

  it.each(['preparing', 'recovered'] as const)('protects a %s first message with a session reference', async state => {
    const reference = deferred<void>();
    const started = deferred<void>();
    const plugin = await createPlugin({
      ensureConversationMetadataLoaded: async () => { started.resolve(); await reference.promise; },
      getConversationMetadata: id => id === 'conv-1-source' ? null : conversationRecord(id),
    });
    const { manager } = await createManager(plugin, {}, {}, wide);
    await manager.viewerSlot.startDraft();
    const draft = manager.getActiveTab()!;
    const original = '@[Reference](claudian-session:conv-1-source)';
    draft.controllers.drafts.restore('main', { content: original });
    const sending = draft.controllers.inputController.sendMessage();
    await started.promise;
    try {
      if (state === 'recovered') {
        await manager.viewerSlot.show('other');
        reference.resolve();
        await sending;
      }
      expect(draft.session.runtime.drafts.capture('main').content).toBe(state === 'recovered' ? original : '');
      await expect(manager.openDraft({ text: 'another' })).rejects.toMatchObject({ code: 'draft-conflict' });
    } finally {
      reference.resolve();
      await sending;
    }
    await manager.viewerSlot.startDraft();
    expect(shownDraft(manager)).toBe(original);
  });

  it.each([false, true])('preserves the old conversation when narrowing during draft activation (edited %s)', async edited => {
    const activated = deferred<void>();
    let watch = false;
    const { manager } = await createManager(await createPlugin(), {
      onActiveTabChanged: () => { if (watch) activated.resolve(); },
    }, {}, wide);
    await manager.viewerSlot.show('original');
    manager.getActiveTab()!.controllers.drafts.restore('main', { content: 'original input' });
    watch = true;
    const opening = manager.openDraft({ text: 'prefill' });
    await activated.promise;
    if (edited) manager.getActiveTab()!.controllers.drafts.restore('main', { content: 'edited' }, { notify: true });
    const narrowing = manager.viewerSlot.release();
    await expect(opening).rejects.toThrow(/superseded/);
    await narrowing;
    expect(manager.getAllTabs()).toHaveLength(1);
    expect(shownDraft(manager)).toBe(edited ? 'edited' : 'original input');
    if (edited) await manager.createTab('original');
    expect(manager.getActiveTab()?.conversationId).toBe('original');
    expect(shownDraft(manager)).toBe('original input');
  });

  it.each(['shown', 'held'] as const)('protects a %s wide-only draft, including a side image without text', async state => {
    const { manager } = await createManager(await createPlugin(), {}, {}, wide);
    await manager.viewerSlot.startDraft();
    const source = manager.getActiveTab()!;
    const image = { id: 'img', name: 'a.png', mediaType: 'image/png', data: 'abc', size: 3, source: 'paste' } as const;
    source.controllers.drafts.restore('side', { content: '', images: [image] });
    if (state === 'held') await manager.viewerSlot.show('other');
    const current = manager.getActiveTab();
    await expect(manager.openDraft({ text: 'other work' })).rejects.toMatchObject({ code: 'draft-conflict' });
    expect(manager.getActiveTab()).toBe(current);
    if (state === 'held') await manager.viewerSlot.startDraft();
    expect(manager.getActiveTab()!.session.runtime).toBe(source.session.runtime);
    expect(manager.getActiveTab()!.controllers.drafts.capture('side').images).toEqual([image]);
  });

  it('opens a fresh preview over a compact-owned draft and preserves both through narrowing', async () => {
    const { manager } = await createManager(await createPlugin(), {}, {}, wide);
    const compact = (await manager.createTab())!;
    compact.controllers.drafts.restore('main', { content: 'original' });
    await manager.viewerSlot.enter();
    await manager.openDraft({ text: 'fresh' });
    expect(shownDraft(manager)).toBe('fresh');
    expect(manager.getAllTabs()).toHaveLength(1);
    await manager.viewerSlot.release();
    expect(shownDraft(manager)).toBe('fresh');
    await manager.switchToTab(compact.id);
    expect(shownDraft(manager)).toBe('original');
  });

  it('parks the current conversation and seeds a new preview before first activation', async () => {
    const { plugin } = await linkedContentPlugin(['Folder/Note.md']);
    const seen: string[] = [];
    const { manager } = await createManager(plugin, {
      onActiveTabChanged: () => { seen.push(shownDraft(manager)); },
    }, {}, wide);
    await manager.viewerSlot.show('existing');
    manager.getActiveTab()!.controllers.drafts.restore('main', { content: 'original' });
    await manager.openDraft({ text: 'line one\nline two', projectId: 'project-1', linkedContentPath: 'Folder/Note.md' });
    expect(seen.at(-1)).toBe('line one\nline two');
    const fresh = manager.getActiveTab()!;
    expect(fresh.controllers.conversationController.context.projectId).toBe('project-1');
    expect(fresh.session.runtime.model.linkedContentController.getSnapshot().path).toBe('Folder/Note.md');
    await expect(manager.openDraft({ text: 'second' })).rejects.toMatchObject({ code: 'draft-conflict' });
    await manager.viewerSlot.show('existing');
    expect(shownDraft(manager)).toBe('original');
    expect(plugin.createConversation).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps a single wide preview when superseded during activation (edited %s)', async edited => {
    const activated = deferred<void>();
    let watch = false;
    const { manager } = await createManager(await createPlugin(), {
      onActiveTabChanged: () => { if (watch) activated.resolve(); },
    }, {}, wide);
    await manager.viewerSlot.show('original');
    manager.getActiveTab()!.controllers.drafts.restore('main', { content: 'original input' });
    watch = true;
    const opening = manager.openDraft({ text: 'prefill' });
    await activated.promise;
    if (edited) manager.getActiveTab()!.controllers.drafts.restore('main', { content: 'edited' }, { notify: true });
    const selection = manager.viewerSlot.show('winner');
    await expect(opening).rejects.toThrow(/superseded/);
    await selection;
    expect(manager.getActiveTab()?.conversationId).toBe('winner');
    expect(manager.getAllTabs().map(tab => tab.conversationId)).toEqual(['winner']);
    await manager.viewerSlot.show('original');
    expect(shownDraft(manager)).toBe('original input');
    await manager.viewerSlot.startDraft();
    expect(shownDraft(manager)).toBe(edited ? 'edited' : '');
  });

  it('returns a superseded compact prefill to the previous tab, leaving its neighbour intact', async () => {
    const activated = deferred<void>();
    let watch = false;
    const { manager } = await createManager(await createPlugin(), {
      onActiveTabChanged: () => { if (watch) activated.resolve(); },
    });
    const first = (await manager.createTab('original'))!;
    const neighbour = (await manager.createTab('other', undefined, { activate: false }))!;
    neighbour.controllers.drafts.restore('main', { content: 'private note' });
    neighbour.controllers.drafts.restore('side', { content: 'side note' });
    watch = true;
    const opening = manager.openDraft({ text: 'prefill' });
    await activated.promise;
    const selection = manager.openConversation('winner');
    await expect(opening).rejects.toThrow(/superseded/);
    await selection;
    expect(manager.getActiveTab()).toMatchObject({ id: first.id, conversationId: 'winner' });
    expect(shownDraft(manager)).toBe('');
    expect(manager.getTab(neighbour.id)).toBe(neighbour);
    expect(neighbour.controllers.drafts.capture('main').content).toBe('private note');
    expect(neighbour.controllers.drafts.capture('side').content).toBe('side note');
  });

  it.each(['before', 'during'] as const)('keeps a failed first send started %s compact navigation on its draft', async timing => {
    const reference = deferred<void>();
    const started = deferred<void>();
    const plugin = await createPlugin({
      ensureConversationMetadataLoaded: async () => { started.resolve(); await reference.promise; },
      getConversationMetadata: id => id === 'conv-1-source' ? null : conversationRecord(id),
    });
    const { manager } = await createManager(plugin);
    const original = '@[Reference](claudian-session:conv-1-source)';
    await manager.openDraft({ text: original });
    const draft = manager.getActiveTab()!;
    const history = holdHistory(plugin, 'other');
    const opening = timing === 'during' ? manager.openConversation('other') : null;
    if (opening) await history.started;
    expect(manager.getActiveTab()).toBe(draft);
    const sending = draft.controllers.inputController.sendMessage();
    await started.promise;
    try {
      history.release();
      await (opening ?? manager.openConversation('other'));
    } finally {
      reference.resolve();
      await sending;
    }
    expect(manager.getActiveTab()?.conversationId).toBe('other');
    expect(shownDraft(manager)).toBe('');
    await manager.switchToTab(draft.id);
    expect(shownDraft(manager)).toBe(original);
    expect(manager.getActiveTab()).toBe(draft);
    expect(manager.getActiveTab()?.conversationId).toBeNull();
  });

  it.each([false, true])('rejects a superseded draft without seeding the winner (wide %s)', async isWide => {
    const { manager } = await createManager(await createPlugin(), {}, {}, { showsPreviews: () => isWide });
    if (isWide) await manager.viewerSlot.startDraft();
    else await manager.createTab();
    const opening = manager.openDraft({ text: 'wrong target' });
    const selection = isWide ? manager.viewerSlot.show('winner') : manager.openConversation('winner');
    await expect(opening).rejects.toThrow(/superseded/);
    await selection;
    expect(manager.getActiveTab()?.conversationId).toBe('winner');
    expect(shownDraft(manager)).toBe('');
  });
});

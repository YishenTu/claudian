/** @vitest-environment jsdom */
import {
  type ClaudianPluginFixture,
  createPluginFixture,
  deviceMetadataRecords,
  mockMetadataSources,
  waitForCondition,
} from '@test/helpers/ClaudianPluginFixture';
import { testClock } from '@test/helpers/testClock';
import { Notice, TFile, TFolder } from 'obsidian';
import type { Mock } from 'vitest';

import { ProjectStore } from '@/app/projects/ProjectStore';
import { PinnedLinkedContentPathCoordinator } from '@/app/settings/PinnedLinkedContentPathCoordinator';
import { SessionStorage } from '@/app/storage/SessionStorage';
import type { ClaudianChatFeatureHost } from '@/composition/ClaudianFeatureHosts';
import { getDeviceSessionsPath } from '@/core/bootstrap/storagePaths';
import { getInstallationKey as getHostnameKey } from '@/core/device/InstallationKey';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { VIEW_TYPE_CLAUDIAN } from '@/core/types';
import ClaudianPlugin from '@/main';
import * as sdkSession from '@/providers/claude/history/ClaudeHistoryStore';
import { codexProviderRegistration } from '@/providers/codex/registration';

vi.mock('fs');

describe('ClaudianPlugin', () => {
  let fixture: ClaudianPluginFixture;

  beforeEach(() => {
    fixture = createPluginFixture(ClaudianPlugin);
    return fixture.dispose;
  });

  describe('createConversation', () => {
    it('creates a retrievable blank conversation with a default title', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();

      expect(conv.id).toMatch(/^conv-\d+-[a-z0-9]+$/);
      expect(conv.messages).toEqual([]);
      expect(conv.sessionId).toBeNull();
      expect(conv.title).toBeTruthy();
      expect(conv.title.length).toBeGreaterThan(0);
      const fetched = await fixture.host.getConversationById(conv.id);
      expect(fetched?.id).toBe(conv.id);
    });

    it('should store the selected model in conversation metadata', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation({ selectedModel: 'opus' });
      const fetched = await fixture.host.getConversationById(conv.id);

      expect(conv.selectedModel).toBe('opus');
      expect(fetched?.selectedModel).toBe('opus');
    });

    it('should preserve custom selected models that are not in picker options', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation({
        providerId: 'codex',
        selectedModel: 'gpt-5.4-experimental',
      });
      const fetched = await fixture.host.getConversationById(conv.id);

      expect(conv.selectedModel).toBe('gpt-5.4-experimental');
      expect(fetched?.selectedModel).toBe('gpt-5.4-experimental');
    });

    it('should lazily migrate missing selected model from usage metadata', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      delete (conv as { selectedModel?: string }).selectedModel;
      conv.usage = {
        model: 'opus',
        inputTokens: 1,
        contextTokens: 1,
        contextWindow: 200000,
        percentage: 1,
      };
      fixture.repository.replaceAll([conv]);
      const saveMetadataSpy = vi.spyOn(fixture.storage.conversationPersistence, 'saveMetadata');
      saveMetadataSpy.mockClear();

      const fetched = await fixture.host.getConversationById(conv.id);

      expect(fetched?.selectedModel).toBe('opus');
      expect(saveMetadataSpy).toHaveBeenCalledWith(expect.objectContaining({
        selectedModel: 'opus',
      }));
    });

    it('should not permanently default legacy conversations with unknown model metadata', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      delete (conv as { selectedModel?: string }).selectedModel;
      fixture.repository.replaceAll([conv]);
      const saveMetadataSpy = vi.spyOn(fixture.storage.conversationPersistence, 'saveMetadata');
      saveMetadataSpy.mockClear();

      const fetched = await fixture.host.getConversationById(conv.id);

      expect(fetched?.selectedModel).toBeUndefined();
      expect(saveMetadataSpy).not.toHaveBeenCalled();
    });

    // Note: Session management is now per-tab via TabManager
  });

  describe('switchConversation', () => {
    it('should switch to existing conversation', async () => {
      await fixture.plugin.onload();

      const conv1 = await fixture.host.createConversation();
      await fixture.host.createConversation(); // Create second conversation to switch from

      const result = await fixture.host.getConversationById(conv1.id);

      expect(result?.id).toBe(conv1.id);
    });

    // Note: Session ID restoration is now handled per-tab via TabManager

    it('should return null for non-existent conversation', async () => {
      await fixture.plugin.onload();

      const result = await fixture.host.getConversationById('non-existent-id');

      expect(result).toBeNull();
    });

    it('should preserve a conversation when local Claude history is missing', async () => {
      await fixture.plugin.onload();
      const conversation = await fixture.createBoundConversation('claude', 'session-removed-after-startup');
      const availabilitySpy = vi.mocked(sdkSession.locateSDKSessions)
        .mockImplementation(async (_vaultPath, sessionIds) => new Map(
          sessionIds.map(sessionId => [sessionId, { availability: 'missing' as const }]),
        ));

      const result = await fixture.host.getConversationById(conversation.id);

      expect(availabilitySpy.mock.calls.some(([, ids]) => ids.includes('session-removed-after-startup'))).toBe(true);
      expect(result?.id).toBe(conversation.id);
      expect(fixture.host.getConversationList()).toHaveLength(1);
      expect(fixture.app.vault.adapter.remove).not.toHaveBeenCalledWith(
        `${getDeviceSessionsPath(getHostnameKey())}/${conversation.id}.meta.json`,
      );
      availabilitySpy.mockRestore();
    });

    it('keeps the binding of a Claude session found under a previous vault path', async () => {
      await fixture.plugin.onload();
      const conversation = await fixture.createBoundConversation('claude', 'session-from-previous-vault-path');
      const availabilitySpy = vi.mocked(sdkSession.locateSDKSessions)
        .mockImplementation(async (_vaultPath, sessionIds) => new Map(sessionIds.map(sessionId => [sessionId, {
          availability: 'relocated' as const,
          sessionPath: '/old-project/session-from-previous-vault-path.jsonl',
        }])));
      const loadSpy = vi.spyOn(sdkSession, 'loadSDKSessionMessages')
        .mockResolvedValue({ messages: [], skippedLines: 0 });

      const result = await fixture.host.getConversationById(conversation.id);

      expect(availabilitySpy.mock.calls.some(([, ids]) => ids.includes('session-from-previous-vault-path'))).toBe(true);
      expect(result?.id).toBe(conversation.id);
      expect(fixture.host.getConversationList()).toHaveLength(1);
      // A vault move keeps the binding: Claude Code resumes a session saved under another project directory.
      expect(result?.sessionId).toBe('session-from-previous-vault-path');
      expect(result?.providerState?.previousProviderSessionIds).toBeUndefined();
      expect(fixture.app.vault.adapter.remove).not.toHaveBeenCalledWith(
        `${getDeviceSessionsPath(getHostnameKey())}/${conversation.id}.meta.json`,
      );
      availabilitySpy.mockRestore();
      loadSpy.mockRestore();
    });

  });

  describe('deleteConversation', () => {
    it('should delete conversation by ID', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      const convId = conv.id;

      // Create another so we have at least one left
      await fixture.host.createConversation();

      await fixture.host.deleteConversation(convId);

      const list = fixture.host.getConversationList();
      expect(list.find(c => c.id === convId)).toBeUndefined();
    });

    it('should allow deleting last conversation without recreating', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      await fixture.host.deleteConversation(conv.id);

      const list = fixture.host.getConversationList();
      expect(list).toEqual([]);
    });

    it('does not expose or invoke provider-native session deletion', async () => {
      await fixture.plugin.onload();
      const conv = await fixture.createBoundConversation('claude', 'provider-session-1');

      await fixture.host.deleteConversation(conv.id);

      expect('deleteSDKSession' in sdkSession).toBe(false);
      expect(fixture.host.getConversationList().find(item => item.id === conv.id)).toBeUndefined();
    });

    it('resets each view through its tab owner when deleting a conversation', async () => {
      await fixture.plugin.onload();
      const conv = await fixture.host.createConversation();
      const resetConversationTabs = vi.fn().mockResolvedValue(undefined);
      fixture.app.workspace.getLeavesOfType.mockReturnValue([{
        view: { notifyConversationListChanged: vi.fn(), getTabManager: () => ({ resetConversationTabs }) },
      }]);
      await fixture.host.deleteConversation(conv.id);
      expect(resetConversationTabs).toHaveBeenCalledWith(conv.id);
    });

    it('attempts every view and retries failed deletion associations', async () => {
      await fixture.plugin.onload();
      const conv = await fixture.host.createConversation();
      const first = vi.fn().mockRejectedValueOnce(new Error('first tab failed')).mockResolvedValue(undefined);
      const second = vi.fn().mockResolvedValue(undefined);
      fixture.app.workspace.getLeavesOfType.mockReturnValue([first, second].map(resetConversationTabs => ({
        view: { notifyConversationListChanged: vi.fn(), getTabManager: () => ({ resetConversationTabs }) },
      })));
      await expect(fixture.host.deleteConversation(conv.id)).rejects.toThrow('first tab failed');
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(1);
      expect(fixture.host.getConversationList().find(item => item.id === conv.id)).toBeUndefined();
      await expect(fixture.host.deleteConversation(conv.id)).resolves.toBeUndefined();
      expect(first).toHaveBeenCalledTimes(2);
      expect(second).toHaveBeenCalledTimes(2);
    });

    it('deletes an idle session whose detached model is being evicted', async () => {
      await fixture.plugin.onload();
      const conv = await fixture.host.createConversation();
      const pool = fixture.host.sessionRuntimes;
      const { attachment } = pool.acquire({ conversationId: conv.id, providerId: conv.providerId, draftModel: null }, { reveal: () => undefined });
      const runtime = attachment.runtime;
      await runtime.ensureModel();
      const resetConversationTabs = vi.fn(async () => {
        // The tab owner detaches the session, then yields while tearing down its presentation.
        pool.release(attachment);
        for (let tick = 0; tick < 5; tick++) await new Promise(resolve => setTimeout(resolve, 0));
      });
      fixture.app.workspace.getLeavesOfType.mockReturnValue([{
        view: { notifyConversationListChanged: vi.fn(), getTabManager: () => ({ resetConversationTabs }) },
      }]);

      const settled = vi.fn();
      void fixture.host.deleteConversation(conv.id).then(settled, settled);
      await waitForCondition(() => settled.mock.calls.length > 0);

      expect(settled).toHaveBeenCalledWith(undefined);
      expect(pool.get(conv.id)).toBeNull();
      expect(runtime.isDisposed).toBe(true);
      expect(fixture.host.getConversationList().find(item => item.id === conv.id)).toBeUndefined();
    });
  });

  describe('renameConversation', () => {
    it('should rename conversation', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();

      await fixture.host.renameConversation(conv.id, 'New Title');

      const updated = await fixture.host.getConversationById(conv.id);
      expect(updated?.title).toBe('New Title');
    });

    it('should use default title if empty string provided', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();

      await fixture.host.renameConversation(conv.id, 'Before whitespace rename');
      await fixture.host.renameConversation(conv.id, '   ');

      const updated = await fixture.host.getConversationById(conv.id);
      expect(updated?.title.trim()).toBeTruthy();
      expect(updated?.title).toBe(updated?.title.trim());
      expect(updated?.title).not.toBe('Before whitespace rename');
    });

    it('notifies every open view after conversation list mutations', async () => {
      await fixture.plugin.onload();
      const firstView = {
        getTabManager: vi.fn().mockReturnValue(null),
        notifyConversationListChanged: vi.fn(),
      };
      const secondView = {
        getTabManager: vi.fn().mockReturnValue(null),
        notifyConversationListChanged: vi.fn(),
      };
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([
        fixture.createUnopenedView(firstView),
        fixture.createUnopenedView(secondView),
      ]);

      const conversation = await fixture.host.createConversation();
      const other = await fixture.host.createConversation();
      await fixture.host.renameConversation(conversation.id, 'Renamed');
      // Batch mutations refresh once regardless of how many sessions they change.
      const batch = [conversation.id, other.id];
      await fixture.host.conversationLifecycle.setPinned(batch, true);
      await expect(fixture.host.conversationLifecycle.archiveIf(batch, () => true)).resolves.toBe(2);
      await fixture.host.conversationLifecycle.restore(batch);
      await fixture.host.deleteConversation(conversation.id);

      expect(fixture.host.getConversationList().find(({ id }) => id === other.id)).toMatchObject({ isArchived: false });
      expect(firstView.notifyConversationListChanged).toHaveBeenCalledTimes(7);
      expect(secondView.notifyConversationListChanged).toHaveBeenCalledTimes(7);
    });

    it('keeps a committed Conversation when an open view projection fails', async () => {
      await fixture.plugin.onload();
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
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([
        fixture.createUnopenedView(failingView),
        fixture.createUnopenedView(healthyView),
      ]);

      const conversation = await fixture.host.createConversation({
        linkedContentPath: 'Projects/Plan.md',
      });

      const { messages: _messages, ...metadata } = conversation;
      expect(fixture.host.getConversationMetadata(conversation.id)).toEqual(metadata);
      expect(healthyView.notifyConversationListChanged).toHaveBeenCalledTimes(1);
    });
  });

  describe('setConversationArchived', () => {
    const archivedFlags = (mock: Mock) => mock.mock.calls.map(
      ([changes]) => changes.map((change: { isArchived: boolean }) => change.isArchived),
    );

    it('mirrors archive and restore onto the native Codex thread', async () => {
      await fixture.plugin.onload();
      const setSessionsArchived = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(codexProviderRegistration.workspace, 'initialize').mockResolvedValue({ sessionArchive: { setSessionsArchived } });
      const conversation = await fixture.createBoundConversation('codex', 'thread-1');

      await fixture.host.conversationLifecycle.setArchived(conversation.id, true);
      await fixture.host.conversationLifecycle.setArchived(conversation.id, true);
      await fixture.host.conversationLifecycle.setArchived(conversation.id, false);

      expect(setSessionsArchived.mock.calls).toEqual([
        [[{ conversation: expect.objectContaining({ sessionId: 'thread-1' }), isArchived: true }]],
        [[{ conversation: expect.objectContaining({ sessionId: 'thread-1' }), isArchived: false }]],
      ]);
    });

    it('mirrors bulk archive and restore in one native batch', async () => {
      await fixture.plugin.onload();
      const setSessionsArchived = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(codexProviderRegistration.workspace, 'initialize').mockResolvedValue({ sessionArchive: { setSessionsArchived } });
      const first = await fixture.createBoundConversation('codex', 'thread-1');
      const second = await fixture.createBoundConversation('codex', 'thread-2');

      await expect(fixture.host.conversationLifecycle.archiveIf([first.id, second.id], () => true)).resolves.toBe(2);
      await fixture.host.conversationLifecycle.restore([first.id, second.id]);

      expect(archivedFlags(setSessionsArchived)).toEqual([[true, true], [false, false]]);
    });

    it('applies native archive operations in local commit order', async () => {
      await fixture.plugin.onload();
      let releaseArchive!: () => void;
      const setSessionsArchived = vi.fn()
        .mockImplementationOnce(() => new Promise<void>((resolve) => { releaseArchive = resolve; }))
        .mockResolvedValue(undefined);
      vi.spyOn(codexProviderRegistration.workspace, 'initialize').mockResolvedValue({ sessionArchive: { setSessionsArchived } });
      const conversation = await fixture.createBoundConversation('codex', 'thread-1');

      const archive = fixture.host.conversationLifecycle.setArchived(conversation.id, true);
      await waitForCondition(() => setSessionsArchived.mock.calls.length === 1);
      const restore = fixture.host.conversationLifecycle.setArchived(conversation.id, false);
      await waitForCondition(() => fixture.host.getConversationMetadata(conversation.id)?.isArchived === false);
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(setSessionsArchived).toHaveBeenCalledTimes(1);
      releaseArchive();
      await Promise.all([archive, restore]);
      expect(archivedFlags(setSessionsArchived)).toEqual([[true], [false]]);
    });

    it('finishes admitted native archive work before disposing provider services', async () => {
      await fixture.plugin.onload();
      let releaseArchive!: () => void;
      const setSessionsArchived = vi.fn(() => new Promise<void>((resolve) => { releaseArchive = resolve; }));
      vi.spyOn(codexProviderRegistration.workspace, 'initialize').mockResolvedValue({ sessionArchive: { setSessionsArchived } });
      const disposeWorkspaces = vi.spyOn(ProviderWorkspaceRegistry, 'disposeInitialized');
      const conversation = await fixture.createBoundConversation('codex', 'thread-1');
      const archive = fixture.host.conversationLifecycle.setArchived(conversation.id, true);
      await waitForCondition(() => setSessionsArchived.mock.calls.length === 1);

      fixture.plugin.onunload();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(disposeWorkspaces).not.toHaveBeenCalled();

      releaseArchive();
      await Promise.all([archive, fixture.plugin['applicationShutdownPromise']]);
      expect(disposeWorkspaces).toHaveBeenCalledTimes(1);
      expect(Notice).not.toHaveBeenCalledWith(expect.stringContaining('could not archive or restore'));
    });

    it('keeps the local archive when the native archive fails', async () => {
      await fixture.plugin.onload();
      vi.spyOn(codexProviderRegistration.workspace, 'initialize').mockResolvedValue({
        sessionArchive: { setSessionsArchived: vi.fn().mockRejectedValue(new Error('codex unavailable')) },
      });
      const conversation = await fixture.createBoundConversation('codex', 'thread-1');

      await fixture.host.conversationLifecycle.setArchived(conversation.id, true);

      expect(fixture.host.getConversationMetadata(conversation.id)?.isArchived).toBe(true);
      expect(Notice).toHaveBeenCalledWith('Codex could not archive or restore its sessions: codex unavailable');
    });

    it('does not initialize providers without native session archive', async () => {
      await fixture.plugin.onload();
      const ensureInitialized = vi.spyOn(ProviderWorkspaceRegistry, 'ensureInitialized');
      const conversation = await fixture.createBoundConversation('claude', 'session-1');
      ensureInitialized.mockClear();

      await fixture.host.conversationLifecycle.setArchived(conversation.id, true);

      expect(fixture.host.getConversationMetadata(conversation.id)?.isArchived).toBe(true);
      expect(ensureInitialized).not.toHaveBeenCalled();
    });
  });

  function holdRefreshTimers(): void {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => { vi.useRealTimers(); });
  }

  describe('Linked content path events', () => {
    async function detachedLinkedContentSession() {
      fixture.app.vault.getAbstractFileByPath = vi.fn().mockReturnValue(null);
      const host = fixture.host;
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
      await fixture.plugin.onload();
      holdRefreshTimers();
      const linked = await detachedLinkedContentSession();
      const second = await detachedLinkedContentSession();
      const view = { notifyConversationListChanged: vi.fn() };
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([fixture.createUnopenedView(view)]);
      const listener = fixture.app.vault.on.mock.calls.find((call: unknown[]) => call[0] === 'create')![1];
      for (let index = 0; index < 20; index++) listener(Object.assign(new TFile(), { path: `note-${index}.md` }));
      expect(linked.handleCreated).toHaveBeenCalledTimes(20);
      expect(second.handleCreated).toHaveBeenCalledTimes(20);
      expect(view.notifyConversationListChanged).not.toHaveBeenCalled();
      await vi.runOnlyPendingTimersAsync();
      expect(view.notifyConversationListChanged).toHaveBeenCalledTimes(1);
    });

    it('registers Vault create, rename, and delete listeners', async () => {
      await fixture.plugin.onload();

      expect(fixture.app.vault.on).toHaveBeenCalledWith('create', expect.any(Function));
      expect(fixture.app.vault.on).toHaveBeenCalledWith('rename', expect.any(Function));
      expect(fixture.app.vault.on).toHaveBeenCalledWith('delete', expect.any(Function));
    });

    it('rewrites linked file and folder paths without changing activity timestamps', async () => {
      await fixture.plugin.onload();
      const fileConversation = await fixture.host.createConversation({
        linkedContentPath: 'Notes/Old.md',
      });
      const folderConversation = await fixture.host.createConversation({
        linkedContentPath: 'Projects/Old/Plan.md',
      });
      const fileUpdatedAt = fileConversation.lastActivityAt;
      const folderUpdatedAt = folderConversation.lastActivityAt;
      await fixture.host.setLinkedContentPinned('Notes/Old.md', true);
      await fixture.host.setLinkedContentPinned('Projects/Old/Plan.md', true);

      await fixture.plugin['vaultContentEvents'].handleRename(
        Object.assign(new TFile(), { path: 'Notes/New.md' }),
        'Notes/Old.md',
      );
      await fixture.plugin['vaultContentEvents'].handleRename(
        Object.assign(new TFolder(), { path: 'Projects/New' }),
        'Projects/Old',
      );

      expect(fixture.host.getConversationMetadata(fileConversation.id)).toMatchObject({
        linkedContentPath: 'Notes/New.md',
        lastActivityAt: fileUpdatedAt,
      });
      expect(fixture.host.getConversationMetadata(folderConversation.id)).toMatchObject({
        linkedContentPath: 'Projects/New/Plan.md',
        lastActivityAt: folderUpdatedAt,
      });
      expect(fixture.plugin.settings.pinnedLinkedContentPaths).toEqual([
        'Notes/New.md',
        'Projects/New/Plan.md',
      ]);
    });

    it.each(['queued', 'persisting'] as const)('applies a rename during %s creation once, preserving a later conversation at the reused path', async phase => {
      await fixture.plugin.onload();
      fixture.app.workspace.getActiveFile = vi.fn().mockReturnValue(null);
      fixture.app.vault.getAbstractFileByPath = vi.fn().mockReturnValue(null);
      const host = fixture.host;
      const { attachment } = host.sessionRuntimes.acquire(
        { conversationId: null, providerId: 'claude', draftModel: null },
        { reveal: () => undefined },
      );
      const model = attachment.runtime.model;
      await model.hydrate();
      const linked = model.linkedContentController;
      linked.selectExplicit('Notes/Old.md');
      const token = linked.beginSubmission();
      const persistence = fixture.storage.conversationPersistence;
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
      const renaming = fixture.plugin['vaultContentEvents'].handleRename(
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
      await fixture.plugin.onload();
      await fixture.host.setLinkedContentPinned('Notes/Plan.md', true);
      await fixture.host.setLinkedContentPinned('Projects/Archive/One.md', true);
      await fixture.host.setLinkedContentPinned('Projects/Archive/Two.md', true);

      await fixture.plugin['vaultContentEvents'].handleDelete(
        Object.assign(new TFile(), { path: 'Notes/Plan.md' }),
      );
      await fixture.plugin['vaultContentEvents'].handleDelete(
        Object.assign(new TFolder(), { path: 'Projects/Archive' }),
      );

      expect(fixture.plugin.settings.pinnedLinkedContentPaths).toEqual([]);
    });

    it('invalidates open history projections when unpinned targets disappear or reappear', async () => {
      await fixture.plugin.onload();
      holdRefreshTimers();
      const linked = await detachedLinkedContentSession();
      const view = {
        notifyConversationListChanged: vi.fn(),
      };
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([fixture.createUnopenedView(view)]);

      await fixture.plugin['vaultContentEvents'].handleDelete(
        Object.assign(new TFile(), { path: 'Notes/Unpinned.md' }),
      );

      expect(linked.handleDeleted).toHaveBeenCalledWith(
        'Notes/Unpinned.md',
        false,
      );
      await vi.runOnlyPendingTimersAsync();
      expect(view.notifyConversationListChanged).toHaveBeenCalledTimes(1);

      const createListener = fixture.app.vault.on.mock.calls.find(
        (call: unknown[]) => call[0] === 'create',
      )?.[1];
      expect(createListener).toEqual(expect.any(Function));
      createListener(Object.assign(new TFile(), { path: 'Notes/Unpinned.md' }));

      expect(linked.handleCreated).toHaveBeenCalledWith('Notes/Unpinned.md');
      await vi.runOnlyPendingTimersAsync();
      expect(view.notifyConversationListChanged).toHaveBeenCalledTimes(2);
    });

    it('refreshes a committed rename even when pinned-settings cleanup fails', async () => {
      await fixture.plugin.onload();
      holdRefreshTimers();
      const conversation = await fixture.host.createConversation({ linkedContentPath: 'Notes/Old.md' });
      const view = { handleLinkedContentRenamed: vi.fn(), notifyConversationListChanged: vi.fn() };
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([fixture.createUnopenedView(view)]);
      vi.spyOn(PinnedLinkedContentPathCoordinator.prototype, 'rewritePaths')
        .mockRejectedValueOnce(new Error('settings unavailable'));
      await expect(fixture.plugin['vaultContentEvents'].handleRename(Object.assign(new TFile(), { path: 'Notes/New.md' }), 'Notes/Old.md'))
        .rejects.toThrow('settings unavailable');
      expect(fixture.host.getConversationMetadata(conversation.id)?.linkedContentPath).toBe('Notes/New.md');
      await vi.runOnlyPendingTimersAsync();
      expect(view.notifyConversationListChanged).toHaveBeenCalledTimes(1);
    });

    it('invalidates deleted targets even when pinned-settings cleanup fails', async () => {
      await fixture.plugin.onload();
      holdRefreshTimers();
      const linked = await detachedLinkedContentSession();
      const view = {
        notifyConversationListChanged: vi.fn(),
      };
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([fixture.createUnopenedView(view)]);
      vi.spyOn(PinnedLinkedContentPathCoordinator.prototype, 'removePaths')
        .mockRejectedValueOnce(new Error('settings unavailable'));

      await expect(fixture.plugin['vaultContentEvents'].handleDelete(
        Object.assign(new TFile(), { path: 'Notes/Unpinned.md' }),
      )).rejects.toThrow('settings unavailable');

      expect(linked.handleDeleted).toHaveBeenCalledWith(
        'Notes/Unpinned.md',
        false,
      );
      await vi.runOnlyPendingTimersAsync();
      expect(view.notifyConversationListChanged).toHaveBeenCalledTimes(1);
    });
  });

  describe('updateConversation', () => {
    it('keeps Linked content creation-only and routes Vault renames explicitly', async () => {
      await fixture.plugin.onload();
      holdRefreshTimers();
      const notifyConversationListChanged = vi.fn();
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([fixture.createUnopenedView({
        notifyConversationListChanged,
      })]);

      const conv = await fixture.host.createConversation({
        linkedContentPath: 'Projects/Initial.md',
      });

      expect(fixture.host.getConversationList().find(({ id }) => id === conv.id)?.linkedContentPath)
        .toBe('Projects/Initial.md');
      notifyConversationListChanged.mockClear();

      await expect((fixture.host.updateConversation)(conv.id, {
        linkedContentPath: 'Projects/Updated.md',
      } as unknown as Parameters<ClaudianChatFeatureHost['updateConversation']>[1])).rejects.toThrow('immutable fields');

      await fixture.plugin['vaultContentEvents'].handleRename(
        Object.assign(new TFile(), { path: 'Projects/Updated.md' }), 'Projects/Initial.md',
      );
      await vi.runOnlyPendingTimersAsync();

      expect(fixture.host.getConversationList().find(({ id }) => id === conv.id)?.linkedContentPath)
        .toBe('Projects/Updated.md');
      expect(notifyConversationListChanged).toHaveBeenCalledTimes(1);

      notifyConversationListChanged.mockClear();
      await fixture.host.updateConversation(conv.id, {
        lastActivityAt: 1234,
        titleGenerationStatus: 'failed',
      });

      expect(fixture.host.getConversationList().find(({ id }) => id === conv.id)).toMatchObject({
        lastActivityAt: 1234,
        titleGenerationStatus: 'failed',
      });
      expect(notifyConversationListChanged).toHaveBeenCalledTimes(1);
    });

    it('should preserve image data in retained conversation history', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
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
      await fixture.host.updateConversation(conv.id, { messages }, { retainHistory: true });

      const updated = await fixture.host.getConversationById(conv.id);
      expect(updated?.messages).toEqual(messages);
      expect(updated?.messages[1].images?.[0].data).toBe('YmFzZTY0');
    });

    it('should update conversation sessionId', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();

      await fixture.host.updateConversation(conv.id, { sessionId: 'new-session-id' });

      const updated = await fixture.host.getConversationById(conv.id);
      expect(updated?.sessionId).toBe('new-session-id');
    });

    it('should preserve lastActivityAt for metadata-only updates', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      const originalLastActivityAt = conv.lastActivityAt;

      await fixture.host.updateConversation(conv.id, { title: 'Changed' });

      const updated = await fixture.host.getConversationById(conv.id);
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
      const files = fixture.installVaultFiles({ '.claudian/claudian-settings.json': JSON.stringify(settings) });
      vi.spyOn(SessionStorage.prototype, 'scan').mockImplementation(async (options) => {
        options?.onBatch?.(deviceMetadataRecords(...seeded));
        return { records: deviceMetadataRecords(...seeded), complete: true, invalidMetadataCount: 0 };
      });
      mockMetadataSources(...seeded);
      await fixture.plugin.onload();
      await fixture.plugin['sessionMetadata'].ensureAllLoaded();
      await new Promise(resolve => setImmediate(resolve));
      return files;
    }

    const archivedIds = (): string[] => fixture.host.getConversationList()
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
      fixture.app.workspace.getLeavesOfType.mockImplementation((type: string) => (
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
      const write = fixture.app.vault.adapter.write.getMockImplementation()!;
      let isFirstStaleWrite = true;
      fixture.app.vault.adapter.write.mockImplementation(async (path: string, content: string) => {
        if (path === stalePath && isFirstStaleWrite) {
          isFirstStaleWrite = false;
          await pinWriteGate;
        }
        return write(path, content);
      });

      const pin = fixture.host.conversationLifecycle.setPinned(['stale-session'], true);
      await fixture.host.mutateSettings((settings) => { settings.sessionAutoArchiveAfter = '7d'; });
      await new Promise(resolve => setImmediate(resolve));
      releasePinWrite();
      await pin;
      await new Promise(resolve => setImmediate(resolve));

      const stale = fixture.host.getConversationList().find(({ id }) => id === 'stale-session');
      expect(stale).toMatchObject({ isPinned: true });
      expect(stale?.isArchived).not.toBe(true);
      // The unheld stale session proves the scan ran.
      expect(archivedIds()).toEqual(['second-stale-session']);
      expect(JSON.parse(files.get(stalePath) ?? '{}')).toMatchObject({ isPinned: true });
    });

    it('leaves sessions alone while off and archives when the setting is enabled', async () => {
      await loadAllSessions({});
      expect(archivedIds()).toEqual([]);

      await fixture.host.mutateSettings((settings) => { settings.sessionAutoArchiveAfter = '7d'; });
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

      await fixture.host.mutateSettings((settings) => { settings.sessionAutoArchiveProjectSessions = true; });
      await new Promise(resolve => setImmediate(resolve));

      expect(archivedIds()).toEqual(['stale-session', 'second-stale-session']);
    });
  });
});

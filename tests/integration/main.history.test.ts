/** @vitest-environment jsdom */
import { deferred } from '@test/helpers/async';
import {
  type ClaudianPluginFixture,
  createPluginFixture,
  mockMetadataSources,
  waitForCondition,
} from '@test/helpers/ClaudianPluginFixture';
import { testClock } from '@test/helpers/testClock';
import { Notice } from 'obsidian';
import type { Mock } from 'vitest';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { TOOL_SUBAGENT } from '@/core/tools/toolNames';
import { type Conversation } from '@/core/types';
import { resolveComposerMentions } from '@/features/chat/composer/resolveComposerMentions';
import { ConversationTitleGeneration } from '@/features/chat/conversation/ConversationTitleGeneration';
import { SessionMessagingService } from '@/features/chat/session-messaging/SessionMessagingService';
import { SessionRuntimePool } from '@/features/chat/sessions/SessionRuntimePool';
import ClaudianPlugin from '@/main';
import * as sdkSession from '@/providers/claude/history/ClaudeHistoryStore';

vi.mock('fs');

describe('ClaudianPlugin', () => {
  let fixture: ClaudianPluginFixture;

  beforeEach(() => {
    fixture = createPluginFixture(ClaudianPlugin);
    return fixture.dispose;
  });

  describe('history retention after reads', () => {
    async function setupHistoryReads() {
      await fixture.plugin.onload();
      const host = fixture.host;
      const repository = fixture.repository;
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
            result = (await resolveComposerMentions(host, `@[session](claudian-session:${id})`, new AbortController().signal)).context.sessionReferences![0].id;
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

        await expect(resolveComposerMentions(host, `Use @[Old](claudian-session:${target.id})`, signal)).resolves.toEqual({
          text: `Use @"${target.title}"`,
          context: { sessionReferences: [{ id: target.id, title: target.title, providerId: 'codex', updatedAt: new Date(at).toISOString() }] },
        });
        await expect(resolveComposerMentions(host, '@[Gone](claudian-session:history-missing)', signal))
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
      const history = await setupHistoryReads();
      const pool = history.host.sessionRuntimes;
      if (!(pool instanceof SessionRuntimePool)) throw new Error('Expected the composed session runtime pool');
      const id = history.ids[0];
      const runtime = pool.ensure({ conversationId: id, providerId: 'codex', draftModel: null });
      const model = await runtime.ensureModel();
      const started = deferred<void>();
      const finish = deferred<void>();
      const released = deferred<boolean>();
      const release = history.repository.releaseHistory.bind(history.repository);
      vi.spyOn(history.repository, 'releaseHistory').mockImplementationOnce(async (conversationId, eligible) => {
        started.resolve();
        await finish.promise;
        const result = await release(conversationId, eligible);
        released.resolve(result);
        return result;
      });
      return { ...history, pool, id, runtime, model, started, finish, released };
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
      const view = fixture.createUnopenedView({ notifyConversationListChanged: vi.fn(), notifySessionStatusChanged: vi.fn() });
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([view]);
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
      const write = fixture.app.vault.adapter.write as Mock;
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

  describe('Multi-session message loading', () => {
    it('should preserve previousProviderSessionIds through conversation updates', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      await fixture.host.updateConversation(conv.id, {
        providerState: {
          providerSessionId: 'session-B',
          previousProviderSessionIds: ['session-A'],
        },
      });

      const updated = await fixture.host.getConversationById(conv.id);
      expect((updated?.providerState)?.previousProviderSessionIds).toEqual(['session-A']);
      expect((updated?.providerState)?.providerSessionId).toBe('session-B');

      // Further update should preserve previousProviderSessionIds
      await fixture.host.updateConversation(conv.id, {
        title: 'Updated Title',
      });

      const afterTitleUpdate = await fixture.host.getConversationById(conv.id);
      expect((afterTitleUpdate?.providerState)?.previousProviderSessionIds).toEqual(['session-A']);
    });

    it('should handle empty previousProviderSessionIds array', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      await fixture.host.updateConversation(conv.id, {
        providerState: {
          providerSessionId: 'session-A',
          previousProviderSessionIds: [],
        },
      });

      const updated = await fixture.host.getConversationById(conv.id);
      expect((updated?.providerState)?.previousProviderSessionIds).toEqual([]);
    });
  });

  describe('loadSdkMessagesForConversation - fork branch', () => {
    it('should repair blank image data from Claude SDK history during hydration', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      await fixture.host.updateConversation(conv.id, {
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
      await fixture.host.updateConversation(conv.id, {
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

      const loaded = await fixture.host.getConversationById(conv.id);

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
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      await fixture.host.updateConversation(conv.id, {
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
      const loaded = await fixture.host.getConversationById(conv.id);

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
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      await fixture.host.updateConversation(conv.id, {
        providerState: {
          forkSource: { sessionId: 'source-session', resumeAt: 'asst-uuid' },
          providerSessionId: 'own-session-id',
        },
      });

      const loadSpy = vi.spyOn(sdkSession, 'loadSDKSessionMessages').mockResolvedValue({
        messages: [],
        skippedLines: 0,
      });

      await fixture.host.getConversationById(conv.id);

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
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      await fixture.host.updateConversation(conv.id, {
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
      await fixture.host.updateConversation(conv.id, {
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

      const loaded = await fixture.host.getConversationById(conv.id);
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
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      await fixture.host.updateConversation(conv.id, {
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
      await fixture.host.updateConversation(conv.id, {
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

      const loaded = await fixture.host.getConversationById(conv.id);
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
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      await fixture.host.updateConversation(conv.id, {
        messages: [],
      }, { retainHistory: true });
      await fixture.host.updateConversation(conv.id, {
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

      const loaded = await fixture.host.getConversationById(conv.id);
      const taskTool = loaded?.messages[0].toolCalls?.find(tc => tc.id === 'task-merge-2');

      expect(taskTool?.status).toBe('completed');
      expect(taskTool?.result).toBe('Recovered final result with full details');
      expect(taskTool?.subagent?.result).toBe('Recovered final result with full details');

      loadSpy.mockRestore();
    });

    it('drops stale asyncStatus from cached sync subagents during recovery', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      await fixture.host.updateConversation(conv.id, {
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
      await fixture.host.updateConversation(conv.id, {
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

      const loaded = await fixture.host.getConversationById(conv.id);
      const taskTool = loaded?.messages[0].toolCalls?.find(tc => tc.id === 'task-sync-1');

      expect(taskTool?.subagent?.mode).toBe('sync');
      expect(taskTool?.subagent?.asyncStatus).toBeUndefined();

      loadSpy.mockRestore();
    });

    it('prefers terminal SDK async status over stale cached running state', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      await fixture.host.updateConversation(conv.id, {
        messages: [],
      }, { retainHistory: true });
      await fixture.host.updateConversation(conv.id, {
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

      const loaded = await fixture.host.getConversationById(conv.id);
      const taskTool = loaded?.messages[0].toolCalls?.find(tc => tc.id === 'task-async-sdk-terminal');

      expect(taskTool?.status).toBe('completed');
      expect(taskTool?.result).toBe('Full SDK final result');
      expect(taskTool?.subagent?.status).toBe('completed');
      expect(taskTool?.subagent?.asyncStatus).toBe('completed');
      expect(taskTool?.subagent?.result).toBe('Full SDK final result');

      loadSpy.mockRestore();
    });

    it('prefers cached terminal async status over SDK launch-only running state', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      await fixture.host.updateConversation(conv.id, {
        messages: [],
      }, { retainHistory: true });
      await fixture.host.updateConversation(conv.id, {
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

      const loaded = await fixture.host.getConversationById(conv.id);
      const taskTool = loaded?.messages[0].toolCalls?.find(tc => tc.id === 'task-async-cache-terminal');

      expect(taskTool?.status).toBe('completed');
      expect(taskTool?.result).toBe('Recovered final result');
      expect(taskTool?.subagent?.status).toBe('completed');
      expect(taskTool?.subagent?.asyncStatus).toBe('completed');
      expect(taskTool?.subagent?.result).toBe('Recovered final result');

      loadSpy.mockRestore();
    });

    it('restores async subagent data and mode when Agent tool exists but async block is missing', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      await fixture.host.updateConversation(conv.id, {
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
      await fixture.host.updateConversation(conv.id, {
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

      const loaded = await fixture.host.getConversationById(conv.id);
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
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      await fixture.host.updateConversation(conv.id, {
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
      await fixture.host.updateConversation(conv.id, {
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

      const loaded = await fixture.host.getConversationById(conv.id);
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
      await fixture.plugin.onload();

      const conv = await fixture.host.createConversation();
      await fixture.host.updateConversation(conv.id, {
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
      await fixture.host.updateConversation(conv.id, {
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

      const loaded = await fixture.host.getConversationById(conv.id);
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
});

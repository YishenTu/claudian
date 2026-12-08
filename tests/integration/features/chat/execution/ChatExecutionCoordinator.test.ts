import { deferred } from '@test/helpers/async';
import type { FakeRun } from '@test/helpers/ChatExecutionHarness';
import { beginExecution, createHarness, createSubmission, FakeSession, requestedScope } from '@test/helpers/ChatExecutionHarness';
import { approvalDecisionOptions } from '@test/helpers/features/chat/approvalDecisionOptions';
import { testDate } from '@test/helpers/testClock';
import type { Mock, MockedFunction } from 'vitest';

import { ConversationExecutionBindings } from '@/app/conversations/ConversationExecutionBindings';
import type { ConversationRecordFence } from '@/app/conversations/ConversationRecordFence';
import { type ProviderExecutionEvent, type ProviderSessionSnapshot, type ProviderSessionToolPort } from '@/core/execution';
import type { ChatMessage, Conversation } from '@/core/types';
import { ChatExecutionInteractionStaleError, ChatExecutionPreHandoffError } from '@/features/chat/execution/ChatExecutionCoordinator';
import { t } from '@/i18n/i18n';

const IDLE_MS = 30 * 60_000;

afterEach(() => vi.useRealTimers());

const listArgs = { includeProviders: false, limit: 50 };

describe('ChatExecutionCoordinator', () => {
  function createSessionToolHarness() {
    const bindings: { port: ProviderSessionToolPort; dispose: Mock }[] = [];
    const bindSessionTools = vi.fn((_conversationId: string) => {
      const controller = new AbortController();
      const port: ProviderSessionToolPort = {
        list: async () => { controller.signal.throwIfAborted(); return { sessions: [] }; },
        send: async () => {
          controller.signal.throwIfAborted();
          return { sessionId: 'recipient', title: 'Review', provider: 'codex', status: 'queued' };
        },
        read: vi.fn(),
      };
      const binding = { port, dispose: vi.fn(() => controller.abort(new Error('Binding revoked'))) };
      bindings.push(binding);
      return binding;
    });
    return { ...createHarness({ bindSessionTools }), bindSessionTools, bindings };
  }

  it.each(['bind', 'invalidation', 'dispose'] as const)(
    'revokes session tools before provider teardown on %s', async mode => {
      const harness = createSessionToolHarness();
      await harness.coordinator.bindConversation({ conversationId: 'caller', providerId: 'claude' });
      expect(harness.bindSessionTools).not.toHaveBeenCalled();
      await harness.coordinator.prepare();
      await harness.coordinator.prepare();
      const backend = harness.backends.get('claude')!;
      const port = backend.configs[0].sessionTools!;
      expect(harness.bindSessionTools).toHaveBeenCalledTimes(1);
      expect(harness.bindSessionTools).toHaveBeenCalledWith('caller');
      expect(port).toBe(harness.bindings[0].port);
      await expect(port.list(listArgs, new AbortController().signal)).resolves.toEqual({ sessions: [] });
      const teardown = deferred<void>();
      const dispose = vi.spyOn(backend.sessions[0], 'dispose').mockImplementationOnce(async () => {
        await expect(port.list(listArgs, new AbortController().signal)).rejects.toThrow('Binding revoked');
        await teardown.promise;
      });
      const release = mode === 'bind' ? harness.coordinator.bindConversation(null)
        : mode === 'invalidation' ? harness.registry.runTransition(['claude'], async () => undefined)
          : harness.coordinator.dispose();
      try {
        for (let attempt = 0; attempt < 20 && !dispose.mock.calls.length; attempt++) await Promise.resolve();
        expect(dispose).toHaveBeenCalledTimes(1);
        await expect(port.list(listArgs, new AbortController().signal)).rejects.toThrow('Binding revoked');
        await expect(port.send({ text: 'late' }, new AbortController().signal)).rejects.toThrow('Binding revoked');
      } finally {
        teardown.resolve();
        await release;
        await harness.coordinator.dispose();
        await harness.registry.dispose();
      }
      expect(harness.bindings[0].dispose).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['acquire', 'persistence'] as const)('revokes session tools if preparation fails during %s', async phase => {
    const harness = createSessionToolHarness();
    const failure = new Error('Preparation failed');
    if (phase === 'acquire') {
      vi.spyOn(harness.backends.get('claude')!, 'createSession').mockImplementationOnce(() => { throw failure; });
    } else {
      harness.repository.persistExecutionSnapshot.mockRejectedValueOnce(failure);
    }
    await harness.coordinator.bindConversation({ conversationId: 'caller', providerId: 'claude' });
    await expect(harness.coordinator.prepare()).rejects.toBe(failure);
    expect(harness.bindings).toHaveLength(1);
    await expect(harness.bindings[0].port.list(listArgs, new AbortController().signal)).rejects.toThrow('Binding revoked');
    await harness.coordinator.dispose();
    await harness.registry.dispose();
    expect(harness.bindings[0].dispose).toHaveBeenCalledTimes(1);
  });

  it('requires a current picker response and records the selected retry without executing a turn', async () => {
    const harness = createHarness();
    await harness.coordinator.bindConversation({ conversationId: 'review', providerId: 'codex' });
    await harness.coordinator.prepare();
    const session = harness.backends.get('codex')!.sessions[0];
    const approve = vi.fn(async () => true);
    const action = { kind: 'command' as const, subject: 'Run command', location: '/vault' };
    Object.assign(session, { getReviewDenials: () => [{ value: 'review-id', label: 'Run command (/vault)', description: 'Reason', action, approve }] });
    harness.interactionPort.requestApproval.mockResolvedValueOnce({ interactionId: 'stale', value: 'review-id' });
    expect(await harness.coordinator.approveRecentDenial()).toBe('dismissed');
    expect(approve).not.toHaveBeenCalled();
    harness.interactionPort.requestApproval.mockImplementationOnce(async request => {
      expect(request.decisionOptions).toEqual([{ value: 'review-id', label: 'Run command (/vault)', description: 'Reason', action }]);
      return { interactionId: request.interactionId, value: 'review-id' };
    });
    expect(await harness.coordinator.approveRecentDenial()).toBe('approved');
    expect(approve).toHaveBeenCalledTimes(1);
    expect(harness.requestedEvents).toEqual([]);
    await harness.coordinator.dispose();
  });

  it.each(['claude', 'codex'] as const)(
    'validates %s events without serializing resume history after an equivalent rebind',
    async (providerId) => {
      const harness = createHarness();
      const serializeHistory = vi.fn(() => ({ result: 'x'.repeat(1024 * 1024) }));
      const makeBinding = () => ({
        conversationId: 'conversation-1',
        providerId,
        resumeSeed: {
          providerSessionId: 'native-session',
          providerState: { history: { toJSON: serializeHistory } },
        },
      });
      await harness.coordinator.bindConversation(makeBinding());
      await harness.coordinator.prepare();
      await harness.coordinator.bindConversation(makeBinding());
      serializeHistory.mockClear();

      const backend = harness.backends.get(providerId)!;
      const session = backend.sessions[0];
      const execute = session.execute.bind(session);
      vi.spyOn(session, 'execute').mockImplementationOnce((request) => {
        const run = execute(request) as FakeRun;
        for (let sequence = 1; sequence <= 20; sequence++) {
          run.events.push({
            type: 'text_delta', scope: requestedScope(session, run, sequence), text: `${sequence}`,
          });
        }
        run.events.push({
          type: 'turn_completed', scope: requestedScope(session, run, 21), reason: 'completed',
        });
        run.events.end();
        return run;
      });
      session.emit({
        type: 'session_error', category: 'provider', message: 'background failure', recoverable: true,
        scope: { kind: 'session', sessionInstanceId: session.sessionInstanceId, sequence: 1 },
      });
      expect(harness.sessionEvents).toHaveLength(1);
      expect(harness.coordinator.isEventContextCurrent(harness.sessionEventContexts[0])).toBe(true);

      await expect(harness.coordinator.execute(createSubmission())).resolves.toMatchObject({
        status: 'completed',
      });
      expect(harness.requestedEvents.filter(event => event.type === 'text_delta').map(event => event.text))
        .toEqual(Array.from({ length: 20 }, (_, index) => `${index + 1}`));
      expect(backend.sessions).toHaveLength(1);
      expect(serializeHistory).not.toHaveBeenCalled();
      await harness.coordinator.dispose();
    },
  );

  it.each([
    { providerSessionId: 'replacement-session' },
    { resumeCheckpoint: 'earlier-message' },
    { providerState: { leafId: 'replacement-leaf' } },
  ])('replaces the session when resume configuration changes to %j', async (changedSeed) => {
    const harness = createHarness();
    const { session, run, resultPromise } = await beginExecution(harness);
    const resumeSeed = {
      providerSessionId: 'native-session',
      providerState: { leafId: 'leaf-1' },
      ...changedSeed,
    };
    await harness.coordinator.bindConversation({
      conversationId: 'conversation-1', providerId: 'claude', resumeSeed,
    });
    run.events.push({ type: 'text_delta', scope: requestedScope(session, run, 1), text: 'late' });
    await expect(resultPromise).resolves.toMatchObject({ status: 'invalidated' });
    expect(harness.requestedEvents).toHaveLength(0);
    expect(session.disposeCalls).toBe(1);
    await harness.coordinator.prepare();
    expect(harness.backends.get('claude')!.configs[1].resumeSeed).toEqual(resumeSeed);
    await harness.coordinator.dispose();
  });

  describe('idle session release', () => {
    beforeEach(() => vi.useFakeTimers());

    it('releases an idle session after 30 minutes and resumes it on the next turn', async () => {
      const harness = createHarness({ idleReleaseMs: IDLE_MS });
      const resumeSeed = { providerSessionId: 'native-session' };
      await harness.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude', resumeSeed });
      await harness.coordinator.prepare();
      const backend = harness.backends.get('claude')!;
      const session = backend.sessions[0];

      await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
      expect(session.disposeCalls).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(session.disposeCalls).toBe(1);
      expect(harness.coordinator.state).toBe('absent');
      expect(harness.repository.releaseExecutionBinding).toHaveBeenCalledTimes(1);

      await harness.coordinator.prepare();
      expect(backend.sessions).toHaveLength(2);
      expect(backend.configs[1].resumeSeed).toEqual(resumeSeed);
      await harness.coordinator.dispose();
      await harness.registry.dispose();
    });

    it('retries idle release after a snapshot persistence failure', async () => {
      const onError = vi.fn();
      const harness = createHarness({ idleReleaseMs: IDLE_MS, onError });
      await harness.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
      await harness.coordinator.prepare();
      const session = harness.backends.get('claude')!.sessions[0];
      session.snapshot = { ...session.snapshot, revision: 1 };
      const error = new Error('Storage unavailable');
      harness.repository.persistExecutionSnapshot.mockRejectedValueOnce(error);

      await vi.advanceTimersByTimeAsync(IDLE_MS);
      expect(onError).toHaveBeenCalledWith(error);
      expect(session.disposeCalls).toBe(0);
      expect(harness.repository.releaseExecutionBinding).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
      expect(session.disposeCalls).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(session.disposeCalls).toBe(1);
      expect(harness.repository.persistExecutionSnapshot).toHaveBeenLastCalledWith(
        'conversation-1', expect.any(String), expect.any(Number), session.snapshot,
      );
      expect(harness.repository.releaseExecutionBinding).toHaveBeenCalledTimes(1);
      await harness.coordinator.dispose();
      await harness.registry.dispose();
    });

    it('honors a new idle period when background activity finishes during expiry persistence', async () => {
      const onIdleRelease = vi.fn();
      const harness = createHarness({ idleReleaseMs: IDLE_MS, onIdleRelease });
      await harness.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
      await harness.coordinator.prepare();
      const session = harness.backends.get('claude')!.sessions[0];
      session.snapshot = { ...session.snapshot, revision: 1 };
      const persistence = deferred<boolean>();
      harness.repository.persistExecutionSnapshot.mockReturnValueOnce(persistence.promise);

      await vi.advanceTimersByTimeAsync(IDLE_MS);
      expect(harness.repository.persistExecutionSnapshot).toHaveBeenCalledTimes(2);
      const scope = { kind: 'background' as const, sessionInstanceId: session.sessionInstanceId, turnId: 'background', sequence: 1 };
      session.emit({ type: 'background_turn_started', scope });
      session.emit({ type: 'background_turn_completed', scope: { ...scope, sequence: 2 }, reason: 'completed' });
      await vi.advanceTimersByTimeAsync(0);
      // Let part of the new idle period elapse before the old expiry save finishes.
      await vi.advanceTimersByTimeAsync(IDLE_MS / 2);
      persistence.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(session.disposeCalls).toBe(0);
      expect(onIdleRelease).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(IDLE_MS / 2 - 1);
      expect(session.disposeCalls).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(session.disposeCalls).toBe(1);
      expect(onIdleRelease).toHaveBeenCalledTimes(1);
      await harness.coordinator.dispose();
      await harness.registry.dispose();
    });

    it.each([false, true])('restarts the idle period after each turn (retained steer: %s)', async retainSteer => {
      const harness = createHarness({ idleReleaseMs: IDLE_MS });
      const { session, run, resultPromise } = await beginExecution(harness);
      if (retainSteer) {
        vi.spyOn(session, 'steer').mockResolvedValueOnce(true);
        await harness.coordinator.steer(createSubmission({ submissionId: 'retained-input' }));
      }
      expect(!!harness.coordinator.getSteerSubmission('retained-input')).toBe(retainSteer);
      await vi.advanceTimersByTimeAsync(IDLE_MS + 1);
      expect(session.disposeCalls).toBe(0);
      run.events.push({ type: 'turn_started', scope: requestedScope(session, run, 1), accepted: true });
      run.events.push({ type: 'turn_completed', scope: requestedScope(session, run, 2), reason: 'completed' });
      run.events.end();
      await expect(resultPromise).resolves.toMatchObject({ status: 'completed' });

      await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
      expect(session.disposeCalls).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(session.disposeCalls).toBe(1);
      expect(harness.coordinator.getSteerSubmission('retained-input')).toBeUndefined();
      await harness.coordinator.dispose();
      await harness.registry.dispose();
    });

    it.each([
      { name: 'running children', method: 'hasBackgroundWork', busy: true },
      { name: 'native work that does not make the conversation busy', method: 'blocksIdleRelease', busy: false },
    ])('keeps a session with $name alive past the idle period', async ({ method, busy }) => {
      const harness = createHarness({ idleReleaseMs: IDLE_MS });
      await harness.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'codex' });
      await harness.coordinator.prepare();
      const session = harness.backends.get('codex')!.sessions[0];
      const working = vi.fn(() => true);
      Object.assign(session, { [method]: working });

      await vi.advanceTimersByTimeAsync(IDLE_MS);
      expect(session.disposeCalls).toBe(0);
      expect(harness.coordinator.hasBackgroundWork).toBe(busy);
      working.mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(IDLE_MS);
      expect(session.disposeCalls).toBe(1);
      await harness.coordinator.dispose();
      await harness.registry.dispose();
    });

    it('restarts the idle period when the session reports its background tasks changed', async () => {
      const harness = createHarness({ idleReleaseMs: IDLE_MS });
      await harness.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'codex' });
      await harness.coordinator.prepare();
      const session = harness.backends.get('codex')!.sessions[0];
      const working = vi.fn(() => true);
      Object.assign(session, { blocksIdleRelease: working });
      await vi.advanceTimersByTimeAsync(IDLE_MS);

      // The last task ends just before the deadline; the provider's own follow-up may still be on its way.
      await vi.advanceTimersByTimeAsync(IDLE_MS - 1_000);
      working.mockReturnValue(false);
      session.emit({ type: 'background_tasks_changed', scope: { kind: 'session', sessionInstanceId: session.sessionInstanceId, sequence: 1 } });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(session.disposeCalls).toBe(0);
      await vi.advanceTimersByTimeAsync(IDLE_MS);
      expect(session.disposeCalls).toBe(1);
      await harness.coordinator.dispose();
      await harness.registry.dispose();
    });

    it('keeps a session alive while its owner is busy and reports the eventual release', async () => {
      let ownerIdle = false;
      const onIdleRelease = vi.fn();
      const harness = createHarness({ idleReleaseMs: IDLE_MS, isOwnerIdle: () => ownerIdle, onIdleRelease });
      await harness.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
      await harness.coordinator.prepare();
      const session = harness.backends.get('claude')!.sessions[0];

      await vi.advanceTimersByTimeAsync(IDLE_MS);
      expect(session.disposeCalls).toBe(0);
      expect(onIdleRelease).not.toHaveBeenCalled();
      ownerIdle = true;
      await vi.advanceTimersByTimeAsync(IDLE_MS);
      expect(session.disposeCalls).toBe(1);
      expect(onIdleRelease).toHaveBeenCalledTimes(1);
      await harness.coordinator.dispose();
      await harness.registry.dispose();
    });

    it('keeps a session alive until pending background event persistence settles', async () => {
      const eventWork = deferred<void>();
      const harness = createHarness({
        idleReleaseMs: IDLE_MS,
        onSessionEvent: event => event.type === 'background_turn_completed' ? eventWork.promise : undefined,
      });
      await harness.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
      await harness.coordinator.prepare();
      const session = harness.backends.get('claude')!.sessions[0];
      const scope = { kind: 'background' as const, sessionInstanceId: session.sessionInstanceId, turnId: 'background', sequence: 1 };
      session.emit({ type: 'background_turn_started', scope });
      session.emit({ type: 'background_turn_completed', scope: { ...scope, sequence: 2 }, reason: 'completed' });

      await vi.advanceTimersByTimeAsync(IDLE_MS);
      expect(session.disposeCalls).toBe(0);
      eventWork.resolve();
      await vi.advanceTimersByTimeAsync(IDLE_MS);
      expect(session.disposeCalls).toBe(1);
      await harness.coordinator.dispose();
      await harness.registry.dispose();
    });
  });

  it('exposes commands only for the current conversation and provider binding', async () => {
    const harness = createHarness();
    await harness.coordinator.bindConversation({ conversationId: 'one', providerId: 'claude' });
    await harness.coordinator.prepare();
    const session = harness.backends.get('claude')!.sessions[0];
    session.commands = [{ id: 'review', name: 'review', description: '', content: '' }];
    expect(harness.coordinator.getCommandSnapshot('one', 'claude')).toEqual(session.commands);
    expect(harness.coordinator.getCommandSnapshot('two', 'claude')).toBeUndefined();
    expect(harness.coordinator.getCommandSnapshot('one', 'codex')).toBeUndefined();
    await harness.coordinator.bindConversation({ conversationId: 'two', providerId: 'claude' });
    expect(harness.coordinator.getCommandSnapshot('two', 'claude')).toBeUndefined();
    await harness.coordinator.dispose();
  });

  it('exposes background tasks only through the current binding and announces binding changes that alter them', async () => {
    const changed = vi.fn();
    const harness = createHarness({ onBackgroundTasksChanged: changed });
    await harness.coordinator.bindConversation({ conversationId: 'one', providerId: 'claude' });
    await harness.coordinator.prepare();
    const session = harness.backends.get('claude')!.sessions[0];
    // Binding a session that runs nothing changes nothing presented.
    expect(changed).not.toHaveBeenCalled();
    const task = { id: 'shell', kind: 'shell' as const, description: 'npm run dev', since: testDate().getTime() };
    session.backgroundTasks = [task];
    expect(harness.coordinator.getBackgroundTasks()).toEqual([task]);
    await harness.coordinator.stopBackgroundTask('shell');
    expect(session.stoppedTasks).toEqual(['shell']);

    // A new chat in the same tab releases the session while its task still runs.
    await harness.coordinator.bindConversation(null);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(harness.coordinator.getBackgroundTasks()).toEqual([]);
    await expect(harness.coordinator.stopBackgroundTask('shell')).rejects.toThrow();
    expect(session.stoppedTasks).toEqual(['shell']);

    // Binding a session whose process already runs tasks shows them without waiting for a change.
    harness.backends.get('claude')!.runningTasks = [task];
    await harness.coordinator.bindConversation({ conversationId: 'two', providerId: 'claude' });
    await harness.coordinator.prepare();
    expect(changed).toHaveBeenCalledTimes(2);
    expect(harness.coordinator.getBackgroundTasks()).toEqual([task]);
    await harness.coordinator.dispose();
  });

  it('binds cold and acquires a persistent execution session only on prepare or execute', async () => {
    const harness = createHarness();

    await harness.coordinator.bindConversation({
      conversationId: 'conversation-1',
      providerId: 'claude',
      resumeSeed: { providerSessionId: 'native-session' },
    });

    expect(harness.backends.get('claude')!.sessions).toHaveLength(0);

    await harness.coordinator.prepare();

    const backend = harness.backends.get('claude')!;
    expect(backend.sessions).toHaveLength(1);
    expect(backend.configs[0]).toMatchObject({
      lifecycle: 'persistent',
      nativePersistence: 'enabled',
      resumeSeed: { providerSessionId: 'native-session' },
      workingDirectory: '/vault',
    });
    expect(harness.repository.registerExecutionBinding).toHaveBeenCalledWith(
      'conversation-1',
      'local-1',
      0,
    );
  });

  it('normalizes synchronous session event handler rejections to errors', async () => {
    const onError = vi.fn();
    const harness = createHarness({
      onError,
      onSessionEvent: () => {
        throw 'session event callback failed';
      },
    });
    await harness.coordinator.bindConversation({
      conversationId: 'conversation-1',
      providerId: 'claude',
    });
    await harness.coordinator.prepare();
    const session = harness.backends.get('claude')!.sessions[0];

    session.emit({
      type: 'session_error',
      category: 'provider',
      message: 'Provider event',
      recoverable: true,
      scope: {
        kind: 'session',
        sessionInstanceId: session.sessionInstanceId,
        sequence: 1,
      },
    });
    for (let attempt = 0; attempt < 20 && onError.mock.calls.length === 0; attempt += 1) {
      await Promise.resolve();
    }

    expect(onError).toHaveBeenCalledWith(expect.any(Error));
    expect((onError.mock.calls[0][0] as Error).message)
      .toBe('session event callback failed');

    await harness.coordinator.dispose();
    await harness.registry.dispose();
  });

  it('builds a neutral request and attaches native message IDs', async () => {
    const harness = createHarness();
    const image = {
      id: 'image-1',
      name: 'image.png',
      mediaType: 'image/png' as const,
      data: 'aGVsbG8=',
      size: 5,
      source: 'paste' as const,
    };
    const userMessage: ChatMessage = {
      id: 'user-1',
      role: 'user' as const,
      content: 'canonical input',
      timestamp: 123,
    };
    const assistantMessage: ChatMessage = {
      id: 'assistant-1',
      role: 'assistant' as const,
      content: '',
      timestamp: 124,
    };
    const submission = createSubmission({
      configuration: {
        systemInstructions: { kind: 'explicit', purpose: 'title', instructions: 'Answer tersely.' },
      },
      images: [image],
      messages: { user: userMessage, assistant: assistantMessage },
    });
    const { session, run, resultPromise } = await beginExecution(harness, submission);
    expect(session.requests[0]).toMatchObject({
      input: [
        { type: 'text', text: 'canonical input' },
        { type: 'image', image },
      ],
      context: submission.context,
      conversationHistory: [],
      configuration: submission.configuration,
      toolPolicy: submission.toolPolicy,
    });
    expect(session.requests[0].signal).toBeInstanceOf(AbortSignal);

    run.events.push({
      type: 'turn_started',
      scope: requestedScope(session, run, 1),
      accepted: true,
      nativeUserMessageId: 'native-user',
    });
    run.events.push({
      type: 'turn_completed',
      scope: requestedScope(session, run, 2),
      reason: 'completed',
      nativeAssistantId: 'native-assistant',
    });
    run.events.end();

    await expect(resultPromise).resolves.toMatchObject({
      status: 'completed',
      accepted: true,
      nativeUserMessageId: 'native-user',
      nativeAssistantMessageId: 'native-assistant',
    });
    expect(userMessage.userMessageId).toBe('native-user');
    expect(assistantMessage.assistantMessageId).toBe('native-assistant');
  });

  it('attaches late native user and assistant identities without reloading history', async () => {
    const harness = createHarness();
    const user: ChatMessage = { id: 'user', role: 'user', content: 'Hello', timestamp: 1 };
    const assistant: ChatMessage = { id: 'assistant', role: 'assistant', content: '', timestamp: 2 };
    const { session, run, resultPromise } = await beginExecution(
      harness, createSubmission({ messages: { user, assistant } }),
    );
    run.events.push({ type: 'turn_started', scope: requestedScope(session, run, 1), accepted: true });
    run.events.push({
      type: 'assistant_message_started', scope: requestedScope(session, run, 2),
      nativeAssistantId: 'msg_item',
    });
    run.events.push({
      type: 'turn_completed', scope: requestedScope(session, run, 3), reason: 'completed',
      nativeAssistantId: 'turn-checkpoint', nativeCheckpointId: 'turn-checkpoint',
      nativeUserMessageId: 'late-native-user',
    });
    run.events.end();

    await expect(resultPromise).resolves.toMatchObject({
      status: 'completed', nativeAssistantMessageId: 'turn-checkpoint',
    });
    expect(assistant.assistantMessageId).toBe('turn-checkpoint');
    expect(user.userMessageId).toBe('late-native-user');
  });

  it('keeps the submitted pair bound to its own identities across a steer boundary', async () => {
    const harness = createHarness();
    const user: ChatMessage = { id: 'user', role: 'user', content: 'Hello', timestamp: 1 };
    const assistant: ChatMessage = { id: 'assistant', role: 'assistant', content: '', timestamp: 2 };
    const { session, run, resultPromise } = await beginExecution(
      harness, createSubmission({ messages: { user, assistant } }),
    );
    run.events.push({
      type: 'turn_started', scope: requestedScope(session, run, 1), accepted: true,
      nativeUserMessageId: 'native-user',
    });
    run.events.push({
      type: 'user_message_started', scope: requestedScope(session, run, 2),
      nativeUserMessageId: 'native-user',
    });
    run.events.push({
      type: 'assistant_message_started', scope: requestedScope(session, run, 3),
      nativeAssistantId: 'native-assistant',
    });
    run.events.push({
      type: 'user_message_started', scope: requestedScope(session, run, 4),
      content: 'Steer', nativeUserMessageId: 'steer-user',
    });
    run.events.push({
      type: 'assistant_message_started', scope: requestedScope(session, run, 5),
      nativeAssistantId: 'steer-assistant',
    });
    run.events.push({
      type: 'turn_completed', scope: requestedScope(session, run, 6), reason: 'completed',
      nativeAssistantId: 'steer-assistant', nativeUserMessageId: 'steer-user',
    });
    run.events.end();

    await expect(resultPromise).resolves.toMatchObject({
      status: 'completed',
      nativeUserMessageId: 'native-user',
      nativeAssistantMessageId: 'steer-assistant',
    });
    expect(user.userMessageId).toBe('native-user');
    expect(assistant.assistantMessageId).toBe('native-assistant');
  });

  it('revalidates conversation authority immediately before provider handoff', async () => {
    const harness = createHarness();
    const cause = new Error('conversation assigned to another device');
    const authorityCheck = (
      harness.repository as unknown as {
        assertConversationExecutionAuthority: MockedFunction<(conversationId: string) => Promise<void>>;
      }
    ).assertConversationExecutionAuthority;
    await harness.coordinator.bindConversation({
      conversationId: 'conversation-1',
      providerId: 'claude',
    });
    await harness.coordinator.prepare();
    const session = harness.backends.get('claude')!.sessions[0];
    const execute = vi.spyOn(session, 'execute').mockImplementation(() => {
      throw new Error('provider handoff occurred');
    });
    authorityCheck.mockRejectedValueOnce(cause);

    await expect(harness.coordinator.execute(createSubmission())).rejects.toMatchObject({
      name: 'ChatExecutionPreHandoffError',
      cause,
    });
    expect(authorityCheck).toHaveBeenCalledWith('conversation-1', 'local-1', 0);
    expect(execute).not.toHaveBeenCalled();
  });

  it('distinguishes definite pre-send failures from errors after provider handoff', async () => {
    const harness = createHarness();
    await harness.coordinator.bindConversation({
      conversationId: 'conversation-1',
      providerId: 'claude',
    });
    await harness.coordinator.prepare();
    const session = harness.backends.get('claude')!.sessions[0];
    session.execute = vi.fn(() => {
      throw new Error('not sent');
    });

    await expect(harness.coordinator.execute(createSubmission())).rejects.toBeInstanceOf(
      ChatExecutionPreHandoffError,
    );

    session.execute = FakeSession.prototype.execute.bind(session);
    const resultPromise = harness.coordinator.execute(
      createSubmission({ submissionId: 'input-2' }),
    );
    let run: FakeRun | undefined;
    for (let attempt = 0; attempt < 20 && !run; attempt += 1) {
      await Promise.resolve();
      run = session.runs[0];
    }
    if (!run) throw new Error('Execution did not start');
    run.events.push({
      type: 'execution_error',
      scope: requestedScope(session, run, 1),
      category: 'transport',
      message: 'ambiguous',
      recoverable: true,
    });
    run.events.end();

    await expect(resultPromise).resolves.toMatchObject({
      status: 'error',
      accepted: false,
    });
  });

  it('classifies a definite asynchronous rejection as pre-handoff', async () => {
    const harness = createHarness();
    const { session, run, resultPromise } = await beginExecution(
      harness,
      createSubmission({ submissionId: 'rejected-input' }),
    );

    run.events.push({
      type: 'turn_started',
      scope: requestedScope(session, run, 1),
      accepted: false,
    });
    const rejection: ProviderExecutionEvent = {
      type: 'execution_error',
      scope: requestedScope(session, run, 2),
      category: 'configuration',
      message: 'No enabled model is available.',
      recoverable: false,
    };
    run.events.push(rejection);
    run.events.end();

    await expect(resultPromise).rejects.toMatchObject({
      name: 'ChatExecutionPreHandoffError',
      cause: rejection,
      userMessage: 'No enabled model is available.',
    });
  });

  it('classifies a definite rejection before rethrowing its terminal event sink error', async () => {
    const sinkError = new Error('terminal sink failed');
    const harness = createHarness({
      onRequestedEvent: async (event) => {
        if (event.type === 'execution_error') throw sinkError;
      },
    });
    const { session, run, resultPromise } = await beginExecution(
      harness,
      createSubmission({ submissionId: 'sink-failure-input' }),
    );

    run.events.push({
      type: 'turn_started',
      scope: requestedScope(session, run, 1),
      accepted: false,
    });
    run.events.push({
      type: 'execution_error',
      scope: requestedScope(session, run, 2),
      category: 'configuration',
      message: 'Unsupported tool policy.',
      recoverable: false,
    });
    run.events.end();

    const error = await resultPromise.catch((caught: unknown) => caught);
    expect(error).toMatchObject({ name: 'ChatExecutionPreHandoffError', cause: sinkError });
    expect(error).toHaveProperty('userMessage', undefined);
  });

  it('rethrows the terminal event sink error of an accepted run', async () => {
    const sinkError = new Error('terminal sink failed');
    const harness = createHarness({
      onRequestedEvent: async (event) => {
        if (event.type === 'execution_error') throw sinkError;
      },
    });
    const { session, run, resultPromise } = await beginExecution(
      harness,
      createSubmission({ submissionId: 'accepted-sink-failure-input' }),
    );

    run.events.push({
      type: 'turn_started',
      scope: requestedScope(session, run, 1),
      accepted: true,
    });
    run.events.push({
      type: 'execution_error',
      scope: requestedScope(session, run, 2),
      category: 'provider-session-missing',
      message: 'No conversation found with session ID: native-session',
      recoverable: false,
    });
    run.events.end();

    await expect(resultPromise).rejects.toBe(sinkError);
  });

  it('reports acceptance when a later configuration error terminates the run', async () => {
    const harness = createHarness();
    const { session, run, resultPromise } = await beginExecution(
      harness,
      createSubmission({ submissionId: 'accepted-input' }),
    );

    run.events.push({
      type: 'turn_started',
      scope: requestedScope(session, run, 1),
      accepted: true,
    });
    run.events.push({
      type: 'execution_error',
      scope: requestedScope(session, run, 2),
      category: 'configuration',
      message: 'Configuration changed after acceptance.',
      recoverable: true,
    });
    run.events.end();

    await expect(resultPromise).resolves.toMatchObject({
      status: 'error',
      accepted: true,
    });
  });

  it('routes only current monotonically correlated requested events and persists snapshots', async () => {
    const harness = createHarness();
    const { session, run, resultPromise } = await beginExecution(harness);
    const snapshot: ProviderSessionSnapshot = {
      providerId: 'claude',
      revision: 2,
      providerSessionId: 'native-2',
      status: 'executing',
    };

    run.events.push({
      type: 'text_delta',
      scope: requestedScope(session, run, 1),
      text: 'accepted',
    });
    run.events.push({
      type: 'text_delta',
      scope: requestedScope(session, run, 1),
      text: 'duplicate',
    });
    run.events.push({
      type: 'text_delta',
      scope: {
        ...requestedScope(session, run, 2),
        executionId: 'stale-execution',
      },
      text: 'stale',
    });
    run.events.push({
      type: 'session_state_changed',
      scope: requestedScope(session, run, 2),
      snapshot,
    });
    run.events.push({
      type: 'turn_completed',
      scope: requestedScope(session, run, 3),
      reason: 'completed',
    });
    run.events.end();
    await resultPromise;

    expect(harness.requestedEvents.map((event) => event.type)).toEqual([
      'text_delta',
      'session_state_changed',
      'turn_completed',
    ]);
    expect(harness.repository.persistExecutionSnapshot).toHaveBeenCalledWith(
      'conversation-1',
      'local-1',
      0,
      snapshot,
    );
  });

  it('honors queued native completion when cancellation arrives before it is consumed', async () => {
    const harness = createHarness();
    const { session, run, resultPromise } = await beginExecution(harness);
    run.events.push({ type: 'turn_started', scope: requestedScope(session, run, 1), accepted: true });
    run.events.push({ type: 'turn_completed', scope: requestedScope(session, run, 2), reason: 'completed' });
    run.events.end();
    harness.coordinator.cancel();
    await expect(resultPromise).resolves.toMatchObject({ status: 'completed', accepted: true });
  });

  it('cancels only the active run and reports cancellation', async () => {
    const harness = createHarness();
    const { session, run, resultPromise } = await beginExecution(harness);

    harness.coordinator.cancel();

    expect(run.cancelCalls).toBe(1);
    expect(session.cancelCalls).toBe(0);
    expect(session.requests[0].signal.aborted).toBe(true);
    await expect(resultPromise).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('keeps background work running when a turn signal aborts before provider handoff', async () => {
    const harness = createHarness();
    await harness.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
    await harness.coordinator.prepare();
    const session = harness.backends.get('claude')!.sessions[0];
    session.emit({
      type: 'background_turn_started',
      scope: { kind: 'background', sessionInstanceId: session.sessionInstanceId, turnId: 'background-1', sequence: 1 },
    });
    expect(harness.coordinator.hasBackgroundWork).toBe(true);
    const turnSignal = new AbortController();

    const resultPromise = harness.coordinator.execute(createSubmission(), turnSignal.signal);
    turnSignal.abort();

    await expect(resultPromise).rejects.toBeInstanceOf(ChatExecutionPreHandoffError);
    expect(session.runs).toHaveLength(0);
    expect(session.cancelCalls).toBe(0);
    expect(harness.coordinator.hasBackgroundWork).toBe(true);
  });

  it('accepts steer input only when the current session supports and accepts it', async () => {
    const harness = createHarness();
    const { session, run, resultPromise } = await beginExecution(harness);

    await expect(harness.coordinator.steer(
      createSubmission({ submissionId: 'steer-1' }),
    )).resolves.toEqual({ delivery: 'accepted' });
    expect(session.steerRequests).toHaveLength(1);

    session.steerResult = false;
    await expect(harness.coordinator.steer(
      createSubmission({ submissionId: 'steer-2' }),
    )).resolves.toEqual({ delivery: 'not-sent' });

    run.events.push({
      type: 'turn_completed',
      scope: requestedScope(session, run, 1),
      reason: 'completed',
    });
    run.events.end();
    await resultPromise;
  });

  it('classifies steer authority failure as definitely pre-handoff', async () => {
    const harness = createHarness();
    const { session, run, resultPromise } = await beginExecution(harness);
    const cause = new Error('conversation deleted');
    harness.repository.assertConversationExecutionAuthority.mockRejectedValueOnce(cause);

    await expect(harness.coordinator.steer(createSubmission({
      submissionId: 'unstaged-steer',
    }))).resolves.toMatchObject({
      delivery: 'not-sent',
      error: { cause, name: 'ChatExecutionPreHandoffError' },
    });

    expect(session.steerRequests).toHaveLength(0);

    run.events.push({
      type: 'turn_completed',
      scope: requestedScope(session, run, 1),
      reason: 'completed',
    });
    run.events.end();
    await resultPromise;
  });

  it('reports a rejected steer after the UI binding changes', async () => {
    const harness = createHarness();
    const { session, resultPromise } = await beginExecution(harness);
    const nativeSteer = deferred<boolean>();
    const steer = vi.spyOn(session, 'steer').mockReturnValue(
      nativeSteer.promise,
    );

    const steerResult = harness.coordinator.steer(createSubmission({
      submissionId: 'stale-rejected-steer',
    }));
    for (let attempt = 0; attempt < 10 && steer.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }
    expect(steer).toHaveBeenCalledTimes(1);

    await harness.coordinator.bindConversation({
      conversationId: 'conversation-2',
      providerId: 'codex',
    });
    await harness.coordinator.prepare();
    expect(harness.coordinator.snapshot?.providerId).toBe('codex');

    nativeSteer.resolve(false);

    await expect(steerResult).resolves.toEqual({ delivery: 'not-sent' });
    await expect(resultPromise).resolves.toMatchObject({ status: 'invalidated' });
  });

  it('accepts a handed-off steer against its captured conversation even when the UI binding is stale', async () => {
    const harness = createHarness();
    const { session, resultPromise } = await beginExecution(harness);
    const nativeSteer = deferred<boolean>();
    const steer = vi.spyOn(session, 'steer').mockReturnValue(
      nativeSteer.promise,
    );

    const steerResult = harness.coordinator.steer(createSubmission({
      submissionId: 'stale-accepted-steer',
    }));
    for (let attempt = 0; attempt < 10 && steer.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }
    expect(steer).toHaveBeenCalledTimes(1);

    await harness.coordinator.bindConversation({
      conversationId: 'conversation-2',
      providerId: 'codex',
    });
    await harness.coordinator.prepare();
    expect(harness.coordinator.snapshot?.providerId).toBe('codex');

    nativeSteer.resolve(true);

    await expect(steerResult).resolves.toEqual({ delivery: 'accepted' });
    await expect(resultPromise).resolves.toMatchObject({ status: 'invalidated' });
  });

  it('lets an early live provider event authoritatively accept a steer before delayed false', async () => {
    const harness = createHarness();
    const { session, resultPromise } = await beginExecution(harness);
    const nativeSteer = deferred<boolean>();
    const steer = vi.spyOn(session, 'steer').mockReturnValue(nativeSteer.promise);

    const steerResult = harness.coordinator.steer(createSubmission({
      submissionId: 'event-before-false',
    }));
    for (let attempt = 0; attempt < 20 && steer.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }
    expect(steer).toHaveBeenCalledTimes(1);

    await expect(harness.coordinator.acceptSteerFromProviderEvent(
      'event-before-false',
      'native-steer-user',
    )).resolves.toBe(true);
    nativeSteer.resolve(false);

    await expect(steerResult).resolves.toEqual({ delivery: 'accepted' });

    await harness.coordinator.bindConversation(null);
    await expect(resultPromise).resolves.toMatchObject({ status: 'invalidated' });
  });

  it('keeps event-before-true acceptance correlated and idempotent', async () => {
    const harness = createHarness();
    const { session, resultPromise } = await beginExecution(harness);
    const nativeSteer = deferred<boolean>();
    const steer = vi.spyOn(session, 'steer').mockReturnValue(nativeSteer.promise);

    const steerResult = harness.coordinator.steer(createSubmission({
      submissionId: 'event-before-true',
    }));
    for (let attempt = 0; attempt < 20 && steer.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }

    await expect(harness.coordinator.acceptSteerFromProviderEvent(
      'event-before-true',
      'native-event-first',
    )).resolves.toBe(true);
    nativeSteer.resolve(true);

    await expect(steerResult).resolves.toEqual({ delivery: 'accepted' });
    await expect(harness.coordinator.acceptSteerFromProviderEvent(
      'event-before-true',
      'native-event-first',
    )).resolves.toBe(false);

    await harness.coordinator.bindConversation(null);
    await expect(resultPromise).resolves.toMatchObject({ status: 'invalidated' });
  });

  it('retains acknowledged steer correlation until the first live event', async () => {
    const harness = createHarness();
    const { session, run, resultPromise } = await beginExecution(harness);
    vi.spyOn(session, 'steer').mockResolvedValueOnce(true);

    await expect(harness.coordinator.steer(createSubmission({
      submissionId: 'ack-before-event',
    }))).resolves.toEqual({ delivery: 'accepted' });

    await expect(harness.coordinator.acceptSteerFromProviderEvent(
      'ack-before-event',
      'native-user-after-ack',
    )).resolves.toBe(true);
    await expect(harness.coordinator.acceptSteerFromProviderEvent(
      'ack-before-event',
      'native-user-after-ack',
    )).resolves.toBe(false);

    run.events.push({
      type: 'turn_completed',
      scope: requestedScope(session, run, 1),
      reason: 'completed',
    });
    run.events.end();
    await resultPromise;
  });

  it.each(['bind', 'invalidation', 'dispose'] as const)(
    'clears retained acknowledged steer correlation on %s',
    async (boundary) => {
      const harness = createHarness();
      const { session, resultPromise } = await beginExecution(harness);
      vi.spyOn(session, 'steer').mockResolvedValueOnce(true);

      await expect(harness.coordinator.steer(createSubmission({
        submissionId: `accepted-before-${boundary}`,
      }))).resolves.toEqual({ delivery: 'accepted' });
      if (boundary === 'bind') {
        await harness.coordinator.bindConversation({
          conversationId: 'conversation-2',
          providerId: 'codex',
        });
      } else if (boundary === 'invalidation') {
        await harness.registry.runTransition(['claude'], async () => undefined);
      } else {
        await harness.coordinator.dispose();
      }

      await expect(harness.coordinator.acceptSteerFromProviderEvent(
        `accepted-before-${boundary}`,
        `native-after-${boundary}`,
      )).resolves.toBe(false);
      await expect(resultPromise).resolves.toMatchObject({ status: 'invalidated' });
    },
  );

  it('drops acknowledged correlation when terminal history delegation sees no live event', async () => {
    const harness = createHarness();
    const { session, run, resultPromise } = await beginExecution(harness);
    vi.spyOn(session, 'steer').mockResolvedValueOnce(true);

    await expect(harness.coordinator.steer(createSubmission({
      submissionId: 'accepted-without-event',
    }))).resolves.toEqual({ delivery: 'accepted' });
    harness.coordinator.releaseSteerCorrelation('accepted-without-event');

    await expect(harness.coordinator.acceptSteerFromProviderEvent(
      'accepted-without-event',
      'too-late-native-user',
    )).resolves.toBe(false);

    run.events.push({
      type: 'turn_completed',
      scope: requestedScope(session, run, 1),
      reason: 'completed',
    });
    run.events.end();
    await resultPromise;
  });

  it('lets an early live provider event authoritatively accept a steer before delayed error', async () => {
    const harness = createHarness();
    const { session, resultPromise } = await beginExecution(harness);
    const nativeSteer = deferred<boolean>();
    const steer = vi.spyOn(session, 'steer').mockReturnValue(nativeSteer.promise);

    const steerResult = harness.coordinator.steer(createSubmission({
      submissionId: 'event-before-error',
    }));
    for (let attempt = 0; attempt < 20 && steer.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }
    await expect(harness.coordinator.acceptSteerFromProviderEvent(
      'event-before-error',
    )).resolves.toBe(true);
    await harness.coordinator.bindConversation({
      conversationId: 'conversation-2',
      providerId: 'codex',
    });
    nativeSteer.reject(new Error('late transport failure'));

    await expect(steerResult).resolves.toEqual({ delivery: 'accepted' });
    await expect(resultPromise).resolves.toMatchObject({ status: 'invalidated' });
  });

  it('persists early live steer acceptance even when the native result never settles', async () => {
    const harness = createHarness();
    const { session, run, resultPromise } = await beginExecution(harness);
    const nativeSteer = deferred<boolean>();
    const steer = vi.spyOn(session, 'steer').mockReturnValue(nativeSteer.promise);

    void harness.coordinator.steer(createSubmission({
      submissionId: 'event-before-never',
    }));
    for (let attempt = 0; attempt < 20 && steer.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }

    await expect(harness.coordinator.acceptSteerFromProviderEvent(
      'event-before-never',
      'native-never-user',
    )).resolves.toBe(true);
    expect(harness.repository.recordConversationActivity).toHaveBeenCalledTimes(1);
    expect(harness.repository.recordConversationActivity).toHaveBeenCalledWith(
      'conversation-1',
      123,
    );
    await expect(harness.coordinator.acceptSteerFromProviderEvent(
      'event-before-never',
    )).resolves.toBe(false);
    expect(harness.repository.recordConversationActivity).toHaveBeenCalledTimes(1);

    run.events.push({
      type: 'turn_completed',
      scope: requestedScope(session, run, 1),
      reason: 'completed',
    });
    run.events.end();
    await resultPromise;
  });

  it('upgrades an ambiguous native steer result when its exact live event arrives later', async () => {
    const harness = createHarness();
    const { session, run, resultPromise } = await beginExecution(harness);
    const steerError = new Error('acknowledgement lost');
    vi.spyOn(session, 'steer').mockRejectedValueOnce(steerError);

    await expect(harness.coordinator.steer(createSubmission({
      submissionId: 'event-after-error',
    }))).resolves.toEqual({ delivery: 'uncertain', error: steerError });

    await expect(harness.coordinator.acceptSteerFromProviderEvent(
      'event-after-error',
      'native-late-user',
    )).resolves.toBe(true);
    await expect(harness.coordinator.acceptSteerFromProviderEvent(
      'event-after-error',
    )).resolves.toBe(false);

    run.events.push({
      type: 'turn_completed',
      scope: requestedScope(session, run, 1),
      reason: 'completed',
    });
    run.events.end();
    await resultPromise;
  });

  it('drops ambiguous in-memory correlation when durable history takes ownership', async () => {
    const harness = createHarness();
    const { session, run, resultPromise } = await beginExecution(harness);
    vi.spyOn(session, 'steer').mockRejectedValueOnce(new Error('acknowledgement lost'));

    await expect(harness.coordinator.steer(createSubmission({
      submissionId: 'delegated-ambiguous',
    }))).resolves.toMatchObject({ delivery: 'uncertain', error: new Error('acknowledgement lost') });
    harness.coordinator.releaseSteerCorrelation('delegated-ambiguous');

    await expect(harness.coordinator.acceptSteerFromProviderEvent(
      'delegated-ambiguous',
      'too-late-user',
    )).resolves.toBe(false);

    run.events.push({
      type: 'turn_completed',
      scope: requestedScope(session, run, 1),
      reason: 'completed',
    });
    run.events.end();
    await resultPromise;
  });

  it('does not leak event correlation when live acceptance persistence fails', async () => {
    const harness = createHarness();
    const { session, run, resultPromise } = await beginExecution(harness);
    const nativeSteer = deferred<boolean>();
    const steer = vi.spyOn(session, 'steer').mockReturnValue(nativeSteer.promise);
    harness.repository.recordConversationActivity.mockRejectedValueOnce(
      new Error('accept save failed'),
    );

    void harness.coordinator.steer(createSubmission({
      submissionId: 'accept-save-failure',
    }));
    for (let attempt = 0; attempt < 20 && steer.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }

    await expect(harness.coordinator.acceptSteerFromProviderEvent(
      'accept-save-failure',
      'native-accepted-user',
    )).rejects.toThrow('accept save failed');
    await expect(harness.coordinator.acceptSteerFromProviderEvent(
      'accept-save-failure',
    )).resolves.toBe(false);

    run.events.push({
      type: 'turn_completed',
      scope: requestedScope(session, run, 1),
      reason: 'completed',
    });
    run.events.end();
    await resultPromise;
  });

  it('routes correlated background turns, persists their snapshots, and rejects stale output', async () => {
    const onBackgroundWorkChanged = vi.fn();
    const harness = createHarness({ onBackgroundWorkChanged });
    await harness.coordinator.bindConversation({
      conversationId: 'conversation-1',
      providerId: 'claude',
    });
    await harness.coordinator.prepare();
    const session = harness.backends.get('claude')!.sessions[0];
    const backgroundScope = {
      kind: 'background' as const,
      sessionInstanceId: session.sessionInstanceId,
      turnId: 'background-1',
      sequence: 1,
    };
    const snapshot: ProviderSessionSnapshot = {
      providerId: 'claude',
      revision: 3,
      status: 'idle',
      providerSessionId: 'native-background',
    };

    session.emit({ type: 'background_turn_started', scope: backgroundScope });
    expect(harness.coordinator.hasBackgroundWork).toBe(true);
    expect(onBackgroundWorkChanged).toHaveBeenLastCalledWith(true);
    harness.coordinator.cancelBackgroundWork();
    expect(session.cancelCalls).toBe(1);
    session.emit({
      type: 'text_delta',
      scope: { ...backgroundScope, sequence: 2 },
      text: 'background',
    });
    session.emit({
      type: 'session_state_changed',
      scope: { ...backgroundScope, sequence: 3 },
      snapshot,
    });
    session.emit({
      type: 'background_turn_completed',
      scope: { ...backgroundScope, sequence: 4 },
      reason: 'completed',
    });
    expect(harness.coordinator.hasBackgroundWork).toBe(false);
    expect(onBackgroundWorkChanged).toHaveBeenLastCalledWith(false);
    session.emit({
      type: 'text_delta',
      scope: { ...backgroundScope, sequence: 5 },
      text: 'late',
    });
    await Promise.resolve();

    expect(harness.sessionEvents.map((event) => event.type)).toEqual([
      'background_turn_started',
      'text_delta',
      'session_state_changed',
      'background_turn_completed',
    ]);
    expect(harness.repository.persistExecutionSnapshot).toHaveBeenCalledWith(
      'conversation-1',
      'local-1',
      0,
      snapshot,
    );
  });

  it.each(['subagent_updated', 'session_state_changed'] as const)('publishes background work transitions from %s', async eventType => {
    const onBackgroundWorkChanged = vi.fn();
    const harness = createHarness({ onBackgroundWorkChanged });
    await harness.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'codex' });
    await harness.coordinator.prepare();
    const session = harness.backends.get('codex')!.sessions[0];
    let childrenRunning = false;
    Object.assign(session, { hasBackgroundWork: () => childrenRunning });
    let sessionSequence = 0;
    const subagentUpdate = (status: 'running' | 'completed') => {
      const scope = { kind: 'session' as const, sessionInstanceId: session.sessionInstanceId, sequence: ++sessionSequence };
      session.emit(eventType === 'subagent_updated' ? {
        type: 'subagent_updated', scope,
        subagent: { id: 'spawn', description: 'Helper', status, isExpanded: false, toolCalls: [] },
      } : { type: 'session_state_changed', scope, snapshot: session.getSnapshot() });
    };
    const backgroundScope = (sequence: number) => ({
      kind: 'background' as const, sessionInstanceId: session.sessionInstanceId, turnId: 'background-1', sequence,
    });

    childrenRunning = true;
    for (let index = 0; index < 5; index += 1) subagentUpdate('running');
    session.emit({ type: 'background_turn_started', scope: backgroundScope(1) });
    session.emit({ type: 'background_turn_completed', scope: backgroundScope(2), reason: 'completed' });
    expect(harness.coordinator.hasBackgroundWork).toBe(true);
    expect(onBackgroundWorkChanged.mock.calls).toEqual([[true]]);

    childrenRunning = false;
    subagentUpdate('completed');
    subagentUpdate('completed');
    expect(onBackgroundWorkChanged.mock.calls).toEqual([[true], [false]]);
    await harness.coordinator.dispose();
    await harness.registry.dispose();
  });

  it('exposes session-event context validity and fences it before binding release awaits', async () => {
    const harness = createHarness();
    await harness.coordinator.bindConversation({
      conversationId: 'conversation-1',
      providerId: 'claude',
    });
    await harness.coordinator.prepare();
    const session = harness.backends.get('claude')!.sessions[0];

    session.emit({
      type: 'session_error',
      category: 'provider',
      message: 'background failure',
      recoverable: true,
      scope: {
        kind: 'session',
        sessionInstanceId: session.sessionInstanceId,
        sequence: 1,
      },
    });

    const [context] = harness.sessionEventContexts;
    expect(context).toBeDefined();
    expect(harness.coordinator.isEventContextCurrent(context)).toBe(true);

    const switchPromise = harness.coordinator.bindConversation({
      conversationId: 'conversation-2',
      providerId: 'codex',
    });

    expect(harness.coordinator.isEventContextCurrent(context)).toBe(false);
    await switchPromise;
    expect(harness.coordinator.isEventContextCurrent(context)).toBe(false);

    await harness.coordinator.prepare();
    const replacementSession = harness.backends.get('codex')!.sessions[0];
    replacementSession.emit({
      type: 'session_error',
      category: 'provider',
      message: 'replacement failure',
      recoverable: true,
      scope: {
        kind: 'session',
        sessionInstanceId: replacementSession.sessionInstanceId,
        sequence: 1,
      },
    });
    const replacementContext = harness.sessionEventContexts[1];
    expect(harness.coordinator.isEventContextCurrent(replacementContext)).toBe(true);

    const transition = harness.registry.runTransition(['codex'], async () => undefined);
    for (
      let attempt = 0;
      attempt < 10 && harness.coordinator.isEventContextCurrent(replacementContext);
      attempt++
    ) {
      await Promise.resolve();
    }
    expect(harness.coordinator.isEventContextCurrent(replacementContext)).toBe(false);
    await transition;
  });

  it('fences interaction requests by current session and active turn identity', async () => {
    const harness = createHarness();
    const { session, run, resultPromise } = await beginExecution(harness);
    const port = harness.backends.get('claude')!.configs[0].interactionPort;

    await expect(port.requestApproval({
      decisionOptions: approvalDecisionOptions(),
      kind: 'approval',
      interactionId: 'approval-1',
      sessionInstanceId: session.sessionInstanceId,
      turnId: run.turnId,
      toolName: 'Read',
      input: {},
      description: 'Read a file',
    }, new AbortController().signal)).resolves.toMatchObject({
      interactionId: 'approval-1',
    });
    await expect(port.askUserQuestion({
      kind: 'question',
      interactionId: 'question-stale',
      sessionInstanceId: session.sessionInstanceId,
      turnId: 'other-turn',
      input: {},
    }, new AbortController().signal)).rejects.toBeInstanceOf(
      ChatExecutionInteractionStaleError,
    );
    expect(harness.interactionPort.askUserQuestion).not.toHaveBeenCalled();

    run.events.push({
      type: 'turn_completed',
      scope: requestedScope(session, run, 1),
      reason: 'completed',
    });
    run.events.end();
    await resultPromise;
  });

  it('switches provider/conversation by immediately fencing and then releasing the old binding', async () => {
    const harness = createHarness();
    const { session, run, resultPromise } = await beginExecution(harness);

    await harness.coordinator.bindConversation({
      conversationId: 'conversation-2',
      providerId: 'codex',
    });
    run.events.push({
      type: 'text_delta',
      scope: requestedScope(session, run, 1),
      text: 'late',
    });
    run.events.end();

    await expect(resultPromise).resolves.toMatchObject({ status: 'invalidated' });
    expect(session.disposeCalls).toBe(1);
    expect(harness.repository.releaseExecutionBinding).toHaveBeenCalledWith(
      'conversation-1',
      'local-1',
    );
    expect(harness.requestedEvents).toHaveLength(0);

    await harness.coordinator.prepare();
    expect(harness.backends.get('codex')!.sessions).toHaveLength(1);
  });

  it('publishes a null binding before rejected lease release and cannot reacquire', async () => {
    const harness = createHarness();
    await harness.coordinator.bindConversation({
      conversationId: 'conversation-1',
      providerId: 'claude',
    });
    await harness.coordinator.prepare();
    const backend = harness.backends.get('claude')!;
    const session = backend.sessions[0];
    const disposeError = new Error('provider cleanup failed');
    vi.spyOn(session, 'dispose').mockImplementationOnce(async () => {
      session.disposeCalls += 1;
      session.status = 'disposed';
      throw disposeError;
    });

    await expect(harness.coordinator.bindConversation(null)).rejects.toBe(
      disposeError,
    );

    const reacquire = vi.spyOn(backend, 'createSession').mockImplementationOnce(() => {
      throw new Error('provider was reacquired');
    });
    await expect(harness.coordinator.execute(createSubmission())).rejects.toThrow(
      'No conversation is bound for chat execution',
    );
    expect(reacquire).not.toHaveBeenCalled();
    expect(session.disposeCalls).toBe(1);
    expect(session.requests).toHaveLength(0);
  });

  it('surfaces a missing provider session as a localized error and keeps the conversation binding', async () => {
    const harness = createHarness();
    const { session, run, resultPromise } = await beginExecution(harness);
    run.events.push({
      type: 'execution_error',
      scope: requestedScope(session, run, 1),
      category: 'provider-session-missing',
      message: 'native wording',
      recoverable: true,
    });
    run.events.end();

    await expect(resultPromise).resolves.toMatchObject({
      status: 'error',
      accepted: false,
      error: {
        category: 'provider-session-missing',
        message: t('chat.executionNotices.sessionUnavailable'),
      },
    });
    expect(session.disposeCalls).toBe(0);
    expect(harness.repository.releaseExecutionBinding).not.toHaveBeenCalled();

    // A later reacquire still resumes the bound native session.
    await harness.registry.runTransition(['claude'], async () => undefined);
    await harness.coordinator.prepare();
    const backend = harness.backends.get('claude')!;
    expect(backend.sessions).toHaveLength(2);
    expect(backend.configs[1]?.resumeSeed).toEqual({
      providerSessionId: 'native-session',
      providerState: { leafId: 'leaf-1' },
    });
  });

  it('routes rewind and fork helpers without reconstructing provider state in the feature', async () => {
    const harness = createHarness();
    await harness.coordinator.bindConversation({
      conversationId: 'conversation-1',
      providerId: 'claude',
    });
    await harness.coordinator.prepare();
    const session = harness.backends.get('claude')!.sessions[0];
    session.snapshot = {
      providerId: 'claude',
      revision: 4,
      status: 'idle',
      providerSessionId: 'native-current',
    };

    await expect(harness.coordinator.previewRewind(
      'user-1',
      'assistant-1',
      'conversation',
    )).resolves.toEqual({ canRewind: true });
    await expect(harness.coordinator.rewind(
      'user-1',
      'assistant-1',
      'conversation',
    )).resolves.toMatchObject({ canRewind: true });

    await expect(harness.coordinator.resolveForkSource(
      'assistant-1',
      async () => 'native-fallback',
    )).resolves.toEqual({
      sessionId: 'native-current',
      resumeAt: 'assistant-1',
    });
  });

  it('preserves the replacement binding when an old native rewind completes', async () => {
    const harness = createHarness();
    await harness.coordinator.bindConversation({
      conversationId: 'conversation-1',
      providerId: 'claude',
    });
    await harness.coordinator.prepare();
    const session = harness.backends.get('claude')!.sessions[0];
    const nativeRewind = deferred<typeof session.rewindResult>();
    const rewind = vi.spyOn(session, 'rewind').mockReturnValue(nativeRewind.promise);

    const resultPromise = harness.coordinator.rewind(
      'user-before-transition',
      'assistant-before-transition',
      'conversation',
    );
    for (let attempt = 0; attempt < 10 && rewind.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }
    expect(rewind).toHaveBeenCalledTimes(1);

    await harness.registry.runTransition(['claude'], async () => undefined);
    await harness.coordinator.bindConversation({
      conversationId: 'conversation-2',
      providerId: 'codex',
    });
    await harness.coordinator.prepare();
    harness.repository.persistExecutionSnapshot.mockClear();
    harness.repository.releaseExecutionBinding.mockClear();

    nativeRewind.resolve({
      canRewind: true,
      sessionStrategy: 'preserve-provider-session',
    });
    await expect(resultPromise).resolves.toEqual({
      canRewind: true,
      sessionStrategy: 'preserve-provider-session',
    });
    expect(harness.repository.persistExecutionSnapshot).not.toHaveBeenCalled();
    expect(harness.repository.releaseExecutionBinding).not.toHaveBeenCalled();
    expect(harness.coordinator.snapshot?.providerId).toBe('codex');
  });

  it('drops the session on lifecycle invalidation and recreates it at the new generation', async () => {
    const harness = createHarness();
    await harness.coordinator.bindConversation({
      conversationId: 'conversation-1',
      providerId: 'claude',
    });
    await harness.coordinator.prepare();
    const first = harness.backends.get('claude')!.sessions[0];

    await harness.registry.runTransition(['claude'], async () => undefined);

    expect(first.disposeCalls).toBe(1);
    expect(harness.coordinator.state).toBe('stale');
    await harness.coordinator.prepare();
    expect(harness.backends.get('claude')!.sessions).toHaveLength(2);
    expect(harness.repository.registerExecutionBinding).toHaveBeenLastCalledWith(
      'conversation-1',
      'local-2',
      1,
    );
  });

  it.each(['dispose', 'bind', 'transition'] as const)('persists provider state settled during release on %s before giving up the binding', async mode => {
    const harness = createHarness();
    await harness.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
    await harness.coordinator.prepare();
    const session = harness.backends.get('claude')!.sessions[0];
    harness.repository.persistExecutionSnapshot.mockClear();
    vi.spyOn(session, 'dispose').mockImplementationOnce(async () => {
      // A stopped turn's native state settles once its process exits, after event routing ends.
      await new Promise(resolve => setTimeout(resolve, 0));
      session.snapshot = { ...session.snapshot, revision: session.snapshot.revision + 1, providerState: { leafId: 'stopped' } };
      session.emit({
        type: 'session_state_changed',
        scope: { kind: 'session', sessionInstanceId: session.sessionInstanceId, sequence: 1 },
        snapshot: session.snapshot,
      });
    });

    await (mode === 'dispose' ? harness.coordinator.dispose()
      : mode === 'bind' ? harness.coordinator.bindConversation(null)
        : harness.registry.runTransition(['claude'], async () => undefined));
    // Disposal joins any release still settling.
    await harness.coordinator.dispose();

    const persist = harness.repository.persistExecutionSnapshot;
    expect(persist).toHaveBeenCalledWith('conversation-1', expect.any(String), expect.any(Number),
      expect.objectContaining({ providerState: { leafId: 'stopped' } }));
    expect(persist.mock.invocationCallOrder.at(-1)!)
      .toBeLessThan(harness.repository.releaseExecutionBinding.mock.invocationCallOrder.at(-1)!);
    await harness.registry.dispose();
  });

  /** Routes the harness's claims through the real execution-binding owner, which rejects a second open claim. */
  function useRealBindings(harness: ReturnType<typeof createHarness>, writeMetadata: () => Promise<void> = async () => undefined) {
    const conversation = { id: 'conversation-1', providerId: 'claude' } as Conversation;
    const bindings = new ConversationExecutionBindings({
      fence: {
        getRecord: (id: string) => (id === conversation.id ? conversation : null),
        canWrite: async () => true,
        enqueuePersistence: <T>(_id: string, operation: () => Promise<T>) => operation(),
        writeMetadata,
      } as unknown as ConversationRecordFence,
      isTransientDeletionBinding: () => false,
      discardModelRecovery: () => undefined,
    });
    const { repository } = harness;
    repository.registerExecutionBinding.mockImplementation((id, bindingId, generation) => bindings.register(id, bindingId, generation));
    repository.persistExecutionSnapshot.mockImplementation((id, bindingId, generation, snapshot) =>
      bindings.persistSnapshot(id, bindingId, generation, snapshot));
    repository.releaseExecutionBinding.mockImplementation((id, bindingId) => bindings.release(id, bindingId));
  }

  it('registers a replacement queued before a transition only after the old claim is given up', async () => {
    const harness = createHarness();
    const firstWrite = deferred<void>();
    let writes = 0;
    useRealBindings(harness, async () => { if (writes++ === 0) await firstWrite.promise; });
    await harness.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
    const backend = harness.backends.get('claude')!;

    const first = harness.coordinator.prepare();
    const queued = harness.coordinator.prepare();
    for (let attempt = 0; attempt < 20 && writes === 0; attempt++) await Promise.resolve();
    expect(backend.sessions).toHaveLength(1);
    await harness.registry.runTransition(['claude'], async () => undefined);
    firstWrite.resolve();

    await first;
    await expect(queued).resolves.toBeUndefined();
    expect(backend.sessions).toHaveLength(2);
    await harness.coordinator.dispose();
    await harness.registry.dispose();
  });

  // Preparation captures the release barrier within its first ticks; a rebind there starts a release it must also await.
  it.each([1, 2])('waits for a release that starts while preparation awaits the barrier (after %i ticks)', async ticks => {
    const harness = createHarness();
    useRealBindings(harness);
    await harness.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
    await harness.coordinator.prepare();
    const backend = harness.backends.get('claude')!;
    const disposal = deferred<void>();
    vi.spyOn(backend.sessions[0], 'dispose').mockImplementationOnce(() => disposal.promise);

    const preparation = harness.coordinator.prepare();
    for (let tick = 0; tick < ticks; tick++) await Promise.resolve();
    // An updated resume seed releases the prepared session; its disposal is still pending.
    const rebind = harness.coordinator.bindConversation({
      conversationId: 'conversation-1', providerId: 'claude', resumeSeed: { providerSessionId: 'updated' },
    });
    disposal.resolve();

    await expect(preparation).resolves.toBeUndefined();
    await rebind;
    expect(backend.sessions).toHaveLength(2);
    await harness.coordinator.dispose();
    await harness.registry.dispose();
  });

  it('disposes idempotently and never acquires again', async () => {
    const harness = createHarness();
    await harness.coordinator.bindConversation({
      conversationId: 'conversation-1',
      providerId: 'claude',
    });
    await harness.coordinator.prepare();

    await Promise.all([
      harness.coordinator.dispose(),
      harness.coordinator.dispose(),
    ]);

    expect(harness.backends.get('claude')!.sessions[0].disposeCalls).toBe(1);
    await expect(harness.coordinator.prepare()).rejects.toThrow(
      'Chat execution coordinator is disposed',
    );
  });
});


test.each([undefined, 'provider-reported-model'])(
  'attributes requested and background usage to execution while preserving native model %s',
  async nativeModel => {
    const harness = createHarness();
    const { session, run, resultPromise } = await beginExecution(harness);
    const usage = { inputTokens: 20, contextTokens: 20, contextWindow: 100, percentage: 20,
      ...(nativeModel ? { model: nativeModel } : {}) };
    run.events.push({ type: 'usage_updated', scope: requestedScope(session, run, 1), usage });
    run.events.push({ type: 'turn_completed', scope: requestedScope(session, run, 2), reason: 'completed' });
    run.events.end();
    await resultPromise;
    const scope = { kind: 'background' as const, sessionInstanceId: session.sessionInstanceId,
      turnId: 'background-usage', sequence: 1 };
    session.emit({ type: 'background_turn_started', scope });
    session.emit({ type: 'usage_updated', scope: { ...scope, sequence: 2 }, usage });
    session.emit({ type: 'background_turn_completed', scope: { ...scope, sequence: 3 }, reason: 'completed' });
    for (const events of [harness.requestedEvents, harness.sessionEvents]) {
      expect(events.find(event => event.type === 'usage_updated')).toMatchObject({
        usage: { model: nativeModel ?? 'model-1' },
      });
    }
    expect(usage.model).toBe(nativeModel);
    await harness.coordinator.dispose();
  },
);

it('protects branch navigation from idle release and concurrent input and persists the resulting native cursor', async () => {
  vi.useFakeTimers({ toNotFake: ['setImmediate'] });
  const harness = createHarness({ idleReleaseMs: IDLE_MS });
  await harness.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
  await harness.coordinator.prepare();
  const session = harness.backends.get('claude')!.sessions[0];
  const navigation = deferred<{ status: string; messages: ChatMessage[] }>();
  const navigate = vi.fn(() => navigation.promise);
  Object.assign(session, { navigateConversationBranch: navigate, getConversationBranches: async () => ({}),
    reconcileConversationBranch: async () => ({ status: 'committed', messages: [] }) });
  const request = { userMessageId: 'user', configuration: { systemInstructions: { kind: 'main-agent' as const, instructions: 'Main Agent prompt.' } } };
  const pending = harness.coordinator.navigateConversationBranch(request);
  await new Promise(resolve => setImmediate(resolve));
  expect(navigate).toHaveBeenCalledWith({ ...request, signal: expect.any(AbortSignal) });
  await vi.advanceTimersByTimeAsync(IDLE_MS);
  expect(session.disposeCalls).toBe(0);
  await expect(harness.coordinator.execute(createSubmission())).rejects.toThrow('already active');
  navigation.resolve({ status: 'committed', messages: [] });
  await expect(pending).resolves.toEqual({ status: 'committed', messages: [] });
  await harness.coordinator.dispose();
});

it('reports recovery after native branching succeeds but snapshot persistence fails', async () => {
  vi.useFakeTimers();
  const harness = createHarness({ idleReleaseMs: IDLE_MS });
  await harness.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
  await harness.coordinator.prepare();
  const session = harness.backends.get('claude')!.sessions[0];
  const messages: ChatMessage[] = [{ id: 'selected', role: 'user', content: 'Selected branch', timestamp: testDate().getTime() }];
  Object.assign(session, {
    getConversationBranches: async () => ({}),
    navigateConversationBranch: async () => {
      session.snapshot = { ...session.snapshot, revision: 1, providerState: { leaf: 'selected' } };
      return { status: 'committed', messages };
    },
    reconcileConversationBranch: async () => ({ status: 'committed', messages }),
  });
  harness.repository.persistExecutionSnapshot.mockRejectedValueOnce(new Error('Storage unavailable'));
  await expect(harness.coordinator.navigateConversationBranch({ userMessageId: 'old', configuration: { systemInstructions: { kind: 'main-agent' as const, instructions: 'Main Agent prompt.' } } }))
    .resolves.toMatchObject({ status: 'recovery-required', messages });
  await vi.advanceTimersByTimeAsync(IDLE_MS);
  expect(session.disposeCalls).toBe(0);
  await expect(harness.coordinator.execute(createSubmission())).rejects.toThrow('recovery must finish');
  await expect(harness.coordinator.reconcileConversationBranch({ configuration: { systemInstructions: { kind: 'main-agent' as const, instructions: 'Main Agent prompt.' } } }))
    .resolves.toEqual({ status: 'committed', messages });
  expect(harness.repository.persistExecutionSnapshot).toHaveBeenLastCalledWith(
    'conversation-1', expect.any(String), expect.any(Number), expect.objectContaining({ revision: 1 }),
  );
  await harness.coordinator.dispose();
});

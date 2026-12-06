// @test-ci {"inputs":["tests/fixtures/providers/grok/history/**"]}
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import turnUsage from '@test/fixtures/providers/grok/history/turn-usage-unified.json';
import unifiedReplay from '@test/fixtures/providers/grok/history/unified-replay.json';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { GrokNativeProcess } from '@test/helpers/providers/grok/GrokNativeProcess';
import { createGrokVersionRunner, GROK_UNIFIED_VERSION, legacyGrokHistoryWorkspace } from '@test/helpers/providers/grok/GrokVersionRunner';
import { writeGrokCatalog } from '@test/helpers/providers/grokSettings';
import { NativeRPCError } from '@test/helpers/providers/NativeRPCTestProcess';
import spawn from 'cross-spawn';

import type { ProviderExecutionEvent, ProviderExecutionRequest } from '@/core/execution';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import type { Conversation } from '@/core/types';
import { GrokExecutionBackend } from '@/providers/grok/execution/GrokExecutionBackend';
import { GrokSessionLeases } from '@/providers/grok/execution/GrokSessionLeases';
import { GrokConversationHistoryService } from '@/providers/grok/history/GrokConversationHistoryService';
import { encodeGrokSessionCwd } from '@/providers/grok/history/GrokHistoryPathResolver';
import { GrokReplayReader } from '@/providers/grok/history/GrokReplayReader';
import { GrokCLIBuildDetector } from '@/providers/grok/runtime/GrokCLIBuildDetector';

vi.mock('cross-spawn', () => ({ default: vi.fn() }));

describe('GrokConversationHistoryService', () => {
  let tempRoot: string;
  let vaultPath: string;
  let sessionDirectory: string;
  let updatesPath: string;
  let fixture: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-history-service-'));
    vaultPath = path.join(tempRoot, 'vault');
    sessionDirectory = path.join(
      tempRoot,
      '.grok',
      'sessions',
      encodeGrokSessionCwd(vaultPath),
      'session-fixture',
    );
    updatesPath = path.join(sessionDirectory, 'updates.jsonl');
    fixture = await fs.readFile(path.join(
      process.cwd(),
      'tests/fixtures/providers/grok/history/multi-turn-updates.jsonl',
    ), 'utf8');
    await fs.mkdir(sessionDirectory, { recursive: true });
    await fs.writeFile(updatesPath, fixture, 'utf8');
  });

  it('retains retired history locators across an unavailable store without restoring resume identity', async () => {
    const service = new GrokConversationHistoryService({ getWorkspace: async () => legacyGrokHistoryWorkspace() });
    const retired = { sessionId: null, messages: [], providerState: { historySessionId: 'session-fixture', sessionDirectory } };
    const unavailable = await service.hydrateConversationHistory(retired, vaultPath, { environment: { GROK_HOME: path.join(tempRoot, 'other-store') } });
    expect(unavailable.providerState).toMatchObject({ historySessionId: 'session-fixture', sessionDirectory });
    expect(unavailable.messages).toEqual([]);
    const restored = await service.hydrateConversationHistory({ ...retired, ...unavailable }, vaultPath, { environment: { HOME: tempRoot } });
    expect(restored.messages?.length).toBeGreaterThan(0);
    expect(restored.sessionId).toBeNull();
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { force: true, recursive: true });
  });

  function createConversation(): Conversation {
    return {
      createdAt: 1,
      id: 'conversation-1',
      messages: [],
      providerId: 'grok',
      providerState: { sessionDirectory: path.join(tempRoot, 'outside', 'session-fixture') },
      sessionId: 'session-fixture',
      title: 'Fixture',
      lastActivityAt: 1,
    };
  }

  function createSingleTurnHistory(userContent: string): string {
    return [
      {
        method: 'session/update',
        params: {
          sessionId: 'session-fixture',
          update: {
            content: { text: userContent, type: 'text' },
            sessionUpdate: 'user_message_chunk',
          },
        },
        timestamp: 100,
      },
      {
        method: 'session/update',
        params: {
          sessionId: 'session-fixture',
          update: {
            content: { text: 'Custom answer', type: 'text' },
            sessionUpdate: 'agent_message_chunk',
          },
        },
        timestamp: 101,
      },
      {
        method: 'session/update',
        params: {
          sessionId: 'session-fixture',
          update: { sessionUpdate: 'turn_completed' },
        },
        timestamp: 102,
      },
    ].map(record => JSON.stringify(record)).join('\n');
  }

  it('hydrates idempotently and repairs path hints without mutating native history', async () => {
    const service = new GrokConversationHistoryService({ getWorkspace: async () => legacyGrokHistoryWorkspace() });
    const conversation = createConversation();
    conversation.providerState!.futureResumeCursor = { token: 'cursor-1' };
    const context = { environment: { HOME: tempRoot } };

    Object.assign(conversation, await service.hydrateConversationHistory(conversation, vaultPath, context));
    expect(conversation.messages).toHaveLength(4);
    expect(conversation.providerState).toEqual({
      futureResumeCursor: { token: 'cursor-1' },
      sessionDirectory,
    });

    expect(service.buildPersistedProviderState(conversation)).toEqual({
      futureResumeCursor: { token: 'cursor-1' }, sessionDirectory,
    });

    await fs.writeFile(updatesPath, '', 'utf8');
    Object.assign(conversation, await service.hydrateConversationHistory(conversation, vaultPath, context));
    expect(conversation.messages).toHaveLength(4);

    expect(await fs.readFile(updatesPath, 'utf8')).toBe('');
  });

  it('reconciles a pending context marker when native history proves handoff', async () => {
    const service = new GrokConversationHistoryService({ getWorkspace: async () => legacyGrokHistoryWorkspace() });
    const conversation = createConversation();
    conversation.providerState = {
      futureResumeCursor: { token: 'cursor-1' },
      nativeConversationContextEstablished: false,
      sessionDirectory,
    };

    Object.assign(conversation, await service.hydrateConversationHistory(conversation, vaultPath, {
      environment: { HOME: tempRoot },
    }));

    expect(conversation.messages.length).toBeGreaterThan(0);
    expect(conversation.providerState).toEqual({
      futureResumeCursor: { token: 'cursor-1' },
      nativeConversationContextEstablished: true,
      sessionDirectory,
    });
    await expect(fs.readFile(updatesPath, 'utf8')).resolves.toBe(fixture);
  });


  it('leaves messages and the recorded locator unchanged when history is unavailable', async () => {
    const service = new GrokConversationHistoryService({ getWorkspace: async () => legacyGrokHistoryWorkspace() });
    const conversation = createConversation();
    conversation.sessionId = 'missing-session';
    const providerState = structuredClone(conversation.providerState);

    Object.assign(conversation, await service.hydrateConversationHistory(conversation, vaultPath, {
      environment: { HOME: tempRoot },
    }));

    expect(conversation.messages).toEqual([]);
    expect(conversation.sessionId).toBe('missing-session');
    expect(conversation.providerState).toEqual(providerState);
  });

  it('treats a session without native updates as having no history', async () => {
    const service = new GrokConversationHistoryService({ getWorkspace: async () => legacyGrokHistoryWorkspace() });
    await fs.rm(updatesPath);

    const hydrated = await service.hydrateConversationHistory(createConversation(), vaultPath, {
      environment: { HOME: tempRoot },
    });

    expect(hydrated.messages).toEqual([]);
    expect(hydrated.providerState).toEqual({ sessionDirectory });
  });

  it.each([
    ['session', () => createConversation()],
    ['pending fork', () => ({
      ...createConversation(),
      providerState: { forkSource: { resumeAt: 'prompt-1', sessionId: 'session-fixture' }, forkSourceSessionDirectory: sessionDirectory },
      sessionId: null,
    })],
  ])('rejects %s hydration when native updates exist but cannot be read', async (_kind, build) => {
    const service = new GrokConversationHistoryService({ getWorkspace: async () => legacyGrokHistoryWorkspace() });
    await fs.rm(updatesPath);
    await fs.mkdir(updatesPath);

    await expect(service.hydrateConversationHistory(build(), vaultPath, {
      environment: { HOME: tempRoot },
    })).rejects.toMatchObject({ code: 'EISDIR' });
  });

  describe('readNativeHistoryRevision', () => {
    it('changes only when the live session updates file changes', async () => {
      const service = new GrokConversationHistoryService({ getWorkspace: async () => legacyGrokHistoryWorkspace() });
      const context = { environment: { HOME: tempRoot } };

      const initial = await service.readNativeHistoryRevision(createConversation(), vaultPath, context);
      expect(initial).not.toBeNull();
      await expect(service.readNativeHistoryRevision(createConversation(), vaultPath, context)).resolves.toBe(initial);

      await fs.appendFile(updatesPath, `\n${createSingleTurnHistory('Continued in the CLI')}`, 'utf8');
      const appended = await service.readNativeHistoryRevision(createConversation(), vaultPath, context);
      expect(appended).not.toBeNull();
      expect(appended).not.toBe(initial);
    });

    it.each([
      ['no native session', () => ({ ...createConversation(), providerState: undefined, sessionId: null })],
      ['retired session', () => ({ ...createConversation(), providerState: { historySessionId: 'session-fixture', sessionDirectory }, sessionId: null })],
      ['pending fork', () => ({
        ...createConversation(),
        providerState: { forkSource: { resumeAt: 'prompt-1', sessionId: 'session-fixture' }, forkSourceSessionDirectory: sessionDirectory },
        sessionId: null,
      })],
      ['missing native store', () => ({ ...createConversation(), sessionId: 'missing-session' })],
    ])('returns null for %s', async (_kind, build) => {
      const service = new GrokConversationHistoryService({ getWorkspace: async () => legacyGrokHistoryWorkspace() });
      await expect(service.readNativeHistoryRevision(build(), vaultPath, {
        environment: { HOME: tempRoot },
      })).resolves.toBeNull();
    });
  });

  it('hydrates only from the configured home when the default home has the same session id', async () => {
    const customHome = path.join(tempRoot, 'custom-grok');
    const customSessionDirectory = path.join(
      customHome,
      'sessions',
      encodeGrokSessionCwd(vaultPath),
      'session-fixture',
    );
    await fs.mkdir(customSessionDirectory, { recursive: true });
    await fs.writeFile(
      path.join(customSessionDirectory, 'updates.jsonl'),
      createSingleTurnHistory('Custom question'),
      'utf8',
    );
    const context = { environment: { GROK_HOME: customHome, HOME: tempRoot } };
    const service = new GrokConversationHistoryService({ getWorkspace: async () => legacyGrokHistoryWorkspace() });
    const conversation = createConversation();
    conversation.providerState = { sessionDirectory };

    Object.assign(conversation, await service.hydrateConversationHistory(conversation, vaultPath, context));

    expect(conversation.providerState).toEqual({ sessionDirectory: customSessionDirectory });
    expect(conversation.messages.map(message => message.content)).toEqual([
      'Custom question',
      'Custom answer',
    ]);

    await fs.rm(customSessionDirectory, { recursive: true });
    const missingCustomConversation = createConversation();
    missingCustomConversation.providerState = { sessionDirectory };
    Object.assign(missingCustomConversation, await service.hydrateConversationHistory(missingCustomConversation, vaultPath, context));

    expect(missingCustomConversation.messages).toEqual([]);
    expect(missingCustomConversation.providerState).toEqual({ sessionDirectory });
  });

  it.each(['assistant-1', 'prompt-1'])('rehydrates a pending fork source prefix at checkpoint %s', async resumeAt => {
    const service = new GrokConversationHistoryService({ getWorkspace: async () => legacyGrokHistoryWorkspace() });
    const providerState = service.buildForkProviderState(
      'session-fixture',
      resumeAt,
      { sessionDirectory },
    );
    const conversation: Conversation = {
      createdAt: 1,
      id: 'conversation-fork',
      messages: [],
      providerId: 'grok',
      providerState,
      sessionId: null,
      title: 'Fork',
      lastActivityAt: 1,
    };

    expect(service.isPendingForkConversation(conversation)).toBe(true);
    expect(service.resolveSessionIdForConversation(conversation)).toBe('session-fixture');
    expect(providerState).toEqual({
      forkSource: { resumeAt, sessionId: 'session-fixture' },
      forkSourceSessionDirectory: sessionDirectory,
    });

    Object.assign(conversation, await service.hydrateConversationHistory(conversation, vaultPath, {
      environment: { HOME: tempRoot },
    }));

    expect(conversation.messages.map(message => message.id)).toEqual([
      'user-1',
      'assistant-1',
    ]);
    expect(service.buildPersistedProviderState(conversation)).toEqual(providerState);
  });

  it.each(['missing', 'rewound'])('does not restore source history for a %s fork checkpoint', async kind => {
    if (kind === 'rewound') {
      await fs.appendFile(updatesPath, '\n' + JSON.stringify({
        method: 'session/update',
        params: {
          sessionId: 'session-fixture',
          update: { sessionUpdate: 'rewind_marker', target_prompt_index: 0 },
        },
        timestamp: 1_700_000_030,
      }));
    }
    const service = new GrokConversationHistoryService({ getWorkspace: async () => legacyGrokHistoryWorkspace() });
    const conversation = createConversation();
    conversation.sessionId = null;
    conversation.providerState = service.buildForkProviderState(
      'session-fixture',
      kind === 'missing' ? 'missing-prompt' : 'prompt-1',
      { sessionDirectory },
    );

    Object.assign(conversation, await service.hydrateConversationHistory(conversation, vaultPath, {
      environment: { HOME: tempRoot },
    }));

    expect(conversation.messages).toEqual([]);
  });

  it.each([
    ['image/png', 'image/png', 'png'],
    ['image/jpeg', 'image/jpeg', 'jpg'],
    ['IMAGE/PNG', 'image/png', 'png'],
    ['Image/JPEG', 'image/jpeg', 'jpg'],
  ])('rehydrates supported Grok image MIME %s without dropping an image-only user', async (mimeType, mediaType, extension) => {
    const imageHistory = [
      {
        content: { data: 'aGVsbG8=', mimeType, type: 'image' },
        messageId: 'user-image',
        sessionUpdate: 'user_message_chunk',
      },
      {
        content: { data: 'PHN2Zy8+', mimeType: 'image/svg+xml', type: 'image' },
        messageId: 'user-image',
        sessionUpdate: 'user_message_chunk',
      },
      {
        content: { text: 'Visible', type: 'text' },
        messageId: 'assistant-image',
        sessionUpdate: 'agent_message_chunk',
      },
      { sessionUpdate: 'turn_completed' },
    ].map((update, index) => JSON.stringify({
      method: 'session/update',
      params: { sessionId: 'session-fixture', update },
      timestamp: 700 + index,
    })).join('\n');
    await fs.writeFile(updatesPath, imageHistory, 'utf8');
    const service = new GrokConversationHistoryService({ getWorkspace: async () => legacyGrokHistoryWorkspace() });
    const conversation = createConversation();

    Object.assign(conversation, await service.hydrateConversationHistory(conversation, vaultPath, {
      environment: { HOME: tempRoot },
    }));

    expect(conversation.messages.map(message => [message.id, message.role, message.content, message.images])).toEqual([
      ['user-image', 'user', '', [{
        data: 'aGVsbG8=', id: 'grok-session-fixture-turn-0-image-0', mediaType,
        name: `Grok image 1.${extension}`, size: 5, source: 'file',
      }]],
      ['assistant-image', 'assistant', 'Visible', undefined],
    ]);
    expect(await fs.readFile(updatesPath, 'utf8')).toBe(imageHistory);
  });
});

describe('GrokConversationHistoryService on Grok Build unified', () => {
  const sessionId = 'session-long';
  let tempRoot: string;
  let grokHome: string;
  let readers: GrokReplayReader[];
  let versionRunner: ReturnType<typeof createGrokVersionRunner>;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-unified-history-'));
    grokHome = path.join(tempRoot, '.grok');
    readers = [];
  });

  afterEach(async () => {
    await Promise.all(readers.map(reader => reader.dispose()));
    vi.mocked(spawn).mockReset();
    await fs.rm(tempRoot, { force: true, recursive: true });
  });

  /** Unified keeps the session in its own store; only a load replays its history. */
  async function writeAgentHostSession(id: string, revision: string, usageFile?: string): Promise<void> {
    const directory = path.join(grokHome, 'agent-host', 'sessions', id);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'meta.json'), JSON.stringify({ schemaVersion: 1, sessionId: id, latestRootBlobIdHex: revision }));
    if (usageFile !== undefined) await fs.writeFile(path.join(directory, 'usage.json'), usageFile);
  }

  /** A Grok peer that replays the captured history of the sessions it has, as unified does before it answers a load. */
  function createGrok(): GrokNativeProcess {
    const native = new GrokNativeProcess();
    native.loadImplementation = async request => {
      if (request.sessionId === 'session-held') {
        throw new NativeRPCError(-32600, 'Invalid request', { code: 'held_by_other_process', message: 'session is open in another grok process' });
      }
      const capture = { 'session-long': unifiedReplay.long, 'session-steer': unifiedReplay.steer }[request.sessionId];
      if (!capture) throw new NativeRPCError(-32603, 'Path not found.', { code: 'FS_NOT_FOUND' });
      for (const frame of capture.replay) native.notify(frame.method, frame.params);
      return { sessionId: request.sessionId, _meta: capture.loadResponseMeta };
    };
    return native;
  }

  async function createService(native: GrokNativeProcess, idleMs?: number, version: string | null = GROK_UNIFIED_VERSION) {
    const { host } = await createProviderHostFixture({
      overrides: { getResolvedProviderCliPath: async () => 'grok' },
      settings: { providerConfigs: { grok: { enabled: true } } },
    });
    vi.mocked(spawn).mockImplementation(() => native.child);
    const runtimeHost = (host as ProviderHost).getRuntimeHost('grok');
    const replayReader = new GrokReplayReader(runtimeHost, { idleMs });
    readers.push(replayReader);
    versionRunner = createGrokVersionRunner(version);
    const cliBuild = new GrokCLIBuildDetector(runtimeHost, versionRunner);
    return new GrokConversationHistoryService({ getWorkspace: async () => ({ cliBuild, replayReader }) });
  }

  function conversation(id: string): Conversation {
    return { createdAt: 1, id: `conversation-${id}`, lastActivityAt: 1, messages: [], providerId: 'grok', sessionId: id, title: id };
  }

  it('restores history a load replays, then releases the session for the chat, reading sessions in one process', async () => {
    await writeAgentHostSession(sessionId, 'root-1');
    await writeAgentHostSession('session-steer', 'root-2');
    const native = createGrok();
    const service = await createService(native);
    const context = { environment: { GROK_HOME: grokHome } };

    const restored = await service.hydrateConversationHistory(conversation(sessionId), tempRoot, context);
    const steer = await service.hydrateConversationHistory(conversation('session-steer'), tempRoot, context);

    expect(restored.messages?.map(message => message.content).at(-1)).toBe('after-compact');
    expect(steer.messages?.map(message => message.content).at(-1)).toBe('last');
    // A plain load: metadata would make Grok rewrite the session's files.
    expect(native.loadRequests).toEqual([
      expect.not.objectContaining({ _meta: expect.anything() }), expect.not.objectContaining({ _meta: expect.anything() }),
    ]);
    // Grok leases a loaded session to its process; the chat can load it only once the reader closes it.
    expect(native.closeRequests).toEqual([{ sessionId }, { sessionId: 'session-steer' }]);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('stops the reader process once it has gone unused for its idle period, and starts a new one on demand', async () => {
    await writeAgentHostSession(sessionId, 'root-1');
    const native = createGrok();
    const service = await createService(native, 60_000);
    const context = { environment: { GROK_HOME: grokHome } };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await service.hydrateConversationHistory(conversation(sessionId), tempRoot, context);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(native.shutdownCalls).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      // Shutdown escalates to a kill once its grace period passes.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(native.shutdownCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }

    const next = createGrok();
    vi.mocked(spawn).mockImplementation(() => next.child);
    const restored = await service.hydrateConversationHistory(conversation(sessionId), tempRoot, context);
    expect(restored.messages?.length).toBeGreaterThan(0);
    expect(next.loadRequests).toHaveLength(1);
  });

  describe('a session the chat\'s own Grok process holds', () => {
    const held = () => new NativeRPCError(-32600, 'Invalid request', {
      code: 'held_by_other_process', message: 'session is open in another grok process',
    });

    function request(): ProviderExecutionRequest {
      return {
        configuration: { model: 'grok/grok-4', permissionMode: 'normal', reasoning: 'high',
          systemInstructions: { instructions: 'Be exact.', kind: 'main-agent' } },
        input: [{ text: 'Next', type: 'text' }],
        signal: new AbortController().signal,
        toolPolicy: { kind: 'provider-default' },
      };
    }

    async function collect(events: AsyncIterable<ProviderExecutionEvent>): Promise<ProviderExecutionEvent[]> {
      const collected: ProviderExecutionEvent[] = [];
      for await (const event of events) collected.push(event);
      return collected;
    }

    /** A chat that has loaded the session in its process, and a history service whose reader shares its leases. */
    async function setUp(processes: GrokNativeProcess[]) {
      await writeAgentHostSession(sessionId, 'root-1');
      const { host } = await createProviderHostFixture({
        overrides: { getResolvedProviderCliPath: async () => 'grok' },
        settings: { model: 'grok/grok-4', providerConfigs: { grok: { enabled: true, visibleModels: ['grok-4'] } } },
      });
      writeGrokCatalog(host.settings, { defaultModelId: 'grok-4', fingerprint: 'fixture', refreshedAt: 1,
        models: [{ rawId: 'grok-4', displayName: 'grok-4', supportsReasoning: true, reasoningEfforts: [] }] });
      for (const native of processes) vi.mocked(spawn).mockImplementationOnce(() => native.child);
      const runtimeHost = (host as ProviderHost).getRuntimeHost('grok');
      const sessionLeases = new GrokSessionLeases();
      const cliBuild = new GrokCLIBuildDetector(runtimeHost, createGrokVersionRunner(GROK_UNIFIED_VERSION));
      const session = new GrokExecutionBackend(runtimeHost, { cliBuild, sessionLeases }).createSession({
        interactionPort: { askUserQuestion: vi.fn(), dismissInteraction: vi.fn(), requestApproval: vi.fn() },
        lifecycle: 'persistent', nativePersistence: 'enabled',
        resumeSeed: { providerSessionId: sessionId }, workingDirectory: tempRoot,
      });
      const replayReader = new GrokReplayReader(runtimeHost, { sessionLeases });
      readers.push(replayReader);
      return { service: new GrokConversationHistoryService({ getWorkspace: async () => ({ cliBuild, replayReader }) }), session };
    }

    /**
     * Grok lends a loaded session to the process holding it until that process closes it. A process that exits
     * frees it too, but only a moment later, which is past a load sent at once.
     */
    function leasedTo(chat: GrokNativeProcess): GrokNativeProcess {
      const reader = createGrok();
      const load = reader.loadImplementation;
      reader.loadImplementation = async loadRequest => {
        const leases = chat.loadRequests.length - chat.closeRequests.length;
        if (leases > 0) throw held();
        return load(loadRequest);
      };
      return reader;
    }

    it('takes the session over from an idle chat, which loads it again in its process on its next send', async () => {
      const chat = new GrokNativeProcess();
      const reader = leasedTo(chat);
      const { service, session } = await setUp([chat, reader]);
      expect((await collect(session.execute(request()).events)).at(-1)).toMatchObject({ type: 'turn_completed' });

      const restored = await service.hydrateConversationHistory(conversation(sessionId), tempRoot, { environment: { GROK_HOME: grokHome } });

      expect(restored.messages?.at(-1)?.content).toBe('after-compact');
      expect(chat.closeRequests).toEqual([{ sessionId }]);
      expect((await collect(session.execute(request()).events)).at(-1)).toMatchObject({ type: 'turn_completed' });
      expect(chat.loadRequests).toEqual([expect.objectContaining({ sessionId }), expect.objectContaining({ sessionId })]);
      expect(chat.shutdownCalls).toBe(0);
      expect(spawn).toHaveBeenCalledTimes(2);
      await session.dispose();
    });

    it('leaves the session with a chat that is running a turn, and shows its history unavailable', async () => {
      const chat = new GrokNativeProcess();
      const reader = leasedTo(chat);
      const { service, session } = await setUp([chat, reader]);
      let answer!: () => void;
      chat.promptImplementation = () => new Promise(resolve => { answer = () => resolve({ stopReason: 'end_turn' }); });
      const run = collect(session.execute(request()).events);
      await chat.whenPrompted(1);

      const restored = await service.hydrateConversationHistory(conversation(sessionId), tempRoot, { environment: { GROK_HOME: grokHome } });

      expect(restored.messages).toEqual([expect.objectContaining({ content: expect.stringContaining('session is open in another grok process') })]);
      expect(chat.shutdownCalls).toBe(0);
      answer();
      expect((await run).at(-1)).toMatchObject({ type: 'turn_completed' });
      await session.dispose();
    });
  });

  it('observes changes through the unified store, starting no Grok process, once history has found the build', async () => {
    await writeAgentHostSession(sessionId, 'root-1');
    const native = createGrok();
    const service = await createService(native);
    const context = { environment: { GROK_HOME: grokHome } };
    // Without a known build there is no telling which store to read.
    expect(await service.readNativeHistoryRevision(conversation(sessionId), tempRoot, context)).toBeNull();
    await service.hydrateConversationHistory(conversation(sessionId), tempRoot, context);
    vi.mocked(spawn).mockClear();
    const versionChecks = versionRunner.requests.length;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Past the time a detected build is reused for.
      vi.setSystemTime(Date.now() + 60_000);
      const before = await service.readNativeHistoryRevision(conversation(sessionId), tempRoot, context);
      await writeAgentHostSession(sessionId, 'root-2');
      const after = await service.readNativeHistoryRevision(conversation(sessionId), tempRoot, context);

      expect(before).not.toBeNull();
      expect(after).not.toBeNull();
      expect(after).not.toBe(before);
    } finally {
      vi.useRealTimers();
    }
    expect(spawn).not.toHaveBeenCalled();
    expect(versionRunner.requests).toHaveLength(versionChecks);
  });

  it('keeps the binding of a session Grok does not have, and shows why held history is unavailable', async () => {
    await writeAgentHostSession('session-gone', 'root-1');
    await writeAgentHostSession('session-held', 'root-1');
    const native = createGrok();
    const service = await createService(native);
    const context = { environment: { GROK_HOME: grokHome } };

    const missing = await service.hydrateConversationHistory(conversation('session-gone'), tempRoot, context);
    const held = await service.hydrateConversationHistory(conversation('session-held'), tempRoot, context);

    expect(missing.messages).toEqual([]);
    expect(missing.sessionId).toBe('session-gone');
    expect(held.messages).toEqual([expect.objectContaining({
      role: 'assistant', content: expect.stringContaining('session is open in another grok process'),
    })]);
    expect(held.sessionId).toBe('session-held');
  });

  it('reads every session through Grok\'s load once the CLI is unified, not 1.x files left behind', async () => {
    const legacyDirectory = path.join(grokHome, 'sessions', encodeGrokSessionCwd(tempRoot), sessionId);
    await fs.mkdir(legacyDirectory, { recursive: true });
    await fs.writeFile(path.join(legacyDirectory, 'updates.jsonl'), JSON.stringify({ method: 'session/update', timestamp: 1, params: {
      sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Stale 1.x copy' }, _meta: { promptIndex: 0 } },
    } }) + '\n');
    const native = createGrok();
    const service = await createService(native);

    const restored = await service.hydrateConversationHistory(conversation(sessionId), tempRoot, { environment: { GROK_HOME: grokHome } });

    expect(native.loadRequests).toEqual([expect.objectContaining({ sessionId })]);
    expect(restored.messages?.at(-1)?.content).toBe('after-compact');
  });

  it('says so when Grok replays only part of the history', async () => {
    await writeAgentHostSession(sessionId, 'root-1');
    const native = createGrok();
    const load = native.loadImplementation;
    native.loadImplementation = async request => ({
      ...await load(request) as Record<string, unknown>, _meta: { 'x.ai/resumeQuality': { replay_disposition: 'truncated' } },
    });
    const service = await createService(native);

    const restored = await service.hydrateConversationHistory(conversation(sessionId), tempRoot, { environment: { GROK_HOME: grokHome } });

    expect(restored.messages?.[0]).toMatchObject({ role: 'assistant', content: expect.stringContaining('part') });
    expect(restored.messages?.at(-1)?.content).toBe('after-compact');
  });

  describe('reply speed', () => {
    interface TurnUsageCapture {
      readonly replay: readonly { readonly method: string; readonly params: Record<string, unknown> }[];
      readonly usageFile: unknown;
    }

    /** A Grok peer that replays one captured session. */
    async function restore(id: string, capture: TurnUsageCapture, usageFile = JSON.stringify(capture.usageFile)) {
      await writeAgentHostSession(id, 'root-1', usageFile);
      const native = new GrokNativeProcess();
      native.loadImplementation = async () => {
        for (const frame of capture.replay) native.notify(frame.method, frame.params);
        return { sessionId: id, _meta: { 'x.ai/resumeQuality': { replay_disposition: 'full' } } };
      };
      const service = await createService(native);
      const restored = await service.hydrateConversationHistory(conversation(id), tempRoot, { environment: { GROK_HOME: grokHome } });
      return restored.messages?.filter(message => message.assistantMessageId).map(message => message.turnStats);
    }

    // Each figure is a usage.json turn's output over its end less its first prompt's replayed time (live, from Grok's
    // own clock, 30 to 80 ms longer).
    // A rewind replays the prompts it keeps as before.
    const rewound = { ...turnUsage.rewound, replay: [...turnUsage.usage.replay.slice(0, turnUsage.rewound.keeps), ...turnUsage.rewound.replay] };
    const BEFORE_REWIND = [
      { outputTokens: 177, durationMs: 3_362 },
      { outputTokens: 107, durationMs: 3_360 },
      // The steered prompt and its steer ran as one Grok turn, which the steer's reply shows, as it did live.
      undefined,
      { outputTokens: 249, durationMs: 14_824 },
      // The main agent's alone: its subagent's 81 are a record of their own.
      { outputTokens: 615, durationMs: 11_371 },
    ];

    it.each([
      ['a tool call, a steer, a subagent and Grok\'s own turn', 'session-usage', turnUsage.usage, [
        ...BEFORE_REWIND,
        { outputTokens: 626, durationMs: 10_040 },
        // Grok's own turn, which showed none live.
        undefined,
        { outputTokens: 46, durationMs: 1_354 },
      ]],
      ['a rewind, whose dropped turns usage.json keeps', 'session-usage', rewound, [
        ...BEFORE_REWIND,
        { outputTokens: 17, durationMs: 1_867 },
      ]],
      // A stopped prompt shows none live; Grok records it with no output.
      ['a stopped prompt', 'session-stopped', turnUsage.stopped, [
        { outputTokens: 29, durationMs: 2_927 },
        undefined,
        { outputTokens: 51, durationMs: 2_540 },
      ]],
      // `/compact` is a turn of no prompt, whose marker follows the reply before it.
      ['a compaction', 'session-compacted', turnUsage.compacted, [
        { outputTokens: 229, durationMs: 4_182 },
        { outputTokens: 83, durationMs: 2_143 },
      ]],
    ])('restores each reply\'s speed from Grok\'s record of its turns, after %s', async (_label, id, capture, expected) => {
      expect(await restore(id, capture)).toEqual(expected);
    });

    it.each([
      ['half written', JSON.stringify(turnUsage.stopped.usageFile).slice(0, 200)],
      // Leaving it out would give its prompt's reply the next turn's figure.
      ['missing a turn\'s end', JSON.stringify({ ...turnUsage.stopped.usageFile, turns: turnUsage.stopped.usageFile.turns.map(
        (turn, index) => (index === 1 ? { ...turn, endedAt: 'never' } : turn)) })],
    ])('restores no speed when the record of turns is %s', async (_label, usageFile) => {
      expect(await restore('session-stopped', turnUsage.stopped, usageFile)).toEqual([undefined, undefined, undefined]);
    });

    it('restores no speed for a prompt without its replayed time', async () => {
      const capture = structuredClone(turnUsage.stopped);
      const prompt = capture.replay.find(frame => (frame.params.update as { content?: { text?: string } }).content?.text === 'Reply with: three');
      delete (prompt!.params._meta as { agentTimestampMs?: number }).agentTimestampMs;

      expect(await restore('session-stopped', capture)).toEqual([{ outputTokens: 29, durationMs: 2_927 }, undefined, undefined]);
    });
  });

  it.each([
    ['the CLI does not report its version', 'version'],
    ['the Grok workspace cannot start', 'workspace'],
  ] as const)('shows history unavailable, starting no Grok, when %s', async (_label, missing) => {
    await writeAgentHostSession(sessionId, 'root-1');
    const native = createGrok();
    const service = missing === 'version'
      ? await createService(native, undefined, null)
      : new GrokConversationHistoryService({ getWorkspace: async () => null });
    const context = { environment: { GROK_HOME: grokHome } };

    const restored = await service.hydrateConversationHistory(conversation(sessionId), tempRoot, context);

    expect(restored.messages).toEqual([expect.objectContaining({ role: 'assistant', content: expect.stringContaining('version') })]);
    expect(restored.sessionId).toBe(sessionId);
    expect(await service.readNativeHistoryRevision(conversation(sessionId), tempRoot, context)).toBeNull();
    expect(spawn).not.toHaveBeenCalled();
  });
});

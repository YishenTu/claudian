// @test-ci {"native":true}
import { collect as collectEvents, deferred } from '@test/helpers/async';
import { buildSDKMessage } from '@test/helpers/sdkMessages';
import { unconfiguredSessionTools } from '@test/helpers/sessionToolPort';
const mockFS = await import('node:fs/promises');

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import * as sdkModule from '@anthropic-ai/claude-agent-sdk';
import { capturedSelectionPrompt, capturedSelections } from '@test/helpers/capturedSelections';
import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { answerApproval } from '@test/helpers/features/chat/approvalDecisionOptions';
import { createProviderRecoveryTestHarness } from '@test/helpers/features/chat/ProviderRecoveryTestHarness';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { testTime } from '@test/helpers/testClock';
import type { Mock, Mocked } from 'vitest';

import {
  type ProviderExecutionEvent,
  ProviderExecutionLifecycleRegistry,
  type ProviderExecutionRequest,
  type ProviderInteractionPort,
  type ProviderSessionConfig,
  type ProviderSessionEvent,
  type ProviderSessionSnapshot,
} from '@/core/execution';
import * as env from '@/core/process/env';
import { ProviderModelUnavailableError } from '@/core/providers/models/ProviderModelUnavailableError';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { Conversation } from '@/core/types';
import { ChatExecutionCoordinator } from '@/features/chat/execution/ChatExecutionCoordinator';
import { t } from '@/i18n/i18n';
import { createClaudeWorkspaceServices } from '@/providers/claude/app/ClaudeWorkspaceServices';
import { ClaudeExecutionBackend } from '@/providers/claude/execution/ClaudeExecutionBackend';
import { ClaudeExecutionSession } from '@/providers/claude/execution/ClaudeExecutionSession';
import * as historyStore from '@/providers/claude/history/ClaudeHistoryStore';
import { readSDKSessionRevision } from '@/providers/claude/history/sdkSessionRevision';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { assertClaudeModelAvailable } from '@/providers/claude/runtime/ClaudeModelAvailability';
import { getClaudeProviderSettings, updateClaudeProviderSettings } from '@/providers/claude/settings';
import { codexProviderRegistration } from '@/providers/codex/registration';

// Codex is registered so another provider can own the active settings.
registerProviderModules([claudeProviderRegistration, codexProviderRegistration]);

const sdkMock = sdkModule as unknown as typeof import('@test/__mocks__/claude-agent-sdk');
const {
  createFailingPersistentQuery, createIdlePersistentQuery, createInputDrivenQuery,
  createPromptDrivenPersistentQuery, createScriptedPersistentQuery, createThrowingPersistentQuery,
  getNativePromptText, receiveInput,
} = sdkMock;
type ScriptedQuery = import('@test/__mocks__/claude-agent-sdk').ScriptedQuery;

function createInteractionPort(): Mocked<ProviderInteractionPort> {
  return {
    requestApproval: vi.fn().mockImplementation(async (request) => answerApproval(request, 'allow')),
    askUserQuestion: vi.fn().mockImplementation(async (request) => ({
      interactionId: request.interactionId,
      answers: { choice: 'yes' },
    })),
    dismissInteraction: vi.fn(),
  };
}

let sharedVault: DesktopVault;
beforeAll(async () => { sharedVault = await DesktopVault.create(); });
afterAll(async () => { await sharedVault.dispose(); });

async function createHost({ writesSettings = false, enableChrome = false } = {}) {
  return createProviderHostFixture({
    vault: writesSettings ? undefined : sharedVault,
    beforePersist: writesSettings ? undefined : () => { throw new Error('Unexpected write in a read-only host fixture'); },
    settings: {
      providerConfigs: { claude: {
        ...claudeCatalogFixture(['claude-sonnet-4-5', 'claude-opus-4-6', 'claude-haiku-4-5', 'custom-model', 'custom-model-a', 'custom-model-b'], ['low', 'medium', 'high']),
        enableChrome,
      } },
      model: 'claude-sonnet-4-5', permissionMode: 'ask', effortLevel: 'medium',
      mediaFolder: 'media', systemPrompt: '', userName: '',
    },
    overrides: { workingDirectory: '/vault', getResolvedProviderCliPath: vi.fn(async () => '/bin/claude') },
  });
}

/** Counts the configuration transactions Claude's runtime commits through the host. */
function countConfigWrites(host: ProviderHost): { readonly count: number } {
  const runtimeHost = host.getRuntimeHost('claude');
  const counter = { count: 0 };
  const counted: ProviderRuntimeHost = Object.create(runtimeHost, {
    updateConfig: {
      value: async (mutation: Parameters<ProviderRuntimeHost['updateConfig']>[0]) => {
        const written = await runtimeHost.updateConfig(mutation);
        if (written) counter.count += 1;
        return written;
      },
    },
  });
  host.getRuntimeHost = () => counted;
  return counter;
}

function createConfig(
  overrides: Partial<ProviderSessionConfig> = {},
): ProviderSessionConfig {
  return {
    lifecycle: 'persistent',
    nativePersistence: 'enabled',
    workingDirectory: '/vault',
    interactionPort: createInteractionPort(),
    ...overrides,
  };
}

function createRequest(
  overrides: Partial<ProviderExecutionRequest> = {},
): ProviderExecutionRequest {
  return {
    input: [{ type: 'text', text: 'Hello' }],
    configuration: {
      systemInstructions: { kind: 'main-agent' as const, instructions: 'Main Agent prompt.' },
      model: 'claude-sonnet-4-5',
      reasoning: 'medium',
      permissionMode: 'ask',
    },
    toolPolicy: { kind: 'provider-default' },
    signal: new AbortController().signal,
    ...overrides,
  };
}

beforeEach(() => {
  sdkMock.resetMockMessages();
});

function getNativeInputs(): readonly sdkModule.SDKUserMessage[] {
  return sdkMock.getReceivedMessages();
}

function getEncodedPrompts(): string[] {
  return getNativeInputs().map(getNativePromptText);
}

/** A native query consumes its input independently while an output script waits on barriers. */

describe('ClaudeExecutionBackend', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sdkMock.resetMockMessages();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['native diagnostic', true, 'Authentication failed: refresh your credentials.', 'Authentication failed: refresh your credentials.'],
    ['empty native error', true, '', 'Claude Code reported an error result.'],
    ['ordinary successful result', false, 'Error: this is an example in the answer.', undefined],
  ] as const)('honors the terminal result error flag (%s)', async (_label, isError, result, expectedError) => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-result' },
      { type: 'result', subtype: 'success', is_error: isError, result },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
    try {
      const events = await collectEvents(session.execute(createRequest()).events);
      expect(events.at(-1)).toMatchObject(expectedError
        ? { type: 'execution_error', message: expectedError, recoverable: true }
        : { type: 'turn_completed' });
      expect(events.filter(event => event.type === 'execution_error')).toHaveLength(expectedError ? 1 : 0);
      expect(events.filter(event => event.type === 'turn_completed')).toHaveLength(expectedError ? 0 : 1);
      expect(session.getSnapshot().status).not.toBe('executing');
    } finally {
      await session.dispose();
    }
  });

  it('waits for the persistent query to finish for every concurrent disposal caller', async () => {
    const end = deferred<null>();
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'shutdown' },
      { type: 'result', subtype: 'success' },
      end.promise,
    ]);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());
    try {
      await collectEvents(session.execute(createRequest()).events);
      const statusAtSettlement: string[] = [];
      const dispose = () => session.dispose().then(() => { statusAtSettlement.push(session.getSnapshot().status); });
      const closing = Promise.all([dispose(), dispose()]);
      expect(sdkMock.getLastResponse()?.interrupt).toHaveBeenCalledTimes(1);
      // The query has not ended. A macrotask bounds the settlement that must not happen.
      await new Promise(resolve => setImmediate(resolve));
      expect(statusAtSettlement).toEqual([]);
      end.resolve(null);
      await closing;
      expect(statusAtSettlement).toEqual(['disposed', 'disposed']);
    } finally {
      end.resolve(null);
      await session.dispose();
    }
  });

  it('does not publish a second error for a result after its synthetic assistant failure', async () => {
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-result' },
      { type: 'assistant', error: 'model_not_found', message: { model: '<synthetic>', content: [
        { type: 'text', text: 'The selected model is unavailable.' },
      ] } },
      { type: 'result', subtype: 'success', is_error: true, result: 'The selected model is unavailable.' },
    ]]);
    vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
      .mockResolvedValueOnce(receiveInput(query) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
    const sessionEvents: ProviderSessionEvent[] = [];
    session.onEvent(event => sessionEvents.push(event));
    try {
      const events = await collectEvents(session.execute(createRequest()).events);
      expect(events.filter(event => event.type === 'execution_error')).toHaveLength(1);
      await query.finished;
      expect(sessionEvents.filter(event => event.type === 'session_error'
        && event.message === 'The selected model is unavailable.')).toEqual([]);
    } finally {
      await session.dispose();
    }
  });

  it('ends an automatic background response as failed when its native result has is_error set', async () => {
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-result' },
      { type: 'result', subtype: 'success', is_error: false, result: '' },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Automatic response.' }] } },
      { type: 'result', subtype: 'success', is_error: true, result: 'API error: model unavailable.' },
    ]]);
    vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
      .mockResolvedValueOnce(receiveInput(query) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
    const sessionEvents: ProviderSessionEvent[] = [];
    session.onEvent(event => sessionEvents.push(event));
    try {
      const events = await collectEvents(session.execute(createRequest()).events);
      expect(events.at(-1)?.type).toBe('turn_completed');
      await query.finished;
      expect(sessionEvents).toContainEqual(expect.objectContaining({ type: 'text_delta', text: 'Automatic response.' }));
      expect(sessionEvents.filter(event => event.type === 'session_error' && event.message === 'API error: model unavailable.'))
        .toHaveLength(1);
      expect(sessionEvents.filter(event => event.type === 'background_turn_completed')).toEqual([
        expect.objectContaining({ reason: 'provider-ended' }),
      ]);
    } finally {
      await session.dispose();
    }
  });

  it('restarts the query when session-tool attachment presence changes', async () => {
    let sessionTools: ProviderSessionConfig['sessionTools'];
    const config = createConfig();
    Object.defineProperty(config, 'sessionTools', { get: () => sessionTools });
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(config);
    try {
      await collectEvents(session.execute(createRequest()).events);
      expect(sdkMock.getLastOptions()?.mcpServers).toBeUndefined();
      sessionTools = { ...unconfiguredSessionTools, list: async () => ({ sessions: [] }) };
      await collectEvents(session.execute(createRequest()).events);
      expect(sdkMock.getQueryCallCount()).toBe(2);
      expect(sdkMock.getLastOptions()?.mcpServers).toHaveProperty('claudian_sessions');
      sessionTools = undefined;
      await collectEvents(session.execute(createRequest()).events);
      expect(sdkMock.getQueryCallCount()).toBe(3);
      expect(sdkMock.getLastOptions()?.mcpServers).toBeUndefined();
    } finally { await session.dispose(); }
  });

  it('passes Node-backed CLI paths to the SDK even when Node discovery misses', async () => {
    vi.spyOn(env, 'findNodeExecutable').mockReturnValue(null);
    const { host } = await createHost();
    vi.mocked(host.getResolvedProviderCliPath).mockResolvedValue('/npm/claude/cli-wrapper.cjs');
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude')).createSession(createConfig());

    try {
      await collectEvents(session.execute(createRequest()).events);

      expect(sdkMock.getQueryCallCount()).toBe(1);
      expect(sdkMock.getLastOptions()?.pathToClaudeCodeExecutable).toBe('/npm/claude/cli-wrapper.cjs');
    } finally {
      await session.dispose();
    }
  });

  it('executes a migrated family alias using its enabled model and effort metadata', async () => {
    const { host, settings } = await createHost();
    settings.providerConfigs = { claude: {
      discoveredModels: [
        { value: 'claude-fable-5-10', label: 'Selected', description: '', supportedEffortLevels: ['high'] },
        { value: 'claude-fable-6-0', label: 'Unselected', description: '', supportedEffortLevels: ['low'] },
      ],
      visibleModels: ['claude-fable-5-10'],
    } };
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude')).createSession(createConfig());
    const request = createRequest();
    try {
      const events = await collectEvents(session.execute({
        ...request, configuration: { ...request.configuration, model: 'fable', reasoning: 'high' },
      }).events);
      expect(events).not.toContainEqual(expect.objectContaining({ type: 'execution_error' }));
      expect(sdkMock.getLastOptions()?.model).toBe('claude-fable-5-10');
      expect(sdkMock.getLastOptions()?.effort).toBe('high');
    } finally {
      await session.dispose();
    }
  });

  // The availability guard reads the stored model before encoding, so the request names its model.
  it('falls back to Claude\'s own saved effort and permission while another provider owns the current ones', async () => {
    const { host } = await createHost();
    Object.assign(host.settings, {
      settingsProvider: 'codex',
      providerConfigs: { ...host.settings.providerConfigs, codex: { enabled: true } },
      model: 'gpt-5.4',
      effortLevel: 'xhigh',
      permissionMode: 'yolo',
      savedProviderModel: { claude: 'claude-opus-4-6' },
      savedProviderEffort: { claude: 'low' },
      savedProviderPermissionMode: { claude: 'acceptEdits' },
    });
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude')).createSession(createConfig());
    const request = createRequest();
    try {
      const events = await collectEvents(session.execute({
        ...request,
        configuration: { ...request.configuration, model: 'claude-opus-4-6', reasoning: undefined, permissionMode: undefined },
      }).events);
      expect(events).not.toContainEqual(expect.objectContaining({ type: 'execution_error' }));
      expect(sdkMock.getLastOptions()).toMatchObject({
        model: 'claude-opus-4-6',
        effort: 'low',
        permissionMode: 'acceptEdits',
      });
    } finally {
      await session.dispose();
    }
  });

  it('rejects a bare alias whose exact SDK identity exists but is unselected', async () => {
    const { host, settings } = await createHost();
    settings.providerConfigs = { claude: {
      discoveredModels: [
        { value: 'opus', label: 'Opus', description: '' },
        { value: 'opus[1m]', label: 'Opus 1M', description: '' },
      ],
      visibleModels: ['opus[1m]'],
    } };
    expect(() => assertClaudeModelAvailable(host.getRuntimeHost('claude'), 'opus')).toThrow(ProviderModelUnavailableError);
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude')).createSession(createConfig());
    const request = createRequest();
    const events = await collectEvents(session.execute({
      ...request, configuration: { ...request.configuration, model: 'opus' },
    }).events);
    expect(events).toContainEqual(expect.objectContaining({ type: 'execution_error', category: 'configuration' }));
    expect(sdkMock.getQueryCallCount()).toBe(0);
    await session.dispose();
  });

  it('rejects ambiguous saved model identities even if only one matching row is enabled', async () => {
    const { host, settings } = await createHost();
    settings.providerConfigs = { claude: {
      discoveredModels: ['sonnet', 'opus'].map(value => ({ value, label: value, description: '', resolvedModel: 'gateway-model' })),
      visibleModels: ['sonnet'],
    } };
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude')).createSession(createConfig());
    const request = createRequest();
    const events = await collectEvents(session.execute({
      ...request, configuration: { ...request.configuration, model: 'gateway-model' },
    }).events);
    expect(events).toContainEqual(expect.objectContaining({ type: 'execution_error', category: 'configuration' }));
    expect(JSON.stringify(events)).toContain('selected Claude Code model is unavailable');
    expect(JSON.stringify(events)).toContain('Open Claudian settings → Claude Code');
    expect(sdkMock.getQueryCallCount()).toBe(0);
    await session.dispose();
  });

  it('keeps native success when cancellation arrives during stats loading', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-throughput-'));
    const vaultPath = path.resolve('/vault');
    const directory = path.join(home, 'projects', vaultPath.replace(/[^a-zA-Z0-9]/g, '-'));
    await fs.mkdir(directory, { recursive: true });
    const sessionFile = path.join(directory, 'session-1.jsonl');
    await fs.writeFile(sessionFile, [
      { type: 'user', uuid: 'u', timestamp: testTime(), message: { content: 'Work' } },
      { type: 'assistant', uuid: 'a', parentUuid: 'u', timestamp: testTime({ milliseconds: 2500 }),
        message: { id: 'response', stop_reason: 'end_turn', usage: { output_tokens: 125 }, content: [{ type: 'text', text: 'Done' }] } },
    ].map(record => JSON.stringify(record)).join('\n'));
    const { host } = await createHost();
    updateClaudeProviderSettings(host.settings, { environmentVariables: `CLAUDE_CONFIG_DIR=${home}` });
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'assistant', uuid: 'a', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Done' }] } },
      { type: 'result', subtype: 'success', duration_ms: 3000, usage: { output_tokens: 125 } },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude')).createSession(createConfig());
    const readStarted = deferred<void>();
    const releaseRead = deferred<void>();
    const nativeRead = fs.readFile;
    vi.spyOn(mockFS, 'readFile').mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]) === sessionFile) {
        readStarted.resolve();
        await releaseRead.promise;
      }
      return nativeRead(...args);
    }) as typeof fs.readFile);
    const nativeOpen = fs.open;
    vi.spyOn(mockFS, 'open').mockImplementation(async (...args) => {
      if (String(args[0]) === sessionFile) {
        readStarted.resolve();
        await releaseRead.promise;
      }
      return nativeOpen(...args);
    });
    try {
      const run = session.execute(createRequest());
      const eventPromise = collectEvents(run.events);
      await readStarted.promise;
      expect(session.getSnapshot().status).toBe('executing');
      run.cancel();
      releaseRead.resolve();
      const events = await eventPromise;
      const replay = await historyStore.loadSDKSessionMessages('/vault', 'session-1', undefined, sessionFile);
      expect(events.at(-1)).toMatchObject({ type: 'turn_completed', turnStats: { outputTokens: 125, durationMs: 2500 } });
      expect(events.at(-1)).toMatchObject({ turnStats: replay.messages.at(-1)?.turnStats });
    } finally {
      releaseRead.resolve();
      await session.dispose();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('disables native mode-switching and task-list tools in the SDK execution policy', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());

    await collectEvents(session.execute(createRequest()).events);

    expect(sdkMock.getLastOptions()?.disallowedTools).toEqual([
      'EnterPlanMode',
      'ExitPlanMode',
      'TodoWrite',
      'TaskCreate',
      'TaskGet',
      'TaskList',
      'TaskUpdate',
      'Task(statusline-setup)',
    ]);
  });

  it.each([
    ['bypassPermissions', 'yolo', 'manual'],
    ['default', 'manual', 'acceptEdits'],
    ['acceptEdits', 'acceptEdits', 'manual'],
    ['auto', 'auto', 'manual'],
  ])('normalizes native permission %o to %s in execution events', async (nativeMode, permissionMode, launchedMode) => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1', permissionMode: nativeMode },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());
    const request = createRequest();

    const events = await collectEvents(session.execute({
      ...request, configuration: { ...request.configuration, permissionMode: launchedMode },
    }).events);

    expect(events).toContainEqual(expect.objectContaining({
      type: 'permission_mode_changed',
      permissionMode,
      scope: expect.objectContaining({ kind: 'requested', sessionInstanceId: session.sessionInstanceId }),
      snapshot: expect.objectContaining({ providerId: 'claude', providerSessionId: 'session-1' }),
    }));
  });

  it.each([
    ['yolo', 'bypassPermissions'],
    ['manual', 'default'],
    ['acceptEdits', 'acceptEdits'],
    ['auto', 'auto'],
  ])('reports no change when native init echoes the launched %s mode', async (permissionMode, nativeMode) => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1', permissionMode: nativeMode },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());
    const request = createRequest();

    const events = await collectEvents(session.execute({
      ...request, configuration: { ...request.configuration, permissionMode },
    }).events);

    expect(sdkMock.getLastOptions()?.permissionMode).toBe(nativeMode);
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'permission_mode_changed' }));
  });

  it.each(['dontAsk', 'delegate', 'plan', 'future-mode', 'yolo', '', null, false])(
    'reports no permission mode for unsupported native permission %o',
    async (nativeMode) => {
      sdkMock.setMockMessages([
        { type: 'system', subtype: 'init', session_id: 'session-1', permissionMode: nativeMode },
        { type: 'result', subtype: 'success' },
      ], { appendResult: false });
      const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
        .createSession(createConfig());

      const events = await collectEvents(session.execute(createRequest()).events);

      expect(events).not.toContainEqual(expect.objectContaining({ type: 'permission_mode_changed' }));
    },
  );

  it.each(['persistent', 'ephemeral'] as const)(
    'keeps pushed commands over delayed initialization metadata in a %s session',
    async (lifecycle) => {
      const metadata = deferred<sdkModule.SlashCommand[]>();
      const finish = deferred<unknown>();
      const query = createScriptedPersistentQuery([[
        { type: 'system', subtype: 'init', session_id: 'session-1' },
        {
          type: 'system', subtype: 'commands_changed',
          commands: [{ name: 'new-command', description: 'New command', argumentHint: '' }],
        },
        finish.promise,
      ]]);
      query.supportedCommands.mockReturnValue(metadata.promise);
      vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
        .mockResolvedValueOnce((() => query) as unknown as typeof sdkModule.query);
      const { host } = await createHost();
      const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude'))
        .createSession(createConfig({ lifecycle }));
      const events = collectEvents(session.execute(createRequest()).events);
      try {
        await waitFor(() => query.supportedCommands.mock.calls.length > 0);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(session.getCommandSnapshot())
          .toEqual([expect.objectContaining({ name: 'new-command' })]);
        metadata.resolve([{ name: 'old-command', description: 'Old command', argumentHint: '' }]);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(session.getCommandSnapshot())
          .toEqual([expect.objectContaining({ name: 'new-command' })]);
      } finally {
        finish.resolve({ type: 'result', subtype: 'success' });
        await events;
        await session.dispose();
      }
    },
  );

  it('writes a live session model list back once and leaves unchanged catalogs alone', async () => {
    const { host, lifecycle: registry } = await createHost({ writesSettings: true });
    vi.spyOn(host, 'notifyProviderChatOptionsChanged');
    const writes = countConfigWrites(host);
    const services = await createClaudeWorkspaceServices(host, { commandProbe: async () => [], catalogProbe: vi.fn() });
    const publications: Array<Promise<void>> = [];
    const backend = new ClaudeExecutionBackend(host.getRuntimeHost('claude'), {
      publishSessionCatalog: catalog => {
        const publication = services.publishSessionCatalog(catalog);
        publications.push(publication);
        return publication;
      },
    });
    const reported = getClaudeProviderSettings(host.settings).discoveredModels.map(model => ({
      value: model.value, displayName: model.label, description: model.description,
      supportedEffortLevels: model.supportedEffortLevels,
    }));
    sdkMock.setMockSupportedModels([
      ...reported,
      { value: 'claude-fable-6-0', displayName: 'Fable 6', description: 'Newest', supportedEffortLevels: ['low', 'high'] },
    ]);

    try {
      for (let sessionIndex = 1; sessionIndex <= 2; sessionIndex += 1) {
        const session = backend.createSession(createConfig());
        await collectEvents(session.execute(createRequest()).events);
        await waitFor(() => publications.length === sessionIndex);
        await Promise.all(publications);
        await session.dispose();
        expect(writes.count).toBe(1);
      }
      expect(getClaudeProviderSettings(host.settings).discoveredModels).toContainEqual({
        value: 'claude-fable-6-0',
        label: 'Fable 6',
        description: 'Newest',
        reasoningMetadataResolved: true,
        supportedEffortLevels: ['low', 'high'],
      });
      expect(host.notifyProviderChatOptionsChanged).toHaveBeenCalledTimes(1);
      expect(host.notifyProviderChatOptionsChanged).toHaveBeenCalledWith('claude');
    } finally {
      await services.dispose();
      await registry.dispose();
    }
  });

  it('writes live session output styles back once while keeping the stored model list', async () => {
    const { host, lifecycle: registry } = await createHost({ writesSettings: true });
    vi.spyOn(host, 'notifyProviderChatOptionsChanged');
    const writes = countConfigWrites(host);
    const services = await createClaudeWorkspaceServices(host, { commandProbe: async () => [], catalogProbe: vi.fn() });
    const publications: Array<Promise<void>> = [];
    const backend = new ClaudeExecutionBackend(host.getRuntimeHost('claude'), {
      publishSessionCatalog: catalog => {
        const publication = services.publishSessionCatalog(catalog);
        publications.push(publication);
        return publication;
      },
    });
    const storedModels = getClaudeProviderSettings(host.settings).discoveredModels;
    sdkMock.setMockOutputStyles(['default', 'Concise', 'My Style']);

    try {
      for (let sessionIndex = 1; sessionIndex <= 2; sessionIndex += 1) {
        const session = backend.createSession(createConfig());
        await collectEvents(session.execute(createRequest()).events);
        await waitFor(() => publications.length === sessionIndex);
        await Promise.all(publications);
        await session.dispose();
        expect(writes.count).toBe(1);
      }
      expect(getClaudeProviderSettings(host.settings)).toMatchObject({
        discoveredOutputStyles: ['default', 'Concise', 'My Style'],
        discoveredModels: storedModels,
      });
    } finally {
      await services.dispose();
      await registry.dispose();
    }
  });

  it('creates a persistent session that normalizes SDK output and publishes commands', async () => {
    sdkMock.setMockSupportedCommands([
      { name: 'review', description: 'Review changes', argumentHint: '[path]' },
      { name: 'pdf', description: 'Work with PDFs', argumentHint: '' },
    ]);
    sdkMock.setMockMessages([
      {
        type: 'system',
        subtype: 'init',
        session_id: 'native-session',
        agents: ['Explore'],
        skills: ['documents:pdf'],
      },
      {
        type: 'stream_event',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: 'Hello' },
        },
      },
      {
        type: 'assistant',
        uuid: 'assistant-1',
        message: {
          content: [{ type: 'text', text: 'Hello' }],
        },
      },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());

    const commandSnapshots: unknown[] = [];
    session.onEvent(event => {
      if (event.type === 'commands_changed') commandSnapshots.push(session.getCommandSnapshot());
    });
    const run = session.execute(createRequest());
    const events = await collectEvents(run.events);

    expect(events.map(({ scope }) => scope.sequence)).toEqual(
      events.map((_, index) => index + 1),
    );
    expect(new Set(events.map(({ scope }) => (
      scope.kind === 'requested'
        ? `${scope.sessionInstanceId}:${scope.executionId}:${scope.turnId}`
        : 'unexpected'
    )))).toHaveProperty('size', 1);
    expect(events.map(({ type }) => type)).toEqual([
      'session_state_changed',
      'session_state_changed',
      'turn_started',
      'user_message_started',
      'assistant_message_started',
      'text_delta',
      'session_state_changed',
      'turn_completed',
    ]);
    expect(events.filter(({ type }) => type === 'text_delta')).toEqual([
      expect.objectContaining({ text: 'Hello' }),
    ]);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'turn_started',
      accepted: true,
      nativeUserMessageId: expect.any(String),
    }));
    expect(events.at(-1)).toEqual(expect.objectContaining({
      type: 'turn_completed',
      nativeAssistantId: 'assistant-1',
    }));
    expect(session.getSnapshot()).toEqual(expect.objectContaining({
      providerId: 'claude',
      providerSessionId: 'native-session',
      status: 'idle',
      providerState: expect.objectContaining({
        providerSessionId: 'native-session',
      }),
    }));
    expect(session.getSnapshot().providerStateDeletes).toBeUndefined();
    await Promise.resolve();
    expect(commandSnapshots).toContainEqual([
      {
        id: 'sdk:review',
        name: 'review',
        description: 'Review changes',
        argumentHint: '[path]',
        content: '',
        source: 'sdk',
        kind: 'command',
      },
      {
        id: 'sdk:pdf',
        name: 'pdf',
        description: 'Work with PDFs',
        argumentHint: '',
        content: '',
        source: 'sdk',
        kind: 'skill',
      },
    ]);
  });

  it('starts fresh without a rewind checkpoint once the resume binding was cleared', async () => {
    // Cleared resume state (#1651): the rewind checkpoint survives, but there is no session to resume.
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'fresh-session' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig({
        resumeSeed: {
          resumeCheckpoint: 'assistant-checkpoint',
          providerState: { previousProviderSessionIds: ['retired-session'] },
        },
      }));

    await collectEvents(session.execute(createRequest()).events);

    const options = sdkMock.getLastOptions();
    expect(options).not.toHaveProperty('resume');
    expect(options).not.toHaveProperty('resumeSessionAt');
    expect(session.getSnapshot().providerSessionId).toBe('fresh-session');
  });

  it('resumes and materializes a pending fork without losing opaque provider state', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'forked-session' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig({
        resumeSeed: {
          providerState: {
            unknownFutureField: { keep: true },
            forkSource: {
              sessionId: 'source-session',
              resumeAt: 'assistant-checkpoint',
            },
          },
        },
      }));

    const events = await collectEvents(session.execute(createRequest()).events);

    expect(sdkMock.getLastOptions()).toEqual(expect.objectContaining({
      resume: 'source-session',
      resumeSessionAt: 'assistant-checkpoint',
      forkSession: true,
    }));
    const snapshot = session.getSnapshot();
    expect(snapshot.providerState).toEqual(expect.objectContaining({
      unknownFutureField: { keep: true },
      providerSessionId: 'forked-session',
    }));
    expect(snapshot.providerState).not.toHaveProperty('forkSource');
    expect(snapshot.providerStateDeletes).toEqual(['forkSource']);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.providerState)).toBe(true);
    expect(Object.isFrozen(snapshot.providerStateDeletes)).toBe(true);
    expect(() => {
      (snapshot.providerStateDeletes as string[]).push('unknownFutureField');
    }).toThrow(TypeError);
    expect(session.getSnapshot().providerStateDeletes).toEqual(['forkSource']);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'session_state_changed',
      snapshot: expect.objectContaining({
        providerSessionId: 'forked-session',
        providerStateDeletes: ['forkSource'],
      }),
    }));
  });

  it('resumes ephemeral turns and launches one-shot titles in safe mode without tools or persistence', async () => {
    const backend = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'));
    const resumable = backend.createSession(createConfig({
      lifecycle: 'ephemeral',
      nativePersistence: 'enabled',
    }));
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'ephemeral-session' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });

    await collectEvents(resumable.execute(createRequest({
      configuration: {
        systemInstructions: {
          kind: 'explicit', purpose: 'title',
          instructions: 'Refine the instruction.',
        },
      },
      toolPolicy: { kind: 'passive' },
    })).events);
    await collectEvents(resumable.execute(createRequest({
      configuration: {
        systemInstructions: {
          kind: 'explicit', purpose: 'title',
          instructions: 'Continue refining.',
        },
      },
      toolPolicy: { kind: 'passive' },
    })).events);

    expect(sdkMock.getLastOptions()).toEqual(expect.objectContaining({
      resume: 'ephemeral-session',
      tools: [],
    }));

    const oneShot = backend.createSession(createConfig({
      lifecycle: 'ephemeral',
      nativePersistence: 'disabled-if-supported',
    }));
    await collectEvents(oneShot.execute(createRequest({
      configuration: {
        reasoning: null,
        systemInstructions: {
          kind: 'explicit', purpose: 'title',
          instructions: 'Generate a title.',
        },
      },
      toolPolicy: { kind: 'passive' },
    })).events);

    expect(sdkMock.getLastOptions()).toEqual(expect.objectContaining({
      persistSession: false,
      tools: [],
    }));
    expect(sdkMock.getLastOptions()?.extraArgs).toHaveProperty('safe-mode', null);
    expect(sdkMock.getLastOptions()?.thinking).toBeUndefined();
    expect(oneShot.getSnapshot().providerSessionId).toBeUndefined();
  });

  it.each(['configuration change', 'process exit'] as const)(
    'requires a new auxiliary request after a non-persistent %s',
    async (reason) => {
      const messages = [
        { type: 'system', subtype: 'init', session_id: 'auxiliary-session' },
        { type: 'result', subtype: 'success' },
      ];
      const closedQuery = reason === 'process exit'
        ? createScriptedPersistentQuery([messages])
        : null;
      if (closedQuery) {
        vi.spyOn(
          await import('@/providers/claude/loadClaudeAgentSDK'),
          'loadClaudeAgentQuery',
        ).mockResolvedValueOnce((() => closedQuery) as never);
      } else {
        sdkMock.setMockMessages(messages, { appendResult: false });
      }
      const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
        .createSession(createConfig({
          lifecycle: 'ephemeral',
          nativePersistence: 'disabled-if-supported',
        }));
      const request = createRequest({
        configuration: {
          systemInstructions: { kind: 'explicit', purpose: 'title', instructions: 'Edit the draft.' },
        },
        toolPolicy: { kind: 'read-only' },
      });

      try {
        const first = await collectEvents(session.execute(request).events);
        expect(first.at(-1)).toMatchObject({ type: 'turn_completed' });
        if (closedQuery) {
          await closedQuery.finished;
          await waitFor(() => session.getSnapshot().status === 'invalidated');
        }

        const continuation = await collectEvents(session.execute({
          ...request,
          input: [{ type: 'text', text: 'Make it more formal.' }],
          ...(reason === 'configuration change'
            ? {
                configuration: {
                  systemInstructions: {
                    kind: 'explicit' as const, purpose: 'title' as const,
                    instructions: 'Edit the draft with new guidance.',
                  },
                },
              }
            : {}),
        }).events);

        expect(continuation.at(-1)).toMatchObject({
          type: 'execution_error',
          message: expect.any(String),
        });
      } finally {
        await session.dispose();
      }
    },
  );

  it.each(['configuration change', 'process exit'] as const)(
    'requires a new non-persistent session after %s even with supplied history',
    async (reason) => {
      const messages = [
        { type: 'system', subtype: 'init', session_id: 'memory-session' },
        { type: 'result', subtype: 'success' },
      ];
      const closedQuery = reason === 'process exit' ? createScriptedPersistentQuery([messages]) : null;
      if (closedQuery) {
        vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
          .mockResolvedValueOnce((() => closedQuery) as never);
      }
      sdkMock.setMockMessages(messages, { appendResult: false });
      const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig({
        lifecycle: 'ephemeral', nativePersistence: 'disabled-if-supported',
      }));
      try {
        await collectEvents(session.execute(createRequest()).events);
        if (closedQuery) {
          await closedQuery.finished;
          await waitFor(() => session.getSnapshot().status === 'invalidated');
        }
        const request = createRequest({
          input: [{ type: 'text', text: 'Continue with B' }],
          ...(reason === 'configuration change' ? {
            configuration: { systemInstructions: { kind: 'explicit', purpose: 'title', instructions: 'New guidance' } },
          } : {}),
        });
        const events = await collectEvents(session.execute(request).events);
        expect(events.at(-1)).toMatchObject({ type: 'execution_error', message: expect.stringContaining('cannot be restored') });
      } finally {
        await session.dispose();
      }
    },
  );

  it.each([
    ['/compact', '/compact'],
    [' \t/CoMpAcT keep recent edits\nFocus on tests  ', '/compact keep recent edits\nFocus on tests'],
  ])('compacts with only explicit instructions from %j', async (text, command) => {
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
    try {
      const events = await collectEvents(session.execute(createRequest({
        input: [{ type: 'text', text }, { type: 'image', image: {
          id: 'capture', name: 'capture.png', data: 'aW1hZ2U=',
          mediaType: 'image/png', size: 5, source: 'paste',
        } }],
        context: { ...capturedSelections, linkedContent: { path: 'note.md' },
          sessionReferences: [{ id: 'ref', title: 'Review', providerId: 'claude', updatedAt: 'updated' }],
        },
      })).events);
      expect(getNativeInputs()[0]?.message.content).toBe(command);
      expect(events.at(-1)?.type).toBe('turn_completed');
    } finally { await session.dispose(); }
  });

  it('maps images and structured context without injecting legacy MCP configuration', async () => {
    sdkMock.setMockMessages([
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig({ lifecycle: 'ephemeral' }));

    await collectEvents(session.execute(createRequest({
      input: [
        { type: 'text', text: '@mentioned Explain this' },
        {
          type: 'image',
          image: {
            id: 'image-1',
            name: 'image.png',
            mediaType: 'image/png',
            data: 'aW1hZ2U=',
            size: 5,
            source: 'paste',
          },
        },
      ],
      context: {
        ...capturedSelections,
        sessionReferences: [{ id: 'conv-1-ref', title: 'Review', providerId: 'codex', updatedAt: 'updated' }],
        linkedContent: { path: 'note.md' },
      },
      configuration: {
        systemInstructions: { kind: 'main-agent' as const, instructions: 'Main Agent prompt.' },
      },
    })).events);

    expect(getNativeInputs()).toHaveLength(1);
    expect(getNativeInputs()[0]?.message.content).toEqual([
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' },
      },
      { type: 'text', text: '@mentioned Explain this\n\n<linked_content path="note.md" />\n\n' + capturedSelectionPrompt + '\n\n<context_sessions>\n<context_session title="Review" id="conv-1-ref" provider="codex" updated="updated" />\n</context_sessions>' },
    ]);
    expect(getEncodedPrompts()).toEqual([
      '@mentioned Explain this\n\n<linked_content path="note.md" />\n\n' + capturedSelectionPrompt + '\n\n<context_sessions>\n<context_session title="Review" id="conv-1-ref" provider="codex" updated="updated" />\n</context_sessions>',
    ]);
    expect(sdkMock.getLastOptions()).toEqual(expect.objectContaining({
      cwd: '/vault',
    }));
    expect(sdkMock.getLastOptions()?.mcpServers).toBeUndefined();
  });

  it('sends the Main Agent prompt verbatim without snapshotting it or enabling safe mode', async () => {
    sdkMock.setMockMessages([
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig({ lifecycle: 'ephemeral' }));

    await collectEvents(session.execute(createRequest({
      configuration: { systemInstructions: { kind: 'main-agent', instructions: 'Caller-resolved Main Agent prompt.' } },
    } as never)).events);

    expect(sdkMock.getLastOptions()?.systemPrompt).toEqual({
      type: 'custom',
      prompt: 'Caller-resolved Main Agent prompt.',
      snapshot: false,
    });
    expect(sdkMock.getLastOptions()?.extraArgs).not.toHaveProperty('safe-mode');
  });

  it('restarts the query when the Main Agent instructions change', async () => {
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
    const withInstructions = (instructions: string) => createRequest({
      configuration: {
        ...createRequest().configuration,
        systemInstructions: { kind: 'main-agent', instructions },
      },
    });
    try {
      await collectEvents(session.execute(withInstructions('Main Agent prompt Alpha')).events);
      expect((sdkMock.getLastOptions()?.systemPrompt as { prompt: string }).prompt).toBe('Main Agent prompt Alpha');

      await collectEvents(session.execute(withInstructions('Main Agent prompt Alpha')).events);
      expect(sdkMock.getQueryCallCount()).toBe(1);

      await collectEvents(session.execute(withInstructions('Main Agent prompt Beta')).events);
      expect(sdkMock.getQueryCallCount()).toBe(2);
      expect((sdkMock.getLastOptions()?.systemPrompt as { prompt: string }).prompt).toBe('Main Agent prompt Beta');
    } finally { await session.dispose(); }
  });

  it('encodes structured context with escaped XML paths', async () => {
    sdkMock.setMockMessages([
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig({ lifecycle: 'ephemeral' }));

    await collectEvents(session.execute(createRequest({
      context: {
        linkedContent: { path: 'notes/"draft" & review.md' },
        selections: [{ kind: 'editor', selection: {
          mode: 'selection',
          notePath: 'notes/"draft" & review.md',
          selectedText: 'Selected',
        } }],
      },
    })).events);

    const prompt = getEncodedPrompts()[0] ?? '';
    expect(prompt).toContain(
      '<linked_content path="notes/&quot;draft&quot; &amp; review.md" />',
    );
    expect(prompt).not.toContain('<linked_note');
    expect(prompt).not.toContain('<current_note');
    expect(prompt).toContain(
      '<editor_selection path="notes/&quot;draft&quot; &amp; review.md">\n<![CDATA[Selected]]>',
    );
  });

  it('normalizes tools, usage, compaction', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: [
            { type: 'tool_use', id: 'read-main', name: 'Read', input: { file_path: 'main.md' } },
          ],
          usage: { input_tokens: 10 },
        },
      },
      {
        type: 'assistant',
        parent_tool_use_id: 'agent-1',
        message: {
          content: [
            { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'a.md' } },
          ],
        },
      },
      {
        type: 'user',
        parent_tool_use_id: 'read-1',
        tool_use_result: { content: 'done' },
        message: { content: [] },
      },
      { type: 'system', subtype: 'compact_boundary' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());

    const events = await collectEvents(session.execute(createRequest()).events);

    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_started',
      toolCallId: 'read-main',
      toolScope: { kind: 'main' },
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_started',
      toolCallId: 'read-1',
      name: 'Read', input: { file_path: 'a.md' },
      parentToolCallId: 'agent-1',
      toolScope: { kind: 'subagent', subagentId: 'agent-1' },
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_completed',
      toolCallId: 'read-1',
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'usage_updated',
      usage: expect.objectContaining({ contextTokens: 10 }),
    }));
    expect(events.filter(event => event.type === 'context_compacted')).toEqual([
      expect.objectContaining({ type: 'context_compacted' }),
    ]);
  });

  // Claude Code 2.1.322 sends a blocking Stop hook's feedback live as a synthetic user message; the same turn continues.
  it('keeps a Stop hook\'s feedback inside the requested turn as a boundary between its replies', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Long answer.' }] } },
      { type: 'user', parent_tool_use_id: null, isSynthetic: true,
        message: { content: [{ type: 'text', text: 'Stop hook feedback:\n[/vault/.claude/check.sh]: Run the checks.\n' }] } },
      { type: 'assistant', parent_tool_use_id: null,
        message: { content: [{ type: 'tool_use', id: 'bash', name: 'Bash', input: { command: 'npm test' } }] } },
      { type: 'user', parent_tool_use_id: null, tool_use_result: { stdout: 'ok' },
        message: { content: [{ type: 'tool_result', tool_use_id: 'bash', content: 'ok' }] } },
      { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Follow-up.' }] } },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());

    const events = await collectEvents(session.execute(createRequest()).events);

    expect(events.filter(event => ['text_delta', 'stop_hook', 'tool_started', 'user_message_started', 'turn_completed']
      .includes(event.type)).map(event => event.type === 'stop_hook' ? `stop_hook:${event.content}`
      : event.type === 'text_delta' ? `text:${event.text}` : event.type)).toEqual([
      // Only the request's own prompt starts a user message; the feedback starts none.
      'user_message_started', 'text:Long answer.', 'stop_hook:[/vault/.claude/check.sh]: Run the checks.', 'tool_started', 'text:Follow-up.', 'turn_completed',
    ]);
    expect(events.find(event => event.type === 'stop_hook')?.scope).toMatchObject({ kind: 'requested' });
  });

  it('uses the result model window without polling the autocompact threshold', async () => {
    // getContextUsage reports the autocompact window, which compaction policy can set below the
    // model window; result modelUsage reports the model window itself.
    sdkMock.setMockContextUsage({ rawMaxTokens: 200_000 });
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: [{ type: 'text', text: 'Hello' }],
          usage: { input_tokens: 100_000 },
        },
      },
      {
        type: 'result',
        subtype: 'success',
        modelUsage: {
          'custom-model': { contextWindow: 1_000_000 },
        },
      },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());

    const events = await collectEvents(session.execute(createRequest({
      configuration: {
        systemInstructions: { kind: 'main-agent' as const, instructions: 'Main Agent prompt.' },
        model: 'custom-model',
        reasoning: 'medium',
        permissionMode: 'ask',
      },
    })).events);

    expect(sdkMock.getLastResponse()?.getContextUsage).not.toHaveBeenCalled();
    const usageEvents = events.filter((event) => event.type === 'usage_updated');
    expect(usageEvents.at(-1)).toEqual(expect.objectContaining({
      type: 'usage_updated',
      usage: expect.objectContaining({
        model: 'custom-model',
        contextTokens: 100_000,
        contextWindow: 1_000_000,
        percentage: 10,
      }),
    }));
  });

  it('reuses only the last reported model window on a persistent query', async () => {
    const queryFactory = vi.fn((request: { prompt: AsyncIterable<sdkModule.SDKUserMessage> }) =>
      createPromptDrivenPersistentQuery(request.prompt, (prompt) => [
        { type: 'assistant', message: {
          content: [{ type: 'text', text: 'Response' }], usage: { input_tokens: 100_000 },
        } },
        { type: 'result', subtype: 'success', modelUsage: prompt.includes('Other model')
          ? { 'custom-model-b': { contextWindow: 200_000 } }
          : { 'custom-model': { contextWindow: 1_000_000 } } },
      ]));
    vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
      .mockResolvedValueOnce(queryFactory as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
    const execute = async (model: string, text: string) => {
      const events = await collectEvents(session.execute(createRequest({
        input: [{ type: 'text', text }],
        configuration: {
          systemInstructions: { kind: 'main-agent' as const, instructions: 'Main Agent prompt.' }, model, reasoning: 'medium', permissionMode: 'ask',
        },
      })).events);
      return events.filter(event => event.type === 'usage_updated').map(event => event.usage.contextWindow);
    };
    try {
      expect(await execute('custom-model', 'First turn')).toEqual([0, 1_000_000]);
      expect(await execute('custom-model', 'Same model')).toEqual([1_000_000]);
      expect(await execute('custom-model-b', 'Other model')).toEqual([0, 200_000]);
      expect(await execute('custom-model', 'Return to first model')).toEqual([0, 1_000_000]);
      expect(queryFactory).toHaveBeenCalledTimes(1);
    } finally {
      await session.dispose();
    }
  });

  it('corrects custom-model usage from result model metadata', async () => {
    sdkMock.setMockMessages([
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: [{ type: 'text', text: 'Hello' }],
          usage: { input_tokens: 250_000 },
        },
      },
      {
        type: 'result',
        subtype: 'success',
        modelUsage: {
          'custom-model': { contextWindow: 1_000_000 },
        },
      },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());

    const events = await collectEvents(session.execute(createRequest({
      configuration: {
        systemInstructions: { kind: 'main-agent' as const, instructions: 'Main Agent prompt.' },
        model: 'custom-model',
        reasoning: 'medium',
        permissionMode: 'ask',
      },
    })).events);
    const usageEvents = events.filter((event) => event.type === 'usage_updated');

    expect(usageEvents.at(-1)).toEqual(expect.objectContaining({
      type: 'usage_updated',
      usage: expect.objectContaining({
        model: 'custom-model',
        contextTokens: 250_000,
        contextWindow: 1_000_000,
                percentage: 25,
      }),
    }));
  });

  it('applies result context metadata before terminating an errored turn', async () => {
    sdkMock.setMockMessages([
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: [{ type: 'text', text: 'Partial output' }],
          usage: { input_tokens: 250_000 },
        },
      },
      {
        type: 'result',
        subtype: 'error_max_turns',
        errors: ['Hit maximum turn limit'],
        modelUsage: {
          'custom-model': { contextWindow: 1_000_000 },
        },
      },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());

    const events = await collectEvents(session.execute(createRequest({
      configuration: {
        systemInstructions: { kind: 'main-agent' as const, instructions: 'Main Agent prompt.' },
        model: 'custom-model',
        reasoning: 'medium',
        permissionMode: 'ask',
      },
    })).events);

    expect(events.filter((event) => event.type === 'usage_updated').at(-1))
      .toEqual(expect.objectContaining({
        usage: expect.objectContaining({
          contextWindow: 1_000_000,
                    percentage: 25,
        }),
      }));
    expect(events.at(-1)).toEqual(expect.objectContaining({
      type: 'execution_error',
      message: 'Hit maximum turn limit',
    }));
  });

  // `tools` limits built-in tools only. MCP tools a launch cannot call must stay out of it: without
  // ToolSearch, Claude Code puts every definition in the prompt, which can exceed the model's limit.
  it.each([
    ['provider-default', { strictMcpConfig: false, chrome: true }],
    ['read-only', { strictMcpConfig: true, chrome: false }],
    ['passive', { strictMcpConfig: true, chrome: false }],
  ] as const)('loads the user MCP servers and Chrome only when %s policy can call them', async (kind, expected) => {
    sdkMock.setMockMessages([
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend((await createHost({ enableChrome: true })).host.getRuntimeHost('claude'))
      .createSession(createConfig({ lifecycle: 'ephemeral' }));

    await collectEvents(session.execute(createRequest({ toolPolicy: { kind } })).events);

    const options = sdkMock.getLastOptions();
    expect({
      strictMcpConfig: options?.strictMcpConfig ?? false,
      chrome: 'chrome' in (options?.extraArgs ?? {}),
    }).toEqual(expected);
  });

  it.each([
    ['read-only', ['Read', 'Grep', 'Glob', 'LS', 'WebSearch', 'WebFetch']],
    ['passive', []],
  ] as const)('enforces %s policy through both tool exposure and the native hook', async (kind, tools) => {
    sdkMock.setMockMessages([
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const interactionPort = createInteractionPort();
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig({
        lifecycle: 'ephemeral',
        interactionPort,
      }));

    await collectEvents(session.execute(createRequest({
      toolPolicy: { kind },
    })).events);

    const options = sdkMock.getLastOptions();
    expect(options?.tools).toEqual(tools);
    const hook = options?.hooks?.PreToolUse?.[0].hooks[0];
    for (const toolName of ['Edit', 'mcp__user-server__write']) {
      await expect(hook?.({
        hook_event_name: 'PreToolUse',
        tool_name: toolName,
        tool_input: {},
        cwd: '/vault',
        session_id: 'session',
        transcript_path: '',
      } as never, 'tool-1', {
        signal: new AbortController().signal,
      } as never)).resolves.toEqual(expect.objectContaining({
        continue: false,
        hookSpecificOutput: expect.objectContaining({
          permissionDecision: 'deny',
        }),
      }));
    }
    await expect(options?.canUseTool?.('Edit', {}, {
      signal: new AbortController().signal,
      toolUseID: 'tool-1',
      requestId: 'request-1',
    })).resolves.toEqual(expect.objectContaining({
      behavior: 'deny',
      message: expect.stringContaining('not allowed'),
    }));
    expect(interactionPort.requestApproval).not.toHaveBeenCalled();
  });

  it('uses native output styles at launch and updates or clears them on the same session', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { host, settings } = await createHost();
    const withStyle = (outputStyle: string | null) => ({
      claude: { ...claudeCatalogFixture(['claude-sonnet-4-5'], ['low', 'medium', 'high']), outputStyle },
    });
    settings.providerConfigs = withStyle('Concise');
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude')).createSession(createConfig());

    await collectEvents(session.execute(createRequest()).events);
    expect(sdkMock.getLastOptions()?.settings).toEqual({ outputStyle: 'Concise' });
    const query = sdkMock.getLastResponse();
    for (const outputStyle of [null, 'My Style']) {
      settings.providerConfigs = withStyle(outputStyle);
      await collectEvents(session.execute(createRequest()).events);
      expect(sdkMock.getLastResponse()).toBe(query);
      expect(query?.applyFlagSettings).toHaveBeenLastCalledWith({ outputStyle });
    }
    await session.dispose();
  });

  it('leaves Claude Code\'s own output style in force when none is chosen', async () => {
    const { host, settings } = await createHost();
    settings.providerConfigs = {
      claude: { ...claudeCatalogFixture(['claude-sonnet-4-5'], ['low', 'medium', 'high']), outputStyle: null },
    };
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude')).createSession(createConfig());
    await collectEvents(session.execute(createRequest()).events);
    expect(sdkMock.getLastOptions()).not.toHaveProperty('settings');
    await session.dispose();
  });

  it('applies model, effort, and permission changes without replacing a compatible persistent query', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { host, settings } = await createHost();
    settings.providerConfigs = { claude: claudeCatalogFixture(
      ['claude-sonnet-4-5', 'claude-opus-4-6'],
      ['low', 'medium', 'high'],
    ) };
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude'))
      .createSession(createConfig());

    await collectEvents(session.execute(createRequest()).events);
    const query = sdkMock.getLastResponse();
    await collectEvents(session.execute(createRequest({
      configuration: {
        systemInstructions: { kind: 'main-agent' as const, instructions: 'Main Agent prompt.' },
        model: 'claude-opus-4-6',
        reasoning: 'high',
        permissionMode: 'yolo',
      },
    })).events);

    expect(sdkMock.getQueryCallCount()).toBe(1);
    expect(query?.setModel).toHaveBeenCalledWith('claude-opus-4-6');
    expect(query?.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: 'high' });
    expect(query?.setPermissionMode).toHaveBeenCalledWith('bypassPermissions');
    expect(query?.setMcpServers).not.toHaveBeenCalled();
  });

  it.each([
    ['enabled', 'applyFlagSettings'],
    ['enabled', 'setPermissionMode'],
    ['disabled-if-supported', 'applyFlagSettings'],
    ['disabled-if-supported', 'setPermissionMode'],
  ] as const)('restores applied native settings after %s-persistence %s failure', async (nativePersistence, failingSetter) => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { host, settings } = await createHost();
    const withStyle = (outputStyle: string) => ({
      claude: { ...claudeCatalogFixture(['claude-sonnet-4-5', 'claude-opus-4-6'], ['low', 'medium', 'high']), outputStyle },
    });
    settings.providerConfigs = withStyle('Concise');
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude'))
      .createSession(createConfig({ nativePersistence }));
    try {
      await collectEvents(session.execute(createRequest()).events);
      expect(sdkMock.getLastOptions()?.persistSession).toBe(nativePersistence === 'enabled');
      const query = sdkMock.getLastResponse()!;
      const native: Partial<sdkModule.Settings> = { model: 'claude-sonnet-4-5', effortLevel: 'medium', outputStyle: 'Concise' };
      query.setModel.mockImplementation(async model => { native.model = model; });
      query.applyFlagSettings.mockImplementation(async flags => { Object.assign(native, flags); });
      query[failingSetter].mockRejectedValueOnce(new Error('Native setting rejected'));
      settings.providerConfigs = withStyle('Explanatory');
      const request = createRequest();
      const failed = await collectEvents(session.execute({
        ...request,
        configuration: { ...request.configuration, model: 'claude-opus-4-6', reasoning: 'high', permissionMode: 'yolo' },
      }).events);
      expect(failed.at(-1)).toMatchObject({ type: 'execution_error', message: 'Native setting rejected' });
      expect(native.model).toBe('claude-opus-4-6');

      settings.providerConfigs = withStyle('Concise');
      const recovered = await collectEvents(session.execute(createRequest()).events);
      expect(recovered.at(-1)?.type).toBe('turn_completed');
      expect(native).toEqual({ model: 'claude-sonnet-4-5', effortLevel: 'medium', outputStyle: 'Concise' });
      expect(sdkMock.getQueryCallCount()).toBe(1);
    } finally {
      await session.dispose();
    }
  });

  it.each(['xhigh', 'high'])('rejects unsupported toolbar effort %s without substituting a default', async reasoning => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { host, settings } = await createHost();
    settings.providerConfigs = { claude: claudeCatalogFixture(['claude-sonnet-4-5'], ['low', 'medium']) };
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude')).createSession(createConfig());
    const request = createRequest();

    const events = await collectEvents(session.execute({
      ...request, configuration: { ...request.configuration, reasoning },
    }).events);

    expect(events).toContainEqual(expect.objectContaining({ type: 'execution_error' }));
    expect(sdkMock.getLastOptions()).toBeUndefined();
    await session.dispose();
  });

  it('sends no explicit effort without reported capabilities', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { host, settings } = await createHost();
    settings.providerConfigs = { claude: claudeCatalogFixture(['claude-sonnet-4-5']) };
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude')).createSession(createConfig());

    const request = createRequest();
    await collectEvents(session.execute({ ...request, configuration: { ...request.configuration, reasoning: null } }).events);

    expect(sdkMock.getLastOptions()).not.toHaveProperty('effort');
    await session.dispose();
  });

  it('clears a live effort override when the next model reports no capabilities', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { host, settings } = await createHost();
    const withEffort = claudeCatalogFixture(['claude-sonnet-4-5'], ['low', 'medium', 'high']);
    settings.providerConfigs = { claude: {
      visibleModels: ['claude-sonnet-4-5', 'claude-opus-4-6'],
      discoveredModels: [
        ...withEffort.discoveredModels,
        { value: 'claude-opus-4-6', label: 'claude-opus-4-6', description: 'SDK model' },
      ],
    } };
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude')).createSession(createConfig());

    await collectEvents(session.execute(createRequest()).events);
    expect(sdkMock.getLastOptions()?.effort).toBe('medium');
    const query = sdkMock.getLastResponse();
    const request = createRequest();
    await collectEvents(session.execute({
      ...request, configuration: { ...request.configuration, model: 'claude-opus-4-6', reasoning: null },
    }).events);

    expect(sdkMock.getQueryCallCount()).toBe(1);
    expect(query?.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: null });
    await session.dispose();
  });

  it('launches and switches each permission mode on the same persistent query', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { host, settings } = await createHost();
    settings.providerConfigs = { claude: claudeCatalogFixture(['claude-sonnet-4-5'], ['low', 'medium', 'high']) };
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude'))
      .createSession(createConfig());
    const request = createRequest();
    const execute = (permissionMode: string) => collectEvents(session.execute({
      ...request, configuration: { ...request.configuration, permissionMode },
    }).events);

    await execute('manual');
    expect(sdkMock.getLastOptions()?.permissionMode).toBe('default');
    const query = sdkMock.getLastResponse();
    for (const [mode, native] of [
      ['auto', 'auto'], ['acceptEdits', 'acceptEdits'], ['yolo', 'bypassPermissions'], ['manual', 'default'],
    ]) {
      await execute(mode);
      expect(query?.setPermissionMode).toHaveBeenLastCalledWith(native);
    }

    expect(sdkMock.getQueryCallCount()).toBe(1);
    await session.dispose();
  });

  it('keeps an unexpected replacement session readable as history', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'replacement-session' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig({
        resumeSeed: {
          providerSessionId: 'expected-session',
          providerState: { providerSessionId: 'expected-session' },
        },
      }));
    await collectEvents(session.execute(createRequest()).events);
    await collectEvents(session.execute(createRequest({
      input: [{ type: 'text', text: 'After amnesia' }],
    })).events);
    await collectEvents(session.execute(createRequest({
      input: [{ type: 'text', text: 'After recovery' }],
    })).events);

    expect(getEncodedPrompts()).toEqual(['Hello', 'After amnesia', 'After recovery']);
    expect(session.getSnapshot().providerState).toEqual(expect.objectContaining({
      providerSessionId: 'replacement-session',
      previousProviderSessionIds: ['expected-session'],
    }));
    await session.dispose();
  });

  it('does not accept startup init before the user message is enqueued', async () => {
    const queryEndBarrier = deferred<null>();
    const query = createScriptedPersistentQuery([[
      {
        type: 'system',
        subtype: 'init',
        session_id: 'replacement-session',
        // Differs from the launched mode, so init reports a native change.
        permissionMode: 'acceptEdits',
      },
      queryEndBarrier.promise,
    ]]);
    let initializationInteraction: Promise<unknown> | undefined;
    const queryFactory = vi.fn((params: {
      options?: sdkModule.Options;
    }) => {
      initializationInteraction = params.options?.canUseTool?.(
        'Bash',
        { command: 'pwd' },
        {
          signal: new AbortController().signal,
          toolUseID: 'startup-tool',
          requestId: 'startup-request',
        },
      );
      return query;
    });
    vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce(queryFactory as never);
    const requestAbortController = new AbortController();
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig({
        resumeSeed: {
          providerSessionId: 'replacement-session',
          providerState: { providerSessionId: 'replacement-session' },
        },
      }));

    const run = session.execute(createRequest({
      signal: requestAbortController.signal,
    }));
    const events: ProviderExecutionEvent[] = [];
    for await (const event of run.events) {
      events.push(event);
      if (event.type === 'permission_mode_changed') {
        requestAbortController.abort();
      }
    }
    const interaction = await initializationInteraction;

    expect(events.at(-1)?.type).toBe('cancelled');
    expect(events).not.toContainEqual(expect.objectContaining({
      type: 'turn_started',
    }));
    expect(interaction).toEqual(expect.objectContaining({
      behavior: 'deny',
      interrupt: true,
    }));

    queryEndBarrier.resolve(null);
    await query.finished;
    await session.dispose();
  });

  it('retains a pending fork when an enqueued turn fails before session init', async () => {
    const failureBarrier = deferred<null>();
    const failedQuery = createFailingPersistentQuery(
      [failureBarrier.promise],
      new Error('Authentication failed before fork init'),
    );
    const retryQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'forked-session' },
      { type: 'result', subtype: 'success' },
    ]]);
    const firstFactory = vi.fn(() => failedQuery);
    const retryFactory = vi.fn(receiveInput(retryQuery));
    vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    )
      .mockResolvedValueOnce(firstFactory as never)
      .mockResolvedValueOnce(retryFactory as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig({
        resumeSeed: {
          providerState: {
            forkSource: {
              sessionId: 'source-session',
              resumeAt: 'assistant-checkpoint',
            },
          },
        },
      }));

    const failedEventsPromise = collectEvents(
      session.execute(createRequest()).events,
    );
    await waitFor(() => firstFactory.mock.calls.length === 1);
    await new Promise(resolve => setImmediate(resolve));
    failureBarrier.resolve(null);
    await failedEventsPromise;
    const pendingForkSnapshot = session.getSnapshot();
    expect(pendingForkSnapshot.providerSessionId).toBeUndefined();
    expect(pendingForkSnapshot.providerState).toEqual(expect.objectContaining({
      forkSource: {
        sessionId: 'source-session',
        resumeAt: 'assistant-checkpoint',
      },
    }));
    await session.dispose();

    const replacement = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig({
        resumeSeed: {
          ...(pendingForkSnapshot.providerSessionId
            ? { providerSessionId: pendingForkSnapshot.providerSessionId }
            : {}),
          providerState: pendingForkSnapshot.providerState,
        },
      }));
    await collectEvents(replacement.execute(createRequest({
      input: [{ type: 'text', text: 'Retry the fork' }],
    })).events);

    expect(retryFactory).toHaveBeenCalledWith(expect.objectContaining({
      options: expect.objectContaining({
        forkSession: true,
        resume: 'source-session',
        resumeSessionAt: 'assistant-checkpoint',
      }),
    }));
    expect(getEncodedPrompts().at(-1)).toBe('Retry the fork');
  });

  it('invalidates a missing native session and reports it as a terminal event', async () => {
    const query = createThrowingPersistentQuery(
      new Error('No conversation found with session ID: missing-session'),
    );
    vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce(receiveInput(query) as never);
    const backend = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'));
    const initialProviderState = {
      providerSessionId: 'missing-session',
      unknownFutureField: { keep: true },
    };
    const session = backend
      .createSession(createConfig({
        resumeSeed: {
          providerSessionId: 'missing-session',
          providerState: initialProviderState,
        },
      }));

    const events = await collectEvents(session.execute(createRequest()).events);

    expect(events.at(-1)).toEqual(expect.objectContaining({
      type: 'execution_error',
      category: 'provider-session-missing',
      recoverable: true,
    }));
    const snapshot = session.getSnapshot();
    expect(snapshot).toEqual(expect.objectContaining({
      status: 'invalidated',
      invalidation: expect.objectContaining({
        reason: 'provider-session-missing',
      }),
      providerSessionId: 'missing-session',
      providerState: {
        providerSessionId: 'missing-session',
        unknownFutureField: { keep: true },
      },
    }));
    expect(snapshot.providerStateDeletes).toBeUndefined();
    expect(events).toContainEqual(expect.objectContaining({
      type: 'session_state_changed',
      snapshot: expect.objectContaining({
        status: 'invalidated',
        providerSessionId: 'missing-session',
      }),
    }));

    expect(applyProviderStateProjection(
      initialProviderState,
      snapshot,
    )).toEqual(initialProviderState);
  });

  it('fails every resume of a missing native session as an ordinary error and keeps its binding', async () => {
    const resumeTargets: unknown[] = [];
    const missingSessionQuery = (params: { prompt: AsyncIterable<sdkModule.SDKUserMessage>; options?: { resume?: string } }) => {
      resumeTargets.push(params.options?.resume);
      return receiveInput(createThrowingPersistentQuery(
        new Error('Claude Code returned an error result: No conversation found with session ID: missing-session'),
      ))(params);
    };
    vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    ).mockResolvedValue(missingSessionQuery as never);
    const backend = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'));
    const conversation: Conversation = {
      id: 'claude-missing-session',
      providerId: 'claude',
      title: 'Claude missing session',
      createdAt: 1,
      lastActivityAt: 1,
      sessionId: 'missing-session',
      messages: [],
      providerState: {
        previousProviderSessionIds: ['previous-session'],
        providerSessionId: 'missing-session',
      },
    };
    const binding = structuredClone({ sessionId: conversation.sessionId, providerState: conversation.providerState });
    const harness = createProviderRecoveryTestHarness({
      backend,
      conversation,
      workingDirectory: '/vault',
      configuration: createRequest().configuration,
    });

    for (const attempt of [1, 2]) {
      await expect(harness.execute()).resolves.toMatchObject({
        status: 'error',
        error: {
          category: 'provider-session-missing',
          message: "This conversation's native session isn't available under the current CLI configuration. Start a new chat to continue.",
        },
      });
      expect({ sessionId: conversation.sessionId, providerState: conversation.providerState }).toEqual(binding);
      expect(resumeTargets).toHaveLength(attempt);
      expect(resumeTargets.at(-1)).toBe('missing-session');
    }
    await harness.coordinator.dispose();
  });

  it('keeps the binding after a native failure and resumes it on the next send', async () => {
    const resumeTargets: unknown[] = [];
    const queries = [
      createFailingPersistentQuery([
        { type: 'system', subtype: 'init', session_id: 'stable-session' },
      ], new Error('Claude transport closed')),
      createScriptedPersistentQuery([[
        { type: 'system', subtype: 'init', session_id: 'stable-session' },
        { type: 'result', subtype: 'success' },
        new Promise<null>(() => undefined),
      ]]),
    ];
    vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    ).mockImplementation(async () => ((params: { options?: { resume?: string } }) => {
      resumeTargets.push(params.options?.resume);
      return queries.shift()!;
    }) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig({
        resumeSeed: {
          providerSessionId: 'stable-session',
          providerState: {
            providerSessionId: 'stable-session',
            unknownFutureField: { keep: true },
          },
        },
      }));

    const failedEvents = await collectEvents(
      session.execute(createRequest()).events,
    );

    expect(failedEvents.at(-1)).toEqual(expect.objectContaining({
      type: 'execution_error',
      category: 'transport',
    }));
    expect(session.getSnapshot()).toEqual(expect.objectContaining({
      status: 'invalidated',
      providerSessionId: 'stable-session',
      providerState: {
        providerSessionId: 'stable-session',
        unknownFutureField: { keep: true },
      },
    }));
    expect(session.getSnapshot().providerStateDeletes).toBeUndefined();

    await collectEvents(session.execute(createRequest()).events);

    expect(resumeTargets).toEqual(['stable-session', 'stable-session']);
    expect(session.getSnapshot()).toEqual(expect.objectContaining({
      status: 'idle',
      providerSessionId: 'stable-session',
      providerState: {
        providerSessionId: 'stable-session',
        unknownFutureField: { keep: true },
      },
    }));
  });

  it('keeps the binding when an idle persistent query ends', async () => {
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'stable-session' },
      { type: 'result', subtype: 'success' },
    ]]);
    vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce((() => query) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig({ resumeSeed: { providerSessionId: 'stable-session' } }));
    const sessionEvents: ProviderSessionEvent[] = [];
    session.onEvent(event => sessionEvents.push(event));

    await collectEvents(session.execute(createRequest()).events);
    await vi.waitFor(() => expect(sessionEvents).toContainEqual(expect.objectContaining({ type: 'session_error' })));

    expect(session.getSnapshot()).toEqual(expect.objectContaining({
      status: 'invalidated',
      providerSessionId: 'stable-session',
      providerState: { providerSessionId: 'stable-session' },
    }));
    expect(session.getSnapshot().providerStateDeletes).toBeUndefined();
  });

  it('previews and performs checkpoint rewind only from a resumable persistent seed', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-rewind-'));
    const directory = path.join(home, 'projects', path.resolve('/vault').replace(/[^a-zA-Z0-9]/g, '-'));
    await fs.mkdir(directory, { recursive: true });
    // The prompt follows a stopped turn whose reply never reached chat with an id.
    await fs.writeFile(path.join(directory, 'session-1.jsonl'), [
      { type: 'user', uuid: 'user-0', parentUuid: null, message: { content: 'Stop me' } },
      { type: 'user', uuid: 'marker-0', parentUuid: 'user-0', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
      { type: 'user', uuid: 'user-1', parentUuid: 'marker-0', message: { content: 'Rewind me' } },
      { type: 'assistant', uuid: 'assistant-1', parentUuid: 'user-1', message: { content: [{ type: 'text', text: 'Done' }] } },
    ].map(record => JSON.stringify(record)).join('\n') + '\n');
    const query = createIdlePersistentQuery();
    vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce(receiveInput(query) as never);
    const { host } = await createHost();
    updateClaudeProviderSettings(host.settings, { environmentVariables: `CLAUDE_CONFIG_DIR=${home}` });
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude'))
      .createSession(createConfig({
        resumeSeed: { providerSessionId: 'session-1' },
      }));
    onTestFinished(() => fs.rm(home, { recursive: true, force: true }));

    await expect(session.previewRewind(
      'user-1',
      undefined,
    )).resolves.toEqual(expect.objectContaining({
      canRewind: true,
      filesChanged: [],
    }));
    // Claude resumes at the entry before the prompt, which keeps the stopped turn.
    await expect(session.rewind(
      'user-1',
      undefined,
    )).resolves.toEqual(expect.objectContaining({
      canRewind: true,
      sessionStrategy: 'checkpoint-resume',
      resumeAtMessageId: 'marker-0',
    }));
    expect(query.rewindFiles).toHaveBeenCalledWith(
      'user-1',
      { dryRun: true },
    );
    await expect(session.rewind('user-0', undefined, 'conversation')).resolves.toEqual(expect.objectContaining({
      canRewind: true, sessionStrategy: 'checkpoint-resume', resumeAtMessageId: null,
    }));
    for (const preview of [true, false]) {
      await expect(preview ? session.previewRewind('gone', undefined, 'conversation') : session.rewind('gone', undefined, 'conversation'))
        .resolves.toEqual({ canRewind: false, error: t('chat.rewind.targetMissing') });
    }

    // History before this session file lives in earlier sessions only a resumed binding keeps.
    const continued = new ClaudeExecutionBackend(host.getRuntimeHost('claude')).createSession(createConfig({
      resumeSeed: { providerSessionId: 'session-1', providerState: { previousProviderSessionIds: ['session-0'] } },
    }));
    onTestFinished(() => continued.dispose());
    await expect(continued.rewind('user-0', undefined, 'conversation'))
      .resolves.toEqual({ canRewind: false, error: t('chat.rewind.targetMissing') });
    await expect(continued.rewind('user-1', undefined, 'conversation')).resolves.toMatchObject({ canRewind: true, resumeAtMessageId: 'marker-0' });

    const withoutSeed = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());
    await expect(withoutSeed.previewRewind(
      'user-1',
      undefined,
    )).resolves.toEqual(expect.objectContaining({
      canRewind: false,
    }));
  });

  it.each([false, true])('keeps main execution available around a text-only async child with streaming=%s', async childStreaming => {
    const childReached = deferred<null>();
    const resume = deferred<unknown>();
    const keepOpen = deferred<unknown>();
    const childEnd = [
      { type: 'stream_event', parent_tool_use_id: 'async-agent', event: { type: 'message_stop' } },
      { type: 'assistant', uuid: 'child-checkpoint', parent_tool_use_id: 'async-agent',
        message: { id: 'child-message', content: [{ type: 'text', text: 'Child answer' }] } },
    ];
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'assistant', message: { id: 'parent-message', content: [
        { type: 'tool_use', id: 'async-agent', name: 'Agent', input: { prompt: 'Compute a result', run_in_background: true } },
      ] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'async-agent', content: 'Running in background' }] } },
      { type: 'result', subtype: 'success' },
      { type: 'stream_event', parent_tool_use_id: 'async-agent', event: {
        type: 'message_start', message: { id: 'child-message', usage: {} },
      } },
      { type: 'stream_event', parent_tool_use_id: 'async-agent', event: {
        type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Child answer' },
      } },
      ...(!childStreaming ? childEnd : []),
      { then: (resolve: (value: null) => void) => { childReached.resolve(null); resolve(null); } },
      resume.promise,
      { type: 'assistant', uuid: 'next-checkpoint', message: { id: 'next-message', content: [{ type: 'text', text: 'Next answer' }] } },
      ...(childStreaming ? childEnd : []),
      { type: 'result', subtype: 'success' },
      keepOpen.promise,
    ]]);
    vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
      .mockResolvedValueOnce(receiveInput(query) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
    const background: ProviderSessionEvent[] = [];
    session.onEvent(event => background.push(event));
    let next: Promise<ProviderExecutionEvent[]> | undefined;
    try {
      await collectEvents(session.execute(createRequest()).events);
      await childReached.promise;
      expect(session.getSnapshot().status).toBe('idle');
      expect(background.filter(event => event.type === 'background_turn_started')).toEqual([]);
      next = collectEvents(session.execute(createRequest({ input: [{ type: 'text', text: 'Next request' }] })).events);
      await waitFor(() => getEncodedPrompts().includes('Next request'));
      resume.resolve(null);
      const events = await next;
      expect(events.filter(event => event.type === 'text_delta')).toEqual([
        expect.objectContaining({ text: 'Next answer' }),
      ]);
      expect(events.at(-1)?.type).toBe('turn_completed');
      expect(session.getSnapshot().status).toBe('idle');
    } finally {
      resume.resolve(null); keepOpen.resolve(null);
      await next; await session.dispose();
    }
  });

  it.each(['requested', 'idle', 'background'] as const)(
    'publishes task notifications independently while %s', async (phase) => {
      const pause = deferred<unknown>();
      const query = createScriptedPersistentQuery([[
        { type: 'system', subtype: 'init', session_id: 'session-1' },
        ...(phase === 'requested' ? [] : [{ type: 'result', subtype: 'success' }]),
        ...(phase === 'background' ? [{ type: 'assistant', message: { content: [{ type: 'text', text: 'Automatic work' }] } }] : []),
        { type: 'system', subtype: 'task_notification', session_id: 'session-1', task_id: 'task-1',
          status: 'completed', summary: 'Task finished' },
        consumedTaskNotification('task-1'),
        pause.promise,
        { type: 'result', subtype: 'success' },
      ]]);
      vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
        .mockResolvedValueOnce(receiveInput(query) as never);
      const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
      const events: ProviderSessionEvent[] = [];
      session.onEvent(event => events.push(event));
      const requested = collectEvents(session.execute(createRequest()).events);
      try {
        await waitFor(() => events.some(event => event.type === 'async_subagent_completed'));
        expect(events).toContainEqual(expect.objectContaining({
          type: 'task_notification', content: 'Task finished', scope: expect.objectContaining({ kind: 'session' }),
        }));
      } finally {
        pause.resolve(null);
        await requested;
        await query.finished;
        await session.dispose();
      }
    },
  );

  it('requests progress summaries and publishes subagent progress while the turn is running', async () => {
    const pause = deferred<unknown>();
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'system', subtype: 'task_progress', session_id: 'session-1', task_id: 'agent-1',
        tool_use_id: 'task-1', description: 'Research', last_tool_name: 'Grep', summary: 'Reading the auth module',
        usage: { total_tokens: 1200, tool_uses: 3, duration_ms: 4000 } },
      { type: 'system', subtype: 'task_progress', session_id: 'session-1', task_id: 'bash-1',
        description: 'Unowned', usage: { total_tokens: 0, tool_uses: 0, duration_ms: 0 } },
      pause.promise,
      { type: 'result', subtype: 'success' },
    ]]);
    let launchOptions: Record<string, unknown> | undefined;
    vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
      .mockResolvedValueOnce(((params: { options?: Record<string, unknown> }) => {
        launchOptions = params.options;
        return query;
      }) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
    const events: ProviderSessionEvent[] = [];
    session.onEvent(event => events.push(event));
    const requested = collectEvents(session.execute(createRequest()).events);
    try {
      await waitFor(() => events.some(event => event.type === 'subagent_progress'));
      expect(launchOptions).toMatchObject({ agentProgressSummaries: true });
      expect(events.filter(event => event.type === 'subagent_progress')).toEqual([
        expect.objectContaining({
          scope: expect.objectContaining({ kind: 'session' }),
          progress: {
            toolCallId: 'task-1', summary: 'Reading the auth module', lastToolName: 'Grep',
            toolUses: 3, totalTokens: 1200, durationMs: 4000,
          },
        }),
      ]);
    } finally {
      pause.resolve(null);
      await requested;
      await query.finished;
      await session.dispose();
    }
  });

  it.each(['before-tool', 'during-input'] as const)(
    'keeps an automatic native message and tool round together when input arrives %s', async (phase) => {
      const continuation = deferred<unknown>();
      const keepOpen = deferred<unknown>();
      const toolStart = { type: 'stream_event', parent_tool_use_id: null, event: {
        type: 'content_block_start', index: 0,
        content_block: { type: 'tool_use', id: 'read-background', name: 'Read', input: {} },
      } };
      const query = createScriptedPersistentQuery([[
        { type: 'system', subtype: 'init', session_id: 'session-1' },
        { type: 'result', subtype: 'success' },
        { type: 'stream_event', parent_tool_use_id: null, event: {
          type: 'message_start', message: { id: 'native-background', usage: {} },
        } },
        { type: 'stream_event', parent_tool_use_id: null, event: {
          type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Checking task output.' },
        } },
        ...(phase === 'during-input' ? [toolStart] : []),
        continuation.promise,
        ...(phase === 'before-tool' ? [toolStart] : []),
        { type: 'stream_event', parent_tool_use_id: null, event: {
          type: 'content_block_delta', index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"file_path":"/tmp/task-output"}' },
        } },
        { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } },
        { type: 'assistant', uuid: 'background-checkpoint', message: { id: 'native-background', content: [
          { type: 'text', text: 'Checking task output.' },
          { type: 'tool_use', id: 'read-background', name: 'Read', input: { file_path: '/tmp/task-output' } },
          { type: 'tool_use', id: 'read-second', name: 'Read', input: { file_path: '/tmp/second' } },
          { type: 'tool_use', id: 'read-third', name: 'Read', input: { file_path: '/tmp/third' } },
        ] } },
        { type: 'system', subtype: 'task_notification', session_id: 'session-1', task_id: 'task-1',
          status: 'completed', output_file: '/tmp/task-output', summary: 'Task finished' },
        consumedTaskNotification('task-1'),
        { type: 'user', message: { content: [
          { type: 'tool_result', tool_use_id: 'read-background', content: 'First output' },
          { type: 'tool_result', tool_use_id: 'read-second', content: 'Second output' },
        ] } },
        // A result arriving in a later native message still belongs to the background round.
        { type: 'user', message: { content: [
          { type: 'tool_result', tool_use_id: 'read-third', content: 'Third output' },
        ] } },
        { type: 'assistant', uuid: 'requested-checkpoint', message: { id: 'native-requested', content: [
          { type: 'text', text: 'Follow-up received.' },
        ] } },
        { type: 'result', subtype: 'success' },
        keepOpen.promise,
      ]]);
      vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
        .mockResolvedValueOnce(receiveInput(query) as never);
      const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
      const background: ProviderSessionEvent[] = [];
      session.onEvent(event => background.push(event));
      await collectEvents(session.execute(createRequest()).events);
      await waitFor(() => background.some(event => phase === 'during-input'
        ? event.type === 'tool_started' : event.type === 'text_delta'));
      const requested = collectEvents(session.execute(createRequest({ input: [{ type: 'text', text: 'Follow up' }] })).events);
      try {
        await waitFor(() => getEncodedPrompts().includes('Follow up'));
        continuation.resolve(null);
        const events = await requested;
        const started = background.find(event => event.type === 'background_turn_started')!;
        expect(background).toContainEqual(expect.objectContaining({
          type: 'tool_started', toolCallId: 'read-background', input: { file_path: '/tmp/task-output' },
          scope: expect.objectContaining({ kind: 'background', turnId: (started.scope as { turnId: string }).turnId }),
        }));
        expect(background.filter(event => event.type === 'tool_completed')).toEqual([
          expect.objectContaining({ toolCallId: 'read-background', content: 'First output' }),
          expect.objectContaining({ toolCallId: 'read-second', content: 'Second output' }),
          expect.objectContaining({ toolCallId: 'read-third', content: 'Third output' }),
        ]);
        expect(background.filter(event => event.type === 'text_delta')).toEqual([
          expect.objectContaining({ text: 'Checking task output.' }),
        ]);
        expect(background).toContainEqual(expect.objectContaining({
          type: 'task_notification', scope: expect.objectContaining({ kind: 'session' }),
        }));
        expect(background).toContainEqual(expect.objectContaining({
          type: 'background_turn_completed', nativeAssistantId: 'background-checkpoint',
        }));
        expect(events.filter(event => event.type === 'text_delta')).toEqual([
          expect.objectContaining({ text: 'Follow-up received.' }),
        ]);
        expect(events.at(-1)).toEqual(expect.objectContaining({
          type: 'turn_completed', nativeAssistantId: 'requested-checkpoint',
        }));
        expect(session.getSnapshot().status).toBe('idle');
      } finally {
        continuation.resolve(null);
        keepOpen.resolve(null);
        await requested;
        await session.dispose();
      }
    },
  );

  it.each(['single', 'batch'] as const)('uses the native %s input echo while earlier tools still own their results', async echo => {
    const resume = deferred<unknown>();
    const echoed = deferred<unknown>();
    const keepOpen = deferred<unknown>();
    let options: sdkModule.Options | undefined;
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
      { type: 'assistant', message: { id: 'background', content: [
        { type: 'tool_use', id: 'old-tool', name: 'Read', input: { file_path: '/tmp/output' } },
      ] } },
      resume.promise,
      echoed.promise,
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'old-tool', content: 'Denied', is_error: true }] } },
      { type: 'assistant', message: { id: 'new-final', content: [{ type: 'text', text: 'New response ends.' }] } },
      { type: 'result', subtype: 'success' },
      keepOpen.promise,
    ]]);
    vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
      .mockResolvedValueOnce(((params: { prompt: AsyncIterable<sdkModule.SDKUserMessage>; options: sdkModule.Options }) => { options = params.options; return receiveInput(query)(params); }) as never);
    const interactionPort = createInteractionPort();
    interactionPort.requestApproval.mockImplementation(async request => answerApproval(request, 'deny'));
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig({ interactionPort }));
    const background: ProviderSessionEvent[] = [];
    session.onEvent(event => background.push(event));
    await collectEvents(session.execute(createRequest()).events);
    await waitFor(() => background.some(event => event.type === 'tool_started'));
    const requested = collectEvents(session.execute(createRequest({ input: [{ type: 'text', text: 'Follow up' }] })).events);
    try {
      await waitFor(() => getEncodedPrompts().includes('Follow up'));
      const nativeInput = getNativeInputs().at(-1)!;
      const approval = await options!.canUseTool!('Read', { file_path: '/tmp/output' }, {
        signal: new AbortController().signal, toolUseID: 'old-tool', requestId: 'approve-old-tool',
      });
      expect(approval?.behavior).toBe('deny');
      const backgroundTurn = background.find(event => event.type === 'background_turn_started')!;
      expect(interactionPort.requestApproval.mock.calls[0][0].turnId).toBe((backgroundTurn.scope as { turnId: string }).turnId);
      resume.resolve(null);
      echoed.resolve({ type: 'assistant',
        ...(echo === 'single' ? { user_message_uuid: nativeInput.uuid }
          : { user_message_uuid: 'another-batched-input', user_message_uuids: [nativeInput.uuid, 'another-batched-input'] }),
        message: { id: 'new-response', content: [{ type: 'text', text: 'New response starts.' }] },
      });
      const events = await requested;
      expect(events.filter(event => event.type === 'text_delta')).toEqual([
        expect.objectContaining({ text: 'New response starts.' }),
        expect.objectContaining({ text: 'New response ends.' }),
      ]);
      expect(background).toContainEqual(expect.objectContaining({
        type: 'tool_completed', toolCallId: 'old-tool', isBlocked: true,
        scope: expect.objectContaining({ kind: 'background', turnId: (backgroundTurn.scope as { turnId: string }).turnId }),
      }));
      expect(background.filter(event => event.type === 'background_turn_completed')).toHaveLength(1);
    } finally {
      resume.resolve(null); echoed.resolve(null); keepOpen.resolve(null);
      await requested; await session.dispose();
    }
  });

  it.each(['echo', 'queued-count'] as const)('retains a queued request across automatic output identified by %s', async evidence => {
    const resume = deferred<unknown>();
    const answer = deferred<unknown>();
    const keepOpen = deferred<unknown>();
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Automatic response.' }] } },
      resume.promise,
      { type: 'stream_event', parent_tool_use_id: null, user_message_uuid: 'automatic-input', event: {
        type: 'message_start', message: { id: 'automatic-stream', usage: {} },
      } },
      { type: 'stream_event', parent_tool_use_id: null, event: {
        type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Automatic continuation.' },
      } },
      { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } },
      { type: 'assistant', message: { id: 'automatic-stream', content: [{ type: 'text', text: 'Automatic continuation.' }] } },
      { type: 'result', subtype: 'success', ...(evidence === 'echo' ? { user_message_uuid: 'automatic-input' } : {}), queued_turn_count: 1 },
      answer.promise,
      { type: 'result', subtype: 'success' },
      keepOpen.promise,
    ]]);
    vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
      .mockResolvedValueOnce(receiveInput(query) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
    const background: ProviderSessionEvent[] = [];
    session.onEvent(event => background.push(event));
    await collectEvents(session.execute(createRequest()).events);
    await waitFor(() => background.some(event => event.type === 'text_delta'));
    const requested = collectEvents(session.execute(createRequest({ input: [{ type: 'text', text: 'Follow up' }] })).events);
    try {
      await waitFor(() => getEncodedPrompts().includes('Follow up'));
      const nativeInput = getNativeInputs().at(-1)!;
      resume.resolve(null);
      await waitFor(() => background.some(event => event.type === 'background_turn_completed'));
      expect(session.getSnapshot().status).toBe('executing');
      answer.resolve({ type: 'assistant', user_message_uuid: nativeInput.uuid,
        message: { id: 'requested', content: [{ type: 'text', text: 'Requested response.' }] },
      });
      const events = await requested;
      expect(events.filter(event => event.type === 'text_delta')).toEqual([
        expect.objectContaining({ text: 'Requested response.' }),
      ]);
      expect(events.at(-1)?.type).toBe('turn_completed');
    } finally {
      resume.resolve(null); answer.resolve(null); keepOpen.resolve(null);
      await requested; await session.dispose();
    }
  });

  it.each(['cancel', 'end', 'failure'] as const)('settles retained background ownership on %s', async ending => {
    const resume = deferred<unknown>();
    const messages = [
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'old-tool', name: 'Read', input: {} }] } },
      resume.promise,
    ];
    const query = ending === 'failure' ? createFailingPersistentQuery(messages, new Error('transport closed'))
      : createScriptedPersistentQuery([messages]);
    vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
      .mockResolvedValueOnce(receiveInput(query) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
    const background: ProviderSessionEvent[] = [];
    session.onEvent(event => background.push(event));
    await collectEvents(session.execute(createRequest()).events);
    await waitFor(() => background.some(event => event.type === 'tool_started'));
    const run = session.execute(createRequest({ input: [{ type: 'text', text: 'Follow up' }] }));
    const requested = collectEvents(run.events);
    try {
      await waitFor(() => getEncodedPrompts().includes('Follow up'));
      if (ending === 'cancel') run.cancel();
      resume.resolve(null);
      const events = await requested;
      await query.finished;
      expect(events.at(-1)?.type).toBe(ending === 'cancel' ? 'cancelled' : 'execution_error');
      expect(background.filter(event => event.type === 'background_turn_completed')).toEqual([
        expect.objectContaining({ reason: 'provider-ended' }),
      ]);
    } finally {
      resume.resolve(null); await requested; await session.dispose();
    }
  });

  it('settles prior automatic output when a user request is absorbed into its continuation', async () => {
    const continuation = deferred<unknown>();
    const keepQueryOpen = deferred<unknown>();
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Reading background result.' }] } },
      continuation.promise,
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Task finished; follow-up received.' }] } },
      { type: 'result', subtype: 'success' },
      keepQueryOpen.promise,
    ]]);
    vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
      .mockResolvedValueOnce(receiveInput(query) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
    const events: ProviderSessionEvent[] = [];
    session.onEvent(event => events.push(event));
    await collectEvents(session.execute(createRequest()).events);
    await waitFor(() => events.some(event => event.type === 'text_delta'));
    const followup = collectEvents(session.execute(createRequest({ input: [{ type: 'text', text: 'testing follow up' }] })).events);
    try {
      await waitFor(() => getEncodedPrompts().includes('testing follow up'));
      continuation.resolve(null);
      const requested = await followup;
      expect(events).toContainEqual(expect.objectContaining({ type: 'background_turn_completed' }));
      expect(requested).toContainEqual(expect.objectContaining({ type: 'text_delta', text: 'Task finished; follow-up received.' }));
      expect(session.getSnapshot().status).toBe('idle');
    } finally {
      continuation.resolve(null);
      keepQueryOpen.resolve(null);
      await followup;
      await session.dispose();
    }
  });

  it('emits provider-triggered turns and async subagent completion only on the session channel', async () => {
    const query = createScriptedPersistentQuery([
      [
        { type: 'system', subtype: 'init', session_id: 'session-1' },
        { type: 'result', subtype: 'success' },
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Automatic result' }] },
        },
        { type: 'result', subtype: 'success' },
        {
          type: 'system',
          subtype: 'task_notification',
          session_id: 'session-1',
          task_id: 'task-1',
          tool_use_id: 'origin-turn',
          status: 'completed',
          summary: 'Subagent result',
        },
      ],
    ]);
    vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce(receiveInput(query) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());
    const sessionEvents: ProviderSessionEvent[] = [];
    session.onEvent(() => {
      throw new Error('listener failure');
    });
    session.onEvent((event) => sessionEvents.push(event));

    const requested = await collectEvents(session.execute(createRequest()).events);
    await query.finished;

    expect(requested.some(({ type }) => type === 'text_delta')).toBe(false);
    expect(sessionEvents.map(({ type }) => type)).toEqual(expect.arrayContaining([
      'background_turn_started',
      'text_delta',
      'background_turn_completed',
      'async_subagent_completed',
    ]));
    expect(sessionEvents).toContainEqual(expect.objectContaining({
      type: 'async_subagent_completed',
      originatingTurnId: 'origin-turn',
      subagentId: 'task-1',
      result: 'Subagent result',
    }));
  });

  it.each([
    ['persistent', 'enabled'],
    ['ephemeral', 'disabled-if-supported'],
  ] as const)('cancels %s background output through the native query', async (lifecycle, nativePersistence) => {
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Background started' }] } },
      deferredMessage(),
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Cancelled late output' }] } },
      { type: 'result', subtype: 'success' },
    ]]);
    vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce(receiveInput(query) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession({ ...createConfig(), lifecycle, nativePersistence });
    const events: ProviderSessionEvent[] = [];
    session.onEvent(event => events.push(event));
    await collectEvents(session.execute(createRequest()).events);
    await waitFor(() => events.some(event => event.type === 'background_turn_started'));
    session.cancel();
    expect(query.interrupt).toHaveBeenCalled();
    expect(session.getSnapshot().status).toBe('cancelling');
    releaseDeferredMessage();
    await query.finished;
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'text_delta', text: 'Cancelled late output' }));
    // Native interrupt records `[Request interrupted by user]` after the reply, which history replays as interrupted.
    expect(events.filter(event => event.type === 'background_turn_completed')).toEqual([
      expect.objectContaining({ reason: 'interrupted' }),
    ]);
    await session.dispose();
  });

  it.each(['ends', 'stopped-then-sent'] as const)(
    'settles an open background turn whose native stream ends without a result (%s)', async (scenario) => {
      const streamEnd = deferred<null>();
      const keepFreshOpen = deferred<null>();
      const query = createScriptedPersistentQuery([[
        { type: 'system', subtype: 'init', session_id: 'session-1' },
        { type: 'result', subtype: 'success' },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'Background started' }] } },
        streamEnd.promise,
      ]]);
      const freshQuery = createScriptedPersistentQuery([[
        { type: 'system', subtype: 'init', session_id: 'session-1' },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'Fresh answer' }] } },
        { type: 'result', subtype: 'success' },
        keepFreshOpen.promise,
      ]]);
      vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
        .mockResolvedValueOnce(receiveInput(query) as never)
        .mockResolvedValueOnce(receiveInput(freshQuery) as never);
      const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
      const events: ProviderSessionEvent[] = [];
      session.onEvent(event => events.push(event));
      try {
        await collectEvents(session.execute(createRequest()).events);
        await waitFor(() => events.some(event => event.type === 'text_delta'));
        if (scenario !== 'ends') session.cancel();
        const followUp = scenario === 'stopped-then-sent'
          ? collectEvents(session.execute(createRequest({ input: [{ type: 'text', text: 'Next' }] })).events)
          : undefined;
        streamEnd.resolve(null);
        await query.finished;
        const followUpEvents = await followUp;
        // A process that ends with its background turn open, or under Stop, is not an unexpected failure.
        expect(events.filter(event => event.type === 'session_error')).toEqual([]);
        expect(events.filter(event => event.type === 'background_turn_completed')).toEqual([
          expect.objectContaining({ reason: scenario === 'ends' ? 'provider-ended' : 'interrupted' }),
        ]);
        // A send right after Stop reaches a fresh process instead of failing with the ended one.
        expect(followUpEvents?.flatMap(event => event.type === 'text_delta' ? [event.text] : [])
          .concat(followUpEvents.at(-1)?.type ?? [])).toEqual(scenario === 'stopped-then-sent'
          ? ['Fresh answer', 'turn_completed'] : undefined);
      } finally {
        streamEnd.resolve(null);
        keepFreshOpen.resolve(null);
        await session.dispose();
        vi.restoreAllMocks();
      }
    });

  it('cancels the requested run when the consumer stops iterating while it is still open', async () => {
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      deferredMessage(),
      { type: 'result', subtype: 'success' },
    ]]);
    vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce(receiveInput(query) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());
    const run = session.execute(createRequest());
    await waitFor(() => query.supportedCommands.mock.calls.length > 0);

    await run.events[Symbol.asyncIterator]().return?.();

    expect(query.interrupt).toHaveBeenCalled();
    releaseDeferredMessage();
    await session.dispose();
  });

  it('keeps background output running when the consumer stops iterating after the requested turn ends', async () => {
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Background started' }] } },
      deferredMessage(),
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Background finished' }] } },
      { type: 'result', subtype: 'success' },
    ]]);
    vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce(receiveInput(query) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());
    const events: ProviderSessionEvent[] = [];
    session.onEvent(event => events.push(event));

    for await (const event of session.execute(createRequest()).events) {
      if (event.type !== 'turn_completed') continue;
      await waitFor(() => events.some(({ type }) => type === 'background_turn_started'));
      break;
    }

    expect(query.interrupt).not.toHaveBeenCalled();
    expect(session.getSnapshot().status).not.toBe('cancelling');
    releaseDeferredMessage();
    await query.finished;
    expect(events).toContainEqual(expect.objectContaining({ type: 'text_delta', text: 'Background finished' }));
    await session.dispose();
  });

  it('cancels one active run, fences late output, and rejects execution after disposal', async () => {
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      deferredMessage(),
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Late output' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce(receiveInput(query) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());
    const run = session.execute(createRequest());
    const eventsPromise = collectEvents(run.events);

    expect(() => session.execute(createRequest())).toThrow(
      'Claude Code execution session already has an active run',
    );
    await waitFor(() => query.supportedCommands.mock.calls.length > 0);
    run.cancel();
    releaseDeferredMessage();
    const events = await eventsPromise;

    expect(events.at(-1)?.type).toBe('cancelled');
    expect(events.some(
      (event) => event.type === 'text_delta' && event.text === 'Late output',
    )).toBe(false);
    expect(query.interrupt).toHaveBeenCalled();
    await session.dispose();
    await session.dispose();
    expect(() => session.execute(createRequest())).toThrow(
      'Claude Code execution session is disposed',
    );
  });

  it.each([
    ['persistent', 'enabled'],
    ['ephemeral', 'disabled-if-supported'],
  ] as const)('keeps a cancelled %s native turn quarantined while an immediate retry is active', async (lifecycle, nativePersistence) => {
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      deferredMessage(),
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Late cancelled output' }] },
      },
      { type: 'result', subtype: 'success' },
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Retry output' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce(receiveInput(query) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig({ lifecycle, nativePersistence }));
    const cancelledRun = session.execute(createRequest());
    const cancelledEventsPromise = collectEvents(cancelledRun.events);

    await waitFor(() => query.supportedCommands.mock.calls.length > 0);
    cancelledRun.cancel();
    const retryRun = session.execute(createRequest({
      input: [{ type: 'text', text: 'Retry' }],
    }));
    const retryEventsPromise = collectEvents(retryRun.events);

    releaseDeferredMessage();
    const [cancelledEvents, retryEvents] = await Promise.all([
      cancelledEventsPromise,
      retryEventsPromise,
    ]);

    expect(cancelledEvents.at(-1)?.type).toBe('cancelled');
    expect(retryEvents.filter(({ type }) => type === 'text_delta')).toEqual([
      expect.objectContaining({ text: 'Retry output' }),
    ]);
    expect(retryEvents.filter(({ type }) => type === 'turn_completed'))
      .toHaveLength(1);
    await session.dispose();
  });

  it('restarts a cancelled persistent query without swallowing the replacement run', async () => {
    const cancelledTurnBarrier = deferred<null>();
    const cancelledQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      cancelledTurnBarrier.promise,
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Late cancelled output' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    const retryQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-2' },
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Restarted retry output' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    const loadQuery = vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    )
      .mockResolvedValueOnce((() => cancelledQuery) as never)
      .mockResolvedValueOnce(receiveInput(retryQuery) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());
    const cancelledRun = session.execute(createRequest());
    const cancelledEventsPromise = collectEvents(cancelledRun.events);

    await waitFor(() => cancelledQuery.supportedCommands.mock.calls.length > 0);
    cancelledRun.cancel();
    const retryRun = session.execute(createRequest({
      configuration: {
        systemInstructions: {
          instructions: 'Use a replacement persistent query.',
          kind: 'explicit', purpose: 'title',
        },
      },
      input: [{ type: 'text', text: 'Retry with a changed restart key' }],
    }));
    const retryEventsPromise = collectEvents(retryRun.events);

    cancelledTurnBarrier.resolve(null);
    await cancelledQuery.finished;
    await retryQuery.finished;
    retryRun.cancel();
    const [cancelledEvents, retryEvents] = await Promise.all([
      cancelledEventsPromise,
      retryEventsPromise,
    ]);

    expect(cancelledEvents.at(-1)?.type).toBe('cancelled');
    expect(loadQuery).toHaveBeenCalledTimes(2);
    expect(retryEvents.filter(({ type }) => type === 'text_delta')).toEqual([
      expect.objectContaining({ text: 'Restarted retry output' }),
    ]);
    expect(retryEvents.at(-1)?.type).toBe('turn_completed');
    await session.dispose();
  });

  it('never submits a cancelled retry that is waiting for the prior native boundary', async () => {
    const cancelledTurnBarrier = deferred<null>();
    let query: ScriptedQuery | null = null;
    const queryFactory = vi.fn((request: {
      prompt: AsyncIterable<sdkModule.SDKUserMessage>;
    }) => {
      query = createPromptDrivenPersistentQuery(
        request.prompt,
        (prompt) => {
          if (prompt.includes('Turn A')) {
            return [
              { type: 'system', subtype: 'init', session_id: 'session-1' },
              cancelledTurnBarrier.promise,
              {
                type: 'assistant',
                message: { content: [{ type: 'text', text: 'Late A output' }] },
              },
              { type: 'result', subtype: 'success' },
            ];
          }
          if (prompt.includes('Turn B')) {
            return [
              {
                type: 'assistant',
                message: { content: [{ type: 'text', text: 'Cancelled B executed' }] },
              },
              { type: 'result', subtype: 'success' },
            ];
          }
          return [
            {
              type: 'assistant',
              message: { content: [{ type: 'text', text: 'Turn C output' }] },
            },
            { type: 'result', subtype: 'success' },
          ];
        },
      );
      return query;
    });
    vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce(queryFactory as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());
    const sessionEvents: ProviderSessionEvent[] = [];
    session.onEvent(event => sessionEvents.push(event));
    const turnA = session.execute(createRequest({
      input: [{ type: 'text', text: 'Turn A' }],
    }));
    const turnAEventsPromise = collectEvents(turnA.events);

    await waitFor(() => query?.supportedCommands.mock.calls.length === 1);
    turnA.cancel();
    const turnB = session.execute(createRequest({
      input: [{ type: 'text', text: 'Turn B must not execute' }],
    }));
    const turnBEventsPromise = collectEvents(turnB.events);
    turnB.cancel();
    const turnC = session.execute(createRequest({
      input: [{ type: 'text', text: 'Turn C' }],
    }));
    const turnCEventsPromise = collectEvents(turnC.events);

    cancelledTurnBarrier.resolve(null);
    const [turnAEvents, turnBEvents, turnCEvents] = await Promise.all([
      turnAEventsPromise,
      turnBEventsPromise,
      turnCEventsPromise,
    ]);

    expect(turnAEvents.at(-1)?.type).toBe('cancelled');
    expect(turnBEvents.at(-1)?.type).toBe('cancelled');
    expect(turnCEvents.filter(({ type }) => type === 'text_delta')).toEqual([
      expect.objectContaining({ text: 'Turn C output' }),
    ]);
    expect(turnCEvents.at(-1)?.type).toBe('turn_completed');
    expect(sessionEvents).not.toContainEqual(expect.objectContaining({
      text: 'Cancelled B executed',
      type: 'text_delta',
    }));
    await session.dispose();
  });

  it('releases ephemeral cancellation quarantine when the aborted cold query ends without a result', async () => {
    const cancelledQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'ephemeral-session-1' },
      deferredMessage(),
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Late ephemeral output' }] },
      },
    ]]);
    const retryQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'ephemeral-session-2' },
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Ephemeral retry output' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    )
      .mockResolvedValueOnce((() => cancelledQuery) as never)
      .mockResolvedValueOnce(receiveInput(retryQuery) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig({ lifecycle: 'ephemeral' }));
    const cancelledRun = session.execute(createRequest());
    const cancelledEventsPromise = collectEvents(cancelledRun.events);

    await waitFor(
      () => cancelledQuery.supportedCommands.mock.calls.length > 0,
    );
    cancelledRun.cancel();
    const retryRun = session.execute(createRequest({
      input: [{ type: 'text', text: 'Retry ephemeral execution' }],
    }));
    const retryEventsPromise = collectEvents(retryRun.events);

    releaseDeferredMessage();
    await retryQuery.finished;
    retryRun.cancel();
    const [cancelledEvents, retryEvents] = await Promise.all([
      cancelledEventsPromise,
      retryEventsPromise,
    ]);

    expect(cancelledEvents.at(-1)?.type).toBe('cancelled');
    expect(retryEvents.filter(({ type }) => type === 'text_delta')).toEqual([
      expect.objectContaining({ text: 'Ephemeral retry output' }),
    ]);
    expect(retryEvents.filter(({ type }) => type === 'turn_completed'))
      .toHaveLength(1);
    expect(retryEvents.at(-1)?.type).toBe('turn_completed');
    await session.dispose();
  });

  it('does not quarantine an immediate retry when cancellation happens before native handoff', async () => {
    const encodingBarrier = deferred<void>();
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Retry after local cancel' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce(receiveInput(query) as never);
    const { host } = await createHost();
    const resolveCliPath = host.getResolvedProviderCliPath as Mock;
    resolveCliPath
      .mockImplementationOnce(() => encodingBarrier.promise.then(() => '/bin/claude'))
      .mockResolvedValue('/bin/claude');
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude'))
      .createSession(createConfig());
    const cancelledRun = session.execute(createRequest());
    const cancelledEventsPromise = collectEvents(cancelledRun.events);

    await waitFor(() => resolveCliPath.mock.calls.length === 1);
    cancelledRun.cancel();
    const retryRun = session.execute(createRequest({
      input: [{ type: 'text', text: 'Retry after local cancellation' }],
    }));
    const retryEventsPromise = collectEvents(retryRun.events);

    await query.finished;
    retryRun.cancel();
    encodingBarrier.resolve(undefined);
    const [cancelledEvents, retryEvents] = await Promise.all([
      cancelledEventsPromise,
      retryEventsPromise,
    ]);

    expect(cancelledEvents.at(-1)?.type).toBe('cancelled');
    expect(retryEvents.filter(({ type }) => type === 'text_delta')).toEqual([
      expect.objectContaining({ text: 'Retry after local cancel' }),
    ]);
    expect(retryEvents.at(-1)?.type).toBe('turn_completed');
    await session.dispose();
  });

  it('detaches an opened persistent query when cancellation happens before enqueue', async () => {
    const oldTerminalBarrier = deferred<null>();
    const updateBarrier = deferred<void>();
    const staleQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
      oldTerminalBarrier.promise,
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Stale query output' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    staleQuery.setModel.mockImplementationOnce(() => updateBarrier.promise);
    const retryQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-2' },
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Fresh query output' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    const loadQuery = vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    )
      .mockResolvedValueOnce((() => staleQuery) as never)
      .mockResolvedValueOnce(receiveInput(retryQuery) as never);
    const { host } = await createHost();
    const resolveCliPath = host.getResolvedProviderCliPath as Mock;
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude'))
      .createSession(createConfig());

    await collectEvents(session.execute(createRequest()).events);
    const cancelledRun = session.execute(createRequest({
      configuration: {
        systemInstructions: { kind: 'main-agent' as const, instructions: 'Main Agent prompt.' },
        model: 'claude-opus-4-6',
      },
    }));
    const cancelledEventsPromise = collectEvents(cancelledRun.events);
    await waitFor(() => staleQuery.setModel.mock.calls.length === 1);

    cancelledRun.cancel();
    const retryRun = session.execute(createRequest({
      input: [{ type: 'text', text: 'Retry on a fresh query' }],
    }));
    const retryEventsPromise = collectEvents(retryRun.events);
    await waitFor(() => resolveCliPath.mock.calls.length === 3);

    oldTerminalBarrier.resolve(null);
    await staleQuery.finished;
    await new Promise(resolve => setImmediate(resolve));
    updateBarrier.resolve(undefined);
    await new Promise(resolve => setImmediate(resolve));
    retryRun.cancel();
    const [cancelledEvents, retryEvents] = await Promise.all([
      cancelledEventsPromise,
      retryEventsPromise,
    ]);

    expect(cancelledEvents.at(-1)?.type).toBe('cancelled');
    expect(loadQuery).toHaveBeenCalledTimes(2);
    expect(retryEvents.filter(({ type }) => type === 'text_delta')).toEqual([
      expect.objectContaining({ text: 'Fresh query output' }),
    ]);
    expect(retryEvents.at(-1)?.type).toBe('turn_completed');
    await session.dispose();
  });

  it('does not adopt a persistent query whose loader resolves after local cancellation', async () => {
    const staleLoader = deferred<typeof sdkModule.query>();
    const retryLoader = deferred<typeof sdkModule.query>();
    const staleQuery = createIdlePersistentQuery();
    const retryQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-2' },
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Fresh loader output' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    const staleFactory = vi.fn(() => staleQuery);
    const retryFactory = vi.fn(receiveInput(retryQuery));
    const loadQuery = vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    )
      .mockImplementationOnce(() => staleLoader.promise as never)
      .mockImplementationOnce(() => retryLoader.promise as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());
    const cancelledRun = session.execute(createRequest());
    const cancelledEventsPromise = collectEvents(cancelledRun.events);

    await waitFor(() => loadQuery.mock.calls.length === 1);
    cancelledRun.cancel();
    const retryRun = session.execute(createRequest({
      input: [{ type: 'text', text: 'Retry while stale loader is pending' }],
    }));
    const retryEventsPromise = collectEvents(retryRun.events);
    await waitFor(() => loadQuery.mock.calls.length === 2);

    retryLoader.resolve(retryFactory as never);
    await retryQuery.finished;
    staleLoader.resolve(staleFactory as never);
    await new Promise(resolve => setImmediate(resolve));
    retryRun.cancel();
    const [cancelledEvents, retryEvents] = await Promise.all([
      cancelledEventsPromise,
      retryEventsPromise,
    ]);

    expect(cancelledEvents.at(-1)?.type).toBe('cancelled');
    expect(staleFactory).not.toHaveBeenCalled();
    expect(retryFactory).toHaveBeenCalledTimes(1);
    expect(retryEvents.filter(({ type }) => type === 'text_delta')).toEqual([
      expect.objectContaining({ text: 'Fresh loader output' }),
    ]);
    expect(retryEvents.at(-1)?.type).toBe('turn_completed');
    await session.dispose();
  });

  it('fails an immediate retry when the cancelled persistent query ends without a result', async () => {
    const nativeEndBarrier = deferred<null>();
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      nativeEndBarrier.promise,
    ]]);
    vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce(receiveInput(query) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());
    const cancelledRun = session.execute(createRequest());
    const cancelledEventsPromise = collectEvents(cancelledRun.events);

    await waitFor(() => query.supportedCommands.mock.calls.length > 0);
    cancelledRun.cancel();
    const retryRun = session.execute(createRequest({
      input: [{ type: 'text', text: 'Retry after native end' }],
    }));
    const retryEventsPromise = collectEvents(retryRun.events);

    nativeEndBarrier.resolve(null);
    await query.finished;
    await new Promise(resolve => setImmediate(resolve));
    retryRun.cancel();
    const [cancelledEvents, retryEvents] = await Promise.all([
      cancelledEventsPromise,
      retryEventsPromise,
    ]);

    expect(cancelledEvents.at(-1)?.type).toBe('cancelled');
    expect(retryEvents.at(-1)).toEqual(expect.objectContaining({
      type: 'execution_error',
      recoverable: true,
    }));
    expect(session.getSnapshot().status).toBe('invalidated');
    await session.dispose();
  });

  it('fails an immediate retry when the cancelled persistent query fails without a result', async () => {
    const nativeFailureBarrier = deferred<null>();
    const query = createFailingPersistentQuery([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      nativeFailureBarrier.promise,
    ], new Error('Claude transport closed'));
    vi.spyOn(
      await import('@/providers/claude/loadClaudeAgentSDK'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce(receiveInput(query) as never);
    const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude'))
      .createSession(createConfig());
    const cancelledRun = session.execute(createRequest());
    const cancelledEventsPromise = collectEvents(cancelledRun.events);

    await waitFor(() => query.supportedCommands.mock.calls.length > 0);
    cancelledRun.cancel();
    const retryRun = session.execute(createRequest({
      input: [{ type: 'text', text: 'Retry after native failure' }],
    }));
    const retryEventsPromise = collectEvents(retryRun.events);

    nativeFailureBarrier.resolve(null);
    await query.finished;
    await new Promise(resolve => setImmediate(resolve));
    retryRun.cancel();
    const [cancelledEvents, retryEvents] = await Promise.all([
      cancelledEventsPromise,
      retryEventsPromise,
    ]);

    expect(cancelledEvents.at(-1)?.type).toBe('cancelled');
    expect(retryEvents.at(-1)).toEqual(expect.objectContaining({
      category: 'transport',
      type: 'execution_error',
      recoverable: true,
    }));
    expect(session.getSnapshot().status).toBe('invalidated');
    await session.dispose();
  });
});

describe('ClaudeExecutionSession steering', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function startSteerableSession(
    script: (
      nextInput: () => Promise<sdkModule.SDKUserMessage>,
      keepOpen: Promise<unknown>,
    ) => AsyncGenerator<unknown>,
    config: Partial<ProviderSessionConfig> = {},
  ) {
    const keepOpen = deferred<unknown>();
    let query: ScriptedQuery | null = null;
    const loadQuery = vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
      .mockResolvedValueOnce((({ prompt }: { prompt: AsyncIterable<sdkModule.SDKUserMessage> }) => {
        query = createInputDrivenQuery(prompt, nextInput => script(nextInput, keepOpen.promise));
        return query;
      }) as never);
    const backendSession = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig(config));
    const session = Object.assign(backendSession, {
      dispose: async () => {
        keepOpen.resolve(null);
        await ClaudeExecutionSession.prototype.dispose.call(backendSession);
      },
    });
    const sessionEvents: ProviderSessionEvent[] = [];
    session.onEvent(event => sessionEvents.push(event));
    const run = session.execute(createRequest({ input: [{ type: 'text', text: 'Refactor the parser' }] }));
    const events: ProviderExecutionEvent[] = [];
    const done = (async () => {
      for await (const event of run.events) events.push(event);
    })();
    return { session, run, events, done, sessionEvents, loadQuery, getQuery: () => query };
  }

  function sessionState(state: 'idle' | 'running') {
    return { type: 'system', subtype: 'session_state_changed', state, session_id: 'session-1' };
  }

  function steerRequest(text: string): ProviderExecutionRequest {
    return createRequest({ input: [{ type: 'text', text }] });
  }

  it('sends the next turn only after a cancelled background turn reports its interruption', async () => {
    const interruptRequested = deferred<null>();
    const { session, done, sessionEvents, getQuery } = await startSteerableSession(async function* (nextInput, keepOpen) {
      const prompt = await nextInput();
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      yield replayOf(prompt);
      yield assistantText('assistant-1', 'First reply');
      yield { type: 'result', subtype: 'success', user_message_uuids: [prompt.uuid], queued_turn_count: 0 };
      yield assistantText('background-1', 'Background started');
      const next = nextInput();
      // Native reports the interrupt asynchronously; input sent before it would be tagged as the interrupted turn.
      // The bound only limits waiting for input that a correct session holds back.
      await Promise.race([next, interruptRequested.promise.then(() => new Promise(resolve => setImmediate(resolve)))]);
      yield { type: 'result', subtype: 'success', queued_turn_count: 0 };
      const second = await next;
      yield replayOf(second);
      yield assistantText('assistant-2', 'Second reply');
      yield { type: 'result', subtype: 'success', user_message_uuids: [second.uuid], queued_turn_count: 0 };
      await keepOpen;
    });
    await done;
    await waitFor(() => sessionEvents.some(event => event.type === 'background_turn_started'));
    getQuery()!.interrupt.mockImplementation(async () => { interruptRequested.resolve(null); });
    session.cancel();

    const secondEvents: ProviderExecutionEvent[] = [];
    for await (const event of session.execute(steerRequest('Second')).events) secondEvents.push(event);

    expect(secondEvents).toContainEqual(expect.objectContaining({ type: 'text_delta', text: 'Second reply' }));
    expect(sessionEvents.filter(event => event.type === 'background_turn_completed')).toEqual([
      expect.objectContaining({ reason: 'interrupted' }),
    ]);
    await session.dispose();
  });

  // Claude Code 2.1.340, resuming a transcript whose background shell never finished, reports the task stopped and
  // settles that report as a turn of its own, whose result echoes no input, before it answers the prompt.
  it('answers the prompt after Claude Code settles a resumed transcript\'s stopped background task as its own turn', async () => {
    const { session, events, done, sessionEvents } = await startSteerableSession(async function* (nextInput, keepOpen) {
      const prompt = await nextInput();
      yield { type: 'system', subtype: 'task_notification', session_id: 'session-1', task_id: 'server', tool_use_id: 'toolu-server',
        status: 'stopped', reason: 'unfinished_at_resume', output_file: '', summary: 'Background shell command didn\'t finish before the previous session ended' };
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      yield { type: 'result', subtype: 'success', result: '', num_turns: 0, origin: { kind: 'task-notification' }, queued_turn_count: 0 };
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      yield replayOf(prompt);
      yield assistantText('assistant-1', 'Parser refactored.');
      yield { type: 'result', subtype: 'success', user_message_uuids: [prompt.uuid], queued_turn_count: 0 };
      await keepOpen;
    });
    try {
      await done;
      expect(events.filter(event => event.type === 'text_delta').map(event => event.text)).toEqual(['Parser refactored.']);
      expect(events.filter(event => event.type === 'turn_completed')).toEqual([
        expect.objectContaining({ nativeAssistantId: 'assistant-1' }),
      ]);
      // The report's empty turn opens no automatic reply of its own, but its report precedes the answer, once.
      expect(sessionEvents.some(event => event.type === 'background_turn_started')).toBe(false);
      const reports = sessionEvents.filter(event => event.type === 'task_notification');
      expect(reports).toEqual([expect.objectContaining({ content: expect.stringContaining('didn\'t finish before the previous session ended') })]);
      const answer = events.find(event => event.type === 'text_delta')!;
      expect(reports[0].afterRequestedEvent).toMatchObject({ executionId: answer.scope.executionId });
      expect(reports[0].afterRequestedEvent!.sequence).toBeLessThan(answer.scope.sequence);
      expect(session.getSnapshot().status).toBe('idle');
    } finally {
      await session.dispose();
    }
  });

  it('folds a steer into the running native turn at its replay acknowledgement', async () => {
    const steerReceived = deferred<sdkModule.SDKUserMessage>();
    const { session, events, done, sessionEvents } = await startSteerableSession(async function* (nextInput, keepOpen) {
      const prompt = await nextInput();
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      yield replayOf(prompt);
      yield assistantText('assistant-1', 'Reading the parser.');
      const steer = await nextInput();
      steerReceived.resolve(steer);
      yield replayOf(steer);
      yield assistantText('assistant-2', 'Switching to tabs.');
      yield { type: 'result', subtype: 'success', user_message_uuids: [prompt.uuid, steer.uuid], queued_turn_count: 0 };
      await keepOpen;
    });
    try {
      await waitFor(() => events.some(event => event.type === 'text_delta'));
      await expect(session.steer(steerRequest('Use tabs instead'))).resolves.toBe(true);
      await done;

      const steer = await steerReceived.promise;
      expect(steer.priority).toBe('next');
      expect(getNativePromptText(steer)).toBe('Use tabs instead');
      const boundaryIndex = events.findIndex(event => (
        event.type === 'user_message_started' && event.nativeUserMessageId === steer.uuid
      ));
      expect(events[boundaryIndex]).toMatchObject({ content: 'Use tabs instead' });
      expect(events.findIndex(event => event.type === 'text_delta' && event.text === 'Switching to tabs.'))
        .toBeGreaterThan(boundaryIndex);
      expect(events.slice(boundaryIndex + 1)).toContainEqual(expect.objectContaining({
        type: 'assistant_message_started',
        nativeAssistantId: 'assistant-2',
      }));
      expect(events.filter(event => event.type === 'turn_completed')).toHaveLength(1);
      expect(sessionEvents.some(event => event.type === 'background_turn_started')).toBe(false);
    } finally {
      await session.dispose();
    }
  });

  // Claude Code 2.1.302 reports no queued turns while a steer waits, and signals turn-over by going idle.
  it.each(['queued-count', 'session-state'] as const)('keeps the run open when Claude runs a late steer as its next native turn (%s)', async wire => {
    const { session, events, done, sessionEvents } = await startSteerableSession(async function* (nextInput, keepOpen) {
      const prompt = await nextInput();
      if (wire === 'session-state') yield sessionState('running');
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      yield replayOf(prompt);
      yield assistantText('assistant-1', 'Parser refactored.');
      const steer = await nextInput();
      yield { type: 'result', subtype: 'success', user_message_uuids: [prompt.uuid], queued_turn_count: wire === 'queued-count' ? 1 : 0 };
      if (wire === 'session-state') yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      yield replayOf(steer);
      yield { type: 'stream_event', parent_tool_use_id: null, user_message_uuid: steer.uuid,
        event: { type: 'message_start', message: { id: 'message-2', usage: {} } } };
      yield assistantText('assistant-2', 'Also added tests.');
      yield { type: 'result', subtype: 'success', user_message_uuids: [steer.uuid], queued_turn_count: 0 };
      if (wire === 'session-state') yield sessionState('idle');
      await keepOpen;
    });
    try {
      await waitFor(() => events.some(event => event.type === 'text_delta'));
      await expect(session.steer(steerRequest('Add tests too'))).resolves.toBe(true);
      await done;

      expect(events.filter(event => event.type === 'text_delta').map(event => event.text))
        .toEqual(['Parser refactored.', 'Also added tests.']);
      expect(events).toContainEqual(expect.objectContaining({ type: 'user_message_started', content: 'Add tests too' }));
      expect(events.filter(event => event.type === 'turn_completed')).toEqual([
        expect.objectContaining({ nativeAssistantId: 'assistant-2' }),
      ]);
      expect(sessionEvents.some(event => event.type === 'background_turn_started')).toBe(false);
      expect(session.getSnapshot().status).toBe('idle');
    } finally {
      await session.dispose();
    }
  });

  it('accepts a steer Claude consumed without replaying it', async () => {
    const { session, events, done } = await startSteerableSession(async function* (nextInput, keepOpen) {
      const prompt = await nextInput();
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      yield assistantText('assistant-1', 'Working.');
      const steer = await nextInput();
      yield { type: 'result', subtype: 'success', user_message_uuids: [prompt.uuid, steer.uuid], queued_turn_count: 0 };
      await keepOpen;
    });
    try {
      await waitFor(() => events.some(event => event.type === 'text_delta'));
      await expect(session.steer(steerRequest('Be brief'))).resolves.toBe(true);
      await done;
      expect(events.at(-1)?.type).toBe('turn_completed');
    } finally {
      await session.dispose();
    }
  });

  it.each(['queued-count', 'session-state'] as const)('rejects a handed-off steer whose delivery ends unknown (%s)', async wire => {
    const { session, events, done } = await startSteerableSession(async function* (nextInput, keepOpen) {
      const prompt = await nextInput();
      if (wire === 'session-state') yield sessionState('running');
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      yield assistantText('assistant-1', 'Working.');
      await nextInput();
      yield { type: 'result', subtype: 'success', user_message_uuids: [prompt.uuid], queued_turn_count: 0 };
      if (wire === 'session-state') yield sessionState('idle');
      await keepOpen;
    });
    try {
      await waitFor(() => events.some(event => event.type === 'text_delta'));
      await expect(session.steer(steerRequest('Be brief'))).rejects.toThrow('before the steer was delivered');
      await done;
      expect(events.at(-1)?.type).toBe('turn_completed');
    } finally {
      await session.dispose();
    }
  });

  // Failed-delivery and session-scoped error results omit or narrow consumption echoes.
  it.each(['no-echo', 'single-echo'] as const)('does not confirm a queued steer from an error result (%s)', async echo => {
    const { session, events, done } = await startSteerableSession(async function* (nextInput, keepOpen) {
      await nextInput();
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      yield assistantText('assistant-1', 'Working.');
      const steer = await nextInput();
      yield {
        type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Worker crashed'],
        ...(echo === 'single-echo' ? { user_message_uuid: steer.uuid } : {}),
      };
      await keepOpen;
    });
    try {
      await waitFor(() => events.some(event => event.type === 'text_delta'));
      await expect(session.steer(steerRequest('Be brief'))).rejects.toThrow('before the steer was delivered');
      await done;
      expect(events.at(-1)?.type).not.toBe('turn_completed');
    } finally {
      await session.dispose();
    }
  });

  it('recalls an undelivered steer on cancel by replacing the native process', async () => {
    const retryQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      assistantText('assistant-retry', 'Fresh process.'),
      { type: 'result', subtype: 'success' },
    ]]);
    const steerQueued = deferred<null>();
    const { session, run, events, sessionEvents, done, loadQuery, getQuery } = await startSteerableSession(async function* (nextInput, keepOpen) {
      await nextInput();
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      yield* launchedBackgroundAgent();
      yield assistantText('assistant-1', 'Running a long command.');
      await nextInput();
      steerQueued.resolve(null);
      await keepOpen;
    });
    loadQuery.mockResolvedValueOnce(receiveInput(retryQuery) as never);
    try {
      await waitFor(() => events.some(event => event.type === 'text_delta'));
      const steer = session.steer(steerRequest('Stop after this'));
      await steerQueued.promise;
      run.cancel();
      await expect(steer).rejects.toThrow('before the steer was delivered');
      await done;
      expect(events.at(-1)?.type).toBe('cancelled');
      // The agent ended with the replaced process, which reports nothing more about it.
      expect(session.getBackgroundTasks?.()).toEqual([]);
      expect(sessionEvents.filter(event => event.type === 'async_subagent_completed')).toEqual([
        expect.objectContaining({ subagentId: 'agent', toolCallId: 'spawn', status: 'cancelled' }),
      ]);

      const retryEvents = await collectEvents(session.execute(createRequest()).events);
      expect(loadQuery).toHaveBeenCalledTimes(2);
      expect(getQuery()?.interrupt).toHaveBeenCalled();
      expect(retryEvents.at(-1)?.type).toBe('turn_completed');
      // Native never tells the model about it, so no notification enters the transcript.
      expect(sessionEvents.some(event => event.type === 'task_notification')).toBe(false);
    } finally {
      await session.dispose();
    }
  });

  it('declines steering without a live persistent native turn', async () => {
    const idle = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
    await expect(idle.steer(steerRequest('Too early'))).resolves.toBe(false);
    await idle.dispose();

    const { session, events, done } = await startSteerableSession(async function* (nextInput, keepOpen) {
      await nextInput();
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      yield assistantText('assistant-1', 'Working.');
      yield { type: 'result', subtype: 'success' };
      await keepOpen;
    }, { lifecycle: 'ephemeral', nativePersistence: 'enabled' });
    try {
      await waitFor(() => events.some(event => event.type === 'text_delta'));
      const accepted = await session.steer(steerRequest('Ephemeral'));
      await done;
      expect(accepted).toBe(false);
    } finally {
      await session.dispose();
    }
  });
});

function replayOf(message: sdkModule.SDKUserMessage): unknown {
  return { ...message, isReplay: true, session_id: 'session-1' };
}

function assistantText(uuid: string, text: string): unknown {
  return {
    type: 'assistant',
    uuid,
    parent_tool_use_id: null,
    message: { id: `message-${uuid}`, content: [{ type: 'text', text }] },
  };
}


let deferredRelease: (() => void) | null = null;

function deferredMessage(): Promise<null> {
  return new Promise((resolve) => {
    deferredRelease = () => resolve(null);
  });
}

function releaseDeferredMessage(): void {
  deferredRelease?.();
  deferredRelease = null;
}

function applyProviderStateProjection(
  current: Readonly<Record<string, unknown>>,
  snapshot: ProviderSessionSnapshot,
): Record<string, unknown> {
  const projected: Record<string, unknown> = { ...current };
  for (const key of snapshot.providerStateDeletes ?? []) {
    delete projected[key];
  }
  Object.assign(projected, snapshot.providerState ?? {});
  return projected;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }
  throw new Error('Timed out waiting for condition');
}











it('preserves the main checkpoint when an async child finishes during automatic output', async () => {
  const keepOpen = deferred<unknown>();
  const query = createScriptedPersistentQuery([[
    { type: 'system', subtype: 'init', session_id: 'session-1' },
    { type: 'result', subtype: 'success' },
    { type: 'assistant', uuid: 'main-checkpoint', parent_tool_use_id: null,
      message: { id: 'main-message', content: [{ type: 'text', text: 'Automatic answer' }] } },
    { type: 'assistant', uuid: 'child-checkpoint', parent_tool_use_id: 'async-agent',
      message: { id: 'child-message', content: [{ type: 'text', text: 'Child answer' }] } },
    { type: 'result', subtype: 'success' },
    keepOpen.promise,
  ]]);
  vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
    .mockResolvedValueOnce(receiveInput(query) as never);
  const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
  const background: ProviderSessionEvent[] = [];
  session.onEvent(event => background.push(event));
  try {
    await collectEvents(session.execute(createRequest()).events);
    await waitFor(() => background.some(event => event.type === 'background_turn_completed'));
    expect(background.find(event => event.type === 'background_turn_completed'))
      .toMatchObject({ nativeAssistantId: 'main-checkpoint' });
  } finally {
    keepOpen.resolve(null);
    await session.dispose();
    vi.restoreAllMocks();
  }
});

it.each([false, true])('anchors session notifications after emitted events with native turn completed=%s', async completed => {
  const keepOpen = deferred<unknown>();
  const query = createScriptedPersistentQuery([[
    { type: 'system', subtype: 'init', session_id: 'session-1' },
    { type: 'assistant', uuid: 'before-checkpoint', message: { id: 'before', content: [{ type: 'text', text: 'Before notification' }] } },
    ...(completed ? [{ type: 'result', subtype: 'success' }] : []),
    { type: 'system', subtype: 'task_notification', task_id: 'task', session_id: 'session-1', status: 'completed', summary: 'Task finished', uuid: 'notification' },
    consumedTaskNotification(),
    ...(!completed ? [{ type: 'result', subtype: 'success' }] : []),
    keepOpen.promise,
  ]]);
  vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
    .mockResolvedValueOnce(receiveInput(query) as never);
  const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
  const sessionEvents: ProviderSessionEvent[] = [];
  session.onEvent(event => sessionEvents.push(event));
  try {
    const events = await collectEvents(session.execute(createRequest()).events);
    const text = events.find(event => event.type === 'text_delta');
    expect(text).toMatchObject({ text: 'Before notification' });
    await waitFor(() => sessionEvents.some(event => event.type === 'task_notification'));
    expect(sessionEvents.find(event => event.type === 'task_notification'))
      .toMatchObject({ afterRequestedEvent: completed ? events.at(-1)?.scope : text?.scope });
  } finally {
    keepOpen.resolve(null);
    await session.dispose();
    vi.restoreAllMocks();
  }
});

it.each([false, true])('anchors notifications after automatic events with native turn completed=%s', async completed => {
  const keepOpen = deferred<unknown>();
  const query = createScriptedPersistentQuery([[
    { type: 'system', subtype: 'init', session_id: 'session-1' },
    { type: 'result', subtype: 'success' },
    { type: 'assistant', uuid: 'automatic-checkpoint', message: { id: 'automatic', content: [{ type: 'text', text: 'Automatic answer' }] } },
    ...(completed ? [{ type: 'result', subtype: 'success' }] : []),
    { type: 'system', subtype: 'task_notification', task_id: 'task', session_id: 'session-1', status: 'completed', summary: 'Task finished', uuid: 'notification' },
    consumedTaskNotification(),
    ...(!completed ? [{ type: 'result', subtype: 'success' }] : []),
    keepOpen.promise,
  ]]);
  vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
    .mockResolvedValueOnce(receiveInput(query) as never);
  const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
  const events: ProviderSessionEvent[] = [];
  session.onEvent(event => events.push(event));
  try {
    await collectEvents(session.execute(createRequest()).events);
    await waitFor(() => events.some(event => event.type === 'task_notification'));
    const predecessor = events.find(event => event.type === (completed ? 'background_turn_completed' : 'text_delta'));
    expect(predecessor?.scope.kind).toBe('background');
    expect(events.find(event => event.type === 'task_notification')).toMatchObject({ afterBackgroundEvent: predecessor?.scope });
  } finally {
    keepOpen.resolve(null);
    await session.dispose();
    vi.restoreAllMocks();
  }
});

it.each(['mid-turn', 'next-turn-echo', 'next-turn-no-echo'])('places a consumed task notification at its native boundary (%s)', async delivery => {
  const midTurn = delivery === 'mid-turn';
  const historyDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'claudian-notification-order-'));
  const completed = deferred<unknown>();
  const keepOpen = deferred<unknown>();
  const notification = '<task-notification><task-id>task</task-id><status>completed</status><summary>Task finished</summary></task-notification>';
  const answer = { type: 'assistant', uuid: 'answer', message: { id: 'answer', content: [{ type: 'text', text: 'Requested answer' }] } };
  const consumed = { type: 'user', uuid: 'consumed', parent_tool_use_id: null, isSynthetic: true,
    ...(midTurn ? { isReplay: true } : {}), message: { role: 'user', content: notification } };
  const query = createScriptedPersistentQuery([[
    { type: 'system', subtype: 'init', session_id: 'session-1' },
    { type: 'system', subtype: 'task_notification', session_id: 'session-1', task_id: 'task', status: 'completed', summary: 'Task finished' },
    completed.promise,
    ...(midTurn ? [consumed, answer] : [answer]),
    { type: 'result', subtype: 'success' },
    ...(!midTurn ? [
      // The real late trace completes the child's Bash after the requested result.
      { type: 'user', parent_tool_use_id: 'async-agent', message: { content: [{ type: 'tool_result', tool_use_id: 'child-bash', content: '(Bash completed with no output)' }] } },
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      ...(delivery === 'next-turn-echo' ? [consumed] : []),
      { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'followup', usage: {} } } },
      { type: 'assistant', message: { id: 'followup', content: [{ type: 'text', text: 'Automatic follow-up' }] } },
      { type: 'result', subtype: 'success' }] : []),
    keepOpen.promise,
  ]]);
  vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
    .mockResolvedValueOnce(receiveInput(query) as never);
  const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
  const sessionEvents: ProviderSessionEvent[] = [];
  const order: string[] = [];
  session.onEvent(event => {
    sessionEvents.push(event);
    if (event.type === 'task_notification') order.push(event.content);
    if (event.type === 'text_delta') order.push(event.text);
  });
  const requested = (async () => {
    for await (const event of session.execute(createRequest()).events) {
      if (event.type === 'text_delta') order.push(event.text);
    }
  })();
  try {
    await waitFor(() => sessionEvents.some(event => event.type === 'async_subagent_completed'));
    expect(sessionEvents.filter(event => event.type === 'task_notification')).toEqual([]);
    completed.resolve(null);
    await requested;
    await waitFor(() => sessionEvents.some(event => event.type === 'task_notification'));
    if (!midTurn) await waitFor(() => sessionEvents.some(event => event.type === 'background_turn_completed'));
    expect(order).toEqual(midTurn ? ['Task finished', 'Requested answer']
      : ['Requested answer', 'Task finished', 'Automatic follow-up']);
    // Native JSONL records consumption as a queued attachment mid-turn, or a
    // user message starting the automatic turn. It never records the SDK edge.
    const historyNotification = midTurn
      ? { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: notification } }
      : { type: 'user', message: { content: notification } };
    const transcript = [
      { type: 'user', message: { content: 'Hello' } },
      ...(midTurn ? [historyNotification, answer] : [answer, historyNotification,
        { type: 'assistant', message: { content: [{ type: 'text', text: 'Automatic follow-up' }] } }]),
    ].map((entry, index) => ({ ...entry, uuid: `entry-${index}`, parentUuid: index ? `entry-${index - 1}` : null,
      timestamp: testTime({ seconds: index }) }));
    const historyPath = path.join(historyDirectory, 'session.jsonl');
    await fs.writeFile(historyPath, transcript.map(entry => JSON.stringify(entry)).join('\n'));
    const replay = await historyStore.loadSDKSessionMessages('/vault', 'session-1', undefined, historyPath);
    expect(replay.error).toBeUndefined();
    const replayOrder = replay.messages.filter(message => message.role === 'assistant')
      .flatMap(message => message.contentBlocks ?? [])
      .flatMap(block => block.type === 'text' || block.type === 'task_notification' ? [block.content] : []);
    expect(order).toEqual(replayOrder);

    expect(sessionEvents.filter(event => event.type === 'task_notification')).toHaveLength(1);
  } finally {
    completed.resolve(null); keepOpen.resolve(null);
    await requested; await session.dispose(); vi.restoreAllMocks();
    await fs.rm(historyDirectory, { recursive: true, force: true });
  }
});

/** Native messages for a background agent `agent` that tool call `spawn` launched (Claude Code 2.1.337 order). */
function launchedBackgroundAgent(): unknown[] {
  return [
    { type: 'assistant', message: { id: 'launch', content: [{ type: 'tool_use', id: 'spawn', name: 'Agent',
      input: { description: 'Sleeper', prompt: 'Sleep', run_in_background: true } }] } },
    { type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1',
      tasks: [{ task_id: 'agent', task_type: 'local_agent', subagent_type: 'general-purpose', description: 'Sleeper' }] },
    { type: 'system', subtype: 'task_started', session_id: 'session-1', task_id: 'agent', tool_use_id: 'spawn',
      description: 'Sleeper', is_backgrounded: true },
  ];
}

function consumedTaskNotification(taskId = 'task') {
  return { type: 'user' as const, uuid: 'notification-consumed', parent_tool_use_id: null, isReplay: true, isSynthetic: true,
    message: { role: 'user', content: `<task-notification><task-id>${taskId}</task-id><status>completed</status><summary>Task finished</summary></task-notification>` } };
}

it.each([
  { name: 'foreground', background: false, expected: false },
  { name: 'background transition', background: false, transition: true, expected: true },
  { name: 'background', background: true, expected: true },
  { name: 'ambient', background: true, skip: true, expected: false },
  { name: 'replacement query', background: true, replacement: true, expected: false },
  { name: 'interrupt with a surviving queue', background: true, cancel: 'after-notification', expected: true },
  { name: 'completion inside a cancelled automatic turn', background: true, cancel: 'before-notification', expected: true },
])('filters queued completion presentation for $name', async scenario => {
  const session = new ClaudeExecutionSession((await createHost()).host.getRuntimeHost('claude'), createConfig());
  const events: ProviderSessionEvent[] = [];
  session.onEvent(event => events.push(event));
  try {
    if (scenario.cancel) await session.handleNativeMessage(buildSDKMessage({ type: 'assistant', message: { id: 'before', content: [{ type: 'text', text: 'Before cancellation' }] } }), 1);
    await session.handleNativeMessage(buildSDKMessage({ type: 'system', subtype: 'task_started', task_id: 'task', is_backgrounded: scenario.background }), 1);
    if (scenario.transition) await session.handleNativeMessage(buildSDKMessage({ type: 'system', subtype: 'task_updated', task_id: 'task', patch: { is_backgrounded: true } }), 1);
    if (scenario.cancel === 'before-notification') session.cancel();
    await session.handleNativeMessage(buildSDKMessage({ type: 'system', subtype: 'task_notification', session_id: 'session-1',
      task_id: 'task', status: 'completed', summary: 'Task result', skip_transcript: scenario.skip }), 1);
    expect(events.filter(event => event.type === 'task_notification')).toHaveLength(0);
    expect(events.filter(event => event.type === 'async_subagent_completed')).toHaveLength(1);
    if (scenario.cancel === 'after-notification') session.cancel();
    if (scenario.cancel) await session.handleNativeMessage(buildSDKMessage({ type: 'result', subtype: 'success' }), 1);
    if (scenario.replacement) session.handleNativeQueryOpened({} as sdkModule.Query);
    await session.handleNativeMessage(buildSDKMessage({ type: 'system', subtype: 'init', session_id: 'session-1' }), scenario.replacement ? 2 : 1);
    await session.handleNativeMessage(buildSDKMessage({ type: 'assistant', message: { id: 'after', content: [{ type: 'text', text: 'Automatic output' }] } }), scenario.replacement ? 2 : 1);
    const expected = scenario.expected ? ['Task result'] : [];
    expect(events.filter(event => event.type === 'task_notification').map(event => event.content)).toEqual(expected);
  } finally { await session.dispose(); }
});

it.each(['automatic output', 'user echo'] as const)('keeps ownership during a history read across %s', async boundary => {
  const session = new ClaudeExecutionSession((await createHost()).host.getRuntimeHost('claude'), createConfig());
  const task = { session_id: 'session-1', task_id: 'task', run_id: 'my-run' };
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'claudian-overlap-'));
  const file = path.join(directory, 'session-1.jsonl');
  try {
    await fs.writeFile(file, JSON.stringify({ type: 'assistant', uuid: 'parent' }) + '\n');
    const previous = (await readSDKSessionRevision(file))!;
    await session.handleNativeMessage(buildSDKMessage({ type: 'system', subtype: 'task_started', is_backgrounded: true, ...task }), 1);
    await session.handleNativeMessage(buildSDKMessage({
      type: 'system', subtype: 'task_notification', status: 'completed', summary: 'Task finished', ...task,
    }), 1);
    const prompt = {
      ...consumedTaskNotification(), parentUuid: 'parent', sessionId: task.session_id,
      origin: { kind: 'task-notification', runId: task.run_id },
    };
    await fs.appendFile(file, JSON.stringify(prompt) + '\n');
    const check = session.beginNativeHistoryCheck();
    const sampled = (await readSDKSessionRevision(file))!;
    await session.handleNativeMessage(buildSDKMessage({ type: 'system', subtype: 'init', session_id: task.session_id }), 1);
    if (boundary === 'automatic output') {
      await session.handleNativeMessage(buildSDKMessage({
        type: 'assistant', message: { id: 'automatic', content: [{ type: 'text', text: 'Automatic output' }] },
      }), 1);
    } else {
      await session.handleNativeMessage(buildSDKMessage(consumedTaskNotification()), 1);
    }
    expect(check.classify(previous, sampled)).toBe('local');
    const later = session.beginNativeHistoryCheck();
    expect(later.classify(previous, sampled)).toBe('external');
    later.dispose();
    session.handleNativeQueryOpened({} as sdkModule.Query);
    expect(check.classify(previous, sampled)).toBe('external');
    check.dispose();
  } finally {
    await session.dispose();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it('attributes only the pending local task notification and its linked hooks to the live query', async () => {
  const session = new ClaudeExecutionSession((await createHost()).host.getRuntimeHost('claude'), createConfig());
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'claudian-notification-'));
  const file = path.join(directory, 'session-1.jsonl');
  const append = (...entries: object[]) => fs.appendFile(file, entries.map(entry => JSON.stringify(entry) + '\n').join(''));
  const anchor = { type: 'assistant', uuid: 'last-reply' };
  const prompt = {
    ...consumedTaskNotification(), parentUuid: anchor.uuid, sessionId: 'session-1',
    origin: { kind: 'task-notification', runId: 'my-run' },
  };
  const hook = { type: 'attachment', attachment: { type: 'hook_success' }, uuid: 'hook', parentUuid: prompt.uuid };
  try {
    await append(anchor);
    const baseline = (await readSDKSessionRevision(file))!;
    const classify = async (previous = baseline, current?: string) => {
      const check = session.beginNativeHistoryCheck();
      try { return check.classify(previous, current ?? (await readSDKSessionRevision(file))!); }
      finally { check.dispose(); }
    };
    const task = { session_id: 'session-1', task_id: 'task', run_id: 'my-run' };
    await session.handleNativeMessage(buildSDKMessage({ type: 'system', subtype: 'task_started', is_backgrounded: true, ...task }), 1);
    await append(prompt);
    expect(await classify()).toBe('pending');
    await session.handleNativeMessage(buildSDKMessage({
      type: 'system', subtype: 'task_notification', summary: 'Task finished', ...task,
    }), 1);
    expect(await classify()).toBe('local');
    const afterPrompt = (await readSDKSessionRevision(file))!;
    await append(hook);
    expect(await classify()).toBe('local');
    expect(await classify(afterPrompt)).toBe('local');
    const afterHook = (await readSDKSessionRevision(file))!;
    await append({ ...hook, uuid: 'second-hook', parentUuid: hook.uuid });
    expect(await classify(afterHook)).toBe('local');
    expect(await classify(afterHook, afterPrompt)).toBe('external');
    await append({ type: 'assistant', uuid: 'external', parentUuid: 'second-hook' });
    expect(await classify()).toBe('external');
    for (const entries of [
      [hook],
      [prompt, { ...hook, parentUuid: 'other' }],
      [prompt, { ...hook, attachment: { type: 'file' } }],
      [{ ...prompt, origin: { kind: 'task-notification', runId: 'other-run' } }],
      [{ ...prompt, sessionId: 'other-session' }],
      [{ type: 'user', uuid: 'outside' }, prompt, hook],
    ]) {
      await fs.truncate(file);
      await append(anchor, ...entries);
      expect(await classify()).toBe('external');
    }
    // Two completions can arrive between samples. Every link and both live identities must match.
    const second = { ...consumedTaskNotification('other'), uuid: 'other', parentUuid: hook.uuid,
      sessionId: 'session-1', origin: { kind: 'task-notification', runId: 'other-run' } };
    const other = { session_id: 'session-1', task_id: 'other', run_id: 'other-run' };
    await fs.truncate(file);
    await append(anchor, prompt, hook, second);
    expect(await classify()).toBe('external');
    await session.handleNativeMessage(buildSDKMessage({ type: 'system', subtype: 'task_started', is_backgrounded: true, ...other }), 1);
    expect(await classify()).toBe('pending');
    await session.handleNativeMessage(buildSDKMessage({
      type: 'system', subtype: 'task_notification', summary: 'Other finished', ...other,
    }), 1);
    expect(await classify()).toBe('local');
    expect(await classify(afterHook)).toBe('local');
    await fs.truncate(file);
    await append(anchor, prompt, hook, { type: 'assistant', uuid: 'outside', parentUuid: hook.uuid }, { ...second, parentUuid: 'outside' });
    expect(await classify()).toBe('external');
    await fs.truncate(file);
    await append(anchor, prompt, hook);
    session.handleNativeQueryOpened({} as sdkModule.Query);
    expect(await classify()).toBe('external');
  } finally {
    await session.dispose();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it('attributes interim events and linked hooks only to a live Monitor in the same session', async () => {
  const session = new ClaudeExecutionSession((await createHost()).host.getRuntimeHost('claude'), createConfig());
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'claudian-monitor-'));
  const file = path.join(directory, 'session-1.jsonl');
  const anchor = { type: 'assistant', uuid: 'last-reply' };
  const monitor = { task_id: 'watch', task_type: 'monitor', description: 'Watch log', run_id: 'run-1' };
  const level = (tasks: sdkModule.SDKBackgroundTasksChangedMessage['tasks']) => session.handleNativeMessage(buildSDKMessage({
    type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1', tasks,
  }), 1);
  const prompt = {
    type: 'user', uuid: 'event', parentUuid: anchor.uuid, sessionId: 'session-1',
    origin: { kind: 'task-notification', producer: 'session-task' },
    message: { role: 'user', content: '<task-notification>\n<task-id>watch</task-id>\n'
      + '<summary>Monitor event: "Watch log"</summary>\n<event>line added</event>\n</task-notification>' },
  };
  const hook = { type: 'attachment', attachment: { type: 'hook_success' }, uuid: 'hook', parentUuid: prompt.uuid };
  try {
    const sample = async (...entries: object[]) => {
      await fs.writeFile(file, [anchor, ...entries].map(entry => JSON.stringify(entry) + '\n').join(''));
      return (await readSDKSessionRevision(file))!;
    };
    const baseline = await sample();
    const classify = (current: string, previous = baseline) => {
      const check = session.beginNativeHistoryCheck();
      try { return check.classify(previous, current); } finally { check.dispose(); }
    };
    const event = await sample(prompt);
    const withHook = await sample(prompt, hook);
    await level([{ ...monitor, task_type: 'local_bash' }]);
    expect(classify(event)).toBe('external');
    await level([monitor]);
    expect(classify(event)).toBe('local');
    await session.handleNativeMessage(buildSDKMessage({ type: 'system', subtype: 'task_started', session_id: 'session-1', ...monitor }), 1);
    expect(classify(withHook)).toBe('local');
    expect(classify(withHook, event)).toBe('local');
    expect(classify(await sample({ ...prompt, origin: { ...prompt.origin, runId: monitor.run_id } }))).toBe('local');
    for (const entry of [
      { ...prompt, sessionId: 'other-session' },
      { ...prompt, origin: { ...prompt.origin, producer: 'other' } },
      { ...prompt, origin: { ...prompt.origin, runId: 'other-run' } },
      { ...prompt, message: { content: prompt.message.content.replace('<event>line added</event>', '') } },
      { ...prompt, message: consumedTaskNotification('watch').message },
    ]) {
      expect(classify(await sample(entry))).toBe('external');
    }
    const foreign = { ...prompt, uuid: 'other', message: { content: prompt.message.content.replace('watch', 'other') } };
    expect(classify(await sample(foreign, { ...prompt, parentUuid: foreign.uuid }))).toBe('external');
    expect(classify(await sample(prompt, hook, { type: 'assistant', uuid: 'outside', parentUuid: hook.uuid }))).toBe('external');
    await level([]);
    expect(classify(event)).toBe('external');
    await level([monitor]);
    await session.handleNativeMessage(buildSDKMessage({
      type: 'system', subtype: 'task_notification', session_id: 'session-1', task_id: monitor.task_id, run_id: monitor.run_id, summary: 'Finished',
    }), 1);
    expect(classify(event)).toBe('external');
  } finally {
    await session.dispose();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it('blocks idle release while Claude Code reports a live background task', async () => {
  const session = new ClaudeExecutionSession((await createHost()).host.getRuntimeHost('claude'), createConfig());
  const tasksChanged = (tasks: sdkModule.SDKBackgroundTasksChangedMessage['tasks']) => buildSDKMessage({ type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1', tasks });
  const shell = { task_id: 'shell', task_type: 'local_bash', description: 'Wait for the build' };
  try {
    expect(session.blocksIdleRelease()).toBe(false);
    await session.handleNativeMessage(tasksChanged([{ task_id: 'watcher', task_type: 'monitor', description: 'Watch', ambient: true }]), 1);
    expect(session.blocksIdleRelease()).toBe(false);
    await session.handleNativeMessage(tasksChanged([shell]), 1);
    expect(session.blocksIdleRelease()).toBe(true);
    // The level replaces the set, so a missed task_notification cannot keep the task running.
    await session.handleNativeMessage(tasksChanged([]), 1);
    expect(session.blocksIdleRelease()).toBe(false);
    await session.handleNativeMessage(tasksChanged([shell]), 1);
    // Cancelling automatic output keeps the process, so its task level still applies.
    await session.handleNativeMessage(buildSDKMessage({ type: 'assistant', message: { id: 'automatic', content: [{ type: 'text', text: 'Automatic output' }] } }), 1);
    session.cancel();
    await session.handleNativeMessage(tasksChanged([]), 1);
    await session.handleNativeMessage(buildSDKMessage({ type: 'result', subtype: 'success' }), 1);
    expect(session.blocksIdleRelease()).toBe(false);
    await session.handleNativeMessage(tasksChanged([shell]), 1);
    // A new CLI process starts with no background tasks.
    session.handleNativeQueryOpened({} as sdkModule.Query);
    expect(session.blocksIdleRelease()).toBe(false);
  } finally { await session.dispose(); }
});

it('settles a background agent that the interrupt of its requested turn kills', async () => {
  const interrupted = deferred<null>();
  const nextTurn = deferred<null>();
  const keepOpen = deferred<null>();
  // Claude Code 2.1.337 kills the agent inside the interrupt and reports it before the turn's result,
  // then folds the queued notification into the next user turn.
  const queued = '<task-notification>\n<task-id>agent</task-id>\n<tool-use-id>spawn</tool-use-id>\n<status>killed</status>\n'
    + '<summary>Task "Sleeper" was stopped by the user</summary>\n<note>It is no longer running.</note>\n</task-notification>';
  const query = createScriptedPersistentQuery([[
    { type: 'system', subtype: 'init', session_id: 'session-1' },
    ...launchedBackgroundAgent(),
    interrupted.promise,
    { type: 'system', subtype: 'task_updated', session_id: 'session-1', task_id: 'agent', patch: { status: 'killed' } },
    { type: 'system', subtype: 'task_notification', session_id: 'session-1', task_id: 'agent', tool_use_id: 'spawn',
      status: 'stopped', summary: 'Sleeper', output_file: '' },
    { type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1', tasks: [] },
    { type: 'assistant', message: { id: 'late', content: [{ type: 'text', text: 'Late output' }] } },
    { type: 'result', subtype: 'error_during_execution' },
    nextTurn.promise,
    { type: 'system', subtype: 'init', session_id: 'session-1' },
    { type: 'user', uuid: 'queued-echo', parent_tool_use_id: null, isReplay: true, message: { role: 'user', content: queued } },
    { type: 'assistant', message: { id: 'next', content: [{ type: 'text', text: 'Next answer' }] } },
    { type: 'result', subtype: 'success' },
    keepOpen.promise,
  ]]);
  vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
    .mockResolvedValueOnce(receiveInput(query) as never);
  const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
  const sessionEvents: ProviderSessionEvent[] = [];
  session.onEvent(event => sessionEvents.push(event));
  const run = session.execute(createRequest());
  const runEvents = collectEvents(run.events);
  let nextEvents: Promise<ProviderExecutionEvent[]> | undefined;
  try {
    await waitFor(() => session.getBackgroundTasks?.().length === 1);
    run.cancel();
    expect(query.interrupt).toHaveBeenCalled();
    interrupted.resolve(null);
    expect((await runEvents).at(-1)?.type).toBe('cancelled');
    await waitFor(() => session.getBackgroundTasks?.().length === 0);
    expect(sessionEvents.filter(event => event.type === 'async_subagent_completed')).toEqual([
      // The spawning call names the card even when its launch result was fenced before chat bound the task id.
      expect.objectContaining({ subagentId: 'agent', toolCallId: 'spawn', status: 'cancelled', result: 'Sleeper' }),
    ]);

    nextEvents = collectEvents(session.execute(createRequest({ input: [{ type: 'text', text: 'Next' }] })).events);
    await waitFor(() => getNativeInputs().length === 2);
    nextTurn.resolve(null);
    const next = await nextEvents;
    expect(next.filter(event => event.type === 'text_delta').map(event => event.text)).toEqual(['Next answer']);
    // The killed agent's notification appears once, where the next turn's replay consumed it.
    expect(sessionEvents.filter(event => event.type === 'task_notification').map(event => event.content))
      .toEqual(['Task "Sleeper" was stopped by the user']);
    // The cancelled turn's own output stays fenced instead of opening an automatic turn.
    expect(sessionEvents.some(event => event.type === 'background_turn_started')).toBe(false);
    expect(sessionEvents.some(event => event.type === 'text_delta' && event.text === 'Late output')).toBe(false);
  } finally {
    interrupted.resolve(null); nextTurn.resolve(null); keepOpen.resolve(null);
    await runEvents; await nextEvents; await session.dispose(); vi.restoreAllMocks();
  }
});

it.each([
  { name: 'a resumable session', config: {} },
  // A side chat keeps no resume id, so only the native messages name its session.
  { name: 'a side chat', config: { lifecycle: 'ephemeral', nativePersistence: 'disabled-if-supported' } as const },
])('ends the background agents of a Claude Code process that exits on its own as failed in $name', async ({ config }) => {
  const crash = deferred<null>();
  vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
    .mockResolvedValueOnce((({ prompt }: { prompt: AsyncIterable<sdkModule.SDKUserMessage> }) => createInputDrivenQuery(prompt, async function* (nextInput) {
      await nextInput();
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      yield* launchedBackgroundAgent();
      // The process then exits without a result, a notification or another level.
      await crash.promise;
    })) as never);
  const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig(config));
  const sessionEvents: ProviderSessionEvent[] = [];
  session.onEvent(event => sessionEvents.push(event));
  const runEvents = collectEvents(session.execute(createRequest()).events);
  try {
    await waitFor(() => session.getBackgroundTasks?.().length === 1);
    expect(sessionEvents.some(event => event.type === 'async_subagent_completed')).toBe(false);
    crash.resolve(null);
    // The accepted turn ends as provider-ended; the end handler has run once its events close.
    await runEvents;
    expect(session.getBackgroundTasks?.()).toEqual([]);
    expect(sessionEvents.filter(event => event.type === 'async_subagent_completed')).toEqual([
      expect.objectContaining({ subagentId: 'agent', toolCallId: 'spawn', status: 'error', providerSessionId: 'session-1' }),
    ]);
  } finally { crash.resolve(null); await runEvents; await session.dispose(); vi.restoreAllMocks(); }
});

it('projects Claude Code live background tasks for presentation and stops one through the native query', async () => {
  const session = new ClaudeExecutionSession((await createHost()).host.getRuntimeHost('claude'), createConfig());
  let changes = 0;
  session.onEvent(event => { if (event.type === 'background_tasks_changed') changes += 1; });
  /** How many background_tasks_changed events the given native messages produce. */
  const announced = async (...messages: Parameters<typeof buildSDKMessage>[0][]) => {
    const before = changes;
    for (const message of messages) await session.handleNativeMessage(buildSDKMessage(message), 1);
    return changes - before;
  };
  const level = (tasks: sdkModule.SDKBackgroundTasksChangedMessage['tasks']) => ({ type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1', tasks }) as const;
  const started = (taskId: string, toolUseId: string, backgrounded?: boolean) => ({
    type: 'system', subtype: 'task_started', task_id: taskId, tool_use_id: toolUseId, description: taskId,
    ...(backgrounded === undefined ? {} : { is_backgrounded: backgrounded }),
  }) as const;
  const agent = { task_id: 'agent', task_type: 'local_agent', subagent_type: 'Explore', description: 'Survey the tests' };
  const shell = { task_id: 'shell', task_type: 'local_bash', description: 'npm run build', parent_task_id: 'agent' };
  const query = createIdlePersistentQuery();
  try {
    session.handleNativeQueryOpened(query as unknown as sdkModule.Query);
    // The launching tool call can arrive before the task joins the level; ambient tasks never show.
    expect(await announced(started('agent', 'tool-agent', true),
      level([agent, { task_id: 'watch', task_type: 'monitor', description: 'Watch', ambient: true }]))).toBe(1);
    expect(session.getBackgroundTasks()).toEqual([
      expect.objectContaining({ id: 'agent', kind: 'agent', agentId: 'agent', agentType: 'Explore', description: 'Survey the tests', toolCallId: 'tool-agent' }),
    ]);
    const agentSince = session.getBackgroundTasks()[0]!.since;

    // Only an agent row carries its card, so a shell's launching call changes nothing.
    expect(await announced(level([agent, shell]))).toBe(1);
    expect(await announced(started('shell', 'tool-shell', true))).toBe(0);
    expect(session.getBackgroundTasks()).toEqual([
      expect.objectContaining({ id: 'agent', since: agentSince }),
      { id: 'shell', kind: 'shell', description: 'npm run build', parentId: 'agent', since: expect.any(Number) },
    ]);
    // An unchanged level is not a change.
    expect(await announced(level([agent, shell]))).toBe(0);

    // A task with no background mode can start before it joins the level, with other changes between.
    expect(await announced(started('watch-log', 'tool-watch'), level([agent]),
      level([agent, { task_id: 'watch-log', task_type: 'monitor', description: 'Watch the log' }]))).toBe(2);
    expect(session.getBackgroundTasks()).toEqual([
      expect.objectContaining({ id: 'agent' }),
      { id: 'watch-log', kind: 'monitor', description: 'Watch the log', since: expect.any(Number) },
    ]);

    await session.stopBackgroundTask('agent');
    expect(query.stopTask).toHaveBeenCalledExactlyOnceWith('agent');

    // A new CLI process starts with no background tasks.
    const before = changes;
    session.handleNativeQueryOpened(createIdlePersistentQuery() as unknown as sdkModule.Query);
    expect(changes - before).toBe(1);
    expect(session.getBackgroundTasks()).toEqual([]);
  } finally { await session.dispose(); }
});

it('keeps a foreground task completion out of the transcript after the level listed and dropped it', async () => {
  const session = new ClaudeExecutionSession((await createHost()).host.getRuntimeHost('claude'), createConfig());
  const events: ProviderSessionEvent[] = [];
  session.onEvent(event => events.push(event));
  try {
    for (const message of ([
      { type: 'system', subtype: 'task_started', task_id: 'review', tool_use_id: 'tool-review', description: 'Review', is_backgrounded: false },
      { type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1', tasks: [{ task_id: 'review', task_type: 'local_agent', description: 'Review' }] },
      { type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1', tasks: [] },
      { type: 'system', subtype: 'task_notification', session_id: 'session-1', task_id: 'review', status: 'completed', summary: 'Foreground result' },
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'assistant', message: { id: 'after', content: [{ type: 'text', text: 'Automatic output' }] } },
    ] satisfies Parameters<typeof buildSDKMessage>[0][]).map(buildSDKMessage)) {
      await session.handleNativeMessage(message, 1);
    }
    expect(events.filter(event => event.type === 'task_notification')).toEqual([]);
    expect(session.getBackgroundTasks()).toEqual([]);
  } finally { await session.dispose(); }
});

it('keeps task notification state across requested turns of one persistent query', async () => {
  let sends = 0;
  vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
    .mockResolvedValueOnce(((params: { prompt: AsyncIterable<sdkModule.SDKUserMessage> }) =>
      createPromptDrivenPersistentQuery(params.prompt, () => ++sends === 1 ? [
        { type: 'system', subtype: 'init', session_id: 'session-1' },
        { type: 'system', subtype: 'task_started', task_id: 'foreground', is_backgrounded: false },
        { type: 'system', subtype: 'task_started', task_id: 'background', is_backgrounded: true },
        { type: 'result', subtype: 'success' },
      ] : [
        { type: 'system', subtype: 'init', session_id: 'session-1' },
        { type: 'system', subtype: 'task_notification', session_id: 'session-1', task_id: 'foreground', status: 'completed', summary: 'Foreground result' },
        { type: 'system', subtype: 'task_notification', session_id: 'session-1', task_id: 'background', status: 'completed', summary: 'Background result' },
        { type: 'assistant', message: { id: 'requested', content: [{ type: 'text', text: 'Second requested answer' }] } },
        { type: 'result', subtype: 'success' },
        { type: 'system', subtype: 'init', session_id: 'session-1' },
        { type: 'assistant', message: { id: 'automatic', content: [{ type: 'text', text: 'Automatic answer' }] } },
        { type: 'result', subtype: 'success' },
      ])) as never);
  const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
  const events: ProviderSessionEvent[] = [];
  session.onEvent(event => events.push(event));
  try {
    await collectEvents(session.execute(createRequest()).events);
    await collectEvents(session.execute(createRequest()).events);
    await waitFor(() => events.some(event => event.type === 'background_turn_completed'));
    expect(events.filter(event => event.type === 'task_notification')).toEqual([
      expect.objectContaining({ content: 'Background result' }),
    ]);
  } finally { await session.dispose(); vi.restoreAllMocks(); }
});

it('keeps a completion during automatic request startup for the following turn', async () => {
  const session = new ClaudeExecutionSession((await createHost()).host.getRuntimeHost('claude'), createConfig());
  const order: string[] = [];
  session.onEvent(event => {
    if (event.type === 'task_notification') order.push(event.content);
    if (event.type === 'background_turn_started') order.push('turn started');
    if (event.type === 'text_delta') order.push(event.text);
  });
  try {
    for (const message of ([
      // Not captured: an init with no selected notification, like a process's startup init, opens no turn.
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      // Captured SDK order: A completes, automatic init, B completes, first A chunk.
      { type: 'system', subtype: 'task_notification', session_id: 'session-1', task_id: 'a', status: 'completed', summary: 'FIRST_DONE' },
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'system', subtype: 'task_notification', session_id: 'session-1', task_id: 'b', status: 'completed', summary: 'SECOND_DONE' },
      { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'first', usage: {} } } },
      { type: 'assistant', message: { id: 'first', content: [{ type: 'text', text: 'First automatic answer' }] } },
      { type: 'result', subtype: 'success' },
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'assistant', message: { id: 'second', content: [{ type: 'text', text: 'Second automatic answer' }] } },
      { type: 'result', subtype: 'success' },
    ] satisfies Parameters<typeof buildSDKMessage>[0][]).map(buildSDKMessage)) {
      await session.handleNativeMessage(message, 1);
      if (message.type === 'system' && message.subtype === 'init') order.push('init handled');
    }
    // Each automatic turn opens at its init, not its first token, which still publishes the notification it consumes.
    expect(order).toEqual([
      'init handled', 'turn started', 'init handled', 'FIRST_DONE', 'First automatic answer',
      'turn started', 'init handled', 'SECOND_DONE', 'Second automatic answer',
    ]);
  } finally { await session.dispose(); }
});

it.each(['result', 'ends', 'throws'] as const)('settles a notification turn stopped before its first token at its own boundary (native %s)', async ending => {
  const stopped = deferred<null>();
  const keepOpen = deferred<null>();
  const messages = [
    { type: 'system', subtype: 'init', session_id: 'session-1' },
    { type: 'result', subtype: 'success' },
    { type: 'system', subtype: 'task_notification', session_id: 'session-1', task_id: 'a', status: 'completed', summary: 'FIRST_DONE' },
    { type: 'system', subtype: 'init', session_id: 'session-1' },
    // B completes after A's turn was selected, so it belongs to the next turn.
    { type: 'system', subtype: 'task_notification', session_id: 'session-1', task_id: 'b', status: 'completed', summary: 'SECOND_DONE' },
    stopped.promise,
    ...(ending === 'result' ? [
      { type: 'result', subtype: 'success' },
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'assistant', message: { id: 'second', content: [{ type: 'text', text: 'Second automatic answer' }] } },
      { type: 'result', subtype: 'success' },
      keepOpen.promise,
    ] : []),
  ];
  const query = ending === 'throws'
    ? createFailingPersistentQuery(messages, new Error('Claude Code exited'))
    : createScriptedPersistentQuery([messages]);
  vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
    .mockResolvedValueOnce(receiveInput(query) as never);
  const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
  const events: ProviderSessionEvent[] = [];
  session.onEvent(event => events.push(event));
  const order = () => events.flatMap(event => event.type === 'task_notification' ? [event.content]
    : event.type === 'background_turn_completed' ? [`turn ${event.reason}`]
      : event.type === 'text_delta' ? [event.text]
        : event.type === 'session_error' ? [event.message] : []);
  try {
    await collectEvents(session.execute(createRequest()).events);
    await waitFor(() => events.some(event => event.type === 'async_subagent_completed' && event.subagentId === 'b'));
    // Stop is available from init; the interrupted turn consumed A, as native history records it.
    session.cancel();
    stopped.resolve(null);
    const settled = ending === 'result' ? 'turn completed' : 'turn interrupted';
    await waitFor(() => order().includes(settled));
    // A process that ends instead takes B's pending turn with it.
    expect(order()).toEqual(['FIRST_DONE', 'turn interrupted',
      ...(ending === 'result' ? ['SECOND_DONE', 'Second automatic answer', 'turn completed'] : [])]);
  } finally {
    stopped.resolve(null);
    keepOpen.resolve(null);
    await session.dispose();
    vi.restoreAllMocks();
  }
});

it('ends a notification turn opened at init when a cancelled send replaces its process', async () => {
  const updateBarrier = deferred<void>();
  const keepOpen = deferred<unknown>();
  const query = createScriptedPersistentQuery([[
    { type: 'system', subtype: 'init', session_id: 'session-1' },
    { type: 'result', subtype: 'success' },
    { type: 'system', subtype: 'task_notification', session_id: 'session-1', task_id: 'task-1', status: 'completed', summary: 'Task finished' },
    { type: 'system', subtype: 'init', session_id: 'session-1' },
    keepOpen.promise,
  ]]);
  query.setModel.mockImplementationOnce(() => updateBarrier.promise);
  vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
    .mockResolvedValueOnce(receiveInput(query) as never);
  const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
  const background: ProviderSessionEvent[] = [];
  session.onEvent(event => background.push(event));
  try {
    await collectEvents(session.execute(createRequest()).events);
    await waitFor(() => background.some(event => event.type === 'background_turn_started'));
    // A send in the gap that changes the model is cancelled while the setting applies, before handoff.
    const cancelled = session.execute(createRequest({
      configuration: { ...createRequest().configuration, model: 'claude-opus-4-6' },
    }));
    const cancelledEvents = collectEvents(cancelled.events);
    await waitFor(() => query.setModel.mock.calls.length === 1);
    cancelled.cancel();
    expect((await cancelledEvents).at(-1)?.type).toBe('cancelled');
    // The detached process can no longer report the turn's result; the turn still owns its notification.
    expect(background.flatMap(event => event.type === 'task_notification' ? [event.content]
      : event.type === 'background_turn_completed' ? [`turn ${event.reason}`] : [])).toEqual(['Task finished', 'turn provider-ended']);
    expect(session.getSnapshot().status).toBe('idle');
  } finally {
    updateBarrier.resolve(undefined);
    keepOpen.resolve(null);
    await session.dispose();
  }
});

it('publishes a notification turn at its init, so a send before its first token joins work already in progress', async () => {
  const atInit = deferred<null>();
  const continuation = deferred<unknown>();
  const keepOpen = deferred<unknown>();
  const query = createScriptedPersistentQuery([[
    { type: 'system', subtype: 'init', session_id: 'session-1' },
    { type: 'assistant', message: { id: 'first', content: [{ type: 'text', text: 'Started the task' }] } },
    { type: 'result', subtype: 'success' },
    { type: 'system', subtype: 'task_notification', session_id: 'session-1', task_id: 'task-1', status: 'completed', summary: 'Task finished' },
    { type: 'system', subtype: 'init', session_id: 'session-1' },
    { then: (resolve: (value: null) => void) => { atInit.resolve(null); resolve(null); } },
    // Claude is still waiting for the notification turn's first token when the user sends.
    continuation.promise,
    { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'automatic', usage: {} } } },
    { type: 'assistant', message: { id: 'automatic', content: [{ type: 'text', text: 'Task done; follow-up received.' }] } },
    { type: 'result', subtype: 'success' },
    keepOpen.promise,
  ]]);
  vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
    .mockResolvedValueOnce(receiveInput(query) as never);
  const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig());
  const background: ProviderSessionEvent[] = [];
  session.onEvent(event => background.push(event));
  let followUp: Promise<ProviderExecutionEvent[]> | undefined;
  try {
    await collectEvents(session.execute(createRequest()).events);
    // The consumer handles the automatic init before reaching the next scripted step.
    await atInit.promise;
    expect(background.map(event => event.type)).toContain('background_turn_started');
    followUp = collectEvents(session.execute(createRequest({ input: [{ type: 'text', text: 'Follow up' }] })).events);
    await waitFor(() => getEncodedPrompts().includes('Follow up'));
    continuation.resolve(null);
    const events = await followUp;
    // The requested run owns the output once, and the turn opened at init closes without output of its own.
    const texts = (from: Array<ProviderExecutionEvent | ProviderSessionEvent>) => from.flatMap(event => event.type === 'text_delta' ? [event.text] : []);
    expect(texts(events)).toEqual(['Task done; follow-up received.']);
    expect(texts(background)).toEqual([]);
    expect(events.at(-1)?.type).toBe('turn_completed');
    expect(background.filter(event => event.type === 'background_turn_started')).toHaveLength(1);
    expect(background.filter(event => event.type === 'background_turn_completed')).toHaveLength(1);
    expect(session.getSnapshot().status).toBe('idle');
  } finally {
    continuation.resolve(null);
    keepOpen.resolve(null);
    await followUp;
    await session.dispose();
  }
});

describe('Claude prompt suggestions', () => {
  beforeEach(() => { sdkMock.resetMockMessages(); });

  it('opts in only for requested main turns and restarts when the setting changes', async () => {
    const { host } = await createHost();
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude')).createSession(createConfig());
    const request = createRequest();
    Object.assign(request.configuration, { promptSuggestions: true });
    const launch = () => sdkMock.getLastOptions();
    const flagEnabled = () => (launch()?.settings as { promptSuggestionEnabled?: boolean } | undefined)
      ?.promptSuggestionEnabled;
    try {
      await collectEvents(session.execute(request).events);
      expect(launch()).not.toHaveProperty('promptSuggestions');
      expect(flagEnabled()).toBeUndefined();
      const initialQuery = sdkMock.getLastResponse();
      updateClaudeProviderSettings(host.settings, { promptSuggestions: true });
      await collectEvents(session.execute(request).events);
      expect(launch()?.promptSuggestions).toBe(true);
      // The flag-settings layer outranks `promptSuggestionEnabled: false` in settings.json, while
      // leaving the env override unset keeps Claude Code's near-limit suppression.
      expect(flagEnabled()).toBe(true);
      expect(launch()?.env).not.toHaveProperty('CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION');
      expect(sdkMock.getLastResponse()).not.toBe(initialQuery);
      const enabledQuery = sdkMock.getLastResponse();
      updateClaudeProviderSettings(host.settings, { promptSuggestions: false });
      await collectEvents(session.execute(request).events);
      expect(launch()).not.toHaveProperty('promptSuggestions');
      expect(flagEnabled()).toBeUndefined();
      expect(sdkMock.getLastResponse()).not.toBe(enabledQuery);
      updateClaudeProviderSettings(host.settings, { promptSuggestions: true });
      await collectEvents(session.execute(createRequest()).events);
      expect(launch()).not.toHaveProperty('promptSuggestions');
      expect(flagEnabled()).toBeUndefined();
    } finally { await session.dispose(); }
  });

  it('delivers a trailing suggestion as a transient event owned by the completed turn', async () => {
    const { host } = await createHost();
    updateClaudeProviderSettings(host.settings, { promptSuggestions: true });
    const session = new ClaudeExecutionBackend(host.getRuntimeHost('claude')).createSession(createConfig());
    const events: ProviderSessionEvent[] = [];
    session.onEvent(event => events.push(event));
    const request = createRequest();
    Object.assign(request.configuration, { promptSuggestions: true });
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'suggestion-session' },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Done' }] } },
      { type: 'result', subtype: 'success', session_id: 'suggestion-session' },
      { type: 'prompt_suggestion', suggestion: 'Add tests', session_id: 'suggestion-session', uuid: 'suggestion' },
    ], { appendResult: false });
    try {
      const run = session.execute(request);
      const output = await collectEvents(run.events);
      await new Promise(resolve => setImmediate(resolve));
      expect(output.at(-1)?.type).toBe('turn_completed');
      expect(events).toContainEqual(expect.objectContaining({
        type: 'prompt_suggestion', suggestion: 'Add tests', originatingTurnId: run.turnId,
      }));
      expect(JSON.stringify(session.getSnapshot())).not.toContain('Add tests');
      expect(output.some(event => (event as { type: string }).type === 'prompt_suggestion')).toBe(false);
    } finally { await session.dispose(); }
  });
});

vi.mock('node:fs/promises', async () => ({ ...await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises') }));

it.each(['allow', 'deny', 'question'] as const)('routes a native %s interaction and publishes its tool result in the requesting turn', async decision => {
  const nativeAbort = new AbortController();
  const toolStarted = deferred<void>();
  const answered = deferred<null>();
  const toolName = decision === 'question' ? 'AskUserQuestion' : 'Bash';
  const input = decision === 'question'
    ? { questions: [{ question: 'Continue?', header: 'Choice', options: [], multiSelect: false }] }
    : { command: 'ls /external/path' };
  const port = createInteractionPort();
  port.requestApproval.mockImplementation(async request => answerApproval(request, decision === 'deny' ? 'deny' : 'allow'));
  port.askUserQuestion.mockImplementation(async request => ({ interactionId: request.interactionId, answers: { answer: 'yes' } }));
  sdkMock.setMockMessages([
    { type: 'system', subtype: 'init', session_id: 'interaction-session' },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'native-tool-1', name: toolName, input }] } },
    answered.promise,
    { type: 'user',
      ...(decision === 'question' ? { tool_use_result: { answers: { answer: 'yes' } } } : {}),
      message: { content: [{ type: 'tool_result', tool_use_id: 'native-tool-1', content: decision === 'deny' ? 'The tool was not run.' : 'done', is_error: decision === 'deny' }] } },
    { type: 'result', subtype: 'success' },
  ], { appendResult: false });
  const session = new ClaudeExecutionBackend((await createHost()).host.getRuntimeHost('claude')).createSession(createConfig({ interactionPort: port }));
  const events: ProviderExecutionEvent[] = [];
  const done = (async () => {
    for await (const event of session.execute(createRequest()).events) {
      events.push(event);
      if (event.type === 'tool_started') toolStarted.resolve();
    }
  })();
  try {
    await toolStarted.promise;
    const nativeResult = await sdkMock.getLastOptions()!.canUseTool!(toolName, input, {
      signal: nativeAbort.signal, toolUseID: 'native-tool-1', requestId: 'native-request-1',
      suggestions: [{ type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'ls *' }], destination: 'session' }],
    });
    const scope = events.find(event => event.type === 'tool_started')!.scope;
    if (scope.kind !== 'requested') throw new Error('Expected requested turn');
    const request = decision === 'question' ? port.askUserQuestion.mock.calls[0][0] : port.requestApproval.mock.calls[0][0];
    expect(request).toMatchObject({
      interactionId: `claude:${scope.sessionInstanceId}:native-tool-1`,
      sessionInstanceId: scope.sessionInstanceId, turnId: scope.turnId,
    });
    const questionShape = { kind: 'question', input: expect.objectContaining({ questions: [expect.objectContaining({ isOther: true })] }) };
    const approvalShape = { toolName: 'Bash' };
    const invocation = decision === 'question' ? port.askUserQuestion.mock.calls[0] : port.requestApproval.mock.calls[0];
    expect(invocation).toEqual([expect.objectContaining(decision === 'question' ? questionShape : approvalShape), nativeAbort.signal]);
    const questionInput = expect.objectContaining({ answers: { answer: 'yes' } });
    expect(nativeResult).toEqual(decision === 'question'
      ? { behavior: 'allow', updatedInput: questionInput }
      : decision === 'allow'
        ? { behavior: 'allow', updatedInput: input, decisionClassification: 'user_temporary' }
        : { behavior: 'deny', message: 'User denied this action.', interrupt: false });
    expect(port.dismissInteraction).toHaveBeenCalledExactlyOnceWith(request.interactionId, 'resolved');
    answered.resolve(null);
    await done;
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_completed', toolCallId: 'native-tool-1',
      ...(decision === 'deny' ? { isError: true, isBlocked: true, content: 'The tool was not run.' } : {}),
      ...(decision === 'question' ? { resultDetails: { resolvedAnswers: { answer: 'yes' } } } : {}),
      scope: expect.objectContaining({ turnId: scope.turnId }),
    }));
    expect(events.at(-1)?.type).toBe('turn_completed');
  } finally {
    answered.resolve(null);
    await session.dispose();
    await done;
  }
});

function createClaudeCoordinator(
  runtimeHost: ProviderRuntimeHost,
  interactionPort: ProviderInteractionPort,
  onToolStarted?: (toolCallId: string) => void,
) {
  const lifecycleRegistry = new ProviderExecutionLifecycleRegistry();
  const backend = new ClaudeExecutionBackend(runtimeHost);
  const observe = (event: { readonly type: string; readonly toolCallId?: string }) => {
    if (event.type === 'tool_started' && event.toolCallId) onToolStarted?.(event.toolCallId);
  };
  const coordinator = new ChatExecutionCoordinator({
    lifecycleRegistry,
    resolveBackend: () => backend,
    persistence: {
      persistExecutionSnapshot: async () => true,
      registerExecutionBinding: () => undefined,
      releaseExecutionBinding: () => undefined,
      assertConversationExecutionAuthority: async () => undefined,
      recordConversationActivity: async () => undefined,
    },
    interactionPort,
    workingDirectory: '/vault',
    createId: () => 'binding-bg-approval',
    onRequestedEvent: observe,
    onSessionEvent: observe,
  });
  const submit = (id: string, text: string) => coordinator.execute({
    submissionId: id, timestamp: 1, rawDisplayText: text, canonicalText: text, images: [],
    configuration: createRequest().configuration, toolPolicy: { kind: 'provider-default' as const },
  });
  return {
    coordinator,
    submit,
    dispose: async () => {
      await coordinator.dispose();
      await lifecycleRegistry.dispose();
    },
  };
}

it.each([
  { name: 'allow after launching turn ends while idle', timing: 'after-idle', decision: 'allow' },
  { name: 'deny after launching turn ends while idle', timing: 'after-idle', decision: 'deny' },
  { name: 'cancel idle background approval via coordinator', timing: 'cancel-idle', decision: 'allow' },
  { name: 'allow when a later turn completes before the user answers', timing: 'across-later-turn', decision: 'allow' },
  { name: 'allow when the launching turn finishes before the user answers', timing: 'during-launch-turn', decision: 'allow' },
] as const)('routes background subagent approvals through ChatExecutionCoordinator ($name)', async ({ timing, decision }) => {
  const childToolObserved = deferred<void>();
  const releaseChildTool = deferred<null>();
  const finishOutputTurn = deferred<null>();
  const finishLaunchTurn = deferred<null>();
  const releaseLaterTurn = deferred<null>();
  const keepOpen = deferred<null>();
  const approvalOpened = deferred<void>();
  const releaseApproval = deferred<void>();
  let capturedOptions: sdkModule.Options | undefined;
  const childToolUse = {
    type: 'assistant', parent_tool_use_id: 'spawn',
    message: { id: 'child-bash-msg', content: [{ type: 'tool_use', id: 'child-bash', name: 'Bash', input: { command: 'rm -rf ./*' } }] },
  };
  let sends = 0;
  vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
    .mockResolvedValueOnce(((params: { prompt: AsyncIterable<sdkModule.SDKUserMessage>; options?: sdkModule.Options }) => {
      capturedOptions = params.options;
      return createInputDrivenQuery(params.prompt, async function* (nextInput) {
        await nextInput();
        sends += 1;
        yield { type: 'system', subtype: 'init', session_id: 'session-1' };
        yield* launchedBackgroundAgent();
        yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'spawn', content: 'Launched in background' }] } };
        if (timing === 'during-launch-turn') {
          yield childToolUse;
          await finishLaunchTurn.promise;
          yield { type: 'result', subtype: 'success' };
          await keepOpen.promise;
          return;
        }
        yield { type: 'result', subtype: 'success' };
        if (timing === 'after-idle') {
          await releaseChildTool.promise;
          yield childToolUse;
          await finishOutputTurn.promise;
          yield { type: 'result', subtype: 'success' };
          await nextInput();
          sends += 1;
          yield { type: 'assistant', message: { id: 'post-bg', content: [{ type: 'text', text: 'Next send ok' }] } };
          yield { type: 'result', subtype: 'success' };
          await keepOpen.promise;
          return;
        }
        if (timing === 'cancel-idle') {
          await keepOpen.promise;
          return;
        }
        await nextInput();
        sends += 1;
        yield { type: 'assistant', message: { id: 'later-reply', content: [{ type: 'text', text: 'Second turn' }] } };
        yield childToolUse;
        await releaseLaterTurn.promise;
        yield { type: 'result', subtype: 'success' };
        await keepOpen.promise;
      });
    }) as never);

  const interactionPort = createInteractionPort();
  interactionPort.requestApproval.mockImplementation(async (request) => {
    approvalOpened.resolve();
    await releaseApproval.promise;
    return answerApproval(request, decision);
  });
  const harness = createClaudeCoordinator(
    (await createHost()).host.getRuntimeHost('claude'),
    interactionPort,
    id => { if (id === 'child-bash') childToolObserved.resolve(); },
  );
  let launchRun: Promise<unknown> | undefined;
  let laterRun: Promise<unknown> | undefined;
  let permissionResult: Awaited<ReturnType<sdkModule.CanUseTool>> | undefined;
  let dismissedMidTurn: number | undefined;
  let backgroundWorkWhilePending: boolean | undefined;
  let backgroundWorkAfterApproval: boolean | undefined;
  let backgroundWorkAfterSettle: boolean | undefined;
  let followUpStatus: string | undefined;
  try {
    await harness.coordinator.bindConversation({ conversationId: 'conv-bg-approval', providerId: 'claude' });
    launchRun = harness.submit('u1', 'Launch agent');
    const requestChildApproval = () => capturedOptions!.canUseTool!('Bash', { command: 'rm -rf ./*' }, {
      signal: new AbortController().signal, toolUseID: 'child-bash', agentID: 'agent', requestId: 'req-1',
    });
    if (timing === 'during-launch-turn') {
      await childToolObserved.promise;
      const permission = requestChildApproval();
      await Promise.race([approvalOpened.promise, permission]);
      finishLaunchTurn.resolve(null);
      await launchRun;
      dismissedMidTurn = interactionPort.dismissInteraction.mock.calls.length;
      backgroundWorkWhilePending = harness.coordinator.hasBackgroundWork;
      releaseApproval.resolve();
      permissionResult = await permission;
      backgroundWorkAfterApproval = harness.coordinator.hasBackgroundWork;
      backgroundWorkAfterSettle = harness.coordinator.hasBackgroundWork;
    } else {
      await launchRun;
      if (timing === 'after-idle') {
        releaseChildTool.resolve(null);
        await childToolObserved.promise;
        const permission = requestChildApproval();
        await Promise.race([approvalOpened.promise, permission]);
        dismissedMidTurn = interactionPort.dismissInteraction.mock.calls.length;
        backgroundWorkWhilePending = harness.coordinator.hasBackgroundWork;
        releaseApproval.resolve();
        permissionResult = await permission;
        // The child output frame also opened the ordinary backgroundTurn, which stays active until native result.
        backgroundWorkAfterApproval = harness.coordinator.hasBackgroundWork;
        finishOutputTurn.resolve(null);
        await waitFor(() => !harness.coordinator.hasBackgroundWork);
        backgroundWorkAfterSettle = harness.coordinator.hasBackgroundWork;
        followUpStatus = (await harness.submit('u2', 'After background')).status;
      } else if (timing === 'cancel-idle') {
        const permission = requestChildApproval();
        await Promise.race([approvalOpened.promise, permission]);
        dismissedMidTurn = interactionPort.dismissInteraction.mock.calls.length;
        backgroundWorkWhilePending = harness.coordinator.hasBackgroundWork;
        harness.coordinator.cancelBackgroundWork();
        releaseApproval.resolve();
        permissionResult = await permission;
        backgroundWorkAfterApproval = harness.coordinator.hasBackgroundWork;
        backgroundWorkAfterSettle = harness.coordinator.hasBackgroundWork;
      } else {
        laterRun = harness.submit('u2', 'Follow up');
        await childToolObserved.promise;
        const permission = requestChildApproval();
        await Promise.race([approvalOpened.promise, permission]);
        releaseLaterTurn.resolve(null);
        await laterRun;
        dismissedMidTurn = interactionPort.dismissInteraction.mock.calls.length;
        backgroundWorkWhilePending = harness.coordinator.hasBackgroundWork;
        releaseApproval.resolve();
        permissionResult = await permission;
        backgroundWorkAfterApproval = harness.coordinator.hasBackgroundWork;
        backgroundWorkAfterSettle = harness.coordinator.hasBackgroundWork;
      }
    }
    const expectedPermission = timing === 'cancel-idle'
      ? { behavior: 'deny', interrupt: true }
      : decision === 'allow'
        ? { behavior: 'allow', updatedInput: { command: 'rm -rf ./*' }, decisionClassification: 'user_temporary' }
        : { behavior: 'deny', message: 'User denied this action.', interrupt: false };
    expect(interactionPort.requestApproval).toHaveBeenCalledTimes(1);
    expect(dismissedMidTurn).toBe(0);
    expect(backgroundWorkWhilePending).toBe(true);
    expect(backgroundWorkAfterApproval).toBe(timing === 'after-idle');
    expect(backgroundWorkAfterSettle).toBe(false);
    expect(permissionResult).toMatchObject(expectedPermission);
    expect(followUpStatus).toBe(timing === 'after-idle' ? 'completed' : undefined);
    expect(sends).toBe(timing === 'across-later-turn' || timing === 'after-idle' ? 2 : 1);
  } finally {
    releaseChildTool.resolve(null); finishOutputTurn.resolve(null); finishLaunchTurn.resolve(null);
    releaseLaterTurn.resolve(null); releaseApproval.resolve(); keepOpen.resolve(null);
    await launchRun; await laterRun;
    await harness.dispose();
    vi.restoreAllMocks();
  }
});

it('keeps an unrelated background subagent approval alive when a new requested turn is cancelled before handoff', async () => {
  const holdCliResolution = deferred<string>();
  const cliResolutionEntered = deferred<void>();
  let resolveCount = 0;
  const { host } = await createProviderHostFixture({
    vault: sharedVault,
    beforePersist: () => { throw new Error('Unexpected write in a read-only host fixture'); },
    settings: {
      providerConfigs: { claude: claudeCatalogFixture(['claude-sonnet-4-5'], ['low', 'medium', 'high']) },
      model: 'claude-sonnet-4-5', permissionMode: 'ask', effortLevel: 'medium',
      mediaFolder: 'media', systemPrompt: '', userName: '',
    },
    overrides: {
      workingDirectory: '/vault',
      getResolvedProviderCliPath: vi.fn(async () => {
        if (++resolveCount === 1) return '/bin/claude';
        cliResolutionEntered.resolve();
        return await holdCliResolution.promise;
      }),
    },
  });
  const keepOpen = deferred<null>();
  const approvalOpened = deferred<void>();
  const releaseApproval = deferred<void>();
  let capturedOptions: sdkModule.Options | undefined;
  vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
    .mockResolvedValueOnce(((params: { prompt: AsyncIterable<sdkModule.SDKUserMessage>; options?: sdkModule.Options }) => {
      capturedOptions = params.options;
      return createInputDrivenQuery(params.prompt, async function* (nextInput) {
        await nextInput();
        yield { type: 'system', subtype: 'init', session_id: 'session-1' };
        yield* launchedBackgroundAgent();
        yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'spawn', content: 'Launched' }] } };
        yield { type: 'result', subtype: 'success' };
        await keepOpen.promise;
      });
    }) as never);

  const interactionPort = createInteractionPort();
  interactionPort.requestApproval.mockImplementation(async (request) => {
    approvalOpened.resolve();
    await releaseApproval.promise;
    return answerApproval(request, 'allow');
  });
  const harness = createClaudeCoordinator(host.getRuntimeHost('claude'), interactionPort);
  try {
    await harness.coordinator.bindConversation({ conversationId: 'conv-prehandoff', providerId: 'claude' });
    await harness.submit('u1', 'Launch agent');

    const permission = capturedOptions!.canUseTool!('Bash', { command: 'rm -rf ./*' }, {
      signal: new AbortController().signal, toolUseID: 'child-bash', agentID: 'agent', requestId: 'req-1',
    });
    await Promise.race([approvalOpened.promise, permission]);

    const cancelledTurn = harness.submit('u2', 'Pending foreground turn');
    await cliResolutionEntered.promise;
    harness.coordinator.cancel();
    holdCliResolution.resolve('/bin/claude');
    await expect(cancelledTurn).resolves.toMatchObject({ status: 'cancelled' });

    expect(interactionPort.dismissInteraction).not.toHaveBeenCalled();
    expect(harness.coordinator.hasBackgroundWork).toBe(true);
    releaseApproval.resolve();
    await expect(permission).resolves.toEqual({
      behavior: 'allow', updatedInput: { command: 'rm -rf ./*' }, decisionClassification: 'user_temporary',
    });
    expect(harness.coordinator.hasBackgroundWork).toBe(false);
  } finally {
    holdCliResolution.resolve('/bin/claude'); releaseApproval.resolve(); keepOpen.resolve(null);
    await harness.dispose();
    vi.restoreAllMocks();
  }
});

it('revokes background agent approval authority on level drop, ignores non-agents, preserves resumed run_id, and blocks ended nested children', async () => {
  const keepOpen = deferred<null>();
  let capturedOptions: sdkModule.Options | undefined;
  const query = createScriptedPersistentQuery([[
    { type: 'system', subtype: 'init', session_id: 'session-1' },
    { type: 'assistant', message: { id: 'launch', content: [
      { type: 'tool_use', id: 'spawn', name: 'Agent', input: { description: 'Sleeper', prompt: 'Sleep', run_in_background: true } },
    ] } },
    { type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1',
      tasks: [{ task_id: 'agent', run_id: 'run-1', task_type: 'local_agent', description: 'Sleeper' }] },
    { type: 'system', subtype: 'task_started', session_id: 'session-1', task_id: 'agent', run_id: 'run-1',
      tool_use_id: 'spawn', task_type: 'local_agent', description: 'Sleeper', is_backgrounded: true },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'spawn', content: 'Launched' }] } },
    { type: 'result', subtype: 'success' },
    keepOpen.promise,
  ]]);
  vi.spyOn(await import('@/providers/claude/loadClaudeAgentSDK'), 'loadClaudeAgentQuery')
    .mockResolvedValueOnce(((params: { prompt: AsyncIterable<sdkModule.SDKUserMessage>; options?: sdkModule.Options }) => {
      capturedOptions = params.options;
      return receiveInput(query)(params);
    }) as never);

  const interactionPort = createInteractionPort();
  const session = new ClaudeExecutionSession((await createHost()).host.getRuntimeHost('claude'), createConfig({ interactionPort }));
  const sessionEvents: ProviderSessionEvent[] = [];
  session.onEvent(event => sessionEvents.push(event));
  const deliver = (...messages: Parameters<typeof buildSDKMessage>[0][]) =>
    messages.reduce((chain, message) => chain.then(() => session.handleNativeMessage(buildSDKMessage(message), 1)), Promise.resolve());
  const ask = (toolUseID: string, command: string, agentID?: string) => capturedOptions!.canUseTool!('Bash', { command }, {
    signal: new AbortController().signal, toolUseID, requestId: `req-${toolUseID}-${agentID ?? 'none'}`, ...(agentID ? { agentID } : {}),
  });
  const unownedSubagentDenial = {
    behavior: 'deny', message: 'No current Claude Code turn owns this interaction.', interrupt: false,
  };
  try {
    await collectEvents(session.execute(createRequest()).events);
    await deliver(
      { type: 'system', subtype: 'task_started', session_id: 'session-1', task_id: 'shell-1', run_id: 'run-1', task_type: 'local_bash', description: 'Build', is_backgrounded: true },
      { type: 'assistant', parent_tool_use_id: 'spawn', message: { id: 'child-msg', content: [{ type: 'tool_use', id: 'child-bash', name: 'Bash', input: { command: 'ls' } }] } },
      { type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1', tasks: [] },
    );

    // Dropped agent (even without agentID) and local_bash never open approvals; known child refuses without interrupt.
    await expect(ask('child-bash', 'ls')).resolves.toEqual(unownedSubagentDenial);
    await expect(ask('child-bash', 'ls', 'shell-1')).resolves.toEqual(unownedSubagentDenial);
    expect(interactionPort.requestApproval).not.toHaveBeenCalled();

    // Resumed run-2 (task_updated before task_started) survives a late run-1 completion without emitting a stale completion.
    await deliver(
      { type: 'system', subtype: 'task_updated', session_id: 'session-1', task_id: 'agent', run_id: 'run-2', patch: { is_backgrounded: true } },
      { type: 'system', subtype: 'task_started', session_id: 'session-1', task_id: 'agent', run_id: 'run-2', tool_use_id: 'spawn', task_type: 'local_agent', description: 'Sleeper', is_backgrounded: true },
      { type: 'system', subtype: 'task_notification', session_id: 'session-1', task_id: 'agent', run_id: 'run-1', status: 'completed', summary: 'Run 1 done' },
    );
    expect(sessionEvents.filter(event => event.type === 'async_subagent_completed')).toEqual([]);
    await expect(ask('child-bash', 'ls', 'agent')).resolves.toEqual({
      behavior: 'allow', updatedInput: { command: 'ls' }, decisionClassification: 'user_temporary',
    });

    // Ended nested agent cannot borrow live ancestor authority; level-only agent (no task_started) approves by agentID.
    await deliver(
      { type: 'assistant', parent_tool_use_id: 'spawn', message: { id: 'nested-launch', content: [
        { type: 'tool_use', id: 'spawn-nested', name: 'Agent', input: { description: 'Nested', prompt: 'Sub', run_in_background: true } },
      ] } },
      { type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1', tasks: [
        { task_id: 'agent', run_id: 'run-2', task_type: 'local_agent', description: 'Sleeper' },
        { task_id: 'nested', run_id: 'run-1', task_type: 'local_agent', parent_task_id: 'agent', description: 'Nested' },
        { task_id: 'level-only', task_type: 'local_agent', description: 'Level only' },
      ] },
      { type: 'system', subtype: 'task_started', session_id: 'session-1', task_id: 'nested', run_id: 'run-1', tool_use_id: 'spawn-nested', task_type: 'local_agent', description: 'Nested', is_backgrounded: true },
      { type: 'assistant', parent_tool_use_id: 'spawn-nested', message: { id: 'nested-bash-msg', content: [{ type: 'tool_use', id: 'nested-bash', name: 'Bash', input: { command: 'pwd' } }] } },
      { type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1', tasks: [
        { task_id: 'agent', run_id: 'run-2', task_type: 'local_agent', description: 'Sleeper' },
        { task_id: 'level-only', task_type: 'local_agent', description: 'Level only' },
      ] },
    );
    await expect(ask('nested-bash', 'pwd', 'nested')).resolves.toEqual(unownedSubagentDenial);
    await expect(ask('nested-bash', 'pwd')).resolves.toEqual(unownedSubagentDenial);
    await expect(ask('level-only-bash', 'echo ok', 'level-only')).resolves.toEqual({
      behavior: 'allow', updatedInput: { command: 'echo ok' }, decisionClassification: 'user_temporary',
    });
    expect(interactionPort.requestApproval).toHaveBeenCalledTimes(2);
  } finally {
    keepOpen.resolve(null);
    await session.dispose();
    vi.restoreAllMocks();
  }
});

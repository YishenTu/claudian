import * as nodeFS from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';

import { capturedSelections } from '@test/helpers/capturedSelections';
import { createProviderRecoveryTestHarness } from '@test/helpers/features/chat/ProviderRecoveryTestHarness';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { testDate, testTime } from '@test/helpers/testClock';
import { createWindowsHostFS } from '@test/helpers/WindowsHostFS';
import { WSLProcessFixture } from '@test/helpers/WSLProcessFixture';
import spawn from 'cross-spawn';

import { getInstallationKey } from '@/core/device/InstallationKey';
import type {
  ProviderExecutionEvent,
  ProviderExecutionRequest,
  ProviderExecutionRun,
  ProviderInteractionPort,
  ProviderSessionConfig,
  ProviderSessionEvent,
} from '@/core/execution';
import {
  isBranchableExecutionSession,
  isSteerableExecutionSession,
} from '@/core/execution';
import type { ChatMessage, Conversation } from '@/core/types';
import { createPiWorkspaceServices } from '@/providers/pi/app/PiWorkspaceServices';
import {
  PiCommandMetadataProbe,
  PiExecutionBackend,
  type PiExecutionKernel,
  type PiExecutionKernelCallbacks,
} from '@/providers/pi/execution';
import { PiConversationHistoryService } from '@/providers/pi/history/PiConversationHistoryService';
import { PiExtensionUIBridge,type PiExtensionUIRenderer } from '@/providers/pi/runtime/PiExtensionUIBridge';
import type { PiLaunchSpec } from '@/providers/pi/runtime/PiLaunchSpecBuilder';
import { PiRPCResponseError, PiRPCTransport } from '@/providers/pi/runtime/PiRPCTransport';
import { getPiProviderSettings, updatePiProviderSettings } from '@/providers/pi/settings';

// Pi kernels are scripted; the only process boundary left is the WSL environment probe.
vi.mock('cross-spawn', () => ({ default: vi.fn() }));
vi.mock('node:fs', async () => ({ ...(await vi.importActual<typeof import('node:fs')>('node:fs')) }));
vi.mock('node:fs/promises', async () => ({ ...(await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')) }));
// Windows hosts have real drive paths and distro shares, so the modeled host only runs elsewhere.
const onWindows = process.platform === 'win32';

let native: WSLProcessFixture;
beforeEach(() => {
  native = new WSLProcessFixture();
  native.environment = { HOME: '/home/alice' };
  vi.mocked(spawn).mockReset().mockImplementation(native.spawn);
});

class FakeKernel implements PiExecutionKernel {
  readonly requests: Array<{ payload: Record<string, unknown>; type: string }> = [];
  readonly sent: Array<Record<string, unknown>> = [];
  // Like the real kernel, shutdown cancels the dialogs its bridge still has open.
  readonly shutdown = vi.fn(async () => { this.#extensionBridge.cleanup(); });
  readonly start = vi.fn();
  stderr = '';

  constructor(
    readonly launchSpec: PiLaunchSpec,
    private readonly callbacks: PiExecutionKernelCallbacks,
    private readonly responses: Map<string, unknown>,
    private readonly requestHandler?: <T>(
      type: string,
      payload: Record<string, unknown>,
      timeoutMs?: number,
      signal?: AbortSignal,
    ) => Promise<T>,
    extensionUIRenderer: PiExtensionUIRenderer | null = null,
  ) {
    // The real kernel hands extension UI requests to its bridge, which answers Pi itself.
    this.#extensionBridge = new PiExtensionUIBridge(
      { send: record => this.send(record) },
      extensionUIRenderer,
      chunk => this.callbacks.onExtensionChunk(chunk),
      request => this.callbacks.onExtensionRequest(request),
    );
  }

  readonly #extensionBridge: PiExtensionUIBridge;

  emit(event: Record<string, unknown>): void {
    if (event.type === 'extension_ui_request') {
      this.#extensionBridge.handleRequest(event);
      return;
    }
    this.callbacks.onEvent(event);
  }

  close(error = new Error('Pi process exited')): void {
    this.callbacks.onClose(error);
  }

  emitExtensionRequest(request: Record<string, unknown>): boolean {
    return this.callbacks.onExtensionRequest(request);
  }

  getStderrSnapshot(): string {
    return this.stderr;
  }

  async request<T>(
    type: string,
    payload: Record<string, unknown> = {},
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    this.requests.push({ payload, type });
    if (this.requestHandler) {
      return this.requestHandler<T>(type, payload, timeoutMs, signal);
    }
    return this.responses.get(type) as T;
  }

  send(record: Record<string, unknown>): void {
    this.sent.push(record);
  }
}

async function createHost(resolveCliPath: () => string = () => '/bin/pi') {
  return (await createProviderHostFixture({
    overrides: { workingDirectory: '/vault', getResolvedProviderCliPath: async () => resolveCliPath() },
    settings: {
      effortLevel: 'off',
      mediaFolder: 'media',
      model: 'pi:anthropic/claude-sonnet-4',
      providerConfigs: {
        pi: {
          discoveredModels: [{
            encodedId: 'pi:anthropic/claude-sonnet-4',
            id: 'claude-sonnet-4',
            input: ['text', 'image'],
            label: 'Claude Sonnet 4',
            provider: 'anthropic',
            reasoning: true,
            thinkingLevels: ['off', 'high'],
          }],
          enabled: true,
          visibleModels: ['pi:anthropic/claude-sonnet-4'],
        },
      },
      systemPrompt: '',
      userName: '',
    },
  })).host;
}

function createConfig(
  overrides: Partial<ProviderSessionConfig> = {},
): ProviderSessionConfig {
  return {
    interactionPort: createInteractionPort(),
    lifecycle: 'persistent',
    nativePersistence: 'enabled',
    workingDirectory: '/vault',
    ...overrides,
  };
}

function createInteractionPort(): ProviderInteractionPort {
  return {
    askUserQuestion: vi.fn(),
    dismissInteraction: vi.fn(),
    requestApproval: vi.fn(),
  };
}

function createRequest(
  overrides: Partial<ProviderExecutionRequest> = {},
): ProviderExecutionRequest {
  return {
    configuration: {
      model: 'pi:anthropic/claude-sonnet-4',
      reasoning: 'high',
      systemInstructions: { kind: 'main-agent' as const, instructions: 'Main Agent prompt.' },
    },
    input: [{ text: 'Hello Pi', type: 'text' }],
    signal: new AbortController().signal,
    toolPolicy: { kind: 'provider-default' },
    ...overrides,
  };
}

async function collect(
  events: AsyncIterable<ProviderExecutionEvent>,
): Promise<ProviderExecutionEvent[]> {
  const collected: ProviderExecutionEvent[] = [];
  for await (const event of events) {
    collected.push(event);
  }
  return collected;
}

async function flush(): Promise<void> {
  await new Promise(resolve => setImmediate(resolve));
}

function createDeferred(): {
  promise: Promise<undefined>;
  resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<undefined>((settle) => {
    resolve = () => settle(undefined);
  });
  return { promise, resolve };
}

function createRejectableDeferred<T>(): {
  promise: Promise<T>;
  reject: (error: Error) => void;
  resolve: (value: T) => void;
} {
  let reject!: (error: Error) => void;
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle, fail) => {
    reject = fail;
    resolve = settle;
  });
  return { promise, reject, resolve };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('Timed out waiting for Pi execution test condition');
}

function createConversationHistory(prefix: string) {
  return [
    { id: `${prefix}-user`, role: 'user' as const, content: `${prefix} question`, timestamp: 1 },
    { id: `${prefix}-assistant`, role: 'assistant' as const, content: `${prefix} answer`, timestamp: 2 },
  ];
}

function completeTurn(kernel: FakeKernel): void {
  kernel.emit({ type: 'agent_start' });
  kernel.emit({ type: 'agent_end' });
  kernel.emit({ type: 'agent_settled' });
}

function getPromptMessages(kernel: FakeKernel): string[] {
  return kernel.requests
    .filter(({ type }) => type === 'prompt')
    .map(({ payload }) => String(payload.message));
}

async function createHarness(
  config = createConfig(),
  onKernelCreated?: (kernel: FakeKernel, index: number) => void,
  requestHandler?: <T>(
    type: string,
    payload: Record<string, unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ) => Promise<T>,
  forkLifecycleOptions: Record<string, unknown> = {},
) {
  const host = (await createHost());
  const kernels: FakeKernel[] = [];
  const responses = new Map<string, unknown>([
    ['get_session_stats', {
      contextWindow: 200_000,
      inputTokens: 10,
      outputTokens: 5,
    }],
    ['get_state', {
      leafEntryId: 'assistant-1',
      parentSession: 'parent-session',
      sessionFile: '/tmp/pi-session.jsonl',
      sessionId: 'pi-session-1',
    }],
    ['prompt', { disposition: 'started' }],
    ['set_model', {}],
    ['set_thinking_level', {}],
    ['steer', { disposition: 'queued' }],
  ]);
  const backend = new PiExecutionBackend(host.getRuntimeHost('pi'),
    {
      createKernel: (spec, callbacks, renderer) => {
        const kernel = new FakeKernel(spec, callbacks, responses, requestHandler, renderer);
        kernels.push(kernel);
        onKernelCreated?.(kernel, kernels.length - 1);
        return kernel;
      },
      ...forkLifecycleOptions,
    },
  );
  return {
    backend,
    config,
    host,
    kernels,
    responses,
    session: backend.createSession(config),
  };
}

describe('PiExecutionBackend', () => {
  it.each([
    ['/compact', ''],
    [' \t/CoMpAcT keep recent edits\nFocus on tests  ', 'keep recent edits\nFocus on tests'],
  ])('compacts with only explicit instructions from %j', async (text, instructions) => {
    const { session, kernels, responses } = (await createHarness());
    responses.set('prompt', { disposition: 'handled' });
    try {
      const events = await collect(session.execute(createRequest({
        input: [{ type: 'text', text }, { type: 'image', image: {
          id: 'capture', name: 'capture.png', data: 'aW1hZ2U=',
          mediaType: 'image/png', size: 5, source: 'paste',
        } }],
        context: { ...capturedSelections, linkedContent: { path: 'note.md' },
          sessionReferences: [{ id: 'ref', title: 'Review', providerId: 'pi', updatedAt: 'updated' }],
        },
      })).events);
      expect(kernels[0].requests.filter(request => request.type === 'compact' || request.type === 'prompt'))
        .toEqual([{ type: 'compact', payload: { customInstructions: instructions } }]);
      expect(events.filter(event => event.type === 'context_compacted')).toHaveLength(1);
      expect(events.at(-1)?.type).toBe('turn_completed');
    } finally { await session.dispose(); }
  });

  it('emits one manual compaction boundary when native Pi also reports completion', async () => {
    const harness = (await createHarness(createConfig(), undefined, async <T>(type: string) => {
      if (type === 'compact') {
        const result = { summary: 'Summary', firstKeptEntryId: 'entry', tokensBefore: 1000 };
        harness.kernels[0].emit({ type: 'compaction_end', reason: 'manual', result, aborted: false, willRetry: false });
        return result as T;
      }
      return harness.responses.get(type) as T;
    }));
    try {
      const events = await collect(harness.session.execute(createRequest({ input: [{ type: 'text', text: '/compact' }] })).events);
      expect(events.at(-1)?.type).toBe('turn_completed');
      expect(events.filter(event => event.type === 'context_compacted')).toHaveLength(1);
    } finally { await harness.session.dispose(); }
  });

  // Pi reports no context tokens after compaction until a fresh response; the compaction result estimates them.
  it.each([
    ['estimates the context after', { tokens: null, contextWindow: 200_000, percent: null }, 32_000, 16],
    ['keeps fresh native context usage after', { tokens: 40_000, contextWindow: 200_000, percent: 20 }, 40_000, 20],
  ] as const)('%s a manual compaction', async (_name, contextUsage, contextTokens, percentage) => {
    const { session, responses } = (await createHarness());
    responses.set('compact', { summary: 'Summary', firstKeptEntryId: 'entry', tokensBefore: 150_000, estimatedTokensAfter: 32_000 });
    responses.set('get_session_stats', { contextUsage });
    try {
      const events = await collect(session.execute(createRequest({ input: [{ type: 'text', text: '/compact' }] })).events);
      expect(events.filter(event => event.type === 'usage_updated')).toEqual([
        expect.objectContaining({ usage: expect.objectContaining({ contextTokens, contextWindow: 200_000, percentage }) }),
      ]);
    } finally { await session.dispose(); }
  });

  // Pi answers `prompt` only after extension commands, input handlers and pre-run compaction finish.
  it.each([
    ['compact', 'complete'], ['compact', 'cancel'], ['prompt', 'complete'], ['prompt', 'cancel'],
  ] as const)('keeps %s pending beyond the control deadline until %s', async (command, outcome) => {
    vi.useFakeTimers({ toNotFake: ['setImmediate', 'nextTick'] });
    const nativeOutput = new PassThrough();
    const nativeInput = new PassThrough();
    const transport = new PiRPCTransport({ input: nativeOutput, output: nativeInput });
    const harness = (await createHarness(createConfig(), undefined, async <T>(type: string, payload: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal) => {
      if (type === command) return transport.request<T>(type, payload, timeoutMs, signal);
      return harness.responses.get(type) as T;
    }));
    const events: ProviderExecutionEvent[] = [];
    const collecting = (async () => {
      const text = command === 'compact' ? '/compact' : '/slow-extension-command';
      for await (const event of harness.session.execute(createRequest({ input: [{ type: 'text', text }] })).events) events.push(event);
    })();
    try {
      await flush();
      const request = JSON.parse(nativeInput.read().toString());
      expect(request.type).toBe(command);
      await vi.advanceTimersByTimeAsync(30_001);
      expect(events.filter(event => event.type === 'execution_error')).toEqual([]);
      expect(harness.kernels[0].shutdown).not.toHaveBeenCalled();
      if (outcome === 'complete') {
        const data = command === 'prompt' ? { disposition: 'handled' } : {};
        nativeOutput.write(JSON.stringify({ type: 'response', id: request.id, command, success: true, data }) + '\n');
      } else {
        harness.session.cancel();
      }
      await collecting;
      expect(events.at(-1)).toMatchObject(outcome === 'complete'
        ? { type: 'turn_completed', reason: 'completed' }
        : { type: 'cancelled' });
      expect(events.filter(event => event.type === 'context_compacted'))
        .toHaveLength(command === 'compact' && outcome === 'complete' ? 1 : 0);
      // Stop is what bounds the wait: it aborts the native run and fences the process.
      expect(harness.kernels[0].sent.some(record => record.type === 'abort')).toBe(outcome === 'cancel');
      expect(harness.kernels[0].shutdown.mock.calls.length > 0).toBe(outcome === 'cancel');
    } finally {
      harness.session.cancel();
      transport.dispose();
      await collecting;
      await harness.session.dispose();
      vi.useRealTimers();
    }
  });

  it('rejects compact without consuming history that still needs recovery', async () => {
    const { session, kernels, responses } = (await createHarness());
    responses.set('prompt', { disposition: 'handled' });
    const conversationHistory = [{ id: 'prior', role: 'user' as const, content: 'Remember prior context', timestamp: testDate().getTime() }];
    try {
      const events = await collect(session.execute(createRequest({
        input: [{ type: 'text', text: '/compact' }], conversationHistory,
      })).events);
      expect(events.at(-1)).toMatchObject({ type: 'execution_error', message: expect.stringContaining('normal message') });
      expect(kernels.flatMap(kernel => kernel.requests).filter(request => request.type === 'compact' || request.type === 'prompt')).toEqual([]);
      await collect(session.execute(createRequest({ conversationHistory })).events);
      expect(getPromptMessages(kernels[0])[0]).toContain('Remember prior context');
      expect(getPromptMessages(kernels[0])[0]).toContain('Hello Pi');
    } finally { await session.dispose(); }
  });

  it('rejects explicit High when the selected model does not advertise it', async () => {
    const { host, session, kernels } = (await createHarness());
    const models = getPiProviderSettings(host.settings).discoveredModels;
    models[0].thinkingLevels = ['off', 'low'];
    updatePiProviderSettings(host.settings, { discoveredModels: models });
    const events = await collect(session.execute(createRequest()).events);
    expect(events).toContainEqual(expect.objectContaining({ type: 'execution_error' }));
    expect(kernels.flatMap(kernel => kernel.requests).some(request => request.type === 'prompt')).toBe(false);
    await session.dispose();
  });

  // Pi clamps set_thinking_level silently, so an explicit level is checked against the model set_model returns.
  it.each([
    ['rejects', { id: 'claude-sonnet-4', provider: 'anthropic', reasoning: true, thinkingLevelMap: { high: null } }, true],
    ['accepts', { id: 'claude-sonnet-4', provider: 'anthropic', reasoning: true, thinkingLevelMap: {} }, false],
    // Pi before 1.0 may answer set_model without the model.
    ['accepts without native model metadata', {}, false],
  ])('%s explicit High against the native model', async (_name, nativeModel, rejected) => {
    const { session, kernels, responses } = (await createHarness());
    responses.set('set_model', nativeModel);
    const run = collect(session.execute(createRequest()).events);
    if (!rejected) {
      await waitFor(() => kernels[0]?.requests.some(r => r.type === 'prompt') ?? false);
      kernels[0].emit({ type: 'agent_end' });
      kernels[0].emit({ type: 'agent_settled' });
    }
    const events = await run;
    // A cached level Pi's model no longer supports points the user at refreshing the stale catalog.
    expect(events.filter(event => event.type === 'execution_error' && event.category === 'configuration'
      && event.message.endsWith('Pi model catalog is stale. Click Discover to refresh it.'))).toHaveLength(rejected ? 1 : 0);
    expect(kernels[0].requests.some(r => r.type === 'set_thinking_level')).toBe(!rejected);
    expect(kernels[0].requests.some(r => r.type === 'prompt')).toBe(!rejected);
    await session.dispose();
  });

  it.each([null, 'high'])('preserves the explicit toolbar reasoning %s over saved defaults', async reasoning => {
    const { host, session, kernels } = (await createHarness());
    await host.mutateSettings(settings => { settings.effortLevel = 'off'; });
    const request = createRequest();
    const result = collect(session.execute({ ...request, configuration: { ...request.configuration, reasoning } }).events);
    await waitFor(() => kernels[0]?.requests.some(r => r.type === 'prompt') ?? false);
    kernels[0].emit({ type: 'agent_end' });
    kernels[0].emit({ type: 'agent_settled' });
    await result;
    expect(kernels[0].requests.filter(r => r.type === 'set_thinking_level')).toEqual(
      reasoning === null ? [] : [{ type: 'set_thinking_level', payload: { level: reasoning } }],
    );
    await session.dispose();
  });

  it('rejects an unavailable selected model before native startup with a configuration error', async () => {
    const { host, session, kernels } = (await createHarness());
    host.settings.providerConfigs.pi!.visibleModels = [];
    const events = await collect(session.execute(createRequest()).events);
    expect(events).toContainEqual(expect.objectContaining({ type: 'execution_error', category: 'configuration' }));
    expect(events.some(event => event.type === 'turn_started' && event.accepted)).toBe(false);
    expect(kernels).toEqual([]);
    await session.dispose();
  });

  it('restores a saved tree edit position before model configuration and input after restart', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-tree-resume-'));
    const sessionFile = path.join(root, 'session.jsonl');
    await fs.writeFile(sessionFile, JSON.stringify({ type: 'session', id: 'pi-session-1', cwd: root }) + '\n');
    const harness = (await createHarness(createConfig({
      workingDirectory: root,
      resumeSeed: { providerSessionId: 'pi-session-1', providerState: {
        sessionId: 'pi-session-1', sessionFile,
        treeCursor: { targetId: 'first-user', leafId: null },
      } },
    })));
    harness.responses.set('get_state', { sessionId: 'pi-session-1', sessionFile });
    harness.responses.set('claudian_tree', { cancelled: false, leafId: null, sessionId: 'pi-session-1', sessionFile });
    try {
      const events = collect(harness.session.execute(createRequest()).events);
      await waitFor(() => (harness.kernels[0]?.requests.some(r => r.type === 'prompt') ?? false) || harness.session.getStatus() !== 'executing');
      if (!harness.kernels[0]?.requests.some(r => r.type === 'prompt')) {
        throw new Error(JSON.stringify(await events));
      }
      const requests = harness.kernels[0].requests;
      expect(requests.find(r => r.type === 'claudian_tree')?.payload).toMatchObject({
        operation: 'restore', targetId: 'first-user', leafId: null,
      });
      expect(requests.findIndex(r => r.type === 'claudian_tree')).toBeLessThan(requests.findIndex(r => r.type === 'set_model'));
      completeTurn(harness.kernels[0]);
      await events;
    } finally {
      await harness.session.dispose();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  /** A resumed Pi session whose saved turn leaf `a1` another Pi client left at `a2` by appending from `parent`. */
  async function createAppendedPiSession(parent: string, treeResponses: Array<Record<string, unknown>>) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-leaf-resume-'));
    const sessionFile = path.join(root, 'session.jsonl');
    const entry = (id: string, parentId: string | null, role: 'user' | 'assistant', text: string) => `${JSON.stringify({
      type: 'message', id, parentId, message: role === 'user' ? { role, content: text } : { role, content: [{ type: 'text', text }] },
    })}\n`;
    await fs.writeFile(sessionFile, JSON.stringify({ type: 'session', id: 'pi-session-1', cwd: root }) + '\n'
      + entry('u1', null, 'user', 'Hello') + entry('a1', 'u1', 'assistant', 'Hi')
      + entry('u2', parent, 'user', 'From the CLI') + entry('a2', 'u2', 'assistant', 'CLI reply'));
    let prompted = createDeferred();
    const responses: { current?: Map<string, unknown> } = {};
    const harness = await createHarness(createConfig({
      workingDirectory: root,
      resumeSeed: { providerSessionId: 'pi-session-1', providerState: { sessionId: 'pi-session-1', sessionFile, leafEntryId: 'a1' } },
    }), undefined, async <T>(type: string): Promise<T> => {
      if (type === 'prompt') prompted.resolve();
      if (type === 'claudian_tree') return { sessionId: 'pi-session-1', sessionFile, ...treeResponses.shift() } as T;
      return responses.current?.get(type) as T;
    });
    responses.current = harness.responses;
    harness.responses.set('get_state', { sessionId: 'pi-session-1', sessionFile });
    // The session file is in the configured store, so the resumed process stays bound to it across turns.
    harness.host.settings.providerConfigs.pi!.environmentVariables = `PI_CODING_AGENT_SESSION_DIR=${root}`;
    return {
      ...harness, sessionFile,
      /** Resolves when the next prompt reaches the kernel. */
      nextPrompt: () => { prompted = createDeferred(); return prompted.promise; },
      cleanup: async () => { await harness.session.dispose(); await fs.rm(root, { recursive: true, force: true }); },
    };
  }

  it.each([
    { appended: 'branches from an earlier entry', parent: 'u1', restores: true },
    { appended: 'continues the saved leaf', parent: 'a1', restores: false },
  ])('resumes the shown turn leaf after restart when another Pi client $appended', async ({ parent, restores }) => {
    const pi = await createAppendedPiSession(parent, [{ cancelled: false, leafId: 'a1' }]);
    try {
      const prompted = pi.nextPrompt();
      const events = collect(pi.session.execute(createRequest()).events);
      await prompted;
      const requests = pi.kernels[0].requests;
      const restoreIndex = requests.findIndex(r => r.type === 'claudian_tree');
      const expected = restores
        ? { operation: 'restore', targetId: 'a1', leafId: 'a1', appendId: 'a2', sessionFile: pi.sessionFile, sessionId: 'pi-session-1' }
        : null;
      expect(restoreIndex === -1 ? null : requests[restoreIndex].payload).toEqual(expected);
      // Restoration, when needed, happens before the prompt reaches the resumed process.
      expect(restoreIndex).toBeLessThan(requests.findIndex(r => r.type === 'prompt'));
      completeTurn(pi.kernels[0]);
      await events;
    } finally {
      await pi.cleanup();
    }
  });

  it('retries aligning the resumed turn leaf after a cancelled restoration', async () => {
    const pi = await createAppendedPiSession('u1', [{ cancelled: true, leafId: null }, { cancelled: false, leafId: 'a1' }]);
    try {
      const failed = await collect(pi.session.execute(createRequest()).events);
      expect(failed).toContainEqual(expect.objectContaining({ type: 'execution_error' }));
      expect(pi.kernels[0].requests.some(r => r.type === 'prompt')).toBe(false);

      const prompted = pi.nextPrompt();
      const events = collect(pi.session.execute(createRequest()).events);
      await prompted;
      expect(pi.kernels).toHaveLength(1);
      const kernel = pi.kernels[0];
      // The same process is retried; it must be brought back to the shown leaf again before the prompt.
      const restores = kernel.requests.filter(r => r.type === 'claudian_tree');
      expect(restores).toHaveLength(2);
      expect(restores[1].payload).toMatchObject({ operation: 'restore', targetId: 'a1', leafId: 'a1' });
      expect(kernel.requests.indexOf(restores[1])).toBeLessThan(kernel.requests.findIndex(r => r.type === 'prompt'));
      completeTurn(kernel);
      await events;
    } finally {
      await pi.cleanup();
    }
  });

  it('uses an isolated no-session kernel for command metadata probes', async () => {
    const responses = new Map<string, unknown>([
      ['get_commands', {
        commands: [
          { name: 'skill-one', source: 'skill' },
          { name: 'skill-one', source: 'skill' },
        ],
      }],
    ]);
    let renderer: unknown = 'unset';
    let kernel: FakeKernel | null = null;
    const probe = new PiCommandMetadataProbe(
      (await (await createHost())).getRuntimeHost('pi'),
      (spec, callbacks, suppliedRenderer) => {
        renderer = suppliedRenderer;
        kernel = new FakeKernel(spec, callbacks, responses);
        return kernel;
      },
    );

    await expect(probe.load('/vault')).resolves.toEqual([
      expect.objectContaining({
        id: 'pi:skill:skill-one',
        kind: 'skill',
        name: 'skill-one',
      }),
    ]);
    expect(renderer).toBeNull();
    expect(kernel!.launchSpec.args).toContain('--no-session');
    expect(kernel!.shutdown).toHaveBeenCalledTimes(1);
  });

  it('quiesces an in-flight command probe before a configured CLI transition', async () => {
    let cliPath = '/bin/pi-a';
    const host = (await createHost(() => cliPath));
    let staleRequestStarted = false;
    const kernels: FakeKernel[] = [];
    const probe = new PiCommandMetadataProbe(host.getRuntimeHost('pi'),
      (spec, callbacks) => {
        const kernel = new FakeKernel(
          spec,
          callbacks,
          new Map(),
          async <T>(
            _type: string,
            _payload: Record<string, unknown> = {},
            _timeoutMs?: number,
            signal?: AbortSignal,
          ): Promise<T> => {
            if (spec.command === '/bin/pi-b') {
              return {
                commands: [{ name: 'fresh-command', source: 'runtime' }],
              } as T;
            }
            staleRequestStarted = true;
            return await new Promise<T>((_resolve, reject) => {
              signal?.addEventListener('abort', () => {
                reject(new Error('metadata probe aborted'));
              }, { once: true });
            });
          },
        );
        kernels.push(kernel);
        return kernel;
      },
    );
    const services = await createPiWorkspaceServices(host, {
      commandMetadataProbe: probe,
    });
    const context = {
      allowIsolatedMetadataCreation: true,
      conversation: null,
      plugin: host,
    };

    const staleLoad = services.commandLoader!.loadCommands(context);
    await waitFor(() => staleRequestStarted);
    await host.executionLifecycleRegistry.runTransition(['pi'], async () => {
      expect(kernels[0].shutdown).toHaveBeenCalledTimes(1);
      cliPath = '/bin/pi-b';
    });

    await expect(staleLoad).resolves.toMatchObject({ status: 'error' });
    await expect(services.commandLoader!.loadCommands(context)).resolves.toMatchObject({
      items: [expect.objectContaining({ name: 'fresh-command' })],
      status: 'ready',
    });
    expect(kernels.map(kernel => kernel.launchSpec.command)).toEqual([
      '/bin/pi-a',
      '/bin/pi-b',
    ]);

    await services.dispose!();
    // A disposed workspace leaves later transitions alone and cannot reopen a probe.
    await expect(host.executionLifecycleRegistry.runTransition(['pi'], async () => undefined)).resolves.toBeUndefined();
    await expect(services.commandLoader!.loadCommands(context)).resolves.toMatchObject({ status: 'error' });
    expect(kernels).toHaveLength(2);
    await host.executionLifecycleRegistry.dispose();
  });

  it('fences command metadata started during a transition and reopens on the new CLI', async () => {
    let cliPath = '/bin/pi-a';
    const host = (await createHost(() => cliPath));
    const kernels: FakeKernel[] = [];
    const probe = new PiCommandMetadataProbe(host.getRuntimeHost('pi'), (spec, callbacks) => {
      const kernel = new FakeKernel(
        spec,
        callbacks,
        new Map([['get_commands', {
          commands: [{ name: `from-${spec.command}`, source: 'runtime' }],
        }]]),
      );
      kernels.push(kernel);
      return kernel;
    });
    const services = await createPiWorkspaceServices(host, {
      commandMetadataProbe: probe,
    });
    const context = {
      allowIsolatedMetadataCreation: true,
      conversation: null,
      plugin: host,
    };
    const mutationEntered = createDeferred();
    const releaseMutation = createDeferred();
    const transition = host.executionLifecycleRegistry.runTransition(['pi'], async () => {
      mutationEntered.resolve();
      await releaseMutation.promise;
      cliPath = '/bin/pi-b';
    });
    await mutationEntered.promise;

    const controller = new AbortController();
    const abortedLoad = services.commandLoader!.loadCommands({
      ...context,
      signal: controller.signal,
    });
    const waitingLoad = services.commandLoader!.loadCommands(context);
    await flush();
    expect(kernels).toHaveLength(0);

    controller.abort();
    await expect(abortedLoad).rejects.toMatchObject({ name: 'AbortError' });
    expect(kernels).toHaveLength(0);

    releaseMutation.resolve();
    await transition;
    await expect(waitingLoad).resolves.toMatchObject({
      items: [expect.objectContaining({ name: 'from-/bin/pi-b' })],
      status: 'ready',
    });
    expect(kernels.map(kernel => kernel.launchSpec.command)).toEqual(['/bin/pi-b']);

    await services.dispose!();
    await host.executionLifecycleRegistry.dispose();
  });

  it('does not strand a command metadata waiter when the workspace is disposed while fenced', async () => {
    const host = (await createHost());
    const kernels: FakeKernel[] = [];
    const probe = new PiCommandMetadataProbe(host.getRuntimeHost('pi'), (spec, callbacks) => {
      const kernel = new FakeKernel(spec, callbacks, new Map());
      kernels.push(kernel);
      return kernel;
    });
    const services = await createPiWorkspaceServices(host, {
      commandMetadataProbe: probe,
    });
    const mutationEntered = createDeferred();
    const releaseMutation = createDeferred();
    const transition = host.executionLifecycleRegistry.runTransition(['pi'], async () => {
      mutationEntered.resolve();
      await releaseMutation.promise;
    });
    await mutationEntered.promise;

    const load = services.commandLoader!.loadCommands({
      allowIsolatedMetadataCreation: true,
      conversation: null,
      plugin: host,
    });
    await flush();
    expect(kernels).toHaveLength(0);

    await services.dispose!();
    await expect(load).resolves.toMatchObject({ status: 'error' });
    expect(kernels).toHaveLength(0);

    releaseMutation.resolve();
    await transition;
    await host.executionLifecycleRegistry.dispose();
  });

  // Pi before 1.0 answers prompts without a disposition and never sends agent_settled.

  it('launches resumed persistent sessions with their native session file', async () => {
    const sessionDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-resume-session-'));
    const sessionFile = path.join(sessionDir, 'pi-session-1.jsonl');
    await fs.writeFile(sessionFile, '{"type":"session","id":"pi-session-1"}\n');
    const harness = (await createHarness(createConfig({
      resumeSeed: {
        providerSessionId: 'pi-session-1',
        providerState: {
          customState: 'preserved',
          sessionFile,
          sessionId: 'pi-session-1',
        },
      },
      workingDirectory: sessionDir,
    })));
    harness.responses.set('get_state', {
      leafEntryId: 'assistant-1',
      sessionFile,
      sessionId: 'pi-session-1',
    });
    harness.host.settings.providerConfigs.pi!.environmentVariables =
      `PI_CODING_AGENT_SESSION_DIR=${sessionDir}`;
    const run = harness.session.execute(createRequest({
      conversationHistory: [
        { id: 'history-user', role: 'user', content: 'already native question', timestamp: 1 },
        { id: 'history-assistant', role: 'assistant', content: 'already native answer', timestamp: 2 },
      ],
    }));
    const eventsPromise = collect(run.events);
    // Resume validation reads the session store before the kernel starts.
    await waitFor(() => harness.kernels[0]?.requests.some(request => request.type === 'prompt') ?? false);
    harness.kernels[0].emit({ type: 'agent_start' });
    harness.kernels[0].emit({ type: 'agent_end' });
    harness.kernels[0].emit({ type: 'agent_settled' });
    await eventsPromise;

    expect(harness.kernels[0].launchSpec.args).toContain(sessionFile);
    expect(harness.kernels[0].requests).toContainEqual({
      payload: { message: 'Hello Pi', streamingBehavior: 'followUp' },
      type: 'prompt',
    });
    const requestTypes = harness.kernels[0].requests.map(request => request.type);
    expect(requestTypes.indexOf('get_state')).toBeLessThan(requestTypes.indexOf('prompt'));
    expect(harness.session.getSnapshot().providerState).toMatchObject({
      customState: 'preserved',
      sessionId: 'pi-session-1',
    });
    await fs.rm(sessionDir, { force: true, recursive: true });
  });

  // A relative `sessionDir` in Pi's settings makes Pi report its session file relative to its working directory.
  it.skipIf(onWindows).each([
    ['native', '/vault', '/vault/sessions/s1.jsonl'],
    ['WSL', String.raw`C:\Vault`, String.raw`C:\Vault\sessions\s1.jsonl`],
  ] as const)('resolves a relative session file Pi reports on a %s launch', async (method, workingDirectory, expected) => {
    const platform = process.platform;
    if (method === 'WSL') Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const harness = await createHarness(createConfig({ workingDirectory }));
    if (method === 'WSL') {
      updatePiProviderSettings(harness.host.settings, {
        installationMethodsByHost: { [getInstallationKey()]: 'wsl' },
        wslDistroOverridesByHost: { [getInstallationKey()]: 'Ubuntu' },
      });
    }
    harness.responses.set('get_state', { sessionId: 's1', sessionFile: 'sessions/s1.jsonl' });
    try {
      const result = collect(harness.session.execute(createRequest()).events);
      await waitFor(() => harness.kernels.length === 1 && getPromptMessages(harness.kernels[0]).length === 1);
      completeTurn(harness.kernels[0]);
      expect((await result).at(-1)).toMatchObject({ type: 'turn_completed' });
      expect(harness.session.getSnapshot().providerState).toMatchObject({ sessionFile: expected, sessionId: 's1' });
    } finally {
      await harness.session.dispose();
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    }
  });

  it.skipIf(onWindows)('resolves an ID-only WSL resume using the discovered Linux home before sending input', async () => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const nativeFile = '/home/linux-user/.pi/agent/sessions/session-id-only.jsonl';
    const files = createWindowsHostFS({ fs: nodeFS, fsPromises: fs });
    await files.write(files.fromLinux(nativeFile), '');
    native.environment = { HOME: '/home/linux-user' };
    const harness = await createHarness(createConfig({
      workingDirectory: String.raw`C:\Vault`,
      resumeSeed: { providerSessionId: 'session-id-only', providerState: { sessionId: 'session-id-only' } },
    }));
    updatePiProviderSettings(harness.host.settings, {
      installationMethodsByHost: { [getInstallationKey()]: 'wsl' },
      wslDistroOverridesByHost: { [getInstallationKey()]: 'Ubuntu' },
    });
    harness.responses.set('get_state', { sessionId: 'session-id-only', sessionFile: nativeFile });
    try {
      const result = collect(harness.session.execute(createRequest()).events);
      await waitFor(() => harness.kernels.length === 1 && getPromptMessages(harness.kernels[0]).length === 1);
      completeTurn(harness.kernels[0]);
      expect((await result).at(-1)).toMatchObject({ type: 'turn_completed' });
      expect(harness.kernels[0].launchSpec.sessionTarget).toBe(nativeFile);
    } finally {
      await harness.session.dispose();
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    }
  });

  it.skipIf(onWindows).each([true, false])('proves case-sensitive WSL resume identity before input (matching=%s)', async matching => {
    const platform = process.platform;
    const sessionFile = String.raw`\\wsl$\Ubuntu\home\alice\.pi\agent\sessions\Vault\Session.jsonl`;
    const nativeFile = '/home/alice/.pi/agent/sessions/Vault/Session.jsonl';
    const files = createWindowsHostFS({ fs: nodeFS, fsPromises: fs });
    await files.write(files.fromLinux(nativeFile), '');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const harness = await createHarness(createConfig({
      workingDirectory: String.raw`C:\Vault`,
      resumeSeed: { providerSessionId: 'session-case', providerState: { sessionFile, sessionId: 'session-case' } },
    }));
    updatePiProviderSettings(harness.host.settings, {
      installationMethodsByHost: { [getInstallationKey()]: 'wsl' },
      wslDistroOverridesByHost: { [getInstallationKey()]: 'Ubuntu' },
    });
    harness.responses.set('get_state', { sessionId: 'session-case', sessionFile: matching ? nativeFile : nativeFile.replace('Session', 'session') });
    try {
      const result = collect(harness.session.execute(createRequest()).events);
      await waitFor(() => harness.kernels.length === 1);
      await waitFor(() => harness.kernels[0].requests.some(request => request.type === 'get_state'));
      if (matching) {
        await waitFor(() => getPromptMessages(harness.kernels[0]).length === 1);
        completeTurn(harness.kernels[0]);
      }
      const events = await result;
      expect(harness.kernels[0].launchSpec.sessionTarget).toBe(nativeFile);
      expect(getPromptMessages(harness.kernels[0])).toEqual(matching ? ['Hello Pi'] : []);
      expect(events.at(-1)).toMatchObject({ type: matching ? 'turn_completed' : 'execution_error' });
      expect(harness.session.getSnapshot().providerState).toMatchObject({ sessionFile, sessionId: 'session-case' });
    } finally {
      await harness.session.dispose();
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    }
  });

  it('reports an untrusted WSL file as a missing session and keeps it bound across a retry', async () => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const sessionFile = String.raw`\\wsl$\Ubuntu\tmp\untrusted.jsonl`;
    const harness = await createHarness(createConfig({
      workingDirectory: String.raw`C:\Vault`,
      resumeSeed: { providerSessionId: 'session-untrusted', providerState: { sessionFile, sessionId: 'session-untrusted' } },
    }), kernel => { kernel.start.mockImplementation(() => kernel.close()); });
    updatePiProviderSettings(harness.host.settings, {
      installationMethodsByHost: { [getInstallationKey()]: 'wsl' },
      wslDistroOverridesByHost: { [getInstallationKey()]: 'Ubuntu' },
      environmentVariables: 'PI_CODING_AGENT_SESSION_DIR=/srv/sessions',
    });
    try {
      for (let attempt = 1; attempt <= 2; attempt++) {
        const events = await collect(harness.session.execute(createRequest()).events);
        expect(events.at(-1)).toMatchObject({ type: 'execution_error', category: 'provider-session-missing' });
        const snapshot = harness.session.getSnapshot();
        expect(snapshot.providerSessionId).toBe('session-untrusted');
        expect(snapshot.providerState).toEqual({ sessionFile, sessionId: 'session-untrusted' });
      }
      // Neither attempt starts Pi, so no other session can stand in for the bound one.
      expect(harness.kernels).toEqual([]);
    } finally {
      await harness.session.dispose();
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    }
  });

  it.skipIf(onWindows).each([
    String.raw`\\wsl$\Debian\home\alice\.pi\agent\sessions\session.jsonl`,
    '/tmp/rejected.jsonl',
    '/home/alice/.pi/agent/sessions/missing.jsonl',
  ])('keeps rejected WSL locator %s bound through hydration, execution and retry', async sessionFile => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const harness = await createHarness(createConfig({ workingDirectory: String.raw`C:\Vault` }), kernel => {
      // The current distro has a different session with the same ID. Only an ID/file
      // resume may select it; a new process without --session creates a fresh session.
      const resumesOriginal = kernel.launchSpec.sessionTarget === 'session-rejected'
        || kernel.launchSpec.sessionTarget === '/home/alice/.pi/agent/sessions/session-rejected.jsonl';
      harness.responses.set('get_state', {
        sessionId: resumesOriginal ? 'session-rejected' : 'fresh-session',
        sessionFile: resumesOriginal
          ? '/home/alice/.pi/agent/sessions/session-rejected.jsonl'
          : '/home/alice/.pi/agent/sessions/fresh.jsonl',
      });
    });
    updatePiProviderSettings(harness.host.settings, {
      installationMethodsByHost: { [getInstallationKey()]: 'wsl' },
      wslDistroOverridesByHost: { [getInstallationKey()]: 'Ubuntu' },
      environmentVariables: 'HOME=/home/alice',
    });
    const conversation: Conversation = {
      id: 'wsl-recovery', providerId: 'pi', title: 'WSL', messages: [],
      createdAt: testDate().getTime(), lastActivityAt: testDate().getTime(), sessionId: 'session-rejected',
      providerState: { sessionFile, sessionId: 'session-rejected' },
    };
    const files = createWindowsHostFS({ fs: nodeFS, fsPromises: fs });
    for (const name of ['session-rejected', 'fresh']) await files.write(files.fromLinux(`/home/alice/.pi/agent/sessions/${name}.jsonl`), '');
    const binding = structuredClone({ sessionId: conversation.sessionId, providerState: conversation.providerState });
    Object.assign(conversation, await new PiConversationHistoryService().hydrateConversationHistory(conversation, String.raw`C:\Vault`, {
      config: harness.host.settings.providerConfigs.pi, environment: { HOME: '/home/alice' }, environmentText: 'HOME=/home/alice', hostPlatform: 'win32',
    }));
    const bound = () => ({ sessionId: conversation.sessionId, providerState: conversation.providerState });
    expect(bound()).toEqual(binding);
    const recovery = createProviderRecoveryTestHarness({
      backend: harness.backend, conversation, workingDirectory: String.raw`C:\Vault`,
      configuration: createRequest().configuration,
    });
    try {
      for (let attempt = 1; attempt <= 2; attempt++) {
        await expect(recovery.execute()).resolves.toMatchObject({
          status: 'error', error: { category: 'provider-session-missing' },
        });
        expect(bound()).toEqual(binding);
      }
      // Neither attempt starts Pi, so the current distro's same-ID session is never resumed.
      expect(harness.kernels).toEqual([]);
    } finally {
      await recovery.coordinator.dispose();
      await harness.session.dispose();
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    }
  });

  it.skipIf(onWindows)('maps WSL session paths between host and Linux forms across branching and later turns', async () => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const nativeFile = '/home/alice/.pi/agent/sessions/session-paths.jsonl';
    const nativeParent = '/home/alice/.pi/agent/sessions/session-paths-parent.jsonl';
    const files = createWindowsHostFS({ fs: nodeFS, fsPromises: fs });
    const sessionFile = files.fromLinux(nativeFile);
    await files.write(sessionFile, [
      { type: 'session', id: 'session-paths', cwd: '/mnt/c/Vault' },
      { type: 'message', id: 'user-1', message: { role: 'user', content: 'First question' } },
      { type: 'message', id: 'assistant-1', parentId: 'user-1', message: { role: 'assistant', content: [{ type: 'text', text: 'First answer' }] } },
      { type: 'message', id: 'user-2', parentId: 'assistant-1', message: { role: 'user', content: 'Second question' } },
    ].map(entry => JSON.stringify(entry)).join('\n') + '\n');
    const responses = new Map<string, unknown>();
    // Native Pi reports its leaf on inspect and lands on the requested leaf on restore.
    const handler = async <T,>(type: string, payload: Record<string, unknown>): Promise<T> => (type === 'claudian_tree'
      ? { cancelled: false, leafId: payload.operation === 'inspect' ? 'user-2' : payload.leafId, sessionId: 'session-paths', sessionFile: nativeFile }
      : responses.get(type)) as T;
    const harness = await createHarness(createConfig({
      workingDirectory: String.raw`C:\Vault`,
      resumeSeed: { providerSessionId: 'session-paths', providerState: { sessionFile, sessionId: 'session-paths' } },
    }), undefined, handler);
    for (const [type, response] of harness.responses) responses.set(type, response);
    updatePiProviderSettings(harness.host.settings, {
      installationMethodsByHost: { [getInstallationKey()]: 'wsl' },
      wslDistroOverridesByHost: { [getInstallationKey()]: 'Ubuntu' },
    });
    responses.set('get_state', { sessionId: 'session-paths', sessionFile: nativeFile, parentSession: nativeParent });
    const session = harness.session;
    if (!isBranchableExecutionSession(session)) throw new Error('Missing tree capability');
    try {
      // Branching right after resume relies on the resume check alone to record the host locator.
      const edit = await session.navigateConversationBranch({ userMessageId: 'user-2', configuration: createRequest().configuration });
      expect(edit).toMatchObject({ status: 'committed' });
      expect(harness.kernels[0].launchSpec).toMatchObject({ executionTarget: { method: 'wsl', distroName: 'Ubuntu' }, sessionTarget: nativeFile });
      expect(harness.kernels[0].requests.filter(request => request.type === 'claudian_tree').map(request => request.payload.sessionFile))
        .toEqual([nativeFile, nativeFile]);
      expect(session.getSnapshot().providerState).toMatchObject({ sessionFile });
      // State reports without a file keep the stored host locator, which must still match the live kernel.
      responses.set('get_state', { sessionId: 'session-paths', parentSession: nativeParent });
      for (let turn = 1; turn <= 2; turn++) {
        const events = collect(session.execute(createRequest()).events);
        await waitFor(() => getPromptMessages(harness.kernels.at(-1)!).length === turn);
        completeTurn(harness.kernels.at(-1)!);
        expect((await events).at(-1)).toMatchObject({ type: 'turn_completed' });
      }
      expect(harness.kernels).toHaveLength(1);
      expect(session.getSnapshot().providerState).toMatchObject({ sessionFile, parentSession: files.fromLinux(nativeParent) });
    } finally {
      await session.dispose();
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    }
  });

  it.skipIf(onWindows)('forks a WSL source through the Linux paths of the source and working directory', async () => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const nativeSource = '/home/alice/.pi/agent/sessions/fork-source.jsonl';
    const nativeChild = '/home/alice/.pi/agent/sessions/fork-child.jsonl';
    const files = createWindowsHostFS({ fs: nodeFS, fsPromises: fs });
    await files.write(files.fromLinux(nativeSource), JSON.stringify({ type: 'session', id: 'fork-source', cwd: '/mnt/c/Vault' }) + '\n');
    const createForkSessionFile = vi.fn(async () => ({
      leafEntryId: 'assistant-1', parentSession: nativeSource, sessionFile: files.fromLinux(nativeChild), sessionId: 'fork-child',
    }));
    const harness = await createHarness(createConfig({
      workingDirectory: String.raw`C:\Vault`,
      resumeSeed: { providerState: {
        forkSource: { resumeAt: 'assistant-1', sessionId: 'fork-source' }, forkSourceSessionFile: files.fromLinux(nativeSource),
      } },
    }), undefined, undefined, { createForkSessionFile, rollbackForkSessionFile: vi.fn(async () => undefined) });
    updatePiProviderSettings(harness.host.settings, {
      installationMethodsByHost: { [getInstallationKey()]: 'wsl' },
      wslDistroOverridesByHost: { [getInstallationKey()]: 'Ubuntu' },
    });
    harness.responses.set('get_state', { sessionId: 'fork-child', sessionFile: nativeChild });
    try {
      const events = collect(harness.session.execute(createRequest()).events);
      await waitFor(() => harness.kernels.length === 1 && getPromptMessages(harness.kernels[0]).length === 1);
      completeTurn(harness.kernels[0]);
      expect((await events).at(-1)).toMatchObject({ type: 'turn_completed' });
      expect(createForkSessionFile).toHaveBeenCalledWith(files.fromLinux(nativeSource), 'assistant-1', {
        parentSession: nativeSource, targetCwd: '/mnt/c/Vault',
      });
      expect(harness.kernels[0].launchSpec.sessionTarget).toBe(nativeChild);
    } finally {
      await harness.session.dispose();
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    }
  });

  it('fails before dispatch when Pi reports a replacement for the requested session', async () => {
    const sessionDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-resume-mismatch-'));
    const requestedSessionFile = path.join(sessionDir, 'session-a.jsonl');
    const replacementSessionFile = path.join(sessionDir, 'session-b.jsonl');
    await fs.writeFile(
      requestedSessionFile,
      '{"type":"session","id":"session-a"}\n',
    );
    const harness = (await createHarness(createConfig({
      resumeSeed: {
        providerSessionId: 'session-a',
        providerState: {
          customState: 'preserved',
          sessionFile: requestedSessionFile,
          sessionId: 'session-a',
        },
      },
      workingDirectory: sessionDir,
    })));
    harness.host.settings.providerConfigs.pi!.environmentVariables =
      `PI_CODING_AGENT_SESSION_DIR=${sessionDir}`;
    harness.responses.set('get_state', {
      leafEntryId: 'replacement-assistant',
      sessionFile: replacementSessionFile,
      sessionId: 'session-b',
    });

    const eventsPromise = collect(harness.session.execute(createRequest()).events);
    await waitFor(() => harness.kernels.length === 1);
    await waitFor(() => harness.kernels[0].requests.some(request => request.type === 'get_state'));
    const events = await eventsPromise;

    expect(getPromptMessages(harness.kernels[0])).toEqual([]);
    expect(harness.kernels[0].shutdown).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toMatchObject({
      category: 'provider',
      recoverable: true,
      type: 'execution_error',
    });
    expect(harness.session.getSnapshot()).toMatchObject({
      providerSessionId: 'session-a',
      providerState: {
        customState: 'preserved',
        sessionFile: requestedSessionFile,
        sessionId: 'session-a',
      },
    });
    await fs.rm(sessionDir, { force: true, recursive: true });
  });

  it('rejects steer while a relaunched kernel is awaiting resume validation', async () => {
    const sessionDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-resume-steer-'));
    const requestedSessionFile = path.join(sessionDir, 'session-a.jsonl');
    const replacementSessionFile = path.join(sessionDir, 'session-b.jsonl');
    await fs.writeFile(
      requestedSessionFile,
      '{"type":"session","id":"session-a"}\n',
    );
    const getState = createRejectableDeferred<unknown>();
    const harness = (await createHarness(createConfig({
      resumeSeed: {
        providerSessionId: 'session-a',
        providerState: {
          sessionFile: requestedSessionFile,
          sessionId: 'session-a',
        },
      },
      workingDirectory: sessionDir,
    }), undefined, async <T>(type: string): Promise<T> => {
      if (type === 'get_state') return getState.promise as Promise<T>;
      return {} as T;
    }));
    harness.host.settings.providerConfigs.pi!.environmentVariables =
      `PI_CODING_AGENT_SESSION_DIR=${sessionDir}`;
    const session = harness.session;
    if (!isSteerableExecutionSession(session)) {
      throw new Error('Pi session must expose steer');
    }

    const eventsPromise = collect(session.execute(createRequest()).events);
    await waitFor(() => harness.kernels.length === 1);
    await waitFor(() => harness.kernels[0].requests.some(
      request => request.type === 'get_state',
    ));

    await expect(session.steer(createRequest({
      input: [{ text: 'Do not send this', type: 'text' }],
    }))).resolves.toBe(false);
    expect(harness.kernels[0].emitExtensionRequest({
      id: 'startup-input',
      method: 'input',
      type: 'extension_ui_request',
    })).toBe(false);
    expect(harness.kernels[0].requests).not.toContainEqual(expect.objectContaining({
      type: 'steer',
    }));

    getState.resolve({
      sessionFile: replacementSessionFile,
      sessionId: 'session-b',
    });
    await eventsPromise;
    await fs.rm(sessionDir, { force: true, recursive: true });
  });

  it('ignores stale resume validation from a replaced kernel', async () => {
    const sessionDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-resume-stale-'));
    const requestedSessionFile = path.join(sessionDir, 'session-a.jsonl');
    const replacementSessionFile = path.join(sessionDir, 'session-b.jsonl');
    await fs.writeFile(
      requestedSessionFile,
      '{"type":"session","id":"session-a"}\n',
    );
    const firstGetState = createRejectableDeferred<unknown>();
    const secondGetState = createRejectableDeferred<unknown>();
    let getStateCount = 0;
    const harness = (await createHarness(createConfig({
      resumeSeed: {
        providerSessionId: 'session-a',
        providerState: {
          sessionFile: requestedSessionFile,
          sessionId: 'session-a',
        },
      },
      workingDirectory: sessionDir,
    }), undefined, async <T>(type: string): Promise<T> => {
      if (type !== 'get_state') return {} as T;
      getStateCount += 1;
      return (getStateCount === 1
        ? firstGetState.promise
        : secondGetState.promise) as Promise<T>;
    }));
    harness.host.settings.providerConfigs.pi!.environmentVariables =
      `PI_CODING_AGENT_SESSION_DIR=${sessionDir}`;
    const session = harness.session;
    if (!isSteerableExecutionSession(session)) {
      throw new Error('Pi session must expose steer');
    }

    const firstRun = session.execute(createRequest());
    const firstEvents = collect(firstRun.events);
    await waitFor(() => harness.kernels[0]?.requests.some(
      request => request.type === 'get_state',
    ));
    firstRun.cancel();
    await firstEvents;

    const secondEvents = collect(session.execute(createRequest()).events);
    await waitFor(() => harness.kernels[1]?.requests.some(
      request => request.type === 'get_state',
    ));
    firstGetState.resolve({
      sessionFile: requestedSessionFile,
      sessionId: 'session-a',
    });
    await flush();

    await expect(session.steer(createRequest({
      input: [{ text: 'Do not send this either', type: 'text' }],
    }))).resolves.toBe(false);
    expect(harness.kernels[1].requests).not.toContainEqual(expect.objectContaining({
      type: 'steer',
    }));

    secondGetState.resolve({
      sessionFile: replacementSessionFile,
      sessionId: 'session-b',
    });
    await secondEvents;
    await fs.rm(sessionDir, { force: true, recursive: true });
  });

  it('keeps a missing persisted session path bound when execution reports it missing', async () => {
    const sessionDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-missing-path-'));
    const missingSessionFile = path.join(sessionDir, 'missing.jsonl');
    const harness = (await createHarness(createConfig({
      resumeSeed: {
        providerState: {
          futureResumeCursor: { token: 'keep-me' },
          sessionFile: missingSessionFile,
        },
      },
      workingDirectory: sessionDir,
    }), kernel => {
      kernel.start.mockImplementation(() => kernel.close());
    }));
    harness.host.settings.providerConfigs.pi!.environmentVariables =
      `PI_CODING_AGENT_SESSION_DIR=${sessionDir}`;

    const events = await collect(harness.session.execute(createRequest()).events);

    expect(events.at(-1)).toMatchObject({
      category: 'provider-session-missing',
      type: 'execution_error',
    });
    expect(harness.kernels).toHaveLength(0);
    expect(harness.session.getSnapshot()).toMatchObject({
      providerState: {
        futureResumeCursor: { token: 'keep-me' },
        sessionFile: missingSessionFile,
      },
    });
    expect(harness.session.getSnapshot().providerStateDeletes).toBeUndefined();
    await expect(fs.stat(missingSessionFile)).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.rm(sessionDir, { force: true, recursive: true });
  });

  it('keeps a missing persisted path bound through the coordinator and a retry', async () => {
    const sessionDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-coordinator-missing-'));
    const missingSessionFile = path.join(sessionDir, 'missing.jsonl');
    const harness = (await createHarness(createConfig({
      workingDirectory: sessionDir,
    })));
    harness.host.settings.providerConfigs.pi!.environmentVariables =
      `PI_CODING_AGENT_SESSION_DIR=${sessionDir}`;
    const providerState = {
      futureResumeCursor: { token: 'keep-me' },
      sessionFile: missingSessionFile,
    };
    const conversation: Conversation = {
      id: 'pi-recovery',
      providerId: 'pi',
      title: 'Pi recovery',
      createdAt: 1,
      lastActivityAt: 1,
      sessionId: missingSessionFile,
      messages: [],
      providerState: structuredClone(providerState),
    };
    const recovery = createProviderRecoveryTestHarness({
      backend: harness.backend,
      conversation,
      workingDirectory: sessionDir,
      configuration: createRequest().configuration,
    });

    for (let attempt = 1; attempt <= 2; attempt++) {
      await expect(recovery.execute()).resolves.toMatchObject({
        status: 'error',
        error: { category: 'provider-session-missing' },
      });
      expect(conversation.sessionId).toBe(missingSessionFile);
      // The session records its bound id in provider state; the locator itself is unchanged.
      expect(conversation.providerState).toEqual({ ...providerState, sessionId: missingSessionFile });
    }
    expect(harness.kernels).toHaveLength(0);
    await recovery.coordinator.dispose();
    await fs.rm(sessionDir, { force: true, recursive: true });
  });

  it('starts fresh while retaining detached Pi history state', async () => {
    const harness = (await createHarness(createConfig({
      resumeSeed: {
        providerState: {
          futureResumeCursor: { token: 'keep-me' },
          previousSessions: [{
            leafEntryId: 'assistant-1',
            sessionFile: '/tmp/previous.jsonl',
            sessionId: 'previous-session',
          }],
        },
      },
    })));
    const run = harness.session.execute(createRequest({
      conversationHistory: createConversationHistory('detached prior'),
    }));
    const eventsPromise = collect(run.events);
    await waitFor(() => harness.kernels.length === 1);
    await waitFor(() => getPromptMessages(harness.kernels[0]).length === 1);
    completeTurn(harness.kernels[0]);
    await eventsPromise;

    expect(harness.kernels[0].launchSpec.args).not.toContain('--session');
    expect(getPromptMessages(harness.kernels[0])[0]).toEqual(expect.stringContaining(
      'detached prior question',
    ));
    expect(harness.session.getSnapshot().providerState).toMatchObject({
      futureResumeCursor: { token: 'keep-me' },
      previousSessions: [{
        leafEntryId: 'assistant-1',
        sessionFile: '/tmp/previous.jsonl',
        sessionId: 'previous-session',
      }],
    });
  });

  it('does not duplicate recovered history after the fresh native session reloads', async () => {
    const sessionDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-recovery-reload-'));
    const previousFile = path.join(sessionDir, 'previous.jsonl');
    const activeFile = path.join(sessionDir, 'active.jsonl');
    await fs.writeFile(previousFile, [
      JSON.stringify({ type: 'session', id: 'previous-session', cwd: sessionDir }),
      JSON.stringify({
        id: 'recovered-user',
        type: 'message',
        message: { role: 'user', content: 'recovered question' },
      }),
      JSON.stringify({
        id: 'recovered-assistant',
        type: 'message',
        message: { role: 'assistant', content: 'recovered answer' },
      }),
    ].join('\n'));
    const previousSession = {
      leafEntryId: 'recovered-assistant',
      sessionFile: previousFile,
      sessionId: 'previous-session',
    };
    const harness = (await createHarness(createConfig({
      resumeSeed: { providerState: { previousSessions: [previousSession] } },
      workingDirectory: sessionDir,
    })));
    const run = harness.session.execute(createRequest({
      conversationHistory: createConversationHistory('recovered'),
      input: [{ text: 'Follow up', type: 'text' }],
    }));
    const eventsPromise = collect(run.events);
    await waitFor(() => harness.kernels.length === 1);
    await waitFor(() => getPromptMessages(harness.kernels[0]).length === 1);
    completeTurn(harness.kernels[0]);
    await eventsPromise;

    await fs.writeFile(activeFile, [
      JSON.stringify({ type: 'session', id: 'active-session', cwd: sessionDir }),
      JSON.stringify({
        id: 'fresh-user',
        type: 'message',
        message: { role: 'user', content: getPromptMessages(harness.kernels[0])[0] },
      }),
      JSON.stringify({
        id: 'fresh-assistant',
        type: 'message',
        message: { role: 'assistant', content: 'Fresh answer' },
      }),
    ].join('\n'));
    const conversation = {
      id: 'recovered-conversation',
      providerId: 'pi',
      title: 'Recovered',
      createdAt: 1,
      lastActivityAt: 1,
      sessionId: 'active-session',
      messages: [],
      providerState: {
        previousSessions: [previousSession],
        sessionFile: activeFile,
        sessionId: 'active-session',
      },
    } as Conversation;

    Object.assign(conversation, await new PiConversationHistoryService().hydrateConversationHistory(
      conversation,
      sessionDir,
      {
        environment: {
          HOME: sessionDir,
          PI_CODING_AGENT_SESSION_DIR: sessionDir,
        },
      },
    ));

    expect(conversation.messages.map(message => message.content)).toEqual([
      'recovered question',
      'recovered answer',
      'Follow up',
      'Fresh answer',
    ]);
    await fs.rm(sessionDir, { force: true, recursive: true });
  });

  it('falls back from a stale path and projects Pi exact missing-id startup output', async () => {
    const sessionDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-missing-id-'));
    const missingSessionFile = path.join(sessionDir, 'missing.jsonl');
    const harness = (await createHarness(createConfig({
      resumeSeed: {
        providerSessionId: 'missing-session-id',
        providerState: {
          futureResumeCursor: { token: 'keep-me' },
          sessionFile: missingSessionFile,
          sessionId: 'missing-session-id',
        },
      },
      workingDirectory: sessionDir,
    }), kernel => {
      kernel.start.mockImplementation(() => {
        kernel.stderr = "No session found matching 'missing-session-id'";
        kernel.close();
      });
    }));
    harness.host.settings.providerConfigs.pi!.environmentVariables =
      `PI_CODING_AGENT_SESSION_DIR=${sessionDir}`;

    const events = await collect(harness.session.execute(createRequest()).events);

    expect(harness.kernels[0].launchSpec.args).toEqual(expect.arrayContaining([
      '--session',
      'missing-session-id',
    ]));
    expect(harness.kernels[0].launchSpec.args).not.toContain(missingSessionFile);
    expect(events.at(-1)).toMatchObject({
      category: 'provider-session-missing',
      type: 'execution_error',
    });
    expect(harness.session.getSnapshot()).toMatchObject({
      providerSessionId: 'missing-session-id',
      providerState: {
        futureResumeCursor: { token: 'keep-me' },
        sessionId: 'missing-session-id',
      },
      providerStateDeletes: ['sessionFile'],
    });
    await fs.rm(sessionDir, { force: true, recursive: true });
  });

  it.each([
    ['provider state', (target: string) => ({
      providerState: { futureResumeCursor: { token: 'keep-me' }, sessionId: target },
    })],
    ['top-level resume seed', (target: string) => ({
      providerSessionId: target,
      providerState: { futureResumeCursor: { token: 'keep-me' } },
    })],
  ] as const)('rejects an out-of-root path stored as a path-only %s session id', async (
    _source,
    createResumeSeed,
  ) => {
    const trustedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-path-id-trusted-'));
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-path-id-outside-'));
    const outsideSessionFile = path.join(outsideDir, 'legacy.jsonl');
    await fs.writeFile(outsideSessionFile, '{"type":"session","id":"legacy"}\n');
    const harness = (await createHarness(createConfig({
      resumeSeed: createResumeSeed(outsideSessionFile),
      workingDirectory: trustedDir,
    }), kernel => {
      kernel.start.mockImplementation(() => kernel.close());
    }));
    harness.host.settings.providerConfigs.pi!.environmentVariables =
      `PI_CODING_AGENT_SESSION_DIR=${trustedDir}`;

    const events = await collect(harness.session.execute(createRequest()).events);

    expect(events.at(-1)).toMatchObject({
      category: 'provider-session-missing',
      type: 'execution_error',
    });
    expect(harness.kernels).toHaveLength(0);
    expect(harness.session.getSnapshot()).toMatchObject({
      providerSessionId: outsideSessionFile,
      providerState: {
        futureResumeCursor: { token: 'keep-me' },
        sessionId: outsideSessionFile,
      },
    });
    expect(harness.session.getSnapshot().providerStateDeletes).toBeUndefined();
    await fs.rm(trustedDir, { force: true, recursive: true });
    await fs.rm(outsideDir, { force: true, recursive: true });
  });

  it('normalizes a trusted path-only legacy session id before kernel startup', async () => {
    const sessionDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-path-id-normalize-'));
    const sessionFile = path.join(sessionDir, 'legacy.jsonl');
    await fs.writeFile(sessionFile, '{"type":"session","id":"legacy"}\n');
    const harness = (await createHarness(createConfig({
      resumeSeed: {
        providerSessionId: sessionFile,
        providerState: {
          futureResumeCursor: { token: 'keep-me' },
          sessionId: sessionFile,
        },
      },
      workingDirectory: sessionDir,
    }), undefined, async <T>(type: string): Promise<T> => {
      if (type === 'set_model') throw new Error('stop after startup validation');
      return {} as T;
    }));
    harness.host.settings.providerConfigs.pi!.environmentVariables =
      `PI_CODING_AGENT_SESSION_DIR=${sessionDir}`;

    await collect(harness.session.execute(createRequest()).events);

    expect(harness.kernels).toHaveLength(1);
    expect(harness.kernels[0].launchSpec.args).toEqual(expect.arrayContaining([
      '--session',
      sessionFile,
    ]));
    expect(harness.session.getSnapshot()).toMatchObject({
      providerState: {
        futureResumeCursor: { token: 'keep-me' },
        sessionFile,
      },
      providerStateDeletes: ['sessionId'],
    });
    expect(harness.session.getSnapshot()).not.toHaveProperty('providerSessionId');
    await fs.rm(sessionDir, { force: true, recursive: true });
  });

  it('replays canonical history only while bootstrapping native context', async () => {
    const harness = (await createHarness());
    const conversationHistory = createConversationHistory('prior');

    for (const [index, text] of ['First follow up', 'Second follow up'].entries()) {
      const run = harness.session.execute(createRequest({
        conversationHistory,
        input: [{ text, type: 'text' }],
      }));
      const eventsPromise = collect(run.events);
      await waitFor(() => harness.kernels.flatMap(kernel => kernel.requests).filter(
        ({ type }) => type === 'prompt',
      ).length === index + 1);
      const kernel = [...harness.kernels].reverse().find(candidate => (
        candidate.requests.some(({ type }) => type === 'prompt')
      ));
      if (!kernel) throw new Error('Pi prompt kernel was not created');
      completeTurn(kernel);
      await eventsPromise;
    }

    const prompts = harness.kernels.flatMap(getPromptMessages);
    expect(harness.kernels).toHaveLength(1);
    expect(prompts[0]).toContain('prior question');
    expect(prompts[0]).toContain('prior answer');
    expect(prompts[1]).toBe('Second follow up');
  });

  it.each([
    ['model configuration', 'set_model', false],
    ['startup extension UI', 'set_model', true],
    ['prompt dispatch', 'prompt', false],
  ] as const)('retains history replay after pre-handoff %s failure', async (
    _label,
    failureType,
    emitStartupUi,
  ) => {
    let rejectRequest = true;
    const requestHandler = async <T>(type: string): Promise<T> => {
      if (type === failureType && rejectRequest) {
        rejectRequest = false;
        throw new PiRPCResponseError(type, `${failureType} failed`);
      }
      const responses: Record<string, unknown> = {
        get_commands: { commands: [] },
        get_session_stats: {},
        get_state: {},
        prompt: { accepted: true },
        set_model: {},
        set_thinking_level: {},
      };
      return responses[type] as T;
    };
    const harness = (await createHarness(
      createConfig(),
      emitStartupUi
        ? kernel => kernel.start.mockImplementation(() => {
          kernel.emitExtensionRequest({
            id: 'startup-extension',
            method: 'select',
            type: 'extension_ui_request',
          });
        })
        : undefined,
      requestHandler,
    ));
    const conversationHistory = createConversationHistory('pre-handoff');

    const failedEvents = await collect(harness.session.execute(createRequest({
      conversationHistory,
    })).events);
    expect(failedEvents).not.toContainEqual(expect.objectContaining({
      accepted: true,
      type: 'turn_started',
    }));

    const retry = harness.session.execute(createRequest({
      conversationHistory,
      input: [{ text: 'Retry after pre-handoff failure', type: 'text' }],
    }));
    const retryEvents = collect(retry.events);
    const expectedPromptCount = failureType === 'prompt' ? 2 : 1;
    await waitFor(() => (
      getPromptMessages(harness.kernels[0]).length === expectedPromptCount
    ));
    completeTurn(harness.kernels[0]);
    await retryEvents;

    expect(getPromptMessages(harness.kernels[0]).at(-1)).toEqual(
      expect.stringContaining('pre-handoff question'),
    );
  });

  it.each([false, true])('fences an ambiguous prompt failure before retrying (native run started: %s)', async started => {
    const prompt = createRejectableDeferred<unknown>();
    const shutdown = createDeferred();
    let promptCount = 0;
    const harness: Awaited<ReturnType<typeof createHarness>> = (await createHarness(createConfig(), (kernel, index) => {
      if (index === 0) kernel.shutdown.mockImplementation(() => shutdown.promise);
    }, async <T>(type: string): Promise<T> => {
      if (type === 'prompt' && promptCount++ === 0) return await prompt.promise as T;
      return harness.responses.get(type) as T;
    }));
    const first = collect(harness.session.execute(createRequest()).events);
    let retry: ProviderExecutionRun | undefined;
    let retryConsumption: Promise<void> | undefined;
    try {
      await waitFor(() => promptCount === 1);
      const oldKernel = harness.kernels[0];
      oldKernel.stderr = 'Pi extension is still processing the request';
      if (started) oldKernel.emit({ type: 'agent_start' });
      prompt.reject(new Error('Request timeout: prompt (30000ms)'));
      expect((await first).at(-1)).toMatchObject({
        type: 'execution_error',
        message: expect.stringContaining(oldKernel.stderr),
      });

      const retryEvents: ProviderExecutionEvent[] = [];
      retry = harness.session.execute(createRequest({ input: [{ type: 'text', text: 'Retry' }] }));
      retryConsumption = (async () => {
        for await (const event of retry!.events) retryEvents.push(event);
      })();
      await flush();
      oldKernel.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Late first answer' } });
      completeTurn(oldKernel);
      await flush();
      expect(retryEvents).not.toContainEqual(expect.objectContaining({ type: 'text_delta', text: 'Late first answer' }));
      expect(retryEvents).not.toContainEqual(expect.objectContaining({ type: 'turn_completed' }));
      expect(oldKernel.shutdown).toHaveBeenCalledTimes(1);
      expect(getPromptMessages(oldKernel)).toHaveLength(1);
      expect(harness.kernels).toHaveLength(1);

      shutdown.resolve();
      await waitFor(() => harness.kernels[1]?.requests.some(request => request.type === 'prompt') ?? false);
      const replacement = harness.kernels[1];
      replacement.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Retry answer' } });
      completeTurn(replacement);
      await retryConsumption;
      expect(retryEvents.filter(event => event.type === 'text_delta')).toEqual([
        expect.objectContaining({ text: 'Retry answer' }),
      ]);
      expect(retryEvents.at(-1)).toMatchObject({ type: 'turn_completed' });
    } finally {
      shutdown.resolve();
      retry?.cancel();
      await retryConsumption;
      await harness.session.dispose();
    }
  });

  it('keeps an accepted no-state conversation in the process a Stop leaves running', async () => {
    const harness = (await createHarness());
    harness.responses.set('get_state', {});
    const conversationHistory = createConversationHistory('restart prior');
    const firstRun = harness.session.execute(createRequest({ conversationHistory }));
    const firstEvents = collect(firstRun.events);
    await waitFor(() => harness.kernels.length === 1);
    harness.kernels[0].emit({ type: 'agent_start' });
    firstRun.cancel();
    await firstEvents;

    const retry = harness.session.execute(createRequest({
      conversationHistory,
      input: [{ text: 'Retry after Stop', type: 'text' }],
    }));
    const retryEvents = collect(retry.events);
    await waitFor(() => getPromptMessages(harness.kernels[0]).length === 2);
    completeTurn(harness.kernels[0]);
    await retryEvents;

    // The process still holds the conversation, so replaying it would repeat the history.
    expect(harness.kernels).toHaveLength(1);
    expect(getPromptMessages(harness.kernels[0])[1]).toBe('Retry after Stop');
  });

  it('replays history after an accepted no-state kernel closes', async () => {
    const harness = (await createHarness());
    harness.responses.set('get_state', {});
    const conversationHistory = createConversationHistory('restart prior');
    const firstRun = harness.session.execute(createRequest({ conversationHistory }));
    const firstEvents = collect(firstRun.events);
    await waitFor(() => harness.kernels.length === 1);
    harness.kernels[0].emit({ type: 'agent_start' });
    harness.kernels[0].close(new Error('kernel lost after acceptance'));
    await firstEvents;

    const retry = harness.session.execute(createRequest({
      conversationHistory,
      input: [{ text: 'Retry after kernel close', type: 'text' }],
    }));
    const retryEvents = collect(retry.events);
    await waitFor(() => harness.kernels.length === 2);
    await waitFor(() => getPromptMessages(harness.kernels[1]).length === 1);
    completeTurn(harness.kernels[1]);
    await retryEvents;

    expect(getPromptMessages(harness.kernels[1])[0]).toEqual(expect.stringContaining(
      'restart prior question',
    ));
  });

  it('replays history when configuration replaces an accepted no-state kernel', async () => {
    const harness = (await createHarness());
    harness.responses.set('get_state', {});
    const conversationHistory = createConversationHistory('replacement prior');
    const firstRun = harness.session.execute(createRequest({ conversationHistory }));
    const firstEvents = collect(firstRun.events);
    await waitFor(() => harness.kernels.length === 1);
    completeTurn(harness.kernels[0]);
    await firstEvents;

    const replacementRun = harness.session.execute(createRequest({
      conversationHistory,
      input: [{ text: 'Continue with passive tools', type: 'text' }],
      toolPolicy: { kind: 'passive' },
    }));
    const replacementEvents = collect(replacementRun.events);
    await waitFor(() => harness.kernels.length === 2);
    await waitFor(() => getPromptMessages(harness.kernels[1]).length === 1);
    completeTurn(harness.kernels[1]);
    await replacementEvents;

    expect(getPromptMessages(harness.kernels[1])[0]).toEqual(expect.stringContaining(
      'replacement prior question',
    ));
  });

  it('keeps no-session ephemeral continuation in the same process', async () => {
    const harness = (await createHarness(createConfig({
      lifecycle: 'ephemeral',
      nativePersistence: 'disabled-if-supported',
      resumeSeed: {
        providerSessionId: 'old-session',
        providerState: {
          forkSource: { resumeAt: 'assistant-old', sessionId: 'old-session' },
          forkSourceSessionFile: '/tmp/old-source.jsonl',
          futureState: { retained: true },
          leafEntryId: 'assistant-old',
          parentSession: '/tmp/parent.jsonl',
          sessionFile: '/tmp/old-session.jsonl',
          sessionId: 'old-session',
        },
      },
    })));

    const conversationHistory: ChatMessage[] = createConversationHistory('ephemeral prior');
    conversationHistory[0].images = [{
      id: 'captured', name: 'captured.png', data: 'aW1hZ2U=',
      mediaType: 'image/png', source: 'paste', size: 5,
    }];
    for (const text of ['First', 'Clarification']) {
      const run = harness.session.execute(createRequest({
        conversationHistory,
        input: [{ text, type: 'text' }],
      }));
      const eventsPromise = collect(run.events);
      await waitFor(() => harness.kernels[0]?.requests.some(request => request.type === 'prompt' && String(request.payload.message).includes(text)) ?? false);
      completeTurn(harness.kernels[0]);
      await eventsPromise;
    }

    expect(harness.kernels).toHaveLength(1);
    expect(harness.kernels[0].launchSpec.args).toContain('--no-session');
    const prompts = getPromptMessages(harness.kernels[0]);
    expect(prompts[0]).toEqual(expect.stringContaining(
      'ephemeral prior question',
    ));
    expect(prompts[1]).toBe('Clarification');
    const snapshot = harness.session.getSnapshot();
    expect(snapshot).not.toHaveProperty('providerSessionId');
    expect(snapshot.providerState).toEqual({ futureState: { retained: true } });
    expect(snapshot.providerStateDeletes).toEqual([
      'sessionId',
      'sessionFile',
      'leafEntryId',
      'parentSession',
      'forkSource',
      'forkSourceSessionFile',
    ]);
    expect(Object.isFrozen(snapshot.providerStateDeletes)).toBe(true);
    harness.kernels[0].close();
    const ended = await collect(harness.session.execute(createRequest({ conversationHistory })).events);
    expect(ended.at(-1)).toMatchObject({ type: 'execution_error', message: expect.stringContaining('cannot be restored') });
    expect(harness.kernels).toHaveLength(1);
  });

  it.each([
    ['passive', '--no-tools'],
    ['read-only', 'read,grep,find,ls'],
  ] as const)('maps %s tool policy into the launch profile', async (kind, expected) => {
    const harness = (await createHarness());
    const run = harness.session.execute(createRequest({
      toolPolicy: { kind },
    }));
    const eventsPromise = collect(run.events);
    await waitFor(() => harness.kernels.length === 1);
    harness.kernels[0].emit({ type: 'agent_start' });
    harness.kernels[0].emit({ type: 'agent_end' });
    harness.kernels[0].emit({ type: 'agent_settled' });
    await eventsPromise;

    expect(harness.kernels[0].launchSpec.args).toContain(expected);
  });

  it('ignores a legacy read-only tool mode for provider-default launches', async () => {
    const harness = (await createHarness());
    const piConfig = (harness.host.settings.providerConfigs as Record<string, Record<string, unknown>>).pi;
    piConfig.toolMode = 'readonly';
    const run = harness.session.execute(createRequest());
    const eventsPromise = collect(run.events);
    await waitFor(() => harness.kernels.length === 1);
    harness.kernels[0].emit({ type: 'agent_start' });
    harness.kernels[0].emit({ type: 'agent_end' });
    harness.kernels[0].emit({ type: 'agent_settled' });
    await eventsPromise;

    expect(harness.kernels[0].launchSpec.args).not.toContain('--tools');
  });

  it('sends the provider-default prompt as the complete system prompt', async () => {
    const harness = (await createHarness());
    const run = harness.session.execute(createRequest({
      configuration: {
        model: 'pi:anthropic/claude-sonnet-4',
        reasoning: 'high',
        systemInstructions: { kind: 'main-agent', instructions: 'Caller-resolved Main Agent prompt.' },
      },
    } as never));
    const eventsPromise = collect(run.events);
    await waitFor(() => harness.kernels.length === 1);
    completeTurn(harness.kernels[0]);
    await eventsPromise;

    const args = harness.kernels[0].launchSpec.args;
    const promptIndex = args.indexOf('--system-prompt');
    expect(args[promptIndex + 1]).toBe('Caller-resolved Main Agent prompt.');
  });

  it('relaunches with the Main Agent instructions when they change', async () => {
    const harness = (await createHarness());
    const promptOf = (kernel: { launchSpec: { args: string[] } }) =>
      kernel.launchSpec.args[kernel.launchSpec.args.indexOf('--system-prompt') + 1] ?? '';
    const send = async (instructions: string, expectedKernels: number) => {
      const run = harness.session.execute(createRequest({
        configuration: {
          model: 'pi:anthropic/claude-sonnet-4',
          reasoning: 'high',
          systemInstructions: { kind: 'main-agent', instructions },
        },
      }));
      const eventsPromise = collect(run.events);
      await waitFor(() => harness.kernels.length === expectedKernels
        && getPromptMessages(harness.kernels.at(-1)!).length === 1);
      completeTurn(harness.kernels.at(-1)!);
      await eventsPromise;
    };

    await send('Main Agent prompt Alpha', 1);
    expect(harness.kernels).toHaveLength(1);
    expect(promptOf(harness.kernels[0])).toBe('Main Agent prompt Alpha');

    await send('Main Agent prompt Beta', 2);
    expect(harness.kernels).toHaveLength(2);
    expect(promptOf(harness.kernels[1])).toBe('Main Agent prompt Beta');
    await harness.session.dispose();
  });

  it('falls back to provider model settings when the request names no model', async () => {
    const harness = (await createHarness());
    const run = harness.session.execute(createRequest({
      configuration: {
        reasoning: 'high',
        systemInstructions: { kind: 'main-agent' as const, instructions: 'Main Agent prompt.' },
      },
    }));
    const eventsPromise = collect(run.events);
    await waitFor(() => harness.kernels.length === 1);
    harness.kernels[0].emit({ type: 'agent_start' });
    harness.kernels[0].emit({ type: 'agent_end' });
    harness.kernels[0].emit({ type: 'agent_settled' });
    await eventsPromise;

    expect(harness.kernels[0].requests).toContainEqual({
      payload: {
        modelId: 'claude-sonnet-4',
        provider: 'anthropic',
      },
      type: 'set_model',
    });
  });

  // Pi 1.5 accepts provider ids that contain `/`, such as URL-derived llama.cpp providers.
  it('selects a discovered model whose provider id contains a slash', async () => {
    const harness = (await createHarness());
    const encodedId = 'pi:llama.cpp/localhost:8080/qwen3-8b';
    const models = getPiProviderSettings(harness.host.settings).discoveredModels;
    updatePiProviderSettings(harness.host.settings, {
      discoveredModels: [...models, { ...models[0], encodedId, id: 'qwen3-8b', label: 'Qwen3 8B', provider: 'llama.cpp/localhost:8080' }],
      visibleModels: [encodedId],
    });
    const request = createRequest();
    const eventsPromise = collect(harness.session.execute({ ...request, configuration: { ...request.configuration, model: encodedId } }).events);
    await waitFor(() => harness.kernels[0]?.requests.some(r => r.type === 'prompt') ?? false);
    harness.kernels[0].emit({ type: 'agent_end' });
    harness.kernels[0].emit({ type: 'agent_settled' });
    await eventsPromise;

    expect(harness.kernels[0].requests).toContainEqual({
      payload: { modelId: 'qwen3-8b', provider: 'llama.cpp/localhost:8080' },
      type: 'set_model',
    });
    await harness.session.dispose();
  });

  // Pi compacts before admitting a prompt; its notice must not acknowledge a prompt Pi may still reject.
  it.each([['rejects', false], ['admits', true]] as const)('reports preflight compaction for a prompt Pi %s', async (_name, admitted) => {
    const harness = (await createHarness(createConfig(), undefined, async <T>(type: string) => {
      if (type === 'prompt') {
        harness.kernels[0].emit({ type: 'compaction_start', reason: 'threshold' });
        if (!admitted) throw new PiRPCResponseError('prompt', 'Auto-compaction failed');
        queueMicrotask(() => {
          harness.kernels[0].emit({ type: 'agent_end' });
          harness.kernels[0].emit({ type: 'agent_settled' });
        });
        return { disposition: 'started' } as T;
      }
      return harness.responses.get(type) as T;
    }));
    const events = await collect(harness.session.execute(createRequest()).events);
    const acknowledged = events.findIndex(event => event.type === 'turn_started' && event.accepted);
    expect(acknowledged >= 0).toBe(admitted);
    expect(events.some(event => event.type === 'user_message_started')).toBe(admitted);
    // An admitted prompt still shows the compaction, after its acknowledgement.
    const notice = events.findIndex(event => event.type === 'notice' && event.message === 'Pi is compacting the conversation context.');
    expect(admitted ? notice > acknowledged : notice).toBe(admitted ? true : -1);
    await harness.session.dispose();
  });

  // Pi runs extension input hooks, which can ask the user, before its final checks can still reject the prompt.
  it('opens a preflight extension dialog without acknowledging a prompt Pi rejects', async () => {
    let dialogAdmitted: boolean | undefined;
    const harness = (await createHarness(createConfig(), undefined, async <T>(type: string) => {
      if (type === 'prompt') {
        dialogAdmitted = harness.kernels[0].emitExtensionRequest({ id: 'confirm-1', method: 'confirm', type: 'extension_ui_request' });
        throw new PiRPCResponseError('prompt', 'No API key found for anthropic.');
      }
      return harness.responses.get(type) as T;
    }));
    const events = await collect(harness.session.execute(createRequest()).events);
    expect(dialogAdmitted).toBe(true);
    expect(events.some(event => event.type === 'turn_started' && event.accepted)).toBe(false);
    expect(events.some(event => event.type === 'user_message_started')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'execution_error' });
    await harness.session.dispose();
  });

  it('rejects a model removed during asynchronous preparation before native input', async () => {
    const harness = (await createHarness(createConfig(), () => {
      harness.host.settings.providerConfigs.pi!.visibleModels = [];
    }));
    const events = await collect(harness.session.execute(createRequest()).events);
    expect(events).toContainEqual(expect.objectContaining({ type: 'execution_error', category: 'configuration' }));
    expect(events.some(event => event.type === 'turn_started' && event.accepted)).toBe(false);
    expect(harness.kernels[0].requests.some(request => request.type === 'prompt')).toBe(false);
    await harness.session.dispose();
  });

  it('reports a saved model the current Pi environment rejects as an actionable configuration error', async () => {
    const harness = (await createHarness(createConfig(), undefined, async <T>(type: string): Promise<T> => {
      if (type === 'set_model') {
        throw new PiRPCResponseError(type, 'Model not found: anthropic/claude-sonnet-4');
      }
      return harness.responses.get(type) as T;
    }));
    const events = await collect(harness.session.execute(createRequest()).events);
    expect(events.at(-1)).toMatchObject({
      category: 'configuration',
      message: expect.stringMatching(/anthropic\/claude-sonnet-4[\s\S]*Model not found[\s\S]*click Discover/),
      type: 'execution_error',
    });
    expect(harness.kernels[0].requests.some(request => request.type === 'prompt')).toBe(false);
    await harness.session.dispose();
  });

  it('rejects steering after the active model is deselected', async () => {
    const harness = (await createHarness());
    const session = harness.session;
    if (!isSteerableExecutionSession(session)) throw new Error('Pi must expose steering');
    const events = collect(session.execute(createRequest()).events);
    await flush();
    harness.host.settings.providerConfigs.pi!.visibleModels = [];
    await expect(session.steer(createRequest())).resolves.toBe(false);
    expect(harness.kernels[0].requests.some(request => request.type === 'steer')).toBe(false);
    harness.kernels[0].emit({ type: 'agent_end' });
    harness.kernels[0].emit({ type: 'agent_settled' });
    await events;
    await session.dispose();
  });

  it('supports native steer with prompt images', async () => {
    const harness = (await createHarness());
    const session = harness.session;
    expect(isSteerableExecutionSession(session)).toBe(true);
    if (!isSteerableExecutionSession(session)) {
      throw new Error('Pi session must expose steer');
    }
    const run = session.execute(createRequest());
    const eventsPromise = collect(run.events);
    await flush();

    const steered = await session.steer(createRequest({
      input: [
        { text: 'Correction', type: 'text' },
        {
          image: {
            data: 'steer-image',
            id: 'image-2',
            mediaType: 'image/jpeg',
            name: 'photo.jpg',
            size: 11,
            source: 'file',
          },
          type: 'image',
        },
      ],
    }));
    expect(steered).toBe(true);
    expect(harness.kernels[0].requests).toContainEqual({
      payload: {
        images: [{ data: 'steer-image', mimeType: 'image/jpeg', type: 'image' }],
        message: 'Correction',
      },
      type: 'steer',
    });

    harness.kernels[0].emit({ type: 'agent_end' });
    harness.kernels[0].emit({ type: 'agent_settled' });
    await eventsPromise;
  });

  it.each([
    ['queued', 1],
    ['handled', 0],
  ] as const)('accepts a %s steer and shows only delivered input', async (disposition, boundaries) => {
    const harness = (await createHarness());
    harness.responses.set('steer', { disposition });
    const session = harness.session;
    if (!isSteerableExecutionSession(session)) throw new Error('Pi session must expose steer');
    const eventsPromise = collect(session.execute(createRequest()).events);
    await waitFor(() => harness.kernels[0]?.requests.some(request => request.type === 'prompt') ?? false);

    await expect(session.steer(createRequest({ input: [{ text: 'Correction', type: 'text' }] }))).resolves.toBe(true);
    harness.kernels[0].emit({ type: 'agent_settled' });
    const events = await eventsPromise;
    expect(events.filter(event => event.type === 'user_message_started' && event.content === 'Correction'))
      .toHaveLength(boundaries);
  });

  it('returns false when steer cannot reach native handoff', async () => {
    const idleHarness = (await createHarness());
    const idleSession = idleHarness.session;
    if (!isSteerableExecutionSession(idleSession)) {
      throw new Error('Pi session must expose steer');
    }

    await expect(idleSession.steer(createRequest())).resolves.toBe(false);
    await idleSession.dispose();
    await expect(idleSession.steer(createRequest())).resolves.toBe(false);

    const activeHarness = (await createHarness());
    const activeSession = activeHarness.session;
    if (!isSteerableExecutionSession(activeSession)) {
      throw new Error('Pi session must expose steer');
    }
    const run = activeSession.execute(createRequest());
    const eventsPromise = collect(run.events);

    await expect(activeSession.steer(createRequest())).resolves.toBe(false);
    await waitFor(() => activeHarness.kernels.length === 1);
    const requestAbort = new AbortController();
    requestAbort.abort();
    await expect(activeSession.steer(createRequest({
      signal: requestAbort.signal,
    }))).resolves.toBe(false);

    run.cancel();
    await eventsPromise;
  });

  it('rejects an ambiguous native steer failure after lifecycle disposal', async () => {
    const nativeSteer = createRejectableDeferred<unknown>();
    const harness = (await createHarness(
      createConfig(),
      undefined,
      async <T>(type: string): Promise<T> => {
        if (type === 'steer') return nativeSteer.promise as Promise<T>;
        return {} as T;
      },
    ));
    const lease = harness.host.executionLifecycleRegistry.acquire(
      harness.backend,
      harness.config,
      'chat',
    );
    const session = lease.session;
    if (!isSteerableExecutionSession(session)) {
      throw new Error('Pi session must expose steer');
    }
    const run = session.execute(createRequest());
    const eventsPromise = collect(run.events);
    await waitFor(() => harness.kernels.length === 1);

    const steerPromise = session.steer(createRequest());
    await waitFor(() => harness.kernels[0].requests.some(
      request => request.type === 'steer',
    ));
    const transitionPromise = harness.host.executionLifecycleRegistry.runTransition(
      ['pi'],
      async () => undefined,
    );
    await waitFor(() => session.getStatus() === 'disposed');
    nativeSteer.reject(new Error('Pi steer response was lost during disposal'));

    await expect(steerPromise).rejects.toThrow(
      'Pi steer response was lost during disposal',
    );
    await transitionPromise;
    await eventsPromise;
    await harness.host.executionLifecycleRegistry.dispose();
  });

  it('returns true when native steer acceptance arrives after the active run is stale', async () => {
    const nativeSteer = createRejectableDeferred<unknown>();
    const harness = (await createHarness(
      createConfig(),
      undefined,
      async <T>(type: string): Promise<T> => {
        if (type === 'steer') return nativeSteer.promise as Promise<T>;
        return {} as T;
      },
    ));
    const session = harness.session;
    if (!isSteerableExecutionSession(session)) {
      throw new Error('Pi session must expose steer');
    }
    const run = session.execute(createRequest());
    const eventsPromise = collect(run.events);
    await waitFor(() => harness.kernels.length === 1);

    const steerPromise = session.steer(createRequest());
    await waitFor(() => harness.kernels[0].requests.some(
      request => request.type === 'steer',
    ));
    run.cancel();
    nativeSteer.resolve({ accepted: true });

    await expect(steerPromise).resolves.toBe(true);
    await eventsPromise;
  });

  it('cancels once, aborts Pi in place, and fences late events', async () => {
    const harness = (await createHarness());
    const run = harness.session.execute(createRequest());
    const eventsPromise = collect(run.events);
    await flush();
    harness.kernels[0].emit({ type: 'agent_start' });

    run.cancel();
    harness.kernels[0].emit({
      assistantMessageEvent: { text_delta: 'late' },
      type: 'message_update',
    });
    const events = await eventsPromise;
    await flush();

    expect(events.filter(event => event.type === 'cancelled')).toHaveLength(1);
    expect(events).not.toContainEqual(expect.objectContaining({
      text: 'late',
      type: 'text_delta',
    }));
    expect(harness.kernels[0].requests).toContainEqual({ type: 'abort', payload: {} });
    // Stop ends the turn, not the process and the extension work it holds.
    expect(harness.kernels[0].shutdown).not.toHaveBeenCalled();
  });

  it('does not launch a replacement kernel after cancellation during restart shutdown', async () => {
    const harness = (await createHarness());
    const firstRun = harness.session.execute(createRequest());
    const firstEventsPromise = collect(firstRun.events);
    await waitFor(() => harness.kernels.length === 1);
    harness.kernels[0].emit({ type: 'agent_start' });
    harness.kernels[0].emit({ type: 'agent_end' });
    harness.kernels[0].emit({ type: 'agent_settled' });
    await firstEventsPromise;

    const oldKernel = harness.kernels[0];
    const shutdown = createDeferred();
    oldKernel.shutdown.mockImplementation(() => shutdown.promise);
    const restartRun = harness.session.execute(createRequest({
      toolPolicy: { kind: 'passive' },
    }));
    const restartEventsPromise = collect(restartRun.events);
    await waitFor(() => oldKernel.shutdown.mock.calls.length === 1);

    restartRun.cancel();
    await expect(restartEventsPromise).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'cancelled' }),
    ]));
    shutdown.resolve();
    await flush();

    expect(harness.kernels).toHaveLength(1);
    expect(oldKernel.start).toHaveBeenCalledTimes(1);
    expect(oldKernel.shutdown).toHaveBeenCalledTimes(1);
  });

  it('does not launch a replacement kernel after disposal during restart shutdown', async () => {
    const harness = (await createHarness());
    const firstRun = harness.session.execute(createRequest());
    const firstEventsPromise = collect(firstRun.events);
    await waitFor(() => harness.kernels.length === 1);
    harness.kernels[0].emit({ type: 'agent_start' });
    harness.kernels[0].emit({ type: 'agent_end' });
    harness.kernels[0].emit({ type: 'agent_settled' });
    await firstEventsPromise;

    const oldKernel = harness.kernels[0];
    const shutdown = createDeferred();
    oldKernel.shutdown.mockImplementation(() => shutdown.promise);
    const restartRun = harness.session.execute(createRequest({
      toolPolicy: { kind: 'passive' },
    }));
    const restartEventsPromise = collect(restartRun.events);
    await waitFor(() => oldKernel.shutdown.mock.calls.length === 1);

    const disposePromise = harness.session.dispose();
    shutdown.resolve();
    await disposePromise;
    await restartEventsPromise;
    await flush();

    expect(harness.kernels).toHaveLength(1);
    expect(oldKernel.start).toHaveBeenCalledTimes(1);
    expect(oldKernel.shutdown).toHaveBeenCalledTimes(1);
    expect(harness.session.getStatus()).toBe('disposed');
  });

  it('shuts down a replacement kernel when cancellation occurs during startup', async () => {
    const restartRunHolder: { run?: ProviderExecutionRun } = {};
    const harness = (await createHarness(createConfig(), (kernel, index) => {
      if (index === 1) {
        kernel.start.mockImplementation(() => restartRunHolder.run?.cancel());
      }
    }));
    const firstRun = harness.session.execute(createRequest());
    const firstEventsPromise = collect(firstRun.events);
    await waitFor(() => harness.kernels.length === 1);
    harness.kernels[0].emit({ type: 'agent_start' });
    harness.kernels[0].emit({ type: 'agent_end' });
    harness.kernels[0].emit({ type: 'agent_settled' });
    await firstEventsPromise;

    const restartRun = harness.session.execute(createRequest({
      toolPolicy: { kind: 'passive' },
    }));
    restartRunHolder.run = restartRun;
    const events = await collect(restartRun.events);
    await waitFor(() => harness.kernels.length === 2);
    await flush();

    expect(events.at(-1)).toMatchObject({ type: 'cancelled' });
    expect(harness.kernels[1].start).toHaveBeenCalledTimes(1);
    expect(harness.kernels[1].shutdown).toHaveBeenCalledTimes(1);
    expect(harness.kernels[1].requests).toEqual([]);
  });

  it('rejects overlapping execution and cancels when iteration ends early', async () => {
    const harness = (await createHarness());
    const run = harness.session.execute(createRequest());
    expect(() => harness.session.execute(createRequest())).toThrow(
      'Pi execution session already has an active run',
    );
    const iterator = run.events[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: { type: 'session_state_changed' },
    });
    await waitFor(() => harness.kernels.length === 1);
    await iterator.return?.();
    await flush();

    expect(harness.kernels[0].requests).toContainEqual({ type: 'abort', payload: {} });
    expect(harness.kernels[0].shutdown).not.toHaveBeenCalled();
  });

  it('terminates with process-exited and invalidates on subprocess death', async () => {
    const harness = (await createHarness());
    const run = harness.session.execute(createRequest());
    const eventsPromise = collect(run.events);
    await flush();
    harness.kernels[0].emit({ type: 'agent_start' });
    harness.kernels[0].close(new Error('exit code 1'));

    const events = await eventsPromise;
    expect(events.at(-1)).toMatchObject({
      category: 'process-exited',
      message: 'exit code 1',
      type: 'execution_error',
    });
    expect(harness.session.getSnapshot()).toMatchObject({
      invalidation: { reason: 'process-exited' },
      status: 'invalidated',
    });
  });

  it('does not create a fork when Stop lands while an ID-only fork source is looked up', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-fork-source-lookup-'));
    const sourceFile = path.join(root, 'source.jsonl');
    await fs.writeFile(sourceFile, '');
    const stat = fs.stat.bind(fs);
    const lookup = createDeferred();
    const lookupStarted = createDeferred();
    const spy = vi.spyOn(fs, 'stat').mockImplementation((async (...args: Parameters<typeof fs.stat>) => {
      if (String(args[0]) === sourceFile) {
        lookupStarted.resolve();
        await lookup.promise;
      }
      return stat(...args);
    }) as typeof fs.stat);
    const createForkSessionFile = vi.fn(async () => ({
      leafEntryId: 'assistant-1', parentSession: sourceFile, sessionFile: path.join(root, 'new-fork.jsonl'), sessionId: 'new-fork',
    }));
    const rollbackForkSessionFile = vi.fn(async () => undefined);
    const harness = await createHarness(createConfig({
      resumeSeed: { providerState: { forkSource: { resumeAt: 'assistant-1', sessionId: 'source' } } },
    }), undefined, undefined, { createForkSessionFile, rollbackForkSessionFile });
    harness.host.settings.providerConfigs.pi!.environmentVariables = `PI_CODING_AGENT_SESSION_DIR=${root}`;
    try {
      const run = harness.session.execute(createRequest());
      const events = collect(run.events);
      await lookupStarted.promise;

      run.cancel();
      lookup.resolve();
      expect((await events).at(-1)).toMatchObject({ type: 'cancelled' });
      await harness.session.dispose();

      expect(createForkSessionFile).not.toHaveBeenCalled();
      expect(rollbackForkSessionFile).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each(['cancel', 'dispose'] as const)(
    'retains and rolls back a deferred fork creation when %s wins before commit',
    async (teardown) => {
      const createdFork = {
        leafEntryId: 'assistant-1',
        parentSession: '/tmp/source.jsonl',
        sessionFile: '/tmp/new-fork.jsonl',
        sessionId: 'new-fork',
      };
      const creation = createRejectableDeferred<typeof createdFork>();
      const rollback = createDeferred();
      const createForkSessionFile = vi.fn(() => creation.promise);
      const rollbackForkSessionFile = vi.fn(() => rollback.promise);
      const harness = (await createHarness(createConfig({
        resumeSeed: {
          providerState: {
            forkSource: { resumeAt: 'assistant-1', sessionId: 'source' },
            forkSourceSessionFile: '/tmp/source.jsonl',
            futureState: { retained: true },
          },
        },
      }), undefined, undefined, {
        createForkSessionFile,
        rollbackForkSessionFile,
      }));
      const run = harness.session.execute(createRequest());
      const eventsPromise = collect(run.events);
      await waitFor(() => createForkSessionFile.mock.calls.length === 1, 100);

      if (teardown === 'cancel') run.cancel();
      const disposePromise = harness.session.dispose();
      const revisionBeforeCreationSettles = harness.session.getSnapshot().revision;
      let disposeSettled = false;
      void disposePromise.then(() => {
        disposeSettled = true;
      }, () => {
        disposeSettled = true;
      });

      creation.resolve(createdFork);
      await waitFor(() => rollbackForkSessionFile.mock.calls.length === 1, 100);
      await flush();

      expect(disposeSettled).toBe(false);
      expect(harness.kernels).toHaveLength(0);
      expect(harness.session.getSnapshot()).toMatchObject({
        providerState: {
          forkSource: { resumeAt: 'assistant-1', sessionId: 'source' },
          forkSourceSessionFile: '/tmp/source.jsonl',
          futureState: { retained: true },
        },
        revision: revisionBeforeCreationSettles,
      });
      expect(harness.session.getSnapshot().providerStateDeletes).toBeUndefined();
      expect(rollbackForkSessionFile).toHaveBeenCalledWith(createdFork);

      rollback.resolve();
      await disposePromise;
      const events = await eventsPromise;

      expect(rollbackForkSessionFile).toHaveBeenCalledTimes(1);
      expect(events.filter(event => (
        event.type === 'cancelled'
        || event.type === 'execution_error'
        || event.type === 'turn_completed'
      ))).toEqual([expect.objectContaining({ type: 'cancelled' })]);
      expect(harness.session.getSnapshot()).toMatchObject({
        providerState: {
          forkSource: { resumeAt: 'assistant-1', sessionId: 'source' },
          forkSourceSessionFile: '/tmp/source.jsonl',
          futureState: { retained: true },
        },
        status: 'disposed',
      });
    },
  );

  // History shows a pending fork from the store Pi's settings select; its first send must find the same source.
  it.skipIf(onWindows)('materializes a pending fork whose source lives under the sessionDir from vault settings', async () => {
    const vault = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-fork-settings-store-'));
    await fs.mkdir(path.join(vault, '.pi'), { recursive: true });
    await fs.writeFile(path.join(vault, '.pi', 'settings.json'), JSON.stringify({ sessionDir: './vault-sessions' }));
    const sourceFile = path.join(vault, 'vault-sessions', '--vault--', '2026-01-01T00-00-00-000Z_fork-source-only-id.jsonl');
    await fs.mkdir(path.dirname(sourceFile), { recursive: true });
    await fs.writeFile(sourceFile, JSON.stringify({ type: 'session', version: 3, id: 'fork-source-only-id', cwd: vault }));
    const createForkSessionFile = vi.fn(async () => ({
      leafEntryId: 'assistant-1', parentSession: sourceFile, sessionFile: path.join(vault, 'fork.jsonl'), sessionId: 'fork',
    }));
    const harness = (await createHarness(createConfig({
      workingDirectory: vault,
      resumeSeed: { providerState: { forkSource: { resumeAt: 'assistant-1', sessionId: 'fork-source-only-id' } } },
    }), undefined, undefined, { createForkSessionFile }));
    harness.responses.set('get_state', { sessionFile: path.join(vault, 'fork.jsonl'), sessionId: 'fork' });
    try {
      const result = collect(harness.session.execute(createRequest()).events);
      await waitFor(() => harness.kernels.length === 1 && getPromptMessages(harness.kernels[0]).length === 1);
      completeTurn(harness.kernels[0]);
      expect((await result).at(-1)).toMatchObject({ type: 'turn_completed' });
      expect(createForkSessionFile).toHaveBeenCalledWith(sourceFile, 'assistant-1', expect.anything());
    } finally {
      await harness.session.dispose();
      await fs.rm(vault, { force: true, recursive: true });
    }
  });

  it.each(['cancel', 'dispose'] as const)(
    'rolls back exactly once when %s occurs after fork creation but before state commit',
    async (teardown) => {
      const createdFork = {
        leafEntryId: 'assistant-1',
        parentSession: '/tmp/source.jsonl',
        sessionFile: '/tmp/new-fork.jsonl',
        sessionId: 'new-fork',
      };
      const rollback = createDeferred();
      const rollbackForkSessionFile = vi.fn(() => rollback.promise);
      let disposePromise: Promise<void> | undefined;
      const runHolder: { run?: ProviderExecutionRun } = {};
      const harnessHolder: { harness?: Awaited<ReturnType<typeof createHarness>> } = {};
      const createForkSessionFile = vi.fn(async () => {
        await Promise.resolve();
        if (teardown === 'cancel') runHolder.run?.cancel();
        else disposePromise = harnessHolder.harness?.session.dispose();
        return createdFork;
      });
      const harness = (await createHarness(createConfig({
        resumeSeed: {
          providerState: {
            forkSource: { resumeAt: 'assistant-1', sessionId: 'source' },
            forkSourceSessionFile: '/tmp/source.jsonl',
          },
        },
      }), undefined, undefined, {
        createForkSessionFile,
        rollbackForkSessionFile,
      }));
      harnessHolder.harness = harness;
      const run = harness.session.execute(createRequest());
      runHolder.run = run;
      const eventsPromise = collect(run.events);

      await waitFor(() => rollbackForkSessionFile.mock.calls.length === 1, 100);
      disposePromise ??= harness.session.dispose();
      let disposeSettled = false;
      void disposePromise.then(() => {
        disposeSettled = true;
      }, () => {
        disposeSettled = true;
      });
      await flush();

      expect(disposeSettled).toBe(false);
      expect(harness.kernels).toHaveLength(0);
      expect(harness.session.getSnapshot().providerState).toMatchObject({
        forkSource: { resumeAt: 'assistant-1', sessionId: 'source' },
        forkSourceSessionFile: '/tmp/source.jsonl',
      });
      expect(harness.session.getSnapshot().providerStateDeletes).toBeUndefined();

      rollback.resolve();
      await disposePromise;
      await eventsPromise;

      expect(rollbackForkSessionFile).toHaveBeenCalledTimes(1);
      expect(harness.session.getSnapshot().providerState).toMatchObject({
        forkSource: { resumeAt: 'assistant-1', sessionId: 'source' },
        forkSourceSessionFile: '/tmp/source.jsonl',
      });
    },
  );

  it('lets an immediate retry wait for rollback and materialize its own fresh fork target', async () => {
    const firstTarget = {
      leafEntryId: 'assistant-1',
      parentSession: '/tmp/source.jsonl',
      sessionFile: '/tmp/fork-a.jsonl',
      sessionId: 'fork-a',
    };
    const retryTarget = {
      ...firstTarget,
      sessionFile: '/tmp/fork-b.jsonl',
      sessionId: 'fork-b',
    };
    const firstCreation = createRejectableDeferred<typeof firstTarget>();
    const rollback = createDeferred();
    const createForkSessionFile = vi.fn()
      .mockImplementationOnce(() => firstCreation.promise)
      .mockResolvedValueOnce(retryTarget);
    const rollbackForkSessionFile = vi.fn(() => rollback.promise);
    const harness = (await createHarness(createConfig({
      resumeSeed: {
        providerState: {
          forkSource: { resumeAt: 'assistant-1', sessionId: 'source' },
          forkSourceSessionFile: '/tmp/source.jsonl',
        },
      },
    }), undefined, undefined, {
      createForkSessionFile,
      rollbackForkSessionFile,
    }));
    harness.responses.set('get_state', retryTarget);
    const firstRun = harness.session.execute(createRequest({
      input: [{ text: 'A', type: 'text' }],
    }));
    const firstEventsPromise = collect(firstRun.events);
    await waitFor(() => createForkSessionFile.mock.calls.length === 1, 100);

    firstRun.cancel();
    const firstEvents = await firstEventsPromise;
    const retryEventsPromise = collect(harness.session.execute(createRequest({
      input: [{ text: 'B', type: 'text' }],
    })).events);
    let retrySettled = false;
    void retryEventsPromise.then(() => {
      retrySettled = true;
    });
    firstCreation.resolve(firstTarget);
    await waitFor(() => rollbackForkSessionFile.mock.calls.length === 1, 100);
    await flush();

    expect(retrySettled).toBe(false);
    expect(createForkSessionFile).toHaveBeenCalledTimes(1);
    expect(harness.kernels).toHaveLength(0);

    rollback.resolve();
    await waitFor(() => createForkSessionFile.mock.calls.length === 2, 100);
    await waitFor(() => harness.kernels.length === 1, 100);
    await waitFor(() => getPromptMessages(harness.kernels[0]).length === 1);
    harness.kernels[0].emit({ type: 'agent_start' });
    harness.kernels[0].emit({ type: 'agent_end' });
    harness.kernels[0].emit({ type: 'agent_settled' });
    const retryEvents = await retryEventsPromise;

    expect(firstEvents.filter(event => (
      event.type === 'cancelled'
      || event.type === 'execution_error'
      || event.type === 'turn_completed'
    ))).toEqual([expect.objectContaining({ type: 'cancelled' })]);
    expect(retryEvents.at(-1)).toMatchObject({ type: 'turn_completed' });
    expect(createForkSessionFile.mock.calls).toEqual([
      ['/tmp/source.jsonl', 'assistant-1', { targetCwd: '/vault' }],
      ['/tmp/source.jsonl', 'assistant-1', { targetCwd: '/vault' }],
    ]);
    expect(rollbackForkSessionFile).toHaveBeenCalledTimes(1);
    const sessionTargetIndex = harness.kernels[0].launchSpec.args.indexOf('--session') + 1;
    expect(harness.kernels[0].launchSpec.args[sessionTargetIndex]).toBe('/tmp/fork-b.jsonl');
    await harness.session.dispose();
  });

  it('leaves a failed rollback target behind and lets an immediate retry materialize its own fork', async () => {
    const firstTarget = {
      leafEntryId: 'assistant-1',
      parentSession: '/tmp/source.jsonl',
      sessionFile: '/tmp/fork-a.jsonl',
      sessionId: 'fork-a',
    };
    const retryTarget = {
      ...firstTarget,
      sessionFile: '/tmp/fork-b.jsonl',
      sessionId: 'fork-b',
    };
    const firstCreation = createRejectableDeferred<typeof firstTarget>();
    const createForkSessionFile = vi.fn()
      .mockImplementationOnce(() => firstCreation.promise)
      .mockResolvedValueOnce(retryTarget);
    const rollbackForkSessionFile = vi.fn(async () => {
      throw new Error('fork rollback failed');
    });
    const harness = (await createHarness(createConfig({
      resumeSeed: {
        providerState: {
          forkSource: { resumeAt: 'assistant-1', sessionId: 'source' },
          forkSourceSessionFile: '/tmp/source.jsonl',
        },
      },
    }), undefined, undefined, {
      createForkSessionFile,
      rollbackForkSessionFile,
    }));
    harness.responses.set('get_state', retryTarget);
    const firstRun = harness.session.execute(createRequest({
      input: [{ text: 'A', type: 'text' }],
    }));
    const firstEventsPromise = collect(firstRun.events);
    await waitFor(() => createForkSessionFile.mock.calls.length === 1, 100);

    firstRun.cancel();
    const firstEvents = await firstEventsPromise;
    const retryEventsPromise = collect(harness.session.execute(createRequest({
      input: [{ text: 'B', type: 'text' }],
    })).events);
    firstCreation.resolve(firstTarget);
    await waitFor(() => harness.kernels.length === 1, 100);
    await waitFor(() => getPromptMessages(harness.kernels[0]).length === 1);
    harness.kernels[0].emit({ type: 'agent_start' });
    harness.kernels[0].emit({ type: 'agent_end' });
    harness.kernels[0].emit({ type: 'agent_settled' });
    const retryEvents = await retryEventsPromise;

    expect(firstEvents.filter(event => (
      event.type === 'cancelled'
      || event.type === 'execution_error'
      || event.type === 'turn_completed'
    ))).toEqual([expect.objectContaining({ type: 'cancelled' })]);
    expect(retryEvents.at(-1)).toMatchObject({ type: 'turn_completed' });
    expect(rollbackForkSessionFile).toHaveBeenCalledWith(firstTarget);
    expect(createForkSessionFile).toHaveBeenCalledTimes(2);
    const sessionTargetIndex = harness.kernels[0].launchSpec.args.indexOf('--session') + 1;
    expect(harness.kernels[0].launchSpec.args[sessionTargetIndex]).toBe('/tmp/fork-b.jsonl');
    expect(harness.session.getStatus()).toBe('idle');
    await expect(harness.session.dispose()).resolves.toBeUndefined();
  });

  it('retries the preserved fork seed after an ordinary prior creation failure', async () => {
    const retryTarget = {
      leafEntryId: 'assistant-1',
      parentSession: '/tmp/source.jsonl',
      sessionFile: '/tmp/fork-b.jsonl',
      sessionId: 'fork-b',
    };
    const firstCreation = createRejectableDeferred<typeof retryTarget>();
    const createForkSessionFile = vi.fn()
      .mockImplementationOnce(() => firstCreation.promise)
      .mockResolvedValueOnce(retryTarget);
    const rollbackForkSessionFile = vi.fn(async () => undefined);
    const harness = (await createHarness(createConfig({
      resumeSeed: {
        providerState: {
          forkSource: { resumeAt: 'assistant-1', sessionId: 'source' },
          forkSourceSessionFile: '/tmp/source.jsonl',
        },
      },
    }), undefined, undefined, {
      createForkSessionFile,
      rollbackForkSessionFile,
    }));
    harness.responses.set('get_state', retryTarget);
    const firstRun = harness.session.execute(createRequest({
      input: [{ text: 'A', type: 'text' }],
    }));
    const firstEventsPromise = collect(firstRun.events);
    await waitFor(() => createForkSessionFile.mock.calls.length === 1, 100);

    firstRun.cancel();
    await firstEventsPromise;
    const retryEventsPromise = collect(harness.session.execute(createRequest({
      input: [{ text: 'B', type: 'text' }],
    })).events);
    firstCreation.reject(new Error('source read failed before target creation'));
    await flush();

    expect(createForkSessionFile).toHaveBeenCalledTimes(2);
    await waitFor(() => harness.kernels.length === 1, 100);
    await waitFor(() => getPromptMessages(harness.kernels[0]).length === 1);
    harness.kernels[0].emit({ type: 'agent_start' });
    harness.kernels[0].emit({ type: 'agent_end' });
    harness.kernels[0].emit({ type: 'agent_settled' });
    const retryEvents = await retryEventsPromise;

    expect(retryEvents.at(-1)).toMatchObject({ type: 'turn_completed' });
    expect(rollbackForkSessionFile).not.toHaveBeenCalled();
    expect(harness.session.getStatus()).toBe('idle');
    await harness.session.dispose();
  });

  it('keeps cancellation primary and disposes cleanly when rollback fails', async () => {
    const createdFork = {
      leafEntryId: 'assistant-1',
      parentSession: '/tmp/source.jsonl',
      sessionFile: '/tmp/new-fork.jsonl',
      sessionId: 'new-fork',
    };
    let disposePromise: Promise<void> | undefined;
    const harnessHolder: { harness?: Awaited<ReturnType<typeof createHarness>> } = {};
    const rollbackForkSessionFile = vi.fn(async () => {
      throw new Error('fork rollback failed');
    });
    const createForkSessionFile = vi.fn(async () => {
      await Promise.resolve();
      disposePromise = harnessHolder.harness?.session.dispose();
      return createdFork;
    });
    const harness = (await createHarness(createConfig({
      resumeSeed: {
        providerState: {
          forkSource: { resumeAt: 'assistant-1', sessionId: 'source' },
          forkSourceSessionFile: '/tmp/source.jsonl',
        },
      },
    }), undefined, undefined, {
      createForkSessionFile,
      rollbackForkSessionFile,
    }));
    harnessHolder.harness = harness;
    const events = await collect(harness.session.execute(createRequest()).events);

    expect(events.filter(event => (
      event.type === 'cancelled'
      || event.type === 'execution_error'
      || event.type === 'turn_completed'
    ))).toEqual([expect.objectContaining({ type: 'cancelled' })]);
    await expect(disposePromise).resolves.toBeUndefined();
    expect(rollbackForkSessionFile).toHaveBeenCalledTimes(1);
    expect(harness.session.getSnapshot()).toMatchObject({
      providerState: {
        forkSource: { resumeAt: 'assistant-1', sessionId: 'source' },
        forkSourceSessionFile: '/tmp/source.jsonl',
      },
      status: 'disposed',
    });
  });

  it('materializes a file fork before launching Pi', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-execution-fork-'));
    const sourceFile = path.join(tempDir, 'source.jsonl');
    await fs.writeFile(sourceFile, [
      JSON.stringify({ cwd: '/source', id: 'source-session', type: 'session', version: 3 }),
      JSON.stringify({
        id: 'user-1',
        message: { content: 'Question', role: 'user' },
        parentId: null,
        type: 'message',
      }),
      JSON.stringify({
        id: 'assistant-1',
        message: { content: 'Answer', role: 'assistant' },
        parentId: 'user-1',
        type: 'message',
      }),
    ].join('\n'));
    const harness = (await createHarness(createConfig({
      resumeSeed: {
        providerState: {
          forkSource: {
            resumeAt: 'assistant-1',
            sessionId: 'source-session',
          },
          forkSourceSessionFile: sourceFile,
          futureState: { retained: true },
        },
      },
      workingDirectory: tempDir,
    }), kernel => {
      harness.responses.set('get_state', {
        sessionFile: kernel.launchSpec.sessionTarget,
      });
    }));
    const run = harness.session.execute(createRequest());
    const eventsPromise = collect(run.events);
    await waitFor(() => harness.kernels.length === 1);
    const sessionTargetIndex = harness.kernels[0].launchSpec.args.indexOf('--session') + 1;
    const forkFile = harness.kernels[0].launchSpec.args[sessionTargetIndex];
    harness.responses.set('get_state', {
      leafEntryId: 'assistant-1',
      parentSession: sourceFile,
      sessionFile: forkFile,
      sessionId: 'fork-session',
    });
    await waitFor(() => getPromptMessages(harness.kernels[0]).length === 1);
    harness.kernels[0].emit({ type: 'agent_start' });
    harness.kernels[0].emit({ type: 'agent_end' });
    harness.kernels[0].emit({ type: 'agent_settled' });
    await eventsPromise;

    expect(forkFile).not.toBe(sourceFile);
    expect(path.dirname(forkFile)).toBe(tempDir);
    expect(await fs.readFile(forkFile, 'utf8')).toContain(
      `"parentSession":${JSON.stringify(sourceFile)}`,
    );
    const snapshot = harness.session.getSnapshot();
    expect(snapshot.providerState).toMatchObject({
      futureState: { retained: true },
      sessionFile: forkFile,
    });
    expect(snapshot.providerState).not.toHaveProperty('forkSource');
    expect(snapshot.providerState).not.toHaveProperty('forkSourceSessionFile');
    expect(snapshot.providerStateDeletes).toEqual([
      'forkSource',
      'forkSourceSessionFile',
    ]);

    const continuedRun = harness.session.execute(createRequest({
      input: [{ text: 'Continue after fork', type: 'text' }],
    }));
    const continuedEventsPromise = collect(continuedRun.events);
    await waitFor(() => getPromptMessages(harness.kernels[0]).length === 2);
    harness.kernels[0].emit({ type: 'agent_start' });
    harness.kernels[0].emit({ type: 'agent_end' });
    harness.kernels[0].emit({ type: 'agent_settled' });
    await continuedEventsPromise;
    expect(harness.kernels).toHaveLength(1);
    expect(harness.session.getSnapshot().providerStateDeletes).toEqual([
      'forkSource',
      'forkSourceSessionFile',
    ]);
    await fs.rm(tempDir, { force: true, recursive: true });
  });

  it('cancels extension UI when no renderer is available to an auxiliary session', async () => {
    const harness = (await createHarness(createConfig({
      lifecycle: 'ephemeral',
      nativePersistence: 'disabled-if-supported',
    })));
    const run = harness.session.execute(createRequest());
    const eventsPromise = collect(run.events);
    await flush();
    harness.kernels[0].emit({
      id: 'extension-1',
      method: 'select',
      type: 'extension_ui_request',
    });
    harness.kernels[0].emit({ type: 'agent_end' });
    harness.kernels[0].emit({ type: 'agent_settled' });
    await eventsPromise;

    expect(harness.kernels[0].sent).toContainEqual({
      cancelled: true,
      id: 'extension-1',
      type: 'extension_ui_response',
    });
  });

  it('does not rebuild continuity after disposal by a forced transition', async () => {
    const harness = (await createHarness(createConfig({
      lifecycle: 'ephemeral',
      nativePersistence: 'disabled-if-supported',
    })));
    await harness.session.dispose();

    expect(() => harness.session.execute(createRequest())).toThrow(
      'Pi execution session is disposed',
    );
    expect(harness.kernels).toHaveLength(0);
  });

  describe('extension-initiated turns', () => {
    const peepsResult = {
      content: '[Peeps automated result — run-1 — answer]\nChild answer',
      customType: 'peeps-result',
      details: { runId: 'run-1', status: 'answer' },
      display: true,
      role: 'custom',
    };

    async function startIdleSession(harness: Awaited<ReturnType<typeof createHarness>>) {
      const run = harness.session.execute(createRequest());
      const requested = collect(run.events);
      await waitFor(() => harness.kernels[0]?.requests.some(request => request.type === 'prompt') ?? false);
      completeTurn(harness.kernels[0]);
      await requested;
      const events: ProviderSessionEvent[] = [];
      harness.session.onEvent(event => events.push(event));
      return { events, kernel: harness.kernels[0] };
    }

    function emitWake(kernel: FakeKernel): void {
      kernel.emit({ type: 'entry_appended' });
      kernel.emit({ type: 'agent_start' });
      kernel.emit({ type: 'turn_start' });
      kernel.emit({ message: peepsResult, type: 'message_start' });
      kernel.emit({ message: peepsResult, type: 'message_end' });
      kernel.emit({ message: { role: 'assistant' }, type: 'message_start' });
      kernel.emit({ assistantMessageEvent: { delta: 'Parent reply', type: 'text_delta' }, type: 'message_update' });
    }

    function backgroundEvents(events: ProviderSessionEvent[]) {
      return events.filter(event => event.scope.kind === 'background');
    }

    it('surfaces an idle extension-triggered run as one background turn and follows its native leaf', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-background-'));
      const sessionFile = path.join(dir, 'session.jsonl');
      const lines = [
        { type: 'session', id: 'pi-session-1' },
        { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'Hello Pi' } },
        { type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: 'Hi', stopReason: 'stop' } },
      ];
      await fs.writeFile(sessionFile, lines.map(line => JSON.stringify(line)).join('\n'));
      const harness = (await createHarness());
      harness.responses.set('get_state', { sessionFile, sessionId: 'pi-session-1' });
      try {
        const { events, kernel } = await startIdleSession(harness);
        expect(harness.session.getSnapshot().providerState?.leafEntryId).toBe('a1');

        emitWake(kernel);
        kernel.emit({ toolCall: { arguments: { path: 'note.md' }, id: 'tool-bg', name: 'read' }, type: 'tool_execution_start' });
        kernel.emit({ id: 'tool-bg', result: { content: 'note' }, type: 'tool_execution_end' });
        expect(harness.session.getStatus()).toBe('executing');
        await fs.appendFile(sessionFile, `\n${[
          { type: 'custom_message', id: 'c1', parentId: 'a1', customType: 'peeps-result', display: true, content: 'Child answer' },
          { type: 'message', id: 'a2', parentId: 'c1', message: { role: 'assistant', content: 'Parent reply', stopReason: 'stop' } },
        ].map(line => JSON.stringify(line)).join('\n')}`);
        kernel.emit({ messages: [], type: 'agent_end' });
        kernel.emit({ type: 'entry_appended' });
        kernel.emit({ type: 'agent_settled' });
        await waitFor(() => events.some(event => event.type === 'background_turn_completed'));

        const background = backgroundEvents(events);
        expect(background.map(event => event.type)).toEqual([
          'background_turn_started',
          'session_state_changed',
          'task_notification',
          'assistant_message_started',
          'text_delta',
          'tool_started',
          'tool_completed',
          'usage_updated',
          'session_state_changed',
          'background_turn_completed',
        ]);
        expect(background).toContainEqual(expect.objectContaining({ content: 'Child answer', type: 'task_notification' }));
        expect(background).toContainEqual(expect.objectContaining({ text: 'Parent reply', type: 'text_delta' }));
        expect(background.at(-1)).toMatchObject({ reason: 'completed', providerSessionId: 'pi-session-1' });
        expect(new Set(background.map(event => event.scope.kind === 'background' && event.scope.turnId)).size).toBe(1);
        expect(background.map(event => event.scope.sequence)).toEqual(background.map((_, index) => index + 1));
        // Reload follows the persisted leaf; a stale leaf would truncate the background turn.
        expect(harness.session.getSnapshot()).toMatchObject({ providerState: { leafEntryId: 'a2' }, status: 'idle' });
      } finally {
        await harness.session.dispose();
        await fs.rm(dir, { force: true, recursive: true });
      }
    });

    it('settles a pre-1.0 extension-triggered run on its final agent_end', async () => {
      const harness = (await createHarness());
      harness.responses.set('prompt', {});
      const run = harness.session.execute(createRequest());
      const requested = collect(run.events);
      await waitFor(() => harness.kernels[0]?.requests.some(request => request.type === 'prompt') ?? false);
      harness.kernels[0].emit({ type: 'agent_start' });
      harness.kernels[0].emit({ type: 'agent_end', willRetry: false });
      await requested;
      const events: ProviderSessionEvent[] = [];
      harness.session.onEvent(event => events.push(event));

      emitWake(harness.kernels[0]);
      harness.kernels[0].emit({ type: 'agent_end', willRetry: true });
      harness.kernels[0].emit({ type: 'agent_start' });
      await flush();
      expect(events.some(event => event.type === 'background_turn_completed')).toBe(false);
      harness.kernels[0].emit({ type: 'agent_end', willRetry: false });
      await waitFor(() => events.some(event => event.type === 'background_turn_completed'));
      expect(backgroundEvents(events).filter(event => event.type === 'background_turn_started')).toHaveLength(1);
      expect(harness.session.getStatus()).toBe('idle');
      await harness.session.dispose();
    });

    it('keeps a requested turn open when an extension run ends before its prompt is dispatched', async () => {
      const modelConfigured = createDeferred();
      let modelRequested = false;
      const harness = (await createHarness(createConfig(), undefined, async <T>(type: string) => {
        if (type === 'set_model') {
          modelRequested = true;
          await modelConfigured.promise;
        }
        return harness.responses.get(type) as T;
      }));
      try {
        const events: ProviderSessionEvent[] = [];
        harness.session.onEvent(event => events.push(event));
        const requested = collect(harness.session.execute(createRequest()).events);
        await waitFor(() => modelRequested);
        // A session-start extension run finishes while preflight still holds the user's prompt.
        emitWake(harness.kernels[0]);
        harness.kernels[0].emit({ type: 'agent_end' });
        harness.kernels[0].emit({ type: 'agent_settled' });
        await waitFor(() => events.some(event => event.type === 'background_turn_completed'));
        modelConfigured.resolve();
        await waitFor(() => getPromptMessages(harness.kernels[0]).length === 1);

        const kernel = harness.kernels[0];
        kernel.emit({ type: 'agent_start' });
        kernel.emit({ message: { role: 'assistant' }, type: 'message_start' });
        kernel.emit({ assistantMessageEvent: { delta: 'Requested reply', type: 'text_delta' }, type: 'message_update' });
        kernel.emit({ type: 'agent_end' });
        kernel.emit({ type: 'agent_settled' });
        const requestedEvents = await requested;

        expect(requestedEvents).toContainEqual(expect.objectContaining({ text: 'Requested reply', type: 'text_delta' }));
        expect(requestedEvents).not.toContainEqual(expect.objectContaining({ text: 'Parent reply', type: 'text_delta' }));
        expect(backgroundEvents(events)).toContainEqual(expect.objectContaining({ text: 'Parent reply', type: 'text_delta' }));
      } finally {
        modelConfigured.resolve();
        await harness.session.dispose();
      }
    });

    it('renders a custom message steered into a requested run in that run', async () => {
      const harness = (await createHarness());
      const run = harness.session.execute(createRequest());
      const eventsPromise = collect(run.events);
      await waitFor(() => harness.kernels[0]?.requests.some(request => request.type === 'prompt') ?? false);
      const kernel = harness.kernels[0];
      kernel.emit({ type: 'agent_start' });
      kernel.emit({ message: { role: 'assistant' }, type: 'message_start' });
      kernel.emit({ assistantMessageEvent: { delta: 'Waiting', type: 'text_delta' }, type: 'message_update' });
      // Mid-work: the response called a tool, so the result belongs to it.
      kernel.emit({ message: { role: 'assistant', stopReason: 'toolUse' }, type: 'message_end' });
      kernel.emit({ message: peepsResult, type: 'message_start' });
      kernel.emit({ message: peepsResult, type: 'message_end' });
      kernel.emit({ message: { ...peepsResult, content: 'Context only', display: false }, type: 'message_start' });
      kernel.emit({ assistantMessageEvent: { delta: 'Folded in', type: 'text_delta' }, type: 'message_update' });
      kernel.emit({ type: 'agent_end' });
      kernel.emit({ type: 'agent_settled' });

      const events = await eventsPromise;
      const output = events.filter(event => ['task_notification', 'text_delta'].includes(event.type));
      expect(output).toEqual([
        expect.objectContaining({ text: 'Waiting', type: 'text_delta' }),
        expect.objectContaining({ content: 'Child answer', type: 'task_notification' }),
        expect.objectContaining({ text: 'Folded in', type: 'text_delta' }),
      ]);
      expect(events.at(-1)?.type).toBe('turn_completed');
      await harness.session.dispose();
    });

    it('ends a requested turn at its answer when a result steered after it continues the native run', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-split-'));
      const sessionFile = path.join(dir, 'session.jsonl');
      const answeredAt = testTime({ minutes: -2 });
      const repliedAt = testTime({ minutes: -1 });
      await fs.writeFile(sessionFile, [
        { type: 'session', id: 'pi-session-1' },
        { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'Hello Pi' } },
        { type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: 'Answer', stopReason: 'stop', timestamp: answeredAt } },
        { type: 'custom_message', id: 'c1', parentId: 'a1', customType: 'peeps-result', display: true, content: peepsResult.content },
        { type: 'message', id: 'a2', parentId: 'c1', message: { role: 'assistant', content: 'Reply', stopReason: 'stop', timestamp: repliedAt } },
      ].map(line => JSON.stringify(line)).join('\n'));
      const harness = (await createHarness());
      harness.responses.set('get_state', { sessionFile, sessionId: 'pi-session-1' });
      const sessionEvents: ProviderSessionEvent[] = [];
      harness.session.onEvent(event => sessionEvents.push(event));
      try {
        const run = harness.session.execute(createRequest());
        const eventsPromise = collect(run.events);
        await waitFor(() => harness.kernels[0]?.requests.some(request => request.type === 'prompt') ?? false);
        const kernel = harness.kernels[0];
        kernel.emit({ type: 'agent_start' });
        kernel.emit({ message: { role: 'assistant' }, type: 'message_start' });
        kernel.emit({ assistantMessageEvent: { delta: 'Answer', type: 'text_delta' }, type: 'message_update' });
        kernel.emit({ message: { role: 'assistant', stopReason: 'stop', timestamp: answeredAt }, type: 'message_end' });
        // Pi drains steered messages after the final answer and continues the same native run.
        kernel.emit({ message: peepsResult, type: 'message_start' });
        kernel.emit({ message: peepsResult, type: 'message_end' });
        kernel.emit({ message: { role: 'assistant' }, type: 'message_start' });
        kernel.emit({ assistantMessageEvent: { delta: 'Reply', type: 'text_delta' }, type: 'message_update' });
        const requested = await eventsPromise;

        expect(requested.flatMap(event => event.type === 'text_delta' ? [event.text] : [])).toEqual(['Answer']);
        expect(requested.some(event => event.type === 'task_notification')).toBe(false);
        expect(requested.at(-1)).toMatchObject({
          nativeAssistantId: 'a1',
          nativeCheckpointId: 'a1',
          type: 'turn_completed',
        });
        expect(harness.session.getStatus()).toBe('executing');

        kernel.emit({ message: { role: 'assistant', stopReason: 'stop', timestamp: repliedAt }, type: 'message_end' });
        kernel.emit({ type: 'agent_end' });
        kernel.emit({ type: 'agent_settled' });
        await waitFor(() => sessionEvents.some(event => event.type === 'background_turn_completed'));
        const background = backgroundEvents(sessionEvents);
        expect(background.filter(event => ['task_notification', 'text_delta'].includes(event.type))).toEqual([
          expect.objectContaining({ content: 'Child answer', type: 'task_notification' }),
          expect.objectContaining({ text: 'Reply', type: 'text_delta' }),
        ]);
        expect(background.at(-1)).toMatchObject({ nativeAssistantId: 'a2', reason: 'completed' });
        expect(harness.session.getSnapshot()).toMatchObject({ providerState: { leafEntryId: 'a2' }, status: 'idle' });
      } finally {
        await harness.session.dispose();
        await fs.rm(dir, { force: true, recursive: true });
      }
    });

    it('checkpoints a background turn that ended on tool results at its last result', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-background-tools-'));
      const sessionFile = path.join(dir, 'session.jsonl');
      await fs.writeFile(sessionFile, [
        { type: 'session', id: 'pi-session-1' },
        { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'Hello Pi' } },
        { type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: 'Hi', stopReason: 'stop' } },
      ].map(line => JSON.stringify(line)).join('\n'));
      const harness = (await createHarness());
      harness.responses.set('get_state', { sessionFile, sessionId: 'pi-session-1' });
      try {
        const { events, kernel } = await startIdleSession(harness);
        emitWake(kernel);
        kernel.emit({ toolCall: { arguments: { path: 'note.md' }, id: 'tool-bg', name: 'read' }, type: 'tool_execution_start' });
        kernel.emit({ id: 'tool-bg', result: { content: 'note' }, type: 'tool_execution_end' });
        // A terminating tool batch ends the run without another assistant message.
        await fs.appendFile(sessionFile, `\n${[
          { type: 'custom_message', id: 'c1', parentId: 'a1', customType: 'peeps-result', display: true, content: 'Child answer' },
          { type: 'message', id: 'a2', parentId: 'c1', message: { role: 'assistant', stopReason: 'toolUse', content: [
            { type: 'toolCall', id: 'tool-bg', name: 'read', arguments: { path: 'note.md' } },
          ] } },
          // Extensions record state between a call and its result; the reply still ends at its last result.
          { type: 'custom', id: 'k1', parentId: 'a2', customType: 'peeps/run', data: {} },
          { type: 'usage', id: 'w1', parentId: 'k1', kind: 'cache-warm', provider: 'anthropic', model: 'claude-sonnet-4', usage: {} },
          { type: 'message', id: 'r1', parentId: 'w1', message: { role: 'toolResult', toolCallId: 'tool-bg', content: 'note' } },
        ].map(line => JSON.stringify(line)).join('\n')}`);
        kernel.emit({ messages: [], type: 'agent_end' });
        kernel.emit({ type: 'entry_appended' });
        kernel.emit({ type: 'agent_settled' });
        await waitFor(() => events.some(event => event.type === 'background_turn_completed'));

        expect(backgroundEvents(events).at(-1)).toMatchObject({ nativeAssistantId: 'r1', reason: 'completed' });
        expect(harness.session.getSnapshot()).toMatchObject({ providerState: { leafEntryId: 'r1' }, status: 'idle' });
      } finally {
        await harness.session.dispose();
        await fs.rm(dir, { force: true, recursive: true });
      }
    });

    it('starts a new background turn for each result that follows an answered background response', async () => {
      const harness = (await createHarness());
      const { events, kernel } = await startIdleSession(harness);
      emitWake(kernel);
      kernel.emit({ message: { role: 'assistant', stopReason: 'stop' }, type: 'message_end' });
      kernel.emit({ message: { ...peepsResult, content: 'Second result' }, type: 'message_start' });
      kernel.emit({ message: { role: 'assistant' }, type: 'message_start' });
      kernel.emit({ assistantMessageEvent: { delta: 'Second reply', type: 'text_delta' }, type: 'message_update' });
      kernel.emit({ message: { role: 'assistant', stopReason: 'stop' }, type: 'message_end' });
      kernel.emit({ type: 'agent_end' });
      kernel.emit({ type: 'agent_settled' });
      await waitFor(() => events.filter(event => event.type === 'background_turn_completed').length === 2);

      const turns = new Map<string, string[]>();
      for (const event of backgroundEvents(events)) {
        if (event.scope.kind !== 'background') continue;
        const output = event.type === 'task_notification' ? event.content : event.type === 'text_delta' ? event.text : null;
        if (output) turns.set(event.scope.turnId, [...turns.get(event.scope.turnId) ?? [], output]);
      }
      expect([...turns.values()]).toEqual([
        ['Child answer', 'Parent reply'],
        ['Second result', 'Second reply'],
      ]);
      expect(harness.session.getStatus()).toBe('idle');
      await harness.session.dispose();
    });

    it('answers an extension dialog that arrives while no run is requested', async () => {
      const harness = (await createHarness());
      const { kernel } = await startIdleSession(harness);
      kernel.emit({ id: 'dialog-1', method: 'confirm', type: 'extension_ui_request' });
      expect(kernel.sent).toContainEqual({ cancelled: true, id: 'dialog-1', type: 'extension_ui_response' });
      expect(kernel.emitExtensionRequest({ id: 'dialog-2', method: 'select', type: 'extension_ui_request' })).toBe(false);
      await harness.session.dispose();
    });

    it('hands a prompt sent during a background turn to its requested run at the native user boundary', async () => {
      const harness = (await createHarness());
      const { events, kernel } = await startIdleSession(harness);
      emitWake(kernel);

      harness.responses.set('prompt', { disposition: 'queued' });
      const run = harness.session.execute(createRequest({ input: [{ text: 'Follow up', type: 'text' }] }));
      const requestedPromise = collect(run.events);
      await waitFor(() => kernel.requests.filter(request => request.type === 'prompt').length === 2);
      // Pi rejects unqueued prompts while an extension run streams.
      expect(kernel.requests.filter(request => request.type === 'prompt').at(-1)?.payload).toMatchObject({
        message: 'Follow up',
        streamingBehavior: 'followUp',
      });
      kernel.emit({ assistantMessageEvent: { delta: ' continues', type: 'text_delta' }, type: 'message_update' });
      kernel.emit({ message: { content: 'Follow up', role: 'user' }, type: 'message_start' });
      await waitFor(() => events.some(event => event.type === 'background_turn_completed'));
      kernel.emit({ assistantMessageEvent: { delta: 'Requested answer', type: 'text_delta' }, type: 'message_update' });
      kernel.emit({ type: 'agent_end' });
      kernel.emit({ type: 'agent_settled' });
      const requested = await requestedPromise;

      const backgroundText = backgroundEvents(events).flatMap(event => event.type === 'text_delta' ? [event.text] : []);
      const requestedText = requested.flatMap(event => event.type === 'text_delta' ? [event.text] : []);
      expect(backgroundText).toEqual(['Parent reply', ' continues']);
      expect(requestedText).toEqual(['Requested answer']);
      expect(requested.at(-1)?.type).toBe('turn_completed');
      expect(harness.session.getStatus()).toBe('idle');
      await harness.session.dispose();
    });

    it('stops a prompt Pi queued behind a background turn in place once Pi delivers it', async () => {
      const harness = (await createHarness());
      const { events, kernel } = await startIdleSession(harness);
      emitWake(kernel);
      harness.responses.set('prompt', { disposition: 'queued' });
      const run = harness.session.execute(createRequest({ input: [{ text: 'Follow up', type: 'text' }] }));
      const requestedPromise = collect(run.events);
      await waitFor(() => kernel.requests.filter(request => request.type === 'prompt').length === 2);
      kernel.emit({ message: { content: 'Follow up', role: 'user' }, type: 'message_start' });
      await waitFor(() => events.some(event => event.type === 'background_turn_completed'));
      kernel.emit({ assistantMessageEvent: { delta: 'Requested answer', type: 'text_delta' }, type: 'message_update' });

      run.cancel();

      expect((await requestedPromise).at(-1)?.type).toBe('cancelled');
      // Delivered, the prompt is Pi's running turn: abort stops it and keeps extension work such as Peeps children.
      await waitFor(() => kernel.requests.some(request => request.type === 'abort'));
      expect(kernel.shutdown).not.toHaveBeenCalled();
      await harness.session.dispose();
    });

    it('stops a queued prompt in place once Pi delivers it with no background turn open', async () => {
      const harness = (await createHarness());
      const { kernel } = await startIdleSession(harness);
      harness.responses.set('prompt', { disposition: 'queued' });
      const run = harness.session.execute(createRequest({ input: [{ text: 'Follow up', type: 'text' }] }));
      const requestedPromise = collect(run.events);
      await waitFor(() => kernel.requests.filter(request => request.type === 'prompt').length === 2);
      // Pi delivers the queued prompt at its user boundary, straight to the requested run.
      kernel.emit({ type: 'agent_start' });
      kernel.emit({ message: { content: 'Follow up', role: 'user' }, type: 'message_start' });
      kernel.emit({ assistantMessageEvent: { delta: 'Requested answer', type: 'text_delta' }, type: 'message_update' });

      run.cancel();

      expect((await requestedPromise).at(-1)?.type).toBe('cancelled');
      await waitFor(() => kernel.requests.some(request => request.type === 'abort'));
      expect(kernel.shutdown).not.toHaveBeenCalled();
      await harness.session.dispose();
    });

    it('aborts a background turn on Stop and completes it as interrupted when Pi settles without restarting Pi', async () => {
      const harness = (await createHarness());
      const { events, kernel } = await startIdleSession(harness);
      emitWake(kernel);

      harness.session.cancel();
      expect(kernel.sent).toContainEqual({ type: 'abort' });
      expect(harness.session.getStatus()).toBe('cancelling');
      // Pi persists the stopped reply as `stopReason: aborted`, which history replays as interrupted.
      kernel.emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'aborted', errorMessage: 'Operation aborted' } });
      kernel.emit({ type: 'agent_end' });
      kernel.emit({ type: 'agent_settled' });
      await waitFor(() => events.some(event => event.type === 'background_turn_completed'));

      expect(backgroundEvents(events).at(-1)).toMatchObject({ reason: 'interrupted', type: 'background_turn_completed' });
      expect(harness.session.getStatus()).toBe('idle');
      expect(kernel.shutdown).not.toHaveBeenCalled();
      await harness.session.dispose();
    });

    // A call streamed in a background reply that failed or was aborted never runs, so its tool still completes.
    // An abort is an interruption, so its text stays hidden.
    it.each([
      ['error', '529 overloaded', '529 overloaded'], ['aborted', 'Operation aborted', ''],
    ])('fails a streamed call of a background reply that ended with %s', async (stopReason, errorMessage, content) => {
      const harness = (await createHarness());
      const { events, kernel } = await startIdleSession(harness);
      emitWake(kernel);
      kernel.emit({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 1, id: 'call-1', toolName: 'read' } });
      kernel.emit({ message: { role: 'assistant', stopReason, errorMessage }, type: 'message_end' });
      kernel.emit({ type: 'agent_end' });
      kernel.emit({ type: 'agent_settled' });
      await waitFor(() => events.some(event => event.type === 'background_turn_completed'));

      expect(backgroundEvents(events).filter(event => event.type === 'tool_started' || event.type === 'tool_completed')).toEqual([
        expect.objectContaining({ toolCallId: 'call-1', type: 'tool_started' }),
        expect.objectContaining({ content, isError: true, toolCallId: 'call-1', type: 'tool_completed' }),
      ]);
      await harness.session.dispose();
    });

    // Pi 1.1+ marks a run an extension aborted; before that, agent_settled carries no flag.
    it.each([[true, 'interrupted'], [false, 'completed'], [undefined, 'completed']] as const)(
      'completes a background run pi settles with aborted: %s as %s',
      async (aborted, reason) => {
        const harness = (await createHarness());
        const { events, kernel } = await startIdleSession(harness);
        emitWake(kernel);

        kernel.emit({ type: 'agent_end' });
        kernel.emit({ type: 'agent_settled', ...(aborted === undefined ? {} : { aborted }) });
        await waitFor(() => events.some(event => event.type === 'background_turn_completed'));

        expect(backgroundEvents(events).at(-1)).toMatchObject({ reason, type: 'background_turn_completed' });
        expect(kernel.sent).not.toContainEqual({ type: 'abort' });
        await harness.session.dispose();
      },
    );

    it.each([
      ['process exit', 'invalidated', 'session_error'],
      ['dispose', 'disposed', 'session_state_changed'],
    ] as const)('completes an open background turn on %s', async (teardown, status, lastEvent) => {
      const harness = (await createHarness());
      const { events, kernel } = await startIdleSession(harness);
      emitWake(kernel);

      if (teardown === 'dispose') await harness.session.dispose();
      else kernel.close(new Error('exit code 1'));

      const background = backgroundEvents(events);
      expect(background.at(-1)).toMatchObject({ reason: 'provider-ended', type: 'background_turn_completed' });
      expect(background).toContainEqual(expect.objectContaining({ text: 'Parent reply', type: 'text_delta' }));
      expect(harness.session.getStatus()).toBe(status);
      expect(events.at(-1)).toMatchObject({ scope: { kind: 'session' }, type: lastEvent });
      await harness.session.dispose();
    });
  });
});

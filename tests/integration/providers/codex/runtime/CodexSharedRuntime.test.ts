// @test-ci {"native":true}
import { EventEmitter, once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';

import { collect } from '@test/helpers/async';
import { TEST_CODEX_CATALOG, TEST_CODEX_MODEL } from '@test/helpers/codexModels';
import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { answerApproval } from '@test/helpers/features/chat/approvalDecisionOptions';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { type CodexNativeRequest, type CodexNativeTestProcess as FakeProcess,CodexRuntimeHarness } from '@test/helpers/providers/codex/CodexRuntimeHarness';
import { unconfiguredSessionTools } from '@test/helpers/sessionToolPort';
import { testClock } from '@test/helpers/testClock';
import { WSLProcessFixture } from '@test/helpers/WSLProcessFixture';
import spawn from 'cross-spawn';

import type { ProviderExecutionRequest, ProviderInteractionPort, ProviderSessionConfig, ProviderSessionToolPort, ProviderToolPolicy } from '@/core/execution';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import { createCodexWorkspaceServices } from '@/providers/codex/app/CodexWorkspaceServices';
import { CodexCommandCatalog } from '@/providers/codex/commands/CodexCommandCatalog';
import { CodexExecutionBackend } from '@/providers/codex/execution/CodexExecutionBackend';
import { CodexAppServerRuntime } from '@/providers/codex/runtime/CodexAppServerRuntime';
import { CodexModelDiscoveryService } from '@/providers/codex/runtime/CodexModelDiscoveryService';
import { CodexThreadScope } from '@/providers/codex/runtime/CodexThreadScope';
import { updateCodexProviderSettings } from '@/providers/codex/settings';
import { CodexSkillListingService } from '@/providers/codex/skills/CodexSkillListingService';

/** The backend resolves its runtime per session; tests pin one instance. */
const fixedRuntime = (runtime: CodexAppServerRuntime) => (): CodexAppServerRuntime => runtime;
const scoped = (host: ProviderHost): ProviderRuntimeHost => host.getRuntimeHost('codex');
const createBackend = (host: ProviderHost, runtime: CodexAppServerRuntime): CodexExecutionBackend => new CodexExecutionBackend(
  scoped(host),
  fixedRuntime(runtime),
);

const mockNative = new CodexRuntimeHarness();

vi.mock('cross-spawn', () => ({ default: vi.fn(() => mockNative.createProcess()) }));



describe('Codex shared runtime', () => {
  const runtimes: CodexAppServerRuntime[] = [];
  let plugin: ProviderHost;
  function createRuntime(warn = vi.fn()): CodexAppServerRuntime {
    const runtime = new CodexAppServerRuntime(scoped(plugin), warn);
    runtimes.push(runtime);
    return runtime;
  }
  beforeEach(async () => {
    mockNative.reset();
    plugin = (await createProviderHostFixture({ vault: sharedVault, overrides: { getResolvedProviderCliPath: async () => '/native/codex' }, settings: { providerConfigs: { codex: { enabled: true, discoveredModels: TEST_CODEX_CATALOG } } } })).host;
  });
  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map(runtime => runtime.dispose()));
  });

  const waitForRequest = mockNative.waitForRequest.bind(mockNative);

  it('shares skill and model discovery and waits for plugin readiness only for skills', async () => {
    const runtime = createRuntime();
    const skills = new CodexSkillListingService(runtime);
    const models = new CodexModelDiscoveryService(scoped(plugin), runtime);
    const listing = skills.listSkills();
    try {
      await models.discoverModels();
      expect(mockNative.processes).toHaveLength(1);
      const process = mockNative.processes[0];
      expect(process.requests.filter(request => request.method === 'skills/list')).toHaveLength(0);
      process.completeReconcile();
      await expect(listing).resolves.toEqual([expect.objectContaining({ name: 'remote-skill' })]);
      await models.discoverModels();
      await skills.listSkills({ forceReload: true });
      expect(mockNative.processes).toHaveLength(1);
      expect(process.requests.filter(request => request.method === 'plugin/reconcile')).toHaveLength(2);
      expect(process.isAlive()).toBe(true);
    } finally {
      mockNative.processes.forEach(process => process.completeReconcile());
      await listing;
      await skills.dispose();
      await runtime.dispose();
      mockNative.processes.forEach(process => process.exit());
    }
  });

  it('projects native skills into read-only commands after plugin readiness', async () => {
    const skills = new CodexSkillListingService(createRuntime());
    const catalog = new CodexCommandCatalog(skills);
    mockNative.requestOverride = (process, rpc) => {
      if (rpc.method !== 'skills/list') return false;
      process.respond(rpc.id, { data: [{ cwd: '/vault', skills: [
        { name: 'home-skill', path: '/home/user/.agents/skills/home-skill/SKILL.md', scope: 'user', enabled: true },
        { name: 'shared-skill', path: '/vault/.agents/skills/shared-skill/SKILL.md', scope: 'repo', enabled: true },
        { name: 'legacy-skill', path: '/vault/.codex/skills/legacy-skill/SKILL.md', scope: 'repo', enabled: true },
        { name: 'scope:qualified-name', path: '/vault/.agents/skills/qualified-name/SKILL.md', scope: 'repo', enabled: true },
        { name: 'disabled-skill', path: '/vault/.agents/skills/disabled-skill/SKILL.md', scope: 'repo', enabled: false },
      ] }] });
      return true;
    };
    const listing = catalog.listDropdownEntries({});
    const process = await waitForRequest('plugin/reconcile');
    expect(process.requests.filter(rpc => rpc.method === 'skills/list')).toHaveLength(0);
    process.completeReconcile();
    try {
      const entries = await listing;
      expect(entries.map(entry => entry.name)).toEqual([
        'legacy-skill', 'scope:qualified-name', 'shared-skill', 'home-skill',
      ]);
      for (const entry of entries) {
        expect(entry).toMatchObject({
          scope: entry.name === 'home-skill' ? 'user' : 'vault',
          displayPrefix: '$', insertPrefix: '$',
        });
      }
      expect(process.requests.filter(rpc => rpc.method === 'thread/start')).toHaveLength(0);
    } finally {
      await skills.dispose();
    }
  });

  it('leaves built-in commands to the shared picker when native skills are empty', async () => {
    mockNative.autoReconcile = true;
    mockNative.requestOverride = (process, rpc) => {
      if (rpc.method !== 'skills/list') return false;
      process.respond(rpc.id, { data: [{ cwd: '/vault', skills: [] }] });
      return true;
    };
    const skills = new CodexSkillListingService(createRuntime());
    const catalog = new CodexCommandCatalog(skills);
    try {
      await expect(catalog.listDropdownEntries({})).resolves.toEqual([]);
      await expect(catalog.listDropdownEntries({})).resolves.toEqual([]);
    } finally {
      await skills.dispose();
    }
  });

  it('aborts one skill caller without cancelling shared startup or another caller', async () => {
    const runtime = createRuntime();
    const skills = new CodexSkillListingService(runtime);
    const abort = new AbortController();
    const catalog = new CodexCommandCatalog(skills);
    const cancelled = catalog.listDropdownEntries({ signal: abort.signal });
    const surviving = skills.listSkills();
    const process = await waitForRequest('plugin/reconcile');
    abort.abort(new Error('Caller cancelled'));
    await expect(cancelled).rejects.toThrow('Caller cancelled');
    expect(process.isAlive()).toBe(true);
    process.completeReconcile();
    await expect(surviving).resolves.toEqual([expect.objectContaining({ name: 'remote-skill' })]);
    expect(mockNative.processes).toHaveLength(1);
    await skills.dispose();
    expect(process.isAlive()).toBe(true);
  });

  it('keeps skill lookups live across native notifications and process death', async () => {
    const runtime = createRuntime();
    const skills = new CodexSkillListingService(runtime);
    const first = skills.listSkills();
    const process = await waitForRequest('plugin/reconcile');
    process.completeReconcile();
    await first;
    await skills.listSkills();
    expect(process.requests.filter(request => request.method === 'skills/list')).toHaveLength(2);
    process.notify('skills/changed');
    await skills.listSkills();
    expect(process.requests.filter(request => request.method === 'skills/list')).toHaveLength(3);
    process.exit();
    expect(mockNative.processes).toHaveLength(1);
    const restarted = skills.listSkills();
    const replacement = await waitForRequest('plugin/reconcile', 1);
    replacement.completeReconcile();
    await expect(restarted).resolves.toEqual([expect.objectContaining({ name: 'remote-skill' })]);
    await skills.dispose();
  });

  it('reuses the WSL server without probing shell state on acquisition', async () => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    Object.defineProperty(plugin, 'workingDirectory', { value: 'C:\\vault', configurable: true });
    updateCodexProviderSettings(plugin.settings, { installationMethod: 'wsl', wslDistroOverride: 'Ubuntu' });
    vi.mocked(spawn).mockClear().mockImplementationOnce(() => mockNative.createProcess({ platformFamily: 'unix', platformOs: 'linux' }));
    const runtime = createRuntime();
    try {
      const first = await runtime.acquire({ readiness: 'initialized' });
      const second = await runtime.acquire({ readiness: 'initialized' });
      expect(second.connection.fingerprint === first.connection.fingerprint).toBe(true);
      expect(second.connection).toBe(first.connection);
      expect(mockNative.processes).toHaveLength(1);
      expect(spawn).toHaveBeenCalledTimes(1);
      await first.release();
      await second.release();
    } finally {
      await runtime.dispose();
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });

  it('drains the old fingerprint while new consumers use its replacement', async () => {
    const runtime = createRuntime();
    const old = await runtime.acquire({ readiness: 'initialized' });
    plugin.settings.providerConfigs.codex!.environmentVariables = 'KEY=second';
    const replacement = await runtime.acquire({ readiness: 'initialized' });
    expect(mockNative.processes).toHaveLength(2);
    expect(old.connection.isRetired()).toBe(true);
    expect(old.connection.isAlive()).toBe(true);
    expect(replacement.connection.isAlive()).toBe(true);
    await old.release();
    expect(old.connection.isAlive()).toBe(false);
    await replacement.release();
    expect(replacement.connection.isAlive()).toBe(true);
  });

  it.each(['unsupported', 'partial'])('warns once and allows skills after %s reconciliation', async failure => {
    const warn = vi.fn();
    const runtime = createRuntime(warn);
    const skills = new CodexSkillListingService(runtime);
    const listing = skills.listSkills();
    const process = await waitForRequest('plugin/reconcile');
    const request = process.requests.find(request => request.method === 'plugin/reconcile')!;
    if (failure === 'unsupported') {
      process.stdout.write(`${JSON.stringify({ id: request.id, error: { code: -32601, message: 'Method not found' } })}\n`);
    } else {
      process.respond(request.id, { failedRemotePluginIds: ['failed-plugin'] });
    }
    await expect(listing).resolves.toEqual([]);
    await skills.listSkills({ forceReload: true });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(process.requests.filter(request => request.method === 'plugin/reconcile')).toHaveLength(2);
    expect(process.isAlive()).toBe(true);
    await skills.dispose();
  });

  it('rejects plugin waiters on disposal and never restarts a disposed runtime', async () => {
    const runtime = createRuntime();
    const pending = runtime.acquire();
    await waitForRequest('plugin/reconcile');
    await Promise.all([expect(pending).rejects.toThrow('closed'), runtime.dispose()]);
    await expect(runtime.acquire()).rejects.toThrow('disposed');
    expect(mockNative.processes).toHaveLength(1);
    expect(mockNative.processes[0].isAlive()).toBe(false);
  });

  const config: ProviderSessionConfig = {
    lifecycle: 'persistent', nativePersistence: 'enabled', workingDirectory: '/vault',
    interactionPort: { requestApproval: vi.fn(), askUserQuestion: vi.fn(), dismissInteraction: vi.fn() },
  };
  const request: ProviderExecutionRequest = {
    input: [{ type: 'text', text: 'hello' }],
    configuration: { model: TEST_CODEX_MODEL, permissionMode: 'yolo', systemInstructions: { kind: 'explicit', purpose: 'title', instructions: 'Be concise.' } },
    toolPolicy: { kind: 'provider-default' }, signal: new AbortController().signal,
  };
  function complete(process: FakeProcess, threadId: string): void {
    process.notify('turn/completed', { threadId, turn: { id: process.turns.get(threadId)?.id ?? `turn-${threadId}`, status: 'completed', items: [] } });
  }

  async function sessionToolCall(process: FakeProcess, threadId: string, tool = 'claudian_list_destinations', args: unknown = {}, turnId = process.turns.get(threadId)!.id) {
    const id = `session-call-${process.requests.length}`;
    return process.requestFromServer(id, 'item/tool/call', {
      threadId, turnId, callId: id, namespace: 'claudian_sessions', tool, arguments: args,
    });
  }

  /** The `mcp_servers` entry a thread request attaches for session tools. */
  function sessionToolServer(call: CodexNativeRequest | undefined) {
    return call?.params.config?.mcp_servers?.claudian_sessions;
  }

  /** Calls the attached MCP server as Codex does, naming the calling thread and turn in the metadata. */
  async function mcpToolCall(process: FakeProcess, threadId: string, tool = 'claudian_list_destinations', args: unknown = {}, turnId: string | null = process.turns.get(threadId)!.id) {
    const server = sessionToolServer([...process.requests].reverse().find(call => sessionToolServer(call)))!;
    const response = await fetch(server.url!, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...server.http_headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: tool, arguments: args, ...(turnId ? { _meta: { 'x-codex-turn-metadata': { thread_id: threadId, turn_id: turnId } } } : {}),
      } }),
    });
    if (response.status !== 200) return { status: response.status };
    const { result } = await response.json() as { result: { isError: boolean } };
    return { result: { success: !result.isError } };
  }
  const transports = { mcp: mcpToolCall, dynamic: sessionToolCall };

  // Codex starts a turn without the tools of a server that needs more than about a second to connect.
  describe('session tool relay in WSL', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      vi.stubEnv('SystemRoot', 'C:\\Windows');
      Object.defineProperty(plugin, 'workingDirectory', { value: 'C:\\vault', configurable: true });
      updateCodexProviderSettings(plugin.settings, { installationMethod: 'wsl', wslDistroOverride: 'Ubuntu' });
      const relay = new WSLProcessFixture();
      vi.mocked(spawn).mockImplementation((command, args, options) => args?.some(arg => arg.includes('powershell.exe'))
        ? relay.spawn(command, args, options)
        : mockNative.createProcess({ platformFamily: 'unix', platformOs: 'linux' }));
      mockNative.autoReconcile = true;
    });
    afterEach(() => {
      Object.defineProperty(process, 'platform', platform);
      vi.unstubAllEnvs();
      vi.mocked(spawn).mockImplementation(() => mockNative.createProcess());
    });

    async function expectNoTurn(native: FakeProcess) {
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(native.requests.filter(call => call.method === 'turn/start')).toHaveLength(0);
    }

    /** Runs a first turn up to its loaded thread, whose relay is still starting. */
    async function loadThread() {
      const session = createBackend(plugin, createRuntime()).createSession({ ...config, workingDirectory: 'C:\\vault', sessionTools: unconfiguredSessionTools });
      const run = session.execute(request);
      const output = collect(run.events);
      const native = await waitForRequest('thread/start');
      const report = (name: string, status: string) => native.notify('mcpServer/startupStatus/updated', { threadId: 'thread-1', name, status });
      report('claudian_sessions', 'starting');
      report('user_server', 'ready');
      await expectNoTurn(native);
      return { session, run, output, native, report };
    }

    it.each(['ready', 'failed'])('holds the first turn until the relay is %s', async status => {
      const { session, output, native, report } = await loadThread();
      report('claudian_sessions', status);
      await waitForRequest('turn/start');
      complete(native, 'thread-1');
      await output;
      // The loaded thread keeps its server, so later turns start at once.
      const second = collect(session.execute(request).events);
      await waitForRequest('turn/start', 0, 2);
      complete(native, 'thread-1');
      expect((await second).at(-1)).toMatchObject({ type: 'turn_completed' });
      await session.dispose();
    });

    it('lets the user cancel while the relay starts, and holds the retry on the same thread', async () => {
      const { session, run, output, native, report } = await loadThread();
      run.cancel();
      expect((await output).at(-1)).toMatchObject({ type: 'cancelled' });
      const retry = collect(session.execute(request).events);
      await expectNoTurn(native);
      report('claudian_sessions', 'ready');
      await waitForRequest('turn/start');
      complete(native, 'thread-1');
      expect((await retry).at(-1)).toMatchObject({ type: 'turn_completed' });
      expect(native.requests.filter(call => ['thread/start', 'thread/resume'].includes(call.method))).toHaveLength(1);
      await session.dispose();
    });

    // Codex 0.180 declares the tools it already listed and starts the relay once the turn needs it.
    it('reloads a thread without waiting once the relay has been ready', async () => {
      const { session, output, native, report } = await loadThread();
      report('claudian_sessions', 'ready');
      await waitForRequest('turn/start');
      complete(native, 'thread-1');
      await output;
      const reloaded = collect(session.execute({ ...request, configuration: {
        ...request.configuration, systemInstructions: { kind: 'explicit', purpose: 'title', instructions: 'Be thorough.' },
      } }).events);
      await waitForRequest('thread/resume');
      await waitForRequest('turn/start', 0, 2);
      complete(native, 'thread-1');
      expect((await reloaded).at(-1)).toMatchObject({ type: 'turn_completed' });
      await session.dispose();
    });
  });

  it('attaches the session tool server to a new thread and answers only its own turn', async () => {
    mockNative.autoReconcile = true;
    const port = { ...unconfiguredSessionTools, list: vi.fn(async () => ({ sessions: [] })) };
    const session = createBackend(plugin, createRuntime()).createSession({ ...config, sessionTools: port });
    const output = collect(session.execute(request).events);
    const process = await waitForRequest('turn/start');
    const started = process.requests.find(call => call.method === 'thread/start')!;
    expect(started.params.dynamicTools?.map(spec => spec.namespace)).toEqual(['codex_app']);
    expect(started.params.config).toMatchObject({ 'features.multi_agent_v2.multi_agent_mode_hint_text': '' });
    // A subagent shares its parent's server, and a call without an identity has no owner.
    expect(await mcpToolCall(process, 'child-thread', undefined, {}, 'child-turn')).toEqual({ result: { success: false } });
    expect(await mcpToolCall(process, 'thread-1', undefined, {}, null)).toEqual({ result: { success: false } });
    expect(port.list).not.toHaveBeenCalled();
    expect(await mcpToolCall(process, 'thread-1')).toEqual({ result: { success: true } });
    expect(port.list).toHaveBeenCalledTimes(1);
    complete(process, 'thread-1');
    await output;
    // The marker belongs to threads that carry their own session tool specs.
    expect(session.getSnapshot().providerState).not.toHaveProperty('sessionToolVersion');
    await session.dispose();
    expect(await mcpToolCall(process, 'thread-1')).toEqual({ status: 404 });
  });

  it.each([
    ['codex/0.142.0', false],
    ['codex/0.143.0', true],
    ['unknown', false],
  ] as const)('keeps the session server and only sends a supported delegation hint to %s', async (userAgent, supported) => {
    mockNative.autoReconcile = true;
    mockNative.requestOverride = (process, rpc) => {
      if (rpc.method !== 'initialize') return false;
      process.respond(rpc.id, { userAgent, codexHome: '/home/test/.codex', platformFamily: 'unix', platformOs: 'macos' });
      return true;
    };
    const session = createBackend(plugin, createRuntime()).createSession({ ...config, sessionTools: unconfiguredSessionTools });
    const output = collect(session.execute(request).events);
    const process = await waitForRequest('turn/start');
    const started = process.requests.find(call => call.method === 'thread/start')!;
    expect(sessionToolServer(started)).toBeDefined();
    expect(Object.hasOwn(started.params.config ?? {}, 'features.multi_agent_v2.multi_agent_mode_hint_text')).toBe(supported);
    complete(process, 'thread-1');
    await output;
    await session.dispose();
  });

  it('attaches no session tools to a new thread without a port', async () => {
    mockNative.autoReconcile = true;
    const session = createBackend(plugin, createRuntime()).createSession(config);
    const output = collect(session.execute(request).events);
    const process = await waitForRequest('turn/start');
    const started = process.requests.find(call => call.method === 'thread/start')!;
    expect(started.params.dynamicTools?.map(spec => spec.namespace)).toEqual(['codex_app']);
    expect(sessionToolServer(started)).toBeUndefined();
    expect(started.params).not.toHaveProperty(['config', 'features.multi_agent_v2.multi_agent_mode_hint_text']);
    expect(await sessionToolCall(process, 'thread-1')).toMatchObject({ result: { success: false } });
    complete(process, 'thread-1');
    await output;
    await session.dispose();
  });

  it.each([undefined, 1])('attaches the session tool server on resume unless the thread has its own specs (version %s)', async sessionToolVersion => {
    mockNative.autoReconcile = true;
    const session = createBackend(plugin, createRuntime()).createSession({ ...config,
      sessionTools: { ...unconfiguredSessionTools, list: async () => ({ sessions: [] }) },
      resumeSeed: { providerSessionId: 'existing', providerState: { threadId: 'existing', sessionToolVersion } },
    });
    const output = collect(session.execute(request).events);
    const process = await waitForRequest('turn/start');
    const resumed = process.requests.find(call => call.method === 'thread/resume')!;
    expect(resumed.params.config).toMatchObject({ 'features.multi_agent_v2.multi_agent_mode_hint_text': '' });
    expect(resumed.params).not.toHaveProperty('dynamicTools');
    expect(resumed.params.baseInstructions).not.toContain('claudian_send_message');
    // Codex would offer both sets: the specs saved with the thread and the server's tools.
    expect(sessionToolServer(resumed) !== undefined).toBe(sessionToolVersion === undefined);
    expect(session.getSnapshot().providerState?.sessionToolVersion).toBe(sessionToolVersion);
    complete(process, 'existing');
    await output;
    await session.dispose();
  });

  it.each<ProviderToolPolicy>([
    { kind: 'read-only' }, { kind: 'passive' },
  ])('denies session calls under $kind on fresh and resumed tool-bearing threads', async toolPolicy => {
    mockNative.autoReconcile = true;
    const port = { ...unconfiguredSessionTools, list: vi.fn(async () => ({ sessions: [] })) };
    const backend = createBackend(plugin, createRuntime());
    for (const resume of [false, true]) {
      const session = backend.createSession({ ...config, sessionTools: port, ...(resume ? {
        resumeSeed: { providerSessionId: 'persisted', providerState: { threadId: 'persisted', sessionToolVersion: 1 } },
      } : {}) });
      const output = collect(session.execute({ ...request, toolPolicy }).events);
      const process = await waitForRequest(resume ? 'thread/resume' : 'turn/start');
      const threadId = resume ? 'persisted' : 'thread-1';
      await waitForRequest('turn/start', 0, 1, rpc => rpc.params.threadId === threadId);
      expect(process.requests.filter(call => sessionToolServer(call))).toEqual([]);
      const load = process.requests.find(call => call.method === (resume ? 'thread/resume' : 'thread/start'))!;
      expect(load.params).not.toHaveProperty(['config', 'features.multi_agent_v2.multi_agent_mode_hint_text']);
      expect(await sessionToolCall(process, threadId)).toMatchObject({ result: { success: false } });
      expect(port.list).not.toHaveBeenCalled();
      complete(process, threadId);
      await output;
      await session.dispose();
    }
  });

  it('applies the policy of the turn that calls the attached server', async () => {
    mockNative.autoReconcile = true;
    const port = { ...unconfiguredSessionTools, list: vi.fn(async () => ({ sessions: [] })) };
    const session = createBackend(plugin, createRuntime()).createSession({ ...config, sessionTools: port });
    const output = collect(session.execute(request).events);
    const process = await waitForRequest('turn/start');
    complete(process, 'thread-1');
    await output;
    const restricted = collect(session.execute({ ...request, toolPolicy: { kind: 'read-only' } }).events);
    await waitForRequest('turn/start', 0, 2);
    expect(await mcpToolCall(process, 'thread-1')).toEqual({ result: { success: false } });
    expect(port.list).not.toHaveBeenCalled();
    complete(process, 'thread-1');
    await restricted;
    await session.dispose();
  });

  it.each([
    { persistence: 'persistent', sessionToolVersion: undefined }, { persistence: 'ephemeral', sessionToolVersion: undefined },
    { persistence: 'persistent', sessionToolVersion: 1 }, { persistence: 'ephemeral', sessionToolVersion: 1 },
  ] as const)('attaches the session tool server to a $persistence fork of a version $sessionToolVersion thread', async ({ persistence, sessionToolVersion }) => {
    mockNative.autoReconcile = true;
    mockNative.requestOverride = (process, call) => {
      if (call.method !== 'thread/fork' && call.method !== 'thread/resume') return false;
      process.subscriptions.set('fork-child', 'subscribed');
      process.respond(call.id, { thread: { id: 'fork-child', path: '/tmp/fork-child.jsonl', turns: [{ id: 'checkpoint', items: [] }] } });
      return true;
    };
    const port = { ...unconfiguredSessionTools, list: vi.fn(async () => ({ sessions: [] })) };
    const session = createBackend(plugin, createRuntime()).createSession({ ...config, sessionTools: port,
      ...(persistence === 'ephemeral' ? { nativePersistence: 'disabled-if-supported' as const } : {}),
      resumeSeed: { providerState: { forkSource: { sessionId: 'source', resumeAt: 'checkpoint' }, sessionToolVersion } },
    });
    const output = collect(session.execute(request).events);
    const process = await waitForRequest('turn/start');
    const loads = process.requests.filter(call => /^thread\/(?:fork|unsubscribe|resume)$/.test(call.method));
    // Codex keeps the configuration of a subscribed thread, so the child is released before its resume configures it.
    expect(loads.map(call => call.method)).toEqual(persistence === 'ephemeral'
      ? ['thread/fork'] : ['thread/fork', 'thread/unsubscribe', 'thread/resume']);
    expect(loads.at(-1)?.params.config).toMatchObject({ 'features.multi_agent_v2.multi_agent_mode_hint_text': '' });
    expect(sessionToolServer(loads.at(-1)) !== undefined).toBe(sessionToolVersion === undefined);
    complete(process, 'fork-child');
    await output;
    await session.dispose();
  });

  it('returns an error result for inherited session specs on an unported fork', async () => {
    mockNative.autoReconcile = true;
    mockNative.requestOverride = (process, call) => {
      if (call.method !== 'thread/fork') return false;
      process.respond(call.id, { thread: { id: 'fork-child', turns: [] } });
      return true;
    };
    const session = createBackend(plugin, createRuntime()).createSession({ ...config,
      nativePersistence: 'disabled-if-supported',
      resumeSeed: { providerState: { forkSource: { sessionId: 'source', resumeAt: 'checkpoint' }, sessionToolVersion: 1 } },
    });
    const output = collect(session.execute(request).events);
    const process = await waitForRequest('turn/start');
    expect(await sessionToolCall(process, 'fork-child')).toMatchObject({ result: { success: false, contentItems: [{ type: 'inputText', text: expect.stringContaining('main chat') }] } });
    complete(process, 'fork-child');
    await output;
    await session.dispose();
  });

  it.each((['interrupt', 'settlement', 'release'] as const).flatMap(stop => (['mcp', 'dynamic'] as const).map(transport => [transport, stop] as const)))('revokes a deferred %s send on %s before port admission', async (transport, stop) => {
    mockNative.autoReconcile = true;
    let signal: AbortSignal | undefined;
    let finishCreation!: () => void;
    const creation = new Promise<void>(resolve => { finishCreation = resolve; });
    let enter!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const admitted: string[] = [];
    const port: ProviderSessionToolPort = { ...unconfiguredSessionTools, list: async () => ({ sessions: [] }), create: async (args, runSignal) => {
      signal = runSignal;
      enter();
      await creation;
      runSignal.throwIfAborted();
      admitted.push(args.text);
      return { sessionId: 'recipient', title: 'Review', provider: 'codex', status: 'started' };
    } };
    const session = createBackend(plugin, createRuntime()).createSession({ ...config, sessionTools: port });
    const run = session.execute(request);
    const output = collect(run.events);
    const process = await waitForRequest('turn/start');
    const response = transports[transport](process, 'thread-1', 'claudian_send_message', { text: 'hello' });
    await entered;
    expect(signal).toBeDefined();
    if (stop === 'interrupt') run.cancel();
    else if (stop === 'settlement') complete(process, 'thread-1');
    else await session.dispose();
    await output;
    expect(signal?.aborted).toBe(true);
    finishCreation();
    // Releasing the session also revokes its MCP route, which ends the held request.
    expect(await response).toMatchObject(transport === 'mcp' && stop === 'release' ? { status: 410 } : { result: { success: false } });
    expect(admitted).toEqual([]);
    await session.dispose();
  });

  it.each([
    ['mcp', { result: { success: false } }], ['dynamic', { error: { code: expect.any(Number) } }],
  ] as const)('keeps an admitted recipient independent and rejects old %s calls during the next run', async (transport, refusal) => {
    const call = transports[transport];
    mockNative.autoReconcile = true;
    const admitted: string[] = [];
    let signal: AbortSignal | undefined;
    const port: ProviderSessionToolPort = { ...unconfiguredSessionTools, list: vi.fn(async () => ({ sessions: [] })), create: async (args, runSignal) => {
      signal = runSignal;
      admitted.push(args.text);
      return { sessionId: 'recipient', title: 'Review', provider: 'codex', status: 'started' };
    } };
    const session = createBackend(plugin, createRuntime()).createSession({ ...config, sessionTools: port });
    const run = session.execute(request);
    const output = collect(run.events);
    const process = await waitForRequest('turn/start');
    const oldTurn = process.turns.get('thread-1')!.id;
    expect(await call(process, 'thread-1', 'claudian_send_message', { text: 'hello' })).toMatchObject({ result: { success: true } });
    run.cancel();
    await output;
    expect(signal?.aborted).toBe(true);
    expect(admitted).toEqual(['hello']);
    const nextOutput = collect(session.execute(request).events);
    await waitForRequest('turn/start', 0, 2);
    expect(await call(process, 'thread-1', 'claudian_list_destinations', {}, oldTurn)).toMatchObject(refusal);
    expect(port.list).not.toHaveBeenCalled();
    expect(await call(process, 'thread-1')).toMatchObject({ result: { success: true } });
    complete(process, 'thread-1');
    await nextOutput;
    await session.dispose();
  });

  it.each(['recovered completion', 'terminal error', 'exhausted recovery'])('rejects old calls after %s while the next start is unacknowledged', async terminal => {
    vi.useFakeTimers();
    mockNative.autoReconcile = true;
    const port = { ...unconfiguredSessionTools, list: vi.fn(async () => ({ sessions: [] })) };
    const session = createBackend(plugin, createRuntime()).createSession({ ...config, sessionTools: port });
    try {
      const output = collect(session.execute(request).events);
      const process = await waitForRequest('turn/start');
      const oldTurn = process.turns.get('thread-1')!;
      if (terminal === 'terminal error') {
        process.notify('error', { threadId: 'thread-1', turnId: oldTurn.id, error: { message: 'Fatal error' }, willRetry: false });
      } else {
        // No completion notification: recovery either finds the terminal turn or exhausts its retries.
        oldTurn.status = terminal === 'recovered completion' ? 'completed' : 'inProgress';
        process.notify('thread/status/changed', { threadId: 'thread-1', status: { type: 'idle' } });
      }
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await output).at(-1)).toMatchObject({ type: terminal === 'recovered completion' ? 'turn_completed' : 'execution_error' });
      let heldStart: number | undefined;
      mockNative.requestOverride = (_process, call) => {
        if (call.method !== 'turn/start') return false;
        heldStart = call.id;
        return true;
      };
      const nextRun = session.execute(request);
      const nextOutput = collect(nextRun.events);
      await waitForRequest('turn/start', 0, 2);
      expect(heldStart).toBeDefined();
      const response = await sessionToolCall(process, 'thread-1', 'claudian_list_destinations', {}, oldTurn.id);
      const nextTurn = { id: 'next-turn', status: 'inProgress', items: [] };
      process.turns.set('thread-1', nextTurn);
      process.respond(heldStart!, { turn: nextTurn });
      nextRun.cancel();
      await nextOutput;
      expect(response).toMatchObject({ error: expect.anything() });
      expect(port.list).not.toHaveBeenCalled();
    } finally {
      await session.dispose();
      vi.useRealTimers();
    }
  });

  it('rejects an old native call after the thread is reattached to a new session', async () => {
    mockNative.autoReconcile = true;
    const port = { ...unconfiguredSessionTools, list: vi.fn(async () => ({ sessions: [] })) };
    const backend = createBackend(plugin, createRuntime());
    const first = backend.createSession({ ...config, sessionTools: port });
    const output = collect(first.execute(request).events);
    const process = await waitForRequest('turn/start');
    const oldTurnId = process.turns.get('thread-1')!.id;
    complete(process, 'thread-1');
    await output;
    await first.dispose();
    let heldStart: number | undefined;
    mockNative.requestOverride = (_process, call) => {
      if (call.method !== 'turn/start') return false;
      heldStart = call.id;
      return true;
    };
    const reopened = backend.createSession({ ...config, sessionTools: port,
      resumeSeed: { providerSessionId: 'thread-1', providerState: { threadId: 'thread-1', sessionToolVersion: 1 } },
    });
    const nextRun = reopened.execute(request);
    const nextOutput = collect(nextRun.events);
    await waitForRequest('turn/start', 0, 2);
    expect(heldStart).toBeDefined();
    const response = await sessionToolCall(process, 'thread-1', 'claudian_list_destinations', {}, oldTurnId);
    process.respond(heldStart!, { turn: { id: 'next-turn', status: 'inProgress', items: [] } });
    nextRun.cancel();
    await nextOutput;
    await reopened.dispose();
    expect(response).toMatchObject({ error: expect.anything() });
    expect(port.list).not.toHaveBeenCalled();
  });

  it.each([false, true])('retains native cleanup after retiring a requested turn (start acknowledged: %s)', async acknowledged => {
    mockNative.autoReconcile = true;
    const lease = await createRuntime().acquire();
    const scope = lease.connection.createThreadScope({ notification: vi.fn(), rootTurnStarted: vi.fn(), serverRequest: vi.fn(), stop: vi.fn(), workChanged: vi.fn() });
    await scope.open('thread/start', {});
    let heldStart: number | undefined;
    mockNative.requestOverride = (_process, call) => {
      if (acknowledged || call.method !== 'turn/start') return false;
      heldStart = call.id;
      return true;
    };
    const starting = scope.startTurn('turn/start', { threadId: 'thread-1', input: [] });
    const process = await waitForRequest('turn/start');
    if (acknowledged) await starting;
    // A native server request can identify the run before the start response does.
    scope.releaseTurn('thread-1', 'turn-thread-1');
    expect(scope.hasWork).toBe(true);
    await expect(scope.serverRequest('stale', 'item/tool/call', { threadId: 'thread-1', turnId: 'turn-thread-1' })).rejects.toThrow('Stale');
    process.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-thread-1', status: 'failed', items: [] } });
    if (!acknowledged) process.respond(heldStart!, { turn: { id: 'turn-thread-1', status: 'inProgress', items: [] } });
    await starting;
    expect(scope.hasWork).toBe(false);
    await scope.detach();
    await lease.release();
  });

  it('applies verbosity changes and restores defaults while resuming the same conversation', async () => {
    mockNative.autoReconcile = true;
    const host = plugin;
    const runtime = new CodexAppServerRuntime(scoped(host), vi.fn());
    runtimes.push(runtime);
    const session = createBackend(host, runtime).createSession(config);
    try {
      for (const [index, responseVerbosity] of (['high', 'low', 'default'] as const).entries()) {
        updateCodexProviderSettings(host.settings, { responseVerbosity });
        const output = collect(session.execute(request).events);
        const process = await waitForRequest('turn/start', index);
        const args = vi.mocked(spawn).mock.calls.at(-1)![1];
        expect(args).toEqual([
          'app-server', '--listen', 'stdio://',
          ...(responseVerbosity === 'default' ? [] : ['-c', `model_verbosity="${responseVerbosity}"`]),
        ]);
        expect(process.requests.filter(r => r.method === 'thread/resume').map(r => r.params.threadId))
          .toEqual(index === 0 ? [] : ['thread-1']);
        expect(process.requests.filter(r => r.method === 'thread/start')).toHaveLength(index === 0 ? 1 : 0);
        complete(process, 'thread-1');
        expect((await output).at(-1)?.type).toBe('turn_completed');
      }
      expect(mockNative.processes).toHaveLength(3);
    } finally {
      await session.dispose();
    }
  });

  it('releases a completed ephemeral thread and lets its retired server drain', async () => {
    mockNative.autoReconcile = true;
    const runtime = createRuntime();
    const session = createBackend(plugin, runtime).createSession({ ...config, nativePersistence: 'disabled-if-supported' });
    const output = collect(session.execute(request).events);
    const process = await waitForRequest('turn/start');
    complete(process, 'thread-1');
    await output;
    await session.dispose();
    expect(process.requests.filter(r => r.method === 'thread/unsubscribe').map(r => r.params.threadId)).toContain('thread-1');
    plugin.settings.providerConfigs.codex!.environmentVariables = 'KEY=replacement';
    const next = await runtime.acquire();
    expect(process.isAlive()).toBe(false);
    await next.release();
  });

  it('stops late native work through global status after closing and unsubscribing its chat', async () => {
    mockNative.autoReconcile = true;
    const backend = createBackend(plugin, createRuntime());
    const first = backend.createSession(config);
    const second = backend.createSession(config);
    const firstOutput = collect(first.execute(request).events);
    const secondOutput = collect(second.execute(request).events);
    const process = await waitForRequest('turn/start');
    await waitForRequest('turn/start', 0, 2);
    complete(process, 'thread-1');
    await firstOutput;
    await first.dispose();
    expect(process.subscriptions.get('thread-1')).toBe('unsubscribed');
    let wokeAgain = false;
    mockNative.requestOverride = (native, rpc) => {
      if (rpc.method !== 'turn/interrupt' || rpc.params.threadId !== 'thread-1' || wokeAgain) return false;
      wokeAgain = true;
      native.notify('thread/status/changed', { threadId: 'thread-1', status: { type: 'idle' } });
      native.notify('turn/started', { threadId: 'thread-1', turn: { id: 'second-mail', status: 'inProgress', items: [] } });
      native.notify('thread/status/changed', { threadId: 'thread-1', status: { type: 'active', activeFlags: [] } });
      native.respond(rpc.id, {});
      return true;
    };
    // Native turn events are subscription-scoped. Status remains broadcast.
    process.notify('turn/started', { threadId: 'thread-1', turn: { id: 'late-mail', status: 'inProgress', items: [] } });
    process.notify('thread/status/changed', { threadId: 'thread-1', status: { type: 'active', activeFlags: [] } });
    await waitForRequest('turn/interrupt', 0, 2, rpc => rpc.params.threadId === 'thread-1');
    expect(process.requests.filter(r => r.method === 'turn/interrupt').map(r => r.params.threadId)).toContain('thread-1');
    expect(process.turns.get('thread-1')?.status).toBe('interrupted');
    // No parent item event survives unsubscribe. A grandchild can become visible
    // while discovery of its parent is still awaiting metadata.
    process.parents.set('late-child', 'thread-1');
    process.parents.set('late-grandchild', 'late-child');
    process.parents.set('other-child', 'thread-2');
    let childRead: number | undefined;
    mockNative.requestOverride = (_native, rpc) => {
      if (rpc.method !== 'thread/read' || rpc.params.threadId !== 'late-child') return false;
      childRead = rpc.id;
      return true;
    };
    for (const threadId of ['late-grandchild', 'late-child', 'other-child']) {
      process.notify('turn/started', { threadId, turn: { id: `turn-${threadId}`, status: 'inProgress', items: [] } });
      process.notify('thread/status/changed', { threadId, status: { type: 'active', activeFlags: [] } });
    }
    await waitForRequest('thread/read', 0, 1, rpc => rpc.params.threadId === 'late-child');
    expect(childRead).toBeDefined();
    mockNative.requestOverride = null;
    process.respond(childRead!, { thread: { id: 'late-child', parentThreadId: 'thread-1', status: { type: 'active' }, turns: [] } });
    await waitForRequest('turn/interrupt', 0, 1, rpc => rpc.params.threadId === 'late-child');
    await waitForRequest('turn/interrupt', 0, 1, rpc => rpc.params.threadId === 'late-grandchild');
    expect(process.turns.get('late-child')?.status).toBe('interrupted');
    expect(process.turns.get('late-grandchild')?.status).toBe('interrupted');
    expect(process.turns.get('other-child')?.status).toBe('inProgress');
    expect(process.requests.filter(r => r.method === 'turn/interrupt').map(r => r.params.threadId)).not.toContain('thread-2');
    complete(process, 'thread-2');
    expect((await secondOutput).at(-1)?.type).toBe('turn_completed');
    expect(process.isAlive()).toBe(true);
    await second.dispose();
  });

  it('keeps copied fork history separate from the source chat’s child ownership', async () => {
    mockNative.autoReconcile = true;
    const runtime = createRuntime();
    const lease = await runtime.acquire();
    const observer = () => ({ notification: vi.fn(), rootTurnStarted: vi.fn(), serverRequest: vi.fn(), stop: vi.fn(), workChanged: vi.fn() });
    const source = lease.connection.createThreadScope(observer());
    const fork = lease.connection.createThreadScope(observer());
    const process = mockNative.processes[0];
    await source.open('thread/start', {});
    process.parents.set('source-child', 'thread-1');
    process.notify('turn/started', { threadId: 'source-child', turn: { id: 'child-turn', status: 'inProgress', items: [] } });
    process.notify('item/completed', { threadId: 'thread-1', turnId: 'source-turn', item: { type: 'subAgentActivity', id: 'spawn', kind: 'started', agentThreadId: 'source-child', agentPath: '/root/worker' } });
    await waitForRequest('thread/read', 0, 1, rpc => rpc.params.threadId === 'source-child');
    const copiedHistory = [{ id: 'old-turn', status: 'completed', items: [{ type: 'subAgentActivity', id: 'old-spawn', kind: 'started', agentThreadId: 'source-child', agentPath: '/root/worker' }] }];
    mockNative.requestOverride = (native, rpc) => {
      if (rpc.method !== 'thread/fork' && rpc.method !== 'thread/resume') return false;
      native.respond(rpc.id, { thread: { id: 'fork-root', turns: copiedHistory, status: { type: 'idle' } } });
      return true;
    };
    await expect(fork.open('thread/fork', { threadId: 'thread-1' })).resolves.toMatchObject({ thread: { id: 'fork-root' } });
    await expect(fork.open('thread/resume', { threadId: 'fork-root' })).resolves.toMatchObject({ thread: { id: 'fork-root' } });
    await fork.detach();
    expect(process.requests.filter(r => r.method === 'turn/interrupt').map(r => r.params.threadId)).not.toContain('source-child');
    await source.stop();
    expect(process.turns.get('source-child')?.status).toBe('interrupted');
    await source.detach();
    await lease.release();
  });

  it('transfers idle descendants when a closed chat is reopened before native unloading', async () => {
    mockNative.autoReconcile = true;
    const lease = await createRuntime().acquire();
    const changed = new EventEmitter();
    const observer = () => ({ notification: vi.fn(), rootTurnStarted: vi.fn(), serverRequest: vi.fn(), stop: vi.fn(), workChanged: () => { changed.emit('work'); } });
    const original = lease.connection.createThreadScope(observer());
    const reopened = lease.connection.createThreadScope(observer());
    const process = mockNative.processes[0];
    await original.open('thread/start', {});
    process.parents.set('existing-child', 'thread-1');
    process.notify('item/completed', { threadId: 'thread-1', turnId: 'old-turn', item: { type: 'subAgentActivity', id: 'spawn', kind: 'started', agentThreadId: 'existing-child', agentPath: '/root/worker' } });
    await waitForRequest('thread/read', 0, 1, rpc => rpc.params.threadId === 'existing-child');
    while (original.hasBackgroundWork) await once(changed, 'work');
    await original.detach();
    await reopened.open('thread/resume', { threadId: 'thread-1' });
    process.notify('turn/started', { threadId: 'existing-child', turn: { id: 'requested-child-turn', status: 'inProgress', items: [] } });
    process.notify('thread/status/changed', { threadId: 'existing-child', status: { type: 'active' } });
    while (!reopened.hasBackgroundWork) await once(changed, 'work');
    expect(process.turns.get('existing-child')?.status).toBe('inProgress');
    expect(reopened.hasBackgroundWork).toBe(true);
    await reopened.stop();
    expect(process.turns.get('existing-child')?.status).toBe('interrupted');
    await reopened.detach();
    await lease.release();
  });

  it('asks for a retry when a chat is reopened while its closed predecessor is still stopping', async () => {
    mockNative.autoReconcile = true;
    const lease = await createRuntime().acquire();
    const observer = () => ({ notification: vi.fn(), rootTurnStarted: vi.fn(), serverRequest: vi.fn(), stop: vi.fn(), workChanged: vi.fn() });
    const original = lease.connection.createThreadScope(observer());
    const reopened = lease.connection.createThreadScope(observer());
    const process = mockNative.processes[0];
    await original.open('thread/start', {});
    await original.startTurn('turn/start', { threadId: 'thread-1', input: [] });
    let interruptId: number | undefined;
    mockNative.requestOverride = (_native, rpc) => {
      if (rpc.method !== 'turn/interrupt') return false;
      interruptId = rpc.id;
      return true;
    };
    const closing = original.detach();
    await waitForRequest('turn/interrupt');

    await expect(reopened.open('thread/resume', { threadId: 'thread-1' })).rejects.toThrow(/still stopping/);

    mockNative.requestOverride = null;
    process.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-thread-1', status: 'interrupted', items: [] } });
    process.respond(interruptId!, {});
    await closing;
    await expect(reopened.open('thread/resume', { threadId: 'thread-1' })).resolves.toMatchObject({ thread: { id: 'thread-1' } });
    await reopened.detach();
    await lease.release();
  });

  it('keeps turn inputs while a start fails without a native response', async () => {
    mockNative.autoReconcile = true;
    const lease = await createRuntime().acquire();
    const scope = lease.connection.createThreadScope({ notification: vi.fn(), rootTurnStarted: vi.fn(), serverRequest: vi.fn(), stop: vi.fn(), workChanged: vi.fn() });
    await scope.open('thread/start', {});
    const process = mockNative.processes[0];
    mockNative.requestOverride = (_native, rpc) => rpc.method === 'turn/start';
    const releaseInput = vi.fn();
    const starting = scope.startTurn('turn/start', { threadId: 'thread-1', input: [] }, releaseInput);
    await waitForRequest('turn/start');
    process.stdout.emit('error', new Error('read ECONNRESET'));

    await expect(starting).rejects.toThrow('read ECONNRESET');
    expect(releaseInput).not.toHaveBeenCalled();

    process.exit();
    expect(releaseInput).toHaveBeenCalledTimes(1);
    await lease.release();
  });

  it.each([false, true])('retains turn inputs and the process while a start is unresolved despite an idle status (detach: %s)', async detach => {
    mockNative.autoReconcile = true;
    const runtime = createRuntime();
    const lease = await runtime.acquire();
    const scope = lease.connection.createThreadScope({ notification: vi.fn(), rootTurnStarted: vi.fn(), serverRequest: vi.fn(), stop: vi.fn(), workChanged: vi.fn() });
    await scope.open('thread/start', {});
    await lease.release();
    const process = mockNative.processes[0];
    let startId: number | undefined;
    mockNative.requestOverride = (_native, rpc) => {
      if (rpc.method !== 'turn/start') return false;
      startId = rpc.id;
      return true;
    };
    const releaseInput = vi.fn();
    const starting = scope.startTurn('turn/start', { threadId: 'thread-1', input: [] }, releaseInput);
    const stopping = detach ? scope.detach() : scope.stop();
    process.notify('thread/status/changed', { threadId: 'thread-1', status: { type: 'idle' } });
    await waitForRequest('turn/start');
    plugin.settings.providerConfigs.codex!.environmentVariables = 'KEY=replacement';
    const replacement = await runtime.acquire();
    try {
      expect(process.isAlive()).toBe(true);
      expect(releaseInput).not.toHaveBeenCalled();
    } finally {
      process.respond(startId!, { turn: { id: 'late-start', status: 'inProgress', items: [] } });
      await starting;
      await stopping;
    }
    expect(releaseInput).toHaveBeenCalledTimes(1);
    await scope.detach();
    await replacement.release();
  });

  it('retires a drained server when the completed turn receives its delayed start response', async () => {
    mockNative.autoReconcile = true;
    let pendingStart: FakeProcess['requests'][number] | undefined;
    mockNative.requestOverride = (_process, rpc) => {
      if (rpc.method !== 'turn/start') return false;
      pendingStart = rpc;
      return true;
    };
    const runtime = createRuntime();
    const session = createBackend(plugin, runtime).createSession(config);
    const events = collect(session.execute(request).events);
    const process = await waitForRequest('turn/start');
    const turn = { id: 'delayed', status: 'inProgress', items: [] };
    process.notify('turn/started', { threadId: 'thread-1', turn });
    plugin.settings.providerConfigs.codex!.environmentVariables = 'KEY=replacement';
    const replacement = await runtime.acquire();
    try {
      expect(process.isAlive()).toBe(true);
      complete(process, 'thread-1');
      process.notify('thread/status/changed', { threadId: 'thread-1', status: { type: 'idle' } });
      expect((await events).at(-1)?.type).toBe('turn_completed');
      expect(process.isAlive()).toBe(true);
      process.respond(pendingStart!.id, { turn });
      if (process.isAlive()) await once(process, 'exit');
      expect(process.isAlive()).toBe(false);
      expect(mockNative.processes[1].isAlive()).toBe(true);
    } finally {
      process.respond(pendingStart!.id, { turn });
      await session.dispose();
      await replacement.release();
    }
  });

  it('keeps the next turn’s image until its own pending start settles after an earlier response', async () => {
    mockNative.autoReconcile = true;
    // Observe the real client's start completion, including input cleanup after the decoded response.
    const clientStarts = vi.spyOn(CodexThreadScope.prototype, 'startTurn');
    onTestFinished(() => clientStarts.mockRestore());
    const starts: FakeProcess['requests'] = [];
    mockNative.requestOverride = (_process, rpc) => {
      if (rpc.method !== 'turn/start') return false;
      starts.push(rpc);
      return true;
    };
    const session = createBackend(plugin, createRuntime()).createSession(config);
    const firstEvents = collect(session.execute(request).events);
    const process = await waitForRequest('turn/start');
    const firstTurn = { id: 'first', status: 'inProgress', items: [] };
    process.notify('turn/started', { threadId: 'thread-1', turn: firstTurn });
    complete(process, 'thread-1');
    expect((await firstEvents).at(-1)?.type).toBe('turn_completed');
    const second = session.execute({ ...request, input: [{ type: 'image', image: {
      id: 'image-1', name: 'pasted.png', mediaType: 'image/png', data: 'aGVsbG8=', size: 5, source: 'paste',
    } }] });
    const secondEvents = collect(second.events);
    await waitForRequest('turn/start', 0, 2);
    expect(starts).toHaveLength(2);
    const imageInput = starts[1].params.input!.find(item => item.type === 'localImage')!;
    const inputPath: string = imageInput.path;
    try {
      expect(readFileSync(inputPath)).toEqual(Buffer.from('hello'));
      process.respond(starts[0].id, { turn: firstTurn });
      await clientStarts.mock.results[0].value;
      second.cancel();
      expect((await secondEvents).at(-1)?.type).toBe('cancelled');
      expect(existsSync(inputPath)).toBe(true);
    } finally {
      process.respond(starts[0].id, { turn: firstTurn });
      process.respond(starts[1].id, { turn: { id: 'second', status: 'inProgress', items: [] } });
      await session.dispose();
    }
    expect(existsSync(inputPath)).toBe(false);
    expect(process.isAlive()).toBe(true);
  });

  it('waits for plugin reconciliation before the first chat thread while models remain readable', async () => {
    const runtime = createRuntime();
    const session = createBackend(plugin, runtime).createSession(config);
    const output = collect(session.execute(request).events);
    const process = await waitForRequest('plugin/reconcile');
    await new CodexModelDiscoveryService(scoped(plugin), runtime).discoverModels();
    expect(process.requests.filter(r => r.method === 'thread/start')).toHaveLength(0);
    process.completeReconcile();
    await waitForRequest('turn/start');
    expect(mockNative.processes).toHaveLength(1);
    complete(process, 'thread-1');
    await output;
    await session.dispose();
  });

  it('routes a native approval exclusively to its owning chat', async () => {
    mockNative.autoReconcile = true;
    const backend = createBackend(plugin, createRuntime());
    const approval = () => vi.fn<ProviderInteractionPort['requestApproval']>(async interaction => answerApproval(interaction, 'allow'));
    const firstApproval = approval();
    const secondApproval = approval();
    const first = backend.createSession({ ...config, interactionPort: { ...config.interactionPort, requestApproval: firstApproval } });
    const second = backend.createSession({ ...config, interactionPort: { ...config.interactionPort, requestApproval: secondApproval } });
    const output = [first, second].map(session => collect(session.execute(request).events));
    const process = await waitForRequest('turn/start');
    await waitForRequest('turn/start', 0, 2);
    await process.requestFromServer('approval', 'item/commandExecution/requestApproval', {
      threadId: 'thread-2', turnId: 'turn-thread-2', itemId: 'command', command: 'pwd', cwd: '/vault',
    });
    expect(secondApproval).toHaveBeenCalledTimes(1);
    expect(firstApproval).not.toHaveBeenCalled();
    complete(process, 'thread-1');
    complete(process, 'thread-2');
    await Promise.all(output);
    await Promise.all([first.dispose(), second.dispose()]);
  });

  it.each(['explicit', 'main-agent'] as const)('refreshes %s instructions on a retained native thread that ignores subscribed resume overrides', async kind => {
    mockNative.autoReconcile = true;
    const session = createBackend(plugin, createRuntime()).createSession(config);
    const initial = { ...request, configuration: { ...request.configuration, systemInstructions: { kind, purpose: 'title' as const, instructions: 'Be concise.' } } };
    const output = collect(session.execute(initial).events);
    const process = await waitForRequest('turn/start');
    expect(process.requests.find(rpc => rpc.method === 'thread/start')!.params.baseInstructions).toBe('Be concise.');
    complete(process, 'thread-1');
    await output;
    const changed = collect(session.execute({ ...request, configuration: {
      ...request.configuration, systemInstructions: { kind, purpose: 'title' as const, instructions: 'Use the new rules.' },
    } }).events);
    await waitForRequest('turn/start', 0, 2);
    expect(process.turnInstructions).toHaveLength(2);
    expect(process.turnInstructions[0]).toContain('Be concise.');
    expect(process.turnInstructions[1]).toContain('Use the new rules.');
    expect(process.turnInstructions[1]).not.toContain('Be concise.');
    complete(process, 'thread-1');
    await changed;
    expect(mockNative.processes).toHaveLength(1);
    expect(process.requests.filter(rpc => rpc.method === 'thread/resume')).toHaveLength(1);
    await session.dispose();
  });

  it('aborts an in-flight skills RPC without disrupting model discovery on the same transport', async () => {
    mockNative.autoReconcile = true;
    mockNative.holdSkills = true;
    const runtime = createRuntime();
    const skills = new CodexSkillListingService(runtime);
    const abort = new AbortController();
    const listing = skills.listSkills({ signal: abort.signal });
    const process = await waitForRequest('skills/list');
    abort.abort(new Error('Query cancelled'));
    await expect(listing).rejects.toThrow('Request aborted: skills/list');
    await expect(new CodexModelDiscoveryService(scoped(plugin), runtime).discoverModels()).resolves.toMatchObject({ kind: 'completed' });
    expect(mockNative.processes).toHaveLength(1);
    expect(process.isAlive()).toBe(true);
    await skills.dispose();
  });

  it('keeps active execution through a workspace transition, resumes on the replacement, and disposes on disable', async () => {
    mockNative.autoReconcile = true;
    const host = plugin;
    const registry = host.executionLifecycleRegistry;
    const services = await createCodexWorkspaceServices(host);
    const backend = createBackend(host, services.runtime);
    const first = registry.acquire(backend, config, 'chat');
    const firstEvents = collect(first.session.execute(request).events);
    try {
      const old = await waitForRequest('turn/start');
      await registry.runTransition(['codex'], async () => { plugin.settings.providerConfigs.codex!.environmentVariables = 'KEY=second'; });
      expect(first.isCurrent()).toBe(true);
      expect(old.isAlive()).toBe(true);
      const second = registry.acquire(backend, config, 'chat');
      const secondEvents = collect(second.session.execute(request).events);
      const replacement = await waitForRequest('turn/start', 1);
      complete(old, 'thread-1');
      expect(await firstEvents).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'turn_completed' })]));
      if (old.isAlive()) await once(old, 'exit');
      expect(old.isAlive()).toBe(false);
      const resumed = collect(first.session.execute(request).events);
      await waitForRequest('thread/resume', 1);
      await waitForRequest('turn/start', 1, 2);
      expect(replacement.requests.filter(r => r.method === 'turn/start')).toHaveLength(2);
      complete(replacement, 'thread-1');
      expect(await resumed).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'turn_completed' })]));
      await registry.runTransition(['codex'], async () => { host.settings.providerConfigs.codex!.enabled = false; });
      expect(first.isCurrent()).toBe(false);
      expect(second.isCurrent()).toBe(false);
      expect(await secondEvents).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'cancelled' })]));
      expect(replacement.isAlive()).toBe(false);
    } finally {
      await registry.dispose();
      await services.dispose();
    }
  });

  it('fails active chats on a crash and resumes their persistent threads lazily on one replacement', async () => {
    mockNative.autoReconcile = true;
    const backend = createBackend(plugin, createRuntime());
    const first = backend.createSession(config);
    const second = backend.createSession(config);
    const runs = [first, second].map(session => collect(session.execute(request).events));
    const process = await waitForRequest('turn/start');
    await waitForRequest('turn/start', 0, 2);
    process.exit();
    const failed = await Promise.all(runs);
    for (const events of failed) expect(events.at(-1)).toMatchObject({ type: 'execution_error', category: 'process-exited' });
    expect(mockNative.processes).toHaveLength(1);
    const retries = [first, second].map(session => collect(session.execute(request).events));
    const replacement = await waitForRequest('turn/start', 1);
    await waitForRequest('turn/start', 1, 2);
    expect(replacement.requests.filter(r => r.method === 'thread/resume').map(r => r.params.threadId).sort()).toEqual(['thread-1', 'thread-2']);
    expect(replacement.requests.filter(r => r.method === 'thread/start')).toHaveLength(0);
    complete(replacement, 'thread-1');
    complete(replacement, 'thread-2');
    const completed = await Promise.all(retries);
    expect(completed.map(events => events.at(-1)?.type)).toEqual(['turn_completed', 'turn_completed']);
    expect(mockNative.processes).toHaveLength(2);
    await Promise.all([first.dispose(), second.dispose()]);
  });

  it('allows retry when a cancelled turn completes before its late start response and interrupt rejection', async () => {
    mockNative.autoReconcile = true;
    const stopping = vi.spyOn(CodexThreadScope.prototype, 'stop');
    onTestFinished(() => stopping.mockRestore());
    let pendingInterrupt: number | undefined;
    let pendingStart: CodexNativeRequest | undefined;
    mockNative.requestOverride = (process, rpc) => {
      if (rpc.method === 'turn/start') {
        if (!pendingStart) pendingStart = rpc;
        else process.respond(rpc.id, { turn: { id: 'retry-turn', status: 'inProgress' } });
        return true;
      }
      if (rpc.method === 'turn/interrupt') {
        pendingInterrupt = rpc.id;
        return true;
      }
      return false;
    };
    const session = createBackend(plugin, createRuntime()).createSession(config);
    const run = session.execute(request);
    const process = await waitForRequest('turn/start');
    process.notify('turn/started', { threadId: 'thread-1', turn: { id: 'turn-thread-1', status: 'inProgress', items: [] } });
    run.cancel();
    await waitForRequest('turn/interrupt');
    complete(process, 'thread-1');
    process.respond(pendingStart!.id, { turn: { id: 'turn-thread-1', status: 'inProgress' } });
    process.respondError(pendingInterrupt!, 'no active turn to interrupt', -32600);
    await collect(run.events);
    await Promise.all(stopping.mock.results.map(result => result.value));
    const retry = collect(session.execute(request).events);
    await waitForRequest('turn/start', 0, 2);
    expect(process.requests.filter(r => r.method === 'turn/start')).toHaveLength(2);
    process.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'retry-turn', status: 'completed', items: [] } });
    expect((await retry).at(-1)?.type).toBe('turn_completed');
    await session.dispose();
  });

  it.each([false, true])('stops owned children and late mailbox turns on Stop (parent completed: %s) while another chat continues', async (parentCompleted) => {
    mockNative.autoReconcile = true;
    const backend = createBackend(plugin, createRuntime());
    const first = backend.createSession(config);
    const second = backend.createSession(config);
    const firstRun = first.execute(request);
    const firstOutput = collect(firstRun.events);
    const secondOutput = collect(second.execute(request).events);
    const process = await waitForRequest('turn/start');
    await waitForRequest('turn/start', 0, 2);
    process.notify('item/completed', {
      threadId: 'thread-1', turnId: 'turn-thread-1',
      item: { type: 'subAgentActivity', id: 'spawn', kind: 'started', agentThreadId: 'child', agentPath: '/root/worker' },
    });
    process.notify('turn/started', { threadId: 'child', turn: { id: 'child-turn', status: 'inProgress', items: [] } });
    process.notify('item/completed', {
      threadId: 'child', turnId: 'child-turn',
      item: { type: 'subAgentActivity', id: 'spawn-grandchild', kind: 'started', agentThreadId: 'grandchild', agentPath: '/root/worker/helper' },
    });
    process.notify('turn/started', { threadId: 'grandchild', turn: { id: 'grandchild-turn', status: 'inProgress', items: [] } });
    if (parentCompleted) {
      complete(process, 'thread-1');
      await firstOutput;
    }
    const stopping = vi.spyOn(CodexThreadScope.prototype, 'stop');
    onTestFinished(() => stopping.mockRestore());
    first.cancel();
    await firstOutput;
    await waitForRequest('turn/interrupt', 0, 1, rpc => rpc.params.threadId === 'grandchild');
    await Promise.all(stopping.mock.results.map(result => result.value));
    expect(process.requests.filter(r => r.method === 'turn/interrupt').map(r => r.params.threadId)).toEqual(expect.arrayContaining(['child', 'grandchild']));
    expect(first.hasBackgroundWork?.()).toBe(false);
    expect(process.requests.filter(r => r.method === 'thread/unsubscribe')).toHaveLength(0);
    // Codex may already have queued mail that wakes a durably sleeping root.
    process.notify('turn/started', { threadId: 'thread-1', turn: { id: 'mailbox-turn', status: 'inProgress', items: [] } });
    await waitForRequest('turn/interrupt', 0, 1, rpc => rpc.params.turnId === 'mailbox-turn');
    expect(process.requests.filter(r => r.method === 'turn/interrupt').map(r => r.params.turnId)).toContain('mailbox-turn');
    expect(process.requests.filter(r => r.method === 'turn/interrupt').map(r => r.params.threadId)).not.toContain('thread-2');
    complete(process, 'thread-2');
    expect((await secondOutput).at(-1)?.type).toBe('turn_completed');
    expect(process.isAlive()).toBe(true);
    await Promise.all([first.dispose(), second.dispose()]);
  });

  it('reads and refreshes native commands without a local result cache or a loaded thread', async () => {
    mockNative.autoReconcile = true;
    let diskSkill = 'first-skill';
    let nativeSkill = diskSkill;
    mockNative.requestOverride = (process, rpc) => {
      if (rpc.method !== 'skills/list') return false;
      if (rpc.params.forceReload) nativeSkill = diskSkill;
      process.respond(rpc.id, { data: [{ cwd: '/vault', skills: [{ name: nativeSkill, path: '/skills/SKILL.md', scope: 'user', enabled: true }] }] });
      return true;
    };
    const skills = new CodexSkillListingService(createRuntime());
    const catalog = new CodexCommandCatalog(skills);
    expect(await catalog.listDropdownEntries({}))
      .toEqual([expect.objectContaining({ name: 'first-skill' })]);
    diskSkill = 'second-skill';
    expect(await catalog.listDropdownEntries({}))
      .toEqual([expect.objectContaining({ name: 'second-skill' })]);
    const process = mockNative.processes[0];
    expect(process.requests.filter(rpc => rpc.method === 'skills/list')).toHaveLength(2);
    expect(process.requests.filter(rpc => rpc.method === 'plugin/reconcile')).toHaveLength(1);
    diskSkill = 'refreshed-skill';
    await catalog.refresh();
    expect(process.requests.filter(rpc => rpc.method === 'skills/list')).toHaveLength(3);
    expect(process.requests.filter(rpc => rpc.method === 'plugin/reconcile')).toHaveLength(2);
    expect(await catalog.listDropdownEntries({}))
      .toEqual([expect.objectContaining({ name: 'refreshed-skill' })]);
    expect(mockNative.processes).toHaveLength(1);
    expect(mockNative.processes[0].requests.filter(r => r.method === 'thread/start')).toHaveLength(0);
    await skills.dispose();
  });

  it('refreshes remote plugins in the background on the same server without delaying skills', async () => {
    mockNative.autoReconcile = true;
    const clock = testClock();
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock().getTime());
    const skills = new CodexSkillListingService(createRuntime());
    try {
      await skills.listSkills();
      const process = mockNative.processes[0];
      mockNative.autoReconcile = false;
      clock.advance({ seconds: 31 });
      await expect(skills.listSkills()).resolves.toEqual([expect.objectContaining({ name: 'remote-skill' })]);
      await skills.listSkills();
      expect(process.requests.filter(r => r.method === 'plugin/reconcile')).toHaveLength(2);
      expect(mockNative.processes).toHaveLength(1);
      process.completeReconcile();
    } finally {
      now.mockRestore();
      await skills.dispose();
    }
  });

  it.each([false, true])('stops and unsubscribes owned background children when a completed parent tab closes (late work: %s)', async (lateWork) => {
    mockNative.autoReconcile = true;
    const session = createBackend(plugin, createRuntime()).createSession(config);
    const output = collect(session.execute(request).events);
    const process = await waitForRequest('turn/start');
    process.notify('item/completed', {
      threadId: 'thread-1', turnId: 'turn-thread-1',
      item: { type: 'subAgentActivity', id: 'spawn', kind: 'started', agentThreadId: 'child', agentPath: '/root/worker' },
    });
    process.notify('turn/started', { threadId: 'child', turn: { id: 'child-turn', status: 'inProgress', items: [] } });
    complete(process, 'thread-1');
    await output;
    expect(session.hasBackgroundWork?.()).toBe(true);
    if (lateWork) {
      mockNative.requestOverride = (native, rpc) => {
        if (rpc.method !== 'turn/interrupt' || rpc.params.threadId !== 'child') return false;
        native.notify('turn/started', { threadId: 'thread-1', turn: { id: 'late-root', status: 'inProgress', items: [] } });
        native.notify('item/completed', { threadId: 'child', turnId: 'child-turn', item: { type: 'subAgentActivity', id: 'late-spawn', kind: 'started', agentThreadId: 'grandchild', agentPath: '/root/worker/helper' } });
        native.notify('turn/started', { threadId: 'grandchild', turn: { id: 'late-child', status: 'inProgress', items: [] } });
        return false;
      };
    }
    await session.dispose();
    expect(process.requests.filter(r => r.method === 'turn/interrupt').map(r => r.params.turnId))
      .toEqual(expect.arrayContaining(lateWork ? ['late-root', 'late-child'] : ['child-turn']));
    expect(process.requests.filter(r => r.method === 'turn/interrupt').map(r => r.params)).toContainEqual({ threadId: 'child', turnId: 'child-turn' });
    expect(process.requests.filter(r => r.method === 'thread/unsubscribe').map(r => r.params.threadId).sort()).toEqual(lateWork ? ['child', 'grandchild', 'thread-1'] : ['child', 'thread-1']);
    expect(process.isAlive()).toBe(true);
  });

  it('keeps the parent running when one of its child threads closes', async () => {
    mockNative.autoReconcile = true;
    const session = createBackend(plugin, createRuntime()).createSession(config);
    const output = collect(session.execute(request).events);
    const process = await waitForRequest('turn/start');
    process.notify('item/completed', {
      threadId: 'thread-1', turnId: 'turn-thread-1',
      item: { type: 'subAgentActivity', id: 'spawn', kind: 'started', agentThreadId: 'child', agentPath: '/root/worker' },
    });
    process.notify('thread/closed', { threadId: 'child' });
    complete(process, 'thread-1');
    expect((await output).at(-1)?.type).toBe('turn_completed');
    expect(session.hasBackgroundWork?.()).toBe(false);
    expect(process.requests.filter(r => r.method === 'thread/unsubscribe')).toHaveLength(0);
    await session.dispose();
  });

  it.each(['thread/start', 'thread/fork'])('unsubscribes a late %s result after its caller times out without stopping another chat', async method => {
    mockNative.autoReconcile = true;
    const runtime = createRuntime();
    const session = createBackend(plugin, runtime).createSession(config);
    const output = collect(session.execute(request).events);
    const process = await waitForRequest('turn/start');
    const lease = await runtime.acquire();
    const scope = lease.connection.createThreadScope({ notification: vi.fn(), rootTurnStarted: vi.fn(), serverRequest: vi.fn(), stop: vi.fn(), workChanged: vi.fn() });
    let creationId!: number;
    mockNative.requestOverride = (_process, rpc) => {
      if (rpc.method !== method) return false;
      creationId = rpc.id;
      return true;
    };
    vi.useFakeTimers();
    try {
      const creation = scope.open(method as 'thread/start' | 'thread/fork', { threadId: 'source' });
      const failure = creation.catch(error => error);
      await vi.advanceTimersByTimeAsync(30_001);
      expect(await failure).toEqual(expect.objectContaining({ message: `Request timeout: ${method} (30000ms)` }));
      process.respond(creationId, { thread: { id: 'late-thread', turns: [] } });
      await waitForRequest('thread/unsubscribe', 0, 1, rpc => rpc.params.threadId === 'late-thread');
      expect(process.requests.filter(r => r.method === 'thread/unsubscribe').map(r => r.params.threadId)).toContain('late-thread');
      expect(process.isAlive()).toBe(true);
      complete(process, 'thread-1');
      expect((await output).at(-1)?.type).toBe('turn_completed');
    } finally {
      vi.useRealTimers();
      await session.dispose();
      await scope.detach();
      await lease.release();
    }
  });

  it.each([false, true])('interrupts a late native start after cancellation cleanup reads time out (dispose: %s)', async (dispose) => {
    mockNative.autoReconcile = true;
    let holdCleanup = true;
    mockNative.requestOverride = (_process, rpc) => holdCleanup && rpc.params?.threadId === 'thread-1'
      && (rpc.method === 'turn/start' || rpc.method === 'thread/read');
    const runtime = createRuntime();
    const lease = await runtime.acquire();
    onTestFinished(() => lease.release());
    const scopes = vi.spyOn(lease.connection, 'createThreadScope');
    onTestFinished(() => scopes.mockRestore());
    const backend = createBackend(plugin, runtime);
    const first = backend.createSession(config);
    const second = backend.createSession(config);
    vi.useFakeTimers();
    try {
      const run = first.execute(request);
      const output = collect(run.events);
      const process = await waitForRequest('turn/start');
      const surviving = collect(second.execute(request).events);
      run.cancel();
      expect((await output).at(-1)?.type).toBe('cancelled');
      // Let the start request and all bounded cleanup attempts time out.
      await vi.advanceTimersByTimeAsync(90_003);
      expect(process.requests.filter(r => r.method === 'thread/read' && r.params.threadId === 'thread-1').length).toBeGreaterThan(0);
      const disposal = dispose ? first.dispose() : Promise.resolve();
      await vi.advanceTimersByTimeAsync(60_002);
      await disposal;
      holdCleanup = false;
      process.notify('turn/started', { threadId: 'thread-1', turn: { id: 'late-after-cleanup', status: 'inProgress', items: [] } });
      await waitForRequest('turn/interrupt', 0, 1, rpc => rpc.params.turnId === 'late-after-cleanup');
      expect(process.requests.filter(r => r.method === 'turn/interrupt').map(r => r.params))
        .toContainEqual({ threadId: 'thread-1', turnId: 'late-after-cleanup' });
      // Detached scopes no longer publish workChanged. Once the actual interrupt is observed,
      // bound the wait for their public idle state by real time, including delayed RPC responses.
      vi.useRealTimers();
      await vi.waitFor(() => expect(scopes.mock.results[0].value.hasWork).toBe(false));
      const retrySession = dispose ? backend.createSession({ ...config, resumeSeed: { providerSessionId: 'thread-1' } }) : first;
      const retry = collect(retrySession.execute(request).events);
      await waitForRequest('turn/start', 0, 3);
      expect(process.requests.filter(r => r.method === 'turn/start')).toHaveLength(3);
      complete(process, 'thread-1');
      complete(process, 'thread-2');
      expect((await retry).at(-1)?.type).toBe('turn_completed');
      expect((await surviving).at(-1)?.type).toBe('turn_completed');
      expect(process.isAlive()).toBe(true);
      await retrySession.dispose();
    } finally {
      holdCleanup = false;
      vi.useRealTimers();
      await Promise.all([first.dispose(), second.dispose()]);
    }
  });

  it.each([true, false])('interrupts an ambiguous timed-out turn before releasing its root (started notification: %s)', async notifyStarted => {
    mockNative.autoReconcile = true;
    mockNative.requestOverride = (process, rpc) => {
      if (rpc.method !== 'turn/start' || rpc.params.threadId !== 'thread-1') return false;
      const turn = { id: 'slow-turn', status: 'inProgress', items: [] };
      process.turns.set('thread-1', turn);
      if (notifyStarted) process.notify('turn/started', { threadId: 'thread-1', turn });
      return true;
    };
    const backend = createBackend(plugin, createRuntime());
    const first = backend.createSession(config);
    const second = backend.createSession(config);
    vi.useFakeTimers();
    try {
      const failed = collect(first.execute(request).events);
      const process = await waitForRequest('turn/start');
      const surviving = collect(second.execute(request).events);
      await waitForRequest('turn/start', 0, 2);
      await vi.advanceTimersByTimeAsync(30_001);
      expect((await failed).at(-1)?.type).toBe('execution_error');
      await first.dispose();
      const interrupt = process.requests.findIndex(r => r.method === 'turn/interrupt' && r.params.threadId === 'thread-1');
      const unsubscribe = process.requests.findIndex(r => r.method === 'thread/unsubscribe' && r.params.threadId === 'thread-1');
      expect(interrupt).toBeGreaterThan(-1);
      expect(unsubscribe).toBeGreaterThan(interrupt);
      expect(process.isAlive()).toBe(true);
      complete(process, 'thread-2');
      expect((await surviving).at(-1)?.type).toBe('turn_completed');
    } finally {
      vi.useRealTimers();
      await Promise.all([first.dispose(), second.dispose()]);
    }
  });

  it('joins an already retiring process shutdown during runtime disposal', async () => {
    mockNative.autoReconcile = true;
    const runtime = createRuntime();
    const old = await runtime.acquire();
    const process = mockNative.processes[0];
    let shutdownStarted!: () => void;
    const started = new Promise<void>(resolve => { shutdownStarted = resolve; });
    vi.spyOn(process, 'kill').mockImplementation(() => { shutdownStarted(); return true; });
    plugin.settings.providerConfigs.codex!.environmentVariables = 'KEY=second';
    const replacement = await runtime.acquire();
    const release = old.release();
    let disposed = false;
    const disposal = runtime.dispose().then(() => { disposed = true; });
    try {
      await started;
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(disposed).toBe(false);
    } finally {
      process.exit();
      await Promise.all([release, disposal, replacement.release()]);
    }
  });

  it('isolates concurrent chat threads and keeps the server alive when one is cancelled or disposed', async () => {
    mockNative.autoReconcile = true;
    const backend = createBackend(plugin, createRuntime());
    const first = backend.createSession(config);
    const second = backend.createSession(config);
    const firstRun = first.execute(request);
    const secondRun = second.execute(request);
    const firstEvents = collect(firstRun.events);
    const secondEvents = collect(secondRun.events);
    try {
      await waitForRequest('turn/start', 0, 2);
      expect(mockNative.processes.flatMap(process => process.requests).filter(request => request.method === 'turn/start')).toHaveLength(2);
      expect(mockNative.processes).toHaveLength(1);
      const process = mockNative.processes[0];
      firstRun.cancel();
      await firstEvents;
      await first.dispose();
      expect(process.isAlive()).toBe(true);
      expect(process.requests.filter(request => request.method === 'turn/interrupt').map(request => request.params.threadId)).toEqual(['thread-1']);
      process.notify('item/agentMessage/delta', { threadId: 'thread-2', turnId: 'turn-thread-2', itemId: 'message', delta: 'second only' });
      process.notify('turn/completed', { threadId: 'thread-2', turn: { id: 'turn-thread-2', status: 'completed', items: [] } });
      expect(await secondEvents).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'turn_completed' })]));
      await second.dispose();
      expect(process.isAlive()).toBe(true);
    } finally {
      await Promise.all([first.dispose(), second.dispose()]);
      await Promise.all([firstEvents, secondEvents]);
    }
  });
});

let sharedVault: DesktopVault;
beforeAll(async () => { sharedVault = await DesktopVault.create(); });
afterAll(async () => { await sharedVault.dispose(); });

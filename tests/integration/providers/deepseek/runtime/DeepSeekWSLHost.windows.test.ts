// @test-ci {"inputs":["tests/helpers/providers/LocalModel.mjs","src/providers/deepseek/**","tests/{unit,integration}/providers/deepseek/**","tests/fixtures/providers/deepseek/runtime/**","tests/helpers/deepseek/NativePluginHost.mjs"]}
import type * as childProcess from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { deferred } from '@test/helpers/async';
import { localPrompt, localReply, nativeCLI, runNativeCLI, startLocalModel } from '@test/helpers/WSLNativeCLI';
import { hasNativeWSL } from '@test/helpers/WSLNativeTarget';
import type crossSpawn from 'cross-spawn';

import { resolveExecutionTargetAsync } from '@/core/process/execution-target/ExecutionTargetResolver';
import { buildTargetLaunchSpec } from '@/core/process/execution-target/TargetLaunchSpec';
import { createExecutionPathMapper } from '@/core/process/execution-target/WSLPathMapper';
import { runProcessProbe } from '@/core/process/ProcessProbe';
import { LoopbackSessionToolServer } from '@/core/session-tools/LoopbackSessionToolServer';
import { DeepSeekOutput } from '@/providers/deepseek/normalization/DeepSeekOutput';
import { resolveDeepSeekExecutionContext } from '@/providers/deepseek/runtime/DeepSeekExecutionContext';
import { DeepSeekHost } from '@/providers/deepseek/runtime/DeepSeekHost';
import { DeepSeekHostProcess } from '@/providers/deepseek/runtime/DeepSeekHostProcess';
import { isRecord } from '@/utils/plainData';

// Pass-through observers at the OS process boundary report discovery/launch outcomes when startup fails.
type StartupLog = Array<{ args: readonly string[]; child: childProcess.ChildProcess; stderr: string }>;
const { startup, observe } = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks');
  // A drive launch and a distro launch can be probing different executables at the same time.
  const startup = new AsyncLocalStorage<StartupLog>();
  const observe = (args: readonly string[], child: childProcess.ChildProcess): childProcess.ChildProcess => {
    const spawned = startup.getStore();
    if (!spawned) return child;
    const entry = { args, child, stderr: '' };
    child.stderr?.on('data', (chunk: Buffer) => { entry.stderr += chunk.toString(); });
    spawned.push(entry);
    return child;
  };
  return { startup, observe };
});
vi.mock('cross-spawn', async importOriginal => {
  const actual = (await importOriginal<{ default: typeof crossSpawn }>()).default;
  return { default: (...args: Parameters<typeof crossSpawn>) => observe(args[1] ?? [], actual(...args)) };
});
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof childProcess>();
  return { ...actual, spawn: (...args: Parameters<typeof childProcess.spawn>) => observe(Array.isArray(args[1]) ? args[1] : [], actual.spawn(...args)) };
});

interface FixtureInspection {
  relayHasCredentials: boolean; platform: string; cwd: string; executable: string; plugins: string[];
  httpAuth: number; websocketAuth: number; promptFile: string; patchPath: string;
}

// Real dsh's authenticated profile and ephemeral storage semantics require separate manual verification.
describe.skipIf(!hasNativeWSL())('DeepSeek fixture Host in native WSL', { timeout: 120_000 }, () => {
  it.concurrent.each(['drive', 'unc'])('launches from a %s vault with Linux artifacts, authenticated transport and call relay', async location => {
    const target = await resolveExecutionTargetAsync({ settings: { installationMethod: 'wsl', wslDistroOverride: '' } });
    const mapper = createExecutionPathMapper(target);
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const run = async (command: string, args: string[]) => {
      const spec = buildTargetLaunchSpec({ target, hostCwd: process.cwd(), command, args, env });
      return runProcessProbe({ ...spec, cwd: spec.spawnCwd }, 20_000);
    };
    const root = location === 'drive' ? await mkdtemp(join(tmpdir(), 'DeepSeek WSL # 文档 '))
      : mapper.toHostPath((await run('/usr/bin/mktemp', ['-d', '/tmp/deepseek WSL # 文档.XXXXXX']))!.trim())!;
    const hostCwd = join(root, 'Vault');
    const home = join(root, 'native home');
    const packageRoot = join(root, 'npm package # 中文');
    const entry = join(packageRoot, 'lib/bin.mjs');
    const exitFile = join(root, 'exit.log');
    const server = new LoopbackSessionToolServer();
    let host: DeepSeekHost | undefined;
    let started: DeepSeekHostProcess | undefined;
    try {
      await Promise.all([mkdir(hostCwd), mkdir(dirname(entry), { recursive: true }), mkdir(join(home, 'profiles/web'), { recursive: true })]);
      await writeFile(join(home, 'profiles/web/package.json'), '{"userProfile":true}');
      await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', bin: { dsh: 'lib/bin.mjs' } }));
      await copyFile(resolve(__dirname, '../../../../fixtures/providers/deepseek/runtime/FakeDeepSeekWSLHost.mjs'), entry);
      const cliPath = mapper.toTargetPath(entry)!;
      expect(await run('/bin/chmod', ['+x', cliPath])).toBe('');
      Object.assign(env, { DSH_HOME: home,
        DSH_FIXTURE_PACKAGE: mapper.toTargetPath(resolve('package.json'))!, DSH_FIXTURE_EXIT: mapper.toTargetPath(exitFile)!,
      });
      const execution = await resolveDeepSeekExecutionContext(target, hostCwd, env, '');
      host = new DeepSeekHost(async () => ({ cliPath, cwd: hostCwd, environment: env, execution }), async (options, signal) => {
        const spawned: StartupLog = [];
        try {
          started = await startup.run(spawned, () => DeepSeekHostProcess.start(options, signal));
          return started;
        } catch (error) {
          throw new Error(`DeepSeek WSL fixture startup failed: ${String(error)}; discovery/launch processes: ${JSON.stringify(spawned.map(({ args, child, stderr }) => ({ args, code: child.exitCode, signal: child.signalCode, stderr })))}`, { cause: error });
        }
      }, undefined, server);
      const lease = await host.attach();
      const calls: Array<{ caller: string; input: unknown }> = [];
      let cancelled = false;
      const lifetime = new AbortController();
      lease.claim('root', () => {}, call => ({ signal: lifetime.signal, invoke: async () => {
        calls.push({ caller: call.callerNativeId, input: call.args });
        if ((call.args as { hold?: boolean }).hold) {
          await new Promise<void>(resolve => call.signal.addEventListener('abort', () => { cancelled = true; resolve(); }, { once: true }));
        }
        return { isError: false, text: 'Windows route answered 中文' };
      } }));
      await lease.writePrompt('root', 'literal {{prompt}} $HOME 中文');
      await lease.writeCodeMode(true);
      const withdraw = await started!.offerEphemeralFork('root', 7);
      const info = await lease.client.call('fixture/inspect') as FixtureInspection;
      expect(info).toMatchObject({ relayHasCredentials: false, platform: 'linux', cwd: mapper.toTargetPath(hostCwd),
        prompt: 'literal {{prompt}} $HOME 中文', presentation: ['root present both'], spill: 'Linux artifact', attachment: 'Linux artifact',
        forks: [{ parent: 'root', atSeq: 7 }],
      });
      expect(info.executable).toMatch(/^\//);
      expect(info.plugins).toContain('tool-bash'); expect(info.plugins).not.toContain('tool-pwsh');
      expect(info.httpAuth).toBeGreaterThan(0); expect(info.websocketAuth).toBeGreaterThan(0);
      expect(await readFile(mapper.toHostPath(info.promptFile)!, 'utf8')).toBe('literal {{prompt}} $HOME 中文');
      await withdraw();
      const tool = (id: string, caller: string, input: unknown) => lease.client.call('fixture/tool', { id, caller, input, tool: 'claudian_list_destinations' });
      expect(await tool('success', 'child', { includeProviders: true })).toEqual({ text: 'Windows route answered 中文', isError: false });
      expect(calls).toEqual([{ caller: 'child', input: { includeProviders: true } }]);
      await expect(tool('denied', 'unbound', {})).rejects.toThrow(/Unbound/);
      const pending = tool('held', 'child', { hold: true });
      const rejected = pending.catch((error: Error) => error);
      await vi.waitFor(() => expect(calls).toHaveLength(2), { timeout: 20_000 });
      await lease.client.call('fixture/cancel', { id: 'held' });
      expect(await rejected).toMatchObject({ message: expect.stringMatching(/cancelled/) });
      await vi.waitFor(() => expect(cancelled).toBe(true), { timeout: 20_000 });
      // Descriptor credentials are absent from artifacts other than the existing private endpoint file.
      const artifactRoot = dirname(mapper.toHostPath(info.patchPath)!);
      const endpoint = JSON.parse(await readFile(join(artifactRoot, 'session-tools.json'), 'utf8'));
      for (const file of await readdir(artifactRoot, { withFileTypes: true })) {
        if (!file.isFile() || file.name === 'session-tools.json') continue;
        expect(await readFile(join(artifactRoot, file.name), 'utf8')).not.toContain(endpoint.routeId);
      }
      await server.close();
      await expect(tool('revoked', 'child', {})).rejects.toThrow(/relay/);
      lease.release(); await host.dispose();
      expect(await readFile(exitFile, 'utf8')).toBe('owner\n');
      await expect(readdir(artifactRoot)).rejects.toThrow();
    } finally { await host?.dispose(); await server.close(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
});

it.runIf(runNativeCLI)('completes a real dsh Web turn with Claudian instructions and a local model', { timeout: 90_000 }, async () => {
  const { target, root, cli, cwd, env } = await nativeCLI('dsh');
  const { url, log } = await startLocalModel(target, root);
  const environment = { ...env, DSH_HOME: `${env.HOME}/.dsh`, DSH_TEST_KEY: 'fixture-only' };
  const execution = await resolveDeepSeekExecutionContext(target, cwd, environment, `HOME=${env.HOME}`);
  const profile = join(execution.home, 'profiles', 'web');
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', private: true, dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  }));
  await writeFile(join(profile, 'cordis.yml'), '[]');
  await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify([
    { id: 'llm-pi-ai', config: { providers: { local: {
      apiKeyEnv: 'DSH_TEST_KEY', baseURL: `${url}/v1`, api: 'openai-completions',
      models: [{ id: 'fake', name: 'Fake', contextWindow: 64000 }],
    } } } },
    { id: 'agent-default-model', config: { provider: 'local', model: 'fake' } },
  ]));
  const host = await DeepSeekHostProcess.start({ cliPath: cli, cwd, environment, execution }, AbortSignal.timeout(45_000));
  try {
    const { client } = host;
    const session = await client.call('session/create', { request: { cwd: execution.targetCwd, agentPreset: 'claudian' } });
    if (!isRecord(session) || typeof session.sessionId !== 'string') throw new Error('Missing dsh session ID');
    const { sessionId } = session;
    await client.call('session/selectModel', { request: { sessionId, provider: 'local', model: 'fake' } });
    const instructions = 'Claudian dsh test instructions';
    await host.writePrompt(sessionId, instructions);
    let reply = '';
    const output = new DeepSeekOutput(event => { if (event.type === 'text_delta') reply += event.text; });
    const ready = deferred();
    const completed = deferred();
    client.subscribe('session/follow', { request: { address: { kind: 'session', sessionId }, assistantStream: true } }, frame => {
      if (!isRecord(frame)) return;
      if (frame.type === 'snapshot') ready.resolve();
      if (frame.type === 'assistant-stream') output.frame(frame.frame);
      if (frame.type === 'event' && isRecord(frame.event)) {
        output.record(frame.event);
        if (frame.event.type === 'turn/end') completed.resolve();
      }
    }, error => { ready.reject(error); completed.reject(error); });
    await ready.promise;
    expect(await client.call('session/prompt', { request: {
      sessionId, requestId: 'local-turn', mode: 'queue', content: [{ type: 'text', text: localPrompt }],
    } })).toMatchObject({ accepted: true });
    await completed.promise;
    expect(reply).toBe(localReply);
    const requests = await readFile(log, 'utf8');
    expect(requests).toContain(localPrompt);
    expect(requests).toContain(instructions);
  } finally { await host.dispose(); }
});

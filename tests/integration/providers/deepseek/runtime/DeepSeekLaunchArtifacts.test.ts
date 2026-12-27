// @test-ci {"native":true,"inputs":["tests/helpers/deepseek/NativePluginHost.mjs"]}
import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { access, mkdir, mkdtemp, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import type { LaunchPatchEntry, LaunchPlugin } from '@test/helpers/deepseek/LaunchPatch';
import { createWindowsHostFS } from '@test/helpers/WindowsHostFS';

import { createExecutionPathMapper } from '@/core/process/execution-target/WSLPathMapper';
import { LoopbackSessionToolServer } from '@/core/session-tools/LoopbackSessionToolServer';
import { SESSION_TOOL_SPECS } from '@/core/session-tools/sessionToolSpecs';
import { prepareDeepSeekLaunchArtifacts } from '@/providers/deepseek/runtime/DeepSeekLaunchArtifacts';

const REGISTRY_VERSIONS = ['0.2.3-alpha.3', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.5'];
const NATIVE_VERSIONS = ['0.2.1', '0.2.2', ...REGISTRY_VERSIONS];
const NATIVE_PLUGIN_HOST = pathToFileURL(join(__dirname, '../../../../helpers/deepseek/NativePluginHost.mjs')).href;

// The filesystem stays real; individual tests inject the transient lock errors Windows reports for files in use.
vi.mock('node:fs/promises', async () => {
  const actual = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises'));
  return { __esModule: true, ...actual, rename: vi.fn(actual.rename) };
});
// WindowsHostFS serves `C:\Temp` on POSIX hosts for the WSL launch.
vi.mock('fs', async () => ({ ...await vi.importActual<typeof import('fs')>('fs') }));

it('gives every preset the session prompt directory and its tool policy while keeping prompt text out of code', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deepseek packaged # 文档 '));
  const artifacts = await prepareDeepSeekLaunchArtifacts(root);
  try {
    const patch: LaunchPatchEntry[] = JSON.parse(await readFile(artifacts.patchPath, 'utf8'));
    const inserted = patch.find((entry) => entry.insert)!.insert!;
    expect(inserted[0]).toMatchObject({ id: 'claudian-lifecycle' });
    const presets = Object.fromEntries(inserted.slice(1).map((entry) => [entry.config.id, entry.config.plugins.find((plugin) => plugin.id === 'claudian-compatibility')!]));
    expect(Object.keys(presets)).toEqual(['claudian', 'claudian-code', 'claudian-passive', 'claudian-read-only']);
    expect(new Set(Object.values(presets).map((plugin) => plugin.config.promptDirectory)).size).toBe(1);
    expect(presets['claudian-passive'].config.allow).toEqual([]);
    expect(presets['claudian-read-only'].config.allow).toEqual(['read', 'read_image', 'glob', 'grep']);
    expect(presets.claudian.config.allow).toBeUndefined();
    // One chat preset: the legacy code-mode id stays declared for saved conversations with identical content, and code
    // mode is a live per-agent presentation rather than a preset row. Auxiliary presets keep their fixed native policy.
    const plugins = Object.fromEntries(inserted.slice(1).map((entry) => [entry.config.id, entry.config.plugins]));
    expect(plugins['claudian-code']).toEqual(plugins.claudian);
    expect(presets.claudian.config.codeModeFile).toEqual(expect.any(String));
    expect(presets['claudian-code'].config.codeModeFile).toBe(presets.claudian.config.codeModeFile);
    // The compatibility plugin alone selects every agent's presentation; no preset-wide presentation row competes with it.
    for (const preset of Object.values(plugins)) expect(preset.some((row) => row.id === 'agent-tool-presentation')).toBe(false);
    for (const auxiliary of ['claudian-passive', 'claudian-read-only']) expect(presets[auxiliary].config.codeModeFile).toBeUndefined();

    const first = 'Literal {{title}} ${process.exit(99)} `quotes`\\n Unicode 笔记';
    // Native session ids need not be valid file names.
    const sessionId = 'C:\\session/../# 文档';
    await artifacts.writePrompt(sessionId, first);
    const pluginPath = presets.claudian.name;
    // Native imports preset plugin names literally, so the test must not repair Windows paths or URL fragments.
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
      const plugin = await import(process.argv[1]);
      const config = JSON.parse(process.argv[2]);
      const { createNativePluginHost } = await import(process.argv[4]);
      // Every preset kind applies cleanly on each supported native version.
      for (const version of ['0.2.1', '0.2.2']) {
        for (const presetConfig of [config, { promptDirectory: config.promptDirectory, allow: [] }]) await createNativePluginHost(version).apply(plugin, presetConfig);
      }
      for (const bad of [{}, { promptDirectory: 1 }]) {
        let rejected = false;
        try { plugin.apply(createNativePluginHost('0.2.2').ctx, bad); } catch { rejected = true; }
        if (!rejected) throw new Error('Configuration without a prompt directory accepted');
      }
      const native = createNativePluginHost('0.2.2');
      await native.apply(plugin, config);
      const persona = native.sections[0];
      const { session } = native.agent(process.argv[3]);
      native.setTurn(session.id, 1);
      process.stdout.write(JSON.stringify({ persona, text: persona.text({ agent: { id: session.id, session } }), agentless: persona.text({}), webSurface: native.sections.find(section => section.name === 'app:web-surface').text }));
    `, pluginPath, JSON.stringify(presets.claudian.config), sessionId, NATIVE_PLUGIN_HOST], { cwd: root });
    const result = JSON.parse(stdout);
    expect(result).toMatchObject({ persona: { interpolate: false, complete: false }, text: first, agentless: '', webSurface: '' });
    expect(await readFile(new URL(pluginPath), 'utf8')).not.toContain(first);

    const [promptFile] = await readdir(presets.claudian.config.promptDirectory);
    const modes = await Promise.all([artifacts.patchPath, new URL(pluginPath), inserted[0].name, join(presets.claudian.config.promptDirectory, promptFile)].map(path => stat(path)));
    expect(process.platform === 'win32' || modes.every(mode => (mode.mode & 0o777) === 0o600)).toBe(true);
    await artifacts.dispose();
    await expect(access(artifacts.patchPath)).rejects.toThrow();
  } finally {
    await artifacts.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

/** The one prompt file a session's writes produced. */
async function sessionPromptFile(artifacts: Awaited<ReturnType<typeof prepareDeepSeekLaunchArtifacts>>): Promise<string> {
  const patch: LaunchPatchEntry[] = JSON.parse(await readFile(artifacts.patchPath, 'utf8'));
  const directory = patch.find((entry) => entry.insert)!.insert!
    .find((entry) => entry.config?.id === 'claudian')!.config.plugins[0].config.promptDirectory;
  const files = await readdir(directory);
  expect(files).toHaveLength(1);
  return join(directory, files[0]);
}

it('applies concurrent prompt edits and removals in call order and leaves an unchanged prompt file in place', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deepseek prompts '));
  const artifacts = await prepareDeepSeekLaunchArtifacts(root);
  try {
    const edits = Array.from({ length: 12 }, (_, index) => `edit ${index}`);
    await Promise.all(edits.map(text => artifacts.writePrompt('alpha', text)));
    const promptFile = await sessionPromptFile(artifacts);
    expect(await readFile(promptFile, 'utf8')).toBe(edits.at(-1));
    const written = await stat(promptFile, { bigint: true });
    // An identical edit must not replace the file native reads.
    await artifacts.writePrompt('alpha', edits.at(-1)!);
    expect((await stat(promptFile, { bigint: true })).ino).toBe(written.ino);
    await artifacts.writePrompt('alpha', 'changed');
    expect((await stat(promptFile, { bigint: true })).ino).not.toBe(written.ino);
    expect(await readFile(promptFile, 'utf8')).toBe('changed');
    // A released session's prompt goes; claiming it again writes the same text anew.
    await Promise.all([artifacts.removePrompt('alpha'), artifacts.writePrompt('alpha', 'changed'), artifacts.removePrompt('alpha')]);
    await expect(access(promptFile)).rejects.toThrow();
    await artifacts.writePrompt('alpha', 'changed');
    expect(await readFile(promptFile, 'utf8')).toBe('changed');
  } finally {
    await artifacts.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('retries a replacement refused by a transient Windows file lock', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deepseek locked prompt '));
  const artifacts = await prepareDeepSeekLaunchArtifacts(root);
  try {
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error(`${code}: file in use`), { code }));
      await artifacts.writePrompt('alpha', `after ${code}`);
      expect(await readFile(await sessionPromptFile(artifacts), 'utf8')).toBe(`after ${code}`);
    }
    const promptFile = await sessionPromptFile(artifacts);
    // Other failures are not locks and surface at once.
    vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' }));
    await expect(artifacts.writePrompt('alpha', 'full disk')).rejects.toThrow('ENOSPC');
    expect(await readFile(promptFile, 'utf8')).toBe('after EBUSY');
  } finally {
    await artifacts.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('switches each chat agent between direct tools and code mode at its next turn, never mid-turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deepseek code mode '));
  const artifacts = await prepareDeepSeekLaunchArtifacts(root);
  try {
    const patch: LaunchPatchEntry[] = JSON.parse(await readFile(artifacts.patchPath, 'utf8'));
    const compatibility = patch.find((entry) => entry.insert)!.insert!
      .find((entry) => entry.config?.id === 'claudian')!.config.plugins.find((row) => row.id === 'claudian-compatibility')!;
    const auxiliary = patch.find((entry) => entry.insert)!.insert!
      .find((entry) => entry.config?.id === 'claudian-read-only')!.config.plugins.find((row) => row.id === 'claudian-compatibility')!;
    // Drive the bundled plugin as native does: agent creation, then turn status changes, with code mode edited in between.
    const script = `
      import { writeFileSync } from 'node:fs';
      const plugin = await import(process.argv[1]);
      const config = JSON.parse(process.argv[2]);
      const { createNativePluginHost } = await import(process.argv[5]);
      const native = createNativePluginHost(process.argv[4]);
      await native.apply(plugin, config);
      const [first, second] = [native.agent('first'), native.agent('second')];
      for (const step of JSON.parse(process.argv[3])) {
        if (step.write !== undefined) writeFileSync(config.codeModeFile, step.write);
        else if (step.created) native.emit('agent/created', { agent: step.created === 'first' ? first : second });
        else native.emit('agent/status', { agent: step.agent === 'first' ? first : second, status: step.status });
      }
      process.stdout.write(JSON.stringify({ log: native.log, mounted: native.mounted, presentation: native.presentation }));
    `;
    for (const version of NATIVE_VERSIONS) {
      const drive = async (steps: unknown[], row = compatibility): Promise<{ log: string[]; mounted: string[]; presentation: { direct: string; code: string } }> =>
        JSON.parse((await promisify(execFile)(process.execPath,
          ['--input-type=module', '-e', script, row.name, JSON.stringify(row.config), JSON.stringify(steps), version, NATIVE_PLUGIN_HOST], { cwd: root })).stdout);
      const run = async (steps: unknown[]): Promise<string[]> => (await drive(steps)).log;
      const { mounted, presentation: { direct, code } } = await drive([]);
      const firstCodeMount = (id: string) => [
        ...(code === 'run_code' ? [`${id} observe session/event`] : []), `${id} present ${code}`,
      ];
      // The chat preset mounts 0.2.1's separate list_agents entry; later versions register it with subagent control.
      expect(mounted).toEqual(version === '0.2.1' ? ['list-agents'] : []);
      // Auxiliary agents always reach their fixed allow list directly, whatever the code-mode preference.
      await artifacts.writeCodeMode(true);
      expect((await drive([{ created: 'first' }], auxiliary)).log).toEqual([`first present ${direct}`, 'first allow read,read_image,glob,grep']);

      // A fresh Host starts in direct-tool mode until Claudian writes the preference.
      await artifacts.writeCodeMode(false);
      expect(await run([{ created: 'first' }])).toEqual([`first present ${direct}`]);
      await artifacts.writeCodeMode(true);
      expect(await run([
        { created: 'first' },
        { agent: 'first', status: 'running' },
        // Edits during a turn wait for the next one; idle transitions and unchanged turns redeclare nothing.
        { write: 'native' }, { agent: 'first', status: 'idle' },
        { write: 'both' }, { agent: 'first', status: 'running' },
        { created: 'second' },
      ])).toEqual([...firstCodeMount('first'), `first captured ${code}`, `first captured ${code}`, ...firstCodeMount('second')]);
      expect(await run([
        { created: 'first' }, { created: 'second' },
        { write: 'native' }, { agent: 'first', status: 'running' },
        { agent: 'first', status: 'idle' }, { write: 'both' }, { agent: 'first', status: 'running' },
      ])).toEqual([
        ...firstCodeMount('first'), ...firstCodeMount('second'),
        `first dispose ${code}`, `first present ${direct}`, `first captured ${direct}`,
        `first dispose ${direct}`, `first present ${code}`, `first captured ${code}`,
      ]);
    }

    await artifacts.writeCodeMode(false);
    expect(await readFile(compatibility.config.codeModeFile, 'utf8')).toBe('native');
    expect(process.platform === 'win32' || ((await stat(compatibility.config.codeModeFile)).mode & 0o777) === 0o600).toBe(true);
  } finally {
    await artifacts.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(REGISTRY_VERSIONS)('keeps profile-enabled Computer Use tools and guidance confined to chat (dsh %s)', async version => {
  const artifacts = await prepareDeepSeekLaunchArtifacts();
  try {
    const patch: LaunchPatchEntry[] = JSON.parse(await readFile(artifacts.patchPath, 'utf8'));
    const presets = patch.flatMap(entry => entry.insert ?? []).filter(row => row.config?.plugins)
      .map(({ config }) => [config.id, config.plugins.filter(plugin => ['claudian-compatibility', 'tool-skill'].includes(plugin.id))]);
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
      const { createNativePluginHost } = await import(process.argv[1]);
      const results = {};
      for (const [id, rows] of JSON.parse(process.argv[2])) {
        const native = createNativePluginHost(process.argv[3]);
        for (const row of rows) {
          if (row.id === 'tool-skill') native.ctx.plugin(await native.ctx.loader.import(row.name));
          else await native.apply(await import(row.name), row.config);
        }
        const local = [];
        const agent = native.agent(id, { local });
        native.emit('agent/created', { agent });
        local.push({ name: 'cua_run_code' });
        const { tools } = agent.ctx;
        const assembly = await agent.assemble([{ name: 'deployment:persona-prefix' }, { name: 'computer-use:dsh-cua' }]);
        const skills = {};
        if (process.argv[3] === '0.3.0-rc.5') {
          const other = { name: 'other', provider: 'filesystem' };
          agent.skills = [{ name: 'computer-use', provider: 'dsh-cua' }, other];
          skills.builtIn = await native.skillCatalog(agent);
          skills.invokedBuiltIn = (await native.loadSkill(agent, 'computer-use'))?.provider;
          agent.skills = [{ name: 'computer-use', provider: 'filesystem' }, other];
          skills.project = await native.skillCatalog(agent);
          skills.invokedProject = (await native.loadSkill(agent, 'computer-use'))?.provider;
        }
        results[id] = {
          ...skills,
          declared: tools.getAll(agent).map(tool => tool.name),
          callable: ['read', 'read_image', 'glob', 'grep', 'write', 'cua_run_code'].filter(name => tools.get(name, agent)),
          sections: assembly.sections.map(section => section.name),
        };
      }
      process.stdout.write(JSON.stringify(results));
    `, NATIVE_PLUGIN_HOST, JSON.stringify(presets), version]);
    const readTools = ['read', 'read_image', 'glob', 'grep'];
    const chatTools = [...readTools, 'write', 'cua_run_code'];
    const skills = (builtIn: string[]) => version === '0.3.0-rc.5'
      ? { builtIn, invokedBuiltIn: 'dsh-cua', project: ['computer-use', 'other'], invokedProject: 'filesystem' } : {};
    const chat = {
      ...skills(['computer-use', 'other']),
      declared: chatTools, callable: chatTools,
      sections: ['deployment:persona-prefix', 'computer-use:dsh-cua', 'tool:read', 'tool:write'],
    };
    expect(JSON.parse(stdout)).toEqual({
      claudian: chat, 'claudian-code': chat,
      'claudian-read-only': {
        ...skills(['other']), declared: readTools, callable: readTools, sections: ['deployment:persona-prefix', 'tool:read'],
      },
      'claudian-passive': {
        ...(version === '0.3.0-rc.5' ? { builtIn: [], project: [] } : {}),
        declared: [], callable: [], sections: ['deployment:persona-prefix'],
      },
    });
  } finally {
    await artifacts.dispose();
  }
});

it('reports ready only once every durable store an ephemeral session could reach is guarded', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deepseek ephemeral readiness '));
  const artifacts = await prepareDeepSeekLaunchArtifacts(root);
  try {
    const patch: LaunchPatchEntry[] = JSON.parse(await readFile(artifacts.patchPath, 'utf8'));
    const row = patch.flatMap((entry) => entry.insert ?? []).find((entry) => entry.id === 'claudian-ephemeral')!;
    // Native without workspaces open: persistence, projections and spill are guarded, workspace membership is not.
    // The first readiness replacement meets a transient Windows file lock.
    await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { pathToFileURL } from 'node:url';
      const { renameSync } = fs;
      let locked = 1;
      fs.renameSync = (...args) => { if (locked-- > 0) throw Object.assign(new Error('EPERM: file in use'), { code: 'EPERM' }); return renameSync(...args); };
      syncBuiltinESMExports();
      const plugin = await import(pathToFileURL(process.argv[1]).href);
      const backend = { create: async () => ({}), open: async () => ({}), stat: async () => undefined };
      const domains = { session_projcache: { table: () => ({ put: async () => {} }) } };
      const ctx = {
        get: () => backend, on: () => () => {}, effect: () => {}, logger: { warn() {} },
        inject: (deps, apply) => { if (!deps.includes('attachments')) apply({ storageDomain: { get: name => domains[name] }, get: () => ({ saveText: async () => ({}) }), sessionController: { fork: async () => ({}) }, logger: { warn() {} }, effect: () => {} }); },
      };
      plugin.apply(ctx, JSON.parse(process.argv[2]));
    `, row.name, JSON.stringify(row.config)], { cwd: root });
    expect(JSON.parse(await readFile(row.config.readyFile, 'utf8'))).toMatchObject({ persistence: true, forkGuard: true, projectionGuard: true, spillGuard: true, workspaceGuard: false });
    expect(await artifacts.readEphemeralReady()).toBe(false);
  } finally {
    await artifacts.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('never republishes a fork token whose publication failed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deepseek fork tokens '));
  const artifacts = await prepareDeepSeekLaunchArtifacts(root);
  try {
    const patch: LaunchPatchEntry[] = JSON.parse(await readFile(artifacts.patchPath, 'utf8'));
    const { stateFile } = patch.flatMap((entry) => entry.insert ?? []).find((entry) => entry.id === 'claudian-ephemeral')!.config;
    // A non-empty directory cannot be replaced on any platform, so the offer fails and its caller never receives a withdrawal.
    await rm(stateFile, { force: true });
    await mkdir(join(stateFile, 'blocker'), { recursive: true });
    await expect(artifacts.offerEphemeralFork('saved', 4)).rejects.toThrow();
    await rm(stateFile, { recursive: true, force: true });
    const withdraw = await artifacts.offerEphemeralFork('other', 2);
    expect(JSON.parse(await readFile(stateFile, 'utf8')).forks.map((fork: { parent: string }) => fork.parent)).toEqual(['other']);
    await withdraw();
    // A later durable fork of `saved` at that checkpoint must find nothing to claim.
    expect(JSON.parse(await readFile(stateFile, 'utf8'))).toEqual({ forks: [] });
  } finally {
    await artifacts.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('appends user plugin rows to the chat presets after Claudian\'s own rows, never to auxiliary presets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deepseek extra plugins # '));
  const local = join(root, 'local #1.mjs');
  const extra = [
    { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } }, { id: 'my-plugin', name: 'my-dsh-plugin', disabled: false },
    { id: 'local', name: local }, { id: 'local-group', name: 'cordis:group', group: true, config: [{ id: 'local-child', name: local }] },
  ];
  // Native imports preset rows literally, so absolute module paths must arrive as file URLs, as native makes inserted rows.
  const launched = [...extra.slice(0, 2), { id: 'local', name: pathToFileURL(local).href },
    { ...extra[3], config: [{ id: 'local-child', name: pathToFileURL(local).href }] }];
  const own = await prepareDeepSeekLaunchArtifacts(root);
  const extended = await prepareDeepSeekLaunchArtifacts(root, extra);
  try {
    const presetRows = async (patchPath: string): Promise<Record<string, LaunchPlugin[]>> => Object.fromEntries((JSON.parse(await readFile(patchPath, 'utf8')) as LaunchPatchEntry[])
      .find((entry) => entry.insert)!.insert!.slice(1).map((entry) => [entry.config.id, entry.config.plugins]));
    const [ownRows, extendedRows] = await Promise.all([presetRows(own.patchPath), presetRows(extended.patchPath)]);
    const ids = (rows: LaunchPlugin[]) => rows.map(row => row.id);
    for (const chat of ['claudian', 'claudian-code']) {
      expect(extendedRows[chat].slice(-extra.length)).toEqual(launched);
      expect(ids(extendedRows[chat].slice(0, -extra.length))).toEqual(ids(ownRows[chat]));
    }
    for (const auxiliary of ['claudian-passive', 'claudian-read-only']) expect(ids(extendedRows[auxiliary])).toEqual(ids(ownRows[auxiliary]));
  } finally {
    await Promise.all([own.dispose(), extended.dispose()]);
    await rm(root, { recursive: true, force: true });
  }
});

// dsh 0.2.1 names a fork's source in its header; 0.2.2 omits it for ordinary forks.
it.each([...NATIVE_VERSIONS, '0.4.0-rc.1'])('keeps ephemeral sessions in process memory and out of every durable dsh store, leaving other sessions to native (dsh %s)', async version => {
  const root = await mkdtemp(join(tmpdir(), 'deepseek ephemeral '));
  const artifacts = await prepareDeepSeekLaunchArtifacts(root);
  try {
    const patch: LaunchPatchEntry[] = JSON.parse(await readFile(artifacts.patchPath, 'utf8'));
    const row = patch.flatMap((entry) => entry.insert ?? []).find((entry) => entry.id === 'claudian-ephemeral')!;
    expect(row).toMatchObject({ config: { stateFile: expect.any(String), readyFile: expect.any(String), spillRoot: expect.any(String) } });
    // dsh 0.4 consumes live events even for sessions absent from the persistence listing.
    expect(patch.find(entry => entry.id === 'session-search-sqlite')).toMatchObject({ config: { indexPath: ':memory:' } });
    // Native's own JSONL backend stays mounted; the plugin only decorates it.
    expect(patch.some((entry) => entry.id === 'session-persistence-jsonl')).toBe(false);
    expect(process.platform === 'win32' || ((await stat(row.config.stateFile)).mode & 0o777) === 0o600).toBe(true);
    expect(await artifacts.readEphemeralReady()).toBe(false);

    // Drive the bundled plugin against native service boundaries; real rc.2 probes qualify image normalization and storage.
    const script = `
      import { pathToFileURL } from 'node:url';
      import { AsyncLocalStorage } from 'node:async_hooks';
      import { mkdir, readFile, writeFile } from 'node:fs/promises';
      import { dirname, join, sep } from 'node:path';
      const plugin = await import(pathToFileURL(process.argv[1]).href);
      const config = JSON.parse(process.argv[2]);
      const out = { backend: [], projcache: [], workspaces: [], global: [], spilled: [], errors: {} };
      const backend = {
        name: 'session-persistence-jsonl',
        create: async (header, options) => { out.backend.push('create ' + header.id + (options?.inheritedEventCount ? '@' + options.inheritedEventCount : '')); return { id: header.id, native: true }; },
        open: async (id, access) => { out.backend.push('open ' + id + ' ' + access); return { id, native: true }; },
        stat: async id => { out.backend.push('stat ' + id); return undefined; },
        list: async () => ({ sessions: [] }),
      };
      const original = { create: backend.create, open: backend.open, stat: backend.stat };
      const listeners = {}; const disposers = []; const injections = [];
      const initiators = new AsyncLocalStorage();
      const agents = { currentInitiator: () => initiators.getStore() };
      const nativeHome = join(dirname(config.stateFile), 'native');
      class LocalAttachmentStore {
        constructor(ctx, config) {
          this.root = join(config.dshHome, 'objects');
          this.cacheRoot = join(config.dshHome, 'variants');
          this.imageLimits = { maxImageBytes: 1234, maxImagesPerMessage: 2 };
          this.normalizationPolicy = { maxPixels: 100, maxDimension: 10, maxBytes: 1000 };
          this.imageCompressionConcurrency = 1;
          out.attachmentConfigurations ??= []; out.attachmentConfigurations.push(config);
        }
        imageHostPath(ref) { return join(this.root, ref.attachmentId); }
        async saveImage(input) {
          const ref = { attachmentId: input.data, mediaType: input.mediaType, bytes: input.data.length };
          await mkdir(this.root, { recursive: true });
          await writeFile(join(this.root, ref.attachmentId), input.data);
          return ref;
        }
        async saveImages(inputs) { return Promise.all(inputs.map(input => this.saveImage(input))); }
        async readImage(ref) {
          try { return { ref, data: await readFile(join(this.root, ref.attachmentId), 'utf8') }; }
          catch (error) { if (error.code === 'ENOENT') throw Object.assign(new Error('missing'), { code: 'ATTACHMENT_NOT_FOUND' }); throw error; }
        }
        async readImageRequest(ref) {
          const stored = await this.readImage(ref);
          await mkdir(this.cacheRoot, { recursive: true });
          await writeFile(join(this.cacheRoot, ref.attachmentId), stored.data);
          return stored;
        }
      }
      class DeepSeekUploadIndex {
        constructor(path = join(nativeHome, 'uploads')) { this.path = path; }
        async get() { try { return await readFile(this.path, 'utf8'); } catch { return undefined; } }
        async commit(value) { await mkdir(dirname(this.path), { recursive: true }); await writeFile(this.path, value); return value; }
        async remove() {} async clear() {}
      }
      const attachments = new LocalAttachmentStore({}, { dshHome: nativeHome });
      const uploads = new DeepSeekUploadIndex();
      const sessionController = {
        async prompt(request) { await Promise.resolve(); return attachments.saveImages(request.images); },
        async attachment(request) { return attachments.readImage(request.ref); },
        // Native mints the fork's identity and creates it from the inclusive cut.
        async fork(request) {
          await Promise.resolve();
          const inheritedEventCount = request.atSeq + 1;
          const seed = Array.from({ length: inheritedEventCount }, (_, seq) => event(seq));
          seed.push({ ...event(inheritedEventCount), type: 'session/end-seed', data: { inherited: true } });
          const parentSource = version === '0.2.1' || version === '0.2.2'
            ? undefined : { sessionId: request.sessionId, endSeq: inheritedEventCount,
              ...(version === '0.4.0-rc.1' ? { continuation: seed.slice(inheritedEventCount) } : { events: seed }) };
          const handle = await backend.create(header(forkIds.shift(), {
            ...(version === '0.2.1' ? { parentSession: request.sessionId } : {}), isSeeded: true,
          }), { inheritedEventCount, parentSource });
          if (!handle.native && !parentSource) await handle.append(seed);
          return handle;
        },
      };
      const version = process.argv[4];
      const forkIds = [];
      const loader = { import: async name => name.endsWith('attachment-local') ? { LocalAttachmentStore } : { DeepSeekUploadIndex } };
      // A live parent has advanced past the requested cut.
      const sessionQuery = {
        async observeSession(id) {
          if (id !== 'saved') throw new Error('Unexpected parent ' + id);
          const events = Array.from({ length: 9 }, (_, seq) => event(seq));
          return { data: { readEvents: async (start, end) => events.slice(start, end) }, [Symbol.dispose]() { out.released = true; } };
        },
      };
      const services = { sessionQuery, sessionPersistence: backend, attachments, sessionController, agents, loader };
      const projcacheTable = { put: async key => { out.projcache.push(key); } };
      const workspaceTable = {
        put: async (key, value) => { out.workspaces.push(value.sessionIds); },
        update: async (key, fn) => { const next = fn({ path: '/vault', sessionIds: ['p'] }); out.workspaces.push(next.sessionIds); return next; },
      };
      const globalHandle = { set: async value => { out.global.push(value); } };
      const domains = { session_projcache: { table: () => projcacheTable }, workspace: { table: () => workspaceTable, global: globalHandle } };
      const spillStore = { saveText: async input => { out.spilled.push(input.owner.sessionId); return { locator: '/native/' + input.owner.sessionId, bytes: 1 }; } };
      const ctx = {
        get: name => services[name],
        on: (name, listener) => { (listeners[name] ??= []).push(listener); return () => {}; },
        effect: fn => { const dispose = fn(); if (dispose) disposers.push(dispose); },
        inject: (deps, apply) => { injections.push(Promise.resolve(apply({ ...services,
          storageDomain: { get: name => domains[name] }, get: name => name === 'spillStore' ? spillStore : services[name],
          isolate: () => ({}), logger: { warn() {} }, effect: ctx.effect,
        }))); },
        logger: { warn() {} },
      };
      for (const bad of [{}, { stateFile: 'x' }, { stateFile: 1, readyFile: 'y' }]) {
        let rejected = false;
        try { plugin.apply(ctx, bad); } catch { rejected = true; }
        if (!rejected) throw new Error('Unsafe ephemeral configuration accepted');
      }
      plugin.apply(ctx, config); await Promise.all(injections);
      const event = seq => ({ type: 'x', seq, time: 0, data: {} });
      const emit = (name, ...args) => { for (const listener of listeners[name] ?? []) listener(...args); };
      const header = (id, extra = {}) => ({ version: 4, id, createdAt: 0, isSeeded: false, ...extra });
      const attempt = async (name, run) => { try { await run(); out.errors[name] = false; } catch { out.errors[name] = true; } };

      // An ephemeral root: handle appends and live events overlap, the log stays contiguous by seq.
      const aux = await backend.create(header('claudian-ephemeral-aux'));
      await aux.append([event(0), event(1)]);
      emit('session/event', { id: 'claudian-ephemeral-aux' }, event(1));
      emit('session/event', { id: 'claudian-ephemeral-aux' }, event(2));
      await attempt('gap', () => aux.append([event(5)]));
      await attempt('second writer', () => backend.open('claudian-ephemeral-aux', 'write'));
      out.auxRead = (await (await backend.open('claudian-ephemeral-aux', 'read')).read()).events.map(e => e.seq);
      out.auxStat = await backend.stat('claudian-ephemeral-aux');
      await aux.close();
      // A closed handle releases ownership but not the log: dsh may reopen it within this process.
      out.auxReopened = (await (await backend.open('claudian-ephemeral-aux', 'write')).read(1, 1)).events.map(e => e.seq);

      // Ordinary sessions, forks and subagents stay with the mounted backend.
      await backend.create(header('saved'));
      await backend.open('saved', 'write');
      await backend.stat('saved');
      // Children of an ephemeral session (subagents, forks) are ephemeral too.
      const child = await backend.create(header('child', { parentSession: 'claudian-ephemeral-aux', origin: 'subagent' }));
      out.childNative = !!child.native;
      // Claudian's fork token makes exactly one fork of its parent at its checkpoint ephemeral.
      const forks = {};
      for (const [id, parent, inheritedEventCount] of JSON.parse(process.argv[3])) {
        forkIds.push(id);
        const handle = forks[id] = await sessionController.fork({ sessionId: parent, atSeq: inheritedEventCount - 1 });
        out[id] = handle.native ? 'native' : 'memory';
      }
      // All paths store events 0–4 and the end marker at 5 before the first live event.
      emit('session/event', { id: 'side' }, event(6));
      await forks.side.close();
      const reopened = await backend.open('side', 'write');
      const log = (await reopened.read()).events;
      out.sideLog = { seqs: log.map(e => e.seq), marker: log[5].type, inherited: reopened.inheritedEventCount, stat: (await backend.stat('side')).eventCount };
      await reopened.append([event(7)]);
      out.sideLog.appended = (await reopened.read(7)).events.map(e => e.seq);
      const subagentOfSaved = await backend.create(header('saved-subagent', { parentSession: 'saved', origin: 'subagent' }), { inheritedEventCount: 5 });
      out['saved-subagent'] = subagentOfSaved.native ? 'native' : 'memory';

      // Concurrent RPC admissions have no native initiator; tool/model work inherits the exact native Agent.
      const image = data => ({ data, mediaType: 'image/png' });
      const [temporary, saved] = await Promise.all([
        sessionController.prompt({ sessionId: 'claudian-ephemeral-aux', images: [image('temporary-input')] }),
        sessionController.prompt({ sessionId: 'saved', images: [image('durable-input')] }),
      ]);
      const derived = await initiators.run({ id: 'child' }, async () => {
        const ref = await attachments.saveImage(image('temporary-tool'));
        await attachments.readImageRequest(ref);
        await uploads.commit('ephemeral-upload');
        return { ref, path: attachments.imageHostPath(ref) };
      });
      out.inheritedImage = await initiators.run({ id: 'side' }, () => attachments.readImageRequest(saved[0]));
      out.temporaryImage = await sessionController.attachment({ sessionId: 'claudian-ephemeral-aux', ref: temporary[0] });
      out.savedImage = await sessionController.attachment({ sessionId: 'saved', ref: saved[0] });
      out.temporaryUpload = await initiators.run({ id: 'child' }, () => uploads.get());
      out.nativeUpload = await uploads.get() ?? null;
      out.derivedImage = derived;
      // Same bytes later owned by a durable session must be stored independently, never moved or deleted.
      await sessionController.prompt({ sessionId: 'saved', images: [image('temporary-input')] });
      out.nativeImages = await (await import('node:fs/promises')).readdir(attachments.root);
      out.nativeVariants = await (await import('node:fs/promises')).readdir(attachments.cacheRoot).catch(() => []);

      // Oversized tool output of an ephemeral session stays in Claudian's launch directory, removed with the Host.
      const spill = name => ({ owner: { sessionId: name }, source: { kind: 'tool', toolName: 'bash' }, suggestedName: '../bash out.txt', content: 'big output ' + name });
      out.auxSpill = await spillStore.saveText(spill('claudian-ephemeral-aux'));
      out.savedSpill = await spillStore.saveText(spill('saved'));
      // Durable dsh stores never record an ephemeral session.
      await projcacheTable.put('claudian-ephemeral-aux', {}); await projcacheTable.put('side', {}); await projcacheTable.put('saved', {});
      await workspaceTable.update('ws', record => ({ ...record, sessionIds: ['side', ...record.sessionIds, 'claudian-ephemeral-aux'] }));
      await workspaceTable.put('ws', { path: '/vault', sessionIds: ['child', 'saved'] });
      await globalHandle.set({ archivedSessionIds: ['side', 'saved'], pinnedSessionIds: ['claudian-ephemeral-aux'], workspaceIds: ['ws'] });

      for (const dispose of disposers.reverse()) await dispose();
      out.restored = backend.create === original.create && backend.open === original.open && backend.stat === original.stat;
      process.stdout.write(JSON.stringify(out));
    `;
    // Two forks of `saved` at checkpoint 4 race for one token; a fork at another checkpoint never takes it.
    const withdraw = await artifacts.offerEphemeralFork('saved', 4);
    const result = JSON.parse((await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, row.name, JSON.stringify(row.config),
      JSON.stringify([['other-cut', 'saved', 3], ['side', 'saved', 5], ['second', 'saved', 5]]), version], { cwd: root })).stdout);
    await withdraw();
    expect(JSON.parse(await readFile(row.config.stateFile, 'utf8'))).toEqual({ forks: [] });

    expect(result.auxRead).toEqual([0, 1, 2]);
    expect(result.auxStat).toMatchObject({ header: { id: 'claudian-ephemeral-aux' }, eventCount: 3 });
    expect(result.auxReopened).toEqual([1]);
    expect(result.errors).toEqual({ gap: true, 'second writer': true });
    expect(result.childNative).toBe(false);
    expect([result['other-cut'], result.side, result.second, result['saved-subagent']]).toEqual(['native', 'memory', 'native', 'native']);
    expect(result.released).toBe(version === '0.4.0-rc.1' ? true : undefined);
    expect(result.sideLog).toEqual({ seqs: [0, 1, 2, 3, 4, 5, 6], marker: 'session/end-seed', inherited: 5, stat: 7, appended: [7] });
    expect(result.backend).toEqual(['create saved', 'open saved write', 'stat saved', 'create other-cut@3', 'create second@5', 'create saved-subagent@5']);
    expect(result.projcache).toEqual(['saved']);
    expect(result.workspaces).toEqual([['p'], ['saved']]);
    expect(result.global).toEqual([{ archivedSessionIds: ['saved'], pinnedSessionIds: [], workspaceIds: ['ws'] }]);
    expect(result.restored).toBe(true);
    expect(result.temporaryImage.data).toBe('temporary-input');
    expect(result.savedImage.data).toBe('durable-input');
    expect(result.inheritedImage.data).toBe('durable-input');
    expect(result.nativeImages.sort()).toEqual(['durable-input', 'temporary-input']);
    expect(result.nativeVariants).toEqual([]);
    expect(result.temporaryUpload).toBe('ephemeral-upload');
    expect(result.nativeUpload).toBeNull();
    expect(result.derivedImage.path).not.toContain('/native/');
    expect(result.attachmentConfigurations[1]).toMatchObject({ maxImageBytes: 1234, maxImagesPerMessage: 2,
      normalizedImageMaxPixels: 100, normalizedImageMaxDimension: 10, normalizedImageMaxBytes: 1000, imageCompressionConcurrency: 1 });
    expect(result.spilled).toEqual(['saved']);
    expect(result.savedSpill.locator).toBe('/native/saved');
    expect(dirname(result.auxSpill.locator)).toBe(row.config.spillRoot);
    expect(await readFile(result.auxSpill.locator, 'utf8')).toBe('big output claudian-ephemeral-aux');
    expect(result.auxSpill).toMatchObject({ bytes: Buffer.byteLength('big output claudian-ephemeral-aux'), retrievalHint: expect.any(String) });
    expect(process.platform === 'win32' || ((await stat(result.auxSpill.locator)).mode & 0o777) === 0o600).toBe(true);
    // Every guard reported ready, so Claudian may rely on it, including attachment handling.
    expect(await artifacts.readEphemeralReady()).toBe(true);
    const ready = JSON.parse(await readFile(row.config.readyFile, 'utf8'));
    const { writeFile } = await import('node:fs/promises');
    await writeFile(row.config.readyFile, JSON.stringify({ ...ready, attachmentGuard: false }));
    expect(await artifacts.readEphemeralReady()).toBe(false);
  } finally {
    await artifacts.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

// Native runProfile ends through its SIGTERM listener, which a delivered signal never reaches on Windows (TerminateProcess).
describe('owner lifecycle tether', () => {
  it.each([
    ['runs native\'s own SIGTERM interrupt without a delivered signal', `process.on('SIGTERM', signal => { process.stdout.write(' interrupted by ' + (signal ?? 'owner')); process.exit(7); });`, 7, ' interrupted by owner'],
    ['exits cleanly when no native interrupt is registered', '', 0, ''],
  ])('ends the native process once its owner\'s end of stdin closes: %s', async (_case, interrupt, code, output) => {
    const root = await mkdtemp(join(tmpdir(), 'deepseek lifecycle '));
    const artifacts = await prepareDeepSeekLaunchArtifacts(root);
    try {
      const patch: LaunchPatchEntry[] = JSON.parse(await readFile(artifacts.patchPath, 'utf8'));
      const lifecyclePath = patch.find((entry) => entry.insert)!.insert![0].name;
      // A stand-in Host that would otherwise run indefinitely, like dsh web.
      const child = spawn(process.execPath, ['--input-type=module', '-e', `
        import { pathToFileURL } from 'node:url';
        ${interrupt}
        const plugin = await import(pathToFileURL(process.argv[1]).href);
        plugin.apply();
        setInterval(() => {}, 1000);
        process.stdout.write('ready');
      `, lifecyclePath], { stdio: ['pipe', 'pipe', 'inherit'] });
      let stdout = '';
      await new Promise<void>(resolve => child.stdout.once('data', () => resolve()));
      child.stdout.on('data', chunk => { stdout += chunk; });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
      child.stdin.end();
      expect(await exited).toEqual({ code, signal: null });
      expect(stdout).toBe(output);
    } finally {
      await artifacts.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});

it.each(['http', 'relay'])('runs the sessions plugin over %s, forwarding caller identity, re-reading the route, and cancelling calls', async transport => {
  const endpoint = new LoopbackSessionToolServer();
  const replacement = new LoopbackSessionToolServer();
  const artifacts = await prepareDeepSeekLaunchArtifacts();
  const calls: Array<{ name: string; args: unknown; callerNativeId: string }> = [];
  let stopCall = (): void => {};
  let cancelled!: () => void;
  const aborted = new Promise<void>(resolve => { cancelled = resolve; });
  try {
    const next = await replacement.registerCallRoute(async request => {
      calls.push({ name: request.name, args: request.args, callerNativeId: request.callerNativeId });
      if ((request.args as { text?: string }).text === 'hold') {
        const stopped = new Promise<void>(resolve => request.signal.addEventListener('abort', () => { cancelled(); resolve(); }, { once: true }));
        stopCall();
        await stopped;
      }
      return { isError: false, text: 'second route' };
    });
    const first = await endpoint.registerCallRoute(async request => {
      calls.push({ name: request.name, args: request.args, callerNativeId: request.callerNativeId });
      // Replace the launch file while this plugin is still loaded in the child.
      await artifacts.writeSessionToolRoute(next);
      return { isError: false, text: 'first route' };
    });
    const patch: LaunchPatchEntry[] = JSON.parse(await readFile(artifacts.patchPath, 'utf8'));
    const row = patch.find((entry) => entry.insert)!.insert!.find((entry) => entry.config?.id === 'claudian')!.config.plugins.find((entry) => entry.id === 'claudian-sessions')!;
    expect(row).toBeDefined();
    await artifacts.writeSessionToolRoute(first);
    const file = row.config.endpointFile;
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ url: first.url, routeId: first.routeId });
    const modes = await Promise.all([stat(file), stat(new URL(row.name))]);
    expect(process.platform === 'win32' || modes.every(mode => (mode.mode & 0o777) === 0o600)).toBe(true);
    const relay = {
      command: process.execPath,
      args: ['--input-type=module', '-e', `
        import { createInterface } from 'node:readline';
        const abort = new AbortController();
        process.stdin.on('end', () => abort.abort());
        let called = false;
        createInterface({ input: process.stdin }).on('line', async line => {
          if (called) process.exit(2);
          called = true;
          const body = JSON.parse(line);
          if (body.routeId || body.token) process.exit(3);
          try {
            const response = await fetch(process.env.CLAUDIAN_SESSION_TOOL_URL, {
              method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claudian-route': process.env.CLAUDIAN_SESSION_TOOL_ROUTE },
              body: line, signal: abort.signal,
            });
            if (!response.ok) process.exit(4);
            const text = await response.text();
            if (process.stdin.readableEnded) process.exit(5);
            process.stdout.write(text + '\\n', () => process.exit(0));
          } catch { process.exit(abort.signal.aborted ? 0 : 6); }
        });
      `],
      env: { CLAUDIAN_SESSION_TOOL_MODE: 'call' },
    };
    const child = promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
      if (process.env.CLAUDIAN_DEEPSEEK_SESSION_RELAY) globalThis.fetch = () => { throw new Error('WSL plugin must use its relay'); };
      const plugin = await import(process.argv[1]);
      const tools = [];
      await plugin.apply({ loader: { import: async name => {
        if (name !== '@deepseek-ai/dsh-tools') throw new Error('Unexpected native dependency');
        return { defineTool: spec => {
          if (!spec.output.schema || !spec.output.render) throw new Error('Missing output contract');
          // Native annotations permit required:true or absence, never required:false.
          for (const value of Object.values(spec.parameters)) {
            if ('required' in value && value.required !== true) throw new Error('required must be true when present');
          }
          return spec;
        } };
      } }, tools: { register: tool => tools.push(tool) } }, JSON.parse(process.argv[2]));
      const exec = { agent: { id: 'child-native' }, signal: new AbortController().signal };
      const before = await tools[0].execute({}, exec);
      const after = await tools[1].execute({ sessionId: 'target', text: 'hello' }, exec);
      const stop = new AbortController();
      process.stdin.once('data', () => stop.abort());
      const pending = tools[4].execute({ text: 'hold', profile: 'Reviewer' }, { ...exec, signal: stop.signal });
      let aborted = false;
      try { await pending; } catch { aborted = true; }
      process.stdout.write(JSON.stringify({ before, after, aborted, tools: tools.map(tool => ({ name: tool.name, timeoutMs: tool.timeoutMs, parameters: tool.parameters })) }));
    `, row.name, JSON.stringify(row.config)], { timeout: 10_000, env: { ...process.env, ...(transport === 'relay' ? { CLAUDIAN_DEEPSEEK_SESSION_RELAY: JSON.stringify(relay) } : {}) } });
    // Stop only after the real endpoint has received the call and installed its disconnect listener.
    stopCall = () => { child.child.stdin!.end('abort'); };
    const { stdout } = await child;
    const output = JSON.parse(stdout);
    expect(output).toMatchObject({ before: { text: 'first route' }, after: { text: 'second route' }, aborted: true });
    expect(output.tools.map((tool: { name: string; timeoutMs: number }) => tool.name)).toEqual(SESSION_TOOL_SPECS.map(spec => spec.name));
    expect(output.tools.every((tool: { name: string; timeoutMs: number }) => tool.timeoutMs > 0 && tool.timeoutMs <= 60_000)).toBe(true);
    // Required fields carry the native flag; optional ones omit it.
    expect(output.tools[2].parameters.sessionId).toMatchObject({ type: 'string', required: true });
    expect(output.tools[1].parameters.sessionId.required).toBe(true);
    expect(output.tools[3].parameters).toEqual({});
    expect(output.tools[4].parameters.text.required).toBe(true);
    expect(output.tools[4].parameters.profile).toEqual(expect.objectContaining({ type: 'string' }));
    expect(output.tools[1].parameters.text.required).not.toBe(true);
    await aborted;
    expect(calls).toEqual([
      { name: 'claudian_list_destinations', args: {}, callerNativeId: 'child-native' },
      { name: 'claudian_send_message', args: { sessionId: 'target', text: 'hello' }, callerNativeId: 'child-native' },
      { name: 'claudian_create_session', args: { text: 'hold', profile: 'Reviewer' }, callerNativeId: 'child-native' },
    ]);
  } finally { await endpoint.close(); await replacement.close(); await artifacts.dispose(); }
});

// Windows hosts have a real C:\Temp; WindowsHostFS models it on POSIX hosts.
it.skipIf(sep === '\\')('maps every nested launch path for Linux while retaining host files for mutations and disposal', async () => {
  createWindowsHostFS({ fs, fsPromises });
  await mkdir('C:\\Temp', { recursive: true });
  const mapper = createExecutionPathMapper({ method: 'wsl', distroName: 'Ubuntu', platformOs: 'linux', platformFamily: 'unix' });
  const artifacts = await prepareDeepSeekLaunchArtifacts('C:\\Temp', [], undefined, mapper);
  try {
    const patch: LaunchPatchEntry[] = JSON.parse(await readFile(artifacts.patchPath, 'utf8'));
    const rows = patch.flatMap(row => row.insert ?? []);
    const ephemeral = rows.find(row => row.id === 'claudian-ephemeral')!;
    const preset = rows.find(row => row.config?.id === 'claudian')!;
    const compatibility = preset.config.plugins.find(row => row.id === 'claudian-compatibility')!;
    const sessions = preset.config.plugins.find(row => row.id === 'claudian-sessions')!;
    for (const path of [rows[0].name, ephemeral.name, ...Object.values(ephemeral.config), compatibility.config.promptDirectory, compatibility.config.codeModeFile, sessions.config.endpointFile]) {
      expect(path).toMatch(/^\/mnt\/c\/Temp\/claudian-deepseek-/);
    }
    for (const row of [compatibility, sessions]) expect(row.name).toMatch(/^file:\/\/\/mnt\/c\/Temp\//);
    expect(preset.config.plugins.map(row => row.id)).toContain('tool-bash');
    expect(preset.config.plugins.map(row => row.id)).not.toContain('tool-pwsh');
    await artifacts.writePrompt('alpha', 'Linux prompt');
    await artifacts.writeCodeMode(true);
    const hostRoot = dirname(artifacts.patchPath);
    expect(await readFile(join(hostRoot, 'code-mode'), 'utf8')).toBe('both');
    const [prompt] = await readdir(join(hostRoot, 'prompts'));
    expect(await readFile(join(hostRoot, 'prompts', prompt), 'utf8')).toBe('Linux prompt');
    const withdraw = await artifacts.offerEphemeralFork('saved', 7);
    expect(JSON.parse(await readFile(join(hostRoot, 'ephemeral-forks.json'), 'utf8')).forks).toHaveLength(1);
    await withdraw();
    await artifacts.dispose();
    await expect(access(artifacts.patchPath)).rejects.toThrow();
  } finally { await artifacts.dispose(); }
});

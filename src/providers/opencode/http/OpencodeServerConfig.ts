import { randomUUID } from 'node:crypto';
import { unwatchFile, watchFile } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { buildTargetLaunchSpec } from '@/core/process/execution-target/TargetLaunchSpec';
import type { ExecutionTarget } from '@/core/process/execution-target/types';
import { runProcessProbe, WSL_PROCESS_PROBE_TIMEOUT_MS } from '@/core/process/ProcessProbe';
import { isRecord } from '@/utils/plainData';

import { opencodeEnvironment, opencodeHostPath, opencodeTargetPath } from '../runtime/OpencodeExecutionTarget';
import { parseOpencodeConfig, resolveOpencodeConfigPath, resolveOpencodePluginReferences, writeIfChanged } from '../runtime/OpencodeLaunchArtifacts';

function hostPaths(target?: ExecutionTarget) {
  return target?.method === 'wsl' ? path.win32 : path;
}

/** Writable explicit-config layer; user files are read, never edited. */
export class OpencodeServerConfig {
  private readonly agents = new Map<string, Record<string, unknown>>();
  private writes: Promise<void> = Promise.resolve();
  #state: { phase: 'open' | 'disposed' } | { phase: 'watching'; unwatch(): void } = { phase: 'open' };
  private readonly source: string | undefined;

  constructor(readonly file: string, cwd: string, private readonly environment: NodeJS.ProcessEnv, private readonly target?: ExecutionTarget) {
    this.source = target?.method === 'wsl' && environment.OPENCODE_CONFIG
      ? opencodeHostPath(path.posix.resolve(opencodeTargetPath(cwd, target), environment.OPENCODE_CONFIG.startsWith('~/') ? path.posix.join(environment.HOME!, environment.OPENCODE_CONFIG.slice(2)) : opencodeTargetPath(environment.OPENCODE_CONFIG, target)), target)
      : resolveOpencodeConfigPath(environment.OPENCODE_CONFIG, cwd);
  }

  async initialize(onError: (error: Error) => void): Promise<void> {
    await this.write();
    const source = this.source;
    if (source && this.#state.phase === 'open') {
      const watcher = () => { void this.write().catch(error => onError(error instanceof Error ? error : new Error(String(error)))); };
      watchFile(source, { persistent: false, interval: 250 }, watcher);
      this.#state = { phase: 'watching', unwatch: () => unwatchFile(source, watcher) };
    }
  }

  async add(agents: Record<string, Record<string, unknown>>): Promise<void> {
    for (const [id, agent] of Object.entries(agents)) this.agents.set(id, agent);
    await this.write();
  }

  async remove(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    for (const id of ids) this.agents.delete(id);
    await this.write();
  }

  async dispose(): Promise<void> {
    if (this.#state.phase === 'watching') this.#state.unwatch();
    this.#state = { phase: 'disposed' };
    await this.writes.catch(() => undefined);
    await fs.rm(hostPaths(this.target).dirname(this.file), { recursive: true, force: true });
  }

  private write(): Promise<void> {
    const write = this.writes.catch(() => undefined).then(async () => {
      if (this.#state.phase === 'disposed') return;
      const directory = this.source ? hostPaths(this.target).dirname(this.source) : '';
      const base = this.source
        ? await parseOpencodeConfig(await readExplicitConfig(this.source), this.source, this.environment, directory, this.target)
        : {};
      if (this.source) resolveOpencodePluginReferences(base, directory, this.target);
      const config = { ...base, agents: { ...(isRecord(base.agents) ? base.agents : {}), ...Object.fromEntries(this.agents) } };
      // File/environment substitutions have already been resolved, including user text.
      await writeIfChanged(this.file, `${JSON.stringify(config, null, 2).replace(/\{(env|file):/g, '\\u007b$1:')}\n`);
    });
    this.writes = write;
    return write;
  }
}

// WSL2 misses host writes on Windows drives. OpenCode watches the config directory
// for agent changes, so keep it on Linux and create it privately before writing via UNC.
async function createWSLConfigDirectory(cwd: string, environment: NodeJS.ProcessEnv, target: ExecutionTarget): Promise<string> {
  const directory = `/tmp/claudian-opencode-${randomUUID()}`;
  const spec = buildTargetLaunchSpec({
    target, hostCwd: cwd, env: opencodeEnvironment(environment),
    command: '/bin/mkdir', args: ['-m', '700', directory],
  });
  if (await runProcessProbe({ ...spec, cwd: spec.spawnCwd }, WSL_PROCESS_PROBE_TIMEOUT_MS) === null) {
    throw new Error('Could not create the OpenCode configuration directory in WSL.');
  }
  return opencodeHostPath(directory, target);
}

export async function createOpencodeServerConfig(cwd: string, environment: NodeJS.ProcessEnv, target?: ExecutionTarget): Promise<OpencodeServerConfig> {
  // Explicit config can contain credentials; never copy it into a synced vault.
  const root = target?.method === 'wsl'
    ? await createWSLConfigDirectory(cwd, environment, target)
    : await fs.mkdtemp(path.join(os.tmpdir(), 'claudian-opencode-'));
  try {
    const file = hostPaths(target).join(root, 'config.json');
    return new OpencodeServerConfig(file, cwd, environment, target);
  } catch (error) { await fs.rm(root, { recursive: true, force: true }); throw error; }
}

async function readExplicitConfig(source: string): Promise<string> {
  try { return await fs.readFile(source, 'utf8'); } catch { throw new Error(`Could not read OpenCode config: ${source}`); }
}

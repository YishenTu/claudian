import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { createInterface } from 'node:readline';

import { onTestFinished } from 'vitest';

import { resolveExecutionTargetAsync } from '@/core/process/execution-target/ExecutionTargetResolver';
import { buildTargetLaunchSpec } from '@/core/process/execution-target/TargetLaunchSpec';
import type { ExecutionTarget } from '@/core/process/execution-target/types';
import { createExecutionPathMapper } from '@/core/process/execution-target/WSLPathMapper';
import { ManagedStdioProcess } from '@/core/process/ManagedStdioProcess';

import { testDate } from './testClock';

// The WSL job installs these outside PATH. Unix developers can opt in with a directory of local binaries.
const directory = process.env.CLAUDIAN_NATIVE_CLI_DIR;
if (process.env.CLAUDIAN_REQUIRE_WSL === '1' && !directory) throw new Error('Missing CLAUDIAN_NATIVE_CLI_DIR in the WSL job.');
export const runNativeCLI = Boolean(directory);
export const nativeOpencodeCLI = process.env.CLAUDIAN_OPENCODE_WSL_CLI || (directory && posix.join(directory, 'opencode'));
export const localPrompt = 'Claudian local model test';
export const localReply = 'Reply from the isolated model.';

export async function nativeCLI(name: string) {
  const target = await resolveExecutionTargetAsync({ settings: { installationMethod: 'wsl', wslDistroOverride: '' } });
  const mapper = createExecutionPathMapper(target);
  const parent = target.method === 'wsl' ? mapper.toHostPath('/tmp')! : tmpdir();
  const root = await mkdtemp(join(parent, `claudian-${name}-`));
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  await Promise.all(['home', 'work', 'tmp'].map(folder => mkdir(join(root, folder))));
  const cwd = join(root, 'work');
  const targetRoot = mapper.toTargetPath(root)!;
  const cli = posix.join(directory!, name);
  // A fresh HOME alone still inherits host tokens. Only supply the variables required by this test.
  const env = {
    HOME: `${targetRoot}/home`, TMPDIR: `${targetRoot}/tmp`, XDG_CONFIG_HOME: `${targetRoot}/home/.config`,
    CI: 'true', NO_COLOR: '1', TERM: 'dumb',
    ...(target.method === 'wsl' ? {} : { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` }),
  };
  const spec = (args: string[], extra: Record<string, string> = {}) => {
    const variables = Object.entries({ PATH: '/usr/local/bin:/usr/bin:/bin', ...env, ...extra }).map(([key, value]) => `${key}=${value}`);
    const launch = buildTargetLaunchSpec({
      target, hostCwd: cwd, command: '/usr/bin/env', args: ['-i', ...variables, cli, ...args], env: {},
    });
    return { ...launch, cwd };
  };
  return { cli, env, root, cwd, targetRoot, target, spec };
}

export async function startLocalModel(
  target: ExecutionTarget,
  root: string,
  reply = localReply,
  sessionTools: 'list' | 'list-and-context' = 'list',
) {
  const file = join(root, 'model.mjs');
  const log = join(root, 'requests.jsonl');
  await copyFile(join(__dirname, 'providers', 'LocalModel.mjs'), file);
  const mapper = createExecutionPathMapper(target);
  const spec = buildTargetLaunchSpec({
    target, hostCwd: root, command: target.method === 'wsl' ? 'node' : process.execPath, env: {},
    args: [mapper.toTargetPath(file)!, mapper.toTargetPath(log)!, reply, String(Math.floor(testDate().getTime() / 1000)), sessionTools],
  });
  const model = new ManagedStdioProcess({ ...spec, cwd: root, stdinCloseGraceMs: 5000 });
  model.start();
  onTestFinished(() => model.shutdown());
  for await (const url of createInterface({ input: model.stdout })) {
    if (url.startsWith('http://127.0.0.1:')) return { url, log };
  }
  throw new Error(`Local model exited before readiness: ${model.getStderrSnapshot()}`);
}

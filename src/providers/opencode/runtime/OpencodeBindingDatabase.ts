import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { ExecutionTarget } from '@/core/process/execution-target/types';
import { createExecutionPathMapper } from '@/core/process/execution-target/WSLPathMapper';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';

import { isPathWithinRoot, isSamePath } from '../../../core/storage/pathContainment';
import type { OpencodeServerService } from '../http/OpencodeServerService';
import { opencodeTargetPath, resolveOpencodeTarget } from './OpencodeExecutionTarget';
import { resolveOpencodeDatabasePath, resolveOpencodeDataDir } from './OpencodePaths';

/** A native session locator's database: recorded identity kept apart from current permission to open it. */
export interface OpencodeBindingDatabase {
  /** The recorded database; access decisions never rewrite it. */
  readonly recorded: string | null;
  /** Where the session may be read or run; null while the recorded database is not accessible. */
  readonly accessible: string | null;
}

/**
 * The single database policy for history, model recovery, forks and execution. Without a
 * recorded database the current one is used; a recorded database is accessible only while
 * it exists and lies in a trusted OpenCode data root or is the configured `OPENCODE_DB`.
 */
export function resolveOpencodeBindingDatabase(
  recordedPath: string | null | undefined,
  environment: NodeJS.ProcessEnv,
  target?: ExecutionTarget,
): OpencodeBindingDatabase {
  const recorded = recordedPath?.trim() || null;
  if (target?.method === 'wsl') {
    try {
      const configured = resolveOpencodeDatabasePath(environment, target);
      if (!recorded) return { recorded, accessible: configured };
      if (recorded === ':memory:') return { recorded, accessible: configured === recorded ? recorded : null };
      const native = createExecutionPathMapper(target).toTargetPath(recorded);
      if (!native) return { recorded, accessible: null };
      const root = opencodeTargetPath(resolveOpencodeDataDir(environment, target), target);
      const relative = path.posix.relative(root, native);
      const trusted = (!!configured && native === opencodeTargetPath(configured, target)) || (relative !== '..' && !relative.startsWith('../') && !path.posix.isAbsolute(relative));
      return { recorded, accessible: trusted && fs.existsSync(recorded) ? recorded : null };
    } catch { return { recorded, accessible: null }; }
  }
  const configured = resolveOpencodeDatabasePath(environment);
  if (!recorded) return { recorded: null, accessible: configured };
  const home = environment.HOME?.trim() || environment.USERPROFILE?.trim() || os.homedir();
  const trustedRoots = [
    resolveOpencodeDataDir(environment),
    path.join(home, 'Library', 'Application Support', 'opencode'),
  ];
  const trusted = (!!configured && isSamePath(recorded, configured))
    || trustedRoots.some(root => isPathWithinRoot(recorded, root));
  const exists = recorded === ':memory:' || fs.existsSync(recorded);
  return { recorded, accessible: trusted && exists ? recorded : null };
}

/** Execution and rewind use the same trusted database, including after idle release. */
export async function resolveOpencodeSessionLaunch(
  host: ProviderRuntimeHost, service: OpencodeServerService, cwd: string, recordedPath?: string | null,
) {
  const cliPath = await host.resolveCliPath() ?? 'opencode';
  const target = await resolveOpencodeTarget(host.config, cwd);
  const environment = await service.targetEnvironment.resolve(target, cwd, host.environmentText, cliPath);
  const database = resolveOpencodeBindingDatabase(recordedPath, environment, target);
  return { database, launch: { cliPath, target, environment: { ...environment, ...(database.accessible ? { OPENCODE_DB: database.accessible } : {}) } } };
}

import { buildTargetLaunchSpec } from '@/core/process/execution-target/TargetLaunchSpec';
import { runProcessProbe, WSL_PROCESS_PROBE_TIMEOUT_MS } from '@/core/process/ProcessProbe';

import type { AntigravityExecutionContext } from './AntigravityExecutionContext';

/** agy takes about 0.1 s; a stuck one must not hold up shutdown. */
const CLEAN_TIMEOUT_MS = 5_000;

/**
 * Best effort: deletes a session and its subagents from the store `context` selects. ACP has no session delete, so
 * this runs agy's own command, which keeps the transcript on disk. Pass one session at a time: agy 1.6.2 refuses the
 * whole request when it does not know one of the ids.
 */
export async function deleteAntigravitySession(context: AntigravityExecutionContext, sessionId: string): Promise<void> {
  const launch = buildTargetLaunchSpec({ ...context, args: ['conversations', 'clean', '--yes', sessionId] });
  await runProcessProbe(
    { ...launch, cwd: launch.spawnCwd },
    launch.target.method === 'wsl' ? WSL_PROCESS_PROBE_TIMEOUT_MS : CLEAN_TIMEOUT_MS,
  );
}

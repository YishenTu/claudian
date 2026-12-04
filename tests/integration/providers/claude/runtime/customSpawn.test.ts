// @test-ci {"native":true}
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';

import { terminateAppProcesses } from '@/core/process/appLifetimeProcesses';
import { createCustomSpawnFunction } from '@/providers/claude/runtime/customSpawn';

// Like Claude Code with a background task alive: input has ended, yet the process keeps running.
const OUTLIVES_INPUT = 'process.stdin.resume(); process.stdin.on("end", () => {}); setInterval(() => {}, 1000);';

function launchCLI(): ChildProcess {
  const spawnCLI = createCustomSpawnFunction(process.env.PATH ?? '');
  return spawnCLI({
    command: process.execPath,
    args: ['-e', OUTLIVES_INPUT],
    cwd: process.cwd(),
    env: { ...process.env },
    signal: new AbortController().signal,
  }) as unknown as ChildProcess;
}

it('ends launched Claude Code processes with Obsidian, even after their input ended', async () => {
  const children = [launchCLI(), launchCLI()];
  const exits = children.map(child => once(child, 'exit'));
  try {
    await Promise.all(children.map(child => once(child, 'spawn')));
    // Closing a query ends input at once but delays its kill on a timer that never fires during teardown.
    children[0].stdin!.end();

    terminateAppProcesses();

    // Teardown runs no later task, so the signal must be sent before the call returns.
    expect(children.map(child => child.killed)).toEqual([true, true]);
    expect((await Promise.all(exits)).map(([, signal]) => signal)).toEqual(['SIGTERM', 'SIGTERM']);
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

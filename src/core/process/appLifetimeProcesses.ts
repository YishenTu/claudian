import type { ChildProcess } from 'child_process';

/**
 * Processes Claudian launches end with Obsidian: they carry configuration, tools and approvals that end with
 * it, and a survivor keeps writing to sessions the next launch resumes.
 *
 * Obsidian unloads no plugin on quit or reload, so asynchronous shutdown never runs there. `main.ts` calls
 * `terminateAppProcesses` from the hooks that still do. Force-quit and crashes run none and are not covered.
 */
const live = new Set<ChildProcess>();

/** Ends `child` with Obsidian unless it exits first. */
export function endWithApp(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  live.add(child);
  child.once('exit', () => live.delete(child));
  // A process that never started reports only an error.
  child.once('error', () => { if (child.pid === undefined) live.delete(child); });
}

/** Signals every live process synchronously: the window being torn down runs no later task. */
export function terminateAppProcesses(): void {
  const children = [...live];
  live.clear();
  for (const child of children) {
    try {
      child.kill('SIGTERM');
    } catch {
      // One failed signal must not spare the rest.
    }
  }
}

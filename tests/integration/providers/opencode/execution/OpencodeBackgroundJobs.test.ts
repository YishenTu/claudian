// @test-ci {"native":true,"inputs":["tests/helpers/providers/opencode/OpencodeNativePeer.cjs"]}
import { createFixture, request } from '@test/helpers/providers/opencode/OpencodeHTTPExecutionFixture';

import type { ProviderBackgroundTask, ProviderExecutionSession } from '@/core/execution';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { opencodeProviderRegistration } from '@/providers/opencode/registration';

registerProviderModules([opencodeProviderRegistration]);

/** Resolves once the session's background tasks match `predicate`. */
function tasksWhere(session: ProviderExecutionSession, predicate: (tasks: readonly ProviderBackgroundTask[]) => boolean): Promise<readonly ProviderBackgroundTask[]> {
  return new Promise(resolve => {
    const check = () => {
      const tasks = session.getBackgroundTasks?.() ?? [];
      if (!predicate(tasks)) return false;
      resolve(tasks);
      return true;
    };
    if (check()) return;
    const unsubscribe = session.onEvent(event => {
      if (event.type === 'background_tasks_changed' && check()) unsubscribe();
    });
  });
}

it('lists a shell that outlives its turn and holds the session against idle release', async () => {
  const f = await createFixture(false, undefined, 'STALE_JOB=1');
  try {
    for await (const event of f.session.execute(request('background-job')).events) { void event; }
    const tasks = await tasksWhere(f.session, list => list.length > 0);
    // The row left by an earlier server process is not live work.
    expect(tasks).toEqual([expect.objectContaining({ id: 'sh_dev', kind: 'shell', description: 'npm run dev' })]);
    expect(f.session.blocksIdleRelease?.()).toBe(true);
  } finally { await f.dispose(); }
});

it('cancels a job and drops it from the list', async () => {
  const f = await createFixture();
  try {
    for await (const event of f.session.execute(request('background-job')).events) { void event; }
    await tasksWhere(f.session, list => list.length > 0);
    await f.session.stopBackgroundTask!('sh_dev');
    expect(await tasksWhere(f.session, list => list.length === 0)).toEqual([]);
    expect(f.session.blocksIdleRelease?.()).toBe(false);
  } finally { await f.dispose(); }
});

it('keeps a shell under the subagent that started it after that subagent finished', async () => {
  const f = await createFixture();
  try {
    for await (const event of f.session.execute(request('background-job-grandchild')).events) { void event; }
    const tasks = await tasksWhere(f.session, list => list.length === 2);
    // The finished subagent is no longer listed; its shell stays its own work, not the session's.
    expect(tasks.map(task => task.id)).toEqual(['ses_child', 'sh_tail']);
    expect(tasks.find(task => task.id === 'sh_tail')).toMatchObject({ parentId: 'ses_grand' });
  } finally { await f.dispose(); }
});

it('nests a child session\'s shell under its running subagent, which shows on its spawn card', async () => {
  const f = await createFixture();
  try {
    for await (const event of f.session.execute(request('background-job-child')).events) { void event; }
    const tasks = await tasksWhere(f.session, list => list.length === 2);
    expect(tasks).toEqual([
      expect.objectContaining({ id: 'ses_child', kind: 'agent', agentId: 'ses_child', agentType: 'worker', description: 'Watch the build', toolCallId: 'tool_child' }),
      expect.objectContaining({ id: 'sh_watch', kind: 'shell', parentId: 'ses_child' }),
    ]);
    expect(tasks[0]).not.toHaveProperty('parentId');
  } finally { await f.dispose(); }
});

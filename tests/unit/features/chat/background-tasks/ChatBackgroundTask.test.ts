import { projectProviderBackgroundTasks } from '@/features/chat/background-tasks/ChatBackgroundTask';

it('nests a task under its live launcher and shows one whose launcher left the set on its own', () => {
  const tasks = projectProviderBackgroundTasks([
    { id: 'shell', kind: 'shell', description: 'npm test', parentId: 'agent', since: 2 },
    { id: 'agent', kind: 'agent', description: 'Survey', since: 1 },
    { id: 'orphan', kind: 'shell', description: 'npm run watch', parentId: 'ended-agent', since: 3 },
  ]);

  expect(tasks.map(task => [task.description, task.children.map(child => child.description)])).toEqual([
    ['Survey', ['npm test']],
    ['npm run watch', []],
  ]);
});

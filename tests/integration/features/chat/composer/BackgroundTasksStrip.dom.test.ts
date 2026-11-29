/** @vitest-environment jsdom */

import { axe } from '@test/helpers/accessibility';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { Notice } from 'obsidian';

import type { ProviderBackgroundTask } from '@/core/execution';
import { BackgroundTasksStrip, type BackgroundTasksStripSource } from '@/features/chat/composer/BackgroundTasksStrip';

let host: HTMLElement;
let strip: BackgroundTasksStrip | null;
let visibility: HTMLStyleElement;
let tasks: ProviderBackgroundTask[];

const agent: ProviderBackgroundTask = {
  id: 'agent', kind: 'agent', description: 'Survey the tests', agentType: 'Explore', toolCallId: 'tool-agent', since: testDate({ seconds: -65 }).getTime(),
};
const shell: ProviderBackgroundTask = {
  id: 'shell', kind: 'shell', description: 'npm run build', parentId: 'agent', since: testDate({ seconds: -5 }).getTime(),
};
const server: ProviderBackgroundTask = {
  id: 'server', kind: 'shell', description: 'npm run dev', since: testDate({ seconds: -1 }).getTime(),
};

function mount(source: Partial<BackgroundTasksStripSource> = {}) {
  const full: BackgroundTasksStripSource = {
    getTasks: () => tasks,
    stop: vi.fn().mockResolvedValue(undefined),
    reveal: vi.fn().mockReturnValue(true),
    enter: vi.fn().mockReturnValue(true),
    ...source,
  };
  strip = new BackgroundTasksStrip(host.createDiv(), full);
  return full;
}

const summary = () => within(host).getByRole('button', { name: /^Running/ });
/** A row's task name: the first control in the row, which opens the task. */
const rowLabel = (item: HTMLElement) => within(item).getAllByRole('button')[0]?.textContent;

beforeEach(() => {
  document.body.replaceChildren();
  // Supply the host's class-based visibility contract; jsdom does not load plugin CSS.
  visibility = document.head.appendChild(document.createElement('style'));
  visibility.textContent = '.claudian-hidden { display: none; }';
  host = document.body.createDiv();
  tasks = [];
  vi.mocked(Notice).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  strip?.destroy();
  strip = null;
  visibility.remove();
});

it('stays hidden until the session runs a background task, then summarizes it by kind', async () => {
  mount();
  expect(within(host).queryByRole('button')).toBeNull();

  tasks = [agent, shell, server];
  strip!.refresh();
  // The visible text is the accessible name; the expanded state carries the rest.
  expect(summary().textContent).toBe('Running1 agent2 shells');
  expect(summary().getAttribute('aria-expanded')).toBe('false');
  expect(within(host).queryByRole('listitem')).toBeNull();

  tasks = [];
  strip!.refresh();
  expect(within(host).queryByRole('button')).toBeNull();
  expect(await axe(host)).toHaveNoViolations();
});

it('lists each task inside the list of the agent that launched it, with its running time', async () => {
  vi.useFakeTimers({ now: testDate(), toFake: ['Date', 'setInterval', 'clearInterval'] });
  // jsdom has no layout; a shown strip has a height.
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(26);
  tasks = [server, shell, agent];
  mount();
  fireEvent.click(summary());
  const list = within(host).getByRole('list', { name: 'Background tasks' });
  // Oldest first; the shell the agent launched is in the agent's own list, not beside it.
  const top = within(list).getAllByRole('listitem').filter(item => item.parentElement === list);
  expect(top.map(rowLabel)).toEqual(['Survey the tests', 'npm run dev']);
  const launched = within(top[0]).getByRole('list');
  expect(within(launched).getAllByRole('listitem').map(rowLabel)).toEqual(['npm run build']);
  expect(within(top[0]).getByText('Explore')).toBeTruthy();
  expect(within(top[0]).getByText('1:05')).toBeTruthy();
  vi.advanceTimersByTime(2_000);
  expect(within(top[0]).getByText('1:07')).toBeTruthy();
  // A hidden strip leaves its times alone until it shows again.
  height.mockReturnValue(0);
  vi.advanceTimersByTime(3_000);
  expect(within(top[0]).getByText('1:07')).toBeTruthy();
  height.mockReturnValue(26);
  vi.advanceTimersByTime(1_000);
  expect(within(top[0]).getByText('1:11')).toBeTruthy();
  expect(summary().getAttribute('aria-expanded')).toBe('true');
  vi.useRealTimers();
  expect(await axe(host)).toHaveNoViolations();
});

it('finds the launching tool call and reports when this conversation does not show it', () => {
  tasks = [agent];
  const source = mount({ reveal: vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false) });
  fireEvent.click(summary());
  const show = within(host).getByRole('button', { name: 'Show the tool call for Survey the tests' });
  fireEvent.click(show);
  expect(source.reveal).toHaveBeenLastCalledWith('tool-agent');
  expect(Notice).not.toHaveBeenCalled();
  fireEvent.click(show);
  expect(Notice).toHaveBeenCalledExactlyOnceWith("That task's tool call is not in this conversation.");
  // A task whose tool call is unknown offers no way to find it.
  tasks = [server];
  strip!.refresh();
  expect(within(host).queryByRole('button', { name: /Show the tool call/ })).toBeNull();
});

it('opens a task from its name and reports when this conversation cannot show it', () => {
  tasks = [agent, server];
  const source = mount({ enter: vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false) });
  fireEvent.click(summary());
  fireEvent.click(within(host).getByRole('button', { name: 'Survey the tests' }));
  expect(source.enter).toHaveBeenLastCalledWith(agent);
  expect(Notice).not.toHaveBeenCalled();
  fireEvent.click(within(host).getByRole('button', { name: 'npm run dev' }));
  expect(source.enter).toHaveBeenLastCalledWith(server);
  expect(Notice).toHaveBeenCalledExactlyOnceWith("That task's tool call is not in this conversation.");
});

it('keeps focus on Stop while stopping, and hands it to the summary when the task leaves', () => {
  tasks = [agent, server];
  const stop = vi.fn(() => new Promise<void>(() => undefined));
  mount({ stop });
  fireEvent.click(summary());

  const stopButton = within(host).getByRole('button', { name: 'Stop npm run dev' });
  stopButton.focus();
  fireEvent.click(stopButton);
  expect(stop).toHaveBeenCalledExactlyOnceWith('server');
  const stopping = within(host).getByRole('button', { name: 'Stopping npm run dev' });
  expect(stopping.getAttribute('aria-disabled')).toBe('true');
  expect(document.activeElement).toBe(stopping);
  // A second press while stopping sends nothing more.
  fireEvent.click(stopping);
  expect(stop).toHaveBeenCalledTimes(1);

  // The provider reports the task ended.
  tasks = [agent];
  strip!.refresh();
  expect(within(host).queryByRole('button', { name: /npm run dev/ })).toBeNull();
  expect(document.activeElement).toBe(summary());
});

it('restores Stop and reports a failed stop only while the task still runs', async () => {
  tasks = [agent, server];
  const rejections: Array<() => void> = [];
  const stop = vi.fn(() => new Promise<void>((_resolve, reject) => { rejections.push(() => reject(new Error('refused'))); }));
  mount({ stop });
  fireEvent.click(summary());

  fireEvent.click(within(host).getByRole('button', { name: 'Stop Survey the tests' }));
  rejections.shift()!();
  await waitFor(() => expect(within(host).getByRole('button', { name: 'Stop Survey the tests' })).toBeTruthy());
  expect(Notice).toHaveBeenCalledExactlyOnceWith('Could not stop Survey the tests.');

  // A stop that fails because the task already ended is not an error to the user.
  fireEvent.click(within(host).getByRole('button', { name: 'Stop npm run dev' }));
  tasks = [agent];
  rejections.shift()!();
  await waitFor(() => expect(stop).toHaveBeenCalledTimes(2));
  await Promise.resolve();
  expect(Notice).toHaveBeenCalledTimes(1);
});

it('stays inert after it is destroyed, even when a pending stop settles', async () => {
  vi.useFakeTimers({ now: testDate(), toFake: ['Date', 'setInterval', 'clearInterval'] });
  tasks = [agent];
  let reject!: (error: Error) => void;
  const getTasks = vi.fn(() => tasks);
  mount({ getTasks, stop: () => new Promise<void>((_resolve, fail) => { reject = fail; }) });
  fireEvent.click(summary());
  fireEvent.click(within(host).getByRole('button', { name: 'Stop Survey the tests' }));
  strip!.destroy();
  const reads = getTasks.mock.calls.length;

  reject(new Error('refused'));
  await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
  strip!.refresh();
  expect(getTasks).toHaveBeenCalledTimes(reads);
  expect(Notice).not.toHaveBeenCalled();
  expect(host.textContent).toBe('');
});

it('takes keyboard focus for a task only while it is shown', () => {
  mount();
  expect(strip!.focusTask('server')).toBe(false);
  tasks = [agent, server];
  strip!.refresh();
  expect(strip!.focusTask('server')).toBe(true);
  expect(document.activeElement).toBe(summary());
  fireEvent.click(summary());
  expect(strip!.focusTask('server')).toBe(true);
  expect(document.activeElement).toBe(within(host).getByRole('button', { name: 'npm run dev' }));
});

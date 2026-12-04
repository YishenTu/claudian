/** @vitest-environment jsdom */
import { fireEvent, within } from '@testing-library/dom';

import type { SubagentInfo, SubagentProgress, ToolCallInfo } from '@/core/types';
import { type AgentDetailActions,AgentDetailView } from '@/features/chat/background-tasks/AgentDetailView';
import type { TranscriptAgent } from '@/features/chat/rendering/subagents/transcriptAgents';
import { setLocale } from '@/i18n/i18n';

const tool = (id: string, status: ToolCallInfo['status'] = 'completed', result?: string): ToolCallInfo => ({
  id, name: 'Read', input: { file_path: `${id}.md` }, status, ...(result !== undefined ? { result } : {}),
});

const nestedCall: ToolCallInfo = { id: 'nested', name: 'Agent', input: { description: 'Inner survey', prompt: 'Look' }, status: 'completed', result: 'Found' };

function agent(...runs: Partial<SubagentInfo>[]): TranscriptAgent {
  return {
    identity: 'run-0', facts: [],
    runs: runs.map((run, index) => ({
      toolCallId: `run-${index}`, key: `m-${index}/run-${index}`, position: index,
      info: { id: `run-${index}`, description: 'Review', status: 'completed', isExpanded: false, toolCalls: [], ...run },
    })),
  };
}

function mount() {
  // Renders the surface still holds, as the markdown renderer keeps each render's scope until released.
  const live = new Set<HTMLElement>();
  const render = vi.fn((el: HTMLElement, markdown: string) => { live.add(el); el.createEl('p', { text: markdown }); });
  const release = (container: HTMLElement) => { for (const el of live) if (container.contains(el)) live.delete(el); };
  const dispose = vi.fn();
  const actions: AgentDetailActions = {
    toggleFullHeight: vi.fn(), back: vi.fn(), openNested: vi.fn(),
    attachContent: vi.fn(() => ({ renderMarkdown: render, release, dispose })),
    // The provider decides which calls start agents; here, the nested Agent call.
    resolveAgentCall: call => call.id === nestedCall.id
      ? { id: call.id, description: 'Inner survey', status: 'completed', isExpanded: false, toolCalls: [], result: 'Found' }
      : null,
  };
  const view = new AgentDetailView(document.body.createDiv(), actions);
  return { view, actions, el: view.el, render, dispose, live };
}

const top = { trail: [] as string[] };

afterEach(() => {
  setLocale('en');
  document.body.replaceChildren();
});

it('shows the tools an agent called as the transcript\'s own tool cards, updated in place', () => {
  const { view, el } = mount();
  const a = tool('a', 'running');
  view.update({ ...top, agent: agent({ status: 'running', toolCalls: [a, tool('b', 'running')] }), running: true, progress: null });
  const card = el.querySelector<HTMLElement>('.claudian-tool-call[data-tool-id="a"]')!;
  const header = card.querySelector<HTMLElement>('.claudian-tool-header')!;
  fireEvent.click(header);
  header.focus();

  view.update({ ...top, agent: agent({ status: 'running', toolCalls: [tool('a', 'completed', 'A body'), tool('c', 'running')] }), running: true, progress: null });
  expect(Array.from(el.querySelectorAll<HTMLElement>('[data-tool-id]')).map(row => row.dataset.toolId)).toEqual(['a', 'c']);
  expect(el.querySelector('[data-tool-id="a"]')).toBe(card);
  expect(header.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(header);
  expect(within(card).getByText('A body')).toBeTruthy();
  // Expanding a card here leaves the transcript's own record alone.
  expect(a.isExpanded).toBeUndefined();
});

it('settles a file edit an agent made once its record does', () => {
  const { view, el } = mount();
  const write = (status: ToolCallInfo['status']): ToolCallInfo => ({ id: 'w', name: 'Write', input: { file_path: 'notes.md', content: 'x' }, status });
  view.update({ ...top, agent: agent({ status: 'running', toolCalls: [write('running')] }), running: true, progress: null });
  expect(el.querySelector('[data-tool-id="w"]')?.classList.contains('done')).toBe(false);
  view.update({ ...top, agent: agent({ status: 'running', toolCalls: [write('completed')] }), running: true, progress: null });
  expect(el.querySelectorAll('[data-tool-id="w"]')).toHaveLength(1);
  expect(el.querySelector('[data-tool-id="w"]')?.classList.contains('done')).toBe(true);
});

it('updates an agent card when a later call settles that agent, as a Codex wait does', () => {
  const { view, el, actions } = mount();
  // Codex reads a spawn's outcome from the calls after it; the spawn itself never changes.
  actions.resolveAgentCall = (call, siblings) => call.id === nestedCall.id
    ? { id: call.id, description: 'Inner survey', isExpanded: false, toolCalls: [],
      ...(siblings.some(sibling => sibling.id === 'wait') ? { status: 'completed', result: 'Found' } : { status: 'running' }) }
    : null;
  const spawn = { ...nestedCall, result: undefined };
  view.update({ ...top, agent: agent({ toolCalls: [spawn] }), running: true, progress: null });
  const card = (): HTMLElement => el.querySelector<HTMLElement>('[data-tool-id="nested"]')!;
  expect(card().querySelector('.claudian-tool-status')?.getAttribute('aria-label')).toBe('Status: running');

  view.update({ ...top, agent: agent({ toolCalls: [spawn, tool('wait')] }), running: true, progress: null });
  expect(card().querySelector('.claudian-tool-status')?.getAttribute('aria-label')).toBe('Status: completed');
});

it('shows an agent the agent started as an agent card that opens it here', () => {
  const { view, el, actions } = mount();
  view.update({ ...top, agent: agent({ toolCalls: [nestedCall] }), running: false, progress: null });
  const card = el.querySelector<HTMLElement>('[data-tool-id="nested"]')!;
  expect(card.classList.contains('claudian-agent-tool-call')).toBe(true);
  fireEvent.click(within(card).getByRole('button', { name: 'Open Inner survey in the task panel', hidden: true }));
  expect(actions.openNested).toHaveBeenCalledWith('nested');
});

it('reads like the main chat: the prompt as a user message, the tools and result as the reply', () => {
  const { view, el } = mount();
  view.update({ ...top, agent: agent({ prompt: 'Review the docs', result: 'All good', toolCalls: [tool('a')] }), running: false, progress: null });
  const user = el.querySelector<HTMLElement>('.claudian-message.claudian-message-user')!;
  expect(user.querySelector('.claudian-message-content')?.textContent).toBe('Review the docs');
  const reply = el.querySelector<HTMLElement>('.claudian-message.claudian-message-assistant > .claudian-message-content')!;
  expect(reply.querySelector('[data-tool-id="a"]')).not.toBeNull();
  expect(reply.querySelector('.claudian-text-block')?.textContent).toBe('All good');
});

it('shows the prompt and, once the agent ends, its result as markdown rendered once', () => {
  const { view, el, render } = mount();
  view.update({
    ...top, agent: agent({ status: 'running', prompt: 'Review the docs', result: 'partial' }), running: true,
    progress: { toolCallId: 'run-0', summary: 'Reading docs', toolUses: 2 },
  });
  expect(within(el).getByText('Review the docs')).toBeTruthy();
  expect(within(el).getByText('Reading docs · 2 tool uses')).toBeTruthy();
  expect(el.querySelector('.claudian-agent-detail-result')?.textContent).toBe('');

  const done = agent({ status: 'completed', prompt: 'Review the docs', result: '**All good**' });
  view.update({ ...top, agent: done, running: false, progress: null });
  view.update({ ...top, agent: done, running: false, progress: null });
  expect(el.querySelector<HTMLElement>('.claudian-agent-detail-progress')!.hidden).toBe(true);
  expect(render).toHaveBeenCalledTimes(1);
  expect(within(el).getByText('**All good**')).toBeTruthy();
});

it.each<[string, Partial<SubagentProgress>, string]>([
  ['en', { lastToolName: 'Grep', toolUses: 1, totalTokens: 999 }, 'Last tool: Grep · 1 tool use · 999 tokens'],
  ['en', { summary: 'Reading', toolUses: 3, totalTokens: 12_340, durationMs: 65_000 }, 'Reading · 3 tool uses · 12.3k tokens · 1m 5s'],
  ['en', { totalTokens: 150_600 }, '151k tokens'],
  ['zh-CN', { lastToolName: 'Grep', toolUses: 2, totalTokens: 2_000 }, '最近工具：Grep · 2 次工具调用 · 2k 个 token'],
])('words a running agent\'s progress in the %s locale', (locale, progress, expected) => {
  setLocale(locale as Parameters<typeof setLocale>[0]);
  const { view, el } = mount();
  view.update({ ...top, agent: agent({ status: 'running' }), running: true, progress: { toolCallId: 'run-0', ...progress } });
  expect(el.querySelector('.claudian-agent-detail-progress')?.textContent).toBe(expected);
});

it('labels a record that still says running after nothing tracks it as orphaned', () => {
  const { view, el } = mount();
  view.update({ ...top, agent: agent({ status: 'running' }), running: false, progress: null });
  expect(el.querySelector('.claudian-agent-detail-status')?.textContent).toBe('Orphaned');
});

it('reads a continued agent\'s runs as one conversation and hides a blank prompt', () => {
  const { view, el } = mount();
  view.update({ ...top, agent: agent({ prompt: 'First', result: 'One' }, { status: 'error', prompt: '   ', result: 'Two' }), running: false, progress: null });
  expect(within(el).queryByText(/^Run \d/)).toBeNull();
  const runs = Array.from(el.querySelectorAll<HTMLElement>('.claudian-agent-detail-run'));
  expect(runs.map(run => run.textContent)).toEqual(['FirstOne', 'Two']);
  expect(runs[1].querySelector<HTMLElement>('.claudian-agent-detail-prompt')!.hidden).toBe(true);
});

it('leads back to the task list, or to the agent that started a nested one, and never to the transcript', () => {
  const { view, el, actions } = mount();
  view.update({ ...top, agent: agent({}, {}), running: false, progress: null });
  // Named by its title rather than an aria-label, which Obsidian would show as a hover tooltip.
  expect(el.hasAttribute('aria-label')).toBe(false);
  expect(within(document.body).getByRole('region', { name: 'Review' })).toBe(el);
  expect(within(el).queryByRole('button', { name: /^Show the tool call/ })).toBeNull();
  // A listed agent leads back to the task list.
  fireEvent.click(within(el).getByRole('button', { name: 'Back to tasks' }));
  expect(actions.back).toHaveBeenCalledTimes(1);

  // Nested, the view names the agent it returns to.
  view.update({ trail: ['Outer survey'], agent: agent({}), running: false, progress: null });
  fireEvent.click(within(el).getByRole('button', { name: 'Back to Outer survey' }));
  expect(actions.back).toHaveBeenCalledTimes(2);
});

it('says a stopped agent was cancelled', () => {
  const { view, el } = mount();
  view.update({ ...top, agent: agent({ status: 'cancelled' }), running: false, progress: null });
  expect(el.querySelector('.claudian-agent-detail-status')?.textContent).toBe('Cancelled');
});

it('follows a tool its provider settles in place', () => {
  const { view, el } = mount();
  const read = tool('a', 'running');
  const running = agent({ status: 'running', toolCalls: [read] });
  view.update({ ...top, agent: running, running: true, progress: null });
  Object.assign(read, { status: 'completed', result: 'Done' });
  view.update({ ...top, agent: running, running: true, progress: null });
  expect(el.querySelector('[data-tool-id="a"] .claudian-tool-status')?.getAttribute('aria-label')).toBe('Status: completed');
});

it('reads no tool\'s payload while its agent refreshes without a change to it', () => {
  const { view } = mount();
  let reads = 0;
  // Counts every read of a tool's input, as walking or serializing it would make.
  const counted = (input: Record<string, unknown>): Record<string, unknown> => new Proxy(input, {
    get: (target, key, receiver) => { reads++; return Reflect.get(target, key, receiver); },
    ownKeys: target => { reads++; return Reflect.ownKeys(target); },
  });
  const calls = ['a', 'b', 'c'].map(id => ({ ...tool(id, 'completed', `${id} body`), input: counted({ file_path: `${id}.md`, content: 'x'.repeat(1000) }) }));
  const running = agent({ status: 'running', toolCalls: calls });
  view.update({ ...top, agent: running, running: true, progress: null });
  reads = 0;
  for (let tick = 1; tick <= 5; tick++) {
    view.update({ ...top, agent: running, running: true, progress: { toolCallId: 'run-0', toolUses: tick } });
  }
  expect(reads).toBe(0);
});

it('keeps an expanded file edit when its agent\'s record arrives copied but unchanged, as history recovery copies it', () => {
  const { view, el } = mount();
  const write: ToolCallInfo = {
    id: 'w', name: 'Write', input: { file_path: 'notes.md', content: 'x' }, status: 'completed', result: 'Wrote notes.md',
    providerPayload: { rawInput: { path: 'notes.md' } },
  };
  view.update({ ...top, agent: agent({ toolCalls: [write] }), running: false, progress: null });
  const card = el.querySelector<HTMLElement>('[data-tool-id="w"]')!;
  const header = within(card).getAllByRole('button')[0];
  fireEvent.click(header);
  expect(header.getAttribute('aria-expanded')).toBe('true');

  const copy: ToolCallInfo = { ...write, input: { ...write.input }, providerPayload: { rawInput: { path: 'notes.md' } } };
  view.update({ ...top, agent: agent({ toolCalls: [copy] }), running: false, progress: null });
  expect(el.querySelector('[data-tool-id="w"]')).toBe(card);
  expect(header.getAttribute('aria-expanded')).toBe('true');

  // A copy that does differ still redraws.
  view.update({ ...top, agent: agent({ toolCalls: [{ ...copy, input: { ...copy.input, file_path: 'other.md' } }] }), running: false, progress: null });
  expect(el.querySelector('[data-tool-id="w"]')).not.toBe(card);
  expect(el.querySelector('[data-tool-id="w"]')?.textContent).toContain('other.md');
});

it('shows every run even when a provider reuses a call id across them', () => {
  const { view, el } = mount();
  const reused = agent({ result: 'First' }, { result: 'Second' });
  view.update({ ...top, agent: { ...reused, runs: reused.runs.map(entry => ({ ...entry, toolCallId: 'call' })) }, running: false, progress: null });
  expect(Array.from(el.querySelectorAll('.claudian-agent-detail-result'), result => result.textContent)).toEqual(['First', 'Second']);
});

it('releases a result\'s render when it is replaced or its run leaves the view, as on opening another agent', () => {
  const { view, live } = mount();
  view.update({ ...top, agent: agent({ result: 'First' }), running: false, progress: null });
  view.update({ ...top, agent: agent({ result: 'Revised' }), running: false, progress: null });
  expect(Array.from(live, el => el.textContent)).toEqual(['Revised']);

  const other = agent({ result: 'Nested' });
  view.update({ ...top, agent: { ...other, runs: other.runs.map(run => ({ ...run, key: 'nested/run' })) }, running: false, progress: null });
  expect(Array.from(live, el => el.textContent)).toEqual(['Nested']);
});

it('renders content through a surface rooted in the view, released when the view closes', () => {
  const { view, actions, dispose } = mount();
  expect(actions.attachContent).toHaveBeenCalledWith(view.el);
  view.destroy();
  expect(dispose).toHaveBeenCalledTimes(1);
});

it('follows a script tool whose nested calls grow while its own status and result stay the same', () => {
  const { view, el } = mount();
  const script = (calls: number): ToolCallInfo => ({ id: 's', name: 'js', input: { code: 'await run()' }, status: 'running',
    scriptToolCalls: Array.from({ length: calls }, (_, index) => ({ name: 'Read', input: { file_path: `f${index}.md` }, status: 'completed' as const })) });
  view.update({ ...top, agent: agent({ status: 'running', toolCalls: [script(1)] }), running: true, progress: null });
  const header = el.querySelector<HTMLElement>('[data-tool-id="s"] .claudian-tool-header')!;
  fireEvent.click(header);
  const before = el.querySelector('[data-tool-id="s"]')!.textContent;
  view.update({ ...top, agent: agent({ status: 'running', toolCalls: [script(2)] }), running: true, progress: null });
  expect(el.querySelector('[data-tool-id="s"]')!.textContent).not.toBe(before);
  expect(el.querySelector('[data-tool-id="s"]')!.textContent).toContain('f1.md');
});

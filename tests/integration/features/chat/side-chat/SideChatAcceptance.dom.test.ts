/** @vitest-environment jsdom */
import '@/providers';

import { approvalDecisionOptions } from '@test/helpers/features/chat/approvalDecisionOptions';
import { createProjectsFake, projectRecord } from '@test/helpers/features/chat/ProjectsFake';
import {
  createHarness,
  releaseSideChatHarnesses,
  startSideChat,
} from '@test/helpers/features/chat/SideChatDOMHarness';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, screen, waitFor } from '@testing-library/dom';

import { resolveHostPlatformFamily } from '@/core/process/execution-target/ExecutionTargetResolver';
import { buildSystemPrompt } from '@/core/prompt/mainAgent';
import { renderProjectMemberInstructions } from '@/core/prompt/projectPrompt';
import { t } from '@/i18n/i18n';

afterEach(releaseSideChatHarnesses);

it('delivers an admitted prompt to the child even when the panel collapses during preparation', async () => {
  const harness = await createHarness();
  const started = harness.controller.handleCommandSubmission('Explore B', []);
  await waitFor(() => expect(harness.backend.sessions).toHaveLength(1));

  harness.controller.collapse();
  expect(harness.controller.destination).toBe('main');

  harness.backend.latest.establishChild('child-session');
  harness.backend.latest.complete();
  await started;

  expect(harness.backend.latest.requests[0].input).toEqual([{ text: 'Explore B', type: 'text' }]);
  // Late preparation cannot force the panel open again.
  expect(harness.controller.destination).toBe('main');
  expect(harness.composerEl.classList.contains('claudian-side-chat-expanded')).toBe(false);
  expect(screen.getByRole('button', { name: 'Side chat' })).toBeTruthy();
});

it.each([true, false])('freezes the side-chat Main Agent prompt and project text at start (live project: %s)', async live => {
  const harness = await createHarness();
  const record = projectRecord({ id: 'project-1', name: 'Launch', instructions: 'Ship the beta.' });
  const profile = await harness.plugin.profiles.save({
    name: 'Writer', description: '', prompt: 'Write clearly.', providerId: 'claude', model: 'sonnet',
    reasoning: 'high', permissionMode: 'normal',
  });
  const projects = createProjectsFake(live ? [record] : []);
  Object.assign(harness.plugin, {
    projects,
    getConversationMetadata: (id: string) => ({ id, providerId: 'claude', projectId: record.id, profileId: profile.id }),
  });
  const { started } = await startSideChat(harness);
  harness.backend.latest.establishChild('child-session');
  harness.backend.latest.complete();
  await started;

  // Later project edits, deletion or the parent leaving never reach the started side chat.
  await harness.plugin.profiles.remove(profile.id);
  projects.put({ ...record, name: 'Renamed', instructions: 'Changed.' });
  Object.assign(harness.plugin, { getConversationMetadata: (id: string) => ({ id, providerId: 'claude' }) });
  Object.assign((harness.plugin as { settings: object }).settings, { systemPrompt: 'Changed custom prompt.', userName: 'Changed user' });
  const onDelivery = vi.fn();
  const second = harness.controller.runtime!.submit({ content: 'Explore C', onDelivery });
  await waitFor(() => expect(onDelivery.mock.calls).toEqual([[true]]));
  harness.backend.latest.complete();
  await second;
  expect(onDelivery.mock.calls).toEqual([[true]]);

  const expected = {
    kind: 'main-agent',
    instructions: buildSystemPrompt({
      platformFamily: resolveHostPlatformFamily(),
      vaultPath: harness.plugin.providerHost.workingDirectory!, sessionInstructions: live ? renderProjectMemberInstructions(record) : undefined,
      profilePrompt: 'Write clearly.',
    }),
  };
  const prompts = harness.backend.latest.requests.map(request => request.configuration.systemInstructions);
  expect(prompts).toEqual([expected, expected]);
});

it('waits for readable worker context before taking a side chat snapshot', async () => {
  const h = await createHarness();
  let recovered = false;
  Object.assign(h.plugin, {
    getConversationMetadata: (id: string) => ({
      id, providerId: 'claude',
      chatMembership: recovered
        ? { phase: 'ready', role: 'worker', orchestratorId: 'owner', taskFolderPath: 'Event' }
        : { phase: 'pending', role: 'worker' },
    }),
    ensureConversationMetadataLoaded: async () => undefined,
  });
  const submitted = h.backend.nextRequest(() => true);
  const blocked = h.controller.handleCommandSubmission('Explore B', []);
  expect(await Promise.race([blocked, submitted])).toBe(false);
  expect(h.backend.sessions).toHaveLength(0);
  h.plugin.ensureConversationMetadataLoaded = async () => { recovered = true; };
  const { started } = await startSideChat(h);
  h.backend.latest.establishChild('child-session');
  h.backend.latest.complete();
  await started;
  const prompt = (await submitted).configuration.systemInstructions.instructions;
  expect(prompt).not.toContain('Event/Task.md');
  expect(prompt).toContain('a worker on a shared task');
  expect(prompt).not.toContain('set_folder');
});

it('inherits the role and project instructions without freezing live paths for an in-memory side chat', async () => {
  const harness = await createHarness();
  const project = projectRecord({ id: 'shared' });
  Object.assign(harness.plugin, {
    projects: createProjectsFake([project]),
    getConversationMetadata: (id: string) => ({
      id, providerId: 'claude', projectId: project.id,
      chatMembership: { phase: 'ready', role: 'orchestrator', orchestratorId: id, taskFolderPath: 'Shared notes' },
    }),
  });
  const { started } = await startSideChat(harness);
  harness.backend.latest.establishChild('child-session');
  harness.backend.latest.complete();
  await started;
  const prompt = harness.backend.latest.requests[0].configuration.systemInstructions.instructions;
  expect(prompt).toContain('the orchestrator for this conversation');
  expect(prompt).not.toMatch(/linked[ _]content|primary file/i);
  expect(prompt).not.toContain(project.memoryPath);
  expect(prompt).toContain(project.instructions);
  expect(prompt).not.toContain('Shared notes/Task.md');
  expect(prompt).toContain('claudian_context');
  expect(prompt).toContain('A title or folder change in a side chat affects its parent');
  expect(prompt).toContain('When switching tasks');
});

it('admits only one child per main conversation while startup is pending', async () => {
  const harness = await createHarness();
  const first = harness.controller.handleCommandSubmission('Explore B', []);
  const second = harness.controller.handleCommandSubmission('Explore C', []);
  await waitFor(() => expect(harness.backend.sessions).toHaveLength(1));
  harness.backend.latest.establishChild('child-session');
  harness.backend.latest.complete();
  await Promise.all([first, second]);

  expect(harness.backend.sessions).toHaveLength(1);
  expect(screen.getAllByRole('heading', { name: 'Side chat' })).toHaveLength(1);
});

it('keeps one composer mounted and the collapsed status bar visible for every state', async () => {
  const harness = await createHarness();
  const { started } = await startSideChat(harness);
  const composerCount = () => harness.composerEl.querySelectorAll('.claudian-input-wrapper').length;
  expect(composerCount()).toBe(1);

  harness.controller.collapse();
  const statusToggle = screen.getByRole('button', { name: 'Side chat' });
  expect(statusToggle.getAttribute('title')).toContain('Working');
  expect(composerCount()).toBe(1);

  harness.backend.latest.establishChild('child-session');
  harness.backend.latest.fail('Child history is gone', 'provider-session-missing');
  await started;

  expect(screen.getByRole('button', { name: 'Side chat' }).getAttribute('title'))
    .toContain(t('chat.executionNotices.sessionUnavailable'));
  // Errors never auto-expand the panel or change the destination.
  expect(harness.controller.destination).toBe('main');
  expect(composerCount()).toBe(1);
});

it('surfaces a collapsed side approval without changing the composer destination', async () => {
  const harness = await createHarness();
  const { started } = await startSideChat(harness);
  harness.controller.collapse();

  const native = harness.backend.latest;
  const approval = native.config.interactionPort.requestApproval({
    decisionOptions: approvalDecisionOptions(),
    description: 'Write a note', input: {}, interactionId: 'side-approval-1',
    kind: 'approval', sessionInstanceId: native.sessionInstanceId,
    toolName: 'Write', turnId: native.activeTurnId,
  }, new AbortController().signal);

  await waitFor(() => expect(
    screen.getByRole('button', { name: 'Side chat' }).getAttribute('title'),
  ).toContain('Needs input'));
  // The hidden approval never takes the composer target.
  expect(harness.controller.destination).toBe('main');

  harness.controller.expand();
  const allow = await screen.findByText('Allow once');
  fireEvent.click(allow);
  await expect(approval).resolves.toMatchObject({ value: 'Allow once' });

  native.complete();
  await started;
  expect(harness.controller.destination).toBe('side');
});

it('keeps the child on tab switching and disposes it with the parent owner', async () => {
  const harness = await createHarness();
  const { started } = await startSideChat(harness);
  harness.backend.latest.establishChild('child-session');
  harness.backend.latest.complete();
  await started;
  const native = harness.backend.latest;

  harness.controller.setTabActive(false);
  harness.controller.setTabActive(true);
  expect(harness.controller.runtime).not.toBeNull();
  expect(native.disposeCalls).toBe(0);

  await harness.controller.dispose();
  await waitFor(() => expect(native.disposeCalls).toBe(1));
  expect(harness.controller.runtime).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Side chat' })).toBeNull();
});

it('is safe to discard repeatedly and cannot be resurrected by late events', async () => {
  const harness = await createHarness();
  const { started } = await startSideChat(harness);
  const native = harness.backend.latest;

  await harness.controller.discard();
  await harness.controller.discard();
  expect(native.disposeCalls).toBe(1);
  expect(await started).toBe(true);

  native.emitSessionEvent({ type: 'commands_changed' });
  expect(harness.controller.runtime).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Side chat' })).toBeNull();
});

it.each([false, true])('shows completed side work duration and the completion timestamp (compaction: %s)', async compaction => {
  const harness = await createHarness();
  const elapsed = vi.spyOn(performance, 'now').mockReturnValue(1000);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(testDate().getTime());
  try {
    const { started } = await startSideChat(harness);
    harness.backend.latest.establishChild('child-session');
    if (compaction) harness.backend.latest.emitOutput({ type: 'context_compacted' });
    harness.backend.latest.emitText('A completed side answer.');
    elapsed.mockReturnValue(67000);
    const completedAt = testDate({ seconds: 66 });
    clock.mockReturnValue(completedAt.getTime());
    harness.backend.latest.complete();
    await started;

    expect(screen.getByText('Worked for 01:06')).toBeTruthy();
    expect(screen.getByLabelText(completedAt.toLocaleString(undefined, { hourCycle: 'h23' }))).toBeTruthy();
  } finally {
    elapsed.mockRestore();
    clock.mockRestore();
  }
});

it('keeps the side answer completed when cancellation follows native completion', async () => {
  const harness = await createHarness();
  const elapsed = vi.spyOn(performance, 'now').mockReturnValue(1000);
  try {
    const { started } = await startSideChat(harness);
    harness.backend.latest.emitText('Completed answer');
    elapsed.mockReturnValue(3000);
    harness.backend.latest.complete();
    harness.controller.cancelSide();
    await started;
    expect(screen.getByText('Worked for 00:02')).toBeTruthy();
    expect(screen.queryByText('Interrupted')).toBeNull();
  } finally {
    elapsed.mockRestore();
  }
});

it('gives the child the parent conversation\'s session tools and releases them with the child', async () => {
  const harness = await createHarness();
  const port = { list: vi.fn(), send: vi.fn(), read: vi.fn() };
  const release = vi.fn();
  const bindSessionTools = vi.fn((_conversationId: string) => ({ port, dispose: release }));
  Object.assign(harness.plugin, { bindSessionTools });
  const { started } = await startSideChat(harness);
  const native = harness.backend.latest;
  // The side chat acts for its parent session, with the same tools main chat has.
  expect(bindSessionTools.mock.calls).toEqual([['conversation-1']]);
  expect(native.config.sessionTools).toBe(port);
  native.establishChild('child-session');
  native.complete();
  await started;
  expect(release).not.toHaveBeenCalled();

  await harness.controller.discard();
  expect(native.disposeCalls).toBe(1);
  expect(release).toHaveBeenCalledTimes(1);
});

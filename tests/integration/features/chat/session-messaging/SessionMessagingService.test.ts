/** @vitest-environment jsdom */
import '@/providers';

import { deferred } from '@test/helpers/async';
import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { TEST_CODEX_CATALOG } from '@test/helpers/codexModels';
import { DEFAULT_CLAUDIAN_SETTINGS } from '@test/helpers/defaultSettings';
import { createFeatureHostFixture } from '@test/helpers/FeatureHostFixture';
import { approvalDecisionOptions } from '@test/helpers/features/chat/approvalDecisionOptions';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { createProjectsFake, projectRecord } from '@test/helpers/features/chat/ProjectsFake';
import { createReadingClaudianAPI } from '@test/helpers/features/chat/ReadingClaudianAPI';
import { createSessionRuntimePool } from '@test/helpers/features/chat/SessionRuntimePoolHarness';
import { FakeSideBackend } from '@test/helpers/features/chat/SideChatSessionHarness';
import { modelCatalogCases } from '@test/helpers/providerModelCatalogs';
import { testDate, testTime } from '@test/helpers/testClock';
import { createFile, createFolder } from '@test/helpers/vaultEntries';
import { waitFor } from '@testing-library/dom';
import { App, Notice } from 'obsidian';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import { ConversationService } from '@/app/conversations/ConversationService';
import { ProfileService } from '@/app/profiles/ProfileService';
import { ProfileStore } from '@/app/profiles/ProfileStore';
import { PinnedLinkedContentPathCoordinator } from '@/app/settings/PinnedLinkedContentPathCoordinator';
import type { ConversationPersistence } from '@/app/storage/ConversationPersistenceStore';
import { type ProviderExecutionRequest } from '@/core/execution';
import type { ProviderSessionToolPort } from '@/core/execution/ProviderSessionToolPort';
import { WEEKDAYS } from '@/core/messaging/RepeatRule';
import { decodeSessionMessage } from '@/core/messaging/sessionMessageEnvelope';
import { resolveHostPlatformFamily } from '@/core/process/execution-target/ExecutionTargetResolver';
import { buildSystemPrompt } from '@/core/prompt/mainAgent';
import { renderProjectMemberInstructions } from '@/core/prompt/projectPrompt';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { invokeSessionTool } from '@/core/session-tools/invokeSessionTool';
import type { ClaudianSettings, Conversation, ConversationMutablePatch } from '@/core/types';
import type { Profile } from '@/core/types/Profile';
import { ConversationLifecycle } from '@/features/chat/conversation/ConversationLifecycle';
import { NewSessionPicker } from '@/features/chat/scheduled/NewSessionPicker';
import { createClaudianAPI, type OpenSessionOptions } from '@/features/chat/session-messaging/ClaudianAPI';
import type { ScheduledPromptDraft } from '@/features/chat/session-messaging/ScheduledTasks';
import { SessionMessagingService } from '@/features/chat/session-messaging/SessionMessagingService';
import type { SessionSignal } from '@/features/chat/sessions/ChatSessionRuntime';
import { getSessionSettingsSnapshot } from '@/features/chat/sessions/sessionSettings';
import { VaultContentEvents } from '@/features/chat/workspace/VaultContentEvents';
import { setLocale } from '@/i18n/i18n';
import { ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';

interface SignalEntry { readonly sessionId: string; readonly signal: SessionSignal }
const isProgress = (entry: SignalEntry) => entry.signal.type === 'progress';
const isInteraction = (interactionId: string, pending: boolean) => (entry: SignalEntry) =>
  entry.signal.type === 'interaction' && entry.signal.interactionId === interactionId && entry.signal.pending === pending;

async function setup(options: {
  providerId?: string;
  syncedProfiles?: readonly Profile[];
  experimental?: boolean;
  projects?: ReturnType<typeof createProjectsFake>;
  members?: Record<string, string>;
  onTurnEnded?: (id: string) => void;
} = {}) {
  const app = new App();
  Object.assign(app.vault.adapter, { basePath: '/vault' });
  const backend = new FakeSideBackend({ providerId: options.providerId });
  vi.spyOn(ProviderRegistry, 'createExecutionBackend').mockReturnValue(backend);
  ProviderWorkspaceRegistry.register('claude', { initialize: async () => ({}) });
  // Sonnet has effort control; Haiku has none.
  const catalog = claudeCatalogFixture(['claude-sonnet-4-5', 'claude-haiku-4-5'], ['low', 'high']);
  delete (catalog.discoveredModels[1] as { supportedEffortLevels?: string[] }).supportedEffortLevels;
  let settings: ClaudianSettings = Object.assign(structuredClone(DEFAULT_CLAUDIAN_SETTINGS), {
    model: 'claude-sonnet-4-5', permissionMode: 'normal', effortLevel: 'high', excludedTags: [], allowPluginAPIActions: true,
    enableExperimentalChat: options.experimental ?? false,
    lastSelectedChatModel: { providerId: 'claude', model: 'claude-sonnet-4-5' },
    providerConfigs: { claude: catalog },
  });
  const record = (id: string, activityOffset = 0): Conversation => ({
    id, sessionId: null, providerId: 'claude', selectedModel: settings.model, title: id === 'sender' ? 'Research' : id,
    messages: [], createdAt: testDate().getTime(), lastActivityAt: testDate({ minutes: activityOffset }).getTime(),
  } as Conversation);
  // The recipient is the most recently active session; the caller is older.
  const records = new Map([['sender', -1], ['recipient', 0], ['archived', 1]].map(([id, offset]) => [id, record(id as string, offset as number)]));
  records.get('archived')!.isArchived = true;
  for (const [id, projectId] of Object.entries(options.members ?? {})) {
    records.set(id, { ...(records.get(id) ?? record(id, -2)), projectId });
  }
  const saveMetadata = vi.fn<ConversationPersistence['saveMetadata']>(async () => undefined);
  const repository = new ConversationRepository({
    providers: ProviderRegistry, providerSettings: ProviderSettingsCoordinator,
    projects: options.projects,
    taskVault: app.vault,
    getSettings: () => settings, getVaultPath: () => '/vault', onConversationDeleted: async () => undefined,
    persistence: {
      metadataReader: { revalidate: vi.fn(), load: vi.fn(), scan: vi.fn() },
      saveMetadata, deleteCurrentMetadata: async () => undefined, assignMetadataToDevice: async () => undefined,
    } as ConversationPersistence,
  });
  repository.replaceAll([...records.values()]);
  const saves: ConversationMutablePatch[] = [];
  const nativeHistory = new Map<string, Conversation['messages']>();
  const settled: string[] = [];
  const signals: SignalEntry[] = [];
  const signalWaiters = new Set<{ matches: (entry: SignalEntry) => boolean; resolve: (entry: SignalEntry) => void }>();
  /** Arm before the step that should signal; resolves with the first matching signal. */
  const nextSignal = (matches: (entry: SignalEntry) => boolean) => new Promise<SignalEntry>(resolve => {
    signalWaiters.add({ matches, resolve });
  });
  const pool = createSessionRuntimePool(() => host, {
    onTurnEnded: id => {
      settled.push(id);
      options.onTurnEnded?.(id);
    },
    onSessionSignal: (sessionId, signal) => {
      const entry = { sessionId, signal: structuredClone(signal) };
      signals.push(entry);
      for (const waiter of [...signalWaiters]) {
        if (!waiter.matches(entry)) continue;
        signalWaiters.delete(waiter);
        waiter.resolve(entry);
      }
    },
  });
  const refreshModelControls = vi.fn();
  const views = { openDraft: vi.fn(async () => undefined), openSession: vi.fn(async (_id: string, _options: OpenSessionOptions) => undefined) };
  const service = new SessionMessagingService({ getHost: () => host, getActiveConversationId: () => 'sender', refreshModelControls });
  onTestFinished(() => service.dispose());
  const fixture = await createFeatureHostFixture({ app, settings });
  const conversations = new ConversationService({
    repository, projects: options.projects,
    sessionMetadata: {
      ensureLoaded: async () => { repository.mergeMetadataConversations([...records.values()]); },
      ensureAllLoaded: async () => undefined,
    },
    pinnedLinkedContentPaths: new PinnedLinkedContentPathCoordinator(fixture.coordinator),
    nativeSessionArchives: { sync: async () => undefined },
    onConversationListChanged: () => undefined,
  });
  const host = await createChatFeatureHost({
    conversationLifecycle: new ConversationLifecycle({
      conversations, sessions: pool, projects: options.projects ?? createProjectsFake(), views: { getAllViews: () => [] },
    }),
    sessionRuntimes: pool, inbox: service.inbox, bindSessionTools: id => service.bindSessionTools(id),
    fixture,
    profiles: options.syncedProfiles
      ? new ProfileService(options.syncedProfiles, new ProfileStore(fixture.vault.files), fixture.coordinator)
      : fixture.host.profiles,
    projects: options.projects ?? createProjectsFake(),
    getConversationSummary: id => repository.getSummary(id),
    withRecoveredModel: (id, accept) => repository.withRecoveredModel(id, accept),
    getReconciledConversation: id => repository.ensureReconciled(id),
    getConversationMetadata: (id: string) => repository.getMetadataSync(id),
    // Saved transcripts stand in for native history, which a session reads back once its model is released.
    getConversationById: async (id: string) => {
      const saved = nativeHistory.get(id);
      if (!saved) return repository.loadHistory(id);
      const conversation = repository.getMetadataSync(id);
      return conversation && { ...conversation, messages: structuredClone(saved) };
    },
    getConversationList: () => repository.list(),
    loadChatParticipants: (id, path) => conversations.loadChatParticipants(id, path, sessionId => pool.isRunning(sessionId)),
    updateChatContext: (id, patch) => conversations.updateChatContext(id, patch),
    ensureConversationMetadataLoaded: ids => conversations.ensureConversationMetadataLoaded(ids),
    renameConversation: async () => undefined,
    updateConversation: async (id: string, patch: ConversationMutablePatch) => {
      saves.push(structuredClone(patch));
      if (patch.messages) nativeHistory.set(id, structuredClone(patch.messages));
      await repository.update(id, patch);
    },
    createConversation: vi.fn(async options => {
      const id = records.has('created') ? `created-${records.size}` : 'created';
      const created = { ...record(id), ...(options?.projectId ? { projectId: options.projectId } : {}) };
      records.set(created.id, created);
      return created;
    }),
    executionPersistence: {
      registerExecutionBinding() {}, releaseExecutionBinding() {},
      assertConversationExecutionAuthority: async () => undefined,
      persistExecutionSnapshot: async () => true, recordConversationActivity: async () => undefined,
    },
  });
  settings = host.settings;
  const binding = service.bindSessionTools('sender');
  return { host, pool, service, conversations, binding, records, repository, backend, saveMetadata, saves, record, refreshModelControls, settled, signals, nextSignal, views };
}
const requestText = (request: ProviderExecutionRequest) => request.input.filter(block => block.type === 'text').map(block => block.text).join('');
const signal = () => new AbortController().signal;
const modelChoice = ({ configuration }: ProviderExecutionRequest) => ({ model: configuration.model, reasoning: configuration.reasoning });
afterEach(() => { ProviderWorkspaceRegistry.clear(); vi.restoreAllMocks(); });

const listArgs = (overrides: Partial<{ includeProviders: boolean; limit: number }> = {}) => ({ includeProviders: false, limit: 50, ...overrides });

it('lists recent sessions first without creating runtimes, omitting archived records and providers', async () => {
  const h = (await setup());
  expect(await h.binding.port.list(listArgs(), signal())).toEqual({ sessions: [
    { sessionId: 'recipient', lastActivityAt: testTime(), title: 'recipient', provider: 'claude', status: 'idle', active: false },
    { sessionId: 'sender', lastActivityAt: testTime({ minutes: -1 }), title: 'Research', provider: 'claude', status: 'idle', active: true, self: true },
  ] });
  expect(await h.binding.port.list(listArgs({ limit: 1 }), signal())).toEqual({ sessions: [
    { sessionId: 'recipient', lastActivityAt: testTime(), title: 'recipient', provider: 'claude', status: 'idle', active: false },
  ], truncated: true });
  // `self` follows the calling binding, independently of the user's active view.
  expect((await h.service.bindSessionTools('recipient').port.list(listArgs(), signal())).sessions).toEqual([
    { sessionId: 'recipient', lastActivityAt: testTime(), title: 'recipient', provider: 'claude', status: 'idle', active: false, self: true },
    { sessionId: 'sender', lastActivityAt: testTime({ minutes: -1 }), title: 'Research', provider: 'claude', status: 'idle', active: true },
  ]);
  expect(h.pool.getAll()).toHaveLength(0);
  expect(h.backend.sessions).toHaveLength(0);
});

describe('project scope', () => {
  const members = { sender: 'project-1', recipient: 'project-1', archived: 'project-1', outsider: 'project-2' };
  const sessionIds = (result: { readonly sessions: readonly { sessionId: string }[] }) => result.sessions.map(session => session.sessionId);

  it('lists only the caller\'s non-archived fellow members of its live project, leaving unscoped listing unchanged', async () => {
    const h = (await setup({ members, projects: createProjectsFake([projectRecord({ id: 'project-1' }), projectRecord({ id: 'project-2' })]) }));
    const scoped = await h.binding.port.list({ ...listArgs(), project: true }, signal());
    expect(scoped.sessions).toEqual([
      { sessionId: 'recipient', lastActivityAt: testTime(), title: 'recipient', provider: 'claude', status: 'idle', active: false },
      { sessionId: 'sender', lastActivityAt: testTime({ minutes: -1 }), title: 'Research', provider: 'claude', status: 'idle', active: true, self: true },
    ]);
    expect(sessionIds(await h.binding.port.list({ ...listArgs(), project: false }, signal()))).toEqual(['recipient', 'sender', 'outsider']);
    expect(sessionIds(await h.binding.port.list(listArgs(), signal()))).toEqual(['recipient', 'sender', 'outsider']);
  });

  it.each([
    ['not a member', {}],
    ['a member of a deleted project', members],
  ])('rejects a project listing from a caller that is %s', async (_case, callerMembers) => {
    const h = (await setup({ members: callerMembers, projects: createProjectsFake([projectRecord({ id: 'project-2' })]) }));
    await expect(h.binding.port.list({ ...listArgs(), project: true }, signal())).rejects.toThrow('This session is not in a project.');
  });

  it('distinguishes a missing project from an empty project when listing by id', async () => {
    const projects = createProjectsFake([projectRecord({ id: 'empty' }), projectRecord({ id: 'past', isArchived: true })]);
    const h = await setup({ projects, members: { recipient: 'deleted' } });
    const list = (projectId: string) => h.binding.port.list({ ...listArgs(), projectId }, signal());
    await expect(list('empty')).resolves.toEqual({ sessions: [] });
    await expect(list('missing')).rejects.toThrow('Unknown project "missing". Available: empty, past');
    // Deletion leaves the old id on member sessions.
    await expect(list('deleted')).rejects.toThrow('Unknown project "deleted". Available: empty, past');
  });

  it('starts a new session in the caller\'s project', async () => {
    const project = projectRecord({ id: 'project-1' });
    const h = await setup({ members, projects: createProjectsFake([project]) });
    vi.mocked(h.host.createConversation).mockImplementation(options => h.conversations.createConversation(options));
    const first = h.backend.nextRequest(() => true);
    const { sessionId } = await h.binding.port.create({ text: 'Take this over' }, signal());
    const prompt = (await first).configuration.systemInstructions.instructions;
    h.backend.latest.complete();
    await h.pool.get(sessionId)!.turns.drain();
    expect(h.repository.getSummary(sessionId)?.projectId).toBe(project.id);
    expect(prompt).toContain(project.instructions);
    expect(prompt).not.toContain('## Role & Working Model');
  });

  it.each([
    { caller: 'orchestrator', intent: 'delegate', expected: 'worker' },
    { caller: 'orchestrator', intent: 'new_chat', expected: 'orchestrator' },
    { caller: 'orchestrator', intent: 'quick_chat', expected: undefined },
    { caller: 'worker', intent: 'delegate', expected: 'worker' },
    { caller: 'worker', intent: 'new_chat', expected: 'orchestrator' },
    { caller: 'worker', intent: 'quick_chat', expected: undefined },
    { caller: 'ordinary', intent: 'delegate', expected: undefined },
    { caller: 'ordinary', intent: 'new_chat', expected: 'orchestrator' },
    { caller: 'ordinary', intent: 'quick_chat', expected: undefined },
  ])('runs $intent in the same project (caller $caller)', async ({ caller, intent, expected }) => {
    const project = projectRecord({ id: 'project-1', memoryPath: 'Shared.md' });
    const h = await setup({ members, projects: createProjectsFake([project]), experimental: true });
    vi.mocked(h.host.createConversation).mockImplementation(options => h.conversations.createConversation(options));
    const root = await h.repository.create({ projectId: project.id, chatRole: 'orchestrator' });
    await h.conversations.updateChatContext(root.id, { taskFolderPath: 'Launch' });
    const worker = await h.repository.create({
      chatRole: 'worker', origin: { kind: 'session-tool', conversationId: root.id },
    });
    const sender = { ordinary: 'sender', orchestrator: root.id, worker: worker.id }[caller]!;
    const binding = h.service.bindSessionTools(sender);
    onTestFinished(() => binding.dispose());
    const first = h.backend.nextRequest(() => true);
    const result = await invokeSessionTool('claudian_create_session', { text: 'Plan the launch', intent }, {
      port: binding.port, toolPolicy: { kind: 'provider-default' }, signal: signal(),
    });
    expect(result.isError).toBe(false);
    const { sessionId } = JSON.parse(result.text);
    const request = await first;
    h.backend.latest.complete();
    await h.pool.get(sessionId)!.turns.drain();

    const session = h.repository.getMetadataSync(sessionId)!;
    expect(session.projectId).toBe(project.id);
    expect(session.origin).toEqual(intent === 'delegate' ? { kind: 'session-tool', conversationId: sender } : undefined);
    expect(session.chatMembership?.role).toBe(expected);
    const owner = expected === 'worker' ? root.id : expected === 'orchestrator' ? sessionId : undefined;
    expect(session.chatMembership?.orchestratorId).toBe(owner);
    const prompt = request.configuration.systemInstructions.instructions;
    expect(prompt.includes(project.memoryPath)).toBe(expected === undefined);
    expect(prompt.includes('## Role & Working Model')).toBe(expected !== undefined);
    expect(prompt.includes('## Communication & Scheduling')).toBe(expected !== undefined);
    expect(prompt.includes('the orchestrator for this conversation')).toBe(expected === 'orchestrator');
    expect(prompt.includes('a worker on a shared task')).toBe(expected === 'worker');
    expect(prompt).not.toContain('Launch/Task.md');
    expect(await contextTool(h, sessionId)({ action: 'get' })).toMatchObject({
      role: expected ?? 'quick_chat', newChatDefault: 'orchestrator',
      project: { id: project.id, memoryPath: project.memoryPath },
      notePath: expected === 'worker' ? 'Launch/Task.md' : null,
    });
    expect(requestText(request)).toContain(`session_id="${sender}"`);
    expect(requestText(request)).toContain('Plan the launch');
  });

  it('keeps New independent and ordinary when the experiment is disabled', async () => {
    const h = await setup();
    vi.mocked(h.host.createConversation).mockImplementation(options => h.conversations.createConversation(options));
    const root = await h.repository.create({ chatRole: 'orchestrator' });
    const binding = h.service.bindSessionTools(root.id);
    onTestFinished(() => binding.dispose());
    const first = h.backend.nextRequest(() => true);
    const { sessionId } = await binding.port.create({ text: 'Start over', intent: 'new_chat' }, signal());
    const request = await first;
    h.backend.latest.complete();
    await h.pool.get(sessionId)!.turns.drain();
    expect(h.repository.getMetadataSync(sessionId)?.origin).toBeUndefined();
    const prompt = request.configuration.systemInstructions.instructions;
    expect(prompt).not.toContain('## Role & Working Model');
    expect(prompt).toMatch(/new_chat.*quick_chat.*equivalent/);
    expect(prompt).not.toContain('own orchestrator');
  });

  it('rejects a conflicting worker project before creating a session instead of changing the intent', async () => {
    const target = projectRecord({ id: 'other' });
    const h = await setup({ projects: createProjectsFake([target]) });
    vi.mocked(h.host.createConversation).mockImplementation(options => h.conversations.createConversation(options));
    const root = await h.repository.create({ chatRole: 'orchestrator' });
    const binding = h.service.bindSessionTools(root.id);
    onTestFinished(() => binding.dispose());
    const before = h.repository.list();
    await expect(binding.port.create({ text: 'Review', intent: 'delegate', projectId: target.id }, signal()))
      .rejects.toThrow(/new_chat.*quick_chat/);
    expect(h.repository.list()).toEqual(before);
    expect(h.backend.sessions).toHaveLength(0);
  });

  it.each([
    { caller: 'orchestrator', requested: 'old', expected: 'old', worker: false, intent: 'quick_chat' },
    { caller: 'worker', requested: undefined, expected: 'new', worker: false, intent: 'new_chat' },
    { caller: 'worker', requested: 'new', expected: 'new', worker: true },
    { caller: 'orchestrator', requested: undefined, expected: 'new', worker: true },
    { caller: 'ordinary', requested: undefined, expected: 'new', worker: false },
  ] as const)('resolves $caller creation in $requested after an earlier project move commits', async row => {
    const { caller, requested, expected, worker } = row;
    const projects = createProjectsFake([projectRecord({ id: 'old' }), projectRecord({ id: 'new' })]);
    const h = await setup({ projects });
    const { conversations } = h;
    const root = await conversations.createConversation({
      projectId: 'old', chatRole: caller === 'ordinary' ? undefined : 'orchestrator',
    });
    if (caller !== 'ordinary') await conversations.updateChatContext(root.id, { taskFolderPath: 'Research' });
    const sender = caller === 'worker' ? await conversations.createConversation({
      chatRole: 'worker', origin: { kind: 'session-tool', conversationId: root.id },
    }) : root;
    const binding = h.service.bindSessionTools(sender.id);
    onTestFinished(() => binding.dispose());
    const saving = deferred();
    const release = deferred();
    const enqueued = deferred();
    h.saveMetadata.mockImplementationOnce(() => { saving.resolve(); return release.promise; });
    vi.mocked(h.host.createConversation).mockImplementation(options => {
      const result = conversations.createConversation(options);
      enqueued.resolve();
      return result;
    });
    const moving = conversations.setConversationsPlacement([root.id], { projectId: 'new' });
    await saving.promise;
    const first = h.backend.nextRequest(() => true);
    const creating = binding.port.create({
      text: 'Check the figures', projectId: requested, intent: 'intent' in row ? row.intent : undefined,
    }, signal());
    await enqueued.promise;
    release.resolve();
    await moving;
    const { sessionId } = await creating;
    const prompt = (await first).configuration.systemInstructions.instructions;
    h.backend.latest.complete();
    await h.pool.get(sessionId)!.turns.drain();
    expect(h.repository.getSummary(sessionId)?.projectId).toBe(expected);
    expect(prompt).toContain(projects.get(expected)!.instructions);
    expect(prompt.includes('a worker on a shared task')).toBe(worker);
    expect(await contextTool(h, sessionId)({ action: 'get' })).toMatchObject({ notePath: worker ? 'Research/Task.md' : null });
  });

  it('lists live projects on request, marking the caller\'s and omitting archived ones', async () => {
    const h = (await setup({ members, projects: createProjectsFake([
      projectRecord({ id: 'project-1', name: 'Research' }),
      projectRecord({ id: 'project-2', name: 'Writing' }),
      projectRecord({ id: 'project-3', name: 'Old', isArchived: true }),
    ]) }));
    expect((await h.binding.port.list(listArgs(), signal())).projects).toBeUndefined();
    expect((await h.binding.port.list({ ...listArgs(), includeProjects: true }, signal())).projects).toEqual([
      { projectId: 'project-1', name: 'Research', current: true },
      { projectId: 'project-2', name: 'Writing' },
    ]);
  });

  it.each([
    ['project chat', 'new_chat'],
    ['standalone orchestrator', 'quick_chat'],
    ['project orchestrator', 'new_chat'],
    ['project orchestrator', 'quick_chat'],
  ] as const)('starts work from a %s in another project with %s', async (scope, intent) => {
    const target = projectRecord({ id: 'project-2', instructions: 'Use the project glossary.' });
    const h = await setup({ members, projects: createProjectsFake([projectRecord({ id: 'project-1' }), target]), experimental: true });
    vi.mocked(h.host.createConversation).mockImplementation(options => h.repository.create(options));
    const caller = scope === 'project chat' ? 'sender' : (await h.repository.create({
      chatRole: 'orchestrator', projectId: scope === 'project orchestrator' ? 'project-1' : undefined,
    })).id;
    const binding = h.service.bindSessionTools(caller);
    const first = h.backend.nextRequest(() => true);
    const { sessionId } = await binding.port.create({ text: 'Draft the post', intent, projectId: target.id }, signal());
    const prompt = (await first).configuration.systemInstructions.instructions;
    h.backend.latest.complete();
    await h.pool.get(sessionId)!.turns.drain();
    binding.dispose();
    expect(h.host.createConversation).toHaveBeenCalledTimes(1);
    expect(h.repository.getSummary(sessionId)?.projectId).toBe(target.id);
    expect(h.repository.getMetadataSync(sessionId)?.origin).toBeUndefined();
    expect(prompt).toContain(target.instructions);
    expect(prompt.includes('the orchestrator for this conversation')).toBe(intent === 'new_chat');
    expect(prompt).not.toContain('a worker on a shared task');
  });

  it('withholds an independent chat when the explicit project is archived during creation', async () => {
    const target = projectRecord({ id: 'launch' });
    const projects = createProjectsFake([target]);
    const h = await setup({ projects });
    const root = await h.repository.create({ chatRole: 'orchestrator' });
    const binding = h.service.bindSessionTools(root.id);
    onTestFinished(() => binding.dispose());
    vi.mocked(h.host.createConversation).mockImplementation(options => {
      projects.put({ ...target, isArchived: true });
      return h.conversations.createConversation(options);
    });
    await expect(binding.port.create({ text: 'Use the project glossary', intent: 'new_chat', projectId: target.id }, signal()))
      .rejects.toThrow(/project.*unavailable/i);
    expect(h.backend.sessions).toHaveLength(0);
    expect(h.host.storage.mailbox.recipientIds).toEqual([]);
  });

  it.each([
    ['an unknown', 'project-9'],
    ['an archived', 'project-3'],
  ])('rejects %s destination project without creating a session', async (_case, projectId) => {
    const h = (await setup({ members, projects: createProjectsFake([
      projectRecord({ id: 'project-1' }), projectRecord({ id: 'project-3', isArchived: true }),
    ]) }));
    await expect(h.binding.port.create({ text: 'Draft the post', projectId }, signal()))
      .rejects.toThrow(`Unknown project "${projectId}". Available: project-1`);
    expect(h.host.createConversation).not.toHaveBeenCalled();
  });
});

it('lists enabled providers with available models, new-session defaults and reasoning, read fresh', async () => {
  const h = (await setup());
  const sonnet = 'claude-code/claude-sonnet-4-5';
  const haiku = 'claude-code/claude-haiku-4-5';
  const { providers } = await h.binding.port.list(listArgs({ includeProviders: true }), signal());
  expect(providers).toEqual([{ provider: 'claude', default: true, models: [
    { id: sonnet, default: true, reasoning: { options: ['low', 'high'], default: 'high' } },
    { id: haiku },
  ] }]);

  // A later user choice of the future-tab model is reflected by the next call.
  await h.host.mutateSettings(settings => { settings.lastSelectedChatModel = { providerId: 'claude', model: 'claude-haiku-4-5' }; });
  const fresh = await h.binding.port.list(listArgs({ includeProviders: true }), signal());
  expect(fresh.providers?.[0]?.models).toEqual([
    { id: sonnet, reasoning: { options: ['low', 'high'], default: 'high' } },
    { id: haiku, default: true },
  ]);
  expect(h.pool.getAll()).toHaveLength(0);
});

it('delivers to a cold headless recipient with its current project and caller provenance', async () => {
  const record = projectRecord({ id: 'recipient-project', instructions: 'Review the current project.' });
  const h = (await setup({ members: { recipient: record.id }, projects: createProjectsFake([record]) }));
  expect(await h.binding.port.send({ sessionId: 'recipient', text: 'Review this' }, signal()))
    .toEqual({ sessionId: 'recipient', title: 'recipient', provider: 'claude', status: 'started' });
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  expect(decodeSessionMessage(requestText(h.backend.latest.requests[0]))).toEqual({ from: 'Research', sessionId: 'sender', text: 'Review this' });
  expect(h.backend.latest.requests[0].configuration.systemInstructions).toEqual({
    kind: 'main-agent',
    instructions: buildSystemPrompt({
      platformFamily: resolveHostPlatformFamily(), vaultPath: '/vault',
      sessionInstructions: renderProjectMemberInstructions(record),
    }),
  });
  expect(h.backend.latest.config.sessionTools).toBeDefined();
  expect(h.repository.getSummary('recipient')).toMatchObject({
    selectedPermissionMode: 'manual', selectedReasoning: 'high', selectedServiceTier: 'default',
  });
  expect(h.pool.getAttachment('recipient')).toBeNull();
  h.backend.latest.complete();
  await h.pool.get('recipient')!.turns.drain();
  await waitFor(() => expect(h.saves.some(patch => patch.messages?.some(message => message.sessionMessage?.sessionId === 'sender'))).toBe(true));
});

it('keeps FIFO mailbox turns behind queued user input without consuming recovered input', async () => {
  const h = (await setup());
  const runtime = h.pool.ensure({ conversationId: 'recipient', providerId: 'claude', draftModel: null });
  // Keep the real model present while checking its unsent draft.
  await runtime.withModel(async model => {
    const sending = model.inputController.sendMessage({ content: 'User first' });
    await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
    await model.inputController.sendMessage({ content: 'User second' });
    runtime.drafts.restore('main', { content: 'Keep my draft' });
    for (const text of ['Mailbox one', 'Mailbox two']) {
      expect(await h.binding.port.send({ sessionId: 'recipient', text }, signal())).toMatchObject({ status: 'queued' });
    }
    h.backend.latest.complete();
    await sending;
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(2));
    expect(requestText(h.backend.latest.requests[1])).toContain('User second');
    h.backend.latest.complete();
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(3));
    expect(decodeSessionMessage(requestText(h.backend.latest.requests[2]))?.text).toBe('Mailbox one');
    h.backend.latest.complete();
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(4));
    expect(decodeSessionMessage(requestText(h.backend.latest.requests[3]))?.text).toBe('Mailbox two');
    h.backend.latest.complete();
    await runtime.turns.drain();
    expect(runtime.drafts.capture('main').content).toBe('Keep my draft');
  });
});

it('reads stored transcripts by id, archived included, loading metadata the deferred scan has not admitted', async () => {
  const h = (await setup());
  const time = testDate().getTime();
  h.records.get('archived')!.messages = [
    { id: 'u', role: 'user', content: 'q1', timestamp: time },
    { id: 'a', role: 'assistant', content: 'a1', timestamp: time },
  ];
  // Startup admits restored sessions only; the archived one is still waiting for the background scan.
  h.repository.replaceAll([...h.records.values()].filter(record => record.id !== 'archived'));
  const read = await h.binding.port.read({ sessionId: 'archived' }, signal());
  expect(read).toEqual({
    sessionId: 'archived', title: 'archived', provider: 'claude', status: 'idle',
    content: expect.stringContaining('ID: archived\nProvider: claude'), fromTurn: 1, toTurn: 1, totalTurns: 1,
  });
  expect(read.content).toContain('## T1 user\nq1\n\n## T1 assistant\na1');
  expect(await h.binding.port.read({ sessionId: 'archived', beforeTurn: 1 }, signal())).toMatchObject({ fromTurn: 0, toTurn: 0, totalTurns: 1 });
  await expect(h.binding.port.read({ sessionId: 'missing' }, signal())).rejects.toThrow('The session does not exist');
  expect(h.pool.getAll()).toHaveLength(0);
});

it('reads a live session from its runtime, omitting the turn still running', async () => {
  const h = (await setup());
  await h.binding.port.send({ sessionId: 'recipient', text: 'Review this' }, signal());
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  h.backend.latest.emitText('Looks good');
  expect(await h.binding.port.read({ sessionId: 'recipient' }, signal())).toMatchObject({ status: 'running', totalTurns: 0 });
  h.backend.latest.complete();
  await h.pool.get('recipient')!.turns.drain();
  // Storage is stale; only the runtime's transcript has the finished turn.
  Object.assign(h.host, { getConversationById: async (id: string) => ({ ...h.records.get(id)!, messages: [] }) });
  const read = await h.binding.port.read({ sessionId: 'recipient' }, signal());
  expect(read).toMatchObject({ status: 'idle', fromTurn: 1, toTurn: 1, totalTurns: 1 });
  expect(read.content).toContain('Review this');
  expect(read.content).toContain('## T1 assistant\nLooks good');
});

it('reports a definite drop when working directory resolution fails before handoff', async () => {
  const h = await setup();
  const runtime = h.pool.ensure({ conversationId: 'recipient', providerId: 'claude', draftModel: null });
  await runtime.withModel(async model => {
    await model.ensureExecutionInitialized();
    vi.spyOn(ProviderRegistry, 'resolveExecutionWorkspace').mockRejectedValueOnce(new Error('Unmappable workspace'));
    const receipt = await h.binding.port.send({ sessionId: 'recipient', text: 'Never submitted' }, signal());
    expect(receipt.status).toBe('started');
    await waitFor(() => expect(h.settled).toEqual(['recipient']));
    expect(h.backend.latest.requests).toEqual([]);
    expect(await h.binding.port.listProfiles(signal())).toMatchObject({
      undeliveredMessages: [{ sessionId: 'recipient', count: 1 }],
    });
    expect(model.state.messages).toEqual([]);
  });
});

it('checks the captured permission mode at handoff and the new choice for the next message', async () => {
  const h = await setup();
  const runtime = h.pool.ensure({ conversationId: 'recipient', providerId: 'claude', draftModel: null });
  await runtime.withModel(async model => {
    await model.ensureExecutionInitialized();
    const native = h.backend.latest;
    // A live child prevents changing the provider's current mode.
    native.blocksSessionMessage = mode => mode !== 'manual';
    vi.spyOn(h.host.executionPersistence, 'assertConversationExecutionAuthority').mockImplementationOnce(async () => {
      await h.host.updateConversation('recipient', { selectedPermissionMode: 'yolo' });
    });
    await h.binding.port.send({ sessionId: 'recipient', text: 'In preparation' }, signal());
    await waitFor(() => expect(native.requests).toHaveLength(1));
    expect(native.requests[0].configuration.permissionMode).toBe('manual');
    native.complete();
    await runtime.turns.drain();

    const next = await h.binding.port.send({ sessionId: 'recipient', text: 'New choice' }, signal());
    expect(next.status).toBe('queued');
    native.blocksSessionMessage = () => false;
    native.emitSessionEvent({ type: 'session_state_changed', snapshot: native.getSnapshot() });
    await waitFor(() => expect(native.requests).toHaveLength(2));
    expect(native.requests[1].configuration.permissionMode).toBe('yolo');
    native.complete();
    await runtime.turns.drain();
  });
});

it('yields to user input arriving during mailbox preparation and retries the message once', async () => {
  const h = await setup();
  const runtime = h.pool.ensure({ conversationId: 'recipient', providerId: 'claude', draftModel: null });
  await runtime.withModel(async model => {
    vi.spyOn(h.host.executionPersistence, 'assertConversationExecutionAuthority').mockImplementationOnce(async () => {
      await model.inputController.sendMessage({ content: 'User priority' });
    });
    await h.binding.port.send({ sessionId: 'recipient', text: 'Mailbox' }, signal());
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(1));
    const native = h.backend.latest;
    expect(requestText(native.requests[0])).toBe('User priority');
    native.complete();
    await waitFor(() => expect(native.requests).toHaveLength(2));
    expect(decodeSessionMessage(requestText(native.requests[1]))?.text).toBe('Mailbox');
    native.complete();
    await runtime.turns.drain();
    expect(runtime.mailbox!.hasPending).toBe(false);
    expect(await h.binding.port.listProfiles(signal())).not.toHaveProperty('undeliveredMessages');
  });
});

it('does not report a prompt as dropped when Stop beats the provider acknowledgement', async () => {
  const h = await setup();
  const runtime = h.pool.ensure({ conversationId: 'recipient', providerId: 'claude', draftModel: null });
  await runtime.withModel(async model => {
    await model.ensureExecutionInitialized();
    const native = h.backend.latest;
    native.confirmOnExecute = false;
    const first = h.backend.nextRequest(() => true);
    await h.binding.port.send({ sessionId: 'recipient', text: 'Unconfirmed' }, signal());
    await first;
    runtime.cancelTurn('user');
    await runtime.turns.drain();
    expect(await h.binding.port.listProfiles(signal())).not.toHaveProperty('undeliveredMessages');
    expect(native.requests).toHaveLength(1);
  });
});

it('holds an interrupt until background Stop finishes and delivers it ahead of later messages', async () => {
  const h = await setup();
  const runtime = h.pool.ensure({ conversationId: 'recipient', providerId: 'claude', draftModel: null });
  await runtime.withModel(async model => {
    await model.ensureExecutionInitialized();
    const native = h.backend.latest;
    let stopping = false;
    native.hasBackgroundWork = () => true;
    native.blocksSessionMessage = () => stopping;
    const changed = () => native.emitSessionEvent({ type: 'session_state_changed', snapshot: native.getSnapshot() });
    changed();
    vi.spyOn(native, 'cancel').mockImplementationOnce(() => { stopping = true; changed(); });
    const first = h.backend.nextRequest(() => true);
    const interrupt = await h.binding.port.send({ sessionId: 'recipient', text: 'Replacement', mode: 'interrupt' }, signal());
    expect(interrupt.status).toBe('interrupted');
    expect(stopping).toBe(true);
    expect(runtime.mailbox!.hasPending).toBe(true);
    await h.binding.port.send({ sessionId: 'recipient', text: 'Later' }, signal());
    expect(native.requests).toHaveLength(0);
    stopping = false;
    changed();
    expect(decodeSessionMessage(requestText(await first))?.text).toBe('Replacement');
    const next = h.backend.nextRequest(() => true);
    native.complete();
    expect(decodeSessionMessage(requestText(await next))?.text).toBe('Later');
    native.complete();
    await runtime.turns.drain();
  });
});

it('interrupts a running recipient, delivers the interrupting message next and keeps other queued messages', async () => {
  const h = (await setup());
  await h.binding.port.send({ sessionId: 'recipient', text: 'Long task' }, signal());
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  const native = h.backend.latest;
  expect(await h.binding.port.send({ sessionId: 'recipient', text: 'Later' }, signal())).toMatchObject({ status: 'queued' });
  expect(await h.binding.port.send({ sessionId: 'recipient', text: 'Do Y instead', mode: 'interrupt' }, signal()))
    .toEqual({ sessionId: 'recipient', title: 'recipient', provider: 'claude', status: 'interrupted' });
  expect(native.cancelCalls).toBe(1);
  await waitFor(() => expect(native.requests).toHaveLength(2));
  expect(decodeSessionMessage(requestText(native.requests[1]))?.text).toBe('Do Y instead');
  native.complete();
  await waitFor(() => expect(native.requests).toHaveLength(3));
  expect(decodeSessionMessage(requestText(native.requests[2]))?.text).toBe('Later');
  native.complete();
  await h.pool.get('recipient')!.turns.drain();
});

it('stops without a message, returning the user\'s queued input to the composer', async () => {
  const h = (await setup());
  const runtime = h.pool.ensure({ conversationId: 'recipient', providerId: 'claude', draftModel: null });
  await runtime.withModel(async model => {
    const sending = model.inputController.sendMessage({ content: 'User task' });
    await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
    await model.inputController.sendMessage({ content: 'User follow-up' });
    expect(await h.binding.port.send({ sessionId: 'recipient', mode: 'interrupt' }, signal())).toMatchObject({ status: 'interrupted' });
    await sending;
    await runtime.turns.drain();
    // Stopped like the user's Stop: the queued follow-up does not run; it is held for the composer.
    expect(h.backend.latest.requests).toHaveLength(1);
    expect(runtime.drafts.capture('main').content).toBe('User follow-up');
  });
  expect(await h.binding.port.send({ sessionId: 'recipient', mode: 'interrupt' }, signal())).toMatchObject({ status: 'idle' });
  expect(h.backend.latest.cancelCalls).toBe(1);
});

it('leaves the recipient running when an interrupt is cancelled as its recipient resolves', async () => {
  const h = await setup();
  await h.binding.port.send({ sessionId: 'recipient', text: 'Long task' }, signal());
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  const cancellation = new AbortController();
  const summary = h.host.getConversationSummary.bind(h.host);
  vi.spyOn(h.host, 'getConversationSummary').mockImplementation(id => {
    if (id === 'recipient') cancellation.abort();
    return summary(id);
  });
  await expect(h.binding.port.send({ sessionId: 'recipient', mode: 'interrupt' }, cancellation.signal)).rejects.toThrow();
  expect(h.backend.latest.cancelCalls).toBe(0);
  h.backend.latest.complete();
  await h.pool.get('recipient')!.turns.drain();
});

it('steers into a running turn with a sender line, and queues when the recipient cannot take a steer', async () => {
  const h = (await setup());
  // An idle recipient has no turn to steer: the message starts one instead.
  expect(await h.binding.port.send({ sessionId: 'recipient', text: 'Start', mode: 'steer' }, signal())).toMatchObject({ status: 'started' });
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  const native = h.backend.latest;
  const steers: ProviderExecutionRequest[] = [];
  Object.assign(native, { steer: async (request: ProviderExecutionRequest) => { steers.push(request); return true; } });
  expect(await h.binding.port.send({ sessionId: 'recipient', text: 'Also check X', mode: 'steer' }, signal()))
    .toEqual({ sessionId: 'recipient', title: 'recipient', provider: 'claude', status: 'steered' });
  expect(decodeSessionMessage(requestText(steers[0]))).toEqual({ from: 'Research', sessionId: 'sender', text: 'Also check X' });
  // The turn's own input echoes first; the next echo is the steer.
  native.emitOutput({ type: 'user_message_started', content: requestText(native.requests[0]), nativeUserMessageId: 'native-start' });
  native.emitOutput({ type: 'user_message_started', content: requestText(steers[0]), nativeUserMessageId: 'native-steer' });
  const model = h.pool.get('recipient')!.peekModel!;
  await waitFor(() => expect(model.state.messages.find(message => message.userMessageId === 'native-steer')).toMatchObject({
    displayContent: 'Also check X', sessionMessage: { from: 'Research', sessionId: 'sender' },
  }));
  // A provider that definitely refuses the steer leaves the message queued, never in the composer.
  Object.assign(native, { steer: async () => false });
  expect(await h.binding.port.send({ sessionId: 'recipient', text: 'Refused steer', mode: 'steer' }, signal())).toMatchObject({ status: 'queued' });
  native.complete();
  await waitFor(() => expect(native.requests).toHaveLength(2));
  expect(decodeSessionMessage(requestText(native.requests[1]))?.text).toBe('Refused steer');
  expect(h.pool.get('recipient')!.drafts.isEmpty).toBe(true);
  native.complete();
  await h.pool.get('recipient')!.turns.drain();
});

it('queues a steer while the recipient waits on a question, and never resends an uncertain steer', async () => {
  const h = (await setup());
  await h.binding.port.send({ sessionId: 'recipient', text: 'Start' }, signal());
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  const native = h.backend.latest;
  const steer = vi.fn(async (_request: ProviderExecutionRequest) => true);
  Object.assign(native, { steer });
  const port = native.config.interactionPort;
  const question = port.askUserQuestion({
    interactionId: 'q', sessionInstanceId: native.sessionInstanceId, turnId: native.activeTurnId, kind: 'question',
    input: { questions: [{ question: 'Proceed?', options: [{ label: 'Yes', description: '' }] }] },
  }, new AbortController().signal).catch(() => null);
  const model = h.pool.get('recipient')!.peekModel!;
  await waitFor(() => expect(model.hasPendingInteraction).toBe(true));
  // The user must answer first: the message waits in the mailbox instead of reaching the native steer.
  expect(await h.binding.port.send({ sessionId: 'recipient', text: 'While asking', mode: 'steer' }, signal())).toMatchObject({ status: 'queued' });
  expect(steer).not.toHaveBeenCalled();
  port.dismissInteraction('q', 'native-rejected');
  await question;
  // A steer whose handoff outcome is unknown is reported, not queued again.
  Object.assign(native, { steer: async () => { throw new Error('Transport closed'); } });
  expect(await h.binding.port.send({ sessionId: 'recipient', text: 'Lost?', mode: 'steer' }, signal())).toMatchObject({ status: 'uncertain' });
  native.complete();
  await waitFor(() => expect(native.requests).toHaveLength(2));
  expect(decodeSessionMessage(requestText(native.requests[1]))?.text).toBe('While asking');
  native.complete();
  await h.pool.get('recipient')!.turns.drain();
  expect(native.requests.map(request => decodeSessionMessage(requestText(request))?.text)).toEqual(['Start', 'While asking']);
});

it.each(['archived', 'deleted'])('discards a queued message when the recipient is %s while busy', async change => {
  const h = await setup();
  const runtime = h.pool.ensure({ conversationId: 'recipient', providerId: 'claude', draftModel: null });
  await runtime.turns.run(async () => {
    const receipt = await h.binding.port.send({ sessionId: 'recipient', text: 'Wait' }, signal());
    expect(receipt.status).toBe('queued');
    expect(h.host.storage.mailbox.recipientIds).toEqual(['recipient']);
    if (change === 'archived') await h.repository.setArchived('recipient', true);
    else await h.repository.delete('recipient');
  });
  expect(runtime.mailbox!.hasPending).toBe(false);
  expect(h.host.storage.mailbox.recipientIds).toEqual([]);
  expect(h.backend.sessions).toHaveLength(0);
  // The sender hears about it once.
  expect(await h.binding.port.listProfiles(signal())).toMatchObject({ undeliveredMessages: [{ sessionId: 'recipient', count: 1 }] });
  expect(await h.binding.port.listProfiles(signal())).not.toHaveProperty('undeliveredMessages');
});

it.each(['sender', 'archived', 'missing'])('rejects unavailable recipient %s without creating a runtime', async sessionId => {
  const h = (await setup());
  await expect(h.binding.port.send({ sessionId, text: 'Hello' }, signal())).rejects.toThrow();
  expect(h.pool.getAll()).toHaveLength(0);
});

it.each([
  ['an unknown provider', { provider: 'nope', model: 'm' }, /^Unknown or disabled provider "nope"\. Available: claude$/],
  ['an unavailable model', { model: 'unavailable' },
    /^Unknown model "unavailable" for claude\. Available: claude-code\/claude-sonnet-4-5, claude-code\/claude-haiku-4-5$/],
  ['an unsupported reasoning level', { model: 'claude-sonnet-4-5', reasoning: 'max' },
    /^Unknown reasoning "max" for claude model claude-code\/claude-sonnet-4-5\. Available: low, high$/],
  ['reasoning for a model without effort control', { model: 'claude-haiku-4-5', reasoning: 'low' },
    /^Model claude-code\/claude-haiku-4-5 for claude has no reasoning control\.$/],
])('rejects %s before creating a shell, listing the valid options', async (_label, choice, error) => {
  const h = (await setup());
  await expect(h.binding.port.create({ text: 'Hello', ...choice }, signal())).rejects.toThrow(error);
  expect(h.host.createConversation).not.toHaveBeenCalled();
});

it('filters archived sessions by project and title before paging, with no upper limit', async () => {
  const h = await setup({
    members: { archived: 'other', recipient: 'other' },
    projects: createProjectsFake([projectRecord({ id: 'other', isArchived: true })]),
  });
  const options = { projectId: 'other', includeArchived: true, query: ' CH ', limit: 300 };
  const result = await invokeSessionTool('claudian_list_destinations', options, { port: h.binding.port, signal: signal(), toolPolicy: { kind: 'provider-default' } });
  expect(JSON.parse(result.text).sessions).toEqual([expect.objectContaining({
    sessionId: 'archived', archived: true, lastActivityAt: testTime({ minutes: 1 }),
  })]);
  const api = createReadingClaudianAPI(h.service);
  expect(await api.listSessions(options)).toEqual(JSON.parse(result.text));
  await expect(api.listSessions({ projectId: 'missing' })).rejects.toThrow(/Unknown project/);
  await expect(api.listSessions({ projectId: ' ' })).rejects.toThrow(/projectId/);
  await expect(api.listSessions({ query: 1 as unknown as string })).rejects.toThrow(/query/);
  await expect(api.listSessions({ includeArchived: 'no' as unknown as boolean })).rejects.toThrow(/includeArchived/);
});

it('returns 50 matches by default and can return more than 200 through the plugin API', async () => {
  const members = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`note-${i}`, 'notes']));
  const h = await setup({ members, projects: createProjectsFake([projectRecord({ id: 'notes' })]) });
  const api = createReadingClaudianAPI(h.service);
  const recent = await api.listSessions();
  expect(recent.sessions).toHaveLength(50);
  expect(recent.truncated).toBe(true);
  const all = await api.listSessions({ projectId: 'notes', limit: 201 });
  expect(all.sessions).toHaveLength(201);
  expect(all.truncated).toBeUndefined();
});

it('marks every synced duplicate unavailable and excludes them from usable names', async () => {
  const profile = {
    description: '', prompt: '', providerId: 'claude', model: 'claude-sonnet-4-5', reasoning: 'low', permissionMode: 'normal',
  };
  const h = await setup({ syncedProfiles: [
    { ...profile, id: 'first', name: 'Writer' },
    { ...profile, id: 'second', name: 'WRITER' },
    { ...profile, id: 'third', name: 'Editor' },
  ] });
  const { profiles } = await h.binding.port.listProfiles(signal());
  const reason = /several profiles share.*ask the user to rename one/i;
  expect(profiles).toHaveLength(3);
  for (const name of ['Writer', 'WRITER']) {
    expect(profiles.find(item => item.name === name)?.unavailable).toMatch(reason);
  }
  const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
  const error = /several profiles share.*ask the user to rename one.*Available: Editor$/i;
  const options = { profile: 'writer', text: 'Check' };
  await expect(h.binding.port.create(options, signal())).rejects.toThrow(error);
  await expect(api.createSession(options)).rejects.toThrow(error);
  await expect(api.openDraft(options)).rejects.toThrow(error);
  expect(h.views.openDraft).not.toHaveBeenCalled();
  expect(h.host.createConversation).not.toHaveBeenCalled();
});

async function setupReviewer(options: Parameters<typeof setup>[0] = {}) {
  const h = await setup(options);
  await h.host.mutateSettings(settings => { settings.lastSelectedChatModel = { providerId: 'claude', model: 'claude-haiku-4-5' }; });
  setLocale('zh-CN');
  onTestFinished(() => { setLocale('en'); });
  const setupOptions = { model: 'claude-code/claude-sonnet-4-5', reasoning: 'low', permissionMode: 'yolo' };
  const profile = await h.host.profiles.save({
    name: 'Reviewer', description: 'Reviews notes', prompt: 'Private review rules', providerId: 'claude', ...setupOptions,
  });
  return { h, profile, setupOptions };
}

it.each(['delegate', 'new_chat', 'quick_chat'] as const)('uses the designated profile for %s, retaining instructions on a model override', async intent => {
  const { h, profile } = await setupReviewer({ experimental: true });
  const worker = await h.host.profiles.save({ ...profile, id: undefined, name: 'Assistant', description: '', prompt: 'Private worker rules' });
  await h.host.mutateSettings(settings => {
    settings.newChatProfileId = profile.id;
    settings.delegationFallbackProfileId = worker.id;
  });
  vi.mocked(h.host.createConversation).mockImplementation(options => h.repository.create(options));
  const first = h.backend.nextRequest(() => true);
  const { sessionId } = await h.binding.port.create({ text: 'Check', intent, model: 'claude-haiku-4-5' }, signal());
  const selected = intent === 'delegate' ? worker : profile;
  expect(h.saveMetadata.mock.calls[0][0]).toMatchObject({ profileId: selected.id, selectedPermissionMode: 'yolo' });
  const request = await first;
  h.backend.latest.complete();
  await h.pool.get(sessionId)!.turns.drain();
  expect(request.configuration.model).toContain('haiku');
  const prompt = request.configuration.systemInstructions.instructions;
  expect(prompt).toContain(selected.prompt);
  expect(prompt).not.toContain(profile.description);
  expect(prompt).not.toContain('## Delegation profiles');
  expect(prompt).toContain('claudian_list_profiles');
  expect(prompt.includes(profile.prompt)).toBe(intent !== 'delegate');
});

it('honors a model-only request on another enabled provider while keeping the preferred profile', async () => {
  const { h, profile } = await setupReviewer();
  await h.host.profiles.setPreference('newChatProfileId', profile.id);
  const entry = modelCatalogCases.find(candidate => candidate.id === 'opencode')!;
  await h.host.mutateSettings(settings => entry.populate(settings));
  const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
  await api.openDraft({ model: entry.selected });
  expect(h.views.openDraft).toHaveBeenCalledWith(expect.objectContaining({
    choice: expect.objectContaining({ id: profile.id, providerId: entry.id, model: entry.selected }),
  }));
});

it('allows an available model override for a saved profile whose model retired', async () => {
  const { h, profile } = await setupReviewer();
  await h.host.profiles.save({ ...profile, model: 'gone' });
  const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
  await api.openDraft({ profile: profile.name, model: profile.model });
  expect(h.views.openDraft).toHaveBeenCalledWith(expect.objectContaining({
    choice: expect.objectContaining({ id: profile.id, model: profile.model, permissionMode: profile.permissionMode }),
  }));
});

it.each([true, false])('reports the profile effort for compatible alternative models (original available: %s)', async available => {
  const { h, profile } = await setupReviewer();
  await h.host.profiles.setPreference('newChatProfileId', profile.id);
  await h.host.mutateSettings(settings => {
    settings.providerConfigs.claude = claudeCatalogFixture(['claude-sonnet-4-5', 'claude-opus-4-5'], ['low', 'high']);
  });
  if (!available) await h.host.profiles.save({ ...profile, model: 'retired' });
  const { providers } = await h.service.listSessionOptions();
  const alternative = providers.find(provider => provider.provider === 'claude')?.models.find(model => model.id.includes('opus'));
  expect(alternative?.reasoning?.default).toBe('low');
});

it('reports inaccessible schedules without failing an already committed profile removal', async () => {
  const h = await setup();
  vi.spyOn(h.host.storage.repeatingTasks, 'read').mockImplementationOnce(() => { throw new Error('Locked'); });
  expect(() => h.service.pauseProfileSchedules('removed')).not.toThrow();
  expect(Notice).toHaveBeenCalledWith(expect.stringContaining('cannot be read or changed'));
});

it('reports the new-chat profile as the default in model discovery', async () => {
  const { h, profile } = await setupReviewer();
  await h.host.profiles.setPreference('newChatProfileId', profile.id);
  const { providers } = await h.service.listSessionOptions();
  expect(providers.find(provider => provider.default)?.models.find(model => model.default))
    .toMatchObject({ id: profile.model, reasoning: { default: profile.reasoning } });
});

it('lists public profile choices and rejects unusable names before opening a draft or starting a session', async () => {
  const { h, profile, setupOptions } = await setupReviewer();
  const pi = modelCatalogCases.find(entry => entry.id === 'pi')!;
  await h.host.mutateSettings(settings => { pi.populate(settings); });
  await h.host.profiles.save({ ...profile, id: undefined, name: 'Retired', model: 'gone' });
  await h.host.profiles.save({ ...profile, id: undefined, name: 'Disabled', providerId: 'codex', model: 'gpt' });
  await h.host.profiles.save({ ...profile, id: undefined, name: 'Writer', providerId: 'pi', model: pi.selected, reasoning: 'high', permissionMode: null });
  const invoke = (name: string, args: object) => invokeSessionTool(name, args, {
    port: h.binding.port, signal: signal(), toolPolicy: { kind: 'provider-default' },
  });
  const list = await invoke('claudian_list_profiles', {});
  expect(list.isError).toBe(false);
  expect(JSON.parse(list.text)).toEqual({ profiles: [
    { name: 'Disabled', description: 'Reviews notes', provider: 'codex', ...setupOptions, model: 'gpt', unavailable: 'Provider "codex" is disabled.' },
    { name: 'Retired', description: 'Reviews notes', provider: 'claude', ...setupOptions, model: 'gone', unavailable: 'Model "gone" is unavailable.' },
    { name: 'Reviewer', description: 'Reviews notes', provider: 'claude', ...setupOptions },
    { name: 'Writer', description: 'Reviews notes', provider: 'pi', model: pi.selected, reasoning: 'high', permissionMode: null },
  ] });
  const client = createReadingClaudianAPI(h.service);
  const byName = JSON.parse(list.text).profiles;
  expect(await client.listProfiles()).toEqual(byName);
  // Agents see the user's own order; the plugin API documents name order.
  await h.host.profiles.move(profile.id, { offset: -1 });
  const reordered = JSON.parse((await invoke('claudian_list_profiles', {})).text).profiles;
  expect(reordered.map((item: { name: string }) => item.name)).toEqual(['Disabled', 'Reviewer', 'Retired', 'Writer']);
  expect(await client.listProfiles()).toEqual(byName);
  const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
  for (const [name, error] of [
    ['unknown', /Unknown profile "unknown".*Available: Reviewer, Writer$/],
    ['Retired', /Model "gone" is unavailable.*Available: Reviewer, Writer$/],
    ['Disabled', /Provider "codex" is disabled.*Available: Reviewer, Writer$/],
  ] as const) {
    expect(await invoke('claudian_create_session', { profile: name, text: 'Check' })).toMatchObject({
      isError: true, text: expect.stringMatching(error),
    });
    await expect(api.createSession({ profile: name, text: 'Check' })).rejects.toThrow(error);
    await expect(api.openDraft({ profile: name })).rejects.toThrow(error);
  }
  expect(h.views.openDraft).not.toHaveBeenCalled();
  expect(h.host.createConversation).not.toHaveBeenCalled();
});

function contextTool(h: Awaited<ReturnType<typeof setup>>, caller: string) {
  const binding = h.service.bindSessionTools(caller);
  onTestFinished(() => binding.dispose());
  return async (args: object) => {
    const result = await invokeSessionTool('claudian_context', args, {
      port: binding.port, toolPolicy: { kind: 'provider-default' }, signal: signal(),
    });
    if (result.isError) throw new Error(result.text);
    return JSON.parse(result.text);
  };
}

it('does not report a relative working directory as a vault path when the vault has no local root', async () => {
  const h = await setup();
  vi.spyOn(h.host.providerHost, 'workingDirectory', 'get').mockReturnValue(null);
  expect(await contextTool(h, 'sender')({ action: 'get' })).toMatchObject({ vaultPath: null });
});

it('reads live context from an ordinary session without granting task actions', async () => {
  const project = projectRecord({ id: 'planning' });
  const h = await setup({ projects: createProjectsFake([project]), members: { sender: project.id } });
  const read = contextTool(h, 'sender');
  vi.spyOn(ProviderRegistry, 'resolveExecutionWorkspace').mockResolvedValue({
    workingDirectory: '/mnt/c/Notes', platformFamily: 'unix',
  });
  expect(await read({ action: 'get' })).toEqual({
    sessionId: 'sender', role: 'quick_chat', title: 'Research', orchestratorId: null,
    vaultPath: '/mnt/c/Notes', folderPath: null, notePath: null, newChatDefault: 'quick_chat',
    project: { id: project.id, name: project.name, memoryPath: project.memoryPath },
  });
  h.host.settings.enableExperimentalChat = true;
  await h.repository.setPlacement('sender', { projectId: null });
  expect(await read({ action: 'get' })).toMatchObject({ project: null, newChatDefault: 'orchestrator' });
  for (const args of [{ action: 'set_folder', path: 'Notes' }, { action: 'rename', title: 'Changed' },
    { action: 'artifacts' }, { action: 'participants' }]) {
    await expect(read(args)).rejects.toThrow(/orchestrator or worker/i);
  }
});

it('looks up the latest task location without changing an existing registration', async () => {
  const h = await setup();
  const root = await h.repository.create({ chatRole: 'orchestrator' });
  const worker = await h.repository.create({ chatRole: 'worker', origin: { kind: 'session-tool', conversationId: root.id } });
  const read = contextTool(h, root.id);
  h.host.settings.taskFolderLocation = 'Work/Tasks';
  expect(await read({ action: 'get' })).toMatchObject({ taskFolderLocation: 'Work/Tasks', folderPath: null });
  await h.repository.updateChatContext(root.id, { taskFolderPath: 'Original' });
  h.host.settings.taskFolderLocation = 'New location';
  expect(await read({ action: 'get' })).toMatchObject({
    taskFolderLocation: 'New location', folderPath: 'Original', notePath: 'Original/Task.md',
  });
  for (const id of [worker.id, 'sender']) {
    expect(await contextTool(h, id)({ action: 'get' })).not.toHaveProperty('taskFolderLocation');
  }
  h.host.settings.taskFolderLocation = '';
  expect(await read({ action: 'get' })).toMatchObject({ taskFolderLocation: 'Claudian/Tasks' });
});

it('cancels queued task creation before the first vault write', async () => {
  const h = await setup();
  const root = await h.repository.create({ chatRole: 'orchestrator' });
  const release = deferred();
  const saving = deferred();
  h.saveMetadata.mockImplementationOnce(async () => {
    saving.resolve();
    await release.promise;
  });
  const write = h.repository.updateChatContext(root.id, { title: 'Busy' });
  await saving.promise;
  const queued = deferred();
  const update = h.host.updateChatContext.bind(h.host);
  vi.spyOn(h.host, 'updateChatContext').mockImplementation((id, change) => {
    const result = update(id, change);
    queued.resolve();
    return result;
  });
  const abort = new AbortController();
  const binding = h.service.bindSessionTools(root.id);
  onTestFinished(() => binding.dispose());
  const creating = binding.port.context({ action: 'create_task', name: 'Cancelled' }, abort.signal);
  await queued.promise;
  abort.abort();
  release.resolve();
  await write;
  await expect(creating).rejects.toThrow();
  expect(h.host.app.vault.getAllLoadedFiles()).toEqual([]);
  expect(h.repository.getSummary(root.id)?.chatMembership).not.toHaveProperty('taskFolderPath', 'Claudian/Tasks/Cancelled');
});

it('creates and registers a new task and its note under the live parent or an explicit destination', async () => {
  const h = await setup();
  const root = await h.repository.create({ chatRole: 'orchestrator' });
  const worker = await h.repository.create({ chatRole: 'worker', origin: { kind: 'session-tool', conversationId: root.id } });
  const call = contextTool(h, root.id);
  const member = contextTool(h, worker.id);
  const { vault } = h.host.app;
  const write = vi.spyOn(vault, 'create');
  await call({ action: 'get' });
  expect(vault.getAllLoadedFiles()).toEqual([]);
  await expect(call({ action: 'create_task', name: 'Trip' })).resolves.toMatchObject({
    folderPath: 'Claudian/Tasks/Trip', notePath: 'Claudian/Tasks/Trip/Task.md',
  });
  expect(write).toHaveBeenCalledWith('Claudian/Tasks/Trip/Task.md', '# Trip\n');
  expect(await member({ action: 'artifacts' })).toMatchObject({ files: ['Claudian/Tasks/Trip/Task.md'] });
  h.host.settings.taskFolderLocation = 'Work/Projects';
  await expect(call({ action: 'create_task', name: 'Plans' })).resolves.toMatchObject({
    folderPath: 'Work/Projects/Plans', notePath: 'Work/Projects/Plans/Task.md',
  });
  await call({ action: 'create_task', path: 'Travel/Japan' });
  expect(await member({ action: 'get' })).toMatchObject({ folderPath: 'Travel/Japan', notePath: 'Travel/Japan/Task.md' });
  expect(write).toHaveBeenCalledWith('Travel/Japan/Task.md', '# Japan\n');
  await expect(call({ action: 'create_task', name: 'Plans' })).rejects.toThrow(/exists/i);
  expect(write).toHaveBeenCalledTimes(3);
  expect((await call({ action: 'get' })).folderPath).toBe('Travel/Japan');
  expect(vault.getFiles().map(file => file.path)).toEqual([
    'Claudian/Tasks/Trip/Task.md', 'Work/Projects/Plans/Task.md', 'Travel/Japan/Task.md',
  ]);
});

it('uses actual vault spelling for existing parents, missing descendants and duplicate task names', async () => {
  const h = await setup();
  const root = await h.repository.create({ chatRole: 'orchestrator' });
  const call = contextTool(h, root.id);
  const { vault } = h.host.app;
  await vault.createFolder('Work');
  await vault.createFolder('Work/Tasks');
  h.host.settings.taskFolderLocation = 'work/tasks';
  await expect(call({ action: 'create_task', name: 'Trip' })).resolves.toMatchObject({
    folderPath: 'Work/Tasks/Trip', notePath: 'Work/Tasks/Trip/Task.md',
  });
  expect((await call({ action: 'artifacts' })).files).toEqual(['Work/Tasks/Trip/Task.md']);
  await expect(call({ action: 'create_task', name: 'trip' })).rejects.toThrow(/Work\/Tasks\/Trip.*set_folder/);
  await expect(call({ action: 'create_task', path: 'WORK/Travel/Plans' })).resolves.toMatchObject({
    folderPath: 'Work/Travel/Plans', notePath: 'Work/Travel/Plans/Task.md',
  });
  expect(vault.getFiles().map(file => file.path)).toEqual(['Work/Tasks/Trip/Task.md', 'Work/Travel/Plans/Task.md']);
});

it('rejects unauthorized, unsafe and project-owned task destinations before creating any files', async () => {
  const project = projectRecord({ id: 'planning', memoryPath: 'work/trip/task.md', isArchived: true });
  const h = await setup({ projects: createProjectsFake([project]) });
  const root = await h.repository.create({ chatRole: 'orchestrator' });
  const worker = await h.repository.create({ chatRole: 'worker', origin: { kind: 'session-tool', conversationId: root.id } });
  const call = contextTool(h, root.id);
  const create = { action: 'create_task', name: 'Trip' };
  h.host.settings.taskFolderLocation = 'Work';
  await expect(call(create)).rejects.toThrow(/project memory/i);
  for (const id of [worker.id, 'sender']) {
    await expect(contextTool(h, id)({ ...create, name: 'Secret' })).rejects.toThrow(/orchestrator/i);
  }
  for (const name of ['../Secret', 'Walk/Day', 'Walk\\Day', '.hidden', 'Bad:Name']) {
    await expect(call({ ...create, name })).rejects.toThrow(/name/i);
  }
  for (const path of ['../Work', '/Outside', 'Work/.hidden', 'Work']) {
    await expect(call({ action: 'create_task', path })).rejects.toThrow(/folder|path/i);
  }
  expect((await call({ action: 'get' })).folderPath).toBeNull();
  await h.repository.setArchived(root.id, true);
  await expect(call({ ...create, name: 'Archived' })).rejects.toThrow(/archived|active orchestrator/i);
  expect(h.host.app.vault.getAllLoadedFiles()).toEqual([]);
});

it('can register a newly created task after a failed metadata write without rewriting the note', async () => {
  const h = await setup();
  const root = await h.repository.create({ chatRole: 'orchestrator' });
  const call = contextTool(h, root.id);
  const write = vi.spyOn(h.host.app.vault, 'create');
  h.saveMetadata.mockRejectedValueOnce(new Error('Disk full'));
  await expect(call({ action: 'create_task', name: 'Trip' })).rejects.toThrow('Disk full');
  expect((await call({ action: 'get' })).folderPath).toBeNull();
  await call({ action: 'set_folder', path: 'Claudian/Tasks/Trip' });
  expect((await call({ action: 'artifacts' })).files).toEqual(['Claudian/Tasks/Trip/Task.md']);
  expect(write).toHaveBeenCalledTimes(1);
});

it('keeps the previous registration when creating the new task note fails', async () => {
  const h = await setup();
  const root = await h.repository.create({ chatRole: 'orchestrator' });
  const call = contextTool(h, root.id);
  await h.repository.updateChatContext(root.id, { taskFolderPath: 'Previous' });
  vi.spyOn(h.host.app.vault, 'create').mockRejectedValueOnce(new Error('Disk full'));
  await expect(call({ action: 'create_task', name: 'New' })).rejects.toThrow('Disk full');
  expect((await call({ action: 'get' })).folderPath).toBe('Previous');
});

it('scopes context and participants to the calling chat, even through nested delegation', async () => {
  const h = await setup();
  const root = await h.repository.create({ chatRole: 'orchestrator' });
  const child = (conversationId: string) => h.repository.create({
    chatRole: 'worker', origin: { kind: 'session-tool', conversationId },
  });
  const worker = await child(root.id);
  const nested = await child(worker.id);
  const sibling = await child(root.id);
  const other = await h.repository.create({ chatRole: 'orchestrator', origin: { kind: 'fork', conversationId: root.id } });
  await child(other.id);
  const ordinary = await h.repository.create({ origin: { kind: 'session-tool', conversationId: root.id } });
  const orchestrator = contextTool(h, root.id);
  const member = contextTool(h, nested.id);
  const history = vi.spyOn(h.repository, 'loadHistory');
  await expect(orchestrator({ action: 'rename', title: '  Kyoto itinerary  ' })).resolves.toMatchObject({ title: 'Kyoto itinerary' });
  expect(await member({ action: 'get' })).toMatchObject({
    sessionId: nested.id, role: 'worker', parentSessionId: worker.id, orchestratorId: root.id,
    title: 'Kyoto itinerary', folderPath: null, notePath: null, project: null,
  });
  const { participants, relatedChats, folderPath } = await member({ action: 'participants' });
  expect(folderPath).toBeNull();
  expect(relatedChats).toEqual([]);
  expect(participants).toHaveLength(4);
  expect(participants).toEqual(expect.arrayContaining([
    expect.objectContaining({ sessionId: root.id, role: 'orchestrator', title: 'Kyoto itinerary' }),
    expect.objectContaining({ sessionId: worker.id, role: 'worker', parentSessionId: root.id }),
    expect.objectContaining({ sessionId: nested.id, parentSessionId: worker.id, self: true }),
    expect.objectContaining({ sessionId: sibling.id, parentSessionId: root.id }),
  ]));
  expect(h.repository.getSummary(worker.id)?.title).toBe(worker.title);
  expect(await contextTool(h, ordinary.id)({ action: 'get' })).toMatchObject({ role: 'quick_chat', project: null });
  await expect(h.binding.port.context({ action: 'participants' }, signal())).rejects.toThrow(/orchestrator or worker/i);
  await h.repository.delete(worker.id);
  expect(await member({ action: 'get' })).toMatchObject({ orchestratorId: root.id, role: 'worker' });
  expect((await member({ action: 'participants' })).participants.map((item: { sessionId: string }) => item.sessionId).sort())
    .toEqual([root.id, sibling.id, nested.id].sort());
  expect(history).not.toHaveBeenCalled();
  expect(h.backend.sessions).toHaveLength(0);
});

it('discovers other orchestrators by exact folder without changing membership or registration', async () => {
  const project = projectRecord({ id: 'travel' });
  const h = await setup({ projects: createProjectsFake([project]) });
  h.host.app.vault.getAllLoadedFiles = () => ['Trip', 'Trip/Maps', 'Trip/Maps/Local', 'Trip/Other'].map(path => createFolder(path));
  const root = await h.repository.create({ chatRole: 'orchestrator', projectId: project.id });
  const worker = await h.repository.create({
    chatRole: 'worker', origin: { kind: 'session-tool', conversationId: root.id },
  });
  const fork = await h.repository.create({ chatRole: 'orchestrator', origin: { kind: 'fork', conversationId: root.id } });
  await h.repository.create({ chatRole: 'worker', origin: { kind: 'session-tool', conversationId: fork.id } });
  const folder = 'Trip/Maps';
  for (const taskFolderPath of ['Trip', 'Trip/Maps/Local']) {
    const other = await h.repository.create({ chatRole: 'orchestrator' });
    await h.repository.updateChatContext(other.id, { taskFolderPath });
  }
  const owner = contextTool(h, root.id);
  const member = contextTool(h, worker.id);
  const forkContext = contextTool(h, fork.id);
  expect(await forkContext({ action: 'participants' })).toMatchObject({ folderPath: null, relatedChats: [] });
  await forkContext({ action: 'set_folder', path: folder });
  const activity = testDate({ minutes: 5 });
  await h.repository.recordConversationActivity(fork.id, activity.getTime());
  const lookup = { action: 'participants', path: './Trip/Maps/' };
  const peer = {
    sessionId: fork.id, title: fork.title, provider: fork.providerId,
    lastActivityAt: activity.toISOString(), running: false,
  };
  h.saveMetadata.mockClear();
  const history = vi.spyOn(h.repository, 'loadHistory');
  const current = await member({ action: 'participants' });
  expect(current).toMatchObject({ folderPath: null, relatedChats: [] });
  expect(await member({ action: 'participants', path: 'Trip/Other' })).toMatchObject({
    folderPath: 'Trip/Other', relatedChats: [],
  });
  expect(await member(lookup)).toEqual({ folderPath: folder, participants: current.participants, relatedChats: [peer] });
  expect((await owner(lookup)).relatedChats).toEqual([peer]);
  expect(h.pool.getAll()).toHaveLength(0);
  expect((await owner({ action: 'get' })).folderPath).toBeNull();
  expect(h.saveMetadata).not.toHaveBeenCalled();

  await owner({ action: 'set_folder', path: folder });
  expect(await member({ action: 'participants' })).toEqual({
    folderPath: folder, participants: current.participants, relatedChats: [peer],
  });
  await h.repository.setArchived(fork.id, true);
  expect((await owner({ action: 'participants' })).relatedChats).toEqual([{ ...peer, archived: true }]);
  await owner({ action: 'set_folder', path: 'Trip' });
  expect((await member(lookup)).relatedChats).toEqual([{ ...peer, archived: true }]);
  expect((await member({ action: 'get' })).folderPath).toBe('Trip');
  expect(history).not.toHaveBeenCalled();
});

it('reports work across a related chat while its orchestrator is idle, without exposing workers', async () => {
  const h = await setup();
  const root = await h.repository.create({ chatRole: 'orchestrator' });
  const peer = await h.repository.create({ chatRole: 'orchestrator' });
  const worker = await h.repository.create({
    chatRole: 'worker', origin: { kind: 'session-tool', conversationId: peer.id },
  });
  for (const id of [root.id, peer.id]) await h.repository.updateChatContext(id, { taskFolderPath: 'Trip' });
  const lookup = contextTool(h, root.id);
  const started = h.backend.nextRequest(() => true);
  await h.binding.port.send({ sessionId: worker.id, text: 'Compare routes' }, signal());
  await started;
  const activity = testDate({ minutes: 10 });
  await h.repository.recordConversationActivity(worker.id, activity.getTime());
  await h.repository.setArchived(peer.id, true);
  const expected = {
    sessionId: peer.id, title: peer.title, provider: peer.providerId,
    archived: true, lastActivityAt: activity.toISOString(),
  };
  try {
    // No folder exists in this vault. The stored registration still identifies both chats.
    expect(await lookup({ action: 'participants' })).toEqual({
      folderPath: 'Trip',
      participants: [expect.objectContaining({ sessionId: root.id, self: true })],
      relatedChats: [{ ...expected, running: true }],
    });
    expect(h.pool.get(peer.id)).toBeNull();
  } finally {
    h.backend.latest.complete();
    await h.pool.get(worker.id)!.turns.drain();
  }
  const finishedAt = h.repository.getMetadataSync(worker.id)!.lastActivityAt;
  expect((await lookup({ action: 'participants' })).relatedChats).toEqual([
    { ...expected, lastActivityAt: new Date(finishedAt).toISOString(), running: false },
  ]);
});

it('keeps mail queued while a worker cannot read its owner and retries once it recovers', async () => {
  const h = await setup();
  const owner = { ...h.record('owner'), chatRole: 'orchestrator' as const, taskFolderPath: 'Event' };
  h.repository.replaceAll([{
    ...h.record('recipient'), chatRole: 'worker', orchestratorId: owner.id,
    origin: { kind: 'session-tool', conversationId: owner.id },
  }]);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await h.binding.port.send({ sessionId: 'recipient', text: 'Continue' }, signal());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.host.storage.mailbox.recipientIds).toEqual(['recipient']);
    h.records.set(owner.id, owner);
    await vi.advanceTimersByTimeAsync(999);
    expect(h.backend.sessions.flatMap(session => session.requests)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.backend.latest.requests[0].configuration.systemInstructions.instructions).toContain('a worker on a shared task');
    expect(await contextTool(h, 'recipient')({ action: 'get' })).toMatchObject({ notePath: 'Event/Task.md' });
    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.host.storage.mailbox.recipientIds).toEqual([]);
    expect(h.backend.sessions.flatMap(session => session.requests)).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

async function setupPendingWorker() {
  const project = projectRecord({ id: 'launch' });
  const h = await setup({ projects: createProjectsFake([project]) });
  const owner = { ...h.record('owner'), chatRole: 'orchestrator' as const, projectId: project.id };
  h.repository.replaceAll([{
    ...h.record('sender'), chatRole: 'worker', orchestratorId: owner.id,
    origin: { kind: 'session-tool', conversationId: owner.id },
  }]);
  return { h, project, recover: () => h.records.set(owner.id, owner) };
}

it('distinguishes a pending owner from an unassigned project in scoped destination lists', async () => {
  const { h, project, recover } = await setupPendingWorker();
  const scoped = () => h.binding.port.list({ ...listArgs(), project: true }, signal());
  await expect(scoped()).rejects.toThrow(/orchestrator/i);
  await expect(h.binding.port.list({ ...listArgs(), projectId: project.id }, signal())).resolves.toMatchObject({ sessions: [] });
  recover();
  await expect(scoped()).resolves.toMatchObject({
    sessions: expect.arrayContaining([expect.objectContaining({ sessionId: 'sender' })]),
  });
});

it('requires an available owner to inherit a project but allows an explicit independent destination', async () => {
  const { h, project } = await setupPendingWorker();
  vi.mocked(h.host.createConversation).mockImplementation(options => h.conversations.createConversation(options));
  const options = { text: 'Review', intent: 'quick_chat' } as const;
  await expect(h.binding.port.create(options, signal())).rejects.toThrow(/orchestrator/i);
  expect(h.host.createConversation).not.toHaveBeenCalled();
  const first = h.backend.nextRequest(() => true);
  const { sessionId } = await h.binding.port.create({ ...options, projectId: project.id }, signal());
  const prompt = (await first).configuration.systemInstructions.instructions;
  h.backend.latest.complete();
  await h.pool.get(sessionId)!.turns.drain();
  expect(prompt).toContain(project.memoryPath);
  expect(h.repository.getMetadataSync(sessionId)?.origin).toBeUndefined();
});

it('checks an unreadable owner before delegating to an explicit project', async () => {
  const { h, project, recover } = await setupPendingWorker();
  vi.mocked(h.host.createConversation).mockImplementation(options => h.repository.create(options));
  const delegate = () => h.binding.port.create({ text: 'Review', projectId: project.id }, signal());
  await expect(delegate()).rejects.toThrow(/orchestrator/i);
  expect(h.host.createConversation).not.toHaveBeenCalled();
  recover();
  const next = h.backend.nextRequest(() => true);
  const { sessionId } = await delegate();
  const prompt = (await next).configuration.systemInstructions.instructions;
  h.backend.latest.complete();
  await h.pool.get(sessionId)!.turns.drain();
  expect(prompt).toContain('a worker on a shared task');
  expect(await contextTool(h, sessionId)({ action: 'get' })).toMatchObject({ project: { memoryPath: project.memoryPath } });
});

it('keeps a nested worker connected until the orchestrator is deleted, then delegates as an ordinary chat', async () => {
  const project = projectRecord({ id: 'launch' });
  const h = await setup({ projects: createProjectsFake([project]) });
  vi.mocked(h.host.createConversation).mockImplementation(options => h.repository.create(options));
  const owner = await h.repository.create({ chatRole: 'orchestrator', projectId: project.id });
  await h.repository.updateChatContext(owner.id, { taskFolderPath: 'Launch notes' });
  const worker = async (conversationId: string) => h.repository.create({
    chatRole: 'worker', origin: { kind: 'session-tool', conversationId },
  });
  const parent = await worker(owner.id);
  const child = await worker(parent.id);
  await h.repository.delete(parent.id);
  const first = h.backend.nextRequest(() => true);
  await h.binding.port.send({ sessionId: child.id, text: 'Continue' }, signal());
  const prompt = (await first).configuration.systemInstructions.instructions;
  h.backend.latest.complete();
  await h.pool.get(child.id)!.turns.drain();
  expect(prompt).toContain('a worker on a shared task');
  expect(await contextTool(h, child.id)({ action: 'get' })).toMatchObject({
    notePath: 'Launch notes/Task.md', project: { memoryPath: project.memoryPath },
  });
  await h.repository.delete(owner.id);
  expect(await contextTool(h, child.id)({ action: 'get' })).toMatchObject({ role: 'quick_chat', project: null });
  const binding = h.service.bindSessionTools(child.id);
  onTestFinished(() => binding.dispose());
  const next = h.backend.nextRequest(() => true);
  const { sessionId } = await binding.port.create({ text: 'New task' }, signal());
  const delegated = (await next).configuration.systemInstructions.instructions;
  h.backend.latest.complete();
  await h.pool.get(sessionId)!.turns.drain();
  expect(delegated).not.toContain('## Role & Working Model');
  expect(delegated).not.toContain(project.memoryPath);
  expect(h.repository.getMetadataSync(sessionId)?.origin?.conversationId).toBe(child.id);
});

it.each([false, true])('refuses a folder whose Task.md is project memory (same project: %s)', async sameProject => {
  const project = projectRecord({ id: 'planning', memoryPath: 'research/task.md', isArchived: !sameProject });
  const h = await setup({ projects: createProjectsFake([project]) });
  const owner = await h.repository.create({ chatRole: 'orchestrator', projectId: sameProject ? project.id : undefined });
  h.host.app.vault.getAllLoadedFiles = () => [createFolder('Research'), createFolder('Research/Draft')];
  const call = contextTool(h, owner.id);
  await call({ action: 'set_folder', path: 'Research/Draft' });
  await expect(call({ action: 'set_folder', path: 'Research' })).rejects.toThrow(/project memory/i);
  expect(await call({ action: 'get' })).toMatchObject({ folderPath: 'Research/Draft' });
});

it('allows only the orchestrator to choose an existing vault folder and rename the chat', async () => {
  const h = await setup();
  const root = await h.repository.create({ chatRole: 'orchestrator' });
  const worker = await h.repository.create({
    chatRole: 'worker', origin: { kind: 'session-tool', conversationId: root.id },
  });
  const register = { action: 'set_folder', path: 'Trip/' };
  h.host.app.vault.getAllLoadedFiles = () => [createFolder('Trip'), createFile('Trip/Task.md')];
  const orchestrator = contextTool(h, root.id);
  const member = contextTool(h, worker.id);
  h.saveMetadata.mockClear();
  for (const path of ['.', '/', '..', '../Trip', '/Trip', 'Trip/Task.md', 'Missing']) {
    await expect(orchestrator({ ...register, path })).rejects.toThrow(/folder/i);
    await expect(member({ action: 'participants', path })).rejects.toThrow(/folder/i);
  }
  await expect(member(register)).rejects.toThrow(/orchestrator/i);
  await expect(member({ action: 'rename', title: 'New' })).rejects.toThrow(/orchestrator/i);
  expect(h.saveMetadata).not.toHaveBeenCalled();
  h.saveMetadata.mockRejectedValueOnce(new Error('Disk full'));
  await expect(orchestrator(register)).rejects.toThrow('Disk full');
  expect(await member({ action: 'get' })).toMatchObject({ folderPath: null });
  await expect(orchestrator(register)).resolves.toMatchObject({ folderPath: 'Trip', notePath: 'Trip/Task.md' });
  h.saveMetadata.mockClear();
  await orchestrator(register);
  expect(h.saveMetadata).not.toHaveBeenCalled();
  await orchestrator({ action: 'rename', title: 'Vacation' });
  expect(await member({ action: 'get' })).toMatchObject({ folderPath: 'Trip', title: 'Vacation' });
  await h.repository.rename(root.id, 'My trip');
  await expect(orchestrator({ action: 'rename', title: 'New' })).rejects.toThrow(/user/i);
  expect(await member({ action: 'get' })).toMatchObject({ title: 'My trip', folderPath: 'Trip' });
});

it('reads folder files, direct Task.md references and backlinks for either agent without expanding the link graph', async () => {
  const h = await setup();
  const history = vi.spyOn(h.repository, 'loadHistory');
  const root = await h.repository.create({ chatRole: 'orchestrator' });
  const worker = await h.repository.create({
    chatRole: 'worker', origin: { kind: 'session-tool', conversationId: root.id },
  });
  const { vault, metadataCache } = h.host.app;
  const folder = createFolder('Trip');
  const nested = createFolder('Trip/Maps');
  const map = createFile('Trip/Maps/Kyoto.html');
  const task = createFile('Trip/Task.md');
  const related = createFile('Daily/Today.md');
  const referenced = createFile('Outside.md');
  const attachment = createFile('Shared.pdf');
  const indirect = createFile('Other.md');
  nested.children.push(map);
  folder.children.push(task, nested);
  const files = [folder, nested, task, map, related, referenced, attachment, indirect, createFile('Trip extras/Task.md')];
  vault.getAllLoadedFiles = () => files;
  metadataCache.resolvedLinks = {
    [task.path]: { [referenced.path]: 2, [map.path]: 1, [attachment.path]: 1, 'Gone.md': 1 },
    [related.path]: { [map.path]: 2, [task.path]: 1 },
    [referenced.path]: { [task.path]: 1, 'Trip extras/Task.md': 1 },
    [indirect.path]: { [referenced.path]: 1 },
    'Gone.md': { [map.path]: 1 },
  };
  const orchestrator = contextTool(h, root.id);
  const member = contextTool(h, worker.id);
  await expect(contextTool(h, 'recipient')({ action: 'artifacts' })).rejects.toThrow(/orchestrator or worker/i);
  expect(await orchestrator({ action: 'artifacts' })).toEqual({ folderPath: null, files: [], backlinks: [] });
  expect(await member({ action: 'artifacts' })).toEqual({ folderPath: null, files: [], backlinks: [] });
  await orchestrator({ action: 'set_folder', path: './Trip' });
  const expected = { folderPath: 'Trip', files: [referenced.path, attachment.path, map.path, task.path], backlinks: [related.path] };
  expect(await orchestrator({ action: 'artifacts' })).toEqual(expected);
  expect(await member({ action: 'artifacts' })).toEqual(expected);
  const replacement = createFile('Trip/Calendar.md');
  folder.children.splice(1, 1, replacement);
  files.push(replacement);
  delete metadataCache.resolvedLinks[task.path];
  delete metadataCache.resolvedLinks[referenced.path];
  delete metadataCache.resolvedLinks[related.path];
  const updated = { folderPath: 'Trip', files: [replacement.path, task.path], backlinks: [] };
  expect(await member({ action: 'artifacts' })).toEqual(updated);
  expect(await orchestrator({ action: 'artifacts' })).toEqual(updated);
  files.shift();
  await expect(orchestrator({ action: 'artifacts' })).rejects.toThrow(/Trip/);
  await expect(member({ action: 'artifacts' })).rejects.toThrow(/Trip/);
  expect(history).not.toHaveBeenCalled();
  expect(h.backend.sessions).toHaveLength(0);
});

it.each([false, true])('delegates from an orchestrator and a worker with shared instructions (in project: %s)', async inProject => {
  const project = projectRecord({ id: 'research', memoryPath: 'Project knowledge.md' });
  const { h, profile } = await setupReviewer({ projects: createProjectsFake([project]) });
  vi.mocked(h.host.createConversation).mockImplementation(options => h.repository.create(options));
  const projectId = inProject ? project.id : undefined;
  const root = await h.repository.create({ chatRole: 'orchestrator', projectId });
  const task = createFile('Research notes/Task.md');
  h.host.app.vault.getAllLoadedFiles = () => [createFolder('Research notes'), task];
  let caller = root.id;
  const prompts: string[] = [];
  for (const text of ['Research', 'Check sources']) {
    const binding = h.service.bindSessionTools(caller);
    const first = h.backend.nextRequest(() => true);
    const { sessionId } = await binding.port.create({
      profile: profile.name, text, projectId: caller === root.id ? undefined : projectId,
    }, signal());
    const request = await first;
    h.backend.latest.complete();
    await h.pool.get(sessionId)!.turns.drain();
    binding.dispose();
    expect(h.repository.getMetadataSync(sessionId)).toMatchObject({
      chatMembership: { phase: 'ready', role: 'worker' }, origin: { kind: 'session-tool', conversationId: caller },
    });
    const prompt = request.configuration.systemInstructions.instructions;
    prompts.push(prompt);
    expect(prompt).toContain(profile.prompt);
    expect(prompt).toContain('## Role & Working Model');
    expect(prompt).toContain('Task.md');
    expect(prompt).toContain('a worker on a shared task');
    expect(prompt.includes(project.instructions)).toBe(inProject);
    expect(prompt).not.toContain(project.memoryPath);
    expect(prompt).toContain('claudian_context');
    expect(prompt).toContain('Check folder participants when work may overlap');
    expect(prompt).toContain('named sections or linked notes');
    expect(prompt).not.toContain('set_folder');
    expect(prompt).toContain('If the assigning agent requests a report');
    expect(prompt).toContain('Delegate further only');
    expect(prompt).toContain('Claudian widget');
    expect(requestText(request)).toContain(caller);
    if (caller === root.id) {
      await contextTool(h, root.id)({ action: 'set_folder', path: 'Research notes' });
    }
    expect(await contextTool(h, sessionId)({ action: 'get' })).toMatchObject({
      folderPath: 'Research notes', notePath: task.path, project: inProject ? { id: project.id } : null,
    });
    caller = sessionId;
  }
  expect(prompts[0]).not.toContain(task.path);
  expect(prompts[0]).toContain('ask the orchestrator');
  for (const prompt of prompts) expect(prompt).not.toContain('create one at the vault root');
  expect(prompts[1]).not.toContain(task.path);
});

it('keeps the same workers and task notes when a chat changes project between turns', async () => {
  const launch = projectRecord({ id: 'launch' });
  const writing = projectRecord({ id: 'writing' });
  const h = await setup({ projects: createProjectsFake([launch, writing]) });
  const createTeam = async (folder: string) => {
    const root = await h.repository.create({ chatRole: 'orchestrator', projectId: launch.id });
    await h.repository.updateChatContext(root.id, { taskFolderPath: folder });
    const worker = await h.repository.create({
      chatRole: 'worker', origin: { kind: 'session-tool', conversationId: root.id },
    });
    return { root, worker };
  };
  const first = await createTeam('Release notes');
  const second = await createTeam('Event plan');
  const promptFor = async (sessionId: string) => {
    const request = h.backend.nextRequest(() => true);
    await h.binding.port.send({ sessionId, text: 'Continue' }, signal());
    const prompt = (await request).configuration.systemInstructions.instructions;
    h.backend.latest.complete();
    await h.pool.get(sessionId)!.turns.drain();
    return prompt;
  };
  const lookup = contextTool(h, first.worker.id);
  const before = await promptFor(first.worker.id);
  expect(before).toContain(launch.instructions);
  expect(await lookup({ action: 'get' })).toMatchObject({
    project: { memoryPath: launch.memoryPath }, notePath: 'Release notes/Task.md',
  });
  await h.repository.setPlacement(first.root.id, { projectId: writing.id });
  const moved = await promptFor(first.worker.id);
  expect(moved).toContain(writing.instructions);
  expect(moved).not.toContain(launch.instructions);
  expect(await lookup({ action: 'get' })).toMatchObject({
    project: { memoryPath: writing.memoryPath }, notePath: 'Release notes/Task.md',
  });
  const binding = h.service.bindSessionTools(first.worker.id);
  const peers = await binding.port.list({ ...listArgs(), project: true }, signal());
  binding.dispose();
  expect(peers.sessions.map(peer => peer.sessionId).sort()).toEqual([first.root.id, first.worker.id].sort());
  await h.repository.setPlacement(first.root.id, { projectId: null });
  const after = await promptFor(first.worker.id);
  expect(await lookup({ action: 'get' })).toMatchObject({ project: null, notePath: 'Release notes/Task.md' });
  expect(after).not.toContain('## Project');
  const sibling = await promptFor(second.worker.id);
  expect(await contextTool(h, second.worker.id)({ action: 'get' })).toMatchObject({ notePath: 'Event plan/Task.md' });
  expect(sibling).toContain(launch.instructions);
  expect(sibling).not.toContain('Release notes/Task.md');
});

it.each(['tool', 'plugin'])('applies the profile in the first write and turn through the %s', async route => {
  const { h, profile, setupOptions } = await setupReviewer();
  vi.mocked(h.host.createConversation).mockImplementation(options => h.repository.create(options));
  const defaults = structuredClone(h.host.settings);
  const first = h.backend.nextRequest(() => true);
  const options = { profile: 'REVIEWER', reasoning: 'high', text: 'Check' };
  const createFromTool = async () => {
    const result = await invokeSessionTool('claudian_create_session', options, {
      port: h.binding.port, signal: signal(), toolPolicy: { kind: 'provider-default' },
    });
    expect(result.isError).toBe(false);
    return JSON.parse(result.text);
  };
  const { sessionId, status } = route === 'tool'
    ? await createFromTool()
    : await createClaudianAPI(h.service, h.views, () => h.host.settings).createSession(options);
  expect(status).toBe('started');
  const saved = h.saveMetadata.mock.calls[0][0];
  expect(saved).toMatchObject({
    id: sessionId, selectedModel: setupOptions.model, selectedReasoning: 'high', selectedPermissionMode: 'yolo', profileId: profile.id,
  });
  expect(saved.origin).toEqual(route === 'tool' ? { kind: 'session-tool', conversationId: 'sender' } : undefined);
  expect(saved).not.toHaveProperty('collaborationRole');
  const request = await first;
  h.backend.latest.complete();
  await h.pool.get(sessionId)!.turns.drain();
  expect(request.configuration).toMatchObject({ ...setupOptions, reasoning: 'high', systemInstructions: { instructions: expect.stringContaining(profile.prompt) } });
  expect(request.configuration.systemInstructions.instructions).not.toContain('## Role & Working Model');
  expect(h.backend.sessions[0].requests).toHaveLength(1);
  expect(requestText(request)).toMatch(route === 'plugin' ? /^Check$/ : /Check/);
  expect(h.host.settings).toEqual(defaults);
});

it.each([
  { tool: 'claudian_create_session', reasoning: 'low', expected: 'low' },
  { tool: 'claudian_create_session', reasoning: undefined, expected: 'medium' },
  { tool: 'claudian_send_message', reasoning: 'low', expected: 'low' },
])('$tool starts a session with the explicit model and $expected effort when High is unavailable', async ({ tool, reasoning, expected }) => {
  const h = await setup();
  await h.host.mutateSettings(settings => {
    settings.providerConfigs.claude = claudeCatalogFixture(['claude-sonnet-4-5'], ['low', 'medium']);
  });
  const { providers } = await h.binding.port.list(listArgs({ includeProviders: true }), signal());
  expect(providers?.[0].models[0].reasoning).toEqual({ options: ['low', 'medium'], default: 'medium' });
  vi.mocked(h.host.createConversation).mockImplementation(options => h.repository.create(options));
  const result = await invokeSessionTool(tool, {
    text: 'New task', provider: 'claude', model: 'claude-sonnet-4-5', ...(reasoning && { reasoning }),
  }, { port: h.binding.port, signal: signal(), toolPolicy: { kind: 'provider-default' } });
  expect(result.isError).toBe(false);
  const { sessionId, status, provider, title } = JSON.parse(result.text);
  expect({ status, provider, title }).toEqual({ status: 'started', provider: 'claude', title: h.repository.getSummary(sessionId)?.title });
  expect(h.repository.getSummary(sessionId)).toMatchObject({
    selectedModel: 'claude-code/claude-sonnet-4-5', selectedReasoning: expected,
  });
  expect(h.repository.getMetadataSync(sessionId)?.origin).toEqual({ kind: 'session-tool', conversationId: 'sender' });
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  expect(modelChoice(h.backend.latest.requests[0])).toEqual({ model: 'claude-code/claude-sonnet-4-5', reasoning: expected });
  // The session-owned choice does not rewrite the user's saved effort.
  expect(h.host.settings.effortLevel).toBe('high');
  h.backend.latest.complete();
  await h.pool.get(sessionId)!.turns.drain();
});

it.each(['tool', 'plugin'])('keeps a published %s shell on cancellation and joins creation during shutdown', async route => {
  const h = (await setup());
  const created = h.record('created');
  const completion = deferred<Conversation>();
  vi.mocked(h.host.createConversation).mockImplementation(async () => {
    h.records.set(created.id, created);
    return completion.promise;
  });
  const sending = route === 'tool'
    ? h.binding.port.create({ text: 'Hello' }, signal())
    : createClaudianAPI(h.service, h.views, () => h.host.settings).createSession({ text: 'Hello' });
  const rejected = sending.catch(error => error as unknown);
  await waitFor(() => expect(h.host.createConversation).toHaveBeenCalled());
  h.service.beginShutdown();
  let drained = false;
  const draining = h.service.dispose().then(() => { drained = true; });
  await Promise.resolve();
  expect(drained).toBe(false);
  expect(h.records.get('created')).toBe(created);
  completion.resolve(created);
  const error = await rejected;
  expect(error).toBeInstanceOf(Error);
  const shutdown = { message: 'Session messaging is shutting down' };
  expect(error).toMatchObject(route === 'plugin' ? { sessionId: created.id, cause: shutdown } : shutdown);
  await draining;
  expect(h.records.get('created')).toBe(created);
  expect(h.pool.get('created')).toBeNull();
});

it('revokes released caller bindings without cancelling an already admitted recipient', async () => {
  const h = (await setup());
  await h.binding.port.send({ sessionId: 'recipient', text: 'Keep working' }, signal());
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  h.binding.dispose();
  await expect(h.binding.port.list(listArgs(), signal())).rejects.toThrow();
  expect(h.backend.latest.cancelCalls).toBe(0);
  h.backend.latest.complete();
  await h.pool.get('recipient')!.turns.drain();
});

it('starts a message while a child scope remains open between turns', async () => {
  const h = await setup();
  const runtime = h.pool.ensure({ conversationId: 'recipient', providerId: 'claude', draftModel: null });
  await runtime.withModel(async model => {
    await model.ensureExecutionInitialized();
    const native = h.backend.latest;
    native.emitBackgroundEvent({ type: 'background_turn_started', subagentId: 'child' }, 'child-turn');
    const first = h.backend.nextRequest(() => true);
    const receipt = await h.binding.port.send({ sessionId: 'recipient', text: 'Between turns' }, signal());
    expect(receipt.status).toBe('started');
    expect(decodeSessionMessage(requestText(await first))?.text).toBe('Between turns');
    native.complete();
    await runtime.turns.drain();
    expect(runtime.hasBackgroundWork).toBe(true);
    native.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'completed' }, 'child-turn');
  });
});

it('defers a message during an automatic reply and resumes once even if a native child is still running', async () => {
  const h = (await setup());
  const preparing = deferred<void>();
  vi.spyOn(h.host.executionPersistence, 'assertConversationExecutionAuthority').mockImplementationOnce(() => preparing.promise);
  await h.binding.port.send({ sessionId: 'recipient', text: 'After background' }, signal());
  await waitFor(() => expect(h.host.executionPersistence.assertConversationExecutionAuthority).toHaveBeenCalled());
  const native = h.backend.latest;
  native.emitBackgroundEvent({ type: 'background_turn_started' });
  const runtime = h.pool.get('recipient')!;
  await waitFor(() => expect(runtime.hasBackgroundWork).toBe(true));
  preparing.resolve();
  await waitFor(() => expect(runtime.mailbox!.hasPending || native.requests.length > 0).toBe(true));
  expect(native.requests).toHaveLength(0);
  expect(runtime.mailbox!.hasPending).toBe(true);
  expect((await h.binding.port.list(listArgs(), signal())).sessions.find(item => item.sessionId === 'recipient')?.status).toBe('running');
  native.hasBackgroundWork = () => true;
  native.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'provider-ended' });
  await waitFor(() => expect(native.requests).toHaveLength(1));
  native.complete();
  await runtime.turns.drain();
  expect(runtime.mailbox!.hasPending).toBe(false);
});

it('creates a headless session using the selected default without mutating the future-tab seed', async () => {
  const h = (await setup());
  const seed = structuredClone(h.host.settings.lastSelectedChatModel);
  expect(await h.binding.port.create({ text: 'New task' }, signal())).toEqual({ sessionId: 'created', title: 'created', provider: 'claude', status: 'started' });
  expect(h.host.createConversation).toHaveBeenCalledWith({
    onIdAllocated: expect.any(Function),
    providerId: 'claude', selectedModel: 'claude-code/claude-sonnet-4-5', selectedReasoning: 'high', origin: { kind: 'session-tool', conversationId: 'sender' },
  });
  expect(h.host.settings.lastSelectedChatModel).toEqual(seed);
  expect(h.pool.getAttachment('created')).toBeNull();
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  expect(modelChoice(h.backend.latest.requests[0])).toEqual({ model: 'claude-code/claude-sonnet-4-5', reasoning: 'high' });
  h.backend.latest.complete();
  await h.pool.get('created')!.turns.drain();
});

it('waits for a published first-turn shell to adopt its original draft runtime', async () => {
  const h = (await setup());
  const created = h.record('created');
  const completion = deferred<Conversation>();
  vi.mocked(h.host.createConversation).mockImplementation(async () => {
    h.records.set(created.id, created);
    return completion.promise;
  });
  const { attachment } = h.pool.acquire({ conversationId: null, providerId: 'claude', draftModel: 'claude-sonnet-4-5' }, { reveal() {} });
  const original = attachment.runtime;
  const first = original.withModel(model => model.inputController.sendMessage({ content: 'Original user task' }));
  const firstResult = first.catch(error => error as unknown);
  await waitFor(() => expect(h.records.has('created')).toBe(true));
  const sending = h.binding.port.send({ sessionId: 'created', text: 'Mailbox follow-up' }, signal());
  // Creation has published its metadata, but its original runtime has not adopted the ID yet.
  await new Promise(resolve => setTimeout(resolve, 0));
  try { expect(h.pool.get('created')).toBeNull(); }
  finally {
    const duplicate = h.pool.get('created');
    if (duplicate) { duplicate.cancelTurn('user'); await duplicate.turns.drain(); await h.pool.retire('created'); }
    completion.resolve(created);
  }
  await sending;
  await waitFor(() => expect(h.backend.sessions[0]?.requests.length).toBeGreaterThan(0));
  expect(h.pool.get('created')).toBe(original);
  expect(requestText(h.backend.latest.requests[0])).toBe('Original user task');
  h.backend.latest.complete();
  expect(await firstResult).toBeUndefined();
  await waitFor(() => expect(h.backend.latest.requests).toHaveLength(2));
  expect(decodeSessionMessage(requestText(h.backend.latest.requests[1]))?.text).toBe('Mailbox follow-up');
  h.backend.latest.complete();
  await original.turns.drain();
});

const sonnetId = 'claude-code/claude-sonnet-4-5';
const haikuId = 'claude-code/claude-haiku-4-5';

it('switches an existing session\'s reasoning for the delivered turn and later user turns, not the running one', async () => {
  const h = (await setup());
  const runtime = h.pool.ensure({ conversationId: 'recipient', providerId: 'claude', draftModel: null });
  await runtime.withModel(async model => {
    const running = model.inputController.sendMessage({ content: 'User first' });
    await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
    expect(await h.binding.port.send({ sessionId: 'recipient', text: 'Go faster', reasoning: 'low' }, signal()))
      .toEqual({ sessionId: 'recipient', title: 'recipient', provider: 'claude', status: 'queued' });
    expect(h.refreshModelControls).toHaveBeenCalledWith('claude');
    h.backend.latest.complete();
    await running;
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(2));
    expect(modelChoice(h.backend.latest.requests[0])).toEqual({ model: sonnetId, reasoning: 'high' });
    expect(decodeSessionMessage(requestText(h.backend.latest.requests[1]))?.text).toBe('Go faster');
    expect(modelChoice(h.backend.latest.requests[1])).toEqual({ model: sonnetId, reasoning: 'low' });
    h.backend.latest.complete();
    await runtime.turns.drain();
    const later = model.inputController.sendMessage({ content: 'User later' });
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(3));
    expect(modelChoice(h.backend.latest.requests[2])).toEqual({ model: sonnetId, reasoning: 'low' });
    h.backend.latest.complete();
    await later;
  });
  // The saved preference is untouched; the choice belongs to the session.
  expect(h.host.settings.effortLevel).toBe('high');
});

it('switches a history-only session\'s model without opening it in a tab', async () => {
  const h = (await setup());
  expect(h.pool.get('recipient')).toBeNull();
  expect(await h.binding.port.send({ sessionId: 'recipient', text: 'Use Haiku', model: 'claude-haiku-4-5' }, signal()))
    .toEqual({ sessionId: 'recipient', title: 'recipient', provider: 'claude', status: 'started' });
  expect(h.host.getConversationSummary('recipient')!.selectedModel).toBe(haikuId);
  expect(h.pool.getAttachment('recipient')).toBeNull();
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  expect(modelChoice(h.backend.latest.requests[0])).toEqual({ model: haikuId, reasoning: null });
  h.backend.latest.complete();
  await h.pool.get('recipient')!.turns.drain();
});

it.each([
  ['an unavailable model', { sessionId: 'recipient', model: 'unavailable' },
    /^Unknown model "unavailable" for claude\. Available: claude-code\/claude-sonnet-4-5, claude-code\/claude-haiku-4-5$/],
  ['an unsupported reasoning level', { sessionId: 'recipient', reasoning: 'max' },
    /^Unknown reasoning "max" for claude model claude-code\/claude-sonnet-4-5\. Available: low, high$/],
  ['reasoning for the switched model without effort control', { sessionId: 'recipient', model: 'claude-haiku-4-5', reasoning: 'low' },
    /^Model claude-code\/claude-haiku-4-5 for claude has no reasoning control\.$/],
  ['a self-send', { sessionId: 'sender', model: 'claude-haiku-4-5', reasoning: 'low' }, /cannot send a message to itself/],
  ['an archived destination', { sessionId: 'archived', model: 'claude-haiku-4-5' }, /does not exist or is archived/],
])('rejects an existing-session switch with %s and changes nothing', async (_label, choice, error) => {
  const h = (await setup());
  const runtime = h.pool.ensure({ conversationId: choice.sessionId, providerId: 'claude', draftModel: null });
  const before = getSessionSettingsSnapshot(runtime, h.host);
  await expect(h.binding.port.send({ text: 'Hello', ...choice }, signal())).rejects.toThrow(error);
  expect(h.records.get(choice.sessionId)!.selectedModel).toBe('claude-sonnet-4-5');
  expect(h.saves).toEqual([]);
  const after = getSessionSettingsSnapshot(runtime, h.host);
  expect({ model: after.model, reasoning: after.reasoning }).toEqual({ model: before.model, reasoning: before.reasoning });
  expect(runtime.mailbox?.hasPending ?? false).toBe(false);
  expect(h.backend.sessions).toHaveLength(0);
});

it('applies no switch when the call is cancelled before admission', async () => {
  const h = (await setup());
  const cancelled = new AbortController();
  cancelled.abort();
  await expect(h.binding.port.send({ sessionId: 'recipient', text: 'Hello', model: 'claude-haiku-4-5' }, cancelled.signal)).rejects.toThrow();
  expect(h.records.get('recipient')!.selectedModel).toBe('claude-sonnet-4-5');
  expect(h.pool.get('recipient')).toBeNull();
});

describe('outside-client API', () => {
  it.each([
    [{ profile: ' ' }, /profile.*non-empty/],
    [{ profile: 42 as unknown as string }, /profile.*non-empty/],
    [{ profile: 'Writer', provider: 'claude' }, /requires "model"/],
    [{ profile: 'Writer', model: 'claude-sonnet-4-5' }, /Unknown profile/],
    [{ profile: 'Writer', reasoning: 'low' }, /Unknown profile/],
  ] as const)('rejects invalid profile options %j before creating or focusing anything', async (options, error) => {
    const h = await setup();
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    await expect(api.openDraft(options)).rejects.toThrow(error);
    await expect(api.createSession({ ...options, text: 'Check' })).rejects.toThrow(error);
    expect(h.views.openDraft).not.toHaveBeenCalled();
    expect(h.host.createConversation).not.toHaveBeenCalled();
  });

  it('discovers current session options without a caller-specific project marker', async () => {
    const projects = createProjectsFake([projectRecord({ id: 'p', name: 'Notes' }), projectRecord({ id: 'old', isArchived: true })]);
    const h = await setup({ members: { sender: 'p' }, projects });
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    expect(await api.listSessionOptions()).toEqual({
      providers: [{ provider: 'claude', default: true, models: [
        { id: 'claude-code/claude-sonnet-4-5', default: true, reasoning: { options: ['low', 'high'], default: 'high' } },
        { id: 'claude-code/claude-haiku-4-5' },
      ] }],
      projects: [{ projectId: 'p', name: 'Notes' }],
    });
    projects.remove('p');
    expect((await api.listSessionOptions()).projects).toEqual([]);
    expect(h.pool.getAll()).toHaveLength(0);
    expect(h.host.createConversation).not.toHaveBeenCalled();
  });

  it.each(['deepseek', 'opencode'] as const)('excludes unavailable %s selections and rejects a stale default before creation', async provider => {
    const h = await setup();
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    const entry = modelCatalogCases.find(row => row.id === provider)!;
    await h.host.mutateSettings(settings => {
      entry.populate(settings);
      settings.lastSelectedChatModel = { providerId: provider, model: entry.selected };
      const config = settings.providerConfigs[provider]!;
      config.discoveredModels = provider === 'opencode' ? [] : entry.read(settings).map(model => ({ ...model, available: false }));
    });
    const { providers } = await api.listSessionOptions();
    expect.soft(providers.find(row => row.provider === provider)).toEqual({ provider, models: [] });
    await expect.soft(api.createSession({ text: 'Explicit', provider, model: entry.selected })).rejects.toThrow(/model/);
    await expect(api.createSession({ text: 'Implicit' })).rejects.toThrow(/model/);
    expect(h.host.createConversation).not.toHaveBeenCalled();
  });

  it('saves the OpenCode effort on the first API turn after discovery', async () => {
    const h = await setup({ providerId: 'opencode' });
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    ProviderWorkspaceRegistry.register('opencode', { initialize: async () => ({}) });
    vi.mocked(h.host.createConversation).mockImplementation(options => h.repository.create(options));
    const entry = modelCatalogCases.find(candidate => candidate.id === 'opencode')!;
    await h.host.mutateSettings(settings => entry.populate(settings));
    const first = h.backend.nextRequest(() => true);
    const { sessionId } = await api.createSession({ provider: 'opencode', model: entry.selected, text: 'Start' });
    expect((await first).configuration.reasoning).toBeNull();
    h.backend.latest.complete();
    await h.pool.get(sessionId)!.turns.drain();
    expect(h.repository.getSummary(sessionId)?.selectedReasoning).toBeUndefined();
    expect(h.saves.filter(patch => 'selectedReasoning' in patch)).toHaveLength(0);

    await h.host.mutateSettings(settings => {
      settings.providerConfigs.opencode!.thinkingOptionsByModel = {
        'anthropic/selected': [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }],
      };
    });
    const next = h.backend.nextRequest(() => true);
    await api.send(sessionId, { text: 'Continue' });
    expect((await next).configuration.reasoning).toBe('high');
    h.backend.latest.complete();
    await h.pool.get(sessionId)!.turns.drain();
    expect(h.repository.getSummary(sessionId)?.selectedReasoning).toBe('high');
  });

  it.each(['codex', 'opencode'] as const)('submits the supported %s default with omitted and explicit reasoning', async provider => {
    const h = await setup({ providerId: provider });
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    ProviderWorkspaceRegistry.register(provider, { initialize: async () => ({}) });
    vi.mocked(h.host.createConversation).mockImplementation(options => h.repository.create(options));
    await h.host.mutateSettings(settings => {
      modelCatalogCases.find(entry => entry.id === provider)!.populate(settings);
      settings.savedProviderEffort[provider] = 'high';
      const config = settings.providerConfigs[provider]!;
      if (provider === 'codex') {
        config.discoveredModels = [TEST_CODEX_CATALOG[1]];
        config.visibleModels = [TEST_CODEX_CATALOG[1].model];
      } else {
        config.thinkingOptionsByModel = { 'anthropic/selected': [{ value: 'medium', label: 'Medium' }] };
      }
    });
    const { providers } = await api.listSessionOptions();
    const model = providers.find(row => row.provider === provider)!.models[0];
    expect.soft(model.reasoning).toEqual({ options: ['medium'], default: 'medium' });
    for (const reasoning of [undefined, model.reasoning!.default]) {
      const first = h.backend.nextRequest(() => true);
      const { sessionId } = await api.createSession({ text: 'Start', provider, model: model.id, reasoning });
      expect.soft(modelChoice(await first)).toEqual({ model: model.id, reasoning: 'medium' });
      expect(h.repository.getSummary(sessionId)?.selectedReasoning).toBe('medium');
      h.backend.latest.complete();
      await h.pool.get(sessionId)!.turns.drain();
    }
  });

  it.each([
    { projectId: 'missing' }, { linkedContentPath: 'missing.md' }, { model: 'missing' },
    { provider: 'claude' }, { reasoning: 'missing' }, { text: 42 as unknown as string },
  ])('rejects invalid draft options %j before opening a view', async options => {
    const h = await setup();
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    await expect(api.openDraft(options)).rejects.toThrow();
    expect(h.views.openDraft).not.toHaveBeenCalled();
  });

  it('rejects a cached draft action after shutdown before looking up a replacement view', async () => {
    const h = await setup();
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    await h.service.dispose();
    await expect(api.openDraft({ text: 'stale' })).rejects.toThrow(/shutting down/);
    expect(h.views.openDraft).not.toHaveBeenCalled();
  });

  it('creates a user session with new-chat defaults independent of the active project', async () => {
    const h = await setup({ members: { sender: 'p' }, projects: createProjectsFake([projectRecord({ id: 'p' })]) });
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    const first = h.backend.nextRequest(() => true);
    const options = { text: 'Start here' };
    const starting = api.createSession(options);
    options.text = 'Next prompt';
    expect(await starting).toEqual({ sessionId: 'created', status: 'started' });
    expect(h.host.createConversation).toHaveBeenCalledWith({
      onIdAllocated: expect.any(Function), providerId: 'claude', selectedModel: 'claude-code/claude-sonnet-4-5', selectedReasoning: 'high',
    });
    expect(requestText(await first)).toBe('Start here');
    expect(h.views.openSession).not.toHaveBeenCalled();
    h.backend.latest.complete();
    await h.pool.get('created')!.turns.drain();
  });

  it('keeps the supplied session title through the first turn without sending it to the provider', async () => {
    const h = await setup();
    vi.mocked(h.host.createConversation).mockImplementation(options => h.repository.create(options));
    h.host.renameConversation = (id, title) => h.repository.rename(id, title);
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    const first = h.backend.nextRequest(() => true);
    const { sessionId } = await api.createSession({ text: 'Summarize the week', title: '  Weekly digest  ' });
    expect(requestText(await first)).toBe('Summarize the week');
    h.backend.latest.complete();
    await h.pool.get(sessionId)!.turns.drain();
    expect(h.saveMetadata).toHaveBeenLastCalledWith(expect.objectContaining({ id: sessionId, title: 'Weekly digest' }));
    expect((await api.listSessions({ query: 'digest' })).sessions).toMatchObject([{ sessionId, title: 'Weekly digest' }]);
    await h.host.renameConversation(sessionId, 'Weekly notes');
    expect((await api.listSessions({ query: 'notes' })).sessions).toMatchObject([{ sessionId, title: 'Weekly notes' }]);
  });

  it.each([
    [{ title: '   ' }, /title/],
    [{ title: 12 as unknown as string }, /title/],
    [{ text: '   ' }, /text/],
    [{ provider: 'claude' }, /requires "model"/],
    [{ provider: null as unknown as string, model: 'claude-sonnet-4-5' }, /provider/],
    [{ provider: 'missing', model: 'foo' }, /provider/],
    [{ model: 'missing' }, /model/],
    [{ reasoning: 'missing' }, /reasoning/],
    [{ projectId: 'old' }, /project/],
    [{ linkedContentPath: '../Outside.md' }, /Invalid Linked content path/],
    [{ linkedContentPath: 'Missing.md' }, /Missing.md/],
  ] as const)('rejects invalid plugin creation options %j before publication', async (options, error) => {
    const h = await setup({ projects: createProjectsFake([projectRecord({ id: 'old', isArchived: true })]) });
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    await expect(api.createSession({ text: 'Start here', ...options })).rejects.toThrow(error);
    expect(h.host.createConversation).not.toHaveBeenCalled();
    expect(h.pool.getAll()).toHaveLength(0);
  });

  it.each([
    { label: 'tool only', finalText: undefined, isError: false, interrupted: false, trailingNotification: false, expected: '(no reply)' },
    { label: 'blank text after work', finalText: ' \n', isError: false, interrupted: false, trailingNotification: false, expected: '(no reply)' },
    { label: 'failed tool', finalText: undefined, isError: true, interrupted: false, trailingNotification: false, expected: '(error)' },
    { label: 'stopped after work', finalText: undefined, isError: false, interrupted: true, trailingNotification: false, expected: '(interrupted)' },
    { label: 'final text after work', finalText: 'The note is up to date.', isError: false, interrupted: false, trailingNotification: false, expected: 'The note is up to date.' },
    { label: 'notification after final text', finalText: 'The note is up to date.', isError: false, interrupted: false, trailingNotification: true, expected: 'The note is up to date.' },
  ])('reads the final answer after notification-split work: $label', async ({ finalText, isError, interrupted, trailingNotification, expected }) => {
    const h = (await setup());
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    await api.send('recipient', { text: 'Inspect the note' });
    await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
    const native = h.backend.latest;
    const model = h.pool.get('recipient')!.peekModel!;
    native.emitText('I will inspect the note.');
    await waitFor(() => expect(model.state.currentTextContent).toContain('I will inspect the note.'));
    native.emitSessionEvent({ type: 'task_notification', content: 'An earlier task finished.' });
    native.emitOutput({ type: 'tool_started', toolCallId: 'inspect', toolScope: { kind: 'main' }, name: 'Read', input: { file_path: 'note.md' } });
    native.emitOutput({ type: 'tool_completed', toolCallId: 'inspect', toolScope: { kind: 'main' }, content: 'Current note content.', isError });
    if (finalText) native.emitText(finalText);
    await waitFor(() => expect(model.state.currentTextContent).toBe(finalText ?? ''));
    if (trailingNotification) {
      native.emitSessionEvent({ type: 'task_notification', content: 'Another earlier task finished.' });
    }
    if (interrupted) native.cancel();
    else native.complete();
    await h.pool.get('recipient')!.turns.drain();

    expect(model.state.messages.some(message => message.responseContinuationOf !== undefined)).toBe(true);
    expect(await api.read('recipient')).toBe(expected);
    const snapshot = await h.binding.port.read({ sessionId: 'recipient' }, signal());
    expect(snapshot).toMatchObject({ fromTurn: 1, toTurn: 1, totalTurns: 1 });
    expect(snapshot.content.slice(snapshot.content.indexOf('## T1 user\n')))
      .toBe(`## T1 user\nInspect the note\n\n## T1 assistant\n${expected}\n`);
  });

  it('delivers client text as the user\'s own prompt, reports the active session, and reads the finished reply', async () => {
    const h = (await setup());
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    expect(api.version).toBe(1);
    expect(api.getActiveSessionId()).toBe('sender');
    expect(await api.send('recipient', { text: 'What is next?' })).toBe('started');
    await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
    // No session envelope: the provider receives exactly what the user said.
    expect(requestText(h.backend.latest.requests[0])).toBe('What is next?');
    h.backend.latest.emitText('Ship the release.');
    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
    await waitFor(() => expect(h.settled).toEqual(['recipient']));
    expect(await api.read('recipient')).toBe('Ship the release.');
    // Persisted as an ordinary user prompt, so history shows no session sender.
    const prompt = await waitFor(() => {
      const saved = h.saves.flatMap(patch => patch.messages ?? []).find(message => message.role === 'user');
      expect(saved).toBeDefined();
      return saved!;
    });
    expect(prompt).toMatchObject({ content: 'What is next?', displayContent: 'What is next?' });
    expect(prompt.sessionMessage).toBeUndefined();
  });

  it('tells the user when a queued prompt of theirs is dropped', async () => {
    const h = await setup();
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    await api.send('recipient', { text: 'Running' });
    await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
    expect(await api.send('recipient', { text: 'Waiting' })).toBe('queued');
    vi.mocked(Notice).mockClear();
    const runtime = h.pool.get('recipient')!;
    runtime.cancelTurn('user');
    expect(vi.mocked(Notice).mock.calls).toEqual([['A prompt could not be delivered.']]);
    await runtime.turns.drain();
  });

  it('ends a started turn even if it rolls back before provider handoff', async () => {
    const h = await setup();
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    vi.spyOn(h.host.executionPersistence, 'assertConversationExecutionAuthority').mockRejectedValueOnce(new Error('Stale binding'));
    expect(await api.send('recipient', { text: 'Unsent' })).toBe('started');
    await waitFor(() => expect(h.settled).toEqual(['recipient']));
    expect(h.backend.sessions.flatMap(session => session.requests)).toEqual([]);
    expect(await api.read('recipient')).toBe('');
  });

  it('ends a compaction turn once', async () => {
    const h = await setup();
    const runtime = h.pool.ensure({ conversationId: 'recipient', providerId: 'claude', draftModel: null });
    await runtime.withModel(async model => {
      const request = h.backend.nextRequest(() => true);
      const sending = model.inputController.sendMessage({ content: '/compact' });
      await request;
      expect(h.settled).toEqual([]);
      h.backend.latest.complete();
      await sending;
      expect(h.settled).toEqual(['recipient']);
    });
  });

  it.each([
    { followUp: 'none', turns: 1 },
    { followUp: 'user', turns: 2 },
    { followUp: 'mailbox during turn', turns: 2, status: 'queued' },
    { followUp: 'mailbox between turns', turns: 2, status: 'started' },
  ])('defers turn-ended events while a subagent runs and accepts input (follow-up $followUp)', async ({ followUp, turns, status }) => {
    const h = await setup();
    const runtime = h.pool.ensure({ conversationId: 'recipient', providerId: 'claude', draftModel: null });
    await runtime.withModel(async model => {
      const request = h.backend.nextRequest(() => true);
      const sending = model.inputController.sendMessage({ content: 'Research' });
      await request;
      const native = h.backend.latest;
      native.establishChild('native-session');
      native.emitOutput({
        type: 'tool_started', toolCallId: 'task', toolScope: { kind: 'main' }, name: 'Agent',
        input: { description: 'Research', prompt: 'Find details', run_in_background: true },
      });
      native.emitOutput({
        type: 'tool_completed', toolCallId: 'task', toolScope: { kind: 'main' }, content: 'Launched',
        providerPayload: { rawOutput: { isAsync: true, status: 'async_launched', agentId: 'agent' } },
      });
      if (followUp === 'user') await model.inputController.sendMessage({ content: 'Follow up' });
      const send = () => h.binding.port.send({ sessionId: 'recipient', text: 'Follow up' }, signal());
      let receipt;
      if (followUp === 'mailbox during turn') receipt = await send();
      native.complete();
      await sending;
      if (followUp === 'mailbox between turns') receipt = await send();
      expect(receipt?.status).toBe(status);
      await waitFor(() => expect(native.requests).toHaveLength(turns));
      const incoming = native.requests.slice(1).map(request => decodeSessionMessage(requestText(request))?.text);
      expect(incoming.filter(Boolean)).toEqual(status ? ['Follow up'] : []);
      if (turns === 2) {
        native.complete();
        await runtime.turns.drain();
      }
      expect(runtime.isMainWorking).toBe(true);
      expect(h.settled).toEqual([]);
      native.emitSessionEvent({
        type: 'async_subagent_completed', originatingTurnId: 'task', subagentId: 'agent',
        providerSessionId: 'native-session', status: 'completed', result: 'Found it.',
      });
      await runtime.awaitBackgroundWork();
      expect(runtime.isMainWorking).toBe(false);
      expect(h.settled).toEqual(Array(turns).fill('recipient'));
    });
  });

  it('ignores a declined side submission', async () => {
    const h = await setup();
    const runtime = h.pool.ensure({ conversationId: 'recipient', providerId: 'claude', draftModel: null });
    await runtime.withModel(async () => {
      expect(await runtime.sideChat.handleCommandSubmission('Discuss', [])).toBe(false);
      expect(h.backend.sessions).toHaveLength(0);
      expect(h.settled).toEqual([]);
    });
  });

  it('keeps a streaming automatic reply out of completed-history reads until its turn completes', async () => {
    const h = (await setup());
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    await api.send('recipient', { text: 'Start the job' });
    await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
    const native = h.backend.latest;
    native.emitText('Waiting for the job.');
    native.complete();
    await h.pool.get('recipient')!.turns.drain();
    const streamed = h.nextSignal(entry => {
      const progress = isProgress(entry) ? (entry.signal as Extract<SessionSignal, { type: 'progress' }>).progress : null;
      return progress?.kind === 'text' && progress.text === 'Checking the result.';
    });
    native.emitBackgroundEvent({ type: 'background_turn_started' });
    native.emitBackgroundEvent({ type: 'text_delta', text: 'Checking the result.' });
    await streamed;
    expect(h.settled).toEqual(['recipient']);
    expect(await api.read('recipient')).toBe('Waiting for the job.');
    const partial = await h.binding.port.read({ sessionId: 'recipient' }, signal());
    expect(partial.content).toContain('## T1 assistant\nWaiting for the job.');
    expect(partial.content).not.toContain('Checking the result.');

    native.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'completed', nativeAssistantId: 'automatic' });
    await h.pool.get('recipient')!.awaitBackgroundWork();
    expect(h.settled).toEqual(['recipient', 'recipient']);
    expect(await api.read('recipient')).toBe('Checking the result.');
    expect((await h.binding.port.read({ sessionId: 'recipient' }, signal())).content).toContain('Checking the result.');
  });

  it.each([1, 2])('preserves each completion when %i automatic replies queue behind a save', async count => {
    const reads: Promise<string>[] = [];
    const h = await setup({ onTurnEnded: id => reads.push(api.read(id)) });
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    const { attachment } = h.pool.acquire({ conversationId: 'recipient', providerId: 'claude', draftModel: null }, { reveal() {} });
    onTestFinished(() => h.pool.release(attachment));
    await api.send('recipient', { text: 'Start the job' });
    await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
    const native = h.backend.latest;
    native.emitText('Previous reply');
    native.complete();
    const runtime = h.pool.get('recipient')!;
    await runtime.turns.drain();
    expect(await Promise.all(reads)).toEqual(['Previous reply']);

    const saving = deferred<void>();
    const release = deferred<void>();
    const update = h.host.updateConversation.bind(h.host);
    vi.spyOn(h.host, 'updateConversation').mockImplementationOnce(async (...args) => {
      saving.resolve();
      await release.promise;
      return update(...args);
    });
    try {
      native.emitSessionEvent({ type: 'task_notification', content: 'An earlier task finished.' });
      await saving.promise;
      // A provider can close one automatic turn and open the next in the same callback.
      for (let index = 1; index <= count; index++) {
        const id = 'automatic-' + index;
        native.emitBackgroundEvent({ type: 'background_turn_started' }, id);
        native.emitBackgroundEvent({ type: 'text_delta', text: 'Automatic reply ' + index }, id);
        native.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'completed', nativeAssistantId: id }, id);
      }
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(h.settled).toEqual(['recipient']);
    } finally {
      release.resolve();
      await runtime.awaitBackgroundWork();
    }
    expect(h.settled).toEqual(Array<string>(count + 1).fill('recipient'));
    const replies = await Promise.all(reads.slice(1));
    expect(replies).not.toContain('Previous reply');
    expect(replies.at(-1)).toBe('Automatic reply ' + count);
  });

  it('reads turns after a provider transition replaced the session an automatic turn was streaming in', async () => {
    const h = (await setup());
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    // An open chat keeps its transcript model across the transition.
    const { attachment } = h.pool.acquire({ conversationId: 'recipient', providerId: 'claude', draftModel: null }, { reveal() {} });
    onTestFinished(() => h.pool.release(attachment));
    await api.send('recipient', { text: 'Start the job' });
    await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
    const replaced = h.backend.latest;
    replaced.emitText('Waiting for the job.');
    replaced.complete();
    await h.pool.get('recipient')!.turns.drain();
    const streamed = h.nextSignal(entry => {
      const progress = isProgress(entry) ? (entry.signal as Extract<SessionSignal, { type: 'progress' }>).progress : null;
      return progress?.kind === 'text' && progress.text === 'Checking the result.';
    });
    replaced.emitBackgroundEvent({ type: 'background_turn_started' });
    replaced.emitBackgroundEvent({ type: 'text_delta', text: 'Checking the result.' });
    await streamed;
    const model = h.pool.get('recipient')!.peekModel;
    await h.host.providerHost.executionLifecycleRegistry.runTransition(['claude'], async () => undefined);
    expect(h.pool.get('recipient')!.peekModel).toBe(model);

    expect(await api.send('recipient', { text: 'What changed?' })).toBe('started');
    await waitFor(() => expect(h.backend.sessions).toHaveLength(2));
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(1));
    h.backend.latest.emitText('The settings changed.');
    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
    expect(await api.read('recipient')).toBe('The settings changed.');
    const read = await h.binding.port.read({ sessionId: 'recipient' }, signal());
    expect(read).toMatchObject({ totalTurns: 2 });
    expect(read.content).toContain('## T2 user\nWhat changed?\n\n## T2 assistant\nThe settings changed.');
  });

  it('reads no reply from a first turn that is still running after a steer', async () => {
    const h = (await setup());
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    await api.send('recipient', { text: 'Inspect the note' });
    await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
    const native = h.backend.latest;
    const steers: ProviderExecutionRequest[] = [];
    Object.assign(native, { steer: async (request: ProviderExecutionRequest) => { steers.push(request); return true; } });
    native.emitText('I am still inspecting.');
    expect(await api.send('recipient', { text: 'Also check the links', mode: 'steer' })).toBe('steered');
    native.emitOutput({ type: 'user_message_started', content: requestText(native.requests[0]), nativeUserMessageId: 'native-start' });
    native.emitOutput({ type: 'user_message_started', content: requestText(steers[0]), nativeUserMessageId: 'native-steer' });
    const model = h.pool.get('recipient')!.peekModel!;
    await waitFor(() => expect(model.state.messages.some(message => message.userMessageId === 'native-steer')).toBe(true));
    expect(await api.read('recipient')).toBe('');
    native.emitText('Both look fine.');
    native.complete();
    await h.pool.get('recipient')!.turns.drain();
    expect(await api.read('recipient')).toBe('Both look fine.');
  });

  it('stops a running session through send without text, and requires text otherwise', async () => {
    const h = (await setup());
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    await expect(api.send('recipient', {})).rejects.toThrow('"text" is required unless mode is "interrupt"');
    await expect(api.send('recipient', { mode: 'steer' })).rejects.toThrow('"text" is required unless mode is "interrupt"');
    await api.send('recipient', { text: 'Long task' });
    await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
    expect(h.settled).toEqual([]);
    expect(await api.send('recipient', { mode: 'interrupt' })).toBe('interrupted');
    expect(h.backend.latest.cancelCalls).toBe(1);
    await h.pool.get('recipient')!.turns.drain();
    await waitFor(() => expect(h.settled).toEqual(['recipient']));
    expect(await api.send('recipient', { mode: 'interrupt' })).toBe('idle');
  });
  /** Sends through the API and returns once the provider has the request. */
  async function startTurn(h: Awaited<ReturnType<typeof setup>>, text = 'Start') {
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    const handoff = h.backend.nextRequest(() => true);
    await api.send('recipient', { text });
    await handoff;
    const native = h.backend.latest;
    return { api, native, port: native.config.interactionPort };
  }

  it.each(['unread', 'error'] as const)('reports and acknowledges the %s tab badge without opening the session', async review => {
    const h = await setup();
    const { api, native } = await startTurn(h);
    const runtime = h.pool.get('recipient')!;
    native.emitText('Reply');
    if (review === 'error') native.emitOutput({ type: 'execution_error', category: 'provider', message: 'Overloaded', recoverable: false });
    else native.complete();
    await runtime.turns.drain();
    await api.read('recipient');
    expect((await api.listSessions()).sessions[0]).toMatchObject({ sessionId: 'recipient', status: 'idle', review });
    expect((await h.binding.port.list(listArgs(), signal())).sessions[0]).not.toHaveProperty('review');
    await api.markRead('recipient');
    expect(runtime.statusAttention).toBeNull();
    expect((await api.listSessions()).sessions[0]).not.toHaveProperty('review');
    await api.markRead('sender');
    expect(h.pool.get('sender')).toBeNull();
    expect(h.views.openSession).not.toHaveBeenCalled();
  });

  it('lists sessions like the list tool, with live status and no caller row', async () => {
    const h = await setup();
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    expect(await api.listSessions()).toEqual({ sessions: [
      { sessionId: 'recipient', lastActivityAt: testTime(), title: 'recipient', provider: 'claude', status: 'idle', active: false },
      { sessionId: 'sender', lastActivityAt: testTime({ minutes: -1 }), title: 'Research', provider: 'claude', status: 'idle', active: true },
    ] });
    expect(await api.listSessions({ limit: 1 })).toEqual({ sessions: [
      { sessionId: 'recipient', lastActivityAt: testTime(), title: 'recipient', provider: 'claude', status: 'idle', active: false },
    ], truncated: true });
    await expect(api.listSessions({ limit: 0 })).rejects.toThrow('"limit" must be a positive integer.');
    const { native } = await startTurn(h);
    const running = (await api.listSessions()).sessions[0];
    expect(running).toMatchObject({ sessionId: 'recipient', status: 'running' });
    if (running.status !== 'idle') expectTypeOf(running.review).toBeUndefined();
    const requested = h.nextSignal(isInteraction('q', true));
    const question = native.config.interactionPort.askUserQuestion({
      interactionId: 'q', sessionInstanceId: native.sessionInstanceId, turnId: native.activeTurnId, kind: 'question',
      input: { questions: [{ question: 'Proceed?', options: [{ label: 'Yes', description: '' }] }] },
    }, new AbortController().signal);
    question.catch(() => undefined);
    await requested;
    await api.markRead('recipient');
    expect((await api.listSessions()).sessions[0]).toMatchObject({ sessionId: 'recipient', status: 'awaiting-user' });
    native.config.interactionPort.dismissInteraction('q', 'native-rejected');
    await expect(question).rejects.toThrow('Provider interaction is stale');
    native.complete();
    await h.pool.get('recipient')!.turns.drain();
  });

  it('signals every streamed block as it is received, before the turn ends', async () => {
    const h = await setup();
    const { api, native } = await startTurn(h, 'Inspect the note');
    // Each step is observed while the turn still runs, so buffering until completion would fail.
    const step = async (emit: () => void) => {
      const next = h.nextSignal(isProgress);
      emit();
      const entry = await next;
      expect(entry.sessionId).toBe('recipient');
      return (entry.signal as Extract<SessionSignal, { type: 'progress' }>).progress;
    };
    const thinking = await step(() => native.emitOutput({ type: 'thinking_delta', text: 'Plan' }));
    const { messageId } = thinking;
    expect(thinking).toEqual({ kind: 'thinking', messageId, blockIndex: 0, text: 'Plan' });
    expect(await step(() => native.emitText('I will '))).toEqual({ kind: 'text', messageId, blockIndex: 1, text: 'I will ' });
    expect(await step(() => native.emitText('look.'))).toEqual({ kind: 'text', messageId, blockIndex: 1, text: 'I will look.' });
    expect(await step(() => native.emitOutput({ type: 'tool_started', toolCallId: 'inspect', toolScope: { kind: 'main' }, name: 'Read', input: { file_path: 'note.md' } })))
      .toEqual({ kind: 'tool', messageId, toolId: 'inspect', toolName: 'Read', status: 'running' });
    expect(await step(() => native.emitOutput({ type: 'tool_completed', toolCallId: 'inspect', toolScope: { kind: 'main' }, content: 'Content.', isError: false })))
      .toEqual({ kind: 'tool', messageId, toolId: 'inspect', toolName: 'Read', status: 'completed' });
    expect(await step(() => native.emitText('Done.'))).toEqual({ kind: 'text', messageId, blockIndex: 3, text: 'Done.' });
    // A notice is a block of its own, as the transcript shows it.
    expect(await step(() => native.emitOutput({ type: 'notice', message: 'Rate limited', level: 'warning' })))
      .toEqual({ kind: 'text', messageId, blockIndex: 4, text: '⚠️ **Warning:** Rate limited' });
    expect(h.pool.get('recipient')!.isWorking).toBe(true);
    native.complete();
    await h.pool.get('recipient')!.turns.drain();
    expect(await api.read('recipient')).toBe('Done.\n\n⚠️ **Warning:** Rate limited');
  });

  it('signals a notice after thinking as a new text block, and a terminal execution error as text', async () => {
    const h = await setup();
    const { native } = await startTurn(h, 'Inspect the note');
    const step = async (emit: () => void) => {
      const next = h.nextSignal(isProgress);
      emit();
      const progress = ((await next).signal as Extract<SessionSignal, { type: 'progress' }>).progress;
      return { kind: progress.kind, ...('blockIndex' in progress ? { blockIndex: progress.blockIndex, text: progress.text } : {}) };
    };
    expect(await step(() => native.emitOutput({ type: 'thinking_delta', text: 'Plan' }))).toEqual({ kind: 'thinking', blockIndex: 0, text: 'Plan' });
    expect(await step(() => native.emitOutput({ type: 'notice', message: 'Slow', level: 'info' })))
      .toEqual({ kind: 'text', blockIndex: 1, text: '⚠️ **Notice:** Slow' });
    expect(await step(() => native.emitText('Answer'))).toEqual({ kind: 'text', blockIndex: 2, text: 'Answer' });
    expect(await step(() => native.emitOutput({ type: 'execution_error', category: 'provider', message: 'Overloaded', recoverable: false })))
      .toEqual({ kind: 'text', blockIndex: 3, text: '**Error:** Overloaded' });
    await h.pool.get('recipient')!.turns.drain();
  });

  it('rejects archived sessions and conflicting focus requests before opening a view', async () => {
    const h = await setup();
    const api = createClaudianAPI(h.service, h.views, () => h.host.settings);
    await expect(api.markRead('archived')).rejects.toThrow('The session does not exist or is archived');
    // @ts-expect-error JavaScript callers can still pass conflicting options.
    await expect(api.openSession('recipient', { focus: true, background: true })).rejects.toThrow(/focus/);
    await expect(api.openSession('archived', { background: true })).rejects.toThrow('The session does not exist or is archived');
    await expect(api.openSession('archived')).rejects.toThrow('The session does not exist or is archived');
    expect(h.views.openSession).not.toHaveBeenCalled();
  });

  it('refuses every call while the plugin API is turned off, then follows the setting', async () => {
    const h = await setup();
    const { api, native, port } = await startTurn(h);
    const requested = h.nextSignal(isInteraction('approve', true));
    const approval = port.requestApproval({
      decisionOptions: approvalDecisionOptions(),
      interactionId: 'approve', sessionInstanceId: native.sessionInstanceId, turnId: native.activeTurnId, kind: 'approval',
      toolName: 'Bash', input: { command: 'ls' }, description: 'ls',
    }, new AbortController().signal);
    approval.catch(() => undefined);
    await requested;
    const [pending] = api.getPendingInteractions('recipient');
    const allow = pending.questions[0].options.find(option => option.decision === 'allow')!;
    const answer = { [pending.questions[0].id ?? pending.questions[0].question]: allow.value };

    await h.host.mutateSettings(settings => { settings.allowPluginAPIActions = false; });
    const refusal = 'Other plugins are not allowed to use the Claudian API';
    await expect(api.send('recipient', { text: 'Also delete the notes', mode: 'steer' })).rejects.toThrow(refusal);
    await expect(api.send('sender', { text: 'Start something else' })).rejects.toThrow(refusal);
    await expect(api.send('recipient', { mode: 'interrupt' })).rejects.toThrow(refusal);
    await expect(api.answerInteraction('recipient', 'approve', answer)).rejects.toThrow(refusal);
    await expect(api.markRead('recipient')).rejects.toThrow(refusal);
    await expect(api.openSession('recipient')).rejects.toThrow(refusal);
    await expect(api.createSession({ text: 'Start another session' })).rejects.toThrow(refusal);
    await expect(api.createSession({ text: 'Check', profile: 'Writer' })).rejects.toThrow(refusal);
    await expect(api.openDraft({ profile: 'Writer' })).rejects.toThrow(refusal);
    expect(h.host.createConversation).not.toHaveBeenCalled();
    expect(native.cancelCalls).toBe(0);
    expect(h.pool.get('sender')).toBeNull();
    expect(h.views.openSession).not.toHaveBeenCalled();
    expect(() => api.getActiveSessionId()).toThrow(refusal);
    expect(() => api.getPendingInteractions('recipient')).toThrow(refusal);
    await expect(api.listSessions()).rejects.toThrow(refusal);
    await expect(api.listProfiles()).rejects.toThrow(refusal);
    await expect(api.listSessionOptions()).rejects.toThrow(refusal);
    await expect(api.read('recipient')).rejects.toThrow(refusal);

    // The same API object follows the setting without a reload.
    await h.host.mutateSettings(settings => { settings.allowPluginAPIActions = true; });
    expect(api.getPendingInteractions('recipient')).toEqual([pending]);
    await api.answerInteraction('recipient', 'approve', answer);
    expect(await approval).toEqual({ interactionId: 'approve', value: allow.value });
    native.complete();
    await h.pool.get('recipient')!.turns.drain();
    await waitFor(() => expect(h.settled).toEqual(['recipient']));
    // Deliveries are first in, first out: a refused prompt left in the queue would reach the provider ahead of this one.
    const handoff = h.backend.nextRequest(() => true);
    await api.send('recipient', { text: 'Allowed now' });
    await handoff;
    expect(h.backend.sessions.map(session => session.requests.map(requestText))).toEqual([['Start', 'Allowed now']]);
    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
  });

  const interactionSignals = (h: Awaited<ReturnType<typeof setup>>) => h.signals
    .filter(entry => entry.signal.type === 'interaction')
    .map(entry => ({ sessionId: entry.sessionId, ...(entry.signal as object) }));

  it('exposes every approval option with its decision and answers with the chosen one', async () => {
    const h = await setup();
    const { api, native, port } = await startTurn(h);
    const requested = h.nextSignal(isInteraction('approve', true));
    const approval = port.requestApproval({
      decisionOptions: approvalDecisionOptions(),
      interactionId: 'approve', sessionInstanceId: native.sessionInstanceId, turnId: native.activeTurnId, kind: 'approval',
      toolName: 'Bash', input: { command: 'ls' }, description: 'ls', blockedPath: '/outside',
    }, new AbortController().signal);
    approval.catch(() => undefined);
    await requested;
    const [pending] = api.getPendingInteractions('recipient');
    expect(pending).toMatchObject({
      interactionId: 'approve', kind: 'approval', toolName: 'Bash', description: 'ls', blockedPath: '/outside',
    });
    expect(pending.questions).toHaveLength(1);
    expect(pending.questions[0]).toMatchObject({ multiSelect: false, isOther: false, isSecret: false });
    expect(pending.questions[0].options.map(option => option.decision)).toEqual(['deny', 'allow', 'allow-always']);
    const always = pending.questions[0].options.find(option => option.decision === 'allow-always')!;
    const key = pending.questions[0].id ?? pending.questions[0].question;
    await expect(api.answerInteraction('recipient', 'approve', { [key]: 'Not an option' })).rejects.toThrow();
    expect(api.getPendingInteractions('recipient')).toHaveLength(1);
    await api.answerInteraction('recipient', 'approve', { [key]: always.value });
    expect(await approval).toEqual({ interactionId: 'approve', value: always.value });
    expect(api.getPendingInteractions('recipient')).toEqual([]);
    expect(interactionSignals(h)).toEqual([
      { sessionId: 'recipient', type: 'interaction', interactionId: 'approve', pending: true },
      { sessionId: 'recipient', type: 'interaction', interactionId: 'approve', pending: false },
    ]);
    await expect(api.answerInteraction('recipient', 'approve', { [key]: always.value })).rejects.toThrow();
    native.complete();
    await h.pool.get('recipient')!.turns.drain();
  });

  it('answers a question with an option or custom text only where the question accepts it', async () => {
    const h = await setup();
    const { api, native, port } = await startTurn(h);
    const requested = h.nextSignal(isInteraction('ask', true));
    const question = port.askUserQuestion({
      interactionId: 'ask', sessionInstanceId: native.sessionInstanceId, turnId: native.activeTurnId, kind: 'question',
      input: { questions: [
        { id: 'color', question: 'Which color?', header: 'Color', options: [{ label: 'Red', description: 'warm' }], isOther: true },
        { question: 'Which sizes?', options: [{ label: 'S', description: '' }, { label: 'M', description: '' }], multiSelect: true },
      ] },
    }, new AbortController().signal);
    question.catch(() => undefined);
    await requested;
    expect(api.getPendingInteractions('recipient')[0]).toEqual({
      interactionId: 'ask', kind: 'question', questions: [
        { id: 'color', header: 'Color', question: 'Which color?', multiSelect: false, isOther: true, isSecret: false,
          options: [{ label: 'Red', value: 'Red', description: 'warm' }] },
        { header: 'Q2', question: 'Which sizes?', multiSelect: true, isOther: false, isSecret: false,
          options: [{ label: 'S', value: 'S', description: '' }, { label: 'M', value: 'M', description: '' }] },
      ],
    });
    // Free text only where isOther allows it; every question needs an answer.
    await expect(api.answerInteraction('recipient', 'ask', { color: 'Red', 'Which sizes?': ['XL'] })).rejects.toThrow();
    await expect(api.answerInteraction('recipient', 'ask', { color: 'Red' })).rejects.toThrow();
    await api.answerInteraction('recipient', 'ask', { color: 'Teal', 'Which sizes?': ['S', 'M'] });
    expect(await question).toEqual({ interactionId: 'ask', answers: { color: 'Teal', 'Which sizes?': ['S', 'M'] } });
    native.complete();
    await h.pool.get('recipient')!.turns.drain();
  });

  it('answers an async question only once its reply is delivered as the next prompt', async () => {
    const h = await setup();
    const { api, native } = await startTurn(h);
    const requested = h.nextSignal(entry => entry.signal.type === 'interaction' && entry.signal.pending);
    native.emitOutput({ type: 'tool_started', toolCallId: 'ask-tool', toolScope: { kind: 'main' }, name: 'AskUserQuestion', input: {
      replyMode: 'user-message', questions: [{ question: 'Which file?', options: [{ label: 'a.md', description: '' }], isOther: true }],
    } });
    native.emitOutput({ type: 'tool_completed', toolCallId: 'ask-tool', toolScope: { kind: 'main' }, content: 'Waiting for the user.', isError: false });
    native.complete();
    await h.pool.get('recipient')!.turns.drain();
    await requested;
    const [pending] = api.getPendingInteractions('recipient');
    expect(pending).toMatchObject({ kind: 'question', questions: [{ question: 'Which file?', isOther: true }] });
    // Claude formats no async reply: delivery fails, the request stays pending and can be retried.
    await expect(api.answerInteraction('recipient', pending.interactionId, { 'Which file?': 'b.md' })).rejects.toThrow();
    expect(api.getPendingInteractions('recipient')).toHaveLength(1);
    expect(native.requests).toHaveLength(1);
    vi.spyOn(ProviderRegistry, 'formatQuestionReply').mockImplementation((_provider, _tool, answers) => ({
      content: `Answer: ${String(answers['Which file?'])}`, displayContent: '',
    }));
    let delivered = false;
    const answering = api.answerInteraction('recipient', pending.interactionId, { 'Which file?': 'b.md' }).then(() => { delivered = native.requests.length === 2; });
    // While the answer is being delivered, a second answer is refused.
    await expect(api.answerInteraction('recipient', pending.interactionId, { 'Which file?': 'a.md' })).rejects.toThrow('is not awaiting an answer');
    await answering;
    expect(delivered).toBe(true);
    expect(requestText(native.requests[1])).toContain('b.md');
    expect(api.getPendingInteractions('recipient')).toEqual([]);
    native.complete();
    await h.pool.get('recipient')!.turns.drain();
  });

  it('signals an interaction settled when it is answered elsewhere', async () => {
    const h = await setup();
    const { api, native, port } = await startTurn(h);
    const requested = h.nextSignal(isInteraction('ask', true));
    const question = port.askUserQuestion({
      interactionId: 'ask', sessionInstanceId: native.sessionInstanceId, turnId: native.activeTurnId, kind: 'question',
      input: { questions: [{ question: 'Proceed?', options: [{ label: 'Yes', description: '' }] }] },
    }, new AbortController().signal);
    question.catch(() => undefined);
    await requested;
    expect(api.getPendingInteractions('recipient')).toHaveLength(1);
    const settled = h.nextSignal(isInteraction('ask', false));
    port.dismissInteraction('ask', 'native-rejected');
    await settled;
    await expect(question).rejects.toThrow('Provider interaction is stale');
    expect(api.getPendingInteractions('recipient')).toEqual([]);
    expect(interactionSignals(h)).toEqual([
      { sessionId: 'recipient', type: 'interaction', interactionId: 'ask', pending: true },
      { sessionId: 'recipient', type: 'interaction', interactionId: 'ask', pending: false },
    ]);
    expect(api.getPendingInteractions('missing')).toEqual([]);
    native.complete();
    await h.pool.get('recipient')!.turns.drain();
  });
});

describe('messages sent at a set time', () => {
  const at = testTime({ minutes: 90 });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: testDate() });
    vi.mocked(Notice).mockClear();
  });
  afterEach(() => { vi.useRealTimers(); });
  const texts = (h: Awaited<ReturnType<typeof setup>>) => h.backend.sessions.flatMap(session => session.requests)
    .map(request => decodeSessionMessage(requestText(request))?.text);

  it('reports lost scheduled mail history without retrying an accepted delivery', async () => {
    const h = await setup();
    const { scheduledPrompts } = h.service;
    await scheduledPrompts.save({ title: 'Check', recipientId: 'recipient', text: 'Current rates', mail: { kind: 'compose' }, at });
    vi.spyOn(h.host.storage.inbox, 'save').mockRejectedValueOnce(new Error('Disk full'));
    await vi.advanceTimersByTimeAsync(90 * 60_000);
    expect(h.backend.latest.requests).toHaveLength(1);
    expect(scheduledPrompts.list()).toEqual([]);
    expect(vi.mocked(Notice).mock.calls).toEqual([['Message submitted, but the inbox history could not be saved.']]);
    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
  });

  it('starts a turn at that time and not before, whatever Stop does meanwhile', async () => {
    const h = await setup();
    expect(await h.binding.port.send({ sessionId: 'recipient', text: 'Check the build', at }, signal()))
      .toEqual({ sessionId: 'recipient', title: 'recipient', provider: 'claude', status: 'scheduled', at });
    h.pool.ensure({ conversationId: 'recipient', providerId: 'claude', draftModel: null }).cancelTurn('user');

    await vi.advanceTimersByTimeAsync(90 * 60_000 - 1);
    expect(h.backend.sessions).toHaveLength(0);
    const sent = h.backend.nextRequest(() => true);
    await vi.advanceTimersByTimeAsync(1);
    await sent;
    expect(texts(h)).toEqual(['Check the build']);
    expect(h.host.storage.mailbox.scheduled).toEqual([]);

    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(texts(h)).toEqual(['Check the build']);
  });

  it('lets a session message itself later, though not right away', async () => {
    const h = await setup();
    await expect(h.binding.port.send({ sessionId: 'sender', text: 'Now' }, signal())).rejects.toThrow('cannot send a message to itself');
    await h.binding.port.send({ sessionId: 'sender', text: 'Continue', at }, signal());
    const sent = h.backend.nextRequest(() => true);
    await vi.advanceTimersByTimeAsync(90 * 60_000);
    await sent;
    const prompt = requestText(h.backend.latest.requests[0]);
    expect(decodeSessionMessage(prompt)).toEqual({ from: 'Research', sessionId: 'sender', text: 'Continue' });
    expect(prompt).not.toContain('Replying');
    h.backend.latest.complete();
    await h.pool.get('sender')!.turns.drain();
  });

  it('refuses an archived recipient when scheduling', async () => {
    const h = await setup();
    await expect(h.binding.port.send({ sessionId: 'archived', text: 'Later', at }, signal())).rejects.toThrow('archived');
    expect(h.host.storage.mailbox.scheduled).toEqual([]);
  });

  it.each(['archived', 'deleted'])('drops the message and tells the sender when the recipient is %s by then', async change => {
    const h = await setup();
    await h.binding.port.send({ sessionId: 'recipient', text: 'Too late', at }, signal());
    if (change === 'archived') await h.repository.setArchived('recipient', true);
    else {
      h.records.delete('recipient');
      await h.repository.delete('recipient');
    }
    await vi.advanceTimersByTimeAsync(90 * 60_000);
    expect(h.backend.sessions).toHaveLength(0);
    expect(h.host.storage.mailbox.scheduled).toEqual([]);
    expect(Notice).toHaveBeenCalledTimes(1);
    expect(Notice).toHaveBeenCalledWith('Messages from Research could not be delivered.');
    expect(await h.binding.port.listProfiles(signal())).toMatchObject({ undeliveredMessages: [{ sessionId: 'recipient', count: 1 }] });
  });

  it('sends messages that are a few minutes late after launch, in the order they were due', async () => {
    const h = await setup();
    const message = (text: string) => ({ sender: { kind: 'user' as const }, text });
    h.host.storage.mailbox.save({ id: 'ten', recipientId: 'recipient', at: testTime({ minutes: -2 }), message: message('Ten') });
    h.host.storage.mailbox.save({ id: 'nine', recipientId: 'recipient', at: testTime({ minutes: -3 }), message: message('Nine') });
    const prompts = () => h.backend.sessions.flatMap(session => session.requests).map(requestText);
    const first = h.backend.nextRequest(() => true);
    await h.service.resumeDelivery();
    await first;
    expect(prompts()).toEqual(['Nine']);
    const second = h.backend.nextRequest(() => true);
    h.backend.latest.complete();
    await second;
    expect(prompts()).toEqual(['Nine', 'Ten']);
    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
  });

  it('skips what came due while Obsidian was closed, telling the user or the sending agent, and sends the next on time', async () => {
    const h = await setup();
    const { mailbox } = h.host.storage;
    setLocale('en');
    const missedAt = testTime({ minutes: -11 });
    const user = { kind: 'user' as const };
    mailbox.save({ id: 'task', title: 'Missed task', recipientId: 'recipient', at: missedAt, message: { sender: user, text: 'Stale' } });
    mailbox.save({
      id: 'own', recipientId: 'recipient', at: missedAt,
      message: { sender: { kind: 'session', session: { from: 'Research', sessionId: 'sender' } }, text: 'Stale follow-up' },
    });
    mailbox.save({ id: 'next', title: 'Next task', recipientId: 'recipient', at, message: { sender: user, text: 'On time' } });
    await h.service.resumeDelivery();
    expect(h.backend.sessions).toHaveLength(0);
    expect(mailbox.scheduled.map(({ id }) => id)).toEqual(['next']);
    expect(vi.mocked(Notice).mock.calls).toEqual([
      ['“Missed task” was skipped because Obsidian was not running at its time.'],
      ['Messages from Research could not be delivered.'],
    ]);
    expect(await h.binding.port.listProfiles(signal())).toMatchObject({ undeliveredMessages: [{ sessionId: 'recipient', count: 1 }] });

    const onTime = h.backend.nextRequest(() => true);
    await vi.advanceTimersByTimeAsync(90 * 60_000);
    await onTime;
    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
    expect(h.backend.sessions.flatMap(session => session.requests).map(requestText)).toEqual(['On time']);
    expect(mailbox.scheduled).toEqual([]);
  });

  it('sends a changed message at its new time only, and a deleted one never', async () => {
    const h = await setup();
    const { scheduledPrompts } = h.service;
    await scheduledPrompts.save({ title: 'Task', recipientId: 'recipient', text: 'First draft', at });
    await scheduledPrompts.save({ title: 'Task', recipientId: 'recipient', text: 'Dropped', at });
    const [draft, dropped] = scheduledPrompts.list();
    await scheduledPrompts.save({ title: 'Task', recipientId: 'recipient', text: 'Final', at: testTime({ minutes: 30 }) }, draft);
    scheduledPrompts.remove(dropped.id);
    const sent = h.backend.nextRequest(() => true);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    await sent;
    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(h.backend.sessions.flatMap(session => session.requests).map(requestText)).toEqual(['Final']);
  });

  it('lists the tasks an agent schedules, not its messages to itself or other sessions', async () => {
    const h = await setup();
    await h.binding.port.send({ sessionId: 'sender', text: 'Check again', at }, signal());
    await h.binding.port.send({ sessionId: 'recipient', text: 'Look at this', at }, signal());
    await h.binding.port.manageTask({ title: 'Morning summary', text: 'Go through my notes', at }, signal());
    expect(h.service.scheduledPrompts.list().map(({ title }) => title)).toEqual(['Morning summary']);
    expect(h.host.storage.mailbox.scheduled).toHaveLength(3);
  });

  it('keeps the order of messages for the same time when one is changed', async () => {
    const h = await setup();
    const { scheduledPrompts } = h.service;
    for (const text of ['One', 'Two']) await scheduledPrompts.save({ title: 'Task', recipientId: 'recipient', text, at });
    await scheduledPrompts.save({ title: 'Task', recipientId: 'recipient', text: 'One, fixed', at }, scheduledPrompts.list()[0]);
    expect(scheduledPrompts.list().map(({ message }) => message.text)).toEqual(['One, fixed', 'Two']);
  });

  it('respects a change made while an earlier message is being sent, but refuses one to the message itself', async () => {
    const h = await setup();
    const { scheduledPrompts } = h.service;
    await scheduledPrompts.save({ title: 'Task', newSession: { provider: 'claude', model: 'claude-sonnet-4-5' }, text: 'Sending', at });
    await scheduledPrompts.save({ title: 'Task', recipientId: 'recipient', text: 'Behind', at });
    const [sending, behind] = scheduledPrompts.list();
    const create = vi.mocked(h.host.createConversation).getMockImplementation()!;
    const publishing = deferred<void>();
    const reached = deferred<void>();
    vi.mocked(h.host.createConversation).mockImplementationOnce(async options => {
      reached.resolve();
      await publishing.promise;
      return create(options);
    });
    await vi.advanceTimersByTimeAsync(90 * 60_000);
    await reached.promise;
    expect(scheduledPrompts.list().map(({ id }) => id)).toEqual([behind.id]);
    await expect(scheduledPrompts.save({ title: 'Task', newSession: { provider: 'claude', model: 'claude-sonnet-4-5' }, text: 'Too late', at }, sending)).rejects.toThrow('already sent');
    expect(() => scheduledPrompts.remove(sending.id)).toThrow('already sent');
    scheduledPrompts.remove(behind.id);

    const sent = h.backend.nextRequest(() => true);
    publishing.resolve();
    await sent;
    h.backend.latest.complete();
    await h.pool.get('created')!.turns.drain();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(h.backend.sessions.flatMap(session => session.requests).map(requestText)).toEqual(['Sending']);
    expect(h.host.storage.mailbox.recipientIds).toEqual([]);
  });

  it('sends right away on request, as the user\'s own prompt', async () => {
    const h = await setup();
    const { scheduledPrompts } = h.service;
    await scheduledPrompts.save({ title: 'Task', recipientId: 'recipient', text: 'No need to wait', at });
    const sent = h.backend.nextRequest(() => true);
    scheduledPrompts.sendNow(scheduledPrompts.list()[0].id);
    await sent;
    expect(requestText(h.backend.latest.requests[0])).toBe('No need to wait');
    expect(scheduledPrompts.list()).toEqual([]);
    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
  });

  it.each([
    ['its session', { recipientId: 'recipient' }],
    ['its project', { newSession: { provider: 'claude', model: 'claude-sonnet-4-5', projectId: 'project-1' } }],
  ])('names the user\'s own prompt when %s is gone by then', async (_case, to) => {
    const projects = createProjectsFake([projectRecord({ id: 'project-1' })]);
    const h = await setup({ projects });
    setLocale('en');
    await h.service.scheduledPrompts.save({ title: 'Weekly review', ...to, text: 'Go through everything', at } as ScheduledPromptDraft);
    await h.repository.setArchived('recipient', true);
    projects.put(projectRecord({ id: 'project-1', isArchived: true }));
    await vi.advanceTimersByTimeAsync(90 * 60_000);
    expect(h.host.storage.mailbox.scheduled).toEqual([]);
    expect(vi.mocked(Notice).mock.calls).toEqual([[expect.stringContaining('“Weekly review” could not be sent.')]]);
  });

  it('keeps a due message for the next launch when shutdown interrupts it', async () => {
    const h = await setup();
    await h.binding.port.send({ sessionId: 'recipient', text: 'Keep me', at }, signal());
    const loading = deferred<void>();
    const reached = deferred<void>();
    h.host.ensureConversationMetadataLoaded = () => { reached.resolve(); return loading.promise; };
    await vi.advanceTimersByTimeAsync(90 * 60_000);
    await reached.promise;
    h.service.beginShutdown();
    loading.resolve();
    await h.service.dispose();
    expect(h.host.storage.mailbox.scheduled).toMatchObject([{ at, recipientId: 'recipient', message: { text: 'Keep me' } }]);
    expect(Notice).not.toHaveBeenCalled();
    expect(h.backend.sessions).toHaveLength(0);
  });

  describe('to a new session', () => {
    const created = (h: Awaited<ReturnType<typeof setup>>) => vi.mocked(h.host.createConversation).mock.calls.map(([options]) => options);
    const untilSent = async (h: Awaited<ReturnType<typeof setup>>, remainingMs = 90 * 60_000) => {
      const sent = h.backend.nextRequest(() => true);
      await vi.advanceTimersByTimeAsync(remainingMs);
      await sent;
      h.backend.latest.complete();
      await h.pool.get('created')!.turns.drain();
    };
    const project = (id: string, isArchived = false) => projectRecord({ id, isArchived });

    it('creates the session only when it is due, as a task of the user\'s with nothing about the sender', async () => {
      const h = await setup();
      expect(await h.binding.port.manageTask({ title: 'Task', text: 'Summarize the day', at }, signal())).toMatchObject({ state: 'active', at });
      await vi.advanceTimersByTimeAsync(90 * 60_000 - 1);
      expect(created(h)).toEqual([]);
      await untilSent(h, 1);
      expect(created(h)).toHaveLength(1);
      expect(created(h)[0]).not.toHaveProperty('origin');
      expect(h.backend.sessions.flatMap(session => session.requests).map(requestText)).toEqual(['Summarize the day']);
      expect(h.host.storage.mailbox.scheduled).toEqual([]);
      expect(h.host.storage.mailbox.recipientIds).toEqual([]);
    });

    it.each([
      ['the sender\'s project', 'project-1', 'project-1'],
      ['no project if the sender had none', undefined, undefined],
    ])('uses %s from when it was scheduled', async (_case, before, expected) => {
      const h = await setup({
        projects: createProjectsFake([project('project-1'), project('project-2')]),
        members: before ? { sender: before } : {},
      });
      await h.binding.port.manageTask({ title: 'Task', text: 'Later', at }, signal());
      h.records.set('sender', { ...h.records.get('sender')!, projectId: 'project-2' });
      h.repository.replaceAll([...h.records.values()]);
      expect(h.repository.getSummary('sender')?.projectId).toBe('project-2');
      await untilSent(h);
      expect(created(h)[0]?.projectId).toBe(expected);
    });

    it('requires a resolved owner only when a scheduled task inherits the worker’s project', async () => {
      const { h, project, recover } = await setupPendingWorker();
      const task = { title: 'Review', text: 'Read the notes', at };
      const inherit = () => h.binding.port.manageTask(task, signal());
      await expect(inherit()).rejects.toThrow(/orchestrator/i);
      expect(h.host.storage.mailbox.scheduled).toEqual([]);
      const saved = await h.binding.port.manageTask({ ...task, projectId: project.id }, signal());
      expect(saved).toMatchObject({ projectId: project.id });
      await expect(h.binding.port.manageTask({ taskId: saved.taskId, title: 'Changed' }, signal()))
        .resolves.toMatchObject({ title: 'Changed', projectId: project.id });
      await expect(h.binding.port.manageTask({ ...task, projectId: null }, signal())).resolves.toMatchObject({ state: 'active' });
      await expect(h.binding.port.manageTask({ ...task, sessionId: 'recipient' }, signal())).resolves.toMatchObject({ sessionId: 'recipient' });
      recover();
      await expect(inherit()).resolves.toMatchObject({ projectId: project.id });
    });

    it('keeps the default model and permission mode from when it was scheduled', async () => {
      const h = await setup();
      await h.binding.port.manageTask({ title: 'Task', text: 'Later', at }, signal());
      expect(h.host.storage.mailbox.scheduled).toMatchObject([
        { newSession: { provider: 'claude', model: 'claude-code/claude-sonnet-4-5', reasoning: 'high', permissionMode: 'manual' } },
      ]);
      await h.host.mutateSettings(settings => {
        settings.lastSelectedChatModel = { providerId: 'claude', model: 'claude-haiku-4-5' };
        settings.savedProviderPermissionMode = { claude: 'yolo' };
      });
      await untilSent(h);
      expect(created(h)).toMatchObject([{
        selectedModel: 'claude-code/claude-sonnet-4-5', selectedReasoning: 'high', selectedPermissionMode: 'manual',
      }]);
    });

    it('refuses unknown options when scheduling', async () => {
      const h = await setup();
      await expect(h.binding.port.manageTask({ title: 'Task', text: 'Later', at, model: 'gone' }, signal())).rejects.toThrow('Unknown model "gone"');
      await expect(h.binding.port.manageTask({ title: 'Task', text: 'Later', at, projectId: 'gone' }, signal())).rejects.toThrow('No project is available');
      expect(h.host.storage.mailbox.scheduled).toEqual([]);
    });

    it.each([false, true])('keeps scheduled overrides only for the same profile ID (switch: %s)', async change => {
      const { h, profile } = await setupReviewer();
      const saved = await h.binding.port.manageTask({
        title: 'Task', text: 'Later', at, profile: profile.name, reasoning: 'high', permissionMode: 'manual',
      }, signal());
      const renamed = await h.host.profiles.save({ ...profile, name: 'Critic' });
      const replacement = await h.host.profiles.save({ ...profile, id: undefined });
      await h.binding.port.manageTask({
        taskId: saved.taskId, text: 'Edited', profile: change ? replacement.name : renamed.name.toLowerCase(),
      }, signal());
      await untilSent(h);
      expect(created(h)).toMatchObject([change
        ? { profileId: replacement.id, selectedPermissionMode: 'yolo', selectedReasoning: 'low' }
        : { profileId: renamed.id, selectedPermissionMode: 'manual', selectedReasoning: 'high' }]);
    });

    it('drops a scheduled permission override if its profile switches providers before delivery', async () => {
      const { h, profile } = await setupReviewer();
      const codex = modelCatalogCases.find(entry => entry.id === 'codex')!;
      await h.host.mutateSettings(settings => codex.populate(settings));
      await h.service.scheduledPrompts.save({
        title: 'Check', text: 'Review', at, newSession: { profileId: profile.id, permissionMode: 'yolo' },
      });
      await h.host.profiles.save({ ...profile, providerId: 'codex', model: codex.selected, permissionMode: 'normal' });
      vi.mocked(Notice).mockClear();
      await vi.advanceTimersByTimeAsync(90 * 60_000);
      expect(created(h)).toEqual([]);
      expect(Notice).toHaveBeenCalledOnce();
    });

    it('rejects an unsupported permission override before saving a profiled letter', async () => {
      const { h, profile } = await setupReviewer();
      await expect(h.service.scheduledPrompts.save({
        title: 'Check', text: 'Review', at, mail: { kind: 'compose' },
        newSession: { profileId: profile.id, permissionMode: 'obsolete' },
      })).rejects.toThrow(/Unknown permissionMode/);
      expect(h.service.scheduledPrompts.list()).toEqual([]);
    });

    it('pins the new-chat preference when scheduling and keeps explicit overrides at delivery', async () => {
      const { h, profile } = await setupReviewer();
      const other = await h.host.profiles.save({ ...profile, id: undefined, name: 'Other' });
      await h.host.profiles.setPreference('newChatProfileId', profile.id);
      await h.host.profiles.setPreference('delegationFallbackProfileId', other.id);
      await h.binding.port.manageTask({ title: 'Task', text: 'Review', at, reasoning: 'high' }, signal());
      await h.host.profiles.setPreference('newChatProfileId', other.id);
      await h.host.profiles.save({ ...profile, permissionMode: 'manual' });
      await untilSent(h);
      expect(created(h)).toMatchObject([{ profileId: profile.id, selectedReasoning: 'high', selectedPermissionMode: 'manual' }]);
    });

    it('follows the chosen profile through a rename and uses its settings at the time', async () => {
      const { h, profile, setupOptions } = await setupReviewer();
      await h.binding.port.manageTask({ title: 'Task', text: 'Review', at, profile: 'Reviewer' }, signal());
      await h.host.profiles.save({ ...profile, name: 'Critic', reasoning: 'high' });
      await h.host.profiles.save({ ...profile, id: undefined, name: 'Reviewer', permissionMode: 'normal' });
      await untilSent(h);
      expect(created(h)).toMatchObject([{
        profileId: profile.id, selectedModel: setupOptions.model, selectedReasoning: 'high', selectedPermissionMode: 'yolo',
      }]);
    });

    it.each(['profile', 'project'])('drops the message with a notice when its %s is gone by then', async kind => {
      const projects = createProjectsFake([project('project-1'), project('project-2')]);
      const { h, profile } = await setupReviewer({ projects });
      setLocale('en');
      await h.binding.port.manageTask({ title: 'Task', text: 'Later', at, ...(kind === 'profile' ? { profile: 'Reviewer' } : { projectId: 'project-1' }) }, signal());
      if (kind === 'profile') await h.host.profiles.remove(profile.id);
      else projects.put(project('project-1', true));
      vi.mocked(Notice).mockClear();
      await vi.advanceTimersByTimeAsync(90 * 60_000);
      expect(created(h)).toEqual([]);
      expect(h.host.storage.mailbox.scheduled).toEqual([]);
      expect(Notice).toHaveBeenCalledTimes(1);
      expect(Notice).toHaveBeenCalledWith(expect.stringContaining('“Task” could not be sent.'));
    });

    it('keeps the message for the next launch when shutdown comes before the new session has it', async () => {
      const h = await setup();
      await h.binding.port.manageTask({ title: 'Task', text: 'Keep me', at }, signal());
      const create = vi.mocked(h.host.createConversation).getMockImplementation()!;
      const publishing = deferred<void>();
      const reached = deferred<void>();
      vi.mocked(h.host.createConversation).mockImplementationOnce(async options => {
        reached.resolve();
        await publishing.promise;
        return create(options);
      });
      await vi.advanceTimersByTimeAsync(90 * 60_000);
      await reached.promise;
      h.service.beginShutdown();
      publishing.resolve();
      await h.service.dispose();
      expect(h.host.storage.mailbox.scheduled).toMatchObject([{ at, message: { text: 'Keep me' } }]);
      expect(Notice).not.toHaveBeenCalled();
      expect(h.backend.sessions).toHaveLength(0);
    });
  });
});

describe('repeating tasks', () => {
  // A run is at a whole minute, and the days between runs follow the local calendar.
  const start = testDate();
  start.setHours(12, 0, 0, 0);
  const onDay = (days: number, hours: number) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + days, hours).toISOString();
  const everyDay = { days: WEEKDAYS, time: '13:00' };
  const daily: ScheduledPromptDraft = { title: 'Daily review', recipientId: 'recipient', text: 'Review today', repeat: everyDay };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: start });
    vi.mocked(Notice).mockClear();
    setLocale('en');
  });
  afterEach(() => { vi.useRealTimers(); });
  type Harness = Awaited<ReturnType<typeof setup>>;
  const until = (time: string) => vi.advanceTimersByTimeAsync(Date.parse(time) - Date.now());
  const sendUntil = async (h: Harness, time: string, session = 'recipient') => {
    const sent = h.backend.nextRequest(() => true);
    await until(time);
    await sent;
    h.backend.latest.complete();
    await h.pool.get(session)!.turns.drain();
  };
  const prompts = (h: Harness) => h.backend.sessions.flatMap(session => session.requests).map(requestText);
  const runs = (h: Harness) => h.host.storage.mailbox.scheduled.map(({ at }) => at);
  const listed = (h: Harness) => h.service.scheduledPrompts.list().map(({ title, at }) => [title, at]);

  it.each(['once', 'active', 'paused'])('follows a parent rename even if the old task path is reused (%s)', async state => {
    const repeat = state !== 'once';
    const h = await setup({ experimental: true });
    const vault = h.host.app.vault;
    const files = [createFolder('Work/Trip')];
    vault.getAllLoadedFiles = () => files;
    const { scheduledPrompts } = h.service;
    const id = await scheduledPrompts.save({
      title: 'Route', text: 'Check the plan', mail: { kind: 'compose' },
      newSession: { provider: 'claude', model: 'claude-sonnet-4-5', chat: 'new_chat', taskFolderPath: 'Work/Trip' },
      ...(repeat ? { repeat: everyDay } : { at: onDay(0, 13) }),
    });
    if (state === 'paused') scheduledPrompts.setPaused(id, true);
    const [opened] = scheduledPrompts.list();
    const events = new VaultContentEvents({
      sessions: h.pool, vault, conversations: h.conversations, notifyConversationListChanged: vi.fn(),
      renameMailFolders: (oldPath, newPath) => h.service.renameMailFolders(oldPath, newPath),
    });
    onTestFinished(() => events.dispose());
    files[0].path = 'Travel/Trip';
    await events.handleRename(createFolder('Travel'), 'Work');
    files.push(createFolder('Work/Trip'));
    if (!('newSession' in opened)) throw new Error('Expected scheduled new chat');
    await expect(scheduledPrompts.save({
      title: opened.title, text: 'Edited', mail: opened.mail, newSession: opened.newSession,
      ...(repeat ? { repeat: everyDay } : { at: onDay(0, 13) }),
    }, opened)).rejects.toThrow(/changed/i);
    if (state === 'paused') scheduledPrompts.setPaused(id, false);
    await sendUntil(h, onDay(0, 13), 'created');
    expect(h.host.createConversation).toHaveBeenCalledWith(expect.objectContaining({ taskFolderPath: 'Travel/Trip' }));
    const expected = repeat ? [{ at: onDay(1, 13), newSession: { taskFolderPath: 'Travel/Trip' } }] : [];
    await vi.waitFor(() => expect(h.host.storage.mailbox.scheduled).toMatchObject(expected));
    expect(scheduledPrompts.list()).toMatchObject(expected);
  });

  it('keeps independent recurring letters and plain prompts with the same body behind a busy chat', async () => {
    const h = await setup();
    const { scheduledPrompts, inbox } = h.service;
    await inbox.compose({ kind: 'existing', sessionId: 'recipient' }, 'Busy', 'Keep working');
    await vi.advanceTimersByTimeAsync(1);
    for (const title of ['Hotels', 'Trains']) await scheduledPrompts.save({ ...daily, title, mail: { kind: 'compose' } });
    await scheduledPrompts.save(daily);
    for (const day of [0, 1]) {
      await until(onDay(day, 13));
      await vi.waitFor(() => expect(runs(h)).toEqual(Array(3).fill(onDay(day + 1, 13))));
    }
    const queue = h.host.storage.mailbox.load('recipient');
    const sent = await inbox.sent();
    h.pool.get('recipient')!.cancelTurn('user');
    await h.pool.get('recipient')!.turns.drain();
    expect(sent.map(row => row.thread.subject).sort()).toEqual(['Busy', 'Hotels', 'Trains']);
    expect(queue).toHaveLength(3);
  });

  it('keeps a manual send linked to the repeating letter without advancing the plan', async () => {
    const h = await setup();
    const { inbox, scheduledPrompts } = h.service;
    await scheduledPrompts.save({ ...daily, mail: { kind: 'compose' } });
    const [plan] = scheduledPrompts.list();
    await h.repository.setArchived('recipient', true);
    const next = h.backend.nextRequest(() => true);
    scheduledPrompts.sendNow(plan.id);
    await next;
    expect(h.repository.getSummary('recipient')?.isArchived).toBeFalsy();
    const [row] = await inbox.sent();
    expect(row.message.id).not.toBe(plan.id);
    expect(row.message.scheduleId).toBe(plan.id);
    expect(scheduledPrompts.list()).toEqual([plan]);
    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
  });

  it('leaves archived recipients alone on a recurring run and plans the next one', async () => {
    const h = await setup();
    await h.service.scheduledPrompts.save({ ...daily, mail: { kind: 'compose' } });
    await h.repository.setArchived('recipient', true);
    await until(onDay(0, 13));
    expect(h.repository.getSummary('recipient')?.isArchived).toBe(true);
    expect(await h.service.inbox.sent()).toEqual([]);
    expect(runs(h)).toEqual([onDay(1, 13)]);
  });

  it('counts a waiting manual run toward its own series while keeping the next automatic run', async () => {
    const h = await setup();
    const { inbox, scheduledPrompts } = h.service;
    const id = await scheduledPrompts.save({ ...daily, mail: { kind: 'compose' } });
    const started = h.backend.nextRequest(() => true);
    await until(onDay(0, 13));
    await started;
    await inbox.settled();
    const queued = deferred<void>();
    const unsubscribe = inbox.subscribe(() => queued.resolve());
    scheduledPrompts.sendNow(id);
    await queued.promise;
    unsubscribe();
    expect(await inbox.sent()).toHaveLength(2);
    await until(onDay(1, 13));
    expect(await inbox.sent()).toHaveLength(2);
    expect(runs(h)).toEqual([onDay(2, 13)]);
    h.backend.latest.complete();
    await vi.advanceTimersByTimeAsync(1);
    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
  });

  it('gives each recurring letter a separate thread and skips duplicates behind a busy recipient', async () => {
    const h = await setup();
    const { inbox, scheduledPrompts } = h.service;
    await scheduledPrompts.save({ ...daily, mail: { kind: 'compose' } });
    const planId = scheduledPrompts.list()[0].id;
    for (const day of [0, 1, 2]) {
      await until(onDay(day, 13));
      // The next run is planned once this one is sent. Moving on sooner would skip it.
      await vi.waitFor(() => expect(runs(h)).toEqual([onDay(day + 1, 13)]));
    }
    const sent = await inbox.sent();
    expect(sent).toHaveLength(2);
    expect(sent[0].thread.id).not.toBe(sent[1].thread.id);
    expect(sent.map(row => row.message.scheduleId)).toEqual([planId, planId]);
    await vi.waitFor(() => expect(prompts(h)).toHaveLength(1));
    expect(prompts(h)[0]).toContain(sent[1].thread.id);
    h.backend.latest.complete();
    await vi.waitFor(() => expect(prompts(h)).toHaveLength(2));
    expect(prompts(h)[1]).toContain(sent[0].thread.id);
    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
  });

  it('continues the same session each time, keeping exactly one next run', async () => {
    const h = await setup();
    await h.service.scheduledPrompts.save(daily);
    expect(runs(h)).toEqual([onDay(0, 13)]);
    await sendUntil(h, onDay(0, 13));
    expect(runs(h)).toEqual([onDay(1, 13)]);
    await sendUntil(h, onDay(1, 13));
    expect(runs(h)).toEqual([onDay(2, 13)]);
    expect(prompts(h)).toEqual(['Review today', 'Review today']);
    expect(listed(h)).toEqual([['Daily review', onDay(2, 13)]]);
    expect(Notice).not.toHaveBeenCalled();
  });

  it('runs at an interval, day and night, and keeps its rhythm after a run it missed', async () => {
    const h = await setup();
    const first = onDay(0, 13);
    // By the clock, a run can shift by an hour overnight when daylight saving changes.
    const hoursLater = (hours: number) => new Date(Date.parse(first) + hours * 3_600_000).toISOString();
    await h.service.scheduledPrompts.save({ ...daily, repeat: { everyMinutes: 300, start: first } });
    await sendUntil(h, first);
    expect(runs(h)).toEqual([hoursLater(5)]);
    // The computer sleeps through two runs and wakes well after the second.
    vi.setSystemTime(hoursLater(12));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runs(h)).toEqual([hoursLater(15)]);
    expect(prompts(h)).toEqual(['Review today']);
    await sendUntil(h, hoursLater(15));
    expect(prompts(h)).toEqual(['Review today', 'Review today']);
  });

  it('skips a run while the one before still waits for a busy session', async () => {
    const h = await setup();
    const minutesLater = (minutes: number) => new Date(Date.parse(onDay(0, 13)) + minutes * 60_000).toISOString();
    const repeat = { everyMinutes: 10, start: minutesLater(0) };
    await h.service.scheduledPrompts.save({ ...daily, repeat });
    await h.service.scheduledPrompts.save({ ...daily, title: 'Inbox', text: 'Sort my inbox', repeat });
    const first = h.backend.nextRequest(() => true);
    await until(minutesLater(0));
    await first;
    // The first run keeps the session busy past the next four of each task.
    await until(minutesLater(45));
    expect(h.host.storage.mailbox.load('recipient').map(({ message }) => message.text)).toEqual(['Sort my inbox', 'Review today']);
    expect(runs(h)).toEqual([minutesLater(50), minutesLater(50)]);
    for (let waiting = 0; waiting < 2; waiting++) {
      const next = h.backend.nextRequest(() => true);
      h.backend.latest.complete();
      await next;
    }
    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
    expect(prompts(h)).toEqual(['Review today', 'Sort my inbox', 'Review today']);
    h.service.scheduledPrompts.remove(h.service.scheduledPrompts.list().find(({ title }) => title === 'Inbox')!.id);
    await sendUntil(h, minutesLater(50));
    expect(prompts(h)).toHaveLength(4);
    expect(Notice).not.toHaveBeenCalled();
  });

  it('sends the run that still waits from before a restart once its session can be found, and reports it until then', async () => {
    const h = await setup();
    await h.service.scheduledPrompts.save(daily);
    h.host.storage.mailbox.save({ id: 'waiting', recipientId: 'recipient', rank: 1, message: { sender: { kind: 'user' }, text: 'Review today' } });
    const lookup = vi.spyOn(h.host, 'getConversationSummary').mockReturnValue(null);
    await h.service.resumeDelivery();
    await until(onDay(0, 13));
    expect(Notice).toHaveBeenCalledTimes(1);
    expect(Notice).toHaveBeenCalledWith(expect.stringContaining('“Daily review” could not be sent.'));

    lookup.mockRestore();
    await sendUntil(h, onDay(1, 13));
    expect(prompts(h)).toEqual(['Review today']);
    expect(h.host.storage.mailbox.recipientIds).toEqual([]);
    expect(runs(h)).toEqual([onDay(2, 13)]);
  });

  it('starts a new session each time when an agent sets it up, first on a day it repeats on', async () => {
    const h = await setup();
    const tomorrow = WEEKDAYS[new Date(onDay(1, 13)).getDay()];
    expect(await h.binding.port.manageTask({ title: 'Digest', text: 'Sum up my notes', at: onDay(0, 13), repeat: { days: [tomorrow] } }, signal()))
      .toMatchObject({ state: 'active', at: onDay(1, 13), repeatDays: tomorrow });
    await sendUntil(h, onDay(1, 13), 'created');
    const second = h.backend.nextRequest(() => true);
    await until(onDay(8, 13));
    await second;
    h.backend.latest.complete();
    const sessions = await Promise.all(vi.mocked(h.host.createConversation).mock.results.map(async ({ value }) => (await value).id));
    expect(new Set(sessions).size).toBe(2);
    await Promise.all(sessions.map(id => h.pool.get(id)!.turns.drain()));
    expect(h.backend.sessions.map(session => session.requests.map(requestText))).toEqual([['Sum up my notes'], ['Sum up my notes']]);
    expect(listed(h)).toEqual([['Digest', onDay(15, 13)]]);
  });

  it('keeps the first day an agent chose when the task is changed or paused before it', async () => {
    const h = await setup();
    const { scheduledPrompts } = h.service;
    expect(await h.binding.port.manageTask({ title: 'Report', text: 'Write the report', at: onDay(14, 13), repeat: { days: WEEKDAYS } }, signal()))
      .toMatchObject({ state: 'active', at: onDay(14, 13) });
    const [{ id, repeat }] = scheduledPrompts.list();
    scheduledPrompts.setPaused(id, true);
    scheduledPrompts.setPaused(id, false);
    expect(runs(h)).toEqual([onDay(14, 13)]);
    await scheduledPrompts.save({ ...daily, title: 'Daily report', repeat: { ...repeat!, time: '08:00' } }, scheduledPrompts.list()[0]);
    expect(listed(h)).toEqual([['Daily report', onDay(14, 8)]]);
  });

  it('reports a run that cannot be sent and tries again the next time', async () => {
    const h = await setup();
    await h.service.scheduledPrompts.save(daily);
    await h.repository.setArchived('recipient', true);
    await until(onDay(0, 13));
    expect(Notice).toHaveBeenCalledTimes(1);
    expect(Notice).toHaveBeenCalledWith(expect.stringContaining('“Daily review” could not be sent.'));
    expect(runs(h)).toEqual([onDay(1, 13)]);
    await h.repository.setArchived('recipient', false);
    await sendUntil(h, onDay(1, 13));
    expect(prompts(h)).toEqual(['Review today']);
  });

  it('skips only the runs missed while Obsidian was closed, without a notice', async () => {
    const h = await setup();
    await h.service.scheduledPrompts.save(daily);
    vi.setSystemTime(new Date(onDay(2, 15)));
    await h.service.resumeDelivery();
    expect(h.backend.sessions).toHaveLength(0);
    expect(Notice).not.toHaveBeenCalled();
    expect(runs(h)).toEqual([onDay(3, 13)]);
  });

  it('still sends a run that is a few minutes late when it follows one missed the day before', async () => {
    const h = await setup();
    await h.service.scheduledPrompts.save(daily);
    vi.setSystemTime(new Date(Date.parse(onDay(1, 13)) + 5 * 60_000));
    const sent = h.backend.nextRequest(() => true);
    await h.service.resumeDelivery();
    await sent;
    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
    expect(prompts(h)).toEqual(['Review today']);
    expect(runs(h)).toEqual([onDay(2, 13)]);
  });

  it('plans the next run at launch when Obsidian closed before it could', async () => {
    const h = await setup();
    await h.service.scheduledPrompts.save(daily);
    h.host.storage.mailbox.remove(h.host.storage.mailbox.scheduled.map(({ id }) => id));
    await h.service.resumeDelivery();
    expect(runs(h)).toEqual([onDay(0, 13)]);
  });

  it('sends nothing while paused, and continues with the next run after that', async () => {
    const h = await setup();
    const { scheduledPrompts } = h.service;
    await scheduledPrompts.save(daily);
    const [{ id }] = scheduledPrompts.list();
    scheduledPrompts.setPaused(id, true);
    // Neither an edit nor a launch resumes it.
    await scheduledPrompts.save({ ...daily, text: 'Review the week' }, scheduledPrompts.list()[0]);
    await h.service.resumeDelivery();
    expect(runs(h)).toEqual([]);
    expect(listed(h)).toEqual([['Daily review', null]]);
    await until(onDay(1, 15));
    scheduledPrompts.setPaused(id, false);
    expect(runs(h)).toEqual([onDay(2, 13)]);
    await sendUntil(h, onDay(2, 13));
    expect(prompts(h)).toEqual(['Review the week']);
  });

  it('runs once more on request and keeps its schedule', async () => {
    const h = await setup();
    const { scheduledPrompts } = h.service;
    await scheduledPrompts.save(daily);
    const sent = h.backend.nextRequest(() => true);
    scheduledPrompts.sendNow(scheduledPrompts.list()[0].id);
    await sent;
    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
    expect(prompts(h)).toEqual(['Review today']);
    await sendUntil(h, onDay(0, 13));
    expect(prompts(h)).toEqual(['Review today', 'Review today']);
    expect(listed(h)).toEqual([['Daily review', onDay(1, 13)]]);
  });

  it('becomes repeating and back when edited, and ends when deleted', async () => {
    const h = await setup();
    const { scheduledPrompts } = h.service;
    const once: ScheduledPromptDraft = { title: 'Review', recipientId: 'recipient', text: 'Review today', at: onDay(0, 18) };
    await scheduledPrompts.save(once);
    await scheduledPrompts.save({ ...daily, title: 'Review' }, scheduledPrompts.list()[0]);
    expect(listed(h)).toEqual([['Review', onDay(0, 13)]]);
    expect(runs(h)).toEqual([onDay(0, 13)]);
    await scheduledPrompts.save(once, scheduledPrompts.list()[0]);
    expect(scheduledPrompts.list()).toMatchObject([{ title: 'Review', at: onDay(0, 18) }]);
    expect(h.host.storage.repeatingTasks.read()).toEqual([]);

    await scheduledPrompts.save(daily, scheduledPrompts.list()[0]);
    scheduledPrompts.remove(scheduledPrompts.list()[0].id);
    expect(listed(h)).toEqual([]);
    await until(onDay(2, 15));
    expect(runs(h)).toEqual([]);
    expect(h.backend.sessions).toHaveLength(0);
  });
});

describe('tasks an agent manages', () => {
  const start = testDate();
  start.setHours(12, 0, 0, 0);
  const onDay = (days: number, hours: number) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + days, hours).toISOString();
  const weekday = (days: number) => WEEKDAYS[new Date(onDay(days, 12)).getDay()];
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: start });
    setLocale('en');
  });
  afterEach(() => { vi.useRealTimers(); });
  const setupTools = async (options: Parameters<typeof setup>[0] = {}) => {
    const h = await setup(options);
    const invoke = async (name: string, args: object = {}) => {
      const { isError, text } = await invokeSessionTool(name, args, {
        port: h.binding.port, signal: signal(), toolPolicy: { kind: 'provider-default' },
      });
      return isError ? { error: text } : JSON.parse(text);
    };
    return {
      h, schedule: (args: object) => invoke('claudian_schedule', args),
      manage: (args: object) => invoke('claudian_manage_task', args),
      list: async () => (await invoke('claudian_list_tasks')).tasks,
    };
  };
  const sonnet = { provider: 'claude', model: 'claude-code/claude-sonnet-4-5', reasoning: 'high', permissionMode: 'manual' };
  const digest = { title: 'Digest', text: 'Sum up my notes', at: onDay(1, 9) };

  it('manages a schedule through one tool and keeps cached clients on the same records', async () => {
    const { schedule, list } = await setupTools();
    const created = await schedule({ action: 'create', ...digest, repeatMinutes: 60 });
    expect(created).toMatchObject({ taskId: expect.any(String), title: 'Digest', repeatMinutes: 60 });
    const { taskId } = created;
    expect(await schedule({ action: 'list' })).toEqual({ tasks: [created] });
    expect(await list()).toEqual([created]);
    expect(await schedule({ action: 'update', taskId, title: 'Summary' })).toMatchObject({ taskId, title: 'Summary' });
    expect(await schedule({ action: 'pause', taskId })).toMatchObject({ state: 'paused' });
    expect(await schedule({ action: 'resume', taskId })).toMatchObject({ state: 'active' });
    expect(await schedule({ action: 'delete', taskId })).toMatchObject({ taskId, state: 'deleted' });
    expect(await list()).toEqual([]);
  });

  it('lists the user\'s tasks in the fields that change them, without messages between sessions', async () => {
    const { h, manage, list } = await setupTools();
    expect(await list()).toEqual([]);
    const paused = await h.service.scheduledPrompts.save({
      title: 'Backup', recipientId: 'recipient', text: 'Did it run?', repeat: { days: [weekday(2), weekday(3)], time: '10:00' },
    }).then(() => h.service.scheduledPrompts.list()[0].id);
    h.service.scheduledPrompts.setPaused(paused, true);
    await h.binding.port.send({ sessionId: 'recipient', text: 'My own follow-up', at: onDay(0, 17) }, signal());
    const created = await manage(digest);
    expect(created).toEqual({ taskId: expect.any(String), ...digest, state: 'active', ...sonnet });
    expect(await list()).toEqual([created, {
      taskId: paused, title: 'Backup', text: 'Did it run?', state: 'paused', at: onDay(2, 10), repeatDays: `${weekday(2)},${weekday(3)}`, sessionId: 'recipient',
    }]);
  });

  it('continues an existing session, its own too, and refuses one that is archived', async () => {
    const { h, manage } = await setupTools();
    expect(await manage({ ...digest, sessionId: 'sender' })).toMatchObject({ sessionId: 'sender' });
    expect(await manage({ ...digest, sessionId: 'archived' })).toEqual({ error: expect.stringContaining('archived') });
    const sent = h.backend.nextRequest(() => true);
    await vi.advanceTimersByTimeAsync(Date.parse(digest.at) - Date.now());
    await sent;
    expect(h.backend.sessions.flatMap(session => session.requests).map(requestText)).toEqual(['Sum up my notes']);
    h.backend.latest.complete();
    await h.pool.get('sender')!.turns.drain();
  });

  it('changes only what it is given, under the same id', async () => {
    const { manage, list } = await setupTools();
    const { taskId } = await manage({ ...digest, sessionId: 'recipient' });
    const expected = { taskId, ...digest, state: 'active', sessionId: 'recipient' };
    expect(await manage({ taskId, title: 'Morning digest' })).toEqual({ ...expected, title: 'Morning digest' });
    // Repeats from its own day and time.
    expect(await manage({ taskId, title: 'Digest', repeatDays: `${weekday(1)},${weekday(3)}` })).toEqual({ ...expected, repeatDays: `${weekday(1)},${weekday(3)}` });
    expect(await manage({ taskId, at: onDay(2, 7) })).toMatchObject({ at: onDay(3, 7), repeatDays: `${weekday(1)},${weekday(3)}` });
    expect(await manage({ taskId, repeatDays: weekday(4) })).toMatchObject({ at: onDay(4, 7), repeatDays: weekday(4) });
    // An interval takes the place of days, from the run that was next.
    expect(await manage({ taskId, repeatMinutes: 90 })).toEqual({ ...expected, at: onDay(4, 7), repeatMinutes: 90 });
    expect(await manage({ taskId, title: 'Digest' })).toEqual({ ...expected, at: onDay(4, 7), repeatMinutes: 90 });
    expect(await manage({ taskId, at: onDay(5, 8) })).toEqual({ ...expected, at: onDay(5, 8), repeatMinutes: 90 });
    expect(await manage({ taskId, repeatDays: weekday(6) })).toEqual({ ...expected, at: onDay(6, 8), repeatDays: weekday(6) });
    const once = await manage({ taskId, repeatDays: 'none' });
    expect(once).toEqual({ ...expected, at: onDay(6, 8) });
    expect(await list()).toEqual([once]);
  });

  it('pauses and resumes only repeats, and deletes tasks', async () => {
    const { h, manage, schedule, list } = await setupTools();
    const { taskId } = await manage(digest);
    expect(await schedule({ action: 'resume', taskId })).toEqual({ error: 'Only a repeating task can be resumed.' });
    expect(await manage({ taskId, state: 'paused', title: 'Lost' })).toEqual({ error: 'Only a repeating task can be paused.' });
    expect(await list()).toMatchObject([{ title: 'Digest', state: 'active' }]);
    expect(await manage({ taskId, repeatDays: weekday(1), state: 'paused' })).toMatchObject({ state: 'paused', repeatDays: weekday(1) });
    expect(h.host.storage.mailbox.scheduled).toEqual([]);
    // A change alone keeps it paused.
    expect(await manage({ taskId, text: 'Sum up everything' })).toMatchObject({ state: 'paused' });
    expect(await manage({ taskId, state: 'active' })).toMatchObject({ state: 'active', at: onDay(1, 9), text: 'Sum up everything' });
    expect(await manage({ taskId, state: 'deleted' })).toEqual({ taskId, title: 'Digest', state: 'deleted' });
    expect(await list()).toEqual([]);
    expect(h.host.storage.mailbox.scheduled).toEqual([]);
    expect(await manage({ taskId, title: 'Again' })).toEqual({ error: expect.stringContaining('may have run or been deleted') });
  });

  it.each(['manual', 'yolo'])('drops the old %s override when moving a scheduled profile to Codex', async permissionMode => {
    const { h, manage } = await setupTools();
    const codex = modelCatalogCases.find(entry => entry.id === 'codex')!;
    await h.host.mutateSettings(settings => codex.populate(settings));
    await h.host.profiles.save({
      name: 'Careful', description: '', prompt: '', providerId: 'claude', model: sonnet.model, reasoning: 'low', permissionMode: 'manual',
    });
    const { taskId } = await manage({ ...digest, profile: 'Careful', permissionMode });
    const changed = await manage({ taskId, provider: 'codex', model: codex.selected });
    expect(changed).toMatchObject({ profile: 'Careful', provider: 'codex' });
    expect(changed).not.toHaveProperty('permissionMode');
  });

  it('keeps a compatible explicit effort when editing the scheduled model', async () => {
    const { h, manage } = await setupTools();
    await h.host.profiles.save({
      name: 'Careful', description: '', prompt: '', providerId: 'claude', model: sonnet.model, reasoning: 'high', permissionMode: 'manual',
    });
    const { taskId } = await manage({ ...digest, profile: 'Careful', reasoning: 'low' });
    expect(await manage({ taskId, model: sonnet.model })).toMatchObject({ profile: 'Careful', reasoning: 'low' });
    expect(await manage({ taskId, model: 'claude-haiku-4-5' })).not.toHaveProperty('reasoning');
  });

  it('keeps a scheduled profile when only the model changes', async () => {
    const { h, manage } = await setupTools();
    await h.host.profiles.save({
      name: 'Careful', description: '', prompt: 'Be strict', providerId: 'claude', model: sonnet.model, reasoning: 'low', permissionMode: 'yolo',
    });
    const kept = { profile: 'Careful', model: sonnet.model };
    const { taskId } = await manage({ ...digest, profile: 'Careful' });
    expect(await manage({ taskId, provider: 'claude', model: sonnet.model })).toMatchObject(kept);
    expect(await manage({ taskId, model: sonnet.model })).toMatchObject(kept);
    // Haiku has no effort levels.
    const haiku = await manage({ taskId, model: 'claude-haiku-4-5' });
    expect(haiku).toMatchObject({ model: 'claude-code/claude-haiku-4-5', profile: 'Careful' });
    expect(haiku).not.toHaveProperty('reasoning');
  });

  it('keeps both changes when two are made at once', async () => {
    const { manage, list } = await setupTools();
    const { taskId } = await manage({ ...digest, sessionId: 'recipient' });
    await Promise.all([manage({ taskId, at: onDay(3, 9) }), manage({ taskId, title: 'Renamed' })]);
    expect(await list()).toMatchObject([{ taskId, title: 'Renamed', at: onDay(3, 9) }]);
  });

  it('starts a new session with the options chosen, keeping the others', async () => {
    const { h, manage } = await setupTools({ projects: createProjectsFake([projectRecord({ id: 'project-1' })]) });
    const { taskId } = await manage({ ...digest, permissionMode: 'yolo', projectId: 'project-1' });
    expect(await manage({ taskId, reasoning: 'low' })).toMatchObject({ ...sonnet, reasoning: 'low', permissionMode: 'yolo', projectId: 'project-1' });
    expect(await manage({ taskId, permissionMode: 'unheard-of' })).toEqual({ error: expect.stringMatching(/Unknown permissionMode .*manual.*yolo/) });
    const reviewer = await h.host.profiles.save({
      name: 'Reviewer', description: '', prompt: 'Be strict', providerId: 'claude', model: sonnet.model, reasoning: 'low', permissionMode: 'yolo',
    });
    const { provider: _provider, model: _model, reasoning: _reasoning, permissionMode: _mode, ...rest } = await manage({ taskId, profile: 'reviewer' });
    expect(rest).toEqual({ taskId, ...digest, state: 'active', profile: 'Reviewer', projectId: 'project-1' });
    // An override keeps the profile and its instructions.
    expect(await manage({ taskId, permissionMode: 'manual' })).toEqual({ taskId, ...digest, state: 'active', profile: 'Reviewer', permissionMode: 'manual', projectId: 'project-1' });
    await manage({ taskId, profile: 'Reviewer' });
    await h.host.profiles.remove(reviewer.id);
    expect(await manage({ taskId, title: 'Later' })).toEqual({ error: 'The profile no longer exists.' });
    await h.host.profiles.save({ ...reviewer, id: undefined, name: 'New', permissionMode: 'manual' });
    expect(await manage({ taskId, profile: 'New', provider: 'claude', model: sonnet.model })).toMatchObject({ profile: 'New', model: sonnet.model });
    const outside = await manage({ taskId, projectId: 'none' });
    expect(outside).toMatchObject({ taskId, profile: 'New' });
    expect(outside).not.toHaveProperty('projectId');
    // From a new session to an existing one and back.
    expect(await manage({ taskId, sessionId: 'recipient' })).toEqual({ taskId, ...digest, state: 'active', sessionId: 'recipient' });
    expect(await manage({ taskId, model: 'claude-haiku-4-5' })).toMatchObject({ provider: 'claude', model: 'claude-code/claude-haiku-4-5' });
  });
});

describe('human inbox', () => {
  function invokeInbox(port: ProviderSessionToolPort, args: unknown) {
    return invokeSessionTool('claudian_inbox', args, {
      port, signal: signal(), toolPolicy: { kind: 'provider-default' },
    });
  }

  async function sendPost(port: ProviderSessionToolPort, args: { text: string; threadId?: string }) {
    const result = await port.inbox({ action: 'send', ...args }, signal());
    if (!('messageId' in result)) throw new Error('Missing inbox message reference');
    return result;
  }

  it('recovers only the calling session’s correspondence, even when workers and chats share the folder', async () => {
    const h = await setup({ experimental: true });
    const root = await h.repository.create({ chatRole: 'orchestrator' });
    const other = await h.repository.create({ chatRole: 'orchestrator' });
    for (const chat of [root, other]) await h.conversations.updateChatContext(chat.id, { taskFolderPath: 'Launch' });
    const worker = await h.repository.create({
      chatRole: 'worker', origin: { kind: 'session-tool', conversationId: root.id },
    });
    const port = h.service.bindSessionTools(root.id).port;
    const sent = await invokeInbox(port, { action: 'send', subject: 'Route', text: 'A or B?' });
    expect(sent.isError).toBe(false);
    const { threadId, messageId } = JSON.parse(sent.text);
    await h.service.inbox.setArchived(threadId, true);
    for (const chat of [worker, other]) {
      const peer = h.service.bindSessionTools(chat.id).port;
      expect(await peer.inbox({ action: 'list' }, signal())).toEqual({ threads: [] });
      const read = await invokeInbox(peer, { action: 'read', threadId });
      expect(read.isError).toBe(true);
      expect(read).toEqual(await invokeInbox(peer, { action: 'read', threadId: 'missing' }));
      await sendPost(peer, { text: 'Separate' });
    }
    const reopened = new SessionMessagingService({ getHost: () => h.host, getActiveConversationId: () => null, refreshModelControls: () => undefined });
    onTestFinished(() => reopened.dispose());
    const resume = reopened.bindSessionTools(root.id).port;
    const before = await reopened.inbox.list();
    const changed = vi.fn();
    const unsubscribe = reopened.inbox.subscribe(changed);
    expect(JSON.parse((await invokeInbox(resume, { action: 'list' })).text)).toEqual({ threads: [{
      threadId, subject: 'Route', lastAuthor: 'agent', preview: 'A or B?', messageCount: 1, lastMessageAt: expect.any(Number),
    }] });
    expect(JSON.parse((await invokeInbox(resume, { action: 'read', threadId })).text)).toEqual({
      threadId, subject: 'Route', messages: [{ messageId, author: 'agent', text: 'A or B?', at: expect.any(Number) }],
    });
    expect(await reopened.inbox.list()).toEqual(before);
    expect(changed).not.toHaveBeenCalled();
    unsubscribe();
    expect(h.pool.getAll()).toHaveLength(0);
  });

  it('persists explicit posts per device and only lets the originating session follow up', async () => {
    const h = await setup();
    const inbox = h.service.inbox;
    const invoke = (args: object, port = h.binding.port) => invokeInbox(port, { action: 'send', ...args });
    for (const args of [{ text: 'Hi' }, { action: 'list', text: 'Hi' }, { action: 'list', threadId: 'id' },
      { action: 'read' }, { action: 'read', threadId: ' ' }, { action: 'read', threadId: 'id', subject: 'Hi' }]) {
      expect((await invokeInbox(h.binding.port, args)).isError).toBe(true);
    }
    expect((await invoke({ text: ' ' })).isError).toBe(true);
    expect((await invoke({ text: 'Hi', sessionId: 'recipient' })).isError).toBe(true);
    const result = await invoke({ text: 'Compare [[Budget.md]]', subject: 'Costs' });
    expect(result.isError).toBe(false);
    const { threadId, messageId } = JSON.parse(result.text);
    expect((await invoke({ threadId, subject: 'Renamed', text: 'Invalid' })).isError).toBe(true);
    const files = h.host.storage.getAdapter();
    const path = `.claudian/inbox/${h.host.storage.installationKey}/${threadId}.json`;
    expect(JSON.parse(await files.read(path))).toMatchObject({
      id: threadId, sessionId: 'sender', subject: 'Costs', unread: true,
      messages: [{ id: messageId, author: { kind: 'agent', title: 'Research', sessionId: 'sender' }, text: 'Compare [[Budget.md]]' }],
    });
    expect((await invoke({ threadId, text: 'intrusion' }, h.service.bindSessionTools('recipient').port)).isError).toBe(true);
    expect((await invoke({ threadId: '../elsewhere', text: 'invalid' })).isError).toBe(true);
    const changed = vi.fn();
    const unsubscribe = inbox.subscribe(changed);
    await inbox.setArchived(threadId, true);
    expect((await inbox.list()).unreadCount).toBe(0);
    await Promise.all(['First', 'Second'].map(text => invoke({ threadId, text })));
    expect(changed).toHaveBeenCalledTimes(3);
    unsubscribe();
    const reopened = new SessionMessagingService({ getHost: () => h.host, getActiveConversationId: () => null, refreshModelControls: () => undefined });
    onTestFinished(() => reopened.dispose());
    const { threads, unreadCount } = await reopened.inbox.list();
    expect(unreadCount).toBe(1);
    expect(threads).toHaveLength(1);
    expect(threads[0].archived).toBe(false);
    expect(threads[0].messages.map(message => message.text)).toEqual(['Compare [[Budget.md]]', 'First', 'Second']);
    await inbox.markRead(threadId, messageId);
    expect((await inbox.list()).unreadCount).toBe(1);
    await inbox.markRead(threadId, threads[0].messages.at(-1)!.id);
    expect((await inbox.list()).unreadCount).toBe(0);
    expect(changed).toHaveBeenCalledTimes(3);
    await inbox.markUnread(threadId);
    expect((await inbox.list()).unreadCount).toBe(1);
    expect(h.pool.getAll()).toHaveLength(0);
  });

  it('shares one initial scan and publishes changed threads to both subscribers without rescanning', async () => {
    const h = await setup();
    const { inbox } = h.service;
    const ref = await sendPost(h.binding.port, { text: 'First' });
    await sendPost(h.binding.port, { text: 'Second' });
    const reads = vi.spyOn(h.host.storage.inbox, 'read');
    const refreshes: ReturnType<typeof inbox.list>[] = [];
    for (let i = 0; i < 2; i++) onTestFinished(inbox.subscribe(() => { refreshes.push(inbox.list()); }));
    await Promise.all([inbox.list(), inbox.list()]);
    expect(reads).toHaveBeenCalledTimes(2);
    reads.mockClear();
    await inbox.markRead(ref.threadId, ref.messageId);
    expect((await Promise.all(refreshes)).map(snapshot => snapshot.unreadCount)).toEqual([1, 1]);
    expect(reads.mock.calls.length).toBeLessThanOrEqual(1);
    await sendPost(h.binding.port, { threadId: ref.threadId, text: 'Another question' });
    expect((await inbox.list()).threads[0].messages.at(-1)?.text).toBe('Another question');
  });

  it('keeps a follow-up visible when it lands between sending a reply and archiving', async () => {
    const h = await setup();
    const { inbox } = h.service;
    const ref = await sendPost(h.binding.port, { text: 'Initial' });
    await inbox.markRead(ref.threadId, ref.messageId);
    await inbox.reply(ref, 'Proceed');
    await sendPost(h.binding.port, { text: 'Hold on', threadId: ref.threadId });
    await inbox.setArchived(ref.threadId, true, ref.messageId);
    expect(await inbox.list()).toMatchObject({ unreadCount: 1, threads: [{ archived: false, unread: true }] });
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(1));
    h.backend.latest.complete();
    await h.pool.get('sender')!.turns.drain();
  });

  it('limits immediate forwards to the preview when a queued reply reaches handoff', async () => {
    const h = await setup();
    const { inbox } = h.service;
    const dest = { kind: 'existing', sessionId: 'recipient' } as const;
    await inbox.compose(dest, 'First', 'Keep working');
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(1));
    const port = h.service.bindSessionTools('recipient').port;
    const question = await sendPost(port, { text: 'Ready?' });
    expect((await inbox.reply(question, 'Private answer')).status).toBe('queued');
    const later = await sendPost(port, { threadId: question.threadId, text: 'More details' });
    const thread = (await inbox.list()).threads.find(item => item.id === question.threadId)!;
    const ids = inbox.quote(thread, later.messageId).map(message => message.id);
    expect(ids).toEqual([question.messageId, later.messageId]);
    const native = h.backend.latest;
    native.complete();
    await waitFor(() => expect(native.requests).toHaveLength(2));
    expect(inbox.quote(thread, later.messageId)).toHaveLength(3);
    const sent = await inbox.forward(later, 'Review', { kind: 'existing', sessionId: 'sender' }, ids);
    const forwarded = await h.host.storage.inbox.read(sent.threadId);
    expect(forwarded.source?.history.map(message => message.text)).toEqual(['Ready?', 'More details']);
    await waitFor(() => expect(requestText(h.backend.latest.requests[0])).toContain('More details'));
    expect(requestText(h.backend.latest.requests[0])).not.toContain('Private answer');
  });

  it('refuses to forward a selected message that was never delivered', async () => {
    const h = await setup();
    const { inbox } = h.service;
    const dest = { kind: 'existing', sessionId: 'recipient' } as const;
    await inbox.compose(dest, 'First', 'Keep working');
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(1));
    const pending = await inbox.compose(dest, 'Trip', 'Compare hotels');
    h.pool.get('recipient')!.cancelTurn('user');
    await h.pool.get('recipient')!.turns.drain();
    await inbox.settled();
    const ref = { threadId: pending.threadId, messageId: pending.messageId };
    await expect(inbox.forward(ref, 'Handle this', dest, [])).rejects.toThrow(/unavailable/);
    await expect(inbox.validateQuote({ kind: 'forward', ref })).rejects.toThrow(/unavailable/);
  });

  it.each(['ENOENT', 'EACCES'])('keeps discarded mail private when the Sent file returns %s', async code => {
    const h = await setup();
    const { inbox } = h.service;
    const dest = { kind: 'existing', sessionId: 'recipient' } as const;
    await inbox.compose(dest, 'First', 'Keep working');
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(1));
    const stopped = await inbox.compose(dest, 'Stop', 'Never deliver');
    onTestFinished(inbox.subscribe(() => undefined));
    expect((await inbox.list()).threads).toHaveLength(2);
    const files = h.host.storage.getAdapter();
    const path = `.claudian/inbox/${h.host.storage.installationKey}/${stopped.threadId}.json`;
    if (code === 'ENOENT') await files.delete(path);
    const exists = vi.spyOn(files, 'exists').mockResolvedValue(false);
    const read = vi.spyOn(files, 'read');
    if (code === 'EACCES') read.mockRejectedValueOnce(Object.assign(new Error('Access denied'), { code }));
    h.pool.get('recipient')!.cancelTurn('user');
    await h.pool.get('recipient')!.turns.drain();
    await inbox.settled();
    exists.mockRestore();
    read.mockRestore();
    const port = h.service.bindSessionTools('recipient').port;
    expect(await port.inbox({ action: 'list' }, signal())).toMatchObject({ threads: [{ preview: 'Keep working' }] });
    await expect(port.inbox({ action: 'read', threadId: stopped.threadId }, signal())).rejects.toThrow(/unavailable/);
    expect(h.host.storage.mailbox.discardedMail).toHaveLength(code === 'ENOENT' ? 0 : 1);
  });

  it('does not silently quote a stopped reply in a subsequent exchange', async () => {
    const h = await setup();
    const { inbox } = h.service;
    await inbox.compose({ kind: 'existing', sessionId: 'recipient' }, 'First', 'Keep working');
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(1));
    const port = h.service.bindSessionTools('recipient').port;
    const question = await sendPost(port, { text: 'Ready?' });
    const pending = await inbox.reply(question, 'I approve the first option');
    expect(pending.status).toBe('queued');
    const current = (await inbox.list()).threads.find(thread => thread.id === question.threadId)!;
    expect(inbox.quote(current, pending.messageId).map(row => row.text)).toEqual(['Ready?']);
    h.pool.get('recipient')!.cancelTurn('user');
    await h.pool.get('recipient')!.turns.drain();
    await inbox.settled();
    expect((await inbox.sent()).find(row => row.message.id === pending.messageId)?.message.failed).toBe(true);
    const next = await sendPost(port, { threadId: question.threadId, text: 'Still waiting' });
    await inbox.reply(next, 'Please wait');
    await waitFor(() => expect(requestText(h.backend.latest.requests.at(-1)!)).toContain('Please wait'));
    expect(requestText(h.backend.latest.requests.at(-1)!)).not.toContain('I approve the first option');
  });

  it('persists definite drops in Sent for letters, replies and forwards when a busy session stops', async () => {
    const h = await setup();
    const { inbox } = h.service;
    const dest = { kind: 'existing', sessionId: 'recipient' } as const;
    const first = await inbox.compose(dest, 'First', 'Keep working');
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(1));
    const source = await sendPost(h.binding.port, { text: 'Review' });
    const question = await sendPost(h.service.bindSessionTools('recipient').port, { text: 'Ready?' });
    const pending = [
      await inbox.compose(dest, 'Second', 'Waiting'), await inbox.reply(question, 'Yes'), await inbox.forward(source, 'Check', dest, [source.messageId]),
    ];
    expect(pending.map(item => item.status)).toEqual(['queued', 'queued', 'queued']);
    const checkRecipient = async (port: ProviderSessionToolPort) => {
      const result = await port.inbox({ action: 'list' }, signal());
      if (!('threads' in result)) throw new Error('Expected inbox list');
      expect(result.threads.map(thread => thread.preview).sort()).toEqual(['Keep working', 'Ready?']);
      expect(await port.inbox({ action: 'read', threadId: question.threadId }, signal()))
        .toMatchObject({ messages: [{ text: 'Ready?' }] });
      for (const { threadId } of [pending[0], pending[2]]) {
        await expect(port.inbox({ action: 'read', threadId }, signal())).rejects.toThrow(/unavailable/);
        await expect(sendPost(port, { threadId, text: 'Too early' })).rejects.toThrow(/unavailable/);
      }
    };
    await checkRecipient(h.service.bindSessionTools('recipient').port);
    h.pool.get('recipient')!.cancelTurn('user');
    await h.pool.get('recipient')!.turns.drain();
    await inbox.settled();
    const reopened = new SessionMessagingService({ getHost: () => h.host, getActiveConversationId: () => null, refreshModelControls: () => undefined });
    onTestFinished(() => reopened.dispose());
    await checkRecipient(reopened.bindSessionTools('recipient').port);
    const sent = await reopened.inbox.sent();
    expect(h.backend.latest.requests).toHaveLength(1);
    expect(sent.find(row => row.message.id === first.messageId)?.message.failed).toBeUndefined();
    for (const item of pending) {
      expect(sent.find(row => row.message.id === item.messageId)?.message.failed).toBe(true);
    }
  });

  it('keeps a stopped reply out of a read that started before discard', async () => {
    const h = await setup();
    const { inbox } = h.service;
    const port = h.service.bindSessionTools('recipient').port;
    await inbox.compose({ kind: 'existing', sessionId: 'recipient' }, 'First', 'Keep working');
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(1));
    const question = await sendPost(port, { text: 'Ready?' });
    const reply = await inbox.reply(question, 'Stopped');
    expect(reply.status).toBe('queued');
    const captured = deferred();
    const release = deferred();
    const files = h.host.storage.inbox;
    const read = files.read.bind(files);
    const reads = vi.spyOn(files, 'read').mockImplementationOnce(async id => {
      const thread = await read(id);
      captured.resolve();
      await release.promise;
      return thread;
    });
    const reading = port.inbox({ action: 'read', threadId: question.threadId }, signal());
    await captured.promise;
    h.pool.get('recipient')!.cancelTurn('user');
    await h.pool.get('recipient')!.turns.drain();
    const overlappingReads = reads.mock.calls.length;
    release.resolve();
    expect(overlappingReads).toBe(1);
    expect(await reading).toMatchObject({ messages: [{ text: 'Ready?' }] });
    await inbox.settled();
    expect((await inbox.sent()).find(row => row.message.id === reply.messageId)?.message.failed).toBe(true);
  });

  it('clears a discard when the initial Sent write failed and no thread exists', async () => {
    const h = await setup();
    const dest = { kind: 'existing', sessionId: 'recipient' } as const;
    await h.service.inbox.compose(dest, 'First', 'Keep working');
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(1));
    vi.spyOn(h.host.storage.inbox, 'save').mockRejectedValueOnce(new Error('write failed'));
    const stopped = await h.service.inbox.compose(dest, 'Stop', 'Never deliver');
    expect(stopped).toMatchObject({ status: 'queued', historySaved: false });
    h.pool.get('recipient')!.cancelTurn('user');
    await h.pool.get('recipient')!.turns.drain();
    await h.service.inbox.settled();
    await h.service.resumeDelivery();
    expect(h.host.storage.mailbox.discardedMail).toEqual([]);
    expect(h.backend.latest.requests).toHaveLength(1);
  });

  it('keeps a discarded letter private while a failed history write is recovered on restart', async () => {
    const h = await setup();
    const dest = { kind: 'existing', sessionId: 'recipient' } as const;
    await h.service.inbox.compose(dest, 'Start', 'Keep working');
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(1));
    const stopped = await h.service.inbox.compose(dest, 'Stop', 'Never deliver');
    const save = vi.spyOn(h.host.storage.inbox, 'save').mockRejectedValueOnce(new Error('write failed'));
    h.pool.get('recipient')!.cancelTurn('user');
    await h.pool.get('recipient')!.turns.drain();
    await h.service.inbox.settled();
    expect(save).toHaveBeenCalled();
    const reopened = new SessionMessagingService({ getHost: () => h.host, getActiveConversationId: () => null, refreshModelControls: () => undefined });
    onTestFinished(() => reopened.dispose());
    const port = reopened.bindSessionTools('recipient').port;
    await expect(port.inbox({ action: 'read', threadId: stopped.threadId }, signal())).rejects.toThrow(/unavailable/);
    await reopened.resumeDelivery();
    expect((await reopened.inbox.sent()).find(row => row.thread.id === stopped.threadId)?.message.failed).toBe(true);
    expect(h.backend.latest.requests).toHaveLength(1);
  });

  it('starts mail in Sent, links an agent follow-up and recovers the exchange after restart', async () => {
    const h = await setup();
    const inbox = h.service.inbox;
    const target = { kind: 'existing', sessionId: 'recipient' } as const;
    const letter = await inbox.compose(target, 'Hotels', 'Check availability');
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(1));
    expect(requestText(h.backend.latest.requests[0])).toContain(letter.threadId);
    expect(requestText(h.backend.latest.requests[0])).toContain('Hotels');
    expect(requestText(h.backend.latest.requests[0])).toContain('Check availability');
    const waiting = await inbox.compose(target, 'Tickets', 'Check trains');
    expect(waiting.status).toBe('queued');
    expect((await inbox.list()).unreadCount).toBe(0);
    const recipient = h.service.bindSessionTools('recipient').port;
    await sendPost(recipient, { threadId: letter.threadId, text: 'Three rooms' });
    const reopened = new SessionMessagingService({ getHost: () => h.host, getActiveConversationId: () => null, refreshModelControls: () => undefined });
    onTestFinished(() => reopened.dispose());
    expect((await reopened.inbox.sent()).map(row => [row.thread.subject, row.message.text])).toEqual([
      ['Tickets', 'Check trains'], ['Hotels', 'Check availability'],
    ]);
    expect((await inbox.list()).unreadCount).toBe(1);
    h.backend.latest.complete();
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(2));
    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
  });

  it('lets the human follow up on a sent-only letter before an agent replies', async () => {
    const h = await setup();
    const { inbox } = h.service;
    const first = await inbox.compose({ kind: 'existing', sessionId: 'recipient' }, 'Hotels', 'Check availability');
    await inbox.reply(first, 'For two nights');
    expect((await inbox.sent())[0].thread.messages.map(m => m.text)).toEqual(['Check availability', 'For two nights']);
    h.backend.latest.complete();
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(2));
    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
  });

  it('schedules a private reply through the selected message, even after archive, without exposing it to task tools', async () => {
    const h = await setup();
    const { inbox, scheduledPrompts } = h.service;
    const ref = await sendPost(h.binding.port, { text: 'Initial question' });
    const draft = {
      title: 'Private', text: 'Book it', recipientId: 'sender', at: testTime({ days: 1 }),
      mail: { kind: 'reply', ref },
    } as const;
    await expect(scheduledPrompts.save({ ...draft, recipientId: 'recipient' })).rejects.toThrow(/reply/i);
    await scheduledPrompts.save(draft);
    const taskId = scheduledPrompts.list()[0].id;
    await sendPost(h.binding.port, { threadId: ref.threadId, text: 'Later message' });
    const peer = h.service.bindSessionTools('recipient').port;
    expect(await peer.listTasks(signal())).toEqual({ tasks: [] });
    for (const args of [{ sessionId: 'recipient' }, { state: 'deleted' as const }]) {
      await expect(peer.manageTask({ taskId, ...args }, signal())).rejects.toThrow(/No task/);
    }
    await h.repository.setArchived('sender', true);
    expect(await inbox.sent()).toEqual([]);
    const next = h.backend.nextRequest(() => true);
    scheduledPrompts.sendNow(taskId);
    const request = await next;
    expect(h.repository.getSummary('sender')?.isArchived).toBeFalsy();
    expect(requestText(request)).toContain('Initial question');
    expect(requestText(request)).not.toContain('Later message');
    expect((await inbox.sent())[0]).toMatchObject({
      thread: { id: ref.threadId }, message: { text: 'Book it', id: taskId, replyTo: ref.messageId },
    });
    h.backend.latest.complete();
    await h.pool.get('sender')!.turns.drain();
  });

  it.each(['new_chat', 'quick_chat'] as const)('holds a forwarded letter for a fresh %s until due', async kind => {
    const h = await setup({ experimental: true });
    h.host.app.vault.getAllLoadedFiles = () => [createFolder('Trip')];
    const { inbox, scheduledPrompts } = h.service;
    const ref = await sendPost(h.binding.port, { text: 'Room rate' });
    await scheduledPrompts.save({
      title: 'Review', text: 'Check rates', at: testTime({ days: 1 }), mail: { kind: 'forward', ref },
      newSession: {
        provider: 'claude', model: 'claude-sonnet-4-5',
        ...(kind === 'new_chat' ? { chat: kind, taskFolderPath: 'Trip' } : { chat: kind }),
      },
    });
    expect(h.host.createConversation).not.toHaveBeenCalled();
    const next = h.backend.nextRequest(() => true);
    scheduledPrompts.sendNow(scheduledPrompts.list()[0].id);
    const request = await next;
    expect(requestText(request)).toContain('Room rate');
    const options = vi.mocked(h.host.createConversation).mock.calls[0][0];
    expect(options?.chatRole).toBe(kind === 'new_chat' ? 'orchestrator' : undefined);
    expect(options?.taskFolderPath).toBe(kind === 'new_chat' ? 'Trip' : undefined);
    const [sent] = await inbox.sent();
    expect(sent.thread.id).not.toBe(ref.threadId);
    expect(sent.thread.source).toMatchObject(ref);
    h.backend.latest.complete();
    await h.pool.get('created')!.turns.drain();
  });

  it('queues quoted replies as human messages and snapshots only the chosen history when forwarding', async () => {
    const h = await setup();
    const inbox = h.service.inbox;
    const original = await sendPost(h.binding.port, { text: 'Option A' });
    const first = await inbox.reply(original, 'Compare B');
    expect(first).toMatchObject({ sessionId: 'sender', threadId: original.threadId, status: 'started' });
    await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
    const answer = await sendPost(h.binding.port, { text: 'B is cheaper', threadId: original.threadId });
    const second = await inbox.reply(answer, 'Choose B');
    expect(second.status).toBe('queued');
    await sendPost(h.binding.port, { text: 'Still working', threadId: original.threadId });
    expect(await h.binding.port.inbox({ action: 'read', threadId: original.threadId }, signal())).toMatchObject({
      messages: [{ text: 'Option A' }, { text: 'Compare B' }, { text: 'B is cheaper' }, { text: 'Still working' }],
    });
    const native = h.backend.latest;
    native.complete();
    await waitFor(() => expect(native.requests).toHaveLength(2));
    const prompt = requestText(native.requests[1]);
    expect(decodeSessionMessage(prompt)).toBeNull();
    expect(prompt).toContain(original.threadId);
    expect(prompt).toContain('Choose B');
    expect(prompt.match(/Option A/g)).toHaveLength(1);
    expect(prompt).toMatch(/Option A[\s\S]*Compare B[\s\S]*B is cheaper/);
    native.complete();
    await h.pool.get('sender')!.turns.drain();
    const forward = await inbox.forward(answer, 'Check this', { kind: 'existing', sessionId: 'archived' },
      [original.messageId, first.messageId, answer.messageId]);
    expect(forward.threadId).not.toBe(original.threadId);
    expect(h.repository.getSummary('archived')?.isArchived).toBeFalsy();
    await waitFor(() => expect(h.backend.latest.requests[0] && requestText(h.backend.latest.requests[0])).toContain('Check this'));
    const sent = requestText(h.backend.latest.requests[0]);
    expect(sent).toContain(forward.threadId);
    expect(sent).not.toContain('Choose B');
    expect(sent).toContain('B is cheaper');
    expect(sent).toContain('claudian_inbox');
    const recipient = h.service.bindSessionTools('archived').port;
    expect(await recipient.inbox({ action: 'list' }, signal())).toMatchObject({
      threads: [{ threadId: forward.threadId, lastAuthor: 'user', messageCount: 1, preview: 'Check this' }],
    });
    const snapshot = await recipient.inbox({ action: 'read', threadId: forward.threadId }, signal());
    expect(snapshot).toEqual({
      threadId: forward.threadId, subject: 'Research',
      quotedHistory: [
        { author: 'agent', title: 'Research', at: expect.any(Number), text: 'Option A' },
        { author: 'user', at: expect.any(Number), text: 'Compare B' },
        { author: 'agent', title: 'Research', at: expect.any(Number), text: 'B is cheaper' },
      ],
      messages: [{ author: 'user', messageId: forward.messageId, at: expect.any(Number), text: 'Check this' }],
    });
    await expect(recipient.inbox({ action: 'read', threadId: original.threadId }, signal())).rejects.toThrow(/unavailable/);
    expect(await h.binding.port.inbox({ action: 'read', threadId: original.threadId }, signal())).toMatchObject({
      messages: [{ text: 'Option A' }, { author: 'user', text: 'Compare B', replyTo: original.messageId },
        { text: 'B is cheaper' }, { author: 'user', text: 'Choose B', replyTo: answer.messageId }, { text: 'Still working' }],
    });
    await sendPost(recipient, { text: 'Verified', threadId: forward.threadId });
    const { threads } = await inbox.list();
    expect(threads.find(t => t.id === forward.threadId)).toMatchObject({
      source: { ...answer, history: [{ text: 'Option A' }, { text: 'Compare B' }, { text: 'B is cheaper' }] },
      messages: [{ text: 'Check this' }, { text: 'Verified' }],
    });
    expect(threads.find(t => t.id === original.threadId)?.messages).toHaveLength(5);
    h.backend.latest.complete();
    await h.pool.get('archived')!.turns.drain();
  });

  it('restores an archived sender only for human delivery and follows the selected thread across multiple forwards', async () => {
    const h = await setup();
    const inbox = h.service.inbox;
    const initial = await sendPost(h.binding.port, { text: 'See [[Route.md]]\n\nOne stop' });
    await h.repository.setArchived('sender', true);
    const peer = h.service.bindSessionTools('recipient').port;
    await expect(peer.send({ sessionId: 'sender', text: 'Do not restore' }, signal())).rejects.toThrow(/archived/);
    expect(await inbox.reply(initial, 'Which stop?')).toMatchObject({ historySaved: true, sessionId: 'sender' });
    expect(h.repository.getSummary('sender')?.isArchived).toBeFalsy();
    await waitFor(() => expect(h.backend.latest.requests).toHaveLength(1));
    h.backend.latest.complete();
    await h.pool.get('sender')!.turns.drain();
    const first = await inbox.forward(initial, 'Review the plan', { kind: 'existing', sessionId: 'recipient' }, [initial.messageId]);
    await waitFor(() => expect(h.backend.latest.requests[0] && requestText(h.backend.latest.requests[0])).toContain('Review the plan'));
    const reply = await sendPost(peer, { threadId: first.threadId, text: 'Route looks good' });
    h.backend.latest.complete();
    await h.pool.get('recipient')!.turns.drain();
    const second = await inbox.forward(reply, 'Book tickets', { kind: 'existing', sessionId: 'archived' },
      [initial.messageId, first.messageId, reply.messageId]);
    await waitFor(() => expect(h.backend.latest.requests[0] && requestText(h.backend.latest.requests[0])).toContain('Book tickets'));
    const prompt = requestText(h.backend.latest.requests[0]);
    expect(prompt).toContain('> [!quote]-');
    expect(prompt).toContain('> > See [[Route.md]]\n> > \n> > One stop');
    expect(prompt).not.toContain('Which stop?');
    expect(prompt).not.toContain(first.threadId);
    expect(prompt.match(/Route\.md/g)).toHaveLength(1);
    expect(prompt.match(/Review the plan/g)).toHaveLength(1);
    expect(prompt).toContain(second.threadId);
    expect(prompt).toContain('Route looks good');
    h.backend.latest.complete();
    await h.pool.get('archived')!.turns.drain();
  });

  it('isolates invalid records and never replaces a damaged thread with a follow-up', async () => {
    const h = await setup();
    const post = await sendPost(h.binding.port, { text: 'First' });
    const files = h.host.storage.getAdapter();
    const path = `.claudian/inbox/${h.host.storage.installationKey}/${post.threadId}.json`;
    await files.write(path, '{"messages":[]}');
    await expect(sendPost(h.binding.port, { threadId: post.threadId, text: 'Update' })).rejects.toThrow(/unavailable/);
    const valid = await sendPost(h.binding.port, { text: 'Another' });
    expect(await h.service.inbox.list()).toMatchObject({
      unavailableCount: 1, unreadCount: 1, threads: [{ id: valid.threadId }],
    });
    expect(await files.read(path)).toBe('{"messages":[]}');
  });

  it.each([
    { forward: true, known: false }, { forward: false, known: false }, { forward: true, known: true },
  ])('delivers a reviewed profile with effort metadata known=$known (forward=$forward)', async ({ forward, known }) => {
    const { h, profile } = await setupReviewer({ experimental: true });
    vi.mocked(h.host.createConversation).mockImplementation(options => h.repository.create(options));
    const post = await sendPost(h.binding.port, { text: 'Question' });
    if (!known) await h.host.mutateSettings(settings => {
      settings.providerConfigs.claude = claudeCatalogFixture(['claude-sonnet-4-5']);
    });
    const menus = new ToolbarMenuGroup();
    const controls = document.body.createDiv();
    onTestFinished(() => { menus.destroy(); controls.remove(); });
    const picker = new NewSessionPicker(controls, h.host, menus, () => true, { profileId: profile.id });
    const target = { kind: 'new_chat' as const, ...picker.forImmediateSend()! };
    await h.host.profiles.save({ ...profile, permissionMode: 'manual' });
    const result = forward
      ? await h.service.inbox.forward(post, 'Check', target, [post.messageId])
      : await h.service.inbox.compose(target, 'Review', 'Check');
    expect(vi.mocked(h.host.createConversation).mock.calls[0][0]).toMatchObject({
      profileId: profile.id, selectedModel: profile.model, selectedPermissionMode: 'yolo',
    });
    await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
    expect(h.backend.latest.requests[0].configuration.reasoning).toBe(known ? 'low' : null);
    h.backend.latest.complete();
    await h.pool.get(result.sessionId)!.turns.drain();
  });

  it.each(['new_chat', 'quick_chat'] as const)('keeps deleted senders forwardable to %s', async kind => {
    const h = await setup({ experimental: true });
    const post = await sendPost(h.binding.port, { text: 'Remember this' });
    h.records.delete('sender');
    await h.conversations.deleteConversation('sender');
    await expect(h.service.inbox.reply(post, 'Hi')).rejects.toThrow(/exist/);
    h.host.app.vault.getAllLoadedFiles = () => [createFolder('Trip')];
    const result = await h.service.inbox.forward(post, 'Continue', kind === 'new_chat'
      ? { kind, taskFolderPath: 'Trip' } : { kind }, [post.messageId]);
    expect(vi.mocked(h.host.createConversation).mock.calls[0][0]?.taskFolderPath).toBe(kind === 'new_chat' ? 'Trip' : undefined);
    expect(result.sessionId).toBe('created');
    expect(vi.mocked(h.host.createConversation).mock.calls[0][0]?.chatRole).toBe(kind === 'new_chat' ? 'orchestrator' : undefined);
    await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
    expect(requestText(h.backend.latest.requests[0])).toContain('Remember this');
    h.backend.latest.complete();
    await h.pool.get('created')!.turns.drain();
  });
});

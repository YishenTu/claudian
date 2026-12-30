import '@/providers';

import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { deferred } from '@test/helpers/async';
import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { clearWriteFaults, failWritesUnder } from '@test/helpers/core/fsWriteFaults';
import { testDate, testTime } from '@test/helpers/testClock';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import { SessionMetadataLoader } from '@/app/conversations/SessionMetadataLoader';
import { ProjectService } from '@/app/projects/ProjectService';
import { ProjectStore } from '@/app/projects/ProjectStore';
import { ConversationPersistenceStore } from '@/app/storage/ConversationPersistenceStore';
import { getDeviceSessionsPath, SESSIONS_PATH } from '@/core/bootstrap/storagePaths';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { ChatMessage, SessionMetadata } from '@/core/types';
import { encodeVaultPathForSDK, getSDKProjectsPath } from '@/providers/claude/history/ClaudeHistoryStore';

vi.mock('node:fs/promises', async () => {
  const { createFsPromisesWithWriteFaults } = await vi.importActual<typeof import('@test/helpers/core/fsWriteFaults')>('@test/helpers/core/fsWriteFaults');
  return createFsPromisesWithWriteFaults();
});

const devicePath = getDeviceSessionsPath(`device-${'a'.repeat(64)}`);
let vault: DesktopVault;
let store: ConversationPersistenceStore;
let projectStore: ProjectStore;
let projects: ProjectService;
let repository: ConversationRepository;

function createRepository(settings: Record<string, unknown> = {}, onTaskFolderConflict?: (path: string) => void): ConversationRepository {
  return new ConversationRepository({
    providers: ProviderRegistry,
    providerSettings: ProviderSettingsCoordinator,
    getSettings: () => settings,
    getVaultPath: () => vault.root,
    persistence: store,
    onConversationDeleted: async () => undefined,
    onTaskFolderConflict,
    projects,
  });
}

function createLoader(conversations: ConversationRepository, onConversationListChanged = (): void => undefined): SessionMetadataLoader {
  return new SessionMetadataLoader({
    sessions: store.metadataReader, conversations,
    isUnloading: () => false, whenLayoutReady: () => undefined, onConversationListChanged,
  });
}

async function adoptStored(target = repository): Promise<void> {
  const { records, complete } = await store.metadataReader.scan();
  expect(complete).toBe(true);
  await target.adoptStoredMetadata(records);
}

async function loadClaudeSession(sessionId: string): Promise<string> {
  const id = `local-${sessionId}`;
  await store.saveMetadata({
    id, sessionId, providerId: 'claude', selectedModel: 'sonnet', title: 'Session',
    createdAt: testDate().getTime(), lastActivityAt: testDate().getTime(),
  });
  await adoptStored();
  return id;
}

function readMetadata(id: string, folder = devicePath): Promise<SessionMetadata> {
  return vault.read(`${folder}/${id}.meta.json`).then(content => JSON.parse(content));
}

beforeEach(async () => {
  vault = await DesktopVault.create();
  store = new ConversationPersistenceStore(vault.files, `device-${'a'.repeat(64)}`);
  projectStore = new ProjectStore(vault.files);
  projects = new ProjectService([], {
    store: projectStore, memory: vault.files,
    isTaskFolder: async folder => repository.hasTaskFolder(folder),
  });
  repository = createRepository();
});

afterEach(async () => {
  clearWriteFaults();
  vi.restoreAllMocks();
  await vault.dispose();
});

test('allocates distinct local identities even if creation receives the same native session id', async () => {
  // An extra native field from an untyped caller cannot choose the local key.
  const input = { sessionId: 'shared-native-id', linkedContentPath: 'First.md' };
  const first = await repository.create({ ...input, providerId: 'claude' });
  const second = await repository.create({ ...input, providerId: 'codex', linkedContentPath: 'Second.md' });

  expect(first.id).not.toBe(second.id);
  expect(first.sessionId).toBeNull();
  expect(second.sessionId).toBeNull();
  expect(await readMetadata(first.id)).toMatchObject({ providerId: 'claude', linkedContentPath: 'First.md' });
  expect(await readMetadata(second.id)).toMatchObject({ providerId: 'codex', linkedContentPath: 'Second.md' });
});

test('creates normalized Linked content that survives storage and repository reload', async () => {
  const conversation = await repository.create({
    selectedModel: 'sonnet',
    linkedContentPath: 'Projects\\Research//Plan.md',
  });
  expect(await readMetadata(conversation.id)).toMatchObject({ id: conversation.id, linkedContentPath: 'Projects/Research/Plan.md' });
  expect(await readMetadata(conversation.id)).not.toHaveProperty('currentNote');
  const reloaded = createRepository();
  await adoptStored(reloaded);
  expect(reloaded.getMetadataSync(conversation.id)!.linkedContentPath).toBe('Projects/Research/Plan.md');
  expect(reloaded.list()[0]).toMatchObject({ linkedContentPath: 'Projects/Research/Plan.md', selectedModel: 'sonnet' });
});

test('rejects invalid creation before writing and removes a failed creation before retry', async () => {
  await expect(repository.create({ linkedContentPath: '../outside' })).rejects.toThrow('Invalid Linked content path');
  expect(repository.list()).toEqual([]);
  expect(await vault.snapshot()).toEqual(new Map());

  failWritesUnder(vault.resolve(devicePath));
  const input = { linkedContentPath: 'Projects/Plan.md' };
  await expect(repository.create(input)).rejects.toThrow('ENOSPC');
  expect(repository.list()).toEqual([]);
  expect([...await vault.snapshot()].filter(([, content]) => content !== null)).toEqual([]);
  clearWriteFaults();
  const created = await repository.create(input);
  expect(created.linkedContentPath).toBe('Projects/Plan.md');
  expect(repository.list().map(({ id }) => id)).toEqual([created.id]);
  expect(await readMetadata(created.id)).toMatchObject({ linkedContentPath: 'Projects/Plan.md' });
});

test('persists pin and archive changes without treating metadata or snapshots as activity', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(testDate({ minutes: -10 }).getTime());
  const conversation = await repository.create({ selectedModel: 'sonnet' });
  now.mockRestore();
  const { id, lastActivityAt } = conversation;
  await repository.setPlacement(id, { isPinned: true });
  expect(repository.list()[0]).toMatchObject({ isPinned: true, lastActivityAt });
  expect(await readMetadata(id)).toMatchObject({ isPinned: true, lastActivityAt });
  await repository.rename(id, 'Renamed');
  repository.registerExecutionBinding(id, 'binding-1', 1);
  await repository.persistExecutionSnapshot(id, 'binding-1', 1, {
    providerId: 'claude', revision: 1, providerSessionId: 'native-session', status: 'idle',
  });
  expect(await readMetadata(id)).toMatchObject({ title: 'Renamed', lastActivityAt });
  expect(repository.getMetadataSync(id)!.lastActivityAt).toBe(lastActivityAt);
  await repository.setArchived(id, true);
  expect(repository.list()[0]).toMatchObject({ isArchived: true, isPinned: false, lastActivityAt });
  expect(await readMetadata(id)).toMatchObject({ isArchived: true, isPinned: false, lastActivityAt });
  await repository.setPlacement(id, { isPinned: true });
  expect(repository.getMetadataSync(id)!.isPinned).toBe(false);
  expect((await readMetadata(id)).isPinned).toBe(false);
  await repository.setArchived(id, false);
  const reloaded = createRepository();
  await adoptStored(reloaded);
  expect(reloaded.getMetadataSync(id)).toMatchObject({ isArchived: false, isPinned: false, lastActivityAt });
});

test('protects identity and placement from generic patches and detached snapshots', async () => {
  const { id, lastActivityAt } = await repository.create({ linkedContentPath: 'Projects/Authoritative' });
  const write = vi.spyOn(vault.files, 'write');
  const update = repository.update.bind(repository) as (id: string, patch: Record<string, unknown>) => Promise<unknown>;
  for (const patch of [
    { linkedContentPath: 'Other' }, { linkedContentPath: undefined }, { projectId: 'project-a' }, { projectId: undefined },
    { profileId: 'new-profile' }, { profileId: undefined },
    { chatMembership: { phase: 'pending', role: 'worker' } }, { chatMembership: undefined },
    { chatRole: 'orchestrator' }, { chatRole: undefined },
    { orchestratorId: 'other' }, { orchestratorId: undefined },
    { taskFolderPath: 'Unrelated' }, { taskFolderPath: undefined },
    { origin: { kind: 'fork', conversationId: 'other' } }, { origin: undefined },
    { isPinned: true }, { isArchived: true },
  ]) {
    await expect(update(id, patch)).rejects.toThrow('immutable');
  }
  expect(write).not.toHaveBeenCalled();
  expect(repository.getMetadataSync(id)).toMatchObject({ linkedContentPath: 'Projects/Authoritative', lastActivityAt });
  const snapshot = repository.getMetadataSync(id)!;
  (snapshot as { linkedContentPath?: string }).linkedContentPath = 'Projects/Leaked';
  await repository.persistConversations([snapshot]);
  expect(await readMetadata(id)).toMatchObject({ linkedContentPath: 'Projects/Authoritative', lastActivityAt });
  (snapshot as { linkedContentPath?: string }).linkedContentPath = undefined;
  expect(repository.list()[0].linkedContentPath).toBe('Projects/Authoritative');
  expect(repository.getMetadataSync(id)!.linkedContentPath).toBe('Projects/Authoritative');
});

test('persists exact and descendant renames, including late metadata, without renaming a new reuse', async () => {
  const file = await repository.create({ linkedContentPath: 'Notes/Old.md' });
  const folder = await repository.create({ linkedContentPath: 'Projects/Old/Plan.md' });
  const unrelated = await repository.create({ linkedContentPath: 'Notes/Other.md' });
  await store.saveMetadata({
    id: 'late', providerId: 'claude', title: 'Late', selectedModel: 'sonnet',
    linkedContentPath: 'Notes/Old.md', createdAt: testDate().getTime(), lastActivityAt: testDate().getTime(),
  });
  await store.saveMetadata({
    id: 'late-direct', providerId: 'claude', title: 'Direct adoption', selectedModel: 'sonnet',
    linkedContentPath: 'Notes/Old.md', createdAt: testDate().getTime(), lastActivityAt: testDate().getTime(),
  });
  await repository.rewriteLinkedContentPaths('Notes/Old.md', 'Notes/New.md');
  await repository.rewriteLinkedContentPaths('Projects/Old', 'Projects/New', { includeDescendants: true });
  const published = (await store.metadataReader.load('late'))!;
  // SessionMetadataLoader publishes each scan batch before the final durable adoption.
  repository.mergeMetadataConversations([{
    ...published.metadata, providerId: 'claude', sessionId: null, messages: [],
  }]);
  expect(repository.getMetadataSync('late')!.linkedContentPath).toBe('Notes/New.md');
  expect((await readMetadata('late')).linkedContentPath).toBe('Notes/Old.md');
  await adoptStored();
  expect(repository.getMetadataSync('late-direct')!.linkedContentPath).toBe('Notes/New.md');
  expect((await readMetadata('late-direct')).linkedContentPath).toBe('Notes/New.md');
  expect(repository.getMetadataSync('late')!.linkedContentPath).toBe('Notes/New.md');
  expect((await readMetadata('late')).linkedContentPath).toBe('Notes/New.md');
  const reused = await repository.create({ linkedContentPath: 'Notes/Old.md' });
  await repository.rewriteLinkedContentPaths('Notes/New.md', 'Notes/Final.md');
  for (const [conversation, linkedContentPath] of [
    [file, 'Notes/Final.md'], [folder, 'Projects/New/Plan.md'],
    [unrelated, 'Notes/Other.md'], [reused, 'Notes/Old.md'],
  ] as const) {
    expect(repository.getMetadataSync(conversation.id)).toMatchObject({ linkedContentPath, lastActivityAt: conversation.lastActivityAt });
    expect(await readMetadata(conversation.id)).toMatchObject({ linkedContentPath, lastActivityAt: conversation.lastActivityAt });
  }
});

test('retains unscoped write authority after a failed assignment and switches only after a durable move', async () => {
  const id = 'unscoped';
  await store.saveMetadata({ id, providerId: 'claude', title: 'Original', selectedModel: 'sonnet',
    createdAt: testDate().getTime(), lastActivityAt: testDate().getTime() }, 'unscoped');
  await adoptStored();
  const rename = vi.spyOn(vault.app.vault.adapter, 'rename').mockRejectedValueOnce(new Error('rename failed'));
  await repository.rename(id, 'Still unscoped');
  expect((await readMetadata(id, SESSIONS_PATH)).title).toBe('Still unscoped');
  expect(await vault.exists(`${devicePath}/${id}.meta.json`)).toBe(false);
  expect(rename).not.toHaveBeenCalled();
  await expect(repository.assignToCurrentDevice(id)).rejects.toThrow('rename failed');
  expect(repository.list()[0].isLegacySession).toBe(true);
  await repository.rename(id, 'Legacy remains authoritative');
  expect((await readMetadata(id, SESSIONS_PATH)).title).toBe('Legacy remains authoritative');
  expect(await vault.exists(`${devicePath}/${id}.meta.json`)).toBe(false);
  await expect(repository.assignToCurrentDevice(id)).resolves.toBe(true);
  expect(await vault.exists(`${SESSIONS_PATH}/${id}.meta.json`)).toBe(false);
  expect(repository.list()[0].isLegacySession).toBe(false);
  expect((await readMetadata(id)).title).toBe('Legacy remains authoritative');
  await repository.rename(id, 'Device owned');
  expect((await readMetadata(id)).title).toBe('Device owned');
  const reloaded = createRepository();
  await adoptStored(reloaded);
  expect(reloaded.list()[0]).toMatchObject({ title: 'Device owned', isLegacySession: false });
});

test('rewrites a record without an activity timestamp without losing unhydrated provider history', async () => {
  const providerState = { providerSessionId: 'native-session', subagentData: {
    'task-1': { id: 'task-1', description: 'Completed background task', status: 'completed',
      result: 'Recovered result', toolCalls: [], isExpanded: false },
  } };
  const createdAt = testDate({ minutes: -2 }).getTime();
  await vault.write(`${devicePath}/legacy.meta.json`, JSON.stringify({
    id: 'legacy', providerId: 'claude', title: 'Legacy', selectedModel: 'sonnet',
    createdAt, lastResponseAt: testDate({ minutes: -1 }).getTime(),
    currentNote: 'Notes\\Architecture.md', providerState,
  }));
  await adoptStored();
  const written = await readMetadata('legacy');
  expect(written).toMatchObject({ lastActivityAt: createdAt, providerState });
  expect(written).not.toHaveProperty('linkedContentPath');
  expect((await store.metadataReader.load('legacy'))!.needsMigration).toBe(false);
});

test('persists the creation origin through save and reload, and keeps it out of patches', async () => {
  const parent = await repository.create();
  const child = await repository.create({ origin: { kind: 'session-tool', conversationId: parent.id } });
  const plain = await repository.create();
  const origin = { kind: 'session-tool', conversationId: parent.id };
  expect((await readMetadata(child.id)).origin).toEqual(origin);
  expect(await readMetadata(plain.id)).not.toHaveProperty('origin');
  const update = repository.update.bind(repository) as (id: string, patch: Record<string, unknown>) => Promise<unknown>;
  await expect(update(child.id, { origin: { kind: 'fork', conversationId: plain.id } })).rejects.toThrow('immutable');
  await repository.update(child.id, { title: 'Renamed' });
  expect((await readMetadata(child.id)).origin).toEqual(origin);
  const reloaded = createRepository();
  await adoptStored(reloaded);
  expect(reloaded.list().find(({ id }) => id === child.id)!.origin).toEqual(origin);
  expect(reloaded.list().find(({ id }) => id === plain.id)).not.toHaveProperty('origin');
});

test('rejects a folder claimed by project memory before the first message', async () => {
  await projects.create({ name: 'Launch', instructions: '', memoryPath: 'Research/Task.md' });
  await expect(repository.create({ chatRole: 'orchestrator', taskFolderPath: 'research' })).rejects.toThrow(/project memory/i);
});

test('starts independent chats from a shared task folder with no inherited transcript', async () => {
  const first = await repository.create({ chatRole: 'orchestrator' });
  await repository.updateChatContext(first.id, { taskFolderPath: 'Swap' });
  const fresh = await repository.create({ chatRole: 'orchestrator', taskFolderPath: 'Swap' });
  const reopened = createRepository();
  await adoptStored(reopened);
  expect(reopened.getSummary(fresh.id)?.chatMembership).toMatchObject({
    role: 'orchestrator', orchestratorId: fresh.id, taskFolderPath: 'Swap',
  });
  expect(fresh.origin).toBeUndefined();
  expect(fresh.messages).toEqual([]);
  expect(reopened.listChatParticipants(fresh.id, undefined, () => false).relatedChats.map(chat => chat.sessionId)).toEqual([first.id]);
});

test('keeps explicit chat roles across saves and startup without promoting ordinary child sessions', async () => {
  const root = await repository.create({ chatRole: 'orchestrator' });
  const origin = { kind: 'session-tool', conversationId: root.id } as const;
  const worker = await repository.create({ origin, chatRole: 'worker' });
  const ordinary = await repository.create({ origin });
  await repository.rename(worker.id, 'Research');
  const reopened = createRepository();
  await adoptStored(reopened);
  expect(reopened.getSummary(root.id)?.chatMembership?.role).toBe('orchestrator');
  expect(reopened.getSummary(worker.id)?.chatMembership?.role).toBe('worker');
  expect(reopened.getSummary(ordinary.id)).not.toHaveProperty('chatMembership');
  expect(reopened.list().find(item => item.id === worker.id)).toMatchObject({ origin, chatMembership: { role: 'worker' } });
});

test('never assigns a task folder from transcript edits, including nested worker calls', async () => {
  const root = await repository.create({ chatRole: 'orchestrator' });
  const worker = await repository.create({
    chatRole: 'worker', origin: { kind: 'session-tool', conversationId: root.id },
  });
  const write = { name: 'Write', status: 'completed', input: { file_path: 'Other/Task.md' } } as const;
  for (const { id } of [root, worker]) {
    await repository.update(id, { messages: [{
      id: 'reply', timestamp: testDate().getTime(), role: 'assistant', content: '',
      toolCalls: [
        { id: 'note', ...write },
        { id: 'patch', name: 'apply_patch', status: 'completed', input: { changes: [{ kind: 'add', path: 'Work/Task.md' }] } },
        { id: 'script', name: 'exec', status: 'completed', input: {}, scriptToolCalls: [write] },
      ],
    }] });
    expect(repository.getSummary(root.id)?.chatMembership?.taskFolderPath).toBeUndefined();
    expect(await readMetadata(id)).not.toHaveProperty('taskFolderPath');
  }
});

test('stores a registered folder only on the orchestrator and follows vault renames across restart', async () => {
  const root = await repository.create({ chatRole: 'orchestrator', linkedContentPath: 'Other.md' });
  const delegate = (conversationId: string) => repository.create({
    chatRole: 'worker', origin: { kind: 'session-tool', conversationId }, linkedContentPath: 'Other.md',
  });
  const worker = await delegate(root.id);
  const nested = await delegate(worker.id);
  await repository.updateChatContext(root.id, { taskFolderPath: 'Plans/Japan trip' });
  const fork = await repository.create({ chatRole: 'orchestrator', origin: { kind: 'fork', conversationId: nested.id } });
  expect((await readMetadata(fork.id)).taskFolderPath).toBe('Plans/Japan trip');
  expect((await readMetadata(root.id)).taskFolderPath).toBe('Plans/Japan trip');
  for (const session of [root, worker, nested]) {
    expect(session.linkedContentPath).toBeUndefined();
    expect(await readMetadata(session.id)).not.toHaveProperty('linkedContentPath');
  }
  expect(await readMetadata(nested.id)).not.toHaveProperty('taskFolderPath');
  await repository.rewriteLinkedContentPaths('Plans', 'Travel', { includeDescendants: true });
  await repository.update(nested.id, { messages: [] });
  const reopened = createRepository();
  await adoptStored(reopened);
  for (const { id } of [root, worker, nested, fork]) {
    expect(reopened.getSummary(id)?.chatMembership?.taskFolderPath).toBe('Travel/Japan trip');
  }
  expect((await readMetadata(root.id)).taskFolderPath).toBe('Travel/Japan trip');
});

test.each([
  ['project', 'create'], ['chat', 'create'], ['project', 'relocate'], ['chat', 'relocate'],
])('the first claim on Task.md wins through commit (%s first, %s memory)', async (first, operation) => {
  const input = { name: 'Launch', instructions: '', memoryPath: 'Research/Task.md' };
  const existing = operation === 'relocate' ? await projects.create({ ...input, memoryPath: 'Original.md' }) : null;
  await vault.mkdir('Research');
  const owner = await repository.create({ chatRole: 'orchestrator' });
  const entered = deferred();
  const release = deferred();
  if (first === 'project') {
    const save = projectStore.save.bind(projectStore);
    vi.spyOn(projectStore, 'save').mockImplementationOnce(async record => {
      entered.resolve();
      await release.promise;
      await save(record);
    });
  } else {
    const save = store.saveMetadata.bind(store);
    vi.spyOn(store, 'saveMetadata').mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      await save(...args);
    });
  }
  const register = () => repository.updateChatContext(owner.id, { taskFolderPath: 'Research' });
  const claim = () => existing ? projects.update(existing.id, input) : projects.create(input);
  const winner = first === 'project' ? claim() : register();
  await entered.promise;
  const loser = first === 'project' ? register() : claim();
  release.resolve();
  await winner;
  await expect(loser).rejects.toThrow(/project memory/i);
  expect((await readMetadata(owner.id)).taskFolderPath).toBe(first === 'project' ? undefined : 'Research');
  expect(await vault.exists(input.memoryPath)).toBe(first === 'project');
  expect(await vault.exists('Original.md')).toBe(first === 'chat' && existing !== null);
});

test.each(['targeted', 'scan'])('releases a synced task folder that conflicts with memory on %s load', async mode => {
  const project = await projects.create({ name: 'Launch', instructions: '', memoryPath: 'Research/Task.md' });
  const before = await vault.read(project.memoryPath);
  const owner = await repository.create({ chatRole: 'orchestrator', projectId: project.id });
  const worker = await repository.create({
    chatRole: 'worker', origin: { kind: 'session-tool', conversationId: owner.id },
  });
  // Older experimental drafts could persist the active note. Keep the raw record intact when correcting the folder.
  await store.saveMetadata({ ...await readMetadata(owner.id), linkedContentPath: 'Related', taskFolderPath: 'research' });
  const conflict = vi.fn();
  const reopened = createRepository({}, conflict);
  const loader = createLoader(reopened);
  try {
    if (mode === 'scan') await loader.ensureAllLoaded();
    else await loader.ensureLoaded([worker.id]);
    for (const id of [owner.id, worker.id]) {
      expect(reopened.getSummary(id)?.projectId).toBe(project.id);
      expect(reopened.getSummary(id)?.chatMembership?.taskFolderPath).toBeUndefined();
    }
    expect(conflict).toHaveBeenCalledExactlyOnceWith(project.memoryPath);
    expect(reopened.getMetadataSync(owner.id)!.linkedContentPath).toBeUndefined();
    expect(reopened.list().find(row => row.id === owner.id)!.linkedContentPath).toBeUndefined();
    const saved = await readMetadata(owner.id);
    expect(saved.linkedContentPath).toBe('Related');
    expect(saved).not.toHaveProperty('taskFolderPath');
    expect(await vault.read(project.memoryPath)).toBe(before);
  } finally {
    await loader.dispose();
  }
});

test.each(['live', 'before loading'])('a conflicting folder rename %s leaves the project memory path to its project', async timing => {
  const project = await projects.create({ name: 'Launch', instructions: '', memoryPath: 'Research/Task.md' });
  await vault.app.vault.adapter.rename('Research', 'Archive');
  await vault.mkdir('Draft');
  const root = await repository.create({ chatRole: 'orchestrator' });
  const ordinary = await repository.create({ linkedContentPath: 'Draft' });
  await repository.updateChatContext(root.id, { taskFolderPath: 'Draft' });
  const worker = await repository.create({
    chatRole: 'worker', origin: { kind: 'session-tool', conversationId: root.id },
  });
  const target = timing === 'live' ? repository : createRepository();
  await vault.app.vault.adapter.rename('Draft', 'Research');
  await target.rewriteLinkedContentPaths('Draft', 'Research', { includeDescendants: true });
  if (timing === 'before loading') await adoptStored(target);
  expect(target.getSummary(root.id)?.chatMembership?.taskFolderPath).toBeUndefined();
  expect(target.getSummary(worker.id)?.chatMembership?.taskFolderPath).toBeUndefined();
  expect(await readMetadata(ordinary.id)).toMatchObject({ linkedContentPath: 'Research' });
  expect(await readMetadata(root.id)).not.toHaveProperty('taskFolderPath');
  expect(await vault.exists(project.memoryPath)).toBe(false);
  await projects.recreateMemory(project.id);
  expect(await vault.read(project.memoryPath)).toContain('# Launch');
  await expect(target.updateChatContext(root.id, { taskFolderPath: 'research' })).rejects.toThrow(/project memory/i);
  await target.updateChatContext(root.id, { taskFolderPath: 'Next' });
  expect(target.getSummary(worker.id)?.chatMembership?.taskFolderPath).toBe('Next');
});

test('an orchestrator title stays editable by the agent after reload until a user takes over', async () => {
  const { id } = await repository.create({ chatRole: 'orchestrator' });
  await repository.updateChatContext(id, { title: 'Research' });
  const reopened = createRepository();
  await adoptStored(reopened);
  await reopened.rename(id, 'First message', 'fallback');
  expect(reopened.getSummary(id)).toMatchObject({ title: 'Research', titleGenerationStatus: 'agent' });
  await reopened.updateChatContext(id, { title: 'Revised research' });
  await reopened.rename(id, 'My research');
  await expect(reopened.updateChatContext(id, { title: 'Suggested' })).rejects.toThrow(/user/i);
  expect(reopened.getSummary(id)).toMatchObject({ title: 'My research', titleGenerationStatus: 'manual' });
});

test('preserves user-chosen chat names against pending title generation and agent renames after reload', async () => {
  const { id } = await repository.create({ chatRole: 'orchestrator' });
  await repository.update(id, { titleGenerationStatus: 'pending' });
  const originalTitle = repository.getSummary(id)!.title;
  await repository.rename(id, 'My itinerary');
  await repository.completeTitleGeneration(id, originalTitle, 'Automatic');
  const reopened = createRepository();
  await adoptStored(reopened);
  await expect(reopened.updateChatContext(id, { title: 'Suggested' })).rejects.toThrow(/user/i);
  expect(reopened.getSummary(id)?.title).toBe('My itinerary');
});

test('preserves the creation profile across ordinary saves and startup without needing a live record', async () => {
  const { id } = await repository.create({ profileId: 'writer' });
  await repository.update(id, { title: 'Edited' });
  expect((await readMetadata(id)).profileId).toBe('writer');
  const reopened = createRepository();
  await adoptStored(reopened);
  expect(reopened.getSummary(id)?.profileId).toBe('writer');
  expect(reopened.list().find(item => item.id === id)?.profileId).toBe('writer');
});

test('a project move from any member follows the orchestrator across reload without touching the notes', async () => {
  const first = await projects.create({ name: 'Launch', instructions: '', memoryPath: 'First.md' });
  const second = await projects.create({ name: 'Research', instructions: '', memoryPath: 'Second.md' });
  const root = await repository.create({ chatRole: 'orchestrator' });
  await repository.updateChatContext(root.id, { taskFolderPath: 'Application' });
  const delegate = (conversationId: string) => repository.create({
    chatRole: 'worker', origin: { kind: 'session-tool', conversationId },
  });
  const child = await delegate(root.id);
  const nested = await delegate(child.id);
  const taskPath = 'Application/Task.md';
  await vault.write(taskPath, 'Local progress.');
  const notes = [first.memoryPath, second.memoryPath, taskPath];
  const before = await Promise.all(notes.map(file => vault.read(file)));
  await repository.setPlacement(nested.id, { isPinned: true });
  await repository.setPlacement(root.id, { projectId: first.id });
  expect(repository.getMetadataSync(nested.id)).toMatchObject({ projectId: first.id, isPinned: true });
  expect((await repository.loadHistory(child.id))?.projectId).toBe(first.id);
  expect(await repository.archiveIf(nested.id, session => !session.projectId)).toBe(false);
  await expect(repository.setPlacement(nested.id, { projectId: 'missing', isPinned: false })).rejects.toThrow('Unknown project');
  expect(repository.getSummary(nested.id)).toMatchObject({ projectId: first.id, isPinned: true });
  await repository.setPlacement(nested.id, { projectId: second.id, isPinned: false });
  expect((await readMetadata(root.id)).projectId).toBe(second.id);
  expect(repository.getSummary(nested.id)?.isPinned).toBe(false);
  expect(repository.getSummary(root.id)?.isPinned).toBeUndefined();
  expect((await readMetadata(nested.id)).projectId).toBeUndefined();
  const reopened = createRepository();
  await adoptStored(reopened);
  expect(reopened.list().map(member => member.projectId)).toEqual([second.id, second.id, second.id]);
  await reopened.setPlacement(child.id, { projectId: null });
  for (const member of [root, child, nested]) {
    expect(reopened.getSummary(member.id)?.projectId).toBeUndefined();
    expect(reopened.getSummary(member.id)?.chatMembership?.taskFolderPath).toBe('Application');
  }
  expect((await readMetadata(root.id)).projectId).toBeUndefined();
  expect(await Promise.all(notes.map(file => vault.read(file)))).toEqual(before);
});

test.each(['fork', 'session-tool'] as const)('restoring a %s worker after deleting its parent still resolves its owner before the scan', async kind => {
  const project = await projects.create({ name: 'Launch', instructions: '', memoryPath: 'Launch.md' });
  const root = await repository.create({ chatRole: 'orchestrator', projectId: project.id });
  await repository.updateChatContext(root.id, { taskFolderPath: 'Event' });
  const worker = await repository.create({
    chatRole: 'worker', origin: { kind: 'session-tool', conversationId: root.id },
  });
  const nested = await repository.create({
    chatRole: 'worker', origin: { kind, conversationId: worker.id },
  });
  await repository.delete(worker.id);
  expect(repository.getSummary(nested.id)).toMatchObject({
    projectId: project.id, chatMembership: { orchestratorId: root.id, taskFolderPath: 'Event' },
  });
  expect(await readMetadata(nested.id)).toMatchObject({
    orchestratorId: root.id, origin: { kind, conversationId: worker.id },
  });
  const other = await repository.create({ projectId: project.id });
  const reopened = createRepository();
  const loader = createLoader(reopened);
  try {
    const load = vi.spyOn(store.metadataReader, 'load');
    await loader.ensureLoaded([nested.id]);
    expect(reopened.getSummary(nested.id)).toMatchObject({
      projectId: project.id, chatMembership: { orchestratorId: root.id, taskFolderPath: 'Event' },
    });
    expect(load).not.toHaveBeenCalledWith(worker.id);
    expect(reopened.getSummary(other.id)).toBeNull();
    await reopened.setPlacement(nested.id, { projectId: null });
    expect(reopened.getSummary(root.id)?.projectId).toBeUndefined();
  } finally {
    await loader.dispose();
  }
});

test('a pending orchestrator deletion keeps its task path reserved through rollback', async () => {
  const owner = await repository.create({ chatRole: 'orchestrator' });
  await vault.mkdir('Research');
  await repository.updateChatContext(owner.id, { taskFolderPath: 'Research' });
  const claim = () => projects.create({ name: 'Launch', instructions: '', memoryPath: 'Research/Task.md' });
  const started = deferred<void>();
  const removal = deferred<void>();
  vi.spyOn(store, 'deleteCurrentMetadata').mockImplementationOnce(() => {
    started.resolve();
    return removal.promise;
  });
  const deleting = repository.delete(owner.id);
  await started.promise;
  try {
    await expect(claim()).rejects.toThrow(/project memory/i);
  } finally {
    removal.reject(new Error('Delete failed'));
    await expect(deleting).rejects.toThrow('Delete failed');
  }
  await expect(claim()).rejects.toThrow(/project memory/i);
  expect(await vault.exists('Research/Task.md')).toBe(false);
  await repository.delete(owner.id);
  await expect(claim()).resolves.toMatchObject({ memoryPath: 'Research/Task.md' });
});

test('persists a folder rename queued behind a title write when deletion then fails', async () => {
  const owner = await repository.create({ chatRole: 'orchestrator' });
  const other = await repository.create({ chatRole: 'orchestrator' });
  for (const { id } of [owner, other]) await repository.updateChatContext(id, { taskFolderPath: 'Event' });

  const titleStarted = deferred<void>();
  const release = deferred<void>();
  const renameStarted = deferred<void>();
  const save = store.saveMetadata.bind(store);
  vi.spyOn(store, 'saveMetadata').mockImplementation(async (metadata, target) => {
    if (metadata.id === owner.id && metadata.taskFolderPath === 'Event') {
      titleStarted.resolve();
      await release.promise;
    }
    if (metadata.id === other.id && metadata.taskFolderPath === 'Field') renameStarted.resolve();
    await save(metadata, target);
  });
  vi.spyOn(store, 'deleteCurrentMetadata').mockRejectedValueOnce(new Error('Delete failed'));
  const title = repository.rename(owner.id, 'Planning');
  await titleStarted.promise;
  const rename = repository.rewriteLinkedContentPaths('Event', 'Field', { includeDescendants: true });
  // Both path saves have been queued when the other chat reaches storage.
  await renameStarted.promise;
  const deleting = repository.delete(owner.id);
  release.resolve();
  await Promise.all([title, rename, expect(deleting).rejects.toThrow('Delete failed')]);
  expect(await readMetadata(owner.id)).toMatchObject({ title: 'Planning', taskFolderPath: 'Field' });
});

test('only a committed orchestrator deletion ends membership and surviving chats can be moved independently', async () => {
  const project = await projects.create({ name: 'Launch', instructions: '', memoryPath: 'Launch.md' });
  const owner = await repository.create({ chatRole: 'orchestrator', projectId: project.id });
  await repository.updateChatContext(owner.id, { taskFolderPath: 'Event' });
  const origin = { kind: 'session-tool', conversationId: owner.id } as const;
  const { id } = await repository.create({ chatRole: 'worker', origin });
  await repository.setPlacement(id, { isPinned: true });
  await repository.setArchived(owner.id, true);
  const inherited = { projectId: project.id, chatMembership: { role: 'worker', taskFolderPath: 'Event' } };
  expect(repository.getSummary(id)).toMatchObject(inherited);

  const started = deferred<void>();
  const removal = deferred<void>();
  vi.spyOn(store, 'deleteCurrentMetadata').mockImplementationOnce(() => {
    started.resolve();
    return removal.promise;
  });
  const deleting = repository.delete(owner.id);
  await started.promise;
  const whileDeleting = repository.getSummary(id);
  await repository.rewriteLinkedContentPaths('Event', 'Field', { includeDescendants: true });
  removal.reject(new Error('Delete failed'));
  await expect(deleting).rejects.toThrow('Delete failed');
  expect(whileDeleting).toMatchObject(inherited);
  expect(repository.getSummary(id)?.chatMembership?.taskFolderPath).toBe('Field');
  expect((await readMetadata(owner.id)).taskFolderPath).toBe('Field');

  await repository.delete(owner.id);
  expect(repository.getSummary(id)).toMatchObject({ isPinned: true });
  for (const current of [repository.getSummary(id), repository.getMetadataSync(id), repository.list()[0]]) {
    expect(current?.chatMembership).toBeUndefined();
    expect(current?.projectId).toBeUndefined();
  }
  await repository.setPlacement(id, { projectId: null, isPinned: false });
  await repository.setPlacement(id, { projectId: project.id });
  const reopened = createRepository();
  const loader = createLoader(reopened);
  try {
    await loader.ensureLoaded([id]);
    expect(reopened.getSummary(id)?.chatMembership).toBeUndefined();
    const exists = vi.spyOn(vault.app.vault.adapter, 'exists').mockImplementation(file =>
      file === `${devicePath}/${owner.id}.meta.json` ? Promise.reject(new Error('Vault unavailable')) : vault.exists(file));
    await loader.ensureLoaded([id]);
    expect(exists).not.toHaveBeenCalledWith(`${devicePath}/${owner.id}.meta.json`);
    // A direct lookup can check for a newly synced file. A read failure cannot reverse a confirmed deletion.
    await loader.ensureLoaded([owner.id]);
    expect(exists).toHaveBeenCalledWith(`${devicePath}/${owner.id}.meta.json`);
    expect(reopened.getSummary(id)?.projectId).toBe(project.id);
  } finally {
    await loader.dispose();
  }
  expect(reopened.getMetadataSync(id)).toMatchObject({ origin, projectId: project.id, isPinned: false });
  expect(reopened.getSummary(id)?.chatMembership?.role).toBeUndefined();
});

test('a targeted worker load keeps membership pending from publication until the owner read finishes', async () => {
  const project = await projects.create({ name: 'Launch', instructions: '', memoryPath: 'Launch.md' });
  const root = await repository.create({ chatRole: 'orchestrator', projectId: project.id });
  await repository.updateChatContext(root.id, { taskFolderPath: 'Event' });
  const worker = await repository.create({
    chatRole: 'worker', origin: { kind: 'session-tool', conversationId: root.id },
  });
  const reopened = createRepository();
  const loader = createLoader(reopened);
  const reading = deferred();
  const release = deferred();
  vi.spyOn(vault.app.vault.adapter, 'read').mockImplementation(async file => {
    if (file === `${devicePath}/${root.id}.meta.json`) {
      reading.resolve();
      await release.promise;
    }
    return vault.read(file);
  });
  const opening = loader.ensureLoaded([worker.id]);
  try {
    await reading.promise;
    for (const view of [reopened.getSummary(worker.id), reopened.getMetadataSync(worker.id), reopened.list()[0]]) {
      expect(view).toMatchObject({ chatMembership: { role: 'worker', phase: 'pending' } });
    }
    await expect(reopened.setPlacement(worker.id, { projectId: null })).rejects.toThrow(/orchestrator/i);
    await reopened.setPlacement(worker.id, { isPinned: true });
    expect(await readMetadata(worker.id)).toMatchObject({
      isPinned: true, collaborationRole: 'worker', orchestratorId: root.id,
    });
  } finally {
    release.resolve();
    await opening;
    await loader.dispose();
  }
  expect(reopened.getSummary(worker.id)).toMatchObject({
    projectId: project.id, isPinned: true, chatMembership: { phase: 'ready', orchestratorId: root.id, taskFolderPath: 'Event' },
  });
  await reopened.update(worker.id, { messages: [] });
  const saved = await readMetadata(worker.id);
  expect(saved).toMatchObject({ collaborationRole: 'worker', orchestratorId: root.id });
  for (const inherited of ['projectId', 'taskFolderPath', 'chatMembership', 'chatRole']) expect(saved).not.toHaveProperty(inherited);
});

test.each([
  { mode: 'targeted restore', load: (loader: SessionMetadataLoader, ids: string[]) => loader.ensureLoaded(ids) },
  { mode: 'startup scan', load: (loader: SessionMetadataLoader) => expect(loader.ensureAllLoaded()).rejects.toThrow('could not be fully loaded') },
].flatMap(testCase => ['read error', 'invalid JSON'].map(failure => ({ ...testCase, failure }))))(
  'an owner with $failure during $mode keeps its worker attached and other chats available', async ({ load, failure }) => {
    const project = await projects.create({ name: 'Launch', instructions: '', memoryPath: 'Launch.md' });
    const root = await repository.create({ chatRole: 'orchestrator', projectId: project.id });
    await repository.updateChatContext(root.id, { taskFolderPath: 'Work' });
    const worker = await repository.create({
      chatRole: 'worker', origin: { kind: 'session-tool', conversationId: root.id },
    });
    const other = await repository.create();
    const reopened = createRepository();
    const reader = vi.spyOn(vault.app.vault.adapter, 'read').mockImplementation(async file => {
      if (file !== `${devicePath}/${root.id}.meta.json`) return vault.read(file);
      if (failure === 'invalid JSON') return '{"id":';
      throw new Error('Cannot read owner');
    });
    const loader = createLoader(reopened);
    try {
      await load(loader, [worker.id, other.id]);
      expect(reopened.getSummary(other.id)?.id).toBe(other.id);
      expect(reopened.getSummary(worker.id)?.chatMembership?.role).toBe('worker');
      await expect(reopened.setPlacement(worker.id, { projectId: null })).rejects.toThrow(/orchestrator/i);
      await expect(reopened.create({
        chatRole: 'worker', origin: { kind: 'fork', conversationId: worker.id },
      })).rejects.toThrow(/orchestrator/i);
      await reopened.rename(worker.id, 'Still connected');
      reader.mockRestore();
      await loader.ensureLoaded([worker.id]);
      expect(reopened.getSummary(worker.id)).toMatchObject({ projectId: project.id, chatMembership: { taskFolderPath: 'Work' }, title: 'Still connected' });
      expect((await readMetadata(worker.id)).orchestratorId).toBe(root.id);
    } finally {
      await loader.dispose();
    }
  },
);

test.each([
  { outcome: 'restored', target: 'worker', expected: 'Event' },
  { outcome: 'restored', target: 'owner', expected: 'Event' },
  { outcome: 'adopted before migration fails', target: 'worker', expected: 'Event' },
  { outcome: 'adopted before migration fails', target: 'owner', expected: 'Event' },
  { outcome: 'adopted before migration fails', target: 'scan', expected: 'Event' },
  { outcome: 'removed', target: 'worker', expected: 'ordinary' },
  { outcome: 'removed', target: 'scan', expected: 'ordinary' },
])('publishes a pending worker’s effective context when its owner is $outcome on retry ($target)', async ({ outcome, target, expected }) => {
  const owner = await repository.create({ chatRole: 'orchestrator' });
  await repository.updateChatContext(owner.id, { taskFolderPath: 'Event' });
  const worker = await repository.create({ chatRole: 'worker', origin: { kind: 'session-tool', conversationId: owner.id } });
  const path = `${devicePath}/${owner.id}.meta.json`;
  const original = await vault.read(path);
  await vault.write(path, '{"id":');
  const reopened = createRepository();
  const published: string[] = [];
  const loader = createLoader(reopened, () => {
    const membership = reopened.getSummary(worker.id)?.chatMembership;
    published.push(membership?.taskFolderPath ?? membership?.phase ?? 'ordinary');
  });
  try {
    await expect(loader.ensureAllLoaded()).rejects.toThrow('could not be fully loaded');
    expect(published).toEqual(['pending']);
    if (outcome === 'adopted before migration fails') {
      await vault.write(path, JSON.stringify({ ...JSON.parse(original), externalContextPaths: [] }));
      vi.spyOn(store, 'saveMetadata').mockRejectedValueOnce(new Error('Cannot rewrite legacy metadata'));
    } else if (outcome === 'restored') await vault.write(path, original);
    else await store.deleteCurrentMetadata(owner.id);
    const retry = target === 'scan' ? loader.ensureAllLoaded() : loader.ensureLoaded([target === 'owner' ? owner.id : worker.id]);
    const failure = target !== 'worker' && outcome === 'adopted before migration fails'
      ? 'Cannot rewrite legacy metadata' : undefined;
    await expect(retry.catch((error: Error) => error.message)).resolves.toBe(failure);
    await loader.ensureLoaded([worker.id]);
    expect(published).toEqual(['pending', expected]);
  } finally {
    await loader.dispose();
  }
});

test('a failed owner normalization leaves the worker pending without blocking unrelated restores', async () => {
  const selectedModel = 'claude-sonnet-4-5';
  const reopened = createRepository({ providerConfigs: { claude: claudeCatalogFixture([selectedModel]) } });
  const owner = await repository.create({ chatRole: 'orchestrator' });
  const worker = await repository.create({ chatRole: 'worker', origin: { kind: 'session-tool', conversationId: owner.id } });
  const healthy = await repository.create({ chatRole: 'orchestrator' });
  const other = await repository.create({ chatRole: 'worker', origin: { kind: 'session-tool', conversationId: healthy.id } });
  await store.saveMetadata({ ...await readMetadata(owner.id), selectedModel });
  const save = store.saveMetadata.bind(store);
  const write = vi.spyOn(store, 'saveMetadata').mockImplementation(async (metadata, target) => {
    if (metadata.id === owner.id) throw new Error('Cannot persist normalized owner');
    await save(metadata, target);
  });
  const loader = createLoader(reopened);
  try {
    await loader.ensureLoaded([worker.id, other.id]);
    expect(reopened.getSummary(other.id)?.chatMembership).toMatchObject({ phase: 'ready', orchestratorId: healthy.id });
    expect(reopened.getSummary(worker.id)?.chatMembership).toEqual({ phase: 'pending', role: 'worker' });
    expect((await readMetadata(owner.id)).selectedModel).toBe(selectedModel);
    write.mockRestore();
    await loader.ensureLoaded([worker.id]);
    expect(reopened.getSummary(worker.id)?.chatMembership).toMatchObject({ phase: 'ready', orchestratorId: owner.id });
    expect((await readMetadata(owner.id)).selectedModel).toBe(`claude-code/${selectedModel}`);
  } finally {
    await loader.dispose();
  }
});

test('an owner withheld for model normalization stays unresolved if revalidation cannot read it', async () => {
  const selectedModel = 'claude-sonnet-4-5';
  const reopened = createRepository({ providerConfigs: { claude: claudeCatalogFixture([selectedModel]) } });
  const owner = await repository.create({ chatRole: 'orchestrator' });
  await repository.updateChatContext(owner.id, { taskFolderPath: 'Event' });
  const worker = await repository.create({
    chatRole: 'worker', origin: { kind: 'session-tool', conversationId: owner.id },
  });
  const path = `${devicePath}/${owner.id}.meta.json`;
  const original = { ...await readMetadata(owner.id), selectedModel };
  await vault.write(path, JSON.stringify(original));
  let firstRead = true;
  let withheldDuringRevalidation = false;
  const reader = vi.spyOn(vault.app.vault.adapter, 'read').mockImplementation(async file => {
    if (file !== path) return vault.read(file);
    if (!firstRead) {
      withheldDuringRevalidation = reopened.getSummary(owner.id) === null;
      throw new Error('Owner unavailable during revalidation');
    }
    firstRead = false;
    const contents = await vault.read(path);
    // A different file size makes revalidation read the file again even on a coarse filesystem clock.
    await vault.write(path, JSON.stringify({ ...original, title: original.title + ' (synced)' }));
    return contents;
  });
  const loader = createLoader(reopened);
  try {
    await expect(loader.ensureAllLoaded()).rejects.toThrow('could not be fully loaded');
    expect(withheldDuringRevalidation).toBe(true);
    expect(reopened.getSummary(worker.id)?.chatMembership?.role).toBe('worker');
    await expect(reopened.setPlacement(worker.id, { projectId: null })).rejects.toThrow(/orchestrator/i);
    reader.mockRestore();
    await loader.ensureAllLoaded();
    expect(reopened.getSummary(worker.id)).toMatchObject({ chatMembership: { orchestratorId: owner.id, taskFolderPath: 'Event' } });
    expect(reopened.getSummary(owner.id)?.selectedModel).toBe(`claude-code/${selectedModel}`);
  } finally {
    await loader.dispose();
  }
});

test('persists live project membership across create, join, move and leave', async () => {
  const first = await projects.create({ name: 'First', instructions: '', memoryPath: 'First.md' });
  const second = await projects.create({ name: 'Second', instructions: '', memoryPath: 'Second.md' });
  const member = await repository.create({ projectId: first.id });
  const stray = await repository.create({ projectId: 'project-deleted' });
  expect(repository.getMetadataSync(member.id)!.projectId).toBe(first.id);
  expect((await readMetadata(member.id)).projectId).toBe(first.id);
  expect(repository.getMetadataSync(stray.id)).not.toHaveProperty('projectId');
  expect((await readMetadata(stray.id)).projectId).toBeUndefined();
  for (const projectId of [first.id, second.id, null]) {
    await repository.setPlacement(stray.id, { projectId });
    expect((await readMetadata(stray.id)).projectId).toBe(projectId ?? undefined);
    expect(repository.list().find(({ id }) => id === stray.id)!.projectId).toBe(projectId ?? undefined);
    expect(repository.getMetadataSync(stray.id)!.projectId).toBe(projectId ?? undefined);
  }
});

test('commits placement atomically, preserves omitted fields and rejects invalid projects before writing', async () => {
  const first = await projects.create({ name: 'First', instructions: '', memoryPath: 'First.md' });
  const second = await projects.create({ name: 'Second', instructions: '', memoryPath: 'Second.md' });
  const { id } = await repository.create({ projectId: first.id });
  await repository.setPlacement(id, { isPinned: true });
  const write = vi.spyOn(vault.files, 'write');
  await expect(repository.setPlacement(id, { projectId: 'project-deleted', isPinned: false })).rejects.toThrow('Unknown project: project-deleted');
  expect(repository.getMetadataSync(id)).toMatchObject({ projectId: first.id, isPinned: true });
  expect(await readMetadata(id)).toMatchObject({ projectId: first.id, isPinned: true });
  expect(write).not.toHaveBeenCalled();
  await repository.setPlacement(id, { projectId: second.id });
  expect(repository.getMetadataSync(id)).toMatchObject({ projectId: second.id, isPinned: true });
  await repository.setPlacement(id, { isPinned: false });
  expect(repository.getMetadataSync(id)).toMatchObject({ projectId: second.id, isPinned: false });
  await repository.setPlacement(id, { isPinned: true });
  write.mockClear();
  await repository.setPlacement(id, { projectId: first.id, isPinned: false });
  expect(write).toHaveBeenCalledTimes(1);
  expect(await readMetadata(id)).toMatchObject({ projectId: first.id, isPinned: false });
  expect(repository.list().find(conversation => conversation.id === id)).toMatchObject({ projectId: first.id, isPinned: false });
  write.mockClear();
  await repository.setPlacement(id, { projectId: first.id, isPinned: false });
  await repository.setPlacement(id, {});
  expect(write).not.toHaveBeenCalled();
});

test('a session save keeps neither a copy nor a reference of its transcript', async () => {
  const id = await loadClaudeSession('open-session');
  // The session owns its messages; a deep copy of this transcript would throw.
  const messages = [{
    id: 'live-assistant', role: 'assistant', content: 'Live answer', timestamp: testDate().getTime(),
    toolCalls: [{
      id: 'task-1', name: 'Agent', input: { description: 'Helper' }, status: 'completed',
      subagent: { id: 'task-1', description: 'Helper', status: 'completed', result: 'Helper finished', isExpanded: false, toolCalls: [] },
    }],
    sessionOnly: () => undefined,
  }] as unknown as ChatMessage[];

  await repository.update(id, { messages });

  // No native history exists, so any history served would be one the repository kept.
  await expect(repository.loadHistory(id)).resolves.toMatchObject({ messages: [] });
  expect(await readMetadata(id)).toMatchObject({
    providerState: { subagentData: { 'task-1': { id: 'task-1', status: 'completed', result: 'Helper finished' } } },
  });
});

test('a complete history read keeps stored subagent results the replayed branch does not show', async () => {
  const configDir = vault.resolve('claude-home');
  const sessionDir = path.join(getSDKProjectsPath({ environment: { CLAUDE_CONFIG_DIR: configDir } }), encodeVaultPathForSDK(vault.root));
  await fs.mkdir(sessionDir, { recursive: true });
  await fs.writeFile(path.join(sessionDir, 'branch-session.jsonl'), [
    { type: 'user', uuid: 'native-user', timestamp: testTime(), message: { content: 'Continue on this branch' } },
    { type: 'assistant', uuid: 'native-assistant', parentUuid: 'native-user', timestamp: testTime({ seconds: 1 }),
      message: { model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'Branch answer' }] } },
  ].map(entry => JSON.stringify(entry)).join('\n'));
  repository = createRepository({ providerConfigs: { claude: { environmentVariables: `CLAUDE_CONFIG_DIR=${configDir}` } } });
  const id = await loadClaudeSession('branch-session');
  // A failed background task recorded on another branch: only stored state remembers its outcome.
  const failed = { id: 'task-other-branch', mode: 'async', agentId: 'agent-other', status: 'error', asyncStatus: 'error', result: 'Agent failed: quota' };
  await repository.update(id, { providerState: { subagentData: { [failed.id]: failed } } });

  await expect(repository.loadHistory(id)).resolves.toMatchObject({ messages: expect.arrayContaining([expect.objectContaining({ content: 'Branch answer' })]) });
  await repository.rename(id, 'Renamed');

  expect(await readMetadata(id)).toMatchObject({ providerState: { subagentData: { [failed.id]: failed } } });
});

test('preserves subagent history through pending-write release veto, eviction, rename and native replay', async () => {
  const configDir = vault.resolve('claude-home');
  const sessionDir = path.join(getSDKProjectsPath({ environment: { CLAUDE_CONFIG_DIR: configDir } }), encodeVaultPathForSDK(vault.root));
  await fs.mkdir(sessionDir, { recursive: true });
  await fs.writeFile(path.join(sessionDir, 'eviction-session.jsonl'), [
    { type: 'user', uuid: 'native-user', timestamp: testTime(), message: { content: 'Delegate a task' } },
    { type: 'assistant', uuid: 'native-assistant', parentUuid: 'native-user', timestamp: testTime({ seconds: 1 }),
      message: { model: 'claude-sonnet-4-6', content: [
        { type: 'text', text: 'Native parent answer' },
        { type: 'tool_use', id: 'task-1', name: 'Agent', input: { description: 'Helper', prompt: 'Investigate' } },
      ] } },
  ].map(entry => JSON.stringify(entry)).join('\n'));
  repository = createRepository({ providerConfigs: { claude: { environmentVariables: `CLAUDE_CONFIG_DIR=${configDir}` } } });
  const id = await loadClaudeSession('eviction-session');
  await repository.update(id, { messages: [{
    id: 'live-assistant', role: 'assistant', content: 'Live parent answer', timestamp: testDate().getTime(),
    toolCalls: [{
      id: 'task-1', name: 'Agent', input: { description: 'Helper' }, status: 'completed',
      subagent: {
        id: 'task-1', description: 'Helper', status: 'completed', result: 'Helper finished',
        isExpanded: false, toolCalls: [],
      },
    }],
  }] });
  const persistedSubagent = { 'task-1': { id: 'task-1', status: 'completed', result: 'Helper finished' } };
  expect(await readMetadata(id)).toMatchObject({ providerState: { subagentData: persistedSubagent } });
  // Execution snapshots merge their own keys into provider state without dropping transcript-derived state.
  repository.registerExecutionBinding(id, 'binding-1', 1);
  await expect(repository.persistExecutionSnapshot(id, 'binding-1', 1, {
    providerId: 'claude', revision: 1, status: 'idle', providerState: { snapshotMarker: 'kept' },
  })).resolves.toBe(true);
  expect(await readMetadata(id)).toMatchObject({
    sessionId: 'eviction-session', providerState: { snapshotMarker: 'kept', subagentData: persistedSubagent },
  });

  let entered!: () => void;
  const writeEntered = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const writeReleased = new Promise<void>(resolve => { release = resolve; });
  let writeCompleted = false;
  const writeFile = fs.writeFile;
  const gatedWrite: typeof fs.writeFile = async (file, data, options) => {
    const target = String(file);
    const isMetadataWrite = path.dirname(target) === vault.resolve(devicePath)
      && /^\.claudian-.*\.tmp$/.test(path.basename(target));
    if (isMetadataWrite) {
      entered();
      await writeReleased;
    }
    await writeFile(file, data, options);
    if (isMetadataWrite) writeCompleted = true;
  };
  const write = vi.spyOn(fs, 'writeFile').mockImplementation(gatedWrite);
  const pending: Promise<unknown>[] = [];
  try {
    const saving = repository.rename(id, 'Saved title');
    pending.push(saving);
    await writeEntered;
    let mayRelease = true;
    const completionAtRelease: boolean[] = [];
    const evicting = repository.releaseHistory(id, () => {
      completionAtRelease.push(writeCompleted);
      return mayRelease;
    });
    pending.push(evicting);
    mayRelease = false;
    release();
    await saving;
    await expect(evicting).resolves.toBe(false);
    expect(completionAtRelease).toEqual([true]);
    expect(await readMetadata(id)).toMatchObject({
      title: 'Saved title', providerState: { subagentData: persistedSubagent },
    });

    mayRelease = true;
    await expect(repository.releaseHistory(id, () => mayRelease)).resolves.toBe(true);
    await repository.rename(id, 'After eviction');
    expect(await readMetadata(id)).toMatchObject({
      id, sessionId: 'eviction-session', title: 'After eviction',
      providerState: { subagentData: { 'task-1': { id: 'task-1', status: 'completed', result: 'Helper finished' } } },
    });
    const replayed = await repository.loadHistory(id);
    expect(replayed).toMatchObject({ sessionId: 'eviction-session', title: 'After eviction' });
    const assistant = replayed?.messages.find(message => message.role === 'assistant');
    expect(assistant?.content).toBe('Native parent answer');
    expect(assistant?.toolCalls?.find(tool => tool.id === 'task-1')?.subagent)
      .toMatchObject({ id: 'task-1', status: 'completed', result: 'Helper finished' });
  } finally {
    release();
    await Promise.allSettled(pending);
    write.mockRestore();
  }
});

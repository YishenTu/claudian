import '@/providers';

import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { clearWriteFaults, failWritesUnder } from '@test/helpers/core/fsWriteFaults';
import { testDate, testTime } from '@test/helpers/testClock';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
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
let projects: ProjectService;
let repository: ConversationRepository;

function createRepository(settings: Record<string, unknown> = {}): ConversationRepository {
  return new ConversationRepository({
    providers: ProviderRegistry,
    providerSettings: ProviderSettingsCoordinator,
    getSettings: () => settings,
    getVaultPath: () => vault.root,
    persistence: store,
    onConversationDeleted: async () => undefined,
    projects,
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
  projects = new ProjectService([], { store: new ProjectStore(vault.files), memory: vault.files });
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

test('preserves the creation profile across ordinary saves and startup without needing a live record', async () => {
  const { id } = await repository.create({ profileId: 'writer' });
  await repository.update(id, { title: 'Edited' });
  expect((await readMetadata(id)).profileId).toBe('writer');
  const reopened = createRepository();
  await adoptStored(reopened);
  expect(reopened.getSummary(id)?.profileId).toBe('writer');
  expect(reopened.list().find(item => item.id === id)?.profileId).toBe('writer');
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

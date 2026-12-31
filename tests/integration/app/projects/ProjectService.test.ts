// @test-ci {"native":true}
/** @vitest-environment jsdom */
const actualModule0 = await vi.importActual<typeof fs>('node:fs/promises');
const actualModule1 = await vi.importActual<typeof fs>('node:fs/promises');
import '@/providers';

import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { deferred } from '@test/helpers/async';
import { createFixture as createDraftFixture } from '@test/helpers/ChatInputHarness';
import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { DEFAULT_CLAUDIAN_SETTINGS } from '@test/helpers/defaultSettings';
import { testDate } from '@test/helpers/testClock';
import { Notice } from 'obsidian';
import type { Mock } from 'vitest';

import type { ConversationRecord } from '@/app/conversations/ConversationRecordFence';
import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import { ConversationService } from '@/app/conversations/ConversationService';
import { SessionMetadataLoader } from '@/app/conversations/SessionMetadataLoader';
import { ProjectService } from '@/app/projects/ProjectService';
import { ProjectStore } from '@/app/projects/ProjectStore';
import { SessionStorage } from '@/app/storage/SessionStorage';
import { PROJECTS_PATH } from '@/core/bootstrap/storagePaths';
import { defaultProjectMemoryPath, projectMemoryFolderOf } from '@/core/path/ProjectMemoryPath';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import {
  type Conversation,
  ProjectMemoryConflictError,
  ProjectMemoryPathInvalidError,
  ProjectMemoryPathTakenError,
  type SessionMetadata,
} from '@/core/types';
import { ConversationLifecycle } from '@/features/chat/conversation/ConversationLifecycle';


vi.mock('node:fs/promises', async () => {
  const actual = (await vi.importActual<typeof fs>('node:fs/promises'));
  return { ...actual, chmod: vi.fn(actual.chmod), link: vi.fn(actual.link), rename: vi.fn(actual.rename), writeFile: vi.fn(actual.writeFile) };
});
const actualFs = actualModule0;

const vaults: DesktopVault[] = [];
const metadataLoaders: SessionMetadataLoader[] = [];
afterEach(async () => {
  await Promise.all(metadataLoaders.splice(0).map(loader => loader.dispose()));
  allowWrites();
  vi.mocked(fs.chmod).mockReset().mockImplementation(actualFs.chmod);
  vi.mocked(fs.rename).mockClear();
  await Promise.all(vaults.splice(0).map(vault => vault.dispose()));
});

async function createVault(): Promise<DesktopVault> {
  const vault = await DesktopVault.create();
  vaults.push(vault);
  return vault;
}

/** Fails every file write into a vault folder until `allowWrites`. */
function failWritesInto(vault: DesktopVault, folder: string): void {
  vi.mocked(fs.writeFile).mockImplementation(async (file, data, options) => {
    if (path.dirname(String(file)) === vault.resolve(folder)) throw new Error('disk full');
    return actualFs.writeFile(file, data, options);
  });
}

function allowWrites(): void {
  vi.mocked(fs.writeFile).mockImplementation(actualFs.writeFile);
}

const TEMPLATE_SECTIONS = '## Goal\n\n## Requirements\n\n## Decisions\n\n## State\n\n## Open questions\n\n## Dead ends\n';

function conversation(id: string, projectId?: string): Conversation {
  return {
    id, providerId: 'claude', title: id, sessionId: null,
    createdAt: testDate().getTime(), lastActivityAt: testDate().getTime(), messages: [],
    ...(projectId ? { projectId } : {}),
  };
}

async function fixture(options: {
  vault?: DesktopVault; conversations?: ConversationRecord[]; syncNativeArchives?: () => Promise<void>;
} = {}) {
  const vault = options.vault ?? await createVault();
  const files = vault.files;
  const settings = structuredClone(DEFAULT_CLAUDIAN_SETTINGS);
  const store = new ProjectStore(files);
  const loaded = await store.load();
  const persistence = {
    metadataReader: {} as never,
    saveMetadata: vi.fn().mockResolvedValue(undefined),
    deleteCurrentMetadata: vi.fn().mockResolvedValue(undefined),
    assignMetadataToDevice: vi.fn().mockResolvedValue(undefined),
  };
  const onConversationListChanged = vi.fn();
  const projects = new ProjectService(loaded.records, { store, memory: files });
  const repository = new ConversationRepository({
    providers: ProviderRegistry,
    providerSettings: ProviderSettingsCoordinator,
    getSettings: () => settings,
    getVaultPath: () => '/vault',
    persistence,
    onConversationDeleted: async () => undefined,
    projects,
  });
  repository.replaceAll(options.conversations ?? []);
  const sessions = new SessionStorage(files, `device-${'a'.repeat(64)}`);
  const metadataLoaded = deferred<void>();
  const sessionMetadata = new SessionMetadataLoader({
    sessions, conversations: repository,
    isUnloading: () => false, whenLayoutReady: callback => callback(),
    onConversationListChanged, onAllMetadataLoaded: () => metadataLoaded.resolve(),
  });
  metadataLoaders.push(sessionMetadata);
  const conversations = new ConversationService({
    repository,
    projects,
    sessionMetadata,
    pinnedLinkedContentPaths: {} as never,
    nativeSessionArchives: { sync: options.syncNativeArchives ?? (async () => undefined) },
    onConversationListChanged,
  });
  return { vault, settings, store, loaded, projects, repository, conversations, persistence, onConversationListChanged, sessions, sessionMetadata, metadataLoaded };
}

function readFile(vault: DesktopVault, relativePath: string): Promise<string | undefined> {
  return vault.read(relativePath).catch(() => undefined);
}

describe('ProjectService', () => {
  it('creates a persisted record and a template memory file at the given path, creating its folders', async () => {
    const { vault, projects } = await fixture();
    const changed = vi.fn();
    projects.onChanged(changed);

    const record = await projects.create({
      name: 'Q3 Launch: Plan!', instructions: 'Ship it.', memoryPath: '.claudian/projects/q3-launch-plan/MEMORY.md',
    });

    expect(record.memoryPath).toBe('.claudian/projects/q3-launch-plan/MEMORY.md');
    expect(await vault.isFolder('.claudian/projects/q3-launch-plan')).toBe(true);
    expect(await readFile(vault, record.memoryPath)).toBe(`# Q3 Launch: Plan!\n\n${TEMPLATE_SECTIONS}`);
    expect(JSON.parse((await readFile(vault, `${PROJECTS_PATH}/${record.id}.json`))!)).toEqual({
      id: record.id,
      name: 'Q3 Launch: Plan!',
      instructions: 'Ship it.',
      memoryPath: record.memoryPath,
      isPinned: false,
      isArchived: false,
      createdAt: record.createdAt,
    });
    expect(projects.get(record.id)).toEqual(record);
    expect(projects.list()).toEqual([record]);
    expect(changed).toHaveBeenCalledTimes(1);
    // Only the memory file itself is left behind; the write leaves no temporary sibling.
    expect([...(await vault.snapshot()).keys()].filter(path => path.startsWith('.claudian/projects/q3-launch-plan/')))
      .toEqual([record.memoryPath]);
  });

  it('creates memory files at custom paths, including nested new folders and the vault root', async () => {
    const { vault, projects } = await fixture();

    const work = await projects.create({ name: 'Work Plan', instructions: '', memoryPath: ' /Work//Plans/Launch ' });
    const root = await projects.create({ name: 'Root Plan', instructions: '', memoryPath: 'Root.md' });

    expect(work.memoryPath).toBe('Work/Plans/Launch.md');
    expect(await vault.isFolder('Work')).toBe(true);
    expect(await vault.isFolder('Work/Plans')).toBe(true);
    expect(await readFile(vault, 'Work/Plans/Launch.md')).toBe(`# Work Plan\n\n${TEMPLATE_SECTIONS}`);
    expect(root.memoryPath).toBe('Root.md');
    expect(await readFile(vault, 'Root.md')).toBe(`# Root Plan\n\n${TEMPLATE_SECTIONS}`);
    const reloaded = await fixture({ vault });
    expect(reloaded.projects.get(work.id)?.memoryPath).toBe('Work/Plans/Launch.md');
    expect(reloaded.projects.get(root.id)?.memoryPath).toBe('Root.md');
    const read = await reloaded.projects.readMemory(root.id);
    if ('missing' in read) throw new Error('Expected the root-level memory file to load');
    await reloaded.projects.saveMemory(root.id, '# Root Plan\n\nUpdated\n', read.revision);
    expect(await readFile(vault, 'Root.md')).toBe('# Root Plan\n\nUpdated\n');
  });

  it.each(['../outside.md', 'C:/Docs/MEMORY.md', 'Work/', '', 'Work/con.md', 'COM1/notes.md', 'Work/NUL.txt'])(
    'rejects the invalid memory path %o without creating a project',
    async (memoryPath) => {
      const { vault, projects } = await fixture();
      const before = await vault.snapshot();

      await expect(projects.create({ name: 'Escape', instructions: '', memoryPath })).rejects.toThrow('memory path');

      expect(projects.list()).toEqual([]);
      expect(await vault.snapshot()).toEqual(before);
    },
  );

  it('refuses to create a project over an existing file and leaves that file untouched', async () => {
    const vault = await createVault();
    await vault.write('Work/MEMORY.md', '# Someone else\n');
    const { projects } = await fixture({ vault });
    const before = await vault.snapshot();
    const changed = vi.fn();
    projects.onChanged(changed);

    const attempt = projects.create({ name: 'Taken', instructions: '', memoryPath: 'Work/MEMORY.md' });

    await expect(attempt).rejects.toBeInstanceOf(ProjectMemoryPathTakenError);
    await expect(attempt).rejects.toMatchObject({ path: 'Work/MEMORY.md' });
    expect(await vault.snapshot()).toEqual(before);
    expect(projects.list()).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
  });

  it.each(['ENOTSUP', 'EPERM'])('creates and relocates memory on a vault without hard links (%s)', async code => {
    const vault = await DesktopVault.create();
    const link = vi.mocked(fs.link).mockRejectedValue(Object.assign(new Error('hard links unsupported'), { code }));
    try {
      const store = new ProjectStore(vault.files);
      const projects = new ProjectService([], { store, memory: vault.files });

      const record = await projects.create({ name: 'Portable', instructions: '', memoryPath: 'Work/MEMORY.md' });
      expect(await vault.read('Work/MEMORY.md')).toBe(`# Portable\n\n${TEMPLATE_SECTIONS}`);

      await projects.update(record.id, { memoryPath: 'Moved/MEMORY.md' });
      expect(await vault.read('Moved/MEMORY.md')).toBe(`# Portable\n\n${TEMPLATE_SECTIONS}`);
      expect(await vault.exists('Work/MEMORY.md')).toBe(false);
      expect((await store.load()).records).toEqual([{ ...record, memoryPath: 'Moved/MEMORY.md' }]);
    } finally {
      link.mockReset().mockImplementation(actualModule1.link);
      await vault.dispose();
    }
  });

  it('removes the new memory file when the record cannot be saved, so a retry can create it', async () => {
    const { vault, projects } = await fixture();
    failWritesInto(vault, PROJECTS_PATH);

    await expect(projects.create({ name: 'Retry', instructions: '', memoryPath: 'Retry.md' })).rejects.toThrow();
    expect(await vault.exists('Retry.md')).toBe(false);
    expect(projects.list()).toEqual([]);

    allowWrites();
    const record = await projects.create({ name: 'Retry', instructions: '', memoryPath: 'Retry.md' });
    expect(await readFile(vault, record.memoryPath)).toBe(`# Retry\n\n${TEMPLATE_SECTIONS}`);
  });

  it.each([
    ['renames it within its folder', '.claudian/projects/launch/PLAN.md'],
    ['moves it into another, new folder', 'Work/Plans/Launch.md'],
    ['moves it into the vault root', '/Launch'],
  ])('%s with its edits and persists the new path', async (_label, memoryPath) => {
    const { vault, projects } = await fixture();
    const record = await projects.create({
      name: 'Launch', instructions: '', memoryPath: '.claudian/projects/launch/MEMORY.md',
    });
    const read = await projects.readMemory(record.id);
    if ('missing' in read) throw new Error('memory file should exist');
    await projects.saveMemory(record.id, '# Launch\n\nEdited\n', read.revision);
    const changed = vi.fn();
    projects.onChanged(changed);

    await projects.update(record.id, { name: 'Launch v2', memoryPath });

    const expected = memoryPath === '/Launch' ? 'Launch.md' : memoryPath;
    expect(projects.get(record.id)).toMatchObject({ name: 'Launch v2', memoryPath: expected });
    expect(await readFile(vault, expected)).toBe('# Launch\n\nEdited\n');
    expect(await vault.exists(record.memoryPath)).toBe(false);
    expect(changed).toHaveBeenCalledTimes(1);
    const reloaded = await fixture({ vault });
    expect(reloaded.projects.get(record.id)).toMatchObject({ name: 'Launch v2', memoryPath: expected });
    await expect(reloaded.projects.readMemory(record.id)).resolves.toMatchObject({ content: '# Launch\n\nEdited\n' });
  });

  it('repoints a project whose memory file is missing without creating one', async () => {
    const { vault, projects } = await fixture();
    const record = await projects.create({ name: 'Lost', instructions: '', memoryPath: 'Lost/MEMORY.md' });
    await vault.remove(record.memoryPath);

    await projects.update(record.id, { memoryPath: 'Elsewhere/Lost.md' });

    expect(projects.get(record.id)?.memoryPath).toBe('Elsewhere/Lost.md');
    expect(await vault.exists('Elsewhere/Lost.md')).toBe(false);
    await expect(projects.readMemory(record.id)).resolves.toEqual({ missing: true });
    const reloaded = await fixture({ vault });
    expect(reloaded.projects.get(record.id)?.memoryPath).toBe('Elsewhere/Lost.md');
  });

  it.for(['different file', 'hard link'] as const)('refuses an existing %s and changes neither the record nor any file', async (kind, { skip }) => {
    const { vault, projects } = await fixture();
    const record = await projects.create({ name: 'Taken', instructions: 'Keep.', memoryPath: 'Taken/MEMORY.md' });
    if (kind === 'hard link') {
      await vault.mkdir('Work');
      try { await fs.link(vault.resolve(record.memoryPath), vault.resolve('Work/Notes.md')); }
      catch (error) {
        if (['EPERM', 'ENOSYS', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) skip();
        throw error;
      }
    } else {
      await vault.write('Work/Notes.md', '# Someone else\n');
    }
    expect(await fs.realpath(vault.resolve('Work/Notes.md'))).not.toBe(await fs.realpath(vault.resolve(record.memoryPath)));
    const sourceStat = await fs.stat(vault.resolve(record.memoryPath), { bigint: true });
    const targetStat = await fs.stat(vault.resolve('Work/Notes.md'), { bigint: true });
    expect(targetStat.dev === sourceStat.dev && targetStat.ino === sourceStat.ino).toBe(kind === 'hard link');
    const before = await vault.snapshot();
    const changed = vi.fn();
    projects.onChanged(changed);

    const attempt = projects.update(record.id, { name: 'Renamed', instructions: 'New.', memoryPath: 'Work/Notes.md' });

    await expect(attempt).rejects.toBeInstanceOf(ProjectMemoryPathTakenError);
    await expect(attempt).rejects.toMatchObject({ path: 'Work/Notes.md' });
    expect(projects.get(record.id)).toEqual(record);
    expect(await vault.snapshot()).toEqual(before);
    expect(await readFile(vault, record.memoryPath)).toBe(`# Taken\n\n${TEMPLATE_SECTIONS}`);
    expect(changed).not.toHaveBeenCalled();
  });

  it.for(['commit', 'metadata failure', 'shared claim'] as const)('persists a native same-entry memory spelling: %s', async (outcome, { skip }) => {
    const { vault, projects, store } = await fixture();
    const record = await projects.create({ name: 'Case spelling', instructions: 'Original', memoryPath: 'Notes/MEMORY.md' });
    const original = await projects.readMemory(record.id);
    if ('missing' in original) throw new Error('Fixture memory missing');
    const bytes = '  Keep the original decisions.\n';
    await projects.saveMemory(record.id, bytes, original.revision);
    const alias = 'Notes/memory.md';
    const canonical = await fs.realpath(vault.resolve(record.memoryPath));
    const aliasCanonical = await fs.realpath(vault.resolve(alias)).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (aliasCanonical !== canonical) skip();

    if (outcome === 'shared claim') {
      const other = await projects.create({ name: 'Other', instructions: '', memoryPath: 'Other.md' });
      await store.save({ ...other, memoryPath: alias });
    }
    const active = outcome === 'shared claim' ? (await fixture({ vault })).projects : projects;
    const beforeMetadata = await vault.read(`${PROJECTS_PATH}/${record.id}.json`);
    const moved = vi.spyOn(vault.files, 'moveManagedFile');
    const removed = vi.spyOn(vault.files, 'removeManagedFile');
    try {
      if (outcome === 'metadata failure') failWritesInto(vault, PROJECTS_PATH);
      const patch = { name: 'Revised', instructions: 'New instructions', memoryPath: alias };
      const [result] = await Promise.allSettled([active.update(record.id, patch)]);
      const rejected = {
        status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining(
          outcome === 'metadata failure' ? 'Could not write managed resource' : 'project memory path',
        ) }),
      };
      expect(result).toEqual(outcome === 'commit' ? { status: 'fulfilled', value: undefined } : rejected);
      const expectedRecord = outcome === 'commit' ? { ...record, ...patch } : record;
      expect(active.get(record.id)).toEqual(expectedRecord);
      expect(await vault.read(`${PROJECTS_PATH}/${record.id}.json`)).toBe(outcome === 'commit'
        ? `${JSON.stringify(expectedRecord, null, 2)}\n` : beforeMetadata);
      expect(moved.mock.calls).toEqual(outcome === 'shared claim'
        ? []
        : outcome === 'metadata failure'
          ? [[record.memoryPath, alias], [alias, record.memoryPath]]
          : [[record.memoryPath, alias]]);
      expect(await fs.readdir(vault.resolve('Notes'))).toEqual([outcome === 'commit' ? 'memory.md' : 'MEMORY.md']);
      expect(removed).not.toHaveBeenCalled();
      expect(await vault.read(record.memoryPath)).toBe(bytes);
      const reloaded = await fixture({ vault });
      expect(reloaded.projects.get(record.id)).toMatchObject(outcome === 'commit'
        ? { memoryPath: alias, name: 'Revised', instructions: 'New instructions' }
        : record);
      const memory = await reloaded.projects.readMemory(record.id);
      if ('missing' in memory) throw new Error('Aliased memory missing');
      expect(memory.content).toBe(bytes);
      allowWrites();
      await reloaded.projects.saveMemory(record.id, bytes + 'Saved through current path.\n', memory.revision);
      expect(await vault.read(expectedRecord.memoryPath)).toBe(bytes + 'Saved through current path.\n');
      const reopened = await fixture({ vault });
      await expect(reopened.projects.readMemory(record.id)).resolves.toMatchObject({ content: bytes + 'Saved through current path.\n' });
    } finally {
      moved.mockRestore(); removed.mockRestore();
    }
  });

  // eslint-disable-next-line vitest/no-done-callback -- Uses Vitest's native-volume skip context, not a done callback.
  it('keeps differently cased native entries distinct on a case-sensitive vault', async ({ skip }) => {
    const { vault, projects } = await fixture();
    const record = await projects.create({ name: 'Distinct', instructions: '', memoryPath: 'Notes/MEMORY.md' });
    const target = 'Notes/memory.md';
    try { await fs.writeFile(vault.resolve(target), 'Separate target', { flag: 'wx' }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') skip();
      throw error;
    }
    expect(await fs.realpath(vault.resolve(target))).not.toBe(await fs.realpath(vault.resolve(record.memoryPath)));
    const before = await vault.snapshot();
    await expect(projects.update(record.id, { memoryPath: target })).rejects.toBeInstanceOf(ProjectMemoryPathTakenError);
    expect(projects.get(record.id)).toEqual(record);
    expect(await vault.snapshot()).toEqual(before);
  });

  it('treats a path another live project records as taken, even while its file is missing', async () => {
    const { vault, projects } = await fixture();
    const first = await projects.create({ name: 'First', instructions: '', memoryPath: 'Shared/MEMORY.md' });
    await vault.remove(first.memoryPath);

    // Case differences name the same file on case-insensitive vaults.
    await expect(projects.create({ name: 'Second', instructions: '', memoryPath: 'shared/memory.md' }))
      .rejects.toBeInstanceOf(ProjectMemoryPathTakenError);
    const second = await projects.create({ name: 'Second', instructions: '', memoryPath: 'Second/MEMORY.md' });
    await expect(projects.update(second.id, { memoryPath: 'Shared/MEMORY.md' }))
      .rejects.toMatchObject({ path: 'Shared/MEMORY.md' });
    expect(projects.get(second.id)?.memoryPath).toBe('Second/MEMORY.md');
    expect(await readFile(vault, second.memoryPath)).toBe(`# Second\n\n${TEMPLATE_SECTIONS}`);

    // Deleting the claim frees the path.
    await projects.delete(first.id);
    await projects.update(second.id, { memoryPath: 'Shared/MEMORY.md' });
    expect(await readFile(vault, 'Shared/MEMORY.md')).toBe(`# Second\n\n${TEMPLATE_SECTIONS}`);
  });

  it('lets only one of two concurrent moves claim the same missing-file path', async () => {
    const { vault, projects } = await fixture();
    const first = await projects.create({ name: 'First', instructions: '', memoryPath: 'First.md' });
    const second = await projects.create({ name: 'Second', instructions: '', memoryPath: 'Second.md' });
    await vault.remove(first.memoryPath);
    await vault.remove(second.memoryPath);

    const results = await Promise.allSettled([
      projects.update(first.id, { memoryPath: 'Shared.md' }),
      projects.update(second.id, { memoryPath: 'Shared.md' }),
    ]);

    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected']);
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(ProjectMemoryPathTakenError);
    expect(projects.list().map(record => record.memoryPath)).toEqual(['Shared.md', 'Second.md']);
  });

  it('never trashes a memory file another live project still records', async () => {
    const { vault, projects, store } = await fixture();
    const first = await projects.create({ name: 'First', instructions: '', memoryPath: 'Shared/MEMORY.md' });
    const second = await projects.create({ name: 'Second', instructions: '', memoryPath: 'Second/MEMORY.md' });
    // Overlapping records can come from an earlier version or another synced device.
    await store.save({ ...second, memoryPath: first.memoryPath });
    const reloaded = await fixture({ vault });

    await reloaded.projects.delete(first.id);

    expect(reloaded.projects.list().map(({ id }) => id)).toEqual([second.id]);
    expect(vault.trashed).toEqual([]);
    expect(await readFile(vault, first.memoryPath)).toBe(`# First\n\n${TEMPLATE_SECTIONS}`);
  });

  it('preserves another project’s shared memory when moving one project to a separate file', async () => {
    const { vault, projects, store } = await fixture();
    const first = await projects.create({ name: 'First', instructions: '', memoryPath: 'Shared/MEMORY.md' });
    const second = await projects.create({ name: 'Second', instructions: '', memoryPath: 'Second.md' });
    await store.save({ ...second, memoryPath: first.memoryPath });
    const reloaded = await fixture({ vault });

    await reloaded.projects.update(second.id, { memoryPath: 'Split/MEMORY.md' });

    const sharedContent = `# First\n\n${TEMPLATE_SECTIONS}`;
    await expect(reloaded.projects.readMemory(first.id)).resolves.toMatchObject({ content: sharedContent });
    const split = await reloaded.projects.readMemory(second.id);
    if ('missing' in split) throw new Error('Expected the separate memory file');
    expect(split.content).toBe(sharedContent);
    await reloaded.projects.saveMemory(second.id, '# Separate edits\n', split.revision);
    await expect(reloaded.projects.readMemory(first.id)).resolves.toMatchObject({ content: sharedContent });
    await expect(reloaded.projects.readMemory(second.id)).resolves.toMatchObject({ content: '# Separate edits\n' });
    const persisted = await fixture({ vault });
    expect(persisted.projects.get(first.id)?.memoryPath).toBe(first.memoryPath);
    expect(persisted.projects.get(second.id)?.memoryPath).toBe('Split/MEMORY.md');
  });

  it('keeps shared memory and both records when saving a separated project fails', async () => {
    const { vault, projects, store } = await fixture();
    const first = await projects.create({ name: 'First', instructions: '', memoryPath: 'Shared/MEMORY.md' });
    const second = await projects.create({ name: 'Second', instructions: '', memoryPath: 'Second.md' });
    await store.save({ ...second, memoryPath: first.memoryPath });
    const reloaded = await fixture({ vault });
    // The only record this update writes is the separated project's.
    failWritesInto(vault, PROJECTS_PATH);

    await expect(reloaded.projects.update(second.id, { memoryPath: 'Split/MEMORY.md' })).rejects.toThrow('Could not write managed resource');

    expect(await readFile(vault, 'Split/MEMORY.md')).toBeUndefined();
    for (const id of [first.id, second.id]) {
      expect(reloaded.projects.get(id)?.memoryPath).toBe(first.memoryPath);
      await expect(reloaded.projects.readMemory(id)).resolves.toMatchObject({ content: `# First\n\n${TEMPLATE_SECTIONS}` });
    }
    const persisted = await fixture({ vault });
    expect(persisted.projects.list().map(record => record.memoryPath)).toEqual([first.memoryPath, first.memoryPath]);
  });

  it('never replaces an existing destination while separating shared memory', async () => {
    const { vault, projects, store } = await fixture();
    const first = await projects.create({ name: 'First', instructions: '', memoryPath: 'Shared/MEMORY.md' });
    const second = await projects.create({ name: 'Second', instructions: '', memoryPath: 'Second.md' });
    await store.save({ ...second, memoryPath: first.memoryPath });
    const reloaded = await fixture({ vault });
    await vault.write('Split/MEMORY.md', '# Other writer\n');

    await expect(reloaded.projects.update(second.id, { memoryPath: 'Split/MEMORY.md' }))
      .rejects.toBeInstanceOf(ProjectMemoryPathTakenError);

    expect(await readFile(vault, 'Split/MEMORY.md')).toBe('# Other writer\n');
    expect([...(await vault.snapshot()).keys()].filter(path => path.startsWith('Split/'))).toEqual(['Split/MEMORY.md']);
    for (const id of [first.id, second.id]) {
      expect(reloaded.projects.get(id)?.memoryPath).toBe(first.memoryPath);
      await expect(reloaded.projects.readMemory(id)).resolves.toMatchObject({ content: `# First\n\n${TEMPLATE_SECTIONS}` });
    }
  });

  it('rejects an invalid memory path on update without changing anything', async () => {
    const { vault, projects } = await fixture();
    const record = await projects.create({ name: 'Keep', instructions: '', memoryPath: 'Keep.md' });
    const before = await vault.snapshot();

    await expect(projects.update(record.id, { name: 'Renamed', memoryPath: '../Keep.md' })).rejects.toThrow('memory path');

    expect(projects.get(record.id)).toEqual(record);
    expect(await vault.snapshot()).toEqual(before);
  });

  it('loads and edits a stored Windows device-name memory path, but refuses a move to one', async () => {
    const vault = await createVault();
    // A record created on macOS or Linux, where the device name is an ordinary file name.
    const stored = {
      id: 'posix', name: 'Aux', instructions: '', memoryPath: 'aux/notes.md', isPinned: false,
      createdAt: testDate().getTime(),
    };
    await vault.write(`${PROJECTS_PATH}/posix.json`, JSON.stringify(stored));
    await vault.write('aux/notes.md', '# Aux\n');

    const { loaded, projects } = await fixture({ vault });
    expect(loaded.invalidCount).toBe(0);
    expect(projects.get('posix')?.memoryPath).toBe('aux/notes.md');

    await projects.update('posix', { name: 'Aux v2', memoryPath: 'aux/notes.md' });
    expect(projects.get('posix')).toMatchObject({ name: 'Aux v2', memoryPath: 'aux/notes.md' });

    const before = await vault.snapshot();
    await expect(projects.update('posix', { memoryPath: 'Work/con.md' })).rejects.toBeInstanceOf(ProjectMemoryPathInvalidError);
    expect(projects.get('posix')).toMatchObject({ name: 'Aux v2', memoryPath: 'aux/notes.md' });
    expect(await vault.snapshot()).toEqual(before);
  });

  it('keeps the memory file in place when the path is unchanged', async () => {
    const { vault, projects } = await fixture();
    const record = await projects.create({ name: 'Stay', instructions: '', memoryPath: 'Stay/MEMORY.md' });
    const recordFile = await readFile(vault, `${PROJECTS_PATH}/${record.id}.json`);
    const changed = vi.fn();
    projects.onChanged(changed);
    const memoryMoves = () => vi.mocked(fs.rename).mock.calls.filter(([from]) => from === vault.resolve('Stay/MEMORY.md'));

    await projects.update(record.id, { memoryPath: '/Stay/./MEMORY' });
    expect(changed).not.toHaveBeenCalled();
    expect(await readFile(vault, `${PROJECTS_PATH}/${record.id}.json`)).toBe(recordFile);

    await projects.update(record.id, { name: 'Stay put', memoryPath: 'Stay/MEMORY.md' });
    expect(projects.get(record.id)).toMatchObject({ name: 'Stay put', memoryPath: 'Stay/MEMORY.md' });
    expect(await readFile(vault, 'Stay/MEMORY.md')).toContain('# Stay');
    expect(memoryMoves()).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('archives a project, unpinning it, persists the state, and restores it', async () => {
    const vault = await createVault();
    await vault.write(`${PROJECTS_PATH}/kept.json`, JSON.stringify({
      id: 'kept', name: 'Kept', instructions: '', memoryPath: 'kept.md', isPinned: true, createdAt: testDate().getTime(),
    }));
    const { projects, store } = await fixture({ vault });
    const changed = vi.fn();
    projects.onChanged(changed);
    expect(projects.get('kept')?.isArchived).toBe(false);

    await projects.setArchived('kept', true);
    await projects.setArchived('kept', true);

    expect(projects.get('kept')).toMatchObject({ isArchived: true, isPinned: false });
    expect(JSON.parse((await readFile(vault, `${PROJECTS_PATH}/kept.json`))!)).toMatchObject({ isArchived: true, isPinned: false });
    expect((await store.load()).records[0]).toMatchObject({ id: 'kept', isArchived: true, isPinned: false });
    expect(changed).toHaveBeenCalledTimes(1);

    await projects.setArchived('kept', false);
    expect(projects.get('kept')).toMatchObject({ isArchived: false, isPinned: false });
    // An archived project cannot be pinned.
    await projects.setArchived('kept', true);
    await projects.setPinned('kept', true);
    expect(projects.get('kept')?.isPinned).toBe(false);
  });

  it('skips an unparsable project file on load and never rewrites or deletes it', async () => {
    const vault = await createVault();
    await vault.write(`${PROJECTS_PATH}/broken.json`, '{"id": "broken", "name": ');
    await vault.write(`${PROJECTS_PATH}/mismatch.json`, JSON.stringify({
      id: 'other', name: 'Mismatch', instructions: '', memoryPath: 'a.md', isPinned: false, createdAt: 1,
    }));
    await vault.write(`${PROJECTS_PATH}/valid.json`, JSON.stringify({
      id: 'valid', name: 'Valid', instructions: 'Do', memoryPath: 'Docs/valid.md', isPinned: true, createdAt: 1,
    }));

    const archived = JSON.stringify({
      id: 'archived', name: 'Archived', instructions: '', memoryPath: 'Past.md',
      isArchived: true, isPinned: true, createdAt: testDate().getTime(),
    });
    await vault.write(`${PROJECTS_PATH}/archived.json`, archived);

    const { loaded, projects } = await fixture({ vault });
    expect(projects.get('archived')).toMatchObject({ isArchived: true, isPinned: false });
    expect(await readFile(vault, `${PROJECTS_PATH}/archived.json`)).toBe(archived);
    const created = await projects.create({ name: 'New', instructions: '', memoryPath: 'New.md' });
    await projects.setPinned('valid', false);
    await projects.delete(created.id);

    expect(loaded.invalidCount).toBe(2);
    expect(projects.list().map(({ id }) => id).sort()).toEqual(['archived', 'valid']);
    expect(await readFile(vault, `${PROJECTS_PATH}/broken.json`)).toBe('{"id": "broken", "name": ');
    expect(JSON.parse((await readFile(vault, `${PROJECTS_PATH}/mismatch.json`))!).id).toBe('other');
  });

  it('detects a concurrent memory change, keeps it, and writes only with overwrite', async () => {
    const { vault, projects } = await fixture();
    const record = await projects.create({ name: 'Memo', instructions: '', memoryPath: 'Memo.md' });
    const read = await projects.readMemory(record.id);
    if ('missing' in read) throw new Error('memory file should exist');
    await vault.write(record.memoryPath, '# Agent edit\n');

    await expect(projects.saveMemory(record.id, '# User edit\n', read.revision))
      .rejects.toBeInstanceOf(ProjectMemoryConflictError);
    expect(await readFile(vault, record.memoryPath)).toBe('# Agent edit\n');

    const saved = await projects.saveMemory(record.id, '# User edit\n', read.revision, { overwrite: true });
    expect(await readFile(vault, record.memoryPath)).toBe('# User edit\n');
    await expect(projects.readMemory(record.id)).resolves.toEqual(saved);
  });

  it.skipIf(process.platform === 'win32').each([0o600, 0o660])('preserves existing memory permissions %o through save and independent reload', async mode => {
    const { vault, projects } = await fixture();
    const record = await projects.create({ name: 'Private memory', instructions: '', memoryPath: 'Private/MEMORY.md' });
    const original = await projects.readMemory(record.id);
    if ('missing' in original) throw new Error('memory file should exist');
    const target = vault.resolve(record.memoryPath);
    await actualFs.chmod(target, mode);
    expect((await actualFs.stat(target)).mode & 0o777).toBe(mode);
    const content = '# Updated memory\n\nKeep these permissions.\n';

    const saved = await projects.saveMemory(record.id, content, original.revision);

    expect(saved.content).toBe(content);
    expect(saved.revision).not.toBe(original.revision);
    expect(await actualFs.readFile(target, 'utf8')).toBe(content);
    expect((await actualFs.stat(target)).mode & 0o777).toBe(mode);
    const store = new ProjectStore(vault.files);
    const reloaded = new ProjectService((await store.load()).records, { store, memory: vault.files });
    try {
      const read = await reloaded.readMemory(record.id);
      expect(read).toEqual(saved);
    } finally {
      await reloaded.dispose();
    }
  });

  it.skipIf(process.platform === 'win32')('keeps memory bytes, mode and revision when staged chmod fails, then retries the original revision', async () => {
    const { vault, projects } = await fixture();
    const record = await projects.create({ name: 'Private memory', instructions: '', memoryPath: 'Private/MEMORY.md' });
    const original = await projects.readMemory(record.id);
    if ('missing' in original) throw new Error('memory file should exist');
    const target = vault.resolve(record.memoryPath);
    await actualFs.chmod(target, 0o600);
    const failure = new Error('generated staged chmod failure');
    const failedPaths: string[] = [];
    vi.mocked(fs.chmod).mockImplementation(async (file, mode) => {
      const candidate = String(file);
      if (failedPaths.length === 0 && path.dirname(candidate) === path.dirname(target)
        && /^\.claudian-.*\.tmp$/.test(path.basename(candidate))) {
        failedPaths.push(candidate);
        throw failure;
      }
      return actualFs.chmod(file, mode);
    });
    try {
      await expect(projects.saveMemory(record.id, '# Changed\n', original.revision))
        .rejects.toMatchObject({ cause: failure });
      expect(failedPaths).toHaveLength(1);
      expect(await actualFs.readFile(target, 'utf8')).toBe(original.content);
      expect((await actualFs.stat(target)).mode & 0o777).toBe(0o600);
      await expect(projects.readMemory(record.id)).resolves.toEqual(original);
      expect((await actualFs.readdir(path.dirname(target))).filter(name => /^\.claudian-.*\.tmp$/.test(name))).toEqual([]);
    } finally {
      vi.mocked(fs.chmod).mockImplementation(actualFs.chmod);
    }
    const saved = await projects.saveMemory(record.id, '# Changed\n', original.revision);
    expect(saved.content).toBe('# Changed\n');
    expect(saved.revision).not.toBe(original.revision);
    expect(await actualFs.readFile(target, 'utf8')).toBe('# Changed\n');
    expect((await actualFs.stat(target)).mode & 0o777).toBe(0o600);
  });

  it('re-reads the memory file inside the write queue so two saves from one revision cannot both win', async () => {
    const { vault, projects } = await fixture();
    const record = await projects.create({ name: 'Memo', instructions: '', memoryPath: 'Memo.md' });
    const read = await projects.readMemory(record.id);
    if ('missing' in read) throw new Error('memory file should exist');

    const results = await Promise.allSettled([
      projects.saveMemory(record.id, 'first', read.revision),
      projects.saveMemory(record.id, 'second', read.revision),
    ]);

    expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
    expect(await readFile(vault, record.memoryPath)).toBe('first');
  });

  it('reports a missing memory file and recreates it from the template at the recorded path', async () => {
    const { vault, projects } = await fixture();
    const record = await projects.create({ name: 'Recover', instructions: '', memoryPath: 'Recover.md' });
    await projects.update(record.id, { name: 'Recovered' });
    await vault.remove(record.memoryPath);

    await expect(projects.readMemory(record.id)).resolves.toEqual({ missing: true });
    const recreated = await projects.recreateMemory(record.id);

    expect(recreated.content).toBe(`# Recovered\n\n${TEMPLATE_SECTIONS}`);
    expect(await readFile(vault, record.memoryPath)).toBe(recreated.content);
    await expect(projects.readMemory(record.id)).resolves.toEqual(recreated);

    // A memory file that reappeared after the missing read (sync, undo) is kept and returned instead of the template.
    await vault.write(record.memoryPath, '# Restored by sync\n');
    const kept = await projects.recreateMemory(record.id);
    expect(await readFile(vault, record.memoryPath)).toBe('# Restored by sync\n');
    expect(kept).toEqual(await projects.readMemory(record.id));
    expect(kept.content).toBe('# Restored by sync\n');
  });

  it('deletes the record first, trashes the memory file and its emptied default folder, and blocks new joins', async () => {
    const { vault, projects, repository, conversations } = await fixture();
    const deleted = await projects.create({ name: 'Deleted', instructions: '', memoryPath: defaultProjectMemoryPath('Deleted') });
    const custom = await projects.create({ name: 'Custom', instructions: '', memoryPath: 'Notes/Custom.md' });
    const other = await projects.create({ name: 'Other', instructions: '', memoryPath: 'Other.md' });
    repository.replaceAll([conversation('outsider', other.id)]);
    const seenAtPublish: Array<boolean> = [];
    projects.onChanged(() => { seenAtPublish.push(!existsSync(vault.resolve(`${PROJECTS_PATH}/${deleted.id}.json`))); });

    await projects.delete(deleted.id);
    await projects.delete(custom.id);

    expect(projects.list()).toEqual([other]);
    expect(seenAtPublish).toEqual([true, true]);
    expect(await readFile(vault, `${PROJECTS_PATH}/${deleted.id}.json`)).toBeUndefined();
    expect(vault.trashed).toEqual([deleted.memoryPath, custom.memoryPath]);
    // Only a folder inside the projects folder is removed, and only once empty.
    expect(await vault.exists(projectMemoryFolderOf(deleted.memoryPath))).toBe(false);
    expect(await vault.exists('Notes')).toBe(true);
    expect(await readFile(vault, other.memoryPath)).toContain('# Other');
    await expect(conversations.setConversationsPlacement(['outsider'], { projectId: deleted.id }))
      .rejects.toThrow(`Unknown project: ${deleted.id}`);
    expect(repository.getMetadataSync('outsider')?.projectId).toBe(other.id);
  });

  it.each([
    ['archive', 'scheduled'], ['restore', 'scheduled'],
    ['archive', 'not scheduled'], ['restore', 'not scheduled'],
  ] as const)('%s includes startup members when the scan is %s', async (operation, scanState) => {
    const { vault, projects, repository, conversations, persistence, sessions, sessionMetadata, metadataLoaded } = await fixture();
    const project = await projects.create({ name: 'Startup', instructions: '', memoryPath: 'Startup.md' });
    const initiallyArchived = operation === 'restore';
    await projects.setArchived(project.id, initiallyArchived);
    const member = { ...conversation('late-member', project.id), selectedModel: 'sonnet', isArchived: initiallyArchived };
    await vault.write(sessions.getMetadataPath(member.id), JSON.stringify(member));
    const root: SessionMetadata = {
      ...member, id: 'orchestrator', collaborationRole: 'orchestrator', taskFolderPath: 'Launch event',
    };
    const worker = (id: string, parent: string): SessionMetadata => ({
      ...conversation(id), selectedModel: 'sonnet', isArchived: initiallyArchived,
      collaborationRole: 'worker', orchestratorId: root.id, origin: { kind: 'session-tool', conversationId: parent },
    });
    const team = [root, worker('planner', root.id), worker('reviewer', 'planner')];
    for (const session of team) await vault.write(sessions.getMetadataPath(session.id), JSON.stringify(session));
    const scanEntered = deferred<void>();
    const releaseScan = deferred<void>();
    const scan = sessions.scan.bind(sessions);
    vi.spyOn(sessions, 'scan').mockImplementationOnce(async options => {
      scanEntered.resolve();
      await releaseScan.promise;
      return scan(options);
    });
    if (scanState === 'scheduled') {
      sessionMetadata.scheduleRemainingLoad();
      await scanEntered.promise;
    }
    expect(repository.list()).toEqual([]);
    const lifecycle = new ConversationLifecycle({
      conversations, projects,
      sessions: { get: () => null, getAll: () => [], isRunning: () => false, retire: async () => undefined, whenSettled: async () => true },
      views: { getAllViews: () => [] },
    });

    const changing = operation === 'archive' ? lifecycle.archiveProject(project.id) : lifecycle.restoreProject(project.id);
    await scanEntered.promise;
    // Drain already-admitted project writes without changing this unpinned project.
    await projects.setPinned(project.id, false);
    releaseScan.resolve();
    await Promise.all([changing, metadataLoaded.promise]);

    expect(projects.get(project.id)?.isArchived).toBe(!initiallyArchived);
    expect(repository.getMetadataSync(member.id)?.isArchived).toBe(!initiallyArchived);
    for (const { id } of team) {
      expect(repository.getMetadataSync(id)).toMatchObject({ projectId: project.id, isArchived: !initiallyArchived });
      expect(repository.getSummary(id)?.chatMembership?.taskFolderPath).toBe('Launch event');
    }
    expect(persistence.saveMetadata).toHaveBeenCalledWith(expect.objectContaining({
      id: member.id, isArchived: !initiallyArchived,
    }));
  });

  it('archives task members found by the startup scan and releases drafts before provider archives finish', async () => {
    const syncing = deferred<void>();
    const synced = deferred<void>();
    const { vault, projects, repository, conversations, sessions } = await fixture({
      syncNativeArchives: () => { syncing.resolve(); return synced.promise; },
    });
    const project = await projects.create({ name: 'Startup', instructions: '', memoryPath: 'Startup.md' });
    const orchestrator = (id: string, extra: Partial<SessionMetadata> = {}): SessionMetadata => ({
      ...conversation(id), selectedModel: 'sonnet', collaborationRole: 'orchestrator', taskFolderPath: 'Trip', ...extra,
    });
    const members = [orchestrator('plan'), {
      ...conversation('worker'), selectedModel: 'sonnet', collaborationRole: 'worker', orchestratorId: 'plan',
      origin: { kind: 'session-tool', conversationId: 'plan' },
    } satisfies SessionMetadata];
    const others = [orchestrator('elsewhere', { taskFolderPath: 'Other' }), orchestrator('in-project', { projectId: project.id })];
    for (const session of [...members, ...others]) {
      await vault.write(sessions.getMetadataPath(session.id), JSON.stringify(session));
    }
    expect(repository.list()).toEqual([]);
    const leaveTask = vi.fn();
    const lifecycle = new ConversationLifecycle({
      conversations, projects,
      sessions: {
        get: () => null, getAll: () => [{ peekModel: { conversationController: { leaveTask } } }],
        isRunning: () => false, retire: async () => undefined, whenSettled: async () => true,
      },
      views: { getAllViews: () => [] },
    });

    const archiving = lifecycle.archiveTask({ taskFolderPath: 'Trip' });
    await syncing.promise;
    expect(leaveTask.mock.calls).toEqual([[{ taskFolderPath: 'Trip' }]]);
    synced.resolve();
    await archiving;
    expect(repository.list().filter(({ isArchived }) => isArchived).map(({ id }) => id).sort()).toEqual(['plan', 'worker']);
  });

  it.each(['project', 'task'] as const)('leaves out a session moved to another project while the %s archive closes tabs', async kind => {
    const { projects, repository, conversations } = await fixture();
    const [source, target] = [
      await projects.create({ name: 'Source', instructions: '', memoryPath: 'Source.md' }),
      await projects.create({ name: 'Target', instructions: '', memoryPath: 'Target.md' }),
    ];
    repository.replaceAll(['open', 'moving'].map(id => ({
      ...conversation(id, source.id), selectedModel: 'sonnet', chatRole: 'orchestrator', taskFolderPath: 'Trip',
    })));
    const closing = deferred<void>();
    const closed = deferred<void>();
    let tabs = [{ id: 'tab', conversationId: 'open' }];
    const manager = {
      getTabIdentities: () => tabs,
      closeTab: async () => { closing.resolve(); await closed.promise; tabs = []; return true; },
    };
    const lifecycle = new ConversationLifecycle({
      conversations, projects,
      sessions: { get: () => null, getAll: () => [], isRunning: () => false, retire: async () => undefined, whenSettled: async () => true },
      views: { getAllViews: () => [{ getTabManager: () => manager }] as never },
    });
    (Notice as unknown as Mock).mockClear();

    const archiving = kind === 'project' ? lifecycle.archiveProject(source.id)
      : lifecycle.archiveTask({ taskFolderPath: 'Trip', projectId: source.id });
    await closing.promise;
    await lifecycle.setPlacement(['moving'], { projectId: target.id });
    closed.resolve();
    await archiving;

    expect(repository.list().map(({ id, projectId, isArchived }) => [id, projectId, !!isArchived])).toEqual([
      ['open', source.id, true], ['moving', target.id, false],
    ]);
    expect(projects.get(source.id)?.isArchived).toBe(kind === 'project');
    // The moved session was not skipped for being open or running.
    expect(Notice).not.toHaveBeenCalled();
  });

  it.each(['project', 'task'] as const)('restores the members a %s has once moves already underway commit', async kind => {
    const { projects, repository, conversations, persistence } = await fixture();
    const [source, target] = [
      await projects.create({ name: 'Source', instructions: '', memoryPath: 'Source.md' }),
      await projects.create({ name: 'Target', instructions: '', memoryPath: 'Target.md' }),
    ];
    const orchestrator = (id: string, projectId: string, isArchived: boolean): ConversationRecord => ({
      ...conversation(id, projectId), selectedModel: 'sonnet', isArchived, chatRole: 'orchestrator', taskFolderPath: 'Trip',
    });
    repository.replaceAll([
      orchestrator('plan', source.id, false),
      {
        ...conversation('worker'), selectedModel: 'sonnet', isArchived: true, chatRole: 'worker', orchestratorId: 'plan',
        origin: { kind: 'session-tool', conversationId: 'plan' },
      },
      orchestrator('staying', source.id, true), orchestrator('joining', target.id, true),
    ]);
    const lifecycle = new ConversationLifecycle({
      conversations, projects,
      sessions: { get: () => null, getAll: () => [], isRunning: () => false, retire: async () => undefined, whenSettled: async () => true },
      views: { getAllViews: () => [] },
    });
    await conversations.ensureAllConversationMetadataLoaded();
    const writing = deferred<void>();
    const written = deferred<void>();
    persistence.saveMetadata.mockImplementationOnce(async () => { writing.resolve(); await written.promise; });

    // The worker leaves with its orchestrator, while another session joins.
    const moves = [
      lifecycle.setPlacement(['plan'], { projectId: target.id }),
      lifecycle.setPlacement(['joining'], { projectId: source.id }),
    ];
    await writing.promise;
    const restoring = lifecycle.restoreGroup(kind === 'project' ? { kind, projectId: source.id }
      : { kind, task: { taskFolderPath: 'Trip', projectId: source.id } });
    // Let the restore reach the queue behind the held move.
    await new Promise(resolve => setImmediate(resolve));
    written.resolve();
    await Promise.all([...moves, restoring]);

    expect(repository.list().filter(({ isArchived }) => isArchived).map(({ id }) => id)).toEqual(['worker']);
    expect(repository.getSummary('worker')?.projectId).toBe(target.id);
  });

  it('deletes a whole archived team but keeps members being restored or moved out', async () => {
    const { projects, repository, conversations } = await fixture();
    const [source, target] = [
      await projects.create({ name: 'Source', instructions: '', memoryPath: 'Source.md' }),
      await projects.create({ name: 'Target', instructions: '', memoryPath: 'Target.md' }),
    ];
    const orchestrator = (id: string): ConversationRecord => ({
      ...conversation(id, source.id), selectedModel: 'sonnet', isArchived: true, chatRole: 'orchestrator', taskFolderPath: 'Trip',
    });
    repository.replaceAll([
      orchestrator('plan'),
      {
        ...conversation('worker'), selectedModel: 'sonnet', isArchived: true, chatRole: 'worker', orchestratorId: 'plan',
        origin: { kind: 'session-tool', conversationId: 'plan' },
      },
      orchestrator('restored'), orchestrator('moved'),
    ]);
    const lifecycle = new ConversationLifecycle({
      conversations, projects,
      sessions: { get: () => null, getAll: () => [], isRunning: () => false, retire: async () => undefined, whenSettled: async () => true },
      views: { getAllViews: () => [] },
    });
    const group = { kind: 'task', task: { taskFolderPath: 'Trip', projectId: source.id } } as const;
    const confirmed = await lifecycle.archivedMemberIds(group);
    expect(confirmed).toEqual(['plan', 'worker', 'restored', 'moved']);

    // Both changes are still being written when the deletion starts.
    await Promise.all([
      lifecycle.restore(['restored']), lifecycle.setPlacement(['moved'], { projectId: target.id }),
      lifecycle.deleteArchived(confirmed, group),
    ]);

    expect(repository.list().map(({ id, isArchived }) => [id, !!isArchived])).toEqual([['restored', false], ['moved', true]]);
  });

  it.each(['incomplete', 'failed', 'unreadable member'] as const)('keeps project state intact after an %s metadata scan and allows retry', async failure => {
    const { vault, projects, conversations, repository, sessions } = await fixture();
    const project = await projects.create({ name: 'Retry scan', instructions: '', memoryPath: 'Retry scan.md' });
    const member = conversation('retry-member', project.id);
    const file = sessions.getMetadataPath(member.id);
    await vault.write(file, JSON.stringify(member));
    let publishedTitle: string | undefined;
    const scanFiles = sessions.scan.bind(sessions);
    const scan = vi.spyOn(sessions, 'scan');
    if (failure === 'incomplete') scan.mockResolvedValueOnce({ records: [], complete: false, invalidMetadataIds: [] });
    else if (failure === 'failed') scan.mockRejectedValueOnce(new Error('scan unavailable'));
    else scan.mockImplementationOnce(async options => {
      const result = await scanFiles(options);
      publishedTitle = repository.getMetadataSync(member.id)?.title;
      await vault.write(file, JSON.stringify({ ...member, title: 'Corrected title' }));
      vi.spyOn(vault.files, 'read')
        .mockRejectedValueOnce(new Error('Read error'))
        .mockRejectedValueOnce(new Error('Read error'));
      return result;
    });
    const lifecycle = new ConversationLifecycle({
      conversations, projects,
      sessions: { get: () => null, getAll: () => [], isRunning: () => false, retire: async () => undefined, whenSettled: async () => true },
      views: { getAllViews: () => [] },
    });

    await expect(lifecycle.archiveProject(project.id)).rejects.toThrow(
      failure === 'failed' ? 'scan unavailable' : 'Session metadata could not be fully loaded',
    );
    expect(projects.get(project.id)?.isArchived).toBe(false);
    expect(publishedTitle).toBe(failure === 'unreadable member' ? member.title : undefined);
    expect(repository.getMetadataSync(member.id)).toBeNull();
    await lifecycle.archiveProject(project.id);
    expect(projects.get(project.id)?.isArchived).toBe(true);
    expect(repository.getMetadataSync(member.id)).toMatchObject({
      title: failure === 'unreadable member' ? 'Corrected title' : member.title, isArchived: true,
    });
  });

  it('drops a retained draft seed when its project is archived before first submission', async () => {
    const { projects, repository, conversations, persistence } = await fixture();
    const project = await projects.create({ name: 'Draft', instructions: '', memoryPath: 'Draft.md' });
    const draft = await createDraftFixture();
    draft.state.currentConversationId = null;
    vi.spyOn(draft.plugin.projects, 'get').mockImplementation(id => projects.get(id));
    draft.deps.conversationController.seedDraftProject(project.id);
    vi.spyOn(draft.plugin, 'createConversation').mockImplementation(options => conversations.createConversation(options));
    vi.spyOn(draft.plugin, 'getConversationMetadata').mockImplementation(id => repository.getMetadataSync(id));
    await projects.setArchived(project.id, true);

    await draft.controller.sendMessage({ content: 'Submit the retained draft' });

    expect(draft.plugin.createConversation).toHaveBeenCalledWith(expect.objectContaining({ projectId: project.id }));
    expect(draft.state.currentConversationId).not.toBeNull();
    expect(repository.getMetadataSync(draft.state.currentConversationId!)?.projectId).toBeUndefined();
    expect(persistence.saveMetadata.mock.calls.at(-1)?.[0].projectId).toBeUndefined();
    expect(projects.get(project.id)?.isArchived).toBe(true);
  });

  it('rejects placement into an archived project without changing membership or pinning', async () => {
    const { projects, repository, conversations } = await fixture({
      conversations: [{ ...conversation('outside'), isPinned: true }],
    });
    const project = await projects.create({ name: 'Archived', instructions: '', memoryPath: 'Archived.md' });
    await projects.setArchived(project.id, true);

    await expect(conversations.setConversationsPlacement(['outside'], { projectId: project.id, isPinned: false }))
      .rejects.toThrow(`Unknown project: ${project.id}`);

    expect(repository.getMetadataSync('outside')).toMatchObject({ isPinned: true });
    expect(repository.getMetadataSync('outside')?.projectId).toBeUndefined();
  });

  it('keeps an unresolved worker archived while restoring other chats, then restores its project on retry', async () => {
    const worker: ConversationRecord = {
      ...conversation('worker'), chatRole: 'worker', orchestratorId: 'owner', isArchived: true,
      origin: { kind: 'session-tool', conversationId: 'owner' },
    };
    const other = { ...conversation('other'), isArchived: true };
    const { projects, vault, sessions, repository, conversations } = await fixture({ conversations: [worker, other] });
    const project = await projects.create({ name: 'Launch', instructions: '', memoryPath: 'Launch.md' });
    await projects.setArchived(project.id, true);
    const ownerPath = sessions.getMetadataPath('owner');
    await vault.write(ownerPath, JSON.stringify({
      ...conversation('owner', project.id), collaborationRole: 'orchestrator', isArchived: true,
    }));
    const reader = vi.spyOn(vault.app.vault.adapter, 'read').mockImplementation(file =>
      file === ownerPath ? Promise.reject(new Error('Read failed')) : vault.read(file));
    await expect(conversations.restoreConversation(worker.id)).rejects.toThrow(/orchestrator/i);
    await expect(conversations.restoreConversations([worker.id, other.id])).rejects.toThrow(/orchestrator/i);
    expect(repository.getSummary(worker.id)?.isArchived).toBe(true);
    expect(repository.getSummary(other.id)?.isArchived).toBeFalsy();
    expect(projects.get(project.id)?.isArchived).toBe(true);
    reader.mockRestore();
    await conversations.restoreConversation(worker.id);
    expect(repository.getSummary(worker.id)?.isArchived).toBeFalsy();
    expect(repository.getSummary(worker.id)?.projectId).toBe(project.id);
    expect(projects.get(project.id)?.isArchived).toBe(false);
  });

  it.each(['move', 'restore', 'restore one', 'create'] as const)(
    'keeps a project active when a member arrives via %s during archive persistence',
    async (mutation) => {
      const { projects, repository, conversations, persistence } = await fixture();
      const project = await projects.create({ name: 'Race', instructions: '', memoryPath: 'Race.md' });
      repository.replaceAll([
        conversation('member', project.id),
        { ...conversation('arriving', mutation === 'move' ? undefined : project.id), isArchived: mutation !== 'move' },
      ]);
      const lifecycle = new ConversationLifecycle({
        conversations, projects,
        sessions: { get: () => null, getAll: () => [], isRunning: () => false, retire: async () => undefined, whenSettled: async () => true },
        views: { getAllViews: () => [] },
      });
      const entered = deferred<void>();
      const release = deferred<void>();
      persistence.saveMetadata.mockImplementationOnce(async () => { entered.resolve(); await release.promise; });
      const archiving = lifecycle.archiveProject(project.id);
      await entered.promise;
      if (mutation === 'move') await lifecycle.setPlacement(['arriving'], { projectId: project.id });
      else if (mutation === 'restore') await lifecycle.restore(['arriving']);
      else if (mutation === 'restore one') await lifecycle.setArchived('arriving', false);
      else await conversations.createConversation({ projectId: project.id });
      release.resolve();
      await archiving;

      expect(projects.get(project.id)?.isArchived).toBe(false);
      expect(conversations.getConversationList().some(record => record.projectId === project.id && !record.isArchived)).toBe(true);
    },
  );

  it.each(['move', 'restore', 'restore one', 'restore project', 'create'] as const)(
    'orders %s against the final project archive write',
    async (mutation) => {
      const { projects, repository, conversations, store, persistence } = await fixture();
      const project = await projects.create({ name: 'Final', instructions: '', memoryPath: 'Final.md' });
      repository.replaceAll([
        { ...conversation('arriving', mutation === 'move' ? undefined : project.id), isArchived: mutation !== 'move' },
      ]);
      const lifecycle = new ConversationLifecycle({
        conversations, projects,
        sessions: { get: () => null, getAll: () => [], isRunning: () => false, retire: async () => undefined, whenSettled: async () => true },
        views: { getAllViews: () => [] },
      });
      // Session restoration must not be persisted while its project is still archived.
      persistence.saveMetadata.mockImplementation(async metadata => {
        expect(metadata.projectId === project.id && !metadata.isArchived && projects.get(project.id)?.isArchived)
          .toBe(false);
      });
      const entered = deferred<void>();
      const release = deferred<void>();
      const save = store.save.bind(store);
      vi.spyOn(store, 'save').mockImplementationOnce(async record => {
        entered.resolve();
        await release.promise;
        await save(record);
      });
      const archiving = lifecycle.archiveProject(project.id);
      await entered.promise;
      const arriving = mutation === 'move' ? lifecycle.setPlacement(['arriving'], { projectId: project.id })
        : mutation === 'restore' ? lifecycle.restore(['arriving'])
        : mutation === 'restore one' ? lifecycle.setArchived('arriving', false)
        : mutation === 'restore project' ? lifecycle.restoreProject(project.id)
        : conversations.createConversation({ projectId: project.id });
      const settled = Promise.allSettled([archiving, arriving]);
      release.resolve();
      const results = await settled;

      expect(results[0].status).toBe('fulfilled');
      expect(results[1].status).toBe(mutation === 'move' ? 'rejected' : 'fulfilled');
      expect(projects.get(project.id)?.isArchived).toBe(!mutation.startsWith('restore'));
      expect(conversations.getConversationList().filter(record => record.projectId === project.id && !record.isArchived))
        .toHaveLength(mutation.startsWith('restore') ? 1 : 0);
      expect(conversations.getConversationList()).toHaveLength(mutation === 'create' ? 2 : 1);
      expect(projects.get(project.id)?.isArchived && conversations.getConversationList()
        .some(record => record.projectId === project.id && !record.isArchived)).toBe(false);
    },
  );

  it('releases membership writes after final project archive persistence fails', async () => {
    const { projects, repository, conversations, store } = await fixture();
    const project = await projects.create({ name: 'Retry', instructions: '', memoryPath: 'Retry.md' });
    const lifecycle = new ConversationLifecycle({
      conversations, projects,
      sessions: { get: () => null, getAll: () => [], isRunning: () => false, retire: async () => undefined, whenSettled: async () => true },
      views: { getAllViews: () => [] },
    });
    vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('disk unavailable'));

    await expect(lifecycle.archiveProject(project.id)).rejects.toThrow('disk unavailable');
    const created = await conversations.createConversation({ projectId: project.id });

    expect(projects.get(project.id)?.isArchived).toBe(false);
    expect(repository.getMetadataSync(created.id)?.projectId).toBe(project.id);
    await lifecycle.archiveProject(project.id);
    expect(projects.get(project.id)?.isArchived).toBe(true);
    expect(repository.getMetadataSync(created.id)?.isArchived).toBe(true);
  });

  it('joins, moves, and leaves through the conversation owner and publishes the list change', async () => {
    const { projects, repository, conversations, onConversationListChanged } = await fixture({
      conversations: [conversation('member')],
    });
    const first = await projects.create({ name: 'First', instructions: '', memoryPath: 'First.md' });
    const second = await projects.create({ name: 'Second', instructions: '', memoryPath: 'Second.md' });

    await conversations.setConversationsPlacement(['member'], { projectId: first.id });
    expect(repository.getMetadataSync('member')?.projectId).toBe(first.id);
    await conversations.setConversationsPlacement(['member'], { projectId: second.id });
    expect(repository.getMetadataSync('member')?.projectId).toBe(second.id);
    await conversations.setConversationsPlacement(['member'], { projectId: null });

    expect(repository.getMetadataSync('member')?.projectId).toBeUndefined();
    expect(onConversationListChanged).toHaveBeenCalledTimes(3);
  });

  async function projectMoveFixture() {
    const h = await fixture();
    const target = await h.projects.create({ name: 'Target', instructions: '', memoryPath: 'Target.md' });
    const root = await h.repository.create({ chatRole: 'orchestrator' });
    const delegate = (conversationId: string) => h.repository.create({
      chatRole: 'worker', origin: { kind: 'session-tool', conversationId },
    });
    const first = await delegate(root.id);
    const second = await delegate(first.id);
    const all = [root.id, first.id, second.id];
    await h.conversations.setConversationsPlacement(all, { isPinned: true });
    h.persistence.saveMetadata.mockClear();
    h.onConversationListChanged.mockClear();
    return { ...h, root: root.id, workers: [first.id, second.id], target };
  }

  it.each(['first', 'last', 'unselected'])('moves a chat once with the owner %s and unpins only selected sessions', async order => {
    const { conversations, root, workers, repository, persistence, onConversationListChanged, target } = await projectMoveFixture();
    const ids = order === 'unselected' ? workers : order === 'first' ? [root, ...workers] : [...workers, root];
    await conversations.setConversationsPlacement(ids, { projectId: target.id, isPinned: false });
    expect(persistence.saveMetadata.mock.calls.map(([record]) => record.id).sort()).toEqual([root, ...workers].sort());
    for (const id of [root, ...workers]) {
      expect(repository.getSummary(id)).toMatchObject({ projectId: target.id, isPinned: !ids.includes(id) });
    }
    expect(onConversationListChanged).toHaveBeenCalledTimes(1);
  });

  it('does not retry a failed project move via selected workers or drop their pins, while moving independent sessions', async () => {
    const { conversations, root, workers, repository, persistence, onConversationListChanged, target } = await projectMoveFixture();
    const other = await repository.create();
    persistence.saveMetadata.mockRejectedValueOnce(new Error('Cannot save project'));
    await expect(conversations.setConversationsPlacement([root, ...workers, other.id], { projectId: target.id, isPinned: false }))
      .rejects.toThrow('Cannot save project');
    for (const id of [root, ...workers]) {
      expect(repository.getSummary(id)?.projectId).toBeUndefined();
      expect(repository.getSummary(id)?.isPinned).toBe(true);
    }
    expect(repository.getSummary(other.id)?.projectId).toBe(target.id);
    expect(onConversationListChanged).toHaveBeenCalledTimes(1);
  });

  it('keeps an owner move and other worker pins when one local pin write fails', async () => {
    const { conversations, root, workers, repository, persistence, target } = await projectMoveFixture();
    persistence.saveMetadata.mockImplementationOnce(async () => undefined).mockRejectedValueOnce(new Error('Cannot save pin'));
    await expect(conversations.setConversationsPlacement(workers, { projectId: target.id, isPinned: false }))
      .rejects.toThrow('Cannot save pin');
    expect(repository.getSummary(root)).toMatchObject({ projectId: target.id, isPinned: true });
    expect(workers.map(id => repository.getSummary(id)?.isPinned).sort()).toEqual([false, true]);
    await conversations.setConversationsPlacement(workers, { projectId: target.id, isPinned: false });
    for (const worker of workers) expect(repository.getSummary(worker)?.isPinned).toBe(false);
  });

  it('refuses a project move through a worker if a synced task folder would alias project memory', async () => {
    const { conversations, projects, repository } = await fixture({ conversations: [
      { ...conversation('owner'), chatRole: 'orchestrator', taskFolderPath: 'Research' },
      {
        ...conversation('worker'), chatRole: 'worker', orchestratorId: 'owner', isPinned: true,
        origin: { kind: 'session-tool', conversationId: 'owner' },
      },
    ] });
    const project = await projects.create({ name: 'Project', instructions: '', memoryPath: 'research/task.md' });
    await expect(conversations.setConversationsPlacement(['worker'], { projectId: project.id, isPinned: false }))
      .rejects.toThrow(/research\/task.md/i);
    expect(repository.getSummary('owner')?.projectId).toBeUndefined();
    expect(repository.getSummary('worker')?.isPinned).toBe(true);
  });

  it('moves and unpins several sessions with one write each and one list change, and publishes once when refused', async () => {
    const { projects, repository, conversations, persistence, onConversationListChanged } = await fixture({
      conversations: ['first', 'second', 'third'].map(id => ({ ...conversation(id), isPinned: true })),
    });
    const target = await projects.create({ name: 'Target', instructions: '', memoryPath: 'Target.md' });

    await conversations.setConversationsPlacement(['first', 'second', 'third'], { projectId: target.id, isPinned: false });
    expect(['first', 'second', 'third'].map(id => repository.getMetadataSync(id))).toEqual([
      expect.objectContaining({ projectId: target.id, isPinned: false }),
      expect.objectContaining({ projectId: target.id, isPinned: false }),
      expect.objectContaining({ projectId: target.id, isPinned: false }),
    ]);
    expect(persistence.saveMetadata).toHaveBeenCalledTimes(3);
    expect(onConversationListChanged).toHaveBeenCalledTimes(1);

    await expect(conversations.setConversationsPlacement(['first', 'second'], { projectId: 'deleted-project' }))
      .rejects.toThrow('Unknown project: deleted-project');
    expect(repository.getMetadataSync('first')?.projectId).toBe(target.id);
    expect(onConversationListChanged).toHaveBeenCalledTimes(2);
  });
});


it.each([false, true])('reads committed project memory after a pending relocation settles (save fails: %s)', async failSave => {
  const { projects, store, vault } = await fixture();
  const project = await projects.create({ name: 'Release', instructions: '', memoryPath: 'Release/MEMORY.md' });
  const original = await projects.readMemory(project.id);
  if ('missing' in original) throw new Error('Expected the newly created memory file');
  await projects.saveMemory(project.id, 'Release notes', original.revision);
  let finishSave!: () => void;
  let enteredSave!: () => void;
  const saving = new Promise<void>(resolve => { enteredSave = resolve; });
  const save = store.save.bind(store);
  vi.spyOn(store, 'save').mockImplementationOnce(async record => {
    enteredSave();
    await new Promise<void>(resolve => { finishSave = resolve; });
    if (failSave) throw new Error('Record save failed');
    await save(record);
  });
  const relocation = projects.update(project.id, { memoryPath: 'Archive/MEMORY.md' });
  const outcome = relocation.then(() => undefined, error => error);
  await saving;
  expect(await readFile(vault, 'Release/MEMORY.md')).toBeUndefined();
  let readSettled = false;
  const read = projects.readMemory(project.id).then(value => { readSettled = true; return value; });
  // Join an actual event-loop turn while the record commit is still blocked.
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  const settledBeforeCommit = readSettled;
  finishSave();
  await outcome;
  const result = await read;
  expect(settledBeforeCommit).toBe(false);
  expect(result).toMatchObject({ content: 'Release notes' });
  expect(projects.get(project.id)?.memoryPath).toBe(failSave ? 'Release/MEMORY.md' : 'Archive/MEMORY.md');
});

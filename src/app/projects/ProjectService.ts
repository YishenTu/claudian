import { randomUUID } from 'node:crypto';

import { PROJECTS_PATH } from '@/core/bootstrap/storagePaths';
import {
  hasWindowsDeviceName,
  isTaskNotePath,
  normalizeProjectMemoryPath,
  projectMemoryFolderOf,
} from '@/core/path/ProjectMemoryPath';
import { ManagedResourceCollisionError, type VaultFileAdapter } from '@/core/storage/VaultFileAdapter';
import {
  type ProjectCreateInput,
  ProjectMemoryConflictError,
  type ProjectMemoryContent,
  type ProjectMemoryOperations,
  ProjectMemoryPathInvalidError,
  ProjectMemoryPathTakenError,
  type ProjectMemoryReadResult,
  type ProjectMemorySaveOptions,
  type ProjectMutations,
  type ProjectReader,
  type ProjectRecord,
  type ProjectUpdatePatch,
  TaskNoteConflictError,
} from '@/core/types';
import { contentDigest } from '@/utils/contentDigest';
import { SerialQueue } from '@/utils/SerialQueue';

import type { ProjectStore } from './ProjectStore';

export interface ProjectServiceDeps {
  readonly store: Pick<ProjectStore, 'save' | 'remove'>;
  /** Consult the conversation owner only when a new memory path could claim a collaboration's task note. */
  readonly isTaskFolder?: (folder: string) => Promise<boolean>;
  readonly memory: Pick<
    VaultFileAdapter,
    | 'ensureManagedFolder'
    | 'moveManagedFile'
    | 'readManagedFile'
    | 'removeManagedFile'
    | 'removeManagedFolderIfEmpty'
    | 'stat'
    | 'trash'
    | 'verifyManagedPath'
    | 'writeManagedFile'
  >;
}

/**
 * Sole owner of project records and their memory files. Record and memory writes serialize across all projects, since
 * memory paths are owned across projects: a path one project claims is taken for the others. Membership stays on each
 * conversation and is written through the conversation owner.
 */
export class ProjectService implements ProjectReader, ProjectMutations, ProjectMemoryOperations {
  readonly #records = new Map<string, ProjectRecord>();
  readonly #listeners = new Set<() => void>();
  readonly #queue = new SerialQueue();

  constructor(records: readonly ProjectRecord[], private readonly deps: ProjectServiceDeps) {
    for (const record of records) this.#records.set(record.id, record);
  }

  list(): readonly ProjectRecord[] {
    return Array.from(this.#records.values());
  }

  get(id: string | undefined): ProjectRecord | null {
    return id === undefined ? null : this.#records.get(id) ?? null;
  }

  onChanged(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** A folder's Task.md and project memory share one path namespace. Hold the queue through the folder commit. */
  writeTaskFolder(change: () => Promise<void>): Promise<void> {
    return this.#enqueue(change);
  }

  async create(input: ProjectCreateInput): Promise<ProjectRecord> {
    const name = requireName(input.name);
    const id = randomUUID();
    const record: ProjectRecord = {
      id,
      name,
      instructions: input.instructions,
      memoryPath: requireNewMemoryPath(requireMemoryPath(input.memoryPath)),
      ...(input.icon?.trim() ? { icon: input.icon.trim() } : {}),
      ...(input.color ? { color: input.color } : {}),
      isPinned: false,
      isArchived: false,
      createdAt: Date.now(),
    };
    return this.#enqueue(async () => {
      await this.#assertMemoryAvailable(record.memoryPath, id);
      if (!await this.#createMemory(record.memoryPath, renderProjectMemoryTemplate(name))) {
        throw new ProjectMemoryPathTakenError(record.memoryPath);
      }
      try {
        await this.deps.store.save(record);
      } catch (error) {
        // Best effort: the file is this attempt's own, and leaving it would block a retry at the same path.
        await this.deps.memory.removeManagedFile(record.memoryPath).catch(() => undefined);
        throw error;
      }
      this.#records.set(id, record);
      this.#publish();
      return record;
    });
  }

  async update(id: string, patch: ProjectUpdatePatch): Promise<void> {
    const name = patch.name !== undefined ? requireName(patch.name) : undefined;
    const requestedPath = patch.memoryPath !== undefined ? requireMemoryPath(patch.memoryPath) : undefined;
    const icon = patch.icon !== undefined ? patch.icon?.trim() ?? '' : undefined;
    return this.#enqueue(async () => {
      const record = this.#records.get(id);
      if (!record) return;
      const { icon: currentIcon, color: currentColor, ...rest } = record;
      const nextIcon = icon !== undefined ? icon : currentIcon;
      const nextColor = patch.color !== undefined ? patch.color : currentColor;
      const updated: ProjectRecord = {
        ...rest,
        ...(name !== undefined ? { name } : {}),
        ...(patch.instructions !== undefined ? { instructions: patch.instructions } : {}),
        ...(requestedPath !== undefined ? { memoryPath: requestedPath } : {}),
        ...(nextIcon ? { icon: nextIcon } : {}),
        ...(nextColor ? { color: nextColor } : {}),
      };
      if (
        updated.name === record.name
        && updated.instructions === record.instructions
        && updated.memoryPath === record.memoryPath
        && updated.icon === record.icon
        && updated.color === record.color
      ) {
        return;
      }
      if (updated.memoryPath !== record.memoryPath) {
        requireNewMemoryPath(updated.memoryPath);
        await this.#assertMemoryAvailable(updated.memoryPath, id);
      }
      const preserveSource = this.#isClaimed(record.memoryPath, id);
      const relocated = updated.memoryPath !== record.memoryPath
        && await this.#relocateMemory(record.memoryPath, updated.memoryPath, preserveSource);
      try {
        await this.deps.store.save(updated);
      } catch (error) {
        // Best effort: restore a moved file, or remove only our copy when the source is still shared.
        if (relocated) {
          if (preserveSource) {
            await this.deps.memory.removeManagedFile(updated.memoryPath).catch(() => undefined);
          } else {
            await this.deps.memory.moveManagedFile(updated.memoryPath, record.memoryPath).catch(() => undefined);
          }
        }
        throw error;
      }
      this.#records.set(id, updated);
      this.#publish();
    });
  }

  setPinned(id: string, pinned: boolean): Promise<void> {
    return this.#commit(id, record => (
      record.isPinned === pinned || (pinned && record.isArchived) ? record : { ...record, isPinned: pinned }
    ));
  }

  setArchived(id: string, archived: boolean): Promise<void> {
    return this.#commit(id, record => (
      record.isArchived === archived && (!archived || !record.isPinned)
        ? record
        : { ...record, isArchived: archived, ...(archived ? { isPinned: false } : {}) }
    ));
  }

  /**
   * Removes the record, then moves its memory file to the trash and removes its folder inside the projects folder
   * once empty. Member ids stay on their conversations until cleared; readers resolve them through `get`, so they
   * already count as no project.
   */
  delete(id: string): Promise<void> {
    return this.#enqueue(async () => {
      const record = this.#records.get(id);
      if (!record) return;
      await this.deps.store.remove(id);
      this.#records.delete(id);
      this.#publish();
      // Another live project may still record the same file, as overlapping records from an earlier version or a
      // synced device can; it keeps the file.
      if (this.#isClaimed(record.memoryPath, id)) return;
      // Best effort: the project is gone either way, and a leftover file blocks nothing.
      try {
        await this.deps.memory.trash(record.memoryPath);
        const folder = projectMemoryFolderOf(record.memoryPath);
        if (folder.startsWith(`${PROJECTS_PATH}/`)) await this.deps.memory.removeManagedFolderIfEmpty(folder);
      } catch {
        // Kept in place.
      }
    });
  }

  async readMemory(id: string): Promise<ProjectMemoryReadResult> {
    return this.#enqueue(() => this.#readMemory(this.#require(id).memoryPath));
  }

  saveMemory(
    id: string,
    content: string,
    expectedRevision: string,
    options: ProjectMemorySaveOptions = {},
  ): Promise<ProjectMemoryContent> {
    return this.#enqueue(async () => {
      const { memoryPath } = this.#require(id);
      if (!options.overwrite) {
        const current = await this.#readMemory(memoryPath);
        if ('missing' in current || current.revision !== expectedRevision) {
          throw new ProjectMemoryConflictError(id);
        }
      }
      await this.#ensureFolderOf(memoryPath);
      await this.deps.memory.writeManagedFile(memoryPath, content);
      return this.#snapshot(memoryPath, content);
    });
  }

  recreateMemory(id: string): Promise<ProjectMemoryContent> {
    return this.#enqueue(async () => {
      const record = this.#require(id);
      const content = renderProjectMemoryTemplate(record.name);
      // The file may have reappeared (sync, undo) since it was reported missing; never replace it.
      if (await this.#createMemory(record.memoryPath, content)) return this.#snapshot(record.memoryPath, content);
      const current = await this.#readMemory(record.memoryPath);
      if ('missing' in current) throw new Error(`Could not recreate project memory: ${record.memoryPath}`);
      return current;
    });
  }

  /** Waits for queued writes; later notifications reach no listener. */
  async dispose(): Promise<void> {
    this.#listeners.clear();
    await this.#queue.settled();
  }

  #commit(id: string, next: (record: ProjectRecord) => ProjectRecord): Promise<void> {
    return this.#enqueue(async () => {
      const record = this.#records.get(id);
      if (!record) return;
      const updated = next(record);
      if (updated === record) return;
      await this.deps.store.save(updated);
      this.#records.set(id, updated);
      this.#publish();
    });
  }

  async #assertMemoryAvailable(memoryPath: string, id: string): Promise<void> {
    if (this.#isClaimed(memoryPath, id)) throw new ProjectMemoryPathTakenError(memoryPath);
    if (isTaskNotePath(memoryPath) && await this.deps.isTaskFolder?.(projectMemoryFolderOf(memoryPath))) {
      throw new TaskNoteConflictError(memoryPath);
    }
  }

  /**
   * Whether another live project records this memory path. Its file may be missing, but recreating it there would
   * give two projects one file. Paths compare case-insensitively, as they name one file on most vaults.
   */
  #isClaimed(memoryPath: string, exceptId: string): boolean {
    const path = memoryPath.toLowerCase();
    for (const record of this.#records.values()) {
      if (record.id !== exceptId && record.memoryPath.toLowerCase() === path) return true;
    }
    return false;
  }

  #require(id: string): ProjectRecord {
    const record = this.#records.get(id);
    if (!record) throw new Error(`Unknown project: ${id}`);
    return record;
  }

  /**
   * Writes a new memory file, creating its folders, and reports false when a file is already at the path. A file
   * another writer creates after the check may be replaced.
   */
  async #createMemory(memoryPath: string, content: string): Promise<boolean> {
    if (await this.#memoryExists(memoryPath)) return false;
    await this.#ensureFolderOf(memoryPath);
    await this.deps.memory.writeManagedFile(memoryPath, content);
    return true;
  }

  /** Relocates existing memory, keeping a copy for other owners; a missing file is only repointed. */
  async #relocateMemory(source: string, target: string, preserveSource: boolean): Promise<boolean> {
    const targetExists = await this.#memoryExists(target);
    const sourceExists = await this.#memoryExists(source);
    if (!sourceExists) {
      if (targetExists) throw new ProjectMemoryPathTakenError(target);
      return false;
    }
    if (preserveSource) {
      if (!await this.#createMemory(target, await this.deps.memory.readManagedFile(source))) {
        throw new ProjectMemoryPathTakenError(target);
      }
      return true;
    }
    await this.#ensureFolderOf(target);
    try {
      await this.deps.memory.moveManagedFile(source, target);
    } catch (error) {
      if (error instanceof ManagedResourceCollisionError) throw new ProjectMemoryPathTakenError(target, { cause: error });
      throw error;
    }
    return true;
  }

  #memoryExists(memoryPath: string): Promise<boolean> {
    return this.deps.memory.verifyManagedPath(memoryPath, { expectedType: 'file', allowMissing: true });
  }

  /** Creates the folder holding the memory file; the vault root needs none. */
  async #ensureFolderOf(memoryPath: string): Promise<void> {
    const folder = projectMemoryFolderOf(memoryPath);
    if (folder) await this.deps.memory.ensureManagedFolder(folder);
  }

  async #readMemory(memoryPath: string): Promise<ProjectMemoryReadResult> {
    if (!await this.#memoryExists(memoryPath)) return { missing: true };
    return this.#snapshot(memoryPath, await this.deps.memory.readManagedFile(memoryPath));
  }

  async #snapshot(memoryPath: string, content: string): Promise<ProjectMemoryContent> {
    const stat = await this.deps.memory.stat(memoryPath);
    return {
      content,
      revision: contentDigest(content),
      modifiedAt: stat?.mtime ?? null,
    };
  }

  #publish(): void {
    for (const listener of Array.from(this.#listeners)) {
      try {
        listener();
      } catch {
        // A failing projection never rolls back a committed project change.
      }
    }
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    return this.#queue.run(operation);
  }
}

export function renderProjectMemoryTemplate(name: string): string {
  return `# ${name}\n\n## Goal\n\n## Requirements\n\n## Decisions\n\n## State\n\n## Open questions\n\n## Dead ends\n`;
}

function requireName(value: string): string {
  const name = value.trim();
  if (!name) throw new Error('Project name is required');
  return name;
}

function requireMemoryPath(value: string): string {
  const memoryPath = normalizeProjectMemoryPath(value);
  if (memoryPath === null) throw new ProjectMemoryPathInvalidError(value);
  return memoryPath;
}

/** A path a project newly takes must be creatable on every platform; an already recorded one is kept as is. */
function requireNewMemoryPath(memoryPath: string): string {
  if (hasWindowsDeviceName(memoryPath)) throw new ProjectMemoryPathInvalidError(memoryPath);
  return memoryPath;
}

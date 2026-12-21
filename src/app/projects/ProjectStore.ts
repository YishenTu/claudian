import { PROJECTS_PATH } from '@/core/bootstrap/storagePaths';
import { normalizeProjectMemoryPath } from '@/core/path/ProjectMemoryPath';
import { isProjectColor, type ProjectRecord } from '@/core/types';

import { type RecordFileAdapter, RecordStore } from '../storage/RecordStore';

export class ProjectStore extends RecordStore<ProjectRecord> {
  constructor(adapter: RecordFileAdapter) {
    super(adapter, PROJECTS_PATH, decodeProjectRecord);
  }

  override async save(record: ProjectRecord): Promise<void> {
    const persisted: ProjectRecord = {
      id: record.id,
      name: record.name,
      instructions: record.instructions,
      memoryPath: record.memoryPath,
      ...(record.icon ? { icon: record.icon } : {}),
      ...(record.color ? { color: record.color } : {}),
      isPinned: record.isPinned,
      isArchived: record.isArchived,
      createdAt: record.createdAt,
    };
    await super.save(persisted);
  }
}

function decodeProjectRecord(value: unknown, expectedId: string): ProjectRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const memoryPath = typeof raw.memoryPath === 'string' ? normalizeProjectMemoryPath(raw.memoryPath) : null;
  if (
    raw.id !== expectedId
    || typeof raw.name !== 'string'
    || typeof raw.instructions !== 'string'
    || memoryPath === null
    || typeof raw.createdAt !== 'number'
    || !Number.isFinite(raw.createdAt)
  ) {
    return null;
  }
  return {
    id: expectedId,
    name: raw.name,
    instructions: raw.instructions,
    memoryPath,
    ...(typeof raw.icon === 'string' && raw.icon ? { icon: raw.icon } : {}),
    ...(isProjectColor(raw.color) ? { color: raw.color } : {}),
    isPinned: raw.isPinned === true && raw.isArchived !== true,
    isArchived: raw.isArchived === true,
    createdAt: raw.createdAt,
  };
}

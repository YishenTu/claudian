import { testDate } from '@test/helpers/testClock';

import type { ProjectMemoryOperations, ProjectMutations, ProjectReader, ProjectRecord } from '@/core/types';

export function projectRecord(overrides: Partial<ProjectRecord> & Pick<ProjectRecord, 'id'>): ProjectRecord {
  return {
    name: `Project ${overrides.id}`,
    instructions: `Instructions for ${overrides.id}`,
    memoryPath: `.claudian/projects/${overrides.id}.md`,
    isPinned: false,
    isArchived: false,
    createdAt: testDate().getTime(),
    ...overrides,
  };
}

/** Live project records behind the reader port; tests edit and delete them between turns. */
export function createProjectsFake(records: readonly ProjectRecord[] = []): ProjectReader & ProjectMutations & ProjectMemoryOperations & {
  writeTaskFolder<T>(change: () => Promise<T>): Promise<T>;
  put(record: ProjectRecord): void;
  remove(id: string): void;
} {
  const live = new Map(records.map(record => [record.id, record]));
  const listeners = new Set<() => void>();
  const publish = () => { for (const listener of [...listeners]) listener(); };
  const unsupportedOperation = (): never => {
    throw new Error('This project fixture supports record reads; use the real project store for mutations or memory.');
  };
  return {
    create: unsupportedOperation,
    update: unsupportedOperation,
    setPinned: unsupportedOperation,
    setArchived: unsupportedOperation,
    delete: unsupportedOperation,
    readMemory: unsupportedOperation,
    saveMemory: unsupportedOperation,
    recreateMemory: unsupportedOperation,
    writeTaskFolder: change => change(),
    list: () => [...live.values()],
    get: id => (id === undefined ? null : live.get(id) ?? null),
    onChanged: listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    put: record => { live.set(record.id, record); publish(); },
    remove: id => { live.delete(id); publish(); },
  };
}

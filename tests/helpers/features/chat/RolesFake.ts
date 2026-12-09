import { testDate } from '@test/helpers/testClock';

import type { RoleMutations, RoleReader, RoleRecord } from '@/core/types';

export function roleRecord(overrides: Partial<RoleRecord> & Pick<RoleRecord, 'id'>): RoleRecord {
  const now = testDate().getTime();
  return {
    name: `Role ${overrides.id}`,
    description: `Description for ${overrides.id}`,
    instructions: `Instructions for ${overrides.id}`,
    providerId: 'claude',
    model: 'sonnet',
    order: 0,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

/** Live role records behind the reader port; tests can mutate records cleanly via `put`/`remove` or stub mutations. */
export function createRolesFake(records: readonly RoleRecord[] = []): RoleReader & RoleMutations & {
  put(record: RoleRecord): void;
  remove(id: string): void;
} {
  const live = new Map(records.map(record => [record.id, record]));
  const listeners = new Set<() => void>();
  const publish = () => {
    for (const listener of Array.from(listeners)) listener();
  };
  const unsupportedOperation = (): never => {
    throw new Error('This role fixture supports record reads; use the real role store for mutations.');
  };
  return {
    create: unsupportedOperation,
    update: unsupportedOperation,
    reorder: unsupportedOperation,
    setArchived: unsupportedOperation,
    delete: unsupportedOperation,
    list: () => [...live.values()],
    get: id => (id === undefined ? null : live.get(id) ?? null),
    onChanged: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    put: record => {
      live.set(record.id, record);
      publish();
    },
    remove: id => {
      live.delete(id);
      publish();
    },
  };
}

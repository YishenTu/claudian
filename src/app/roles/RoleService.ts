import { randomUUID } from 'node:crypto';

import { isValidSessionMetadataId } from '@/core/bootstrap/storagePaths';
import type {
  RoleCreateInput,
  RoleMutations,
  RoleReader,
  RoleRecord,
  RoleUpdatePatch,
} from '@/core/types';
import { SerialQueue } from '@/utils/SerialQueue';

import type { RoleStore } from './RoleStore';

export interface RoleServiceDeps {
  readonly store: Pick<RoleStore, 'save' | 'remove'>;
}

/**
 * Sole owner of role records. Writes serialize across all roles via `SerialQueue`.
 * Membership stays on each conversation and is written through the conversation owner.
 */
export class RoleService implements RoleReader, RoleMutations {
  readonly #records = new Map<string, RoleRecord>();
  readonly #listeners = new Set<() => void>();
  readonly #queue = new SerialQueue();

  constructor(records: readonly RoleRecord[], private readonly deps: RoleServiceDeps) {
    for (const record of records) this.#records.set(record.id, record);
  }

  list(): readonly RoleRecord[] {
    return Array.from(this.#records.values()).sort(
      (left, right) => (left.order - right.order)
        || (left.createdAt - right.createdAt)
        || left.name.localeCompare(right.name),
    );
  }

  get(id: string | undefined): RoleRecord | null {
    return id === undefined ? null : this.#records.get(id) ?? null;
  }

  onChanged(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  async create(input: RoleCreateInput): Promise<RoleRecord> {
    const name = requireNonEmpty(input.name, 'Role name is required');
    const providerId = requireNonEmpty(input.providerId, 'Role provider is required');
    const model = requireNonEmpty(input.model, 'Role model is required');
    const description = input.description?.trim() ?? '';
    const reasoning = optionalTrimmed(input.reasoning);
    const permissionMode = optionalTrimmed(input.permissionMode);
    const icon = optionalTrimmed(input.icon);

    return this.#enqueue(async () => {
      const requestedId = input.id?.trim();
      const id = requestedId && isValidSessionMetadataId(requestedId) && !this.#records.has(requestedId)
        ? requestedId
        : randomUUID();
      const nextOrder = Math.max(-1, ...Array.from(this.#records.values(), record => record.order)) + 1;
      const now = Date.now();
      const record: RoleRecord = {
        id,
        name,
        description,
        instructions: input.instructions,
        providerId,
        model,
        ...(reasoning ? { reasoning } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(icon ? { icon } : {}),
        ...(input.color ? { color: input.color } : {}),
        order: nextOrder,
        isArchived: false,
        createdAt: now,
        updatedAt: now,
      };
      await this.deps.store.save(record);
      this.#records.set(id, record);
      this.#publish();
      return record;
    });
  }

  async update(id: string, patch: RoleUpdatePatch): Promise<void> {
    const name = patch.name !== undefined ? requireNonEmpty(patch.name, 'Role name is required') : undefined;
    const providerId = patch.providerId !== undefined ? requireNonEmpty(patch.providerId, 'Role provider is required') : undefined;
    const model = patch.model !== undefined ? requireNonEmpty(patch.model, 'Role model is required') : undefined;
    const description = patch.description !== undefined ? patch.description.trim() : undefined;
    const reasoning = patch.reasoning !== undefined ? optionalTrimmed(patch.reasoning ?? undefined) : undefined;
    const permissionMode = patch.permissionMode !== undefined ? optionalTrimmed(patch.permissionMode ?? undefined) : undefined;
    const icon = patch.icon !== undefined ? optionalTrimmed(patch.icon ?? undefined) : undefined;

    return this.#enqueue(async () => {
      const record = this.#records.get(id);
      if (!record) return;
      const {
        reasoning: currentReasoning,
        permissionMode: currentPermissionMode,
        icon: currentIcon,
        color: currentColor,
        ...rest
      } = record;
      const nextReasoning = patch.reasoning !== undefined ? reasoning : currentReasoning;
      const nextPermissionMode = patch.permissionMode !== undefined ? permissionMode : currentPermissionMode;
      const nextIcon = patch.icon !== undefined ? icon : currentIcon;
      const nextColor = patch.color !== undefined ? (patch.color ?? undefined) : currentColor;

      const candidate: RoleRecord = {
        ...rest,
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(patch.instructions !== undefined ? { instructions: patch.instructions } : {}),
        ...(providerId !== undefined ? { providerId } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(patch.order !== undefined ? { order: patch.order } : {}),
        ...(nextReasoning ? { reasoning: nextReasoning } : {}),
        ...(nextPermissionMode ? { permissionMode: nextPermissionMode } : {}),
        ...(nextIcon ? { icon: nextIcon } : {}),
        ...(nextColor ? { color: nextColor } : {}),
      };
      if (
        candidate.name === record.name
        && candidate.description === record.description
        && candidate.instructions === record.instructions
        && candidate.providerId === record.providerId
        && candidate.model === record.model
        && candidate.reasoning === record.reasoning
        && candidate.permissionMode === record.permissionMode
        && candidate.icon === record.icon
        && candidate.color === record.color
        && candidate.order === record.order
      ) {
        return;
      }
      const updated: RoleRecord = { ...candidate, updatedAt: Date.now() };
      await this.deps.store.save(updated);
      this.#records.set(id, updated);
      this.#publish();
    });
  }

  reorder(orderedIds: readonly string[]): Promise<void> {
    return this.#enqueue(async () => {
      const currentList = this.list();
      const byId = new Map(currentList.map(record => [record.id, record]));
      const ordered: RoleRecord[] = [];
      const seen = new Set<string>();
      for (const id of orderedIds) {
        if (seen.has(id)) continue;
        const record = byId.get(id);
        if (record) {
          ordered.push(record);
          seen.add(id);
        }
      }
      for (const record of currentList) {
        if (!seen.has(record.id)) ordered.push(record);
      }

      const now = Date.now();
      let changed = false;
      for (const [index, record] of ordered.entries()) {
        if (record.order === index) continue;
        const updated: RoleRecord = { ...record, order: index, updatedAt: now };
        await this.deps.store.save(updated);
        this.#records.set(record.id, updated);
        changed = true;
      }
      if (changed) this.#publish();
    });
  }

  setArchived(id: string, archived: boolean): Promise<void> {
    return this.#enqueue(async () => {
      const record = this.#records.get(id);
      if (!record || record.isArchived === archived) return;
      const updated: RoleRecord = { ...record, isArchived: archived, updatedAt: Date.now() };
      await this.deps.store.save(updated);
      this.#records.set(id, updated);
      this.#publish();
    });
  }

  delete(id: string): Promise<void> {
    return this.#enqueue(async () => {
      if (!this.#records.has(id)) return;
      await this.deps.store.remove(id);
      this.#records.delete(id);
      this.#publish();
    });
  }

  /** Waits for queued writes; later notifications reach no listener. */
  async dispose(): Promise<void> {
    this.#listeners.clear();
    await this.#queue.settled();
  }

  #publish(): void {
    for (const listener of Array.from(this.#listeners)) {
      try {
        listener();
      } catch {
        // A failing projection never rolls back a committed role change.
      }
    }
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    return this.#queue.run(operation);
  }
}

function requireNonEmpty(value: string, message: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(message);
  return trimmed;
}

function optionalTrimmed(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

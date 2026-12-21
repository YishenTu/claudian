import { randomUUID } from 'node:crypto';

import { type Profile, type ProfileInput, ProfileNameError, type Profiles } from '@/core/types/profile';
import { SerialQueue } from '@/utils/SerialQueue';

import type { ProfileStore } from './ProfileStore';

export class ProfileService implements Profiles {
  readonly #records = new Map<string, Profile>();
  readonly #queue = new SerialQueue();

  constructor(records: readonly Profile[], private readonly store: ProfileStore) {
    for (const record of records) this.#records.set(record.id, record);
  }

  list(): readonly Profile[] {
    return [...this.#records.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  get(id: string | undefined): Profile | null {
    return id ? this.#records.get(id) ?? null : null;
  }

  save(input: ProfileInput): Promise<Profile> {
    return this.#queue.run(async () => {
      const name = input.name.trim();
      if (!name) throw new ProfileNameError('required');
      if (this.list().some(item => item.id !== input.id && item.name.toLowerCase() === name.toLowerCase())) {
        throw new ProfileNameError('duplicate');
      }
      if (input.id !== undefined && !this.get(input.id)) throw new Error('Unknown profile');
      const { description, prompt, providerId, model, reasoning, permissionMode } = input;
      const record = { id: input.id ?? randomUUID(), name, description, prompt, providerId, model, reasoning, permissionMode };
      await this.store.save(record);
      this.#records.set(record.id, record);
      return record;
    });
  }

  remove(id: string): Promise<void> {
    return this.#queue.run(async () => {
      if (!this.get(id)) return;
      await this.store.remove(id);
      this.#records.delete(id);
    });
  }

  async dispose(): Promise<void> {
    await this.#queue.settled();
  }
}

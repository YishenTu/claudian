import { randomUUID } from 'node:crypto';

import { type Profile, type ProfileInput, type ProfileLookup, ProfileNameError, type Profiles } from '@/core/types/Profile';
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

  lookupByName(name: string): ProfileLookup {
    const key = name.trim().toLowerCase();
    let match: Profile | undefined;
    for (const profile of this.#records.values()) {
      if (profile.name.toLowerCase() !== key) continue;
      if (match) return { status: 'ambiguous' };
      match = profile;
    }
    return match ? { status: 'found', profile: match } : { status: 'missing' };
  }

  save(input: ProfileInput): Promise<Profile> {
    return this.#queue.run(async () => {
      const name = input.name.trim();
      if (!name) throw new ProfileNameError('required');
      const existing = this.lookupByName(name);
      if (existing.status === 'ambiguous' || (existing.status === 'found' && existing.profile.id !== input.id)) {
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

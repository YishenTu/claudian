import { randomUUID } from 'node:crypto';

import { type Profile, type ProfileInput, type ProfileLookup, type ProfileMove, ProfileNameError, type Profiles } from '@/core/types/Profile';
import type { ClaudianSettings } from '@/core/types/settings';
import { SerialQueue } from '@/utils/SerialQueue';

import type { SettingsCoordinator } from '../settings/SettingsCoordinator';
import type { ProfileStore } from './ProfileStore';

export class ProfileService implements Profiles {
  readonly #records = new Map<string, Profile>();
  readonly #queue = new SerialQueue();

  constructor(
    records: readonly Profile[],
    private readonly store: ProfileStore,
    private readonly settings: SettingsCoordinator<ClaudianSettings>,
  ) {
    for (const record of records) this.#records.set(record.id, record);
  }

  list(): readonly Profile[] {
    return this.#ordered(this.settings.getCommittedSettings().profileOrder);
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

  move(id: string, to: ProfileMove): Promise<void> {
    return this.settings.mutateConditionally((settings) => {
      const ids = this.#ordered(settings.profileOrder).map(profile => profile.id);
      const from = ids.indexOf(id);
      if (from < 0) return false;
      ids.splice(from, 1);
      let index: number;
      if ('offset' in to) {
        index = from + to.offset;
        if (index < 0 || index > ids.length) return false;
      } else {
        const target = ids.indexOf(to.targetId);
        if (target < 0) return false;
        index = to.placement === 'before' ? target : target + 1;
      }
      ids.splice(index, 0, id);
      settings.profileOrder = ids;
      return true;
    });
  }

  #ordered(order: readonly string[] = []): Profile[] {
    const positions = new Map(order.map((id, index) => [id, index]));
    const position = (profile: Profile) => positions.get(profile.id) ?? order.length;
    return [...this.#records.values()].sort((a, b) => position(a) - position(b) || a.name.localeCompare(b.name));
  }

  async dispose(): Promise<void> {
    await this.#queue.settled();
  }
}

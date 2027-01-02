import { randomUUID } from 'node:crypto';

import { getChatSettingsSnapshot } from '@/core/providers/ChatSettings';
import { resolveNewConversationModel } from '@/core/providers/conversationModel';
import { profileSetupFromChat } from '@/core/providers/ProfileResolution';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { type Profile, type ProfileInput, type ProfileLookup, type ProfileMove, ProfileNameError, type Profiles } from '@/core/types/Profile';
import { type ClaudianSettings, SettingsPostCommitError } from '@/core/types/settings';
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
    private readonly onRemoved?: (id: string) => void,
  ) {
    for (const record of records) this.#records.set(record.id, record);
  }

  /** A saved preference may arrive before the profile during sync. Never replace it on startup. */
  async initialize(settings: ClaudianSettings): Promise<boolean> {
    if (settings.newChatProfileId) return false;
    const initial = this.#ordered(settings.profileOrder)[0] ?? await this.#createDefault(settings.newChatProfileId === undefined, settings);
    if (!initial) return false;
    settings.newChatProfileId = initial.id;
    return true;
  }

  async #createDefault(upgrade: boolean, settings: Readonly<ClaudianSettings>): Promise<Profile | undefined> {
    const selection = resolveNewConversationModel(upgrade ? settings : { ...settings, lastSelectedChatModel: null });
    if (!selection) return undefined;
    const { providerId, model } = selection;
    const setup = profileSetupFromChat(providerId, getChatSettingsSnapshot(settings, providerId, model));
    const profile = {
      ...setup, id: randomUUID(), name: 'Default', description: '', prompt: '',
      permissionMode: upgrade ? setup.permissionMode : ProviderRegistry.getModelPolicy(providerId).permissionModes?.fallbackValue ?? null,
    };
    await this.store.save(profile);
    this.#records.set(profile.id, profile);
    return profile;
  }

  setPreferences(newChatProfileId: string, delegationFallbackProfileId?: string): Promise<void> {
    return this.#queue.run(async () => {
      if (!this.get(newChatProfileId) || (delegationFallbackProfileId !== undefined && !this.get(delegationFallbackProfileId))) {
        throw new Error('Unknown profile');
      }
      await this.settings.mutate(settings => {
        settings.newChatProfileId = newChatProfileId;
        if (delegationFallbackProfileId) settings.delegationFallbackProfileId = delegationFallbackProfileId;
        else delete settings.delegationFallbackProfileId;
      });
    });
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
      const record = this.get(id);
      if (!record) return;
      await this.store.remove(id);
      this.#records.delete(id);
      const saved = this.settings.getCommittedSettings();
      if (saved.newChatProfileId === id || saved.delegationFallbackProfileId === id) {
        let replacement: Profile | undefined;
        try {
          await this.settings.mutate(async settings => {
            if (settings.newChatProfileId === id) {
              const next = this.#ordered(settings.profileOrder)[0];
              if (!next) replacement = await this.#createDefault(false, settings);
              settings.newChatProfileId = next?.id ?? replacement?.id ?? null;
            }
            if (settings.delegationFallbackProfileId === id) delete settings.delegationFallbackProfileId;
          });
        } catch (error) {
          if (error instanceof SettingsPostCommitError) {
            this.onRemoved?.(id);
          } else {
            await this.store.save(record);
            this.#records.set(id, record);
            if (replacement) {
              await this.store.remove(replacement.id);
              this.#records.delete(replacement.id);
            }
          }
          throw error;
        }
      }
      this.onRemoved?.(id);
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

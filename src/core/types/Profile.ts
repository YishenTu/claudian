export interface ProfileSetup {
  readonly providerId: string;
  readonly model: string;
  readonly reasoning: string | null;
  readonly permissionMode: string | null;
}

export interface ProfileSelection extends ProfileSetup {
  readonly id: string;
}

export interface Profile extends ProfileSelection {
  readonly name: string;
  readonly description: string;
  readonly prompt: string;
}

export type ProfileInput = Omit<Profile, 'id'> & { id?: string };

export type ProfileLookup =
  | { status: 'found'; profile: Profile }
  | { status: 'missing' }
  | { status: 'ambiguous' };

/** Where a profile moves in the user's order: next to another one, or one place earlier or later. */
export type ProfileMove =
  | { readonly targetId: string; readonly placement: 'before' | 'after' }
  | { readonly offset: -1 | 1 };

export interface Profiles {
  /** Profiles in the user's order. */
  list(): readonly Profile[];
  get(id: string | undefined): Profile | null;
  lookupByName(name: string): ProfileLookup;
  setPreference(key: 'newChatProfileId' | 'delegationFallbackProfileId', id: string | undefined): Promise<void>;
  save(input: ProfileInput): Promise<Profile>;
  remove(id: string): Promise<void>;
  move(id: string, to: ProfileMove): Promise<void>;
}

export class ProfileNameError extends Error {
  constructor(readonly reason: 'required' | 'duplicate') {
    super(reason);
  }
}

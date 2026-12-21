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

export interface Profiles {
  list(): readonly Profile[];
  get(id: string | undefined): Profile | null;
  lookupByName(name: string): ProfileLookup;
  save(input: ProfileInput): Promise<Profile>;
  remove(id: string): Promise<void>;
}

export class ProfileNameError extends Error {
  constructor(readonly reason: 'required' | 'duplicate') {
    super(reason);
  }
}

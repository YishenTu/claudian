export interface ProfileSetup {
  readonly providerId: string;
  readonly model: string;
  readonly reasoning: string | null;
  readonly permissionMode: string;
}

export interface Profile extends ProfileSetup {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly prompt: string;
}

export type ProfileInput = Omit<Profile, 'id'> & { id?: string };

export interface Profiles {
  list(): readonly Profile[];
  get(id: string | undefined): Profile | null;
  save(input: ProfileInput): Promise<Profile>;
  remove(id: string): Promise<void>;
}

export class ProfileNameError extends Error {
  constructor(readonly reason: 'required' | 'duplicate') {
    super(reason);
  }
}

import { PROFILES_PATH } from '@/core/bootstrap/storagePaths';
import type { Profile } from '@/core/types/Profile';

import { type RecordFileAdapter, RecordStore } from '../storage/RecordStore';

export class ProfileStore extends RecordStore<Profile> {
  constructor(adapter: RecordFileAdapter) {
    super(adapter, PROFILES_PATH, decodeProfile);
  }
}

function decodeProfile(value: unknown, id: string): Profile | null {
  if (!value || typeof value !== 'object') return null;
  const { id: storedId, name, description, prompt = '', providerId, model, reasoning, permissionMode } = value as Record<string, unknown>;
  if (storedId !== id || typeof name !== 'string' || !name.trim()
    || typeof description !== 'string' || typeof prompt !== 'string'
    || typeof providerId !== 'string' || !providerId || typeof model !== 'string' || !model
    || (permissionMode !== null && typeof permissionMode !== 'string')
    || (reasoning !== null && typeof reasoning !== 'string')) return null;
  return { id, name: name.trim(), description, prompt, providerId, model, reasoning, permissionMode };
}

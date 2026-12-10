import type { ProjectColor } from './project';
import type { ProviderId } from './provider';

/**
 * A reusable persona/cast preset binding a CLI provider, model, optional reasoning/permission defaults,
 * and role-specific system instructions. Membership lives on each conversation's `roleId` and is written
 * through the conversation owner.
 */
export interface RoleRecord {
  /** Names the record file, so it passes the same safe-segment check as session ids (`isValidSessionMetadataId`). */
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly providerId: ProviderId;
  readonly model: string;
  readonly reasoning?: string;
  readonly permissionMode?: string;
  /** Obsidian icon id (as listed by `getIconIds`); omitted falls back to the role default icon. */
  readonly icon?: string;
  /** Theme color that tints the role badge; absent leaves it untinted. */
  readonly color?: ProjectColor;
  readonly order: number;
  readonly isArchived: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface RoleCreateInput {
  readonly id?: string;
  readonly name: string;
  readonly description?: string;
  readonly instructions: string;
  readonly providerId: ProviderId;
  readonly model: string;
  readonly reasoning?: string;
  readonly permissionMode?: string;
  readonly icon?: string;
  readonly color?: ProjectColor;
}

export interface RoleUpdatePatch {
  readonly name?: string;
  readonly description?: string;
  readonly instructions?: string;
  readonly providerId?: ProviderId;
  readonly model?: string;
  readonly reasoning?: string | null;
  readonly permissionMode?: string | null;
  readonly icon?: string | null;
  readonly color?: ProjectColor | null;
  readonly order?: number;
}

/**
 * Live role records. A conversation's `roleId` is meaningful only when `get` resolves it; null means no
 * role, so consumers never trust a raw id.
 */
export interface RoleReader {
  list(): readonly RoleRecord[];
  /** Undefined (no role id) resolves to null, like a missing or deleted role. */
  get(id: string | undefined): RoleRecord | null;
  /** Returns an unsubscribe function. */
  onChanged(listener: () => void): () => void;
}

export interface RoleMutations {
  create(input: RoleCreateInput): Promise<RoleRecord>;
  update(id: string, patch: RoleUpdatePatch): Promise<void>;
  reorder(orderedIds: readonly string[]): Promise<void>;
  setArchived(id: string, archived: boolean): Promise<void>;
  delete(id: string): Promise<void>;
}

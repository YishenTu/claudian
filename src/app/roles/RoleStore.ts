import { isValidSessionMetadataId, ROLES_PATH } from '@/core/bootstrap/storagePaths';
import type { VaultFileAdapter } from '@/core/storage/VaultFileAdapter';
import { isProjectColor, type RoleRecord } from '@/core/types';
import { mapWithConcurrency } from '@/utils/concurrency';

export type RoleFileAdapter = Pick<
  VaultFileAdapter,
  'ensureManagedFolder' | 'listManagedFolderEntries' | 'readManagedFile' | 'removeManagedFile' | 'verifyManagedPath' | 'writeManagedFile'
>;

export interface RoleStoreLoadResult {
  readonly records: RoleRecord[];
  /** Files skipped because they could not be read or decoded; they are left untouched. */
  readonly invalidCount: number;
}

const RECORD_SUFFIX = '.json';
const ROLE_READ_CONCURRENCY = 8;

/**
 * One JSON file per role (`.claudian/roles/<id>.json`), mirroring projects so synced devices
 * never contend over a shared last-writer-wins file. Only records this store decoded are written.
 */
export class RoleStore {
  constructor(private readonly adapter: RoleFileAdapter) {}

  async load(): Promise<RoleStoreLoadResult> {
    let files: string[];
    try {
      if (!await this.adapter.verifyManagedPath(ROLES_PATH, { expectedType: 'folder', allowMissing: true })) {
        return { records: [], invalidCount: 0 };
      }
      files = (await this.adapter.listManagedFolderEntries(ROLES_PATH))
        .filter(entry => entry.type !== 'folder')
        .map(entry => entry.path);
    } catch {
      return { records: [], invalidCount: 1 };
    }
    const read = await mapWithConcurrency(
      files.filter(path => path.endsWith(RECORD_SUFFIX)).sort(),
      file => this.#read(file, file.slice(file.lastIndexOf('/') + 1, -RECORD_SUFFIX.length)),
      ROLE_READ_CONCURRENCY,
    );
    const records = read.filter((record): record is RoleRecord => record !== null);
    return { records, invalidCount: read.length - records.length };
  }

  async save(record: RoleRecord): Promise<void> {
    await this.adapter.ensureManagedFolder(ROLES_PATH);
    const persisted: RoleRecord = {
      id: record.id,
      name: record.name,
      description: record.description,
      instructions: record.instructions,
      providerId: record.providerId,
      model: record.model,
      ...(record.reasoning ? { reasoning: record.reasoning } : {}),
      ...(record.permissionMode ? { permissionMode: record.permissionMode } : {}),
      ...(record.icon ? { icon: record.icon } : {}),
      ...(record.color ? { color: record.color } : {}),
      order: record.order,
      isArchived: record.isArchived,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
    await this.adapter.writeManagedFile(this.#path(record.id), `${JSON.stringify(persisted, null, 2)}\n`);
  }

  async remove(id: string): Promise<void> {
    await this.adapter.removeManagedFile(this.#path(id));
  }

  #path(id: string): string {
    if (!isValidSessionMetadataId(id)) throw new Error(`Invalid role id: ${id}`);
    return `${ROLES_PATH}/${id}${RECORD_SUFFIX}`;
  }

  async #read(file: string, id: string): Promise<RoleRecord | null> {
    if (!isValidSessionMetadataId(id)) return null;
    try {
      return decodeRoleRecord(JSON.parse(await this.adapter.readManagedFile(file)), id);
    } catch {
      return null;
    }
  }
}

function decodeRoleRecord(value: unknown, expectedId: string): RoleRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (
    raw.id !== expectedId
    || typeof raw.name !== 'string'
    || !raw.name.trim()
    || typeof raw.instructions !== 'string'
    || typeof raw.providerId !== 'string'
    || !raw.providerId.trim()
    || typeof raw.model !== 'string'
    || !raw.model.trim()
    || typeof raw.createdAt !== 'number'
    || !Number.isFinite(raw.createdAt)
  ) {
    return null;
  }
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
    ? raw.updatedAt
    : raw.createdAt;
  const order = typeof raw.order === 'number' && Number.isFinite(raw.order)
    ? raw.order
    : 0;
  const description = typeof raw.description === 'string' ? raw.description : '';
  const reasoning = typeof raw.reasoning === 'string' && raw.reasoning.trim() ? raw.reasoning.trim() : undefined;
  const permissionMode = typeof raw.permissionMode === 'string' && raw.permissionMode.trim()
    ? raw.permissionMode.trim()
    : undefined;
  const icon = typeof raw.icon === 'string' && raw.icon.trim() ? raw.icon.trim() : undefined;
  return {
    id: expectedId,
    name: raw.name,
    description,
    instructions: raw.instructions,
    providerId: raw.providerId,
    model: raw.model,
    ...(reasoning ? { reasoning } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(icon ? { icon } : {}),
    ...(isProjectColor(raw.color) ? { color: raw.color } : {}),
    order,
    isArchived: raw.isArchived === true,
    createdAt: raw.createdAt,
    updatedAt,
  };
}

import { assertValidSessionMetadataId, isValidSessionMetadataId } from '@/core/bootstrap/storagePaths';
import type { VaultFileAdapter } from '@/core/storage/VaultFileAdapter';
import { mapWithConcurrency } from '@/utils/concurrency';

export type RecordFileAdapter = Pick<
  VaultFileAdapter,
  'ensureManagedFolder' | 'listManagedFolderEntries' | 'readManagedFile' | 'removeManagedFile' | 'verifyManagedPath' | 'writeManagedFile'
>;

export interface RecordLoadResult<T> {
  readonly records: T[];
  /** Files skipped because they could not be read or decoded; they are left untouched. */
  readonly invalidCount: number;
}

const RECORD_SUFFIX = '.json';
/** Startup waits for records; each read verifies its path with several filesystem calls. */
const RECORD_READ_CONCURRENCY = 8;

/** One managed JSON file per id. Keep unreadable or mismatched files untouched. */
export class RecordStore<T extends { readonly id: string }> {
  constructor(
    private readonly adapter: RecordFileAdapter,
    private readonly folder: string,
    private readonly decode: (value: unknown, id: string) => T | null,
  ) {}

  async load(): Promise<RecordLoadResult<T>> {
    let files: string[];
    try {
      if (!await this.adapter.verifyManagedPath(this.folder, { expectedType: 'folder', allowMissing: true })) {
        return { records: [], invalidCount: 0 };
      }
      files = (await this.adapter.listManagedFolderEntries(this.folder))
        .filter(entry => entry.type !== 'folder')
        .map(entry => entry.path);
    } catch {
      // Startup continues without records; nothing is written for records that were not read.
      return { records: [], invalidCount: 1 };
    }
    const read = await mapWithConcurrency(
      files.filter(path => path.endsWith(RECORD_SUFFIX)).sort(),
      file => this.#read(file, file.slice(file.lastIndexOf('/') + 1, -RECORD_SUFFIX.length)),
      RECORD_READ_CONCURRENCY,
    );
    const records = read.filter((record): record is T => record !== null);
    return { records, invalidCount: read.length - records.length };
  }

  async save(record: T): Promise<void> {
    await this.adapter.ensureManagedFolder(this.folder);
    await this.adapter.writeManagedFile(this.#path(record.id), `${JSON.stringify(record, null, 2)}\n`);
  }

  async remove(id: string): Promise<void> {
    await this.adapter.removeManagedFile(this.#path(id));
  }

  #path(id: string): string {
    assertValidSessionMetadataId(id);
    return `${this.folder}/${id}${RECORD_SUFFIX}`;
  }

  async #read(file: string, id: string): Promise<T | null> {
    if (!isValidSessionMetadataId(id)) return null;
    try {
      return this.decode(JSON.parse(await this.adapter.readManagedFile(file)), id);
    } catch {
      return null;
    }
  }
}

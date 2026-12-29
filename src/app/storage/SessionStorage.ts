import {
  assertValidSessionMetadataId,
  getDeviceSessionsPath,
  isValidSessionMetadataId,
  SESSIONS_PATH,
} from '@/core/bootstrap/storagePaths';
import { decodeLinkedContentPathFields, normalizeLinkedContentPath } from '@/core/path/LinkedContentPath';
import type { VaultFileAdapter } from '@/core/storage/VaultFileAdapter';
import type {
  ConversationModelRecoverySource,
  ConversationOrigin,
  SessionMetadata,
} from '@/core/types';
import { mapWithConcurrency } from '@/utils/concurrency';
import { equalPlainData } from '@/utils/plainData';

const SESSION_METADATA_READ_CONCURRENCY = 8;
const SESSION_METADATA_PUBLISH_BATCH_SIZE = 16;
const METADATA_SUFFIX = '.meta.json';

export type SessionMetadataAuthority = 'device' | 'unscoped';
export type SessionMetadataSource = SessionMetadataAuthority;

export interface SessionMetadataReadResult {
  metadata: SessionMetadata;
  needsMigration: boolean;
  source: SessionMetadataSource;
}

export type SessionMetadataRevalidation =
  | { status: 'unchanged' | 'changed'; record: SessionMetadataReadResult }
  | { status: 'absent' | 'unreadable'; id: string };

export interface SessionMetadataReadScanResult {
  records: SessionMetadataReadResult[];
  /** False if a directory or a listed file could not be read. */
  complete: boolean;
  /** Files read successfully that did not contain valid session metadata. */
  invalidMetadataIds: readonly string[];
}

export interface SessionMetadataReadOptions {
  /** Successful reads arrive in completion order. The final scan preserves listing order. */
  onBatch?: (records: SessionMetadataReadResult[]) => void;
  batchSize?: number;
}

export interface SessionMetadataReader {
  /** Missing records return null. Membership checks must distinguish malformed files from deletion. */
  load(id: string, options?: { rejectInvalid: boolean }): Promise<SessionMetadataReadResult | null>;
  revalidate(records: readonly SessionMetadataReadResult[]): Promise<SessionMetadataRevalidation[]>;
  scan(options?: SessionMetadataReadOptions): Promise<SessionMetadataReadScanResult>;
}

export class SessionStorage implements SessionMetadataReader {
  private readonly deviceSessionsPath: string;
  private readonly readVersions = new WeakMap<SessionMetadataReadResult, { mtime: number; size: number }>();

  constructor(
    private readonly adapter: VaultFileAdapter,
    deviceKey: string,
  ) {
    this.deviceSessionsPath = getDeviceSessionsPath(deviceKey);
  }

  getMetadataPath(id: string): string {
    assertValidSessionMetadataId(id);
    return `${this.deviceSessionsPath}/${id}${METADATA_SUFFIX}`;
  }

  getUnscopedMetadataPath(id: string): string {
    assertValidSessionMetadataId(id);
    return `${SESSIONS_PATH}/${id}${METADATA_SUFFIX}`;
  }

  async load(id: string, options?: { rejectInvalid: boolean }): Promise<SessionMetadataReadResult | null> {
    if (!isValidSessionMetadataId(id)) {
      return null;
    }

    // A synced file can be between versions or authorities. Retry once before deciding.
    const first = await this.loadOnce(id).catch(() => null);
    return first ?? this.loadOnce(id, options?.rejectInvalid);
  }

  private async loadOnce(id: string, rejectInvalid = false): Promise<SessionMetadataReadResult | null> {
    const candidates = [
      { path: this.getMetadataPath(id), source: 'device' },
      { path: this.getUnscopedMetadataPath(id), source: 'unscoped' },
    ] as const;
    for (const { path, source } of candidates) {
      if (!await this.adapter.exists(path)) continue;
      const record = await this.readMetadata(path, id, source);
      if (!record && rejectInvalid) throw new Error('Invalid session metadata');
      return record;
    }
    return null;
  }

  /** Recheck authority and file versions without parsing unchanged scan records twice. */
  async revalidate(records: readonly SessionMetadataReadResult[]): Promise<SessionMetadataRevalidation[]> {
    return mapWithConcurrency([...records], async (record): Promise<SessionMetadataRevalidation> => {
      const id = record.metadata.id;
      const version = this.readVersions.get(record);
      if (version) {
        try {
          const unchanged = (current: { mtime: number; size: number } | null): boolean => (
            current !== null && current.mtime === version.mtime && current.size === version.size
          );
          // A device record stays authoritative while its file is unchanged. A null stat may also mean
          // the stat failed, so only an unscoped record goes on to rule out a device file by existence.
          const device = await this.adapter.stat(this.getMetadataPath(id));
          if (record.source === 'device') {
            if (unchanged(device)) return { status: 'unchanged', record };
          } else if (device === null && !await this.adapter.exists(this.getMetadataPath(id))) {
            if (unchanged(await this.adapter.stat(this.getUnscopedMetadataPath(id)))) return { status: 'unchanged', record };
          }
        } catch {
          // Fall back to the normal read/retry path if version checks are unavailable.
        }
      }
      try {
        const current = await this.load(id, { rejectInvalid: true });
        if (!current) return { status: 'absent', id };
        return equalPlainData(record, current)
          ? { status: 'unchanged', record }
          : { status: 'changed', record: current };
      } catch {
        return { status: 'unreadable', id };
      }
    }, SESSION_METADATA_READ_CONCURRENCY);
  }

  async scan(
    options: SessionMetadataReadOptions = {},
  ): Promise<SessionMetadataReadScanResult> {
    const deviceListing = await this.listFiles(this.deviceSessionsPath);
    if (!deviceListing.complete) {
      return {
        records: [],
        complete: false,
        invalidMetadataIds: [],
      };
    }

    const unscopedListing = await this.listFiles(SESSIONS_PATH);
    if (!unscopedListing.complete) {
      return {
        records: [],
        complete: false,
        invalidMetadataIds: [],
      };
    }
    let complete = true;
    const invalidMetadataIds: string[] = [];
    const filesById = new Map<string, { path: string; source: SessionMetadataSource }>();
    for (const [listing, source] of [
      [deviceListing, 'device'],
      [unscopedListing, 'unscoped'],
    ] as const) {
      for (const [id, path] of this.indexPathsById(listing.files, METADATA_SUFFIX)) {
        if (!filesById.has(id)) filesById.set(id, { path, source });
      }
    }

    const pendingBatch: SessionMetadataReadResult[] = [];
    const batchSize = Math.max(
      1,
      options.batchSize ?? SESSION_METADATA_PUBLISH_BATCH_SIZE,
    );
    const publish = (record: SessionMetadataReadResult): void => {
      if (!options.onBatch) return;
      pendingBatch.push(record);
      if (pendingBatch.length >= batchSize) {
        options.onBatch(pendingBatch.splice(0, pendingBatch.length));
      }
    };
    const entries = [...filesById.entries()];
    const records = await mapWithConcurrency(
      entries,
      async ([id, entry]) => {
        let record: SessionMetadataReadResult | null;
        try {
          record = await this.readMetadata(entry.path, id, entry.source);
        } catch {
          complete = false;
          return null;
        }
        if (!record) {
          invalidMetadataIds.push(id);
          return null;
        }
        publish(record);
        return record;
      },
      SESSION_METADATA_READ_CONCURRENCY,
    );

    if (pendingBatch.length > 0) {
      options.onBatch?.(pendingBatch.splice(0, pendingBatch.length));
    }

    return {
      records: records.filter(
        (record): record is SessionMetadataReadResult => record !== null,
      ),
      complete,
      invalidMetadataIds,
    };
  }

  private async readMetadata(
    path: string,
    expectedId: string,
    source: SessionMetadataSource,
  ): Promise<SessionMetadataReadResult | null> {
    // Capture before reading so a concurrent write invalidates reuse on the next check.
    let version: { mtime: number; size: number } | null = null;
    try { version = await this.adapter.stat(path); } catch { /* Read normally when stat is unavailable. */ }
    const content = await this.adapter.read(path);
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const rawMetadata = parsed as Record<string, unknown>;
    if (
      rawMetadata.id !== expectedId
      || typeof rawMetadata.title !== 'string'
      || typeof rawMetadata.id !== 'string'
      || !isValidSessionMetadataId(rawMetadata.id)
    ) {
      return null;
    }
    const lastActivityAt = this.getFirstFiniteTimestamp(
      rawMetadata.lastActivityAt,
      rawMetadata.createdAt,
    ) ?? 0;
    const {
      externalContextPaths: _externalContextPaths,
      selectedModel: rawSelectedModel,
      selectedReasoning,
      selectedPermissionMode,
      selectedServiceTier,
      modelRecoverySource: rawModelRecoverySource,
      linkedContentPath: _rawLinkedContentPath,
      projectId: rawProjectId,
      profileId: rawProfileId,
      collaborationRole: rawRole,
      orchestratorId: rawOwnerId,
      taskFolderPath: rawTaskFolder,
      origin: rawOrigin,
      ...metadataFields
    } = rawMetadata;
    const origin = parseConversationOrigin(rawOrigin);
    const orchestratorId = rawRole === 'worker' && typeof rawOwnerId === 'string'
      && rawOwnerId !== expectedId && isValidSessionMetadataId(rawOwnerId) ? rawOwnerId : undefined;
    const chatRole = rawRole === 'orchestrator' ? rawRole : orchestratorId ? 'worker' : undefined;
    const taskFolderPath = chatRole === 'orchestrator' ? normalizeLinkedContentPath(rawTaskFolder) ?? undefined : undefined;
    const profileId = typeof rawProfileId === 'string' && isValidSessionMetadataId(rawProfileId) ? rawProfileId : undefined;
    const projectId = typeof rawProjectId === 'string' && isValidSessionMetadataId(rawProjectId)
      ? rawProjectId
      : undefined;
    const selectedModel = typeof rawSelectedModel === 'string'
      ? rawSelectedModel
      : undefined;
    const modelRecoverySource = this.parseModelRecoverySource(rawModelRecoverySource);
    const linkedContent = decodeLinkedContentPathFields(rawMetadata);
    const metadata = {
      ...metadataFields,
      ...(metadataFields.isArchived === true && metadataFields.isPinned === true ? { isPinned: false } : {}),
      ...(selectedModel !== undefined ? { selectedModel } : {}),
      // An invalid choice must reach provider validation, not inherit a possibly permissive default.
      ...(selectedPermissionMode !== undefined && {
        selectedPermissionMode: typeof selectedPermissionMode === 'string' ? selectedPermissionMode : '',
      }),
      ...(selectedReasoning !== undefined && {
        selectedReasoning: typeof selectedReasoning === 'string' ? selectedReasoning : '',
      }),
      ...(typeof selectedServiceTier === 'string' && { selectedServiceTier }),
      ...(modelRecoverySource ? { modelRecoverySource } : {}),
      ...(linkedContent.path ? { linkedContentPath: linkedContent.path } : {}),
      ...(profileId !== undefined ? { profileId } : {}),
      ...(chatRole ? { collaborationRole: chatRole } : {}),
      ...(orchestratorId ? { orchestratorId } : {}),
      ...(taskFolderPath ? { taskFolderPath } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(origin ? { origin } : {}),
      lastActivityAt,
    } as unknown as SessionMetadata;
    const needsMigration = !Number.isFinite(rawMetadata.lastActivityAt)
      || 'externalContextPaths' in rawMetadata
      || linkedContent.needsMigration
      || (rawSelectedModel !== undefined && selectedModel === undefined)
      || (rawModelRecoverySource !== undefined && modelRecoverySource === undefined)
      || (rawProfileId !== undefined && profileId === undefined)
      || (rawRole !== undefined && chatRole === undefined)
      || rawOwnerId !== orchestratorId
      || rawTaskFolder !== taskFolderPath
      || (rawProjectId !== undefined && projectId === undefined)
      || (rawOrigin !== undefined && origin === undefined);
    const record = { metadata, needsMigration, source };
    if (version) this.readVersions.set(record, version);
    return record;
  }

  private parseModelRecoverySource(value: unknown): ConversationModelRecoverySource | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const source = value as Record<string, unknown>;
    if (typeof source.sessionId !== 'string' && source.sessionId !== null) return undefined;
    if (
      source.providerState !== undefined
      && (
        !source.providerState
        || typeof source.providerState !== 'object'
        || Array.isArray(source.providerState)
      )
    ) {
      return undefined;
    }
    if (
      source.resumeAtMessageId !== undefined
      && typeof source.resumeAtMessageId !== 'string'
    ) {
      return undefined;
    }
    return {
      sessionId: source.sessionId,
      ...(source.providerState
        ? { providerState: source.providerState as Record<string, unknown> }
        : {}),
      ...(typeof source.resumeAtMessageId === 'string'
        ? { resumeAtMessageId: source.resumeAtMessageId }
        : {}),
    };
  }

  private getFirstFiniteTimestamp(...values: unknown[]): number | undefined {
    return values.find((value): value is number => (
      typeof value === 'number' && Number.isFinite(value)
    ));
  }

  private async listFiles(
    folderPath: string,
  ): Promise<{ files: string[]; complete: boolean }> {
    try {
      return {
        files: await this.adapter.listFiles(folderPath),
        complete: true,
      };
    } catch {
      return { files: [], complete: false };
    }
  }

  private getIdFromPath(path: string, suffix: string): string | null {
    const fileName = path.split('/').at(-1) ?? path;
    return fileName.endsWith(suffix)
      ? fileName.slice(0, -suffix.length)
      : null;
  }

  private indexPathsById(
    files: readonly string[],
    suffix: string,
  ): Map<string, string> {
    const pathsById = new Map<string, string>();
    for (const path of files) {
      const id = this.getIdFromPath(path, suffix);
      if (id && isValidSessionMetadataId(id)) {
        pathsById.set(id, path);
      }
    }
    return pathsById;
  }
}

function parseConversationOrigin(value: unknown): ConversationOrigin | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { kind, conversationId } = value as Record<string, unknown>;
  if (kind !== 'fork' && kind !== 'session-tool') return undefined;
  if (typeof conversationId !== 'string' || !isValidSessionMetadataId(conversationId)) return undefined;
  return { kind, conversationId };
}

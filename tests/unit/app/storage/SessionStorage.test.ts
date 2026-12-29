import { setImmediate } from 'node:timers/promises';

import { deferred } from '@test/helpers/async';
import { testDate } from '@test/helpers/testClock';
import type { Mocked } from 'vitest';

import { type SessionMetadataReadResult, SessionStorage } from '@/app/storage/SessionStorage';
import { getDeviceSessionsPath, SESSIONS_PATH } from '@/core/bootstrap/storagePaths';
import type { VaultFileAdapter } from '@/core/storage/VaultFileAdapter';

const DEVICE_KEY = `device-${'a'.repeat(64)}`;

describe('SessionStorage', () => {
  let mockAdapter: Mocked<VaultFileAdapter>;
  let storage: SessionStorage;

  beforeEach(() => {
    mockAdapter = {
      exists: vi.fn(),
      stat: vi.fn().mockResolvedValue(null),
      read: vi.fn(),
      write: vi.fn(),
      delete: vi.fn(),
      listFiles: vi.fn(),
    } as unknown as Mocked<VaultFileAdapter>;

    storage = new SessionStorage(mockAdapter, DEVICE_KEY);
  });

  it('reuses unchanged scan content and reloads only changed authority or file versions', async () => {
    const now = testDate().getTime();
    const paths = ['same', 'edited', 'moved', 'gone'].map(id => storage.getUnscopedMetadataPath(id));
    const contents = new Map(paths.map((path, index) => [path, JSON.stringify({
      id: ['same', 'edited', 'moved', 'gone'][index], title: 'Original', lastActivityAt: now,
    })]));
    const versions = new Map(paths.map(path => [path, now]));
    mockAdapter.listFiles.mockImplementation(async folder => paths.filter(path => path.slice(0, path.lastIndexOf('/')) === folder));
    mockAdapter.exists.mockImplementation(async path => contents.has(path));
    mockAdapter.read.mockImplementation(async path => contents.get(path)!);
    mockAdapter.stat = vi.fn(async path => contents.has(path) ? { mtime: versions.get(path) ?? now, size: contents.get(path)!.length } : null);
    const scan = await storage.scan();
    contents.set(paths[1], JSON.stringify({ id: 'edited', title: 'Changed', lastActivityAt: now }));
    versions.set(paths[1], now + 1);
    contents.set(storage.getMetadataPath('moved'), JSON.stringify({ id: 'moved', title: 'Device', lastActivityAt: now }));
    contents.delete(paths[3]);

    const records = await storage.revalidate(scan.records);

    expect(records).toMatchObject([
      { status: 'unchanged', record: { metadata: { id: 'same', title: 'Original' }, source: 'unscoped' } },
      { status: 'changed', record: { metadata: { id: 'edited', title: 'Changed' }, source: 'unscoped' } },
      { status: 'changed', record: { metadata: { id: 'moved', title: 'Device' }, source: 'device' } },
      { status: 'absent', id: 'gone' },
    ]);
    expect(mockAdapter.read).toHaveBeenCalledTimes(6);
  });

  describe('getMetadataPath', () => {
    it('returns correct file path for session id', () => {
      const path = storage.getMetadataPath('session-abc');
      expect(path).toBe(`${getDeviceSessionsPath(DEVICE_KEY)}/session-abc.meta.json`);
    });

    it.each(['', '.', '..', '../escape', 'nested/id', 'nested\\id', '/absolute', '%2Fescape', '%5cescape'])(
      'rejects unsafe metadata id %o before path construction',
      (id) => {
        expect(() => storage.getMetadataPath(id)).toThrow('Invalid session metadata id');
      },
    );
  });

  describe('load', () => {
    it('migrates saved directory selections while preserving conversation identity and provider state', async () => {
      mockAdapter.exists.mockImplementation(async (path: string) => (
        path === `${SESSIONS_PATH}/session-directories.meta.json`
      ));
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        id: 'session-directories',
        title: 'Saved conversation',
        createdAt: 100,
        lastActivityAt: 200,
        externalContextPaths: ['/old/project'],
        providerState: { providerSessionId: 'native-session' },
      }));

      expect(await storage.load('session-directories')).toEqual({
        metadata: {
          id: 'session-directories',
          title: 'Saved conversation',
          createdAt: 100,
          lastActivityAt: 200,
          providerState: { providerSessionId: 'native-session' },
        },
        needsMigration: true,
        source: 'unscoped',
      });
    });

    it('ignores retired activity timestamps and falls back to creation time', async () => {
      mockAdapter.exists.mockImplementation(async (path: string) => (
        path === `${SESSIONS_PATH}/session-legacy-time.meta.json`
      ));
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        id: 'session-legacy-time',
        title: 'Legacy Session',
        createdAt: 100,
        updatedAt: 900,
        lastResponseAt: 700,
      }));

      const result = await storage.load('session-legacy-time');

      expect(result).toEqual({
        metadata: {
          id: 'session-legacy-time',
          title: 'Legacy Session',
          createdAt: 100,
          updatedAt: 900,
          lastResponseAt: 700,
          lastActivityAt: 100,
        },
        needsMigration: true,
        source: 'unscoped',
      });
    });

    it('removes malformed model metadata and marks the record for migration', async () => {
      mockAdapter.exists.mockImplementation(async (path: string) => (
        path === `${SESSIONS_PATH}/session-malformed-model.meta.json`
      ));
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        id: 'session-malformed-model',
        title: 'Malformed model',
        createdAt: 100,
        lastActivityAt: 200,
        selectedModel: 42,
      }));

      const result = await storage.load('session-malformed-model');

      expect(result).toEqual({
        metadata: {
          id: 'session-malformed-model',
          title: 'Malformed model',
          createdAt: 100,
          lastActivityAt: 200,
        },
        needsMigration: true,
        source: 'unscoped',
      });
    });

    it.each([
      { stored: { projectId: 'project-a' }, expected: { projectId: 'project-a' }, needsMigration: false },
      { stored: { projectId: 42 }, expected: {}, needsMigration: true },
      { stored: { projectId: '../outside' }, expected: {}, needsMigration: true },
      { stored: { collaborationRole: 'helper' }, expected: {}, needsMigration: true },
      { stored: { collaborationRole: 'worker' }, expected: {}, needsMigration: true },
      { stored: { collaborationRole: 'worker', orchestratorId: '../other' }, expected: {}, needsMigration: true },
      { stored: { collaborationRole: 'worker', orchestratorId: 'session-project' }, expected: {}, needsMigration: true },
      { stored: { orchestratorId: 'other' }, expected: {}, needsMigration: true },
      { stored: { taskFolderPath: 'Misplaced' }, expected: {}, needsMigration: true },
      {
        stored: { collaborationRole: 'orchestrator', taskFolderPath: '../Hidden' },
        expected: { collaborationRole: 'orchestrator' }, needsMigration: true,
      },
      { stored: { isPinned: true, isArchived: true }, expected: { isPinned: false, isArchived: true }, needsMigration: false },
    ])('decodes session placement $stored', async ({ stored, expected, needsMigration }) => {
      mockAdapter.exists.mockImplementation(async (path: string) => (
        path === `${SESSIONS_PATH}/session-project.meta.json`
      ));
      const base = { id: 'session-project', title: 'Project member', createdAt: 100, lastActivityAt: 200 };
      mockAdapter.read.mockResolvedValue(JSON.stringify({ ...base, ...stored }));

      const result = await storage.load('session-project');

      expect(result?.metadata).toStrictEqual({ ...base, ...expected });
      expect(result?.needsMigration).toBe(needsMigration);
    });

    it.each([
      [{ kind: 'fork', conversationId: 'parent-a' }, { kind: 'fork', conversationId: 'parent-a' }, false],
      [{ kind: 'session-tool', conversationId: 'parent-a' }, { kind: 'session-tool', conversationId: 'parent-a' }, false],
      [{ kind: 'subagent', conversationId: 'parent-a' }, undefined, true],
      [{ kind: 'fork', conversationId: '../outside' }, undefined, true],
      [{ kind: 'fork' }, undefined, true],
      ['parent-a', undefined, true],
    ])('keeps only a well-formed origin %o and migrates malformed ones', async (stored, expected, needsMigration) => {
      mockAdapter.exists.mockImplementation(async (path: string) => (
        path === `${SESSIONS_PATH}/session-origin.meta.json`
      ));
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        id: 'session-origin',
        title: 'Started elsewhere',
        createdAt: 100,
        lastActivityAt: 200,
        origin: stored,
      }));

      const result = await storage.load('session-origin');

      expect('origin' in result!.metadata ? result!.metadata.origin : 'absent').toEqual(expected ?? 'absent');
      expect(result?.needsMigration).toBe(needsMigration);
    });

    it('loads a durable model recovery locator without making it active session state', async () => {
      mockAdapter.exists.mockImplementation(async (path: string) => (
        path === `${SESSIONS_PATH}/session-model-retry.meta.json`
      ));
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        id: 'session-model-retry',
        title: 'Model retry',
        createdAt: 100,
        lastActivityAt: 200,
        sessionId: null,
        modelRecoverySource: {
          sessionId: 'native-session-before-invalidation',
          providerState: { threadId: 'native-session-before-invalidation' },
          resumeAtMessageId: 'checkpoint-1',
        },
      }));

      const result = await storage.load('session-model-retry');

      expect(result).toEqual({
        metadata: {
          id: 'session-model-retry',
          title: 'Model retry',
          createdAt: 100,
          lastActivityAt: 200,
          sessionId: null,
          modelRecoverySource: {
            sessionId: 'native-session-before-invalidation',
            providerState: { threadId: 'native-session-before-invalidation' },
            resumeAtMessageId: 'checkpoint-1',
          },
        },
        needsMigration: false,
        source: 'unscoped',
      });
    });

    it('drops a malformed model recovery locator and marks the record for migration', async () => {
      mockAdapter.exists.mockImplementation(async (path: string) => (
        path === `${SESSIONS_PATH}/session-malformed-model-retry.meta.json`
      ));
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        id: 'session-malformed-model-retry',
        title: 'Malformed model retry',
        createdAt: 100,
        lastActivityAt: 200,
        modelRecoverySource: {
          sessionId: ['not', 'a', 'session'],
        },
      }));

      const result = await storage.load('session-malformed-model-retry');

      expect(result).toEqual({
        metadata: {
          id: 'session-malformed-model-retry',
          title: 'Malformed model retry',
          createdAt: 100,
          lastActivityAt: 200,
        },
        needsMigration: true,
        source: 'unscoped',
      });
    });

    it('returns null if file does not exist', async () => {
      mockAdapter.exists.mockResolvedValue(false);

      const result = await storage.load('session-123');

      expect(result).toBeNull();
    });

    it('ignores retired .claude session metadata', async () => {
      mockAdapter.exists.mockImplementation(async path => path === '.claude/sessions/session-retired.meta.json');
      mockAdapter.read.mockResolvedValue(JSON.stringify({ id: 'session-retired', title: 'Retired' }));
      expect(await storage.load('session-retired')).toBeNull();
      expect(mockAdapter.read).not.toHaveBeenCalled();
      expect(mockAdapter.write).not.toHaveBeenCalled();
      expect(mockAdapter.delete).not.toHaveBeenCalled();
    });

    it('loads and parses metadata from JSON file', async () => {
      const metadata = {
        id: 'session-abc',
        title: 'Loaded Session',
        createdAt: 1700000000,
        lastActivityAt: 1700001000,
        titleGenerationStatus: 'pending',
      };

      mockAdapter.exists.mockImplementation(async (path: string) => (
        path === `${getDeviceSessionsPath(DEVICE_KEY)}/session-abc.meta.json`
      ));
      mockAdapter.read.mockResolvedValue(JSON.stringify(metadata));

      const result = await storage.load('session-abc');

      expect(result).toEqual({ metadata, source: 'device', needsMigration: false });
    });

    it('preserves explicit providerId on load', async () => {
      const metadata = {
        id: 'session-codex',
        providerId: 'codex',
        title: 'Codex Session',
        createdAt: 1700000000,
        lastActivityAt: 1700001000,
      };

      mockAdapter.exists.mockImplementation(async (path: string) => (
        path === `${getDeviceSessionsPath(DEVICE_KEY)}/session-codex.meta.json`
      ));
      mockAdapter.read.mockResolvedValue(JSON.stringify(metadata));

      const result = await storage.load('session-codex');

      expect(result?.metadata.providerId).toBe('codex');
    });

    it('returns null on parse error', async () => {
      mockAdapter.exists.mockImplementation(async (path: string) => (
        path === `${getDeviceSessionsPath(DEVICE_KEY)}/session-bad.meta.json`
      ));
      mockAdapter.read.mockResolvedValue('invalid json');

      const result = await storage.load('session-bad');

      expect(result).toBeNull();
    });

    it('rejects when the retry also fails to read metadata', async () => {
      mockAdapter.exists.mockImplementation(async (path: string) => (
        path === `${getDeviceSessionsPath(DEVICE_KEY)}/session-error.meta.json`
      ));
      mockAdapter.read.mockRejectedValue(new Error('Read error'));

      await expect(storage.load('session-error')).rejects.toThrow('Read error');
      expect(mockAdapter.read).toHaveBeenCalledTimes(2);
    });
  });

  describe('scan', () => {
    it('returns metadata for .meta.json files', async () => {
      mockAdapter.listFiles.mockResolvedValue([
        '.claudian/sessions/native-1.meta.json',
        '.claudian/sessions/native-2.meta.json',
      ]);

      mockAdapter.read.mockImplementation((path: string) => {
        if (path.includes('native-1')) {
          return Promise.resolve(JSON.stringify({
            id: 'native-1',
            title: 'Native One',
            createdAt: 1700000000,
            lastActivityAt: 1700002000,
          }));
        }
        if (path.includes('native-2')) {
          return Promise.resolve(JSON.stringify({
            id: 'native-2',
            title: 'Native Two',
            createdAt: 1700000000,
            lastActivityAt: 1700001000,
          }));
        }
        return Promise.resolve('{}');
      });

      const { records, complete } = await storage.scan();

      expect(complete).toBe(true);
      expect(records.map(({ metadata }) => metadata.id)).toEqual(['native-1', 'native-2']);
    });

    it('handles empty sessions directory', async () => {
      mockAdapter.listFiles.mockResolvedValue([]);

      await expect(storage.scan()).resolves.toEqual({ records: [], complete: true, invalidMetadataIds: [] });
    });

    it.each([getDeviceSessionsPath(DEVICE_KEY), SESSIONS_PATH])(
      'reports an incomplete scan when %s cannot be listed',
      async directory => {
        mockAdapter.listFiles.mockImplementation(async path => {
          if (path === directory) throw new Error('List error');
          return [];
        });

        await expect(storage.scan()).resolves.toEqual({ records: [], complete: false, invalidMetadataIds: [] });
      },
    );

    it.each([
      { directory: getDeviceSessionsPath(DEVICE_KEY), source: 'device' },
      { directory: SESSIONS_PATH, source: 'unscoped' },
    ])('keeps readable $source records and reports an incomplete scan if a file cannot be read', async ({ directory, source }) => {
      mockAdapter.listFiles.mockImplementation(async path => (
        path === directory ? [`${directory}/good.meta.json`, `${directory}/bad.meta.json`] : []
      ));
      mockAdapter.read.mockImplementation(async path => {
        if (path.endsWith('/bad.meta.json')) throw new Error('Read error');
        return JSON.stringify({ id: 'good', title: 'Good', createdAt: 1, lastActivityAt: 2 });
      });

      await expect(storage.scan()).resolves.toMatchObject({
        records: [{ metadata: { id: 'good' }, source }],
        complete: false,
        invalidMetadataIds: [],
      });
    });

    it('reports malformed metadata without making the I/O scan incomplete', async () => {
      mockAdapter.listFiles.mockImplementation(async (path: string) => (
        path === SESSIONS_PATH
          ? [`${SESSIONS_PATH}/malformed.meta.json`]
          : []
      ));
      mockAdapter.read.mockResolvedValue('{"id":');

      await expect(storage.scan()).resolves.toEqual({
        records: [],
        complete: true,
        invalidMetadataIds: ['malformed'],
      });
    });

    it('does not scan the retired metadata namespace', async () => {
      mockAdapter.listFiles.mockImplementation(async path => path === '.claude/sessions' ? ['.claude/sessions/retired.meta.json'] : []);
      expect((await storage.scan()).records).toEqual([]);
      expect(mockAdapter.listFiles).not.toHaveBeenCalledWith('.claude/sessions');
      expect(mockAdapter.read).not.toHaveBeenCalled();
      expect(mockAdapter.write).not.toHaveBeenCalled();
      expect(mockAdapter.delete).not.toHaveBeenCalled();
    });

    it('skips metadata whose JSON id does not match the filename without modifying it', async () => {
      const original = JSON.stringify({
        id: 'different-id',
        title: 'Mismatch',
        createdAt: 1,
        lastActivityAt: 1,
      });
      mockAdapter.listFiles.mockResolvedValue([
        '.claudian/sessions/filename-id.meta.json',
        '.claudian/sessions/%2Funsafe.meta.json',
      ]);
      mockAdapter.read.mockResolvedValue(original);

      await expect(storage.scan()).resolves.toEqual({ records: [], complete: true, invalidMetadataIds: ['filename-id'] });
      expect(mockAdapter.read).toHaveBeenCalledTimes(1);
      expect(mockAdapter.write).not.toHaveBeenCalled();
      expect(mockAdapter.delete).not.toHaveBeenCalled();
    });

    it('reads metadata with bounded concurrency while preserving file order', async () => {
      const ids = Array.from({ length: 12 }, (_, index) => `session-${index}`);
      let activeReads = 0;
      let maxActiveReads = 0;

      mockAdapter.listFiles.mockImplementation(async (path: string) => (
        path === SESSIONS_PATH
          ? ids.map(id => `${SESSIONS_PATH}/${id}.meta.json`)
          : []
      ));
      mockAdapter.read.mockImplementation(async (path: string) => {
        activeReads += 1;
        maxActiveReads = Math.max(maxActiveReads, activeReads);
        await setImmediate();
        activeReads -= 1;
        const id = path.split('/').pop()!.replace('.meta.json', '');
        return JSON.stringify({ id, title: id, createdAt: 1, lastActivityAt: 1 });
      });

      const { records } = await storage.scan();

      expect(maxActiveReads).toBeGreaterThan(1);
      expect(maxActiveReads).toBeLessThanOrEqual(8);
      expect(records.map(({ metadata }) => metadata.id)).toEqual(ids);
    });

    it('publishes completed metadata batches before the full scan settles', async () => {
      const ids = Array.from({ length: 12 }, (_, index) => `session-${index}`);
      const blockedIds = new Set(ids.slice(4));
      const blockedReads = deferred();
      const firstBatch = deferred<SessionMetadataReadResult[]>();
      mockAdapter.listFiles.mockImplementation(async (path: string) => (
        path === SESSIONS_PATH
          ? ids.map(id => `${SESSIONS_PATH}/${id}.meta.json`)
          : []
      ));
      mockAdapter.read.mockImplementation(async (path: string) => {
        const id = path.split('/').pop()!.replace('.meta.json', '');
        if (blockedIds.has(id)) {
          await blockedReads.promise;
        }
        return JSON.stringify({ id, title: id, createdAt: 1, lastActivityAt: 1 });
      });

      const scan = storage.scan({ onBatch: firstBatch.resolve, batchSize: 4 });
      try {
        const records = await firstBatch.promise;
        expect(records.map(({ metadata }) => metadata.id).sort()).toEqual(ids.slice(0, 4));
      } finally {
        blockedReads.resolve();
      }
      expect((await scan).records.map(({ metadata }) => metadata.id)).toEqual(ids);
    });
  });
});

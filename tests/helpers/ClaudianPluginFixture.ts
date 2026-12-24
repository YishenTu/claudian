import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { waitFor } from '@testing-library/dom';
import { App, type PluginManifest, WorkspaceLeaf } from 'obsidian';
import type { Mock } from 'vitest';

import { type SessionMetadataReadResult, SessionStorage } from '@/app/storage/SessionStorage';
import type { SessionMetadata } from '@/core/types';
import { ClaudianView } from '@/features/chat/ClaudianView';
import type ClaudianPlugin from '@/main';
import * as sdkSession from '@/providers/claude/history/ClaudeHistoryStore';

function createApp() {
  const app = new App();
  return Object.assign(app, {
    vault: Object.assign(app.vault, {
      on: vi.fn().mockReturnValue({ id: 'vault-event' }),
      adapter: Object.assign(app.vault.adapter, {
        // Waiting messages are written to disk directly; everything else goes through the fakes below.
        basePath: mkdtempSync(join(tmpdir(), 'claudian-plugin-')),
        exists: vi.fn<import('obsidian').DataAdapter['exists']>().mockResolvedValue(false),
        read: vi.fn<import('obsidian').DataAdapter['read']>().mockResolvedValue(''),
        write: vi.fn<import('obsidian').DataAdapter['write']>().mockResolvedValue(undefined),
        remove: vi.fn<import('obsidian').DataAdapter['remove']>().mockResolvedValue(undefined),
        mkdir: vi.fn<import('obsidian').DataAdapter['mkdir']>().mockResolvedValue(undefined),
        list: vi.fn<import('obsidian').DataAdapter['list']>().mockResolvedValue({ files: [], folders: [] }),
        stat: vi.fn<import('obsidian').DataAdapter['stat']>().mockResolvedValue(null),
        rename: vi.fn<import('obsidian').DataAdapter['rename']>().mockResolvedValue(undefined),
      }),
    }),
    workspace: Object.assign(app.workspace, {
      layoutReady: true,
      detachLeavesOfType: vi.fn(),
      on: vi.fn().mockReturnValue({ id: 'workspace-event' }),
      offref: vi.fn(),
      trigger: vi.fn(),
      onLayoutReady: vi.fn(),
      getLeavesOfType: vi.fn().mockReturnValue([]),
      getMostRecentLeaf: vi.fn().mockReturnValue(null),
      getActiveViewOfType: vi.fn().mockReturnValue(null),
      getRightLeaf: vi.fn().mockReturnValue({
        setViewState: vi.fn().mockResolvedValue(undefined),
      }),
      getLeftLeaf: vi.fn().mockReturnValue({
        setViewState: vi.fn().mockResolvedValue(undefined),
      }),
      getLeaf: vi.fn().mockReturnValue({
        setViewState: vi.fn().mockResolvedValue(undefined),
      }),
      setActiveLeaf: vi.fn(),
      revealLeaf: vi.fn(),
    }),
  });
}

export async function waitForCondition(condition: () => boolean): Promise<void> {
  await waitFor(() => expect(condition()).toBe(true));
}

export function mockMetadataSources(...metadata: SessionMetadata[]) {
  const byId = new Map(deviceMetadataRecords(...metadata).map(record => [record.metadata.id, record]));
  return vi.spyOn(SessionStorage.prototype, 'load').mockImplementation(async id => byId.get(id) ?? null);
}

export function deviceMetadataRecords(
  ...metadata: SessionMetadata[]
): SessionMetadataReadResult[] {
  return metadata.map(item => ({
    metadata: item,
    needsMigration: false,
    source: 'device',
  }));
}

export type ClaudianPluginFixture = ReturnType<typeof createPluginFixture>;

/** A fresh vault and workspace per test. Restarts share them and join the same teardown. */
export function createPluginFixture(Plugin: typeof ClaudianPlugin) {
  // A relative path keeps startup from launching a login shell.
  vi.stubEnv('SHELL', 'unconfigured-test-shell');
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.spyOn(sdkSession, 'locateSDKSessions').mockImplementation(async (_vaultPath, sessionIds) => new Map(
    sessionIds.map(sessionId => [sessionId, {
      availability: 'available' as const,
      sessionPath: `/test/claude-project/${sessionId}.jsonl`,
    }]),
  ));

  const app = createApp();
  const manifest: PluginManifest = {
    id: 'claudian',
    name: 'Claudian',
    version: '0.1.0',
    minAppVersion: '1.0.0',
    author: 'Test',
    description: '',
  };
  const instances: ClaudianPlugin[] = [];
  const plugin = createPlugin();
  (plugin.loadData as Mock).mockResolvedValue({});

  function createPlugin(): ClaudianPlugin {
    const instance = new Plugin(app, manifest);
    instances.push(instance);
    return instance;
  }

  function createUnopenedView<T extends Partial<ClaudianView>>(overrides: T) {
    return Object.assign(new ClaudianView(new WorkspaceLeaf(), plugin['chatHost']), overrides);
  }

  async function createBoundConversation(providerId: string, providerSessionId: string) {
    const { id } = await plugin['chatHost'].createConversation({ providerId });
    const repository = plugin['chatHost'].executionPersistence;
    const generation = plugin.executionLifecycleRegistry.getProviderGeneration(providerId);
    repository.registerExecutionBinding(id, 'test-binding', generation);
    try {
      await expect(repository.persistExecutionSnapshot(id, 'test-binding', generation, {
        providerId, providerSessionId, status: 'idle', revision: 1,
      })).resolves.toBe(true);
    } finally {
      repository.releaseExecutionBinding(id, 'test-binding');
    }
    return { id };
  }

  function installVaultFiles(initialFiles: Record<string, string>): Map<string, string> {
    const files = new Map(Object.entries(initialFiles));
    const folders = new Set<string>(['.claudian']);
    app.vault.adapter.exists.mockImplementation(async (path: string) => (
      files.has(path) || folders.has(path)
    ));
    app.vault.adapter.read.mockImplementation(async (path: string) => {
      const content = files.get(path);
      if (content === undefined) {
        throw new Error(`Missing test file: ${path}`);
      }
      return content;
    });
    app.vault.adapter.write.mockImplementation(async (path: string, content: string) => {
      files.set(path, content);
    });
    app.vault.adapter.remove.mockImplementation(async (path: string) => {
      files.delete(path);
    });
    app.vault.adapter.mkdir.mockImplementation(async (path: string) => {
      folders.add(path);
    });
    return files;
  }

  async function dispose() {
    vi.unstubAllEnvs();
    for (const instance of instances) instance.onunload();
    await Promise.allSettled(instances.map(instance => instance['applicationShutdownPromise']));
    rmSync(app.vault.adapter.basePath, { recursive: true, force: true });
  }

  return {
    app,
    plugin,
    // Startup publishes these after the fixture is created.
    get host() { return plugin['chatHost']; },
    get repository() { return plugin['chatHost'].executionPersistence; },
    get storage() { return plugin['storage']; },
    get views() { return plugin['views']; },
    createPlugin,
    createBoundConversation,
    createUnopenedView,
    installVaultFiles,
    dispose,
  };
}

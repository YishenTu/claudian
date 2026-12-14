/** @vitest-environment jsdom */
import { setImmediate } from 'node:timers/promises';

import {
  type ClaudianPluginFixture,
  createPluginFixture,
  deviceMetadataRecords,
  mockMetadataSources,
} from '@test/helpers/ClaudianPluginFixture';
import { grokEnvironmentHash, writeGrokCatalog } from '@test/helpers/providers/grokSettings';
import { RUNTIME_INPUT_FINGERPRINT_PATTERN } from '@test/helpers/runtimeInputFingerprint';
import { statSync } from 'fs';
import type { Mock } from 'vitest';

import { ConversationPersistenceStore } from '@/app/storage/ConversationPersistenceStore';
import { SessionStorage } from '@/app/storage/SessionStorage';
import { getInstallationKey as getHostnameKey } from '@/core/device/InstallationKey';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import ClaudianPlugin from '@/main';
import { createCodexModelCatalogCommit } from '@/providers/codex/app/CodexWorkspaceServices';
import { codexProviderRegistration } from '@/providers/codex/registration';
import { CodexModelCatalogCoordinator } from '@/providers/codex/runtime/CodexModelCatalogCoordinator';
import { getCodexProviderSettings, updateCodexProviderSettings } from '@/providers/codex/settings';
import { grokProviderRegistration } from '@/providers/grok/registration';
import { GrokCLIResolver } from '@/providers/grok/runtime/GrokCLIResolver';
import { GrokModelCatalogCoordinator } from '@/providers/grok/runtime/GrokModelCatalogCoordinator';
import { GrokModelDiscoveryService } from '@/providers/grok/runtime/GrokModelDiscoveryService';
import { getGrokProviderSettings, updateGrokProviderSettings } from '@/providers/grok/settings';

vi.mock('fs');

describe('ClaudianPlugin', () => {
  let fixture: ClaudianPluginFixture;

  beforeEach(() => {
    fixture = createPluginFixture(ClaudianPlugin);
    return fixture.dispose;
  });

  describe('settings persistence', () => {
    it('should save settings to file', async () => {
      await fixture.plugin.onload();

      await fixture.host.mutateSettings(() => undefined);

      // Claudian-specific settings should be written to .claudian/claudian-settings.json
      expect(fixture.app.vault.adapter.write).toHaveBeenCalledWith(
        '.claudian/claudian-settings.json',
        expect.any(String)
      );

      // The written content should include state fields
      const writeCall = fixture.app.vault.adapter.write.mock.calls.find(
        ([path]) => path === '.claudian/claudian-settings.json'
      );
      expect(writeCall).toBeDefined();
      const content = JSON.parse(writeCall![1]);
      expect(content).not.toHaveProperty('activeConversationId');
      expect(content).toHaveProperty('providerConfigs.claude.environmentHash');
      expect(content).not.toHaveProperty('enableBlocklist');
      expect(content).not.toHaveProperty('blockedCommands');
      // Permissions are now in .claude/settings.json (CC format), not claudian-settings.json
      expect(content).not.toHaveProperty('permissions');
    });
  });

  describe('notifyProviderChatOptionsChanged', () => {
    it('reconciles durable conversation models before refreshing views', async () => {
      await fixture.plugin.onload();
      const events: string[] = [];
      const repository = fixture.repository;
      vi.spyOn(repository, 'reconcileSelectedModels').mockImplementation(async () => {
        events.push('reconcile');
        return [];
      });
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([fixture.createUnopenedView({
        refreshModelSelector: vi.fn(() => events.push('refresh')),
      })]);

      fixture.host.notifyProviderChatOptionsChanged('claude');
      await fixture.plugin['providerChatOptions']['queue'].settled();

      expect(events).toEqual(['reconcile', 'refresh']);
    });

    it('does not refresh model selectors when durable reconciliation fails', async () => {
      await fixture.plugin.onload();
      const repository = fixture.repository;
      vi.spyOn(repository, 'reconcileSelectedModels')
        .mockRejectedValue(new Error('disk full'));
      const refreshModelSelector = vi.fn();
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([fixture.createUnopenedView({
        refreshModelSelector,
      })]);

      fixture.host.notifyProviderChatOptionsChanged('claude');
      await fixture.plugin['providerChatOptions']['queue'].settled();

      expect(refreshModelSelector).not.toHaveBeenCalled();
    });
  });

  describe('applyEnvironmentVariables', () => {
    it('refreshes other command and model controls after a view fails during an environment change', async () => {
      await fixture.plugin.onload();
      const events: string[] = [];
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([
        fixture.createUnopenedView({
          invalidateProviderCommandCaches: () => { throw new Error('Command view closed'); },
          refreshModelSelector: () => { throw new Error('Selector closed'); },
        }),
        fixture.createUnopenedView({
          invalidateProviderCommandCaches: () => { events.push('invalidate'); },
          refreshModelSelector: () => { events.push('refresh'); },
        }),
      ]);
      await expect(fixture.plugin.providerHost.applyEnvironmentVariables('provider:claude', 'MODEL=changed'))
        .rejects.toMatchObject({ committed: true });
      expect(events).toEqual(['invalidate', 'refresh']);
      expect(fixture.plugin.providerHost.getEnvironmentVariablesForScope('provider:claude')).toBe('MODEL=changed');
    });

    it('holds the execution lifecycle transition across the environment settings commit', async () => {
      await fixture.plugin.onload();
      const events: string[] = [];
      const unregister = fixture.plugin.executionLifecycleRegistry.registerTransitionHook('grok', {
        beforeTransition: () => {
          events.push('before');
        },
        afterTransition: () => {
          events.push('after');
        },
      });
      fixture.app.vault.adapter.write.mockImplementation(async () => {
        events.push('write');
      });

      await fixture.plugin.providerHost.applyEnvironmentVariables('provider:grok', 'GROK_PROFILE=new');

      expect(events).toEqual(['before', 'write', 'after']);
      expect(fixture.plugin.providerHost.getEnvironmentVariablesForScope('provider:grok')).toBe('GROK_PROFILE=new');
      unregister();
    });

    it('reconciles affected conversation models before refreshing after environment changes', async () => {
      await fixture.plugin.onload();
      const events: string[] = [];
      const repository = fixture.repository;
      vi.spyOn(repository, 'reconcileSelectedModels').mockImplementation(async () => {
        events.push('reconcile');
        return [];
      });
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([fixture.createUnopenedView({
        invalidateProviderCommandCaches: vi.fn(() => events.push('invalidate')),
        refreshModelSelector: vi.fn(() => events.push('refresh')),
      })]);

      await fixture.plugin.providerHost.applyEnvironmentVariables(
        'provider:claude',
        'ANTHROPIC_MODEL=claude-sonnet-enterprise',
      );

      expect(events).toEqual(['invalidate', 'reconcile', 'refresh']);
      expect(repository.reconcileSelectedModels).toHaveBeenCalledWith('claude');
    });

    it('lets an initialized transition owner resolve CLI without reinitializing services', async () => {
      await fixture.plugin.onload();
      const cliResolver = {
        reset: vi.fn(),
        resolveFromSettings: vi.fn().mockReturnValue('/owned/codex'),
      };
      vi.spyOn(codexProviderRegistration.workspace, 'initialize').mockResolvedValue({ cliResolver });
      await ProviderWorkspaceRegistry.ensureInitialized(fixture.plugin.providerHost, 'codex');

      await expect(fixture.plugin.providerHost.getResolvedProviderCliPath('codex', {
        providerTransitionOwner: true,
      })).resolves.toBe('/owned/codex');
      expect(cliResolver.resolveFromSettings).toHaveBeenCalledWith(
        fixture.plugin.settings,
        { providerTransitionOwner: true },
      );
    });

    it('does not initialize a cold provider for transition-owner CLI resolution', async () => {
      await fixture.plugin.onload();
      const initialize = vi.spyOn(grokProviderRegistration.workspace, 'initialize').mockResolvedValue({
        cliResolver: {
          reset: vi.fn(),
          resolveFromSettings: vi.fn().mockReturnValue('/cold/grok'),
        },
      });

      await expect(fixture.plugin.providerHost.getResolvedProviderCliPath('grok', {
        providerTransitionOwner: true,
      })).rejects.toThrow('requires initialized workspace services');
      expect(initialize).not.toHaveBeenCalled();
    });

    it('discovers the Grok catalog through the configured workspace CLI', async () => {
      await fixture.plugin.onload();
      updateGrokProviderSettings(fixture.plugin.settings, {
        cliPathsByHost: { [getHostnameKey()]: process.execPath },
        enabled: true,
      });
      const runner = {
        run: vi.fn(async ({ args }: { args: string[] }) => (
          args[0] === '--version'
            ? { exitCode: 0, stdout: 'grok 1.0' }
            : {
              exitCode: 0,
              stdout: 'Default model: grok-4.5\nAvailable models:\n  grok-4.5\n',
            }
        )),
      };
      const service = new GrokModelDiscoveryService(fixture.plugin.providerHost.getRuntimeHost('grok'), {
        runner,
        probe: { discover: async () => { throw new Error('Method not found'); } },
      });
      const coordinator = new GrokModelCatalogCoordinator(fixture.plugin.providerHost.getRuntimeHost('grok'), service);
      const cliResolver = new GrokCLIResolver();
      vi.spyOn(grokProviderRegistration.workspace, 'initialize').mockResolvedValue({ cliResolver });
      onTestFinished(() => coordinator.dispose());

      // The CLI resolver verifies the configured executable even when the command runner is a fake.
      const fs = await vi.importActual<typeof import('fs')>('fs');
      await vi.mocked(statSync).withImplementation(fs.statSync, async () => {
        await expect(coordinator.refresh()).resolves.toMatchObject({ kind: 'completed' });
      });
      expect(runner.run).toHaveBeenCalledWith(expect.objectContaining({ command: process.execPath, args: ['models'] }));
    });

    describe('Codex catalog commits', () => {
      const settingsPath = '.claudian/claudian-settings.json';
      const discoveredModel = {
        defaultReasoningEffort: 'medium',
        defaultServiceTier: null,
        description: 'Committed model',
        displayName: 'Committed model',
        inputModalities: ['text' as const],
        isDefault: true,
        model: 'committed-model',
        serviceTiers: [],
        supportedReasoningEfforts: [{ value: 'medium', description: 'Balanced' }],
      };

      async function prepareCodexCatalog(beforeResult?: () => void) {
        const files = fixture.installVaultFiles({});
        await fixture.plugin.onload();
        // Only selected models persist, so select the model the catalog will list.
        updateCodexProviderSettings(fixture.plugin.settings, { enabled: true, visibleModels: ['committed-model'] });
        // A raw runtime ID that model normalization encodes once the catalog lists it.
        Object.assign(fixture.plugin.settings, { settingsProvider: 'codex', model: 'committed-model' });
        const resolveFromSettings = vi.fn().mockReturnValue('/configured/codex');
        vi.spyOn(codexProviderRegistration.workspace, 'initialize').mockResolvedValue({
          cliResolver: { reset: vi.fn(), resolveFromSettings },
        });
        const coordinator = new CodexModelCatalogCoordinator(
          fixture.plugin.providerHost.getRuntimeHost('codex'),
          {
            discoverModels: vi.fn(async () => {
              beforeResult?.();
              return { kind: 'completed' as const, models: [discoveredModel] };
            }),
          },
          createCodexModelCatalogCommit(fixture.plugin.providerHost),
        );
        const writes = () => fixture.app.vault.adapter.write.mock.calls
          .filter(([path]) => path === settingsPath);
        return { coordinator, files, writes, writesBefore: writes().length, resolveFromSettings };
      }

      it.each(['environment', 'CLI path'])('rejects a catalog when its %s changes during discovery', async change => {
        const { coordinator, files, writes, writesBefore, resolveFromSettings } = await prepareCodexCatalog(() => {
          if (change === 'CLI path') resolveFromSettings.mockReturnValue('/replacement/codex');
          else updateCodexProviderSettings(fixture.plugin.settings, { environmentVariables: 'OPENAI_API_KEY=rotated' });
        });
        const persistedBefore = files.get(settingsPath);

        await expect(coordinator.refresh()).resolves.toMatchObject({ refreshed: false });

        expect(writes()).toHaveLength(writesBefore);
        expect(files.get(settingsPath)).toBe(persistedBefore);
        expect(getCodexProviderSettings(fixture.plugin.settings).discoveredModels).toEqual([]);
        expect(fixture.plugin.settings.model).toBe('committed-model');
        await coordinator.dispose();
      });

      it('persists an accepted catalog and the selection normalization it enables in one write', async () => {
        const { coordinator, files, writes, writesBefore } = await prepareCodexCatalog();

        await expect(coordinator.refresh()).resolves.toMatchObject({ refreshed: true });

        expect(writes()).toHaveLength(writesBefore + 1);
        const persisted = JSON.parse(files.get(settingsPath)!);
        expect(persisted.model).toBe('openai-codex/committed-model');
        expect(persisted.providerConfigs.codex.selectedModels.map((model: { model: string }) => model.model))
          .toEqual(['committed-model']);
        expect(fixture.plugin.settings.model).toBe('openai-codex/committed-model');
        expect(getCodexProviderSettings(fixture.plugin.settings).discoveredModels.map(model => model.model))
          .toEqual(['committed-model']);
        await coordinator.dispose();
      });
    });

    it('recovers the committed environment before surfacing a post-commit publication failure', async () => {
      await fixture.plugin.onload();
      updateGrokProviderSettings(fixture.plugin.settings, {
        enabled: true,
        environmentVariables: 'GROK_PROFILE=old',
      });
      const publicationError = new Error('post-commit publication failed');
      const publishSpy = vi.spyOn(fixture.plugin['chatViews'], 'publishSettings')
        .mockRejectedValueOnce(publicationError);
      const { modelCatalog } = await ProviderWorkspaceRegistry.ensureInitialized(fixture.plugin.providerHost, 'grok');
      const markStale = vi.spyOn(modelCatalog!, 'markStale');
      const invalidateProviderCommandCaches = vi.fn();
      const refreshModelSelector = vi.fn();
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([fixture.createUnopenedView({
        invalidateProviderCommandCaches,
        refreshModelSelector,
      })]);
      const initialGeneration = fixture.plugin.executionLifecycleRegistry
        .getProviderGeneration('grok');

      try {
        const firstError = await fixture.plugin.providerHost.applyEnvironmentVariables(
          'provider:grok',
          'GROK_PROFILE=committed',
        ).catch(error => error);

        expect(fixture.plugin.providerHost.getEnvironmentVariablesForScope('provider:grok'))
          .toBe('GROK_PROFILE=committed');
        expect(markStale).toHaveBeenCalledTimes(1);
        expect(markStale).toHaveBeenCalledWith();
        expect(invalidateProviderCommandCaches).toHaveBeenCalledWith(['grok']);
        expect(refreshModelSelector).toHaveBeenCalledTimes(1);
        expect(fixture.plugin.executionLifecycleRegistry.getProviderGeneration('grok'))
          .toBe(initialGeneration + 1);
        expect(firstError).toMatchObject({ committed: true, cause: publicationError });

        await fixture.plugin.providerHost.applyEnvironmentVariables('provider:grok', 'GROK_PROFILE=next');

        expect(fixture.plugin.providerHost.getEnvironmentVariablesForScope('provider:grok')).toBe('GROK_PROFILE=next');
        expect(markStale).toHaveBeenCalledTimes(2);
        expect(fixture.plugin.executionLifecycleRegistry.getProviderGeneration('grok'))
          .toBe(initialGeneration + 2);
      } finally {
        markStale.mockRestore();
        publishSpy.mockRestore();
      }
    });

    it('restores the committed Grok context before releasing a failed settings transition', async () => {
      await fixture.plugin.onload();
      updateGrokProviderSettings(fixture.plugin.settings, {
        enabled: true,
        environmentVariables: 'GROK_PROFILE=old',
      });
      writeGrokCatalog(fixture.plugin.settings, {
        defaultModelId: 'old-model',
        fingerprint: 'old-catalog',
        models: [{
          displayName: 'Old model',
          rawId: 'old-model',
          reasoningEfforts: [],
          supportsReasoning: false,
        }],
        refreshedAt: 1,
      });
      updateGrokProviderSettings(fixture.plugin.settings, {
        environmentHash: grokEnvironmentHash(fixture.plugin.settings),
      });
      const committed = structuredClone(getGrokProviderSettings(fixture.plugin.settings));
      let contextAtRelease: ReturnType<typeof getGrokProviderSettings> | null = null;
      const unregister = fixture.plugin.executionLifecycleRegistry.registerTransitionHook('grok', {
        afterTransition() {
          contextAtRelease = structuredClone(getGrokProviderSettings(fixture.plugin.settings));
        },
      });
      const writeError = new Error('settings write failed');
      fixture.app.vault.adapter.write.mockRejectedValueOnce(writeError);

      await expect(fixture.plugin.providerHost.applyEnvironmentVariables(
        'provider:grok',
        'GROK_PROFILE=new',
      )).rejects.toBe(writeError);

      expect(fixture.app.vault.adapter.write).toHaveBeenCalledTimes(1);
      expect(contextAtRelease).toEqual(committed);
      expect(getGrokProviderSettings(fixture.plugin.settings)).toEqual(committed);
      expect(fixture.plugin.providerHost.getEnvironmentVariablesForScope('provider:grok')).toBe('GROK_PROFILE=old');
      expect(getGrokProviderSettings(fixture.plugin.settings).currentCatalog).toEqual(
        committed.currentCatalog,
      );

      expect(fixture.plugin.providerHost.getEnvironmentVariablesForScope('provider:grok')).toBe('GROK_PROFILE=old');

      await fixture.plugin.providerHost.applyEnvironmentVariables('provider:grok', 'GROK_PROFILE=new');

      expect(fixture.app.vault.adapter.write).toHaveBeenCalledTimes(2);
      expect(fixture.plugin.providerHost.getEnvironmentVariablesForScope('provider:grok')).toBe('GROK_PROFILE=new');
      expect(getGrokProviderSettings(fixture.plugin.settings).environmentHash)
        .not.toBe(committed.environmentHash);
      expect(getGrokProviderSettings(fixture.plugin.settings).currentCatalog?.models[0].rawId).toBe('old-model');
      unregister();
    });

    it('updates runtime env vars when changed', async () => {
      await fixture.plugin.onload();

      await expect(fixture.plugin.providerHost.applyEnvironmentVariables('shared', 'A=2')).resolves.toEqual(['shared']);
      expect(fixture.plugin.providerHost.getEnvironmentVariablesForScope('shared')).toBe('A=2');

      await fixture.plugin.providerHost.applyEnvironmentVariables('shared', 'A=3');
      expect(fixture.plugin.providerHost.getEnvironmentVariablesForScope('shared')).toBe('A=3');

      // No change - should not update
      const currentEnv = fixture.plugin.providerHost.getEnvironmentVariablesForScope('shared');
      await expect(fixture.plugin.providerHost.applyEnvironmentVariables('shared', 'A=3')).resolves.toEqual([]);
      expect(fixture.plugin.providerHost.getEnvironmentVariablesForScope('shared')).toBe(currentEnv);
    });

    it('keeps session bindings when an environment change moves the native store', async () => {
      await fixture.plugin.onload();

      const conv = await fixture.createBoundConversation('claude', 'session-123');
      await fixture.host.updateConversation(conv.id, { providerState: { providerSessionId: 'session-123' } });

      await fixture.plugin.providerHost.applyEnvironmentVariables('provider:claude', 'CLAUDE_CONFIG_DIR=/moved/claude-home');

      const updated = await fixture.host.getConversationById(conv.id);
      expect(updated).toEqual(expect.objectContaining({
        sessionId: 'session-123',
        providerState: { providerSessionId: 'session-123' },
      }));
    });

    it('serializes overlapping environment writes', async () => {
      await fixture.plugin.onload();
      const settingsPath = '.claudian/claudian-settings.json';
      let finishFirstWrite!: () => void;
      const firstWriteRelease = new Promise<void>((resolve) => {
        finishFirstWrite = resolve;
      });
      let markFirstWriteStarted!: () => void;
      const firstWriteStarted = new Promise<void>((resolve) => {
        markFirstWriteStarted = resolve;
      });
      const settingsWrites: string[] = [];
      fixture.app.vault.adapter.write.mockImplementation(async (path: string, content: string) => {
        if (path !== settingsPath) return;
        settingsWrites.push(JSON.parse(content).providerConfigs.claude.environmentVariables);
        if (settingsWrites.length === 1) {
          markFirstWriteStarted();
          await firstWriteRelease;
        }
      });

      const firstUpdate = fixture.plugin.providerHost.applyEnvironmentVariables(
        'provider:claude',
        'ANTHROPIC_BASE_URL=https://first-overlap.example.com',
      );
      await firstWriteStarted;
      let secondUpdateSettled = false;
      const secondUpdate = fixture.plugin.providerHost.applyEnvironmentVariables(
        'provider:claude',
        'ANTHROPIC_BASE_URL=https://second-overlap.example.com',
      ).finally(() => {
        secondUpdateSettled = true;
      });
      await setImmediate();
      const writesWhileFirstWritePending = [...settingsWrites];
      const secondSettledWhileFirstWritePending = secondUpdateSettled;

      finishFirstWrite();
      await Promise.all([firstUpdate, secondUpdate]);

      expect(writesWhileFirstWritePending).toEqual(['ANTHROPIC_BASE_URL=https://first-overlap.example.com']);
      expect(secondSettledWhileFirstWritePending).toBe(false);
      expect(settingsWrites).toEqual([
        'ANTHROPIC_BASE_URL=https://first-overlap.example.com',
        'ANTHROPIC_BASE_URL=https://second-overlap.example.com',
      ]);
      expect(fixture.plugin.providerHost.getEnvironmentVariablesForScope('provider:claude'))
        .toBe('ANTHROPIC_BASE_URL=https://second-overlap.example.com');
    });

    it('restarts provider executions through the lifecycle registry when env changes', async () => {
      await fixture.plugin.onload();
      const initialGeneration = fixture.plugin.executionLifecycleRegistry
        .getProviderGeneration('claude');

      const mockView = fixture.createUnopenedView({
        getTabManager: vi.fn(),
        invalidateProviderCommandCaches: vi.fn(),
        refreshModelSelector: vi.fn(),
      });
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([fixture.createUnopenedView(mockView)]);

      // Change env but not in a way that affects model
      await fixture.plugin.providerHost.applyEnvironmentVariables('shared', 'SOME_VAR=value');

      expect(fixture.plugin.executionLifecycleRegistry.getProviderGeneration('claude'))
        .toBe(initialGeneration + 1);
      expect(mockView.getTabManager).not.toHaveBeenCalled();
    });

    it('does not inspect open tab execution state during provider transitions', async () => {
      await fixture.plugin.onload();

      const createView = () => {
        const getTabManager = vi.fn();
        return {
          getTabManager,
          view: {
            getTabManager,
            invalidateProviderCommandCaches: vi.fn(),
            refreshModelSelector: vi.fn(),
          },
        };
      };
      const first = createView();
      const second = createView();
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([
        fixture.createUnopenedView(first.view),
        fixture.createUnopenedView(second.view),
      ]);

      await fixture.plugin.providerHost.applyEnvironmentVariables('shared', 'SOME_VAR=value');

      expect(first.getTabManager).not.toHaveBeenCalled();
      expect(second.getTabManager).not.toHaveBeenCalled();
    });

    it('does not touch an initialized blank Grok tab during an environment transition', async () => {
      await fixture.plugin.onload();
      const initialGeneration = fixture.plugin.executionLifecycleRegistry
        .getProviderGeneration('grok');

      const mockView = fixture.createUnopenedView({
        getTabManager: vi.fn(),
        invalidateProviderCommandCaches: vi.fn(),
        refreshModelSelector: vi.fn(),
      });
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([fixture.createUnopenedView(mockView)]);

      await fixture.plugin.providerHost.applyEnvironmentVariables(
        'provider:grok',
        'GROK_PROFILE=first-turn-reload',
      );

      expect(fixture.plugin.executionLifecycleRegistry.getProviderGeneration('grok'))
        .toBe(initialGeneration + 1);
      expect(mockView.getTabManager).not.toHaveBeenCalled();
    });

    it('does not coordinate environment changes through open Grok tabs', async () => {
      await fixture.plugin.onload();
      const conversation = await fixture.host.createConversation({ providerId: 'grok' });
      const initialGeneration = fixture.plugin.executionLifecycleRegistry
        .getProviderGeneration('grok');
      const mockView = fixture.createUnopenedView({
        getTabManager: vi.fn(),
        invalidateProviderCommandCaches: vi.fn(),
        refreshModelSelector: vi.fn(),
      });
      vi.spyOn(fixture.views, 'getAllViews').mockReturnValue([fixture.createUnopenedView(mockView)]);

      await fixture.plugin.providerHost.applyEnvironmentVariables(
        'provider:grok',
        'GROK_PROFILE=streaming-first-turn',
      );

      expect(fixture.plugin.executionLifecycleRegistry.getProviderGeneration('grok'))
        .toBe(initialGeneration + 1);
      expect(mockView.getTabManager).not.toHaveBeenCalled();
      expect(fixture.host.getConversationMetadata(conversation.id)?.sessionId).toBeNull();
    });
  });

  describe('applyProviderRuntimeSettings', () => {
    it('persists the runtime fingerprint with runtime settings and keeps bindings across restart', async () => {
      const settingsPath = '.claudian/claudian-settings.json';
      const deferredMetadata = {
        id: 'runtime-settings-restart-session',
        providerId: 'codex' as const,
        title: 'Runtime settings restart session',
        createdAt: 1,
        lastActivityAt: 2,
        sessionId: 'codex-thread-id',
        providerState: { threadId: 'codex-thread-id' },
      };
      const files = fixture.installVaultFiles({
        [settingsPath]: JSON.stringify({
          model: '',
          providerConfigs: {
            codex: {
              enabled: true,
              environmentHash: '',
              environmentVariables: '',
            },
          },
          settingsProvider: 'codex',
        }),
      });

      await fixture.plugin.onload();
      const hostnameKey = getHostnameKey();
      await fixture.plugin.providerHost.applyProviderRuntimeSettings(['codex'], (settings) => {
        updateCodexProviderSettings(settings, {
          cliPathsByHost: { [hostnameKey]: '/custom/codex' },
          environmentVariables: 'OPENAI_BASE_URL=https://restart.example.test',
        });
      });

      const firstRunSettings = JSON.parse(files.get(settingsPath) ?? '{}');
      const fingerprint = firstRunSettings.providerConfigs.codex.environmentHash;
      expect(firstRunSettings.providerConfigs.codex.cliPathsByHost).toEqual({
        [hostnameKey]: '/custom/codex',
      });
      expect(fingerprint).toMatch(RUNTIME_INPUT_FINGERPRINT_PATTERN);

      fixture.plugin.onunload();
      const restartedPlugin = fixture.createPlugin();
      (restartedPlugin.loadData as Mock).mockResolvedValue({});
      const saveMetadataSpy = vi.spyOn(
        ConversationPersistenceStore.prototype,
        'saveMetadata',
      );
      const listSpy = vi.spyOn(SessionStorage.prototype, 'scan')
        .mockImplementation(async (options) => {
          options?.onBatch?.(deviceMetadataRecords(deferredMetadata));
          return {
            records: deviceMetadataRecords(deferredMetadata),
            complete: true,
            invalidMetadataCount: 0,
          };
        });
      const loadSourceSpy = mockMetadataSources(deferredMetadata);

      await restartedPlugin.onload();
      await restartedPlugin['sessionMetadata'].ensureAllLoaded();

      const restartedConversation = restartedPlugin['chatHost'].getConversationMetadata(deferredMetadata.id);
      const restartedSettings = JSON.parse(files.get(settingsPath) ?? '{}');
      const deferredWrites = saveMetadataSpy.mock.calls.filter(
        ([metadata]) => metadata.id === deferredMetadata.id,
      );
      listSpy.mockRestore();
      loadSourceSpy.mockRestore();
      saveMetadataSpy.mockRestore();

      expect(restartedConversation).toEqual(expect.objectContaining({
        sessionId: 'codex-thread-id',
        providerState: { threadId: 'codex-thread-id' },
      }));
      expect(restartedSettings.providerConfigs.codex.environmentHash).toBe(fingerprint);
      expect(deferredWrites).toEqual([]);
    });

    it('advances the Grok fingerprint while keeping session bindings', async () => {
      await fixture.plugin.onload();
      const conversation = await fixture.createBoundConversation('grok', 'grok-session-id');
      await fixture.host.updateConversation(conversation.id, {
        providerState: { sessionDirectory: '/tmp/grok/session-id' },
      });
      const hostnameKey = getHostnameKey();

      await fixture.plugin.providerHost.applyProviderRuntimeSettings(['grok'], (settings) => {
        updateGrokProviderSettings(settings, {
          cliPathsByHost: { [hostnameKey]: '/custom/grok' },
          enabled: true,
        });
      });

      const grokSettings = getGrokProviderSettings(fixture.plugin.settings);
      expect(grokSettings.environmentHash).toBe(grokEnvironmentHash(fixture.plugin.settings));
      expect(fixture.host.getConversationMetadata(conversation.id)).toEqual(expect.objectContaining({
        sessionId: 'grok-session-id',
        providerState: { sessionDirectory: '/tmp/grok/session-id' },
      }));
      expect(ProviderSettingsCoordinator.reconcileProviders(fixture.plugin.settings, ['grok']).changed).toBe(false);
    });

    it.each(['apply', 'cleanup'])('commits runtime settings before surfacing a failed %s hook', async phase => {
      await fixture.plugin.onload();
      const hostnameKey = getHostnameKey();
      const fail = () => { throw new Error('resolver reset failed'); };
      if (phase === 'cleanup') {
        onTestFinished(fixture.plugin.executionLifecycleRegistry.registerTransitionHook('codex', { afterTransition: fail }));
      }

      await expect(fixture.plugin.providerHost.applyProviderRuntimeSettings(
        ['codex'],
        (settings) => {
          updateCodexProviderSettings(settings, {
            cliPathsByHost: { [hostnameKey]: '/custom/post-commit-codex' },
            environmentVariables: 'OPENAI_BASE_URL=https://post-commit.example.test',
          });
        },
        phase === 'apply' ? fail : undefined,
      )).rejects.toMatchObject({ committed: true, cause: new Error('resolver reset failed') });

      const codexSettings = getCodexProviderSettings(fixture.plugin.settings);
      expect(codexSettings.cliPathsByHost).toEqual({
        [hostnameKey]: '/custom/post-commit-codex',
      });
      expect(codexSettings.environmentHash).toMatch(RUNTIME_INPUT_FINGERPRINT_PATTERN);
    });
  });
});

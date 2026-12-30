import '@/providers';

import { TEST_CODEX_CATALOG } from '@test/helpers/codexModels';
import { DEFAULT_CLAUDIAN_SETTINGS as DEFAULT_SETTINGS } from '@test/helpers/defaultSettings';
import type { Mocked } from 'vitest';

import {
  CLAUDIAN_SETTINGS_PATH,
  ClaudianSettingsStorage
} from '@/app/settings/ClaudianSettingsStorage';
import { getInstallationKey } from '@/core/device/InstallationKey';
import type { VaultFileAdapter } from '@/core/storage/VaultFileAdapter';
import { getClaudeProviderSettings } from '@/providers/claude/settings';
import {
  getCodexProviderSettings,
  updateCodexProviderSettings,
} from '@/providers/codex/settings';
import { getGrokProviderSettings } from '@/providers/grok/settings';
import { getOpencodeProviderSettings } from '@/providers/opencode/settings';
import { getPiProviderSettings } from '@/providers/pi/settings';

const originalPlatform = process.platform;

const mockAdapter = {
  exists: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  delete: vi.fn(),
} as unknown as Mocked<VaultFileAdapter>;

describe('ClaudianSettingsStorage', () => {
  let storage: ClaudianSettingsStorage;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    // Reset mock implementations to default resolved values
    mockAdapter.exists.mockResolvedValue(false);
    mockAdapter.read.mockResolvedValue('{}');
    mockAdapter.write.mockResolvedValue(undefined);
    mockAdapter.delete.mockResolvedValue(undefined);
    storage = new ClaudianSettingsStorage(mockAdapter, DEFAULT_SETTINGS);
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  describe('load', () => {
    it('retires obsolete saved settings while preserving current settings and provider configuration', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        ...DEFAULT_SETTINGS,
        persistentExternalContextPaths: ['/old/project'],
        maxWarmAgentProcesses: 7,
        projectSort: 'created',
        showMessageTimestamps: true,
        userName: 'Ada',
        providerConfigs: { claude: { loadUserSettings: true } },
      }));

      const loaded = await storage.load();
      const written = JSON.parse(mockAdapter.write.mock.calls.at(-1)![1]);

      expect(loaded.userName).toBe('Ada');
      expect(written.userName).toBe('Ada');
      expect(written.providerConfigs.claude.loadUserSettings).toBe(true);
      expect(loaded).not.toHaveProperty('persistentExternalContextPaths');
      expect(written).not.toHaveProperty('persistentExternalContextPaths');
      expect(loaded).not.toHaveProperty('maxWarmAgentProcesses');
      expect(written).not.toHaveProperty('maxWarmAgentProcesses');
      expect(written).not.toHaveProperty('projectSort');
      expect(loaded).not.toHaveProperty('showMessageTimestamps');
      expect(written).not.toHaveProperty('showMessageTimestamps');
    });

    it.each([
      ['pinnedLinkedNotePaths', ['Old.md']],
      ['enableFilePane', true],
      ['enableAutoScroll', false],
      ['persistentExternalContextPaths', ['/old/project']],
      ['hiddenProviderCommands', {}],
      ['enableWidgets', false],
      ['mediaFolder', 'Old attachments'],
    ] as const)('removes retired %s even when no other settings need migration', async (key, value) => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({ lastSelectedChatModel: null, [key]: value }));

      const loaded = await storage.load();
      expect(loaded).not.toHaveProperty(key);
      expect(mockAdapter.write).toHaveBeenCalledTimes(1);
      expect(JSON.parse(mockAdapter.write.mock.calls[0][1])).not.toHaveProperty(key);
    });

    it('drops retired display fields without forcing an immediate rewrite', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({ lastSelectedChatModel: null, showMessageTimestamps: true }));

      const loaded = await storage.load();
      expect(loaded).not.toHaveProperty('showMessageTimestamps');
      expect(mockAdapter.write).not.toHaveBeenCalled();
    });

    it('should parse valid JSON and merge with defaults', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        model: 'claude-opus-4-5',
        userName: 'TestUser',
      }));

      const result = await storage.load();

      expect(result.model).toBe('claude-opus-4-5');
      expect(result.userName).toBe('TestUser');
      // Defaults should still be present for unspecified fields
      expect(result.effortLevel).toBe(DEFAULT_SETTINGS.effortLevel);
    });

    it('preserves an explicitly stored provider-qualified chat model selection', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        lastSelectedChatModel: {
          providerId: 'codex',
          model: 'codex/gpt-5',
        },
      }));

      const result = await storage.load();

      expect(result.lastSelectedChatModel).toEqual({
        providerId: 'codex',
        model: 'codex/gpt-5',
      });
    });

    it('preserves an explicitly stored null chat model selection', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        lastSelectedChatModel: null,
      }));

      const result = await storage.load();

      expect(result.lastSelectedChatModel).toBeNull();
      expect(mockAdapter.write).not.toHaveBeenCalled();
    });

    it('normalizes a malformed stored chat model selection to null', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        lastSelectedChatModel: {
          providerId: 'codex',
          model: 42,
        },
      }));

      const result = await storage.load();
      const writtenContent = JSON.parse(mockAdapter.write.mock.calls[0][1]);

      expect(result.lastSelectedChatModel).toBeNull();
      expect(writtenContent.lastSelectedChatModel).toBeNull();
    });

    it.each([
      {
        stored: { providerId: 'codex', model: 'codex/gpt-5', reasoning: 'low' },
        expected: { providerId: 'codex', model: 'codex/gpt-5', reasoning: 'low' },
      },
      { stored: { providerId: 'codex', model: 'codex/gpt-5', reasoning: 7 }, expected: { providerId: 'codex', model: 'codex/gpt-5' } },
      { stored: { providerId: 'codex', model: 42 }, expected: null },
      { stored: undefined, expected: null },
    ])('loads the inline edit default model $stored as $expected', async ({ stored, expected }) => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify(stored === undefined ? {} : { inlineEditModel: stored }));

      expect((await storage.load()).inlineEditModel).toEqual(expected);
    });

    it('does not seed the last chat model from the top-level projection and keeps that projection', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        settingsProvider: 'codex',
        model: 'codex/gpt-5.7',
        savedProviderModel: {
          codex: 'codex/gpt-5.6',
        },
        providerConfigs: {
          codex: { enabled: true },
        },
      }));

      const result = await storage.load();

      expect(result.lastSelectedChatModel).toBeNull();
      expect(result.settingsProvider).toBe('codex');
      expect(result.model).toBe('codex/gpt-5.7');
    });

    it('ignores retired placement and flat provider settings', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({ openInMainTab: true, claudeCliPath: '/retired', codexCliPath: '/retired', environmentVariables: 'ANTHROPIC_API_KEY=retired\nHTTP_PROXY=retired', hiddenSlashCommands: ['retired'] }));
      const result = await storage.load();
      expect(result.chatViewPlacement).toBe(DEFAULT_SETTINGS.chatViewPlacement);
      expect(getClaudeProviderSettings(result).cliPathsByHost).toEqual({});
      expect(getCodexProviderSettings(result).cliPathsByHost).toEqual({});
      expect(getClaudeProviderSettings(result).environmentVariables).toBe('');
      expect(result.sharedEnvironmentVariables).toBe('');
      expect(result.hiddenCommands).toEqual([]);
    });

    it.each([
      [{ enableAutoScroll: false }, 'off'],
      [{ enableAutoScroll: true }, 'prompt'],
      [{ autoScrollMode: 'invalid' }, 'prompt'],
      [{ autoScrollMode: 'always', enableAutoScroll: false }, 'always'],
    ] as const)('normalizes auto-scroll preferences from %j to %s', async (stored, mode) => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({ ...DEFAULT_SETTINGS, autoScrollMode: undefined, ...stored }));

      const settings = await storage.load();
      expect(settings.autoScrollMode).toBe(mode);
      expect(settings).not.toHaveProperty('enableAutoScroll');
      const written = JSON.parse(mockAdapter.write.mock.calls[0][1]);
      expect(written.autoScrollMode).toBe(mode);
      expect(written).not.toHaveProperty('enableAutoScroll');
    });

    it('normalizes invalid chatViewPlacement values', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        chatViewPlacement: 'floating-window',
      }));

      const result = await storage.load();
      const writtenContent = JSON.parse(mockAdapter.write.mock.calls[0][1]);

      expect(result.chatViewPlacement).toBe('right-sidebar');
      expect(writtenContent.chatViewPlacement).toBe('right-sidebar');
    });

    it.each([
      [{}, true],
      [{ narrowChatContextPlacement: 'header' }, true],
      [{ narrowChatContextPlacement: 'footer' }, false],
      [{ narrowChatContextPlacement: 'sidebar' }, true],
      [{ showChatTitle: false, narrowChatContextPlacement: 'header' }, false],
      [{ showChatTitle: 'false' }, true],
    ])('loads the title preference from %j as %s', async (stored, expected) => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify(stored));

      const result = await storage.load();

      expect(result.showChatTitle).toBe(expected);
      expect(result).not.toHaveProperty('narrowChatContextPlacement');
      await storage.save(result);
      const written = JSON.parse(mockAdapter.write.mock.calls.at(-1)![1]);
      expect(written.showChatTitle).toBe(expected);
      expect(written).not.toHaveProperty('narrowChatContextPlacement');
    });

    it('normalizes dual-pane preferences and removes retired display settings', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        enableDualPane: 'yes',
        enableFilePane: 'yes',
        restoreTabsOnStartup: false,
        expandFileEditsByDefault: true,
        deferMathRenderingDuringStreaming: false,
        dualPaneSide: 'top',
      }));

      const result = await storage.load();
      const writtenContent = JSON.parse(mockAdapter.write.mock.calls[0][1]);

      expect(result.enableDualPane).toBe(true);
      expect(result.dualPaneSide).toBe('right');
      expect(writtenContent.enableDualPane).toBe(true);
      expect(writtenContent.dualPaneSide).toBe('right');
      for (const retired of ['enableFilePane', 'restoreTabsOnStartup', 'expandFileEditsByDefault', 'deferMathRenderingDuringStreaming']) {
        expect(result).not.toHaveProperty(retired);
        expect(writtenContent).not.toHaveProperty(retired);
      }
    });

    it.each([
      ['missing', {}, true],
      ['disabled', { enableZenMode: false }, false],
      ['enabled', { enableZenMode: true }, true],
    ])('loads a %s zen mode preference', async (_label, stored, expected) => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify(stored));

      const result = await storage.load();

      expect(result.enableZenMode).toBe(expected);
      const writtenValues = mockAdapter.write.mock.calls
        .map(([, content]) => (JSON.parse(content) as Record<string, unknown>).enableZenMode)
        .filter(value => value !== undefined);
      expect(writtenValues.every(value => value === expected)).toBe(true);
    });

    it('persists a normalized invalid zen mode preference', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({ enableZenMode: 'yes' }));

      const result = await storage.load();

      expect(result.enableZenMode).toBe(true);
      expect(JSON.parse(mockAdapter.write.mock.calls.at(-1)![1]).enableZenMode).toBe(true);
    });

    describe('flavor status texts', () => {
      it.each([
        ['missing', {}, true],
        ['disabled', { enableFlavorTexts: false }, false],
        ['enabled', { enableFlavorTexts: true }, true],
      ])('loads a %s flavor text preference', async (_label, stored, expected) => {
        mockAdapter.exists.mockResolvedValue(true);
        mockAdapter.read.mockResolvedValue(JSON.stringify(stored));

        const result = await storage.load();

        expect(result.enableFlavorTexts).toBe(expected);
        const writtenValues = mockAdapter.write.mock.calls
          .map(([, content]) => (JSON.parse(content) as Record<string, unknown>).enableFlavorTexts)
          .filter(value => value !== undefined);
        expect(writtenValues.every(value => value === expected)).toBe(true);
      });

      it('persists a normalized invalid flavor text preference', async () => {
        mockAdapter.exists.mockResolvedValue(true);
        mockAdapter.read.mockResolvedValue(JSON.stringify({ enableFlavorTexts: 'yes' }));

        const result = await storage.load();

        expect(result.enableFlavorTexts).toBe(true);
        expect(JSON.parse(mockAdapter.write.mock.calls.at(-1)![1]).enableFlavorTexts).toBe(true);
      });
    });

    it.each([
      ['missing', {}, null],
      ['docked', { zenModePosition: null }, null],
      ['moved', { zenModePosition: { x: -0.2, y: 0.375 } }, { x: -0.2, y: 0.375 }],
      ['malformed', { zenModePosition: { x: '1', y: 0.5 } }, null],
    ])('loads a %s zen panel position', async (_label, stored, expected) => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify(stored));

      const result = await storage.load();

      expect(result.zenModePosition).toEqual(expected);
    });

    it.each([
      ['missing', {}, null],
      ['default', { zenModeHistoryHeight: null }, null],
      ['positive integer', { zenModeHistoryHeight: 420 }, 420],
      ['rounded float', { zenModeHistoryHeight: 420.6 }, 421],
      ['zero', { zenModeHistoryHeight: 0 }, null],
      ['negative', { zenModeHistoryHeight: -5 }, null],
      ['non-number', { zenModeHistoryHeight: 'tall' }, null],
    ])('loads a %s zen panel history height', async (_label, stored, expected) => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify(stored));

      const result = await storage.load();

      expect(result.zenModeHistoryHeight).toEqual(expected);
    });

    it('normalizes claude provider CLI paths from loaded data', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        providerConfigs: {
          claude: {
            cliPathsByHost: {
          'host-a': '/custom/path-a',
          'host-b': '/custom/path-b',
        }
        }
        },
      }));

      const result = await storage.load();

      expect(getClaudeProviderSettings(result).cliPathsByHost['host-a']).toBe('/custom/path-a');
      expect(getClaudeProviderSettings(result).cliPathsByHost['host-b']).toBe('/custom/path-b');
    });

    it('normalizes codex provider CLI paths from loaded data', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        providerConfigs: {
          codex: {
            cliPathsByHost: {
          'host-a': '/custom/codex-a',
          'host-b': '/custom/codex-b',
        }
        }
        },
      }));

      const result = await storage.load();

      expect(getCodexProviderSettings(result).cliPathsByHost['host-a']).toBe('/custom/codex-a');
      expect(getCodexProviderSettings(result).cliPathsByHost['host-b']).toBe('/custom/codex-b');
    });

    it('preserves hostname-scoped provider settings without assigning them to the current device', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        lastSelectedChatModel: null,
        providerConfigs: {
          claude: {
            cliPathsByHost: {
              'host-a': '/custom/claude-a',
              'host-b': '/custom/claude-b',
            },
          },
          codex: {
            cliPathsByHost: {
              'host-a': '/custom/codex-a',
              'host-b': '/custom/codex-b',
            },
            installationMethodsByHost: {
              'host-a': 'wsl',
              'host-b': 'native-windows',
            },
            wslDistroOverridesByHost: {
              'host-a': 'Ubuntu',
              'host-b': 'Debian',
            },
          },
          opencode: {
            cliPathsByHost: {
              'host-a': '/custom/opencode-a',
              'host-b': '/custom/opencode-b',
            },
          },
          pi: {
            cliPathsByHost: {
              'host-a': '/custom/pi-a',
              'host-b': '/custom/pi-b',
            },
          },
        },
      }));

      const result = await storage.load();
      const claudeSettings = getClaudeProviderSettings(result);
      const codexSettings = getCodexProviderSettings(result);
      const opencodeSettings = getOpencodeProviderSettings(result);
      const piSettings = getPiProviderSettings(result);
      const persistedOpencodeConfig = result.providerConfigs.opencode as Record<string, unknown>;
      const persistedPiConfig = result.providerConfigs.pi as Record<string, unknown>;

      expect(claudeSettings.cliPathsByHost).toEqual({
        'host-a': '/custom/claude-a',
        'host-b': '/custom/claude-b',
      });
      expect(codexSettings.cliPathsByHost).toEqual({
        'host-a': '/custom/codex-a',
        'host-b': '/custom/codex-b',
      });
      expect(codexSettings.installationMethod).toBe('native-windows');
      expect(codexSettings.installationMethodsByHost).toEqual({
        'host-a': 'wsl',
        'host-b': 'native-windows',
      });
      expect(codexSettings.wslDistroOverride).toBe('');
      expect(codexSettings.wslDistroOverridesByHost).toEqual({
        'host-a': 'Ubuntu',
        'host-b': 'Debian',
      });
      expect(opencodeSettings.cliPathsByHost).toEqual({
        'host-a': '/custom/opencode-a',
        'host-b': '/custom/opencode-b',
      });
      expect(piSettings.cliPathsByHost).toEqual({
        'host-a': '/custom/pi-a',
        'host-b': '/custom/pi-b',
      });
      expect(persistedOpencodeConfig.cliPathsByHost).toEqual({
        'host-a': '/custom/opencode-a',
        'host-b': '/custom/opencode-b',
      });
      expect(persistedPiConfig.cliPathsByHost).toEqual({
        'host-a': '/custom/pi-a',
        'host-b': '/custom/pi-b',
      });
      expect(mockAdapter.write).toHaveBeenCalledTimes(1);
    });

    it('clears Codex Windows installation settings on non-Windows hosts during normalization', async () => {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        providerConfigs: {
          codex: {
            cliPathsByHost: {
              [getInstallationKey()]: '/opt/homebrew/bin/codex',
            },
            installationMethodsByHost: {
              [getInstallationKey()]: 'native-windows',
              'host-b': 'wsl',
            },
            wslDistroOverridesByHost: {
              [getInstallationKey()]: 'Ubuntu',
              'host-b': 'Debian',
            },
          },
        },
      }));

      const result = await storage.load();
      const codexSettings = getCodexProviderSettings(result);
      const writtenContent = JSON.parse(mockAdapter.write.mock.calls[0][1]);

      expect(codexSettings.cliPathsByHost).toEqual({
        [getInstallationKey()]: '/opt/homebrew/bin/codex',
      });
      expect(codexSettings.installationMethodsByHost).toEqual({
        'host-b': 'wsl',
      });
      expect(codexSettings.wslDistroOverridesByHost).toEqual({
        'host-b': 'Debian',
      });
      expect(writtenContent.providerConfigs.codex.installationMethodsByHost).toEqual({
        'host-b': 'wsl',
      });
      expect(writtenContent.providerConfigs.codex.wslDistroOverridesByHost).toEqual({
        'host-b': 'Debian',
      });
    });

    it('preserves Grok hostname-scoped CLI and catalog maps', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        providerConfigs: {
          grok: {
            catalogsByHost: {
              'host-a': {
                defaultModelId: 'grok-4.5',
                fingerprint: 'current',
                models: [{ displayName: 'Grok 4.5', rawId: 'grok-4.5' }],
                refreshedAt: 1,
              },
              'host-b': {
                defaultModelId: null,
                fingerprint: 'other',
                models: [],
                refreshedAt: 2,
              },
            },
            cliPathsByHost: {
              'host-a': '/custom/grok-a',
              'host-b': '/custom/grok-b',
            },
            enabled: true,
          },
        },
      }));

      const result = await storage.load();
      const grokSettings = getGrokProviderSettings(result);
      const writtenContent = JSON.parse(mockAdapter.write.mock.calls[0][1]);

      expect(grokSettings.cliPathsByHost).toEqual({
        'host-a': '/custom/grok-a',
        'host-b': '/custom/grok-b',
      });
      expect(grokSettings.catalogsByHost).toEqual(expect.objectContaining({
        'host-a': expect.objectContaining({ fingerprint: 'current' }),
        'host-b': expect.objectContaining({ fingerprint: 'other' }),
      }));
      expect(writtenContent.providerConfigs.grok.cliPathsByHost).toEqual({
        'host-a': '/custom/grok-a',
        'host-b': '/custom/grok-b',
      });
      expect(writtenContent.providerConfigs.grok.selectedModelsByHost).toEqual(expect.objectContaining({
        'host-a': expect.objectContaining({ fingerprint: 'current' }),
        'host-b': expect.objectContaining({ fingerprint: 'other' }),
      }));
    });

    it('ignores retired Codex installation scalars without rewriting them', async () => {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        providerConfigs: {
          codex: {
            enabled: true,
            installationMethod: 'wsl',
            wslDistroOverride: 'Ubuntu',
            cliPathsByHost: {
              'host-a': '/opt/homebrew/bin/codex',
            },
          },
        },
      }));

      const result = await storage.load();
      const codexConfig = result.providerConfigs.codex as Record<string, unknown>;
      const writtenContent = JSON.parse(mockAdapter.write.mock.calls[0][1]);

      expect(getCodexProviderSettings(result).installationMethod).toBe('native-windows');
      expect(getCodexProviderSettings(result).wslDistroOverride).toBe('');
      expect(codexConfig).toHaveProperty('installationMethod');
      expect(codexConfig).toHaveProperty('wslDistroOverride');
      expect(writtenContent.providerConfigs.codex).toHaveProperty('installationMethod');
      expect(writtenContent.providerConfigs.codex).toHaveProperty('wslDistroOverride');
    });

    it('defaults Codex installation method and WSL distro override when missing', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({}));

      const result = await storage.load();

      expect(getCodexProviderSettings(result).installationMethod).toBe('native-windows');
      expect(getCodexProviderSettings(result).wslDistroOverride).toBe('');
    });

    it('loads a persisted Codex model catalog with hand-picked model IDs', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        providerConfigs: {
          codex: {
            enabled: true,
            discoveredModels: TEST_CODEX_CATALOG,
            visibleModels: ['gpt-5.4-mini'],
          },
        },
      }));

      const result = await storage.load();
      const codexSettings = getCodexProviderSettings(result);

      expect(codexSettings.discoveredModels).toEqual(TEST_CODEX_CATALOG);
      expect(codexSettings.visibleModels).toEqual(['gpt-5.4-mini']);
    });

    it('normalizes invalid Codex installation fields from provider config', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        providerConfigs: {
          codex: {
            installationMethod: 'auto',
            wslDistroOverride: 42,
          },
        },
      }));

      const result = await storage.load();

      expect(getCodexProviderSettings(result).installationMethod).toBe('native-windows');
      expect(getCodexProviderSettings(result).wslDistroOverride).toBe('');
    });

    it('does not inherit another host WSL selection from host-scoped provider config', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        providerConfigs: {
          codex: {
            installationMethodsByHost: {
              'host-b': 'wsl',
            },
            wslDistroOverridesByHost: {
              'host-b': 'Ubuntu',
            },
          },
        },
      }));

      const result = await storage.load();

      expect(getCodexProviderSettings(result).installationMethod).toBe('native-windows');
      expect(getCodexProviderSettings(result).wslDistroOverride).toBe('');
    });

    it('leaves retired Claude 1M toggles uninterpreted', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({ providerConfigs: { claude: {
        enableOpus1M: true, enableSonnet1M: true,
      } } }));
      const result = await storage.load();
      expect(result.providerConfigs.claude).toMatchObject({ enableOpus1M: true, enableSonnet1M: true });
    });

    it('merges per-provider hidden commands into one global list and retires the old key', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        hiddenProviderCommands: {
          claude: ['commit', '/Review'],
          codex: ['$commit'],
          pi: ['skill:review', 'review'],
        },
        hiddenSlashCommands: ['legacy'],
      }));

      const result = await storage.load();
      const writtenContent = JSON.parse(mockAdapter.write.mock.calls[0][1]);

      expect(result.hiddenCommands).toEqual(['commit', 'Review', 'skill:review']);
      expect(writtenContent.hiddenCommands).toEqual(['commit', 'Review', 'skill:review']);
      expect(writtenContent).not.toHaveProperty('hiddenProviderCommands');
      expect(result).not.toHaveProperty('hiddenProviderCommands');
    });

    it('loads the vault-wide skills sync flag as a boolean', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({}));
      expect((await storage.load()).skillsSynced).toBe(false);

      mockAdapter.read.mockResolvedValue(JSON.stringify({ skillsSynced: true }));
      expect((await storage.load()).skillsSynced).toBe(true);

      mockAdapter.read.mockResolvedValue(JSON.stringify({ skillsSynced: 'yes' }));
      expect((await storage.load()).skillsSynced).toBe(false);
    });

    it('keeps an existing global hidden list over a stale per-provider map', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        hiddenCommands: ['kept', ' /kept ', ''],
        hiddenProviderCommands: { claude: ['stale'] },
      }));

      const result = await storage.load();
      const writtenContent = JSON.parse(mockAdapter.write.mock.calls[0][1]);

      expect(result.hiddenCommands).toEqual(['kept']);
      expect(writtenContent.hiddenCommands).toEqual(['kept']);
      expect(writtenContent).not.toHaveProperty('hiddenProviderCommands');
    });

    it('preserves explicit scope on stored mixed environment snippets', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        envSnippets: [{
          id: 'snippet-1',
          name: 'Mixed snippet',
          description: '',
          envVars: 'PATH=/usr/local/bin\nANTHROPIC_MODEL=claude-custom',
          scope: 'shared',
        }],
      }));

      const result = await storage.load();
      const writtenContent = JSON.parse(mockAdapter.write.mock.calls[0][1]);

      expect(result.envSnippets).toEqual([{
        id: 'snippet-1',
        name: 'Mixed snippet',
        description: '',
        envVars: 'PATH=/usr/local/bin\nANTHROPIC_MODEL=claude-custom',
        scope: 'shared',
        modelAliases: undefined,
      }]);
      expect(writtenContent.envSnippets[0].scope).toBe('shared');
    });

    it('drops retired custom context limits from settings and snippets on load', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        customContextLimits: { 'custom-model': 128_000 },
        envSnippets: [{
          id: 'snippet-1',
          name: 'Limited snippet',
          description: '',
          envVars: 'PATH=/usr/local/bin',
          contextLimits: { 'custom-model': 64_000 },
          modelAliases: { 'custom-model': 'Custom' },
        }],
      }));

      const result = await storage.load();
      const writtenContent = JSON.parse(mockAdapter.write.mock.calls[0][1]);

      expect(result).not.toHaveProperty('customContextLimits');
      expect(writtenContent).not.toHaveProperty('customContextLimits');
      expect(result.envSnippets[0]).not.toHaveProperty('contextLimits');
      expect(writtenContent.envSnippets[0]).not.toHaveProperty('contextLimits');
      expect(writtenContent.envSnippets[0].modelAliases).toEqual({ 'custom-model': 'Custom' });
    });

    it('normalizes custom model aliases on load', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        providerConfigs: {
          claude: {
            modelAliases: {
          ' custom-model ': '  Friendly model  ',
          empty: '   ',
          ignored: 123,
        }
        }
        },
        envSnippets: [{
          id: 'snippet-1',
          name: 'Aliased snippet',
          description: '',
          envVars: 'ANTHROPIC_MODEL=custom-model',
          modelAliases: {
            ' custom-model ': '  Snippet model  ',
            ignored: 123,
          },
        }],
      }));

      const result = await storage.load();
      const writtenContent = JSON.parse(mockAdapter.write.mock.calls[0][1]);

      expect(result).not.toHaveProperty('customModelAliases');
      expect(result.providerConfigs.claude?.modelAliases).toEqual({
        'custom-model': 'Friendly model',
      });
      expect(result.envSnippets[0].modelAliases).toEqual({
        'custom-model': 'Snippet model',
      });
      // The alias remains in runtime discovery, but this model is not selected for persistence.
      expect(writtenContent.providerConfigs.claude.modelAliases).toEqual({});
      expect(writtenContent.envSnippets[0].modelAliases).toEqual({
        'custom-model': 'Snippet model',
      });
    });

    it('should throw on JSON parse error', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue('invalid json');

      await expect(storage.load()).rejects.toThrow();
    });

    it('should throw on read error', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockRejectedValue(new Error('Read failed'));

      await expect(storage.load()).rejects.toThrow('Read failed');
    });
  });

  describe('save', () => {
    it('should write settings to file', async () => {
      const settings = {
        ...DEFAULT_SETTINGS,
        model: 'claude-opus-4-5' as const,
      };

      await storage.save(settings);

      expect(mockAdapter.write).toHaveBeenCalledWith(
        CLAUDIAN_SETTINGS_PATH,
        expect.any(String)
      );
      const writtenContent = JSON.parse(mockAdapter.write.mock.calls[0][1]);
      expect(writtenContent.model).toBe('claude-opus-4-5');
      expect(writtenContent.providerConfigs.codex).not.toHaveProperty('installationMethod');
      expect(writtenContent.providerConfigs.codex.installationMethodsByHost).toEqual({});
      expect(writtenContent.providerConfigs.codex).not.toHaveProperty('wslDistroOverride');
      expect(writtenContent.providerConfigs.codex.wslDistroOverridesByHost).toEqual({});
    });

    it('persists only selected Codex metadata with hand-picked model IDs', async () => {
      const settings = {
        ...DEFAULT_SETTINGS,
        providerConfigs: {
          ...DEFAULT_SETTINGS.providerConfigs,
          codex: {
            ...DEFAULT_SETTINGS.providerConfigs.codex,
            discoveredModels: TEST_CODEX_CATALOG,
            visibleModels: ['gpt-5.4-mini'],
          },
        },
      };

      await storage.save(settings);

      const writtenContent = JSON.parse(mockAdapter.write.mock.calls[0][1]);
      expect(writtenContent.providerConfigs.codex.selectedModels).toEqual([TEST_CODEX_CATALOG[1]]);
      expect(writtenContent.providerConfigs.codex.visibleModels).toEqual(['gpt-5.4-mini']);
      expect(getCodexProviderSettings(settings).discoveredModels).toEqual(TEST_CODEX_CATALOG);
    });

    it('persists an env-seeded Claude selection once so it survives removing the model keys', async () => {
      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(JSON.stringify({
        providerConfigs: {
          claude: {
            customModels: 'manual-model',
            environmentVariables: 'ANTHROPIC_MODEL=env-model\nANTHROPIC_DEFAULT_OPUS_MODEL=env-opus',
            visibleModels: null,
          },
        },
      }));

      const loaded = await storage.load();

      expect(getClaudeProviderSettings(loaded).visibleModels).toEqual(['env-model', 'env-opus', 'manual-model']);
      const persisted = JSON.parse(mockAdapter.write.mock.calls.at(-1)![1]);
      expect(persisted.providerConfigs.claude.visibleModels).toEqual(['env-model', 'env-opus', 'manual-model']);

      persisted.providerConfigs.claude.environmentVariables = '';
      mockAdapter.read.mockResolvedValue(JSON.stringify(persisted));
      expect(getClaudeProviderSettings(await storage.load()).visibleModels)
        .toEqual(['env-model', 'env-opus', 'manual-model']);
    });

    it('preserves Codex model aliases and catalog across restart', async () => {
      const settings = {
        ...DEFAULT_SETTINGS,
        providerConfigs: {
          ...DEFAULT_SETTINGS.providerConfigs,
          codex: {
            ...DEFAULT_SETTINGS.providerConfigs.codex,
            discoveredModels: TEST_CODEX_CATALOG,
            modelAliases: {
              'gpt-5.5': 'Primary',
            },
            visibleModels: null,
          },
        },
      };

      await storage.save(settings);
      const persistedContent = mockAdapter.write.mock.calls[0][1];
      const persistedSettings = JSON.parse(persistedContent);
      expect(persistedSettings.providerConfigs.codex.selectedModels).toEqual(TEST_CODEX_CATALOG);
      expect(persistedSettings.providerConfigs.codex.modelAliases).toEqual({
        'gpt-5.5': 'Primary',
      });

      mockAdapter.exists.mockResolvedValue(true);
      mockAdapter.read.mockResolvedValue(persistedContent);
      const reloaded = await storage.load();

      expect(getCodexProviderSettings(reloaded).modelAliases).toEqual({
        'gpt-5.5': 'Primary',
      });
      expect(getCodexProviderSettings(reloaded).discoveredModels).toEqual(TEST_CODEX_CATALOG);
      updateCodexProviderSettings(reloaded, { discoveredModels: TEST_CODEX_CATALOG });
      expect(getCodexProviderSettings(reloaded).modelAliases).toEqual({
        'gpt-5.5': 'Primary',
      });
    });

  });
});

function createAdapter(
  stored: Record<string, unknown>,
): Mocked<VaultFileAdapter> {
  return {
    exists: vi.fn().mockImplementation(async (path: string) => (
      path === CLAUDIAN_SETTINGS_PATH
    )),
    read: vi.fn().mockResolvedValue(JSON.stringify(stored)),
    write: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
  } as unknown as Mocked<VaultFileAdapter>;
}

describe('ClaudianSettingsStorage Linked content pins', () => {
  it('does not import the retired organization or pinned-path field and awaits the cleaned persistence', async () => {
    const adapter = createAdapter({
      sessionManagerOrganization: 'linked-note',
      pinnedLinkedNotePaths: [
        'Notes\\Plan.md',
        './Notes/Plan.md',
        'Projects//Research',
        '../outside',
      ],
    });
    let releaseWrite!: () => void;
    let signalWriteStarted!: () => void;
    const writeStarted = new Promise<void>((resolve) => {
      signalWriteStarted = resolve;
    });
    adapter.write.mockImplementation(() => new Promise<void>((resolve) => {
      signalWriteStarted();
      releaseWrite = resolve;
    }));
    const storage = new ClaudianSettingsStorage(adapter, DEFAULT_SETTINGS);

    let resolved = false;
    const load = storage.load().then((settings) => {
      resolved = true;
      return settings;
    });
    await writeStarted;

    expect(adapter.write).toHaveBeenCalledTimes(1);
    expect(resolved).toBe(false);
    releaseWrite();

    await expect(load).resolves.toMatchObject({
      sessionManagerOrganization: 'list',
      pinnedLinkedContentPaths: [],
    });
    const persisted = JSON.parse(adapter.write.mock.calls[0][1]);
    expect(persisted.sessionManagerOrganization).toBe('list');
    expect(persisted.pinnedLinkedContentPaths).toEqual([]);
    expect(persisted).not.toHaveProperty('pinnedLinkedNotePaths');
  });

  it('normalizes stored pinned paths', async () => {
    const adapter = createAdapter({
      pinnedLinkedContentPaths: [
        'Projects\\Current',
        './Projects/Current',
        '../invalid',
      ],
    });
    const storage = new ClaudianSettingsStorage(adapter, DEFAULT_SETTINGS);

    const settings = await storage.load();

    expect(settings.pinnedLinkedContentPaths).toEqual(['Projects/Current']);
    const persisted = JSON.parse(adapter.write.mock.calls[0][1]);
    expect(persisted.pinnedLinkedContentPaths).toEqual(['Projects/Current']);
    expect(persisted).not.toHaveProperty('pinnedLinkedNotePaths');
  });

  it('keeps hidden plan usage and drops values that are neither a provider nor its limits', async () => {
    const adapter = createAdapter({
      hiddenAccountUsage: { claude: ['weekly:fable', 7], antigravity: 'all', codex: true },
    });

    const settings = await new ClaudianSettingsStorage(adapter, DEFAULT_SETTINGS).load();

    expect(settings.hiddenAccountUsage).toEqual({ claude: ['weekly:fable'], antigravity: 'all' });
  });

  it('omits the retired pinned-path field from future writes', async () => {
    const adapter = createAdapter({});
    const storage = new ClaudianSettingsStorage(adapter, DEFAULT_SETTINGS);

    await storage.save({
      ...await storage.load(),
      pinnedLinkedContentPaths: ['Projects/Current'],
      pinnedLinkedNotePaths: ['Notes/Legacy.md'],
    });

    const persisted = JSON.parse(adapter.write.mock.calls.at(-1)![1]);
    expect(persisted.pinnedLinkedContentPaths).toEqual(['Projects/Current']);
    expect(persisted).not.toHaveProperty('pinnedLinkedNotePaths');
  });
});

describe('ClaudianSettingsStorage project settings', () => {
  it('replaces the retired projects organization with the default', async () => {
    const adapter = createAdapter({ sessionManagerOrganization: 'projects' });

    const settings = await new ClaudianSettingsStorage(adapter, DEFAULT_SETTINGS).load();

    expect(settings.sessionManagerOrganization).toBe('list');
    const written = JSON.parse(adapter.write.mock.calls.at(-1)![1]);
    expect(written.sessionManagerOrganization).toBe('list');
  });

});

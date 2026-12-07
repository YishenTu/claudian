import '@/providers';

import {
  TEST_CODEX_CATALOG,
  TEST_CODEX_MODEL,
  TEST_CODEX_MODEL_LABEL,
} from '@test/helpers/codexModels';
import { DEFAULT_CLAUDIAN_SETTINGS } from '@test/helpers/defaultSettings';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';

describe('ProviderRegistry', () => {
  beforeEach(() => {
    ProviderWorkspaceRegistry.clear();
    ProviderWorkspaceRegistry.setServices('claude', {
    });
    vi.spyOn(ProviderWorkspaceRegistry, 'ensureInitialized')
      .mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns capabilities for the default provider', () => {
    const caps = ProviderRegistry.getCapabilities();
    expect(caps.providerId).toBe('claude');
    expect(caps).toHaveProperty('supportsFork');
  });

  it('throws when an unknown provider is requested', () => {
    expect(() => ProviderRegistry.getCapabilities(
      'nonexistent',
    )).toThrow('Provider "nonexistent" is not registered.');
  });

  it('returns Codex capabilities', () => {
    const caps = ProviderRegistry.getCapabilities('codex');
    expect(caps.providerId).toBe('codex');
    expect(caps.supportsFork).toBe(true);
    expect(caps.rewindModes).toEqual(['conversation']);
    expect(caps.reasoningControl).toBe('effort');
  });

  it('returns OpenCode capabilities', () => {
    const caps = ProviderRegistry.getCapabilities('opencode');
    expect(caps.providerId).toBe('opencode');
    expect(caps.rewindModes).toEqual(['conversation', 'code-and-conversation']);
    expect(caps.supportsProviderCommands).toBe(true);
    expect(caps.supportsFork).toBe(true);
  });

  it('registers provider-owned subagent protocols outside the capability matrix', () => {
    const claudeAdapter = ProviderRegistry.getSubagentAdapter('claude');
    expect(claudeAdapter).toMatchObject({
      protocol: 'managed-agent',
    });
    const opencodeAdapter = ProviderRegistry.getSubagentAdapter('opencode');
    expect(opencodeAdapter).toMatchObject({
      protocol: 'managed-agent',
    });
    expect(ProviderRegistry.getSubagentAdapter('grok')).toMatchObject({
      protocol: 'lifecycle',
    });
    expect(ProviderRegistry.getSubagentAdapter('codex')).toMatchObject({
      protocol: 'lifecycle',
    });
    expect(ProviderRegistry.getSubagentAdapter('pi')).toMatchObject({
      protocol: 'lifecycle',
    });

    expect(claudeAdapter?.isSpawnTool('Agent')).toBe(true);
    expect(claudeAdapter?.isSpawnTool('Task')).toBe(false);
    expect(opencodeAdapter?.isSpawnTool('Agent')).toBe(true);
    expect(opencodeAdapter?.isSpawnTool('Task')).toBe(false);

    for (const providerId of ['claude', 'opencode', 'grok', 'codex', 'pi'] as const) {
      expect(ProviderRegistry.getCapabilities(providerId)).not.toHaveProperty(
        'supportsLegacySubagentTools',
      );
    }
  });

  it('returns Pi capabilities', () => {
    const caps = ProviderRegistry.getCapabilities('pi');
    expect(caps.providerId).toBe('pi');
    expect(caps.supportsProviderCommands).toBe(true);
    expect(caps.supportsImageAttachments).toBe(true);
    expect(caps.supportsTurnSteer).toBe(true);
    expect(caps.supportsFork).toBe(true);
  });

  it('lists registered provider ids', () => {
    const ids = ProviderRegistry.getRegisteredProviderIds();
    expect(ids).toContain('claude');
    expect(ids).toContain('codex');
    expect(ids).toContain('grok');
    expect(ids).toContain('pi');
  });

  it('filters enabled provider ids using registration metadata', () => {
    expect(ProviderRegistry.getEnabledProviderIds({
      providerConfigs: {
        codex: { enabled: false },
      },
    })).toEqual(['claude']);
    expect(ProviderRegistry.getEnabledProviderIds({
      providerConfigs: {
        codex: { enabled: true },
      },
    })).toEqual(['codex', 'claude']);
    expect(ProviderRegistry.getEnabledProviderIds({
      providerConfigs: {
        claude: { enabled: false },
        codex: { enabled: true },
      },
    })).toEqual(['codex']);
    expect(ProviderRegistry.getEnabledProviderIds({
      providerConfigs: {
        codex: { enabled: true },
        opencode: { enabled: true },
      },
    })).toEqual(['opencode', 'codex', 'claude']);
    expect(ProviderRegistry.getEnabledProviderIds({
      providerConfigs: {
        codex: { enabled: true },
        grok: { enabled: true },
        opencode: { enabled: true },
        pi: { enabled: true },
      },
    })).toEqual(['opencode', 'pi', 'grok', 'codex', 'claude']);
  });

  it('exposes the blank-tab default-provider priority', () => {
    expect(ProviderRegistry.getBlankTabProviderIds({
      providerConfigs: {
        codex: { enabled: true },
        grok: { enabled: true },
        opencode: { enabled: true },
        pi: { enabled: true },
      },
    })).toEqual(['claude', 'codex', 'grok', 'pi', 'opencode']);
  });

  it('exposes title generation models only from enabled providers', () => {
    const disabledSettings = {
      providerConfigs: {
        codex: {
          discoveredModels: TEST_CODEX_CATALOG,
          enabled: false,
        },
      },
    };
    const enabledSettings = {
      providerConfigs: {
        codex: {
          discoveredModels: TEST_CODEX_CATALOG,
          enabled: true,
        },
      },
    };

    expect(
      ProviderRegistry.getTitleGenerationModelOptions(disabledSettings)
        .some(option => option.value === `openai-codex/${TEST_CODEX_MODEL}`),
    ).toBe(false);
    expect(
      ProviderRegistry.getTitleGenerationModelOptions(enabledSettings)
        .some(option => option.value === `openai-codex/${TEST_CODEX_MODEL}`),
    ).toBe(true);

    const claudeDisabledSettings = {
      providerConfigs: {
        claude: { enabled: false },
        codex: {
          discoveredModels: TEST_CODEX_CATALOG,
          enabled: true,
        },
      },
    };
    expect(
      ProviderRegistry.getTitleGenerationModelOptions(claudeDisabledSettings)
        .some(option => option.value === 'sonnet'),
    ).toBe(false);
  });

  it('prefixes title generation model labels with their provider names', () => {
    const options = ProviderRegistry.getTitleGenerationModelOptions({
      providerConfigs: {
        claude: { discoveredModels: [{ value: 'sonnet', label: 'Sonnet', description: '' }], visibleModels: ['sonnet'] },
        codex: {
          discoveredModels: TEST_CODEX_CATALOG,
          enabled: true,
        },
        opencode: {
          enabled: true,
          discoveredModels: [{ label: 'zai-coding-plan/GLM-5.3', rawId: 'zai-coding-plan/glm-5.3' }],
          visibleModels: ['zai-coding-plan/glm-5.3'],
        },
      },
    });

    // An upstream group stays in the label, since the flat list has no headings.
    expect(options.find(option => option.value === 'opencode:zai-coding-plan/glm-5.3')?.label)
      .toBe('OpenCode: zai-coding-plan/GLM-5.3');

    expect(options.find(option => option.value === `openai-codex/${TEST_CODEX_MODEL}`)?.label)
      .toBe(`Codex: ${TEST_CODEX_MODEL_LABEL}`);
    expect(options.find(option => option.value === 'sonnet')?.label)
      .toBe('Claude Code: Sonnet');
  });

  it('returns the display name from provider registration metadata', () => {
    expect(ProviderRegistry.getProviderDisplayName('claude')).toBe('Claude Code');
    expect(ProviderRegistry.getProviderDisplayName('codex')).toBe('Codex');
    expect(ProviderRegistry.getProviderDisplayName('grok')).toBe('Grok Build');
  });

  it('requires an explicit title model instead of selecting Claude automatically', async () => {
    const service = ProviderRegistry.createTitleGenerationService((await createProviderHostFixture({
      settings: { ...DEFAULT_CLAUDIAN_SETTINGS,
        titleGenerationModel: '',
        providerConfigs: {
          codex: { enabled: true },
        },
      },
    })).host);
    const callback = vi.fn();

    await service.generateTitle('conv-1', 'hello', callback);

    expect(ProviderWorkspaceRegistry.ensureInitialized).not.toHaveBeenCalled();
    expect(callback).toHaveBeenCalledWith('conv-1', {
      success: false,
      error: expect.stringContaining('Select an available title model'),
    });
  });

  it('does not select another provider when the title model is empty', async () => {
    const service = ProviderRegistry.createTitleGenerationService((await createProviderHostFixture({
      settings: { ...DEFAULT_CLAUDIAN_SETTINGS,
        settingsProvider: 'codex',
        titleGenerationModel: '',
        providerConfigs: {
          claude: { enabled: false },
          codex: { enabled: true },
        },
      },
    })).host);

    const callback = vi.fn();
    await service.generateTitle('conv-1', 'hello', callback);

    expect(ProviderWorkspaceRegistry.ensureInitialized).not.toHaveBeenCalled();
    expect(callback).toHaveBeenCalledWith('conv-1', {
      success: false,
      error: expect.stringContaining('Select an available title model'),
    });
  });

  it('rejects a disabled title selection before initializing its provider', async () => {
    const service = ProviderRegistry.createTitleGenerationService((await createProviderHostFixture({
      settings: { ...DEFAULT_CLAUDIAN_SETTINGS,
        titleGenerationModel: TEST_CODEX_MODEL,
        providerConfigs: {
          codex: {
            discoveredModels: TEST_CODEX_CATALOG,
            enabled: false,
          },
        },
      },
    })).host);

    const callback = vi.fn();
    await service.generateTitle('conv-1', 'hello', callback);

    expect(ProviderWorkspaceRegistry.ensureInitialized).not.toHaveBeenCalled();
    expect(callback).toHaveBeenCalledWith('conv-1', {
      success: false,
      error: expect.stringContaining('Select an available title model'),
    });
  });

  it.each(['unknown-title-model', TEST_CODEX_MODEL])(
    'preserves an unavailable title selection without starting a provider: %s',
    async titleGenerationModel => {
      const settings = { ...DEFAULT_CLAUDIAN_SETTINGS,
        titleGenerationModel,
        providerConfigs: {
          codex: { enabled: true, visibleModels: [], discoveredModels: TEST_CODEX_CATALOG },
        },
      };
      const callback = vi.fn();
      const { host } = await createProviderHostFixture({ settings });
      const service = ProviderRegistry.createTitleGenerationService(host);
      await service.generateTitle('conversation', 'hello', callback);
      expect(ProviderWorkspaceRegistry.ensureInitialized).not.toHaveBeenCalled();
      expect(host.settings.titleGenerationModel).toBe(titleGenerationModel);
      expect(callback).toHaveBeenCalledWith('conversation', {
        success: false,
        error: expect.stringContaining('Select an available title model'),
      });
    },
  );

  it('rechecks title availability after provider initialization', async () => {
    const settings = { ...DEFAULT_CLAUDIAN_SETTINGS,
      titleGenerationModel: TEST_CODEX_MODEL,
      providerConfigs: {
        codex: { enabled: true, visibleModels: [TEST_CODEX_MODEL], discoveredModels: TEST_CODEX_CATALOG },
      },
    };
    const fixture = await createProviderHostFixture({ settings });
    vi.mocked(ProviderWorkspaceRegistry.ensureInitialized).mockImplementation(async () => {
      fixture.settings.providerConfigs.codex!.enabled = false;
    });
    const createBackend = vi.spyOn(ProviderRegistry, 'createExecutionBackend');
    const service = ProviderRegistry.createTitleGenerationService(fixture.host);
    const callback = vi.fn();
    await service.generateTitle('conversation', 'hello', callback);
    expect(createBackend).not.toHaveBeenCalled();
    expect(callback).toHaveBeenCalledWith('conversation', {
      success: false,
      error: expect.stringContaining('became unavailable'),
    });
  });

});

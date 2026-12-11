import { describe, expect, it } from 'vitest';

import { getInstallationKey } from '@/core/device/InstallationKey';
import { rovoModelPolicy } from '@/providers/rovo/RovoModelPolicy';
import { getRovoProviderSettings, updateRovoProviderSettings } from '@/providers/rovo/settings';

describe('rovoModelPolicy & settings', () => {
  it('exposes catalog models, aliases, default model, and permission modes', () => {
    const hostKey = getInstallationKey();
    const settings: Record<string, unknown> = {};
    updateRovoProviderSettings(settings, {
      catalogsByHost: {
        [hostKey]: {
          defaultModelId: 'GPT-6.1 Sol',
          models: [
            { contextWindow: 922000, displayName: 'GPT-6.1 Sol', rawId: 'GPT-6.1 Sol' },
            { contextWindow: 1000000, displayName: 'Claude Sonnet 5', rawId: 'Claude Sonnet 5' },
          ],
          refreshedAt: 1_700_000_000_000,
        },
      },
      enabled: true,
      modelAliases: { 'GPT-6.1 Sol': 'Sol' },
      visibleModels: ['GPT-6.1 Sol', 'Claude Sonnet 5'],
    });

    const decoded = getRovoProviderSettings(settings);
    expect(decoded.enabled).toBe(true);
    expect(rovoModelPolicy.getModelOptions(settings)).toEqual([
      { label: 'Sol', value: 'rovo/GPT-6.1 Sol' },
      { label: 'Claude Sonnet 5', value: 'rovo/Claude Sonnet 5' },
    ]);
    expect(rovoModelPolicy.getDefaultModel?.(settings)).toBe('rovo/GPT-6.1 Sol');
    expect(rovoModelPolicy.ownsModel?.('rovo/GPT-6.1 Sol', settings)).toBe(true);
    expect(rovoModelPolicy.ownsModel?.('claude-code/sonnet', settings)).toBe(false);
    expect(rovoModelPolicy.supportsReasoningEffort('rovo/GPT-6.1 Sol', settings)).toBe(false);
    expect(rovoModelPolicy.getReasoningOptions('rovo/GPT-6.1 Sol', settings)).toEqual([]);
    expect(rovoModelPolicy.permissionModes?.defaultValue).toBe('normal');
    expect(rovoModelPolicy.permissionModes?.values).toEqual(['normal', 'ask', 'acceptEdits', 'yolo']);
  });

  it('normalizes model variant selections', () => {
    const settings: Record<string, unknown> = {};
    expect(rovoModelPolicy.normalizeModelVariant?.('rovo/Claude Opus 5.5', settings)).toBe('rovo/Claude Opus 5.5');
    expect(rovoModelPolicy.normalizeModelVariant?.('  rovo/Auto  ', settings)).toBe('rovo/Auto');
  });
});

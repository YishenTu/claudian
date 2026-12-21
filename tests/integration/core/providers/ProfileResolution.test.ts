import { TEST_CODEX_CATALOG } from '@test/helpers/codexModels';

import { DEFAULT_CLAUDIAN_SETTINGS } from '@/app/settings/defaultSettings';
import { findProviderModelOption } from '@/core/providers/conversationModel';
import { resolveProfile } from '@/core/providers/ProfileResolution';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { codexProviderRegistration } from '@/providers/codex/registration';
import { updateCodexProviderSettings } from '@/providers/codex/settings';
import { deepseekProviderRegistration } from '@/providers/deepseek/registration';
import { updateDeepSeekProviderSettings } from '@/providers/deepseek/settings';

registerProviderModules([claudeProviderRegistration, codexProviderRegistration, deepseekProviderRegistration]);

it('resolves a profile to canonical session choices and distinguishes disabled providers from missing models', () => {
  const settings = structuredClone(DEFAULT_CLAUDIAN_SETTINGS);
  const profile = { providerId: 'codex', model: 'gpt-5.5', reasoning: 'retired', permissionMode: 'retired' };
  updateCodexProviderSettings(settings, { enabled: false, discoveredModels: TEST_CODEX_CATALOG, visibleModels: [profile.model] });
  expect(resolveProfile(settings, profile)).toEqual({ status: 'unavailable', reason: 'provider-disabled' });
  updateCodexProviderSettings(settings, { enabled: true });
  expect(resolveProfile(settings, { ...profile, model: 'retired' })).toEqual({
    status: 'unavailable', reason: 'model-unavailable',
  });
  expect(resolveProfile(settings, profile)).toEqual({
    status: 'available', setup: { providerId: 'codex', model: 'openai-codex/gpt-5.5', reasoning: 'high', permissionMode: 'normal' },
  });
});

it('rejects a visible model marked unavailable by its provider', () => {
  const settings = structuredClone(DEFAULT_CLAUDIAN_SETTINGS);
  const model = 'deepseek:native/retired';
  updateDeepSeekProviderSettings(settings, {
    enabled: true, visibleModels: [model],
    discoveredModels: [{ encodedId: model, id: 'retired', provider: 'native', label: 'Retired', reasoning: [], available: false }],
  });
  const profile = { providerId: 'deepseek', model, reasoning: null, permissionMode: 'normal' };
  expect(findProviderModelOption('deepseek', model, settings)).toBe(model);
  expect(resolveProfile(settings, profile)).toEqual({ status: 'unavailable', reason: 'model-unavailable' });
});

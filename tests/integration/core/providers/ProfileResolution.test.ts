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
import { piProviderRegistration } from '@/providers/pi/registration';
import { updatePiProviderSettings } from '@/providers/pi/settings';

registerProviderModules([claudeProviderRegistration, codexProviderRegistration, deepseekProviderRegistration, piProviderRegistration]);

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

it('resolves Pi without a permission mode even when the settings projection has one', () => {
  const settings = structuredClone(DEFAULT_CLAUDIAN_SETTINGS);
  settings.permissionMode = 'yolo';
  const model = 'pi:anthropic/selected';
  updatePiProviderSettings(settings, {
    enabled: true, visibleModels: [model],
    discoveredModels: [{ encodedId: model, id: 'selected', provider: 'anthropic', label: 'Selected', input: ['text'], reasoning: false, thinkingLevels: [] }],
  });
  const profile = { providerId: 'pi', model, reasoning: null, permissionMode: null };
  expect(resolveProfile(settings, profile)).toEqual({ status: 'available', setup: profile });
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

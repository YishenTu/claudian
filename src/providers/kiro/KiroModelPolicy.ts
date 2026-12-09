import type {
  ProviderModelPolicy,
  ProviderUIOption,
} from '../../core/providers/types';
import { KIRO_PERMISSION_MODE_POLICY } from './permissionModes';
import { getKiroProviderSettings, updateKiroProviderSettings } from './settings';
import { KIRO_DEFAULT_MODELS, KIRO_EFFORT_LEVELS } from './types';

/**
 * Model selection policy for Kiro provider.
 */
export const kiroModelPolicy: ProviderModelPolicy = {
  permissionModes: KIRO_PERMISSION_MODE_POLICY,
  getModelOptions(settings: Record<string, unknown>): ProviderUIOption[] {
    const kiroSettings = getKiroProviderSettings(settings);
    const catalogModels = kiroSettings.currentCatalog?.models ?? [];

    if (catalogModels.length > 0) {
      return catalogModels.map(model => ({
        value: model.id,
        label: model.name,
        description: model.description,
      }));
    }

    // Fall back to default models when catalog is unavailable
    return [...KIRO_DEFAULT_MODELS];
  },

  getDefaultModel(settings: Record<string, unknown>): string | null {
    const kiroSettings = getKiroProviderSettings(settings);
    const catalogDefault = kiroSettings.currentCatalog?.defaultModelId;
    if (catalogDefault) return catalogDefault;
    return KIRO_DEFAULT_MODELS[0]?.value ?? null;
  },

  ownsModel(model: string, settings: Record<string, unknown>): boolean {
    const kiroSettings = getKiroProviderSettings(settings);
    return KIRO_DEFAULT_MODELS.some(option => option.value === model)
      || (kiroSettings.currentCatalog?.models ?? []).some(catalogModel => catalogModel.id === model)
      || (kiroSettings.visibleModels ?? []).includes(model);
  },

  supportsReasoningEffort(model: string, settings: Record<string, unknown>): boolean {
    const kiroSettings = getKiroProviderSettings(settings);
    const catalogModel = kiroSettings.currentCatalog?.models.find(m => m.id === model);
    return catalogModel?.supportsReasoning ?? false;
  },

  getReasoningOptions(
    model: string,
    settings: Record<string, unknown>,
  ): ProviderUIOption[] {
    const kiroSettings = getKiroProviderSettings(settings);
    const catalogModel = kiroSettings.currentCatalog?.models.find(m => m.id === model);

    if (catalogModel?.reasoningEfforts?.length) {
      return catalogModel.reasoningEfforts.map(effort => ({
        value: effort,
        label: effort.charAt(0).toUpperCase() + effort.slice(1),
      }));
    }

    return [...KIRO_EFFORT_LEVELS];
  },

  getDefaultReasoningValue(
    model: string,
    settings: Record<string, unknown>,
  ): string {
    const kiroSettings = getKiroProviderSettings(settings);
    const preferred = kiroSettings.preferredReasoningByModel[model];
    if (preferred) return preferred;
    return 'medium';
  },

  isDefaultModel(model: string): boolean {
    return KIRO_DEFAULT_MODELS.some(m => m.value === model);
  },

  applyModelDefaults(model: string, settings: unknown): void {
    // Update preferred model if changed
    const settingsObj = settings as Record<string, unknown>;
    const current = getKiroProviderSettings(settingsObj);
    if (current.visibleModels && !current.visibleModels.includes(model)) {
      updateKiroProviderSettings(settingsObj, {
        visibleModels: [...current.visibleModels, model],
      });
    }
  },

  normalizeModelVariant(model: string, _settings: Record<string, unknown>): string {
    return model;
  },
};

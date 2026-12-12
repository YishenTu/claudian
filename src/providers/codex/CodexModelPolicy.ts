import {
  DEFAULT_REASONING_VALUE,
  formatReasoningValueLabel,
} from '../../core/providers/reasoning';
import { createServiceTierPolicy } from '../../core/providers/serviceTier';
import type {
  ProviderModelPolicy,
  ProviderServiceTierPolicy,
  ProviderUIOption,
} from '../../core/providers/types';
import { t } from '../../i18n/i18n';
import { getCodexModelOptions } from './modelOptions';
import {
  CODEX_DEFAULT_SERVICE_TIER,
  CODEX_FALLBACK_REASONING_EFFORT_VALUES,
  findCodexModel,
  getCodexFastServiceTier,
  resolveCodexModelServiceTierState,
} from './models';
import {
  encodeCodexModelSelectionId, isCodexModelSelectionId,
  looksLikeCodexModel,
  toCodexRuntimeModelId
} from './modelSelection';
import { CODEX_PERMISSION_MODE_POLICY } from './permissionModes';
import {
  applyCodexModelDefaults,
  getCodexProviderSettings,
} from './settings';

function effortOption(value: string, description?: string): ProviderUIOption {
  const label = value === 'xhigh' ? t('chat.modelPicker.extraHigh') : formatReasoningValueLabel(value);
  const option: ProviderUIOption = { value, label, ...(description && { description }) };
  if (value === 'persistent') return { ...option, label: '∞', ariaLabel: label, effortStyle: 'infinity' };
  if (value === 'ultra') return { ...option, effortStyle: 'sparkles' };
  return option;
}

export const codexModelPolicy: ProviderModelPolicy = {
  permissionModes: CODEX_PERMISSION_MODE_POLICY,
  getModelOptions(settings: Record<string, unknown>): ProviderUIOption[] {
    return getCodexModelOptions(getCodexProviderSettings(settings));
  },

  getDefaultModel(settings: Record<string, unknown>): string | null {
    return getCodexModelOptions(getCodexProviderSettings(settings))[0]?.value ?? null;
  },

  ownsModel(model: string, settings: Record<string, unknown>): boolean {
    if (isCodexModelSelectionId(model)) {
      return true;
    }

    const runtimeModel = toCodexRuntimeModelId(model);
    return getCodexProviderSettings(settings).discoveredModels.some(candidate => candidate.model === runtimeModel)
      || looksLikeCodexModel(runtimeModel);
  },

  supportsReasoningEffort(_model: string, _settings: Record<string, unknown>): boolean {
    return true;
  },

  getReasoningOptions(modelId: string, settings: Record<string, unknown>): ProviderUIOption[] {
    const codexSettings = getCodexProviderSettings(settings);
    const model = findCodexModel(
      codexSettings.discoveredModels,
      modelId,
    );
    if (!model) {
      return CODEX_FALLBACK_REASONING_EFFORT_VALUES.map(value => effortOption(value));
    }

    const options = model.supportedReasoningEfforts;
    if (options.every(option => option.value === 'none')) return [];
    return options.map(({ value, description }) => effortOption(value, description));
  },

  getDefaultReasoningValue(): string {
    return DEFAULT_REASONING_VALUE;
  },

  isDefaultModel(model: string): boolean {
    return looksLikeCodexModel(toCodexRuntimeModelId(model)) && !isCodexModelSelectionId(model);
  },

  applyModelDefaults(model: string, settings: unknown): void {
    if (!settings || typeof settings !== 'object') {
      return;
    }

    applyCodexModelDefaults(toCodexRuntimeModelId(model), settings as Record<string, unknown>);
  },

  normalizeModelVariant(model: string, settings: Record<string, unknown>): string {
    const runtimeModel = toCodexRuntimeModelId(model);
    const option = getCodexModelOptions(getCodexProviderSettings(settings)).find((candidate) =>
      candidate.value === model || toCodexRuntimeModelId(candidate.value) === runtimeModel
    );
    if (option) {
      return option.value;
    }

    return this.ownsModel(model, settings) && !looksLikeCodexModel(runtimeModel)
      ? encodeCodexModelSelectionId(runtimeModel) : model;
  },


  getServiceTierPolicy(settings): ProviderServiceTierPolicy | null {
    const model = findCodexModel(
      getCodexProviderSettings(settings).discoveredModels,
      typeof settings.model === 'string' ? settings.model : undefined,
    );
    if (!model) {
      return null;
    }

    const fastTier = getCodexFastServiceTier(model);
    // Fast leads the accelerated tiers, whatever the catalog order, so it takes acceleration level 1.
    const tiers = model.serviceTiers.filter(tier => tier.id !== CODEX_DEFAULT_SERVICE_TIER && tier !== fastTier);
    const orderedTiers = fastTier ? [fastTier, ...tiers] : tiers;
    const resolved = resolveCodexModelServiceTierState(model, settings.serviceTier);
    return createServiceTierPolicy({
      standard: { value: CODEX_DEFAULT_SERVICE_TIER, label: t('chat.modelPicker.standard') },
      accelerated: orderedTiers.map(tier => ({
        value: tier.id,
        label: tier.name,
        ...(tier.description ? { description: tier.description } : {}),
        ...(tier === fastTier ? { isFast: true } : {}),
      })),
      selectedValue: resolved.kind === 'tier' ? resolved.tier.id : null,
    });
  }
};

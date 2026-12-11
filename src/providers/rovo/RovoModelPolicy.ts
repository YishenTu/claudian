import { isRecord } from '@/utils/plainData';

import type {
  ProviderModelPolicy,
  ProviderUIOption,
} from '../../core/providers/types';
import { getOrderedRovoVisibleModelIds } from './config';
import {
  decodeRovoModelId,
  encodeRovoModelId,
  isRovoModelSelectionId,
} from './models';
import { ROVO_PERMISSION_MODE_POLICY } from './permissionModes';
import { getRovoProviderSettings, ROVO_PROVIDER_ID } from './settings';

export const rovoModelPolicy: ProviderModelPolicy = {
  permissionModes: ROVO_PERMISSION_MODE_POLICY,

  getModelOptions(settings): ProviderUIOption[] {
    const current = getRovoProviderSettings(settings);
    const catalogModels = current.currentCatalog?.models ?? [];
    const options: ProviderUIOption[] = [];
    for (const rawId of getOrderedRovoVisibleModelIds(current)) {
      const model = catalogModels.find(entry => entry.rawId === rawId);
      const value = encodeRovoModelId(rawId);
      if (!model || options.some(option => option.value === value)) continue;
      options.push({
        label: Object.hasOwn(current.modelAliases, rawId) ? current.modelAliases[rawId] : model.displayName,
        value,
      });
    }
    return options;
  },

  getDefaultModel(settings): string | null {
    const current = getRovoProviderSettings(settings);
    const rawId = getOrderedRovoVisibleModelIds(current)
      .find(id => current.currentCatalog?.models.some(model => model.rawId === id));
    return rawId ? encodeRovoModelId(rawId) : null;
  },

  ownsModel(model): boolean {
    return isRovoModelSelectionId(model);
  },

  supportsReasoningEffort(): boolean {
    return false;
  },

  getReasoningOptions(): ProviderUIOption[] {
    return [];
  },

  getDefaultReasoningValue(): string {
    return '';
  },

  isDefaultModel(): boolean {
    return false;
  },

  applyModelDefaults(model, settings): void {
    if (!isRecord(settings)) return;
    const normalized = normalizeSelection(model);
    if (!isRovoModelSelectionId(normalized)) return;
    clearSavedEffortProjection(settings);
    settings.model = normalized;
    settings.effortLevel = '';
  },

  applyModelProjectionDefaults(_model, settings): void {
    if (!isRecord(settings)) return;
    clearSavedEffortProjection(settings);
    delete settings.effortLevel;
  },

  applyReasoningSelection(_model, _value, settings): void {
    if (!isRecord(settings)) return;
    clearSavedEffortProjection(settings);
    delete settings.effortLevel;
  },

  normalizeModelVariant(model): string {
    return normalizeSelection(model);
  },
};

function normalizeSelection(model: string): string {
  const rawId = decodeRovoModelId(model);
  return rawId ? encodeRovoModelId(rawId) : model;
}

function clearSavedEffortProjection(settings: Record<string, unknown>): void {
  if (isRecord(settings.savedProviderEffort)) delete settings.savedProviderEffort[ROVO_PROVIDER_ID];
}

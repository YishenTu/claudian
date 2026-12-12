import type { ProviderUIOption } from '../../core/providers/types';
import { type CodexProviderSettings, getVisibleCodexModelIds } from './config';
import {
  encodeCodexModelSelectionId, toCodexRuntimeModelId
} from './modelSelection';

type CodexModelOptionSettings = Pick<
  CodexProviderSettings,
  'discoveredModels' | 'modelAliases' | 'visibleModels'
>;

export function getCodexModelOptions(codexSettings: CodexModelOptionSettings): ProviderUIOption[] {
  const getModelLabel = (modelId: string, fallback: string): string => {
    return Object.prototype.hasOwnProperty.call(codexSettings.modelAliases, modelId)
      ? codexSettings.modelAliases[modelId]
      : fallback;
  };
  const visibleModelIds = getVisibleCodexModelIds(
    codexSettings.visibleModels,
    codexSettings.discoveredModels,
  );
  const discoveredModelsById = new Map(codexSettings.discoveredModels.map(model => [
    model.model,
    model,
  ] as const));
  const visibleDiscoveredModels = visibleModelIds
    .map(modelId => discoveredModelsById.get(modelId))
    .filter(model => model !== undefined);
  return visibleDiscoveredModels.map(model => ({
    value: encodeCodexModelSelectionId(model.model),
    label: getModelLabel(model.model, model.displayName),
    description: model.description || undefined,
  }));
}

export function resolveCodexModelSelection(
  codexSettings: CodexModelOptionSettings,
  currentModel: string,
): string | null {
  const modelOptions = getCodexModelOptions(codexSettings);
  if (currentModel) {
    const currentRuntimeModel = toCodexRuntimeModelId(currentModel);
    return modelOptions.find(option => toCodexRuntimeModelId(option.value) === currentRuntimeModel)?.value ?? currentModel;
  }

  return modelOptions[0]?.value ?? null;
}

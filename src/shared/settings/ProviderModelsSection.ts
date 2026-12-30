import type { ProviderModelCatalog } from '../../core/providers/models/ProviderModelCatalog';
import type { ProviderId, SettingsTextEdits } from '../../core/providers/types';
import { t } from '../../i18n/i18n';
import { type ProviderModelPickerController, renderProviderModelPicker } from './ProviderModelPicker';

export function renderProviderModelsSection(
  container: HTMLElement,
  providerId: ProviderId,
  providerName: string,
  catalog: ProviderModelCatalog,
  textEdits: SettingsTextEdits,
  onUpdate?: () => void,
  emptyCatalogText?: string,
): ProviderModelPickerController {
  const status = container.createDiv({ cls: 'claudian-provider-model-status', attr: { role: 'status', 'aria-live': 'polite' } });
  const updateStatus = () => {
    const snapshot = catalog.getSnapshot();
    const emptyText = snapshot.status === 'ready' && snapshot.discoveredCount === 0 ? emptyCatalogText : undefined;
    status.setText(snapshot.error ?? emptyText ?? (snapshot.stale
      ? t('settings.modelPicker.stale', { provider: providerName }) : ''));
    status.toggleClass('claudian-provider-model-status--error', !!snapshot.error);
  };
  const picker = renderProviderModelPicker({
    container,
    providerName,
    modifier: providerId,
    textEdits,
    getState: () => catalog.getSnapshot(),
    emptyCatalogText: emptyCatalogText ? '' : t('settings.modelPicker.emptyCatalog', { provider: providerName }),
    loadingCatalogText: t('settings.modelPicker.loadingCatalog', { provider: providerName }),
    async loadCatalog(force) { await catalog.refresh({ force }); },
    onSelectionChange: change => catalog.changeSelection(change),
    onAliasChange: (modelId, alias) => catalog.setAlias(modelId, alias),
  });
  const refresh = () => {
    updateStatus();
    picker.refresh();
    onUpdate?.();
  };
  const unsubscribe = catalog.observe(refresh);
  refresh();
  return {
    refresh,
    dispose() {
      unsubscribe();
      picker.dispose();
    },
  };
}

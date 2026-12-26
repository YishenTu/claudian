import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { ProviderSettingsTabRendererContext } from '@/core/providers/types';
import { t } from '@/i18n/i18n';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { addOffOn } from '@/shared/settings/ChoiceSetting';
import type { CommittedControl } from '@/shared/settings/CommittedControl';
import {
  type ProviderModelEnablementWarningOptions,
  renderLastEnabledProviderWarning,
  renderProviderModelEnablementWarning,
} from '@/shared/settings/ProviderModelEnablementWarning';

/** The installation card hosts the choice. Its warnings sit below the card even when it is collapsed. */
export function createProviderEnablement(
  container: HTMLElement,
  context: ProviderSettingsTabRendererContext,
  options: ProviderModelEnablementWarningOptions,
) {
  const { plugin } = context;
  const { providerId, providerName } = options;
  const lastProvider = renderLastEnabledProviderWarning(container);
  const models = renderProviderModelEnablementWarning(container, context, options);
  let choice: CommittedControl | undefined;
  const change = async (enabled: boolean): Promise<void> => {
    // A known refusal must not invalidate sessions. Concurrent writes can change the answer.
    if (!ProviderSettingsCoordinator.canApplyProviderEnablement(plugin.settings, providerId, enabled)) {
      lastProvider.showFor();
      return;
    }
    let accepted = false;
    try {
      await plugin.runProviderExecutionTransition([providerId], () => plugin.mutateSettingsConditionally(settings => {
        accepted = ProviderSettingsCoordinator.applyProviderEnablement(settings, providerId, enabled);
        return accepted;
      }));
      if (accepted) lastProvider.hide();
      else lastProvider.showFor();
    } finally {
      // A change that committed and then failed to publish still has to reach the rest of settings and chat.
      if (options.getIsEnabled() === enabled) models.context.notifyProviderModelOptionsChanged(providerId);
    }
  };
  return {
    context: models.context,
    render: (parent: HTMLElement): void => {
      const setting = new AccessibleSetting(parent)
        .setName(t('settings.providerEnablement.name', { provider: providerName }));
      choice = addOffOn(setting, () => options.getIsEnabled(), change);
    },
    refresh: (): void => {
      choice?.refresh();
      models.refresh();
    },
  };
}

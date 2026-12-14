import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { ProviderSettingsTabRendererContext } from '@/core/providers/types';
import { t } from '@/i18n/i18n';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { bindCommittedControl } from '@/shared/settings/CommittedControl';
import {
  type ProviderModelEnablementWarningOptions,
  renderLastEnabledProviderWarning,
  renderProviderModelEnablementWarning,
} from '@/shared/settings/ProviderModelEnablementWarning';

export interface ProviderEnablementSettingOptions {
  container: HTMLElement;
  description: string;
  getValue: () => boolean;
  name: string;
  onChange: (enabled: boolean) => Promise<void> | void;
}

/** The installation card hosts the toggle. Its warnings sit below the card even when it is collapsed. */
export function createProviderEnablement(
  container: HTMLElement,
  context: ProviderSettingsTabRendererContext,
  options: ProviderModelEnablementWarningOptions,
) {
  const { plugin } = context;
  const { providerId, providerName } = options;
  const lastProvider = renderLastEnabledProviderWarning(container);
  const models = renderProviderModelEnablementWarning(container, context, options);
  const toggle = {
    name: t('settings.providerEnablement.name', { provider: providerName }),
    getValue: () => options.getIsEnabled(),
    async onChange(enabled: boolean): Promise<void> {
      // A known refusal must not invalidate sessions. Concurrent writes can change the answer.
      if (!ProviderSettingsCoordinator.canApplyProviderEnablement(plugin.settings, providerId, enabled)) {
        lastProvider.showFor();
        return;
      }
      let accepted = false;
      await plugin.runProviderExecutionTransition([providerId], () => plugin.mutateSettingsConditionally(settings => {
        accepted = ProviderSettingsCoordinator.applyProviderEnablement(settings, providerId, enabled);
        return accepted;
      }));
      if (accepted) lastProvider.hide();
      else lastProvider.showFor();
      models.context.notifyProviderModelOptionsChanged(providerId);
    },
  };
  return { toggle, ...models };
}

export function renderProviderEnablementSetting(
  options: ProviderEnablementSettingOptions,
): void {
  new AccessibleSetting(options.container)
    .setName(options.name)
    .setDesc(options.description)
    .addToggle((component) => {
      bindCommittedControl(component, options.getValue, async (enabled) => {
        await options.onChange(enabled);
      });
    });
}

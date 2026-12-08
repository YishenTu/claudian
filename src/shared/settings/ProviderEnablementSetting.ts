import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { bindCommittedControl } from '@/shared/settings/CommittedControl';

export interface ProviderEnablementSettingOptions {
  container: HTMLElement;
  description: string;
  getValue: () => boolean;
  name: string;
  onChange: (enabled: boolean) => Promise<void> | void;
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

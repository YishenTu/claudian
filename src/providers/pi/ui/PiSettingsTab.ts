import type { ProviderCLIResolver } from '@/core/providers/types';
import { PI_PROVIDER_ICON } from '@/shared/icons';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { renderCLIInstallationSetting } from '@/shared/settings/CLIInstallationSetting';
import { renderExecutionTargetSettings, validateExecutionTargetCLIPath } from '@/shared/settings/ExecutionTargetSettings';
import { createProviderEnablement } from '@/shared/settings/ProviderEnablementSetting';

import type { ProviderModelCatalog } from '../../../core/providers/models/ProviderModelCatalog';
import type {
  ProviderSettingsTabRenderer
} from '../../../core/providers/types';
import { t } from '../../../i18n/i18n';
import { renderEnvironmentSettingsSection } from '../../../shared/settings/EnvironmentSettingsSection';
import { renderProviderModelsSection } from '../../../shared/settings/ProviderModelsSection';
import { inspectPiInstallation } from '../runtime/PiCLIInstallation';
import {
  getPiProviderSettings,
  updatePiProviderSettings
} from '../settings';

export function createPiSettingsTabRenderer(
  workspace: { cliResolver: Pick<ProviderCLIResolver, 'reset'>; modelCatalog: ProviderModelCatalog; },
): ProviderSettingsTabRenderer {
  return {
    render(container, context) {
      const settingsBag = context.plugin.settings as unknown as Record<string, unknown>;
      const hostnameKey = context.plugin.storage.installationKey;

      const installationContainer = container.createDiv();
      const enablement = createProviderEnablement(container, context, {
        getHasEnabledModels: () => getPiProviderSettings(settingsBag).visibleModels.length > 0,
        getIsEnabled: () => getPiProviderSettings(settingsBag).enabled,
        providerId: 'pi',
        providerName: 'Pi',
      });

      const getCLIPlaceholder = () => process.platform === 'win32'
        ? getPiProviderSettings(settingsBag).installationMethod === 'wsl' ? 'pi' : 'C:\\Users\\you\\AppData\\Roaming\\npm\\pi.cmd'
        : '/usr/local/bin/pi';
      const installation = renderCLIInstallationSetting({
        cliName: 'Pi',
        icon: PI_PROVIDER_ICON,
        inspect: () => inspectPiInstallation(context.plugin.getRuntimeHost('pi')),
        container: installationContainer,
        renderEnablement: enablement.render,
        getValue: () => {
          const config = getPiProviderSettings(settingsBag);
          return config.cliPathsByHost[hostnameKey] ?? '';
        },
        name: t('settings.cliPath.genericName'),
        onChange: async (value) => {
          const cliPathsByHost = {
            ...getPiProviderSettings(settingsBag).cliPathsByHost,
          };
          if (value) {
            cliPathsByHost[hostnameKey] = value;
          } else {
            delete cliPathsByHost[hostnameKey];
          }

          await context.plugin.applyProviderRuntimeSettings(
            ['pi'],
            (settings) => {
              updatePiProviderSettings(settings, {
                cliPathsByHost,
              });
            },
            () => workspace?.cliResolver?.reset(),
          );
          context.notifyProviderModelOptionsChanged('pi');
        },
        placeholder: getCLIPlaceholder(),
        validate: value => validateExecutionTargetCLIPath(value, getPiProviderSettings(settingsBag)),
      });

      const stopTarget = renderExecutionTargetSettings({
        providerId: 'pi', textEdits: context.textEdits, controls: context.controls,
        container, providerName: 'Pi', getValue: () => getPiProviderSettings(settingsBag),
        onChange: async updates => {
          await context.plugin.applyProviderRuntimeSettings(['pi'], settings => {
            updatePiProviderSettings(settings, updates);
          }, () => workspace.cliResolver.reset());
          context.notifyProviderModelOptionsChanged('pi');
        },
        onRefresh: () => {
          installation.setPlaceholder(getCLIPlaceholder());
          installation.revalidate();
          void installation.refresh();
        },
      });

      new AccessibleSetting(container).setName(t('settings.models')).setDesc(t('settings.pi.models.desc')).setHeading();
      const modelPicker = renderProviderModelsSection(container, 'pi', 'Pi', workspace.modelCatalog, context.textEdits, () => enablement.refresh());

      const stopEnvironment = renderEnvironmentSettingsSection({
        textEdits: context.textEdits,
        container,
        desc: t('settings.pi.environment.desc'),
        heading: t('settings.environment'),
        name: t('settings.pi.environment.name'),
        placeholder: 'PI_CODING_AGENT_SESSION_DIR=/path/to/sessions',
        plugin: context.plugin,
        scope: 'provider:pi',
      });
      return {
        refresh: () => modelPicker.refresh(),
        dispose() { stopTarget(); stopEnvironment(); modelPicker.dispose(); },
      };
    },
  };
}

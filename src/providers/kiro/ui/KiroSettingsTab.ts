import * as fs from 'node:fs';
import * as path from 'node:path';

import { normalizeConfiguredCLIPath } from '@/core/process/cliPath';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { renderCLIInstallationSetting } from '@/shared/settings/CLIInstallationSetting';

import { ProviderSettingsCoordinator } from '../../../core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '../../../core/providers/ProviderWorkspaceRegistry';
import type { ProviderSettingsTabRenderer } from '../../../core/providers/types';
import { t } from '../../../i18n/i18n';
import { KIRO_PROVIDER_ICON } from '../../../shared/icons';
import { renderEnvironmentSettingsSection } from '../../../shared/settings/EnvironmentSettingsSection';
import type { ProviderEnablementSettingOptions } from '../../../shared/settings/ProviderEnablementSetting';
import {
  renderLastEnabledProviderWarning,
  renderProviderModelEnablementWarning,
} from '../../../shared/settings/ProviderModelEnablementWarning';
import { renderProviderModelsSection } from '../../../shared/settings/ProviderModelsSection';
import type { KiroWorkspaceServices } from '../app/KiroWorkspaceServices';
import { inspectKiroInstallation } from '../runtime/KiroCLIInstallation';
import { getKiroProviderSettings, KIRO_PROVIDER_ID, updateKiroProviderSettings } from '../settings';

function getKiroCLIPathPlaceholder(): string {
  return process.platform === 'win32' ? 'C:\\Users\\you\\.kiro\\bin\\kiro-cli.exe' : '~/.local/bin/kiro-cli';
}

export const kiroSettingsTabRenderer: ProviderSettingsTabRenderer = {
  render(container, context) {
    const settingsBag = context.plugin.settings as unknown as Record<string, unknown>;
    const hostnameKey = context.plugin.storage.installationKey;
    const workspace = getKiroWorkspaceServices();

    const enablement: Omit<ProviderEnablementSettingOptions, 'container' | 'description'> = {
      getValue: () => getKiroProviderSettings(settingsBag).enabled,
      name: t('settings.providerEnablement.name', { provider: 'Kiro CLI' }),
      onChange: async (enabled) => {
        if (!ProviderSettingsCoordinator.canApplyProviderEnablement(settingsBag, KIRO_PROVIDER_ID, enabled)) {
          lastProviderWarning.showFor();
          return;
        }

        let accepted = true;
        await context.plugin.runProviderExecutionTransition(
          [KIRO_PROVIDER_ID],
          async () => context.plugin.mutateSettings((settings) => {
            accepted = ProviderSettingsCoordinator.applyProviderEnablement(settings, KIRO_PROVIDER_ID, enabled);
          }),
        );
        if (accepted) lastProviderWarning.hide();
        else lastProviderWarning.showFor();
        modelWarning.context.notifyProviderModelOptionsChanged(KIRO_PROVIDER_ID);
      },
    };

    const installationContainer = container.createDiv();
    const lastProviderWarning = renderLastEnabledProviderWarning(container);

    const modelWarning = renderProviderModelEnablementWarning(container, context, {
      getHasEnabledModels: () => {
        const current = getKiroProviderSettings(settingsBag);
        return (current.visibleModels ?? current.currentCatalog?.models ?? []).length > 0;
      },
      getIsEnabled: () => getKiroProviderSettings(settingsBag).enabled,
      providerId: KIRO_PROVIDER_ID,
      providerName: 'Kiro CLI',
    });

    const cliPathControl = renderCLIInstallationSetting({
      cliName: 'Kiro CLI',
      icon: KIRO_PROVIDER_ICON,
      inspect: () => inspectKiroInstallation(context.plugin.getRuntimeHost(KIRO_PROVIDER_ID)),
      container: installationContainer,
      enablement,
      getValue: () => {
        const current = getKiroProviderSettings(settingsBag);
        return current.cliPathsByHost[hostnameKey] ?? current.cliPath ?? '';
      },
      name: t('settings.cliPath.genericName'),
      onChange: async (value) => {
        const cliPathsByHost = { ...getKiroProviderSettings(settingsBag).cliPathsByHost };
        if (value) cliPathsByHost[hostnameKey] = value;
        else delete cliPathsByHost[hostnameKey];

        await context.plugin.applyProviderRuntimeSettings(
          [KIRO_PROVIDER_ID],
          (settings) => { updateKiroProviderSettings(settings, { cliPath: '', cliPathsByHost }); },
          () => workspace.cliResolver.reset(),
        );
        modelWarning.context.notifyProviderModelOptionsChanged(KIRO_PROVIDER_ID);
      },
      placeholder: getKiroCLIPathPlaceholder(),
      validate: validateCLIPath,
    });
    void cliPathControl;

    new AccessibleSetting(container)
      .setName(t('settings.kiro.agentEngine.name'))
      .setDesc(t('settings.kiro.agentEngine.desc'))
      .addDropdown((dropdown) => {
        dropdown
          .addOption('v3', 'V3 (recommended)')
          .addOption('v2', 'V2')
          .setValue(getKiroProviderSettings(settingsBag).agentEngine)
          .onChange(async (value) => {
            const agentEngine = value === 'v2' ? 'v2' : 'v3';
            await context.plugin.applyProviderRuntimeSettings(
              [KIRO_PROVIDER_ID],
              (settings) => { updateKiroProviderSettings(settings, { agentEngine }); },
            );
          });
      });

    new AccessibleSetting(container).setName('Models').setHeading();
    const modelPicker = renderProviderModelsSection(
      container, KIRO_PROVIDER_ID, 'Kiro CLI', workspace.modelCatalog!, () => modelWarning.refresh(),
    );

    renderEnvironmentSettingsSection({
      container,
      desc: t('settings.kiro.environment.desc'),
      heading: t('settings.environment'),
      name: t('settings.kiro.environment.name'),
      placeholder: 'KIRO_HOME=/path/to/kiro-home',
      plugin: context.plugin,
      scope: `provider:${KIRO_PROVIDER_ID}`,
    });

    return modelPicker;
  },
};

function validateCLIPath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const expandedPath = normalizeConfiguredCLIPath(trimmed);
  if (!path.posix.isAbsolute(expandedPath) && !path.win32.isAbsolute(expandedPath)) {
    return t('settings.cliPath.validation.mustBeAbsolute');
  }
  try {
    if (!fs.existsSync(expandedPath)) return t('settings.cliPath.validation.notExist');
    if (!fs.statSync(expandedPath).isFile()) return t('settings.cliPath.validation.notFile');
    if (process.platform !== 'win32') fs.accessSync(expandedPath, fs.constants.X_OK);
  } catch {
    return process.platform === 'win32'
      ? t('settings.cliPath.validation.notAccessible')
      : t('settings.cliPath.validation.notExecutable');
  }
  return null;
}

function getKiroWorkspaceServices(): KiroWorkspaceServices {
  return ProviderWorkspaceRegistry.requireServices(KIRO_PROVIDER_ID) as KiroWorkspaceServices;
}

import { resolveExecutionTargetAsync } from '@/core/process/execution-target/ExecutionTargetResolver';
import { probeTargetCLIInstallation } from '@/core/providers/cli/TargetCLIInstallationProbe';
import { getRuntimeEnvironmentText } from '@/core/providers/providerEnvironment';
import { ROVO_PROVIDER_ICON } from '@/shared/icons';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { renderCLIInstallationSetting } from '@/shared/settings/CLIInstallationSetting';
import {
  renderExecutionTargetSettings,
  validateExecutableCLIPath,
  validateExecutionTargetCLIPath,
} from '@/shared/settings/ExecutionTargetSettings';

import { ProviderSettingsCoordinator } from '../../../core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '../../../core/providers/ProviderWorkspaceRegistry';
import type { ProviderSettingsTabRenderer } from '../../../core/providers/types';
import type { ClaudianSettings } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { renderEnvironmentSettingsSection } from '../../../shared/settings/EnvironmentSettingsSection';
import type { ProviderEnablementSettingOptions } from '../../../shared/settings/ProviderEnablementSetting';
import {
  renderLastEnabledProviderWarning,
  renderProviderModelEnablementWarning,
} from '../../../shared/settings/ProviderModelEnablementWarning';
import { renderProviderModelsSection } from '../../../shared/settings/ProviderModelsSection';
import type { RovoWorkspaceServices } from '../app/RovoWorkspaceServices';
import {
  buildRovoRuntimeEnv,
  getRovoWSLForwardedEnvironment,
} from '../runtime/RovoRuntimeEnvironment';
import {
  getRovoProviderSettings,
  ROVO_PROVIDER_ID,
  updateRovoProviderSettings,
} from '../settings';

const DISPLAY_NAME = 'Rovo';

/** A shell command, not UI text. */
const ROVO_LOGIN_COMMAND = 'rovo auth login';

function nativeCLIPlaceholder(): string {
  return process.platform === 'win32'
    ? 'C:\\Users\\you\\AppData\\Local\\Programs\\rovo\\current\\atlassian_cli_rovodev.exe'
    : '~/.local/bin/rovo';
}

export const rovoSettingsTabRenderer: ProviderSettingsTabRenderer = {
  render(container, context) {
    const settingsBag = context.plugin.settings as unknown as Record<string, unknown>;
    const hostnameKey = context.plugin.storage.installationKey;
    const workspace = getRovoWorkspaceServices();

    const enablement: Omit<ProviderEnablementSettingOptions, 'container' | 'description'> = {
      getValue: () => getRovoProviderSettings(settingsBag).enabled,
      name: t('settings.providerEnablement.name', { provider: DISPLAY_NAME }),
      onChange: async (enabled) => {
        if (!ProviderSettingsCoordinator.canApplyProviderEnablement(settingsBag, ROVO_PROVIDER_ID, enabled)) {
          lastProviderWarning.showFor();
          return;
        }
        let accepted = true;
        await context.plugin.runProviderExecutionTransition(
          [ROVO_PROVIDER_ID],
          async () => context.plugin.mutateSettings((settings) => {
            accepted = ProviderSettingsCoordinator.applyProviderEnablement(settings, ROVO_PROVIDER_ID, enabled);
          }),
        );
        if (accepted) lastProviderWarning.hide();
        else lastProviderWarning.showFor();
        modelWarning.context.notifyProviderModelOptionsChanged(ROVO_PROVIDER_ID);
      },
    };

    const installationContainer = container.createDiv();
    const lastProviderWarning = renderLastEnabledProviderWarning(container);
    const modelWarning = renderProviderModelEnablementWarning(container, context, {
      getHasEnabledModels: () => {
        const current = getRovoProviderSettings(settingsBag);
        return (current.visibleModels ?? current.currentCatalog?.models ?? []).length > 0;
      },
      getIsEnabled: () => getRovoProviderSettings(settingsBag).enabled,
      providerId: ROVO_PROVIDER_ID,
      providerName: DISPLAY_NAME,
    });

    const usesWSL = () => process.platform === 'win32' && getRovoProviderSettings(settingsBag).installationMethod === 'wsl';
    const cliPathControl = renderCLIInstallationSetting({
      cliName: DISPLAY_NAME,
      container: installationContainer,
      enablement,
      getValue: () => {
        const current = getRovoProviderSettings(settingsBag);
        return current.cliPathsByHost[hostnameKey] ?? '';
      },
      icon: ROVO_PROVIDER_ICON,
      inspect: async () => {
        const settings = context.plugin.settings as unknown as Record<string, unknown>;
        const config = getRovoProviderSettings(settings);
        const hostCwd = context.plugin.workingDirectory ?? process.cwd();
        const target = await resolveExecutionTargetAsync({ settings: config, hostVaultPath: hostCwd });
        const command = target.method === 'wsl'
          ? (config.cliPathsByHost[hostnameKey]?.trim() || 'rovo')
          : await context.plugin.getResolvedProviderCliPath(ROVO_PROVIDER_ID);
        const environmentText = getRuntimeEnvironmentText(settings, ROVO_PROVIDER_ID);
        const env = buildRovoRuntimeEnv(environmentText, command ?? '', target);
        return probeTargetCLIInstallation({
          args: ['--version'],
          command,
          configuredPath: config.cliPathsByHost[hostnameKey] ?? '',
          env,
          forwardEnvironment: getRovoWSLForwardedEnvironment(env, environmentText),
          hostCwd,
          target,
        });
      },
      name: t('settings.cliPath.genericName'),
      onChange: async (value) => {
        const cliPathsByHost = { ...getRovoProviderSettings(settingsBag).cliPathsByHost };
        if (value) cliPathsByHost[hostnameKey] = value;
        else delete cliPathsByHost[hostnameKey];
        await context.plugin.applyProviderRuntimeSettings(
          [ROVO_PROVIDER_ID],
          (settings: ClaudianSettings) => { updateRovoProviderSettings(settings, { cliPathsByHost }); },
          () => workspace.cliResolver.reset(),
        );
        modelWarning.context.notifyProviderModelOptionsChanged(ROVO_PROVIDER_ID);
      },
      placeholder: usesWSL() ? 'rovo' : nativeCLIPlaceholder(),
      renderDetails: details => {
        const note = details.createEl('p', {
          cls: 'setting-item-description',
          text: 'Sign in once via ',
        });
        note.createEl('code', { text: ROVO_LOGIN_COMMAND });
        note.appendText('.');
      },
      validate: value => usesWSL()
        ? validateExecutionTargetCLIPath(value, getRovoProviderSettings(settingsBag))
        : validateExecutableCLIPath(value),
    });

    renderExecutionTargetSettings({
      container,
      getValue: () => getRovoProviderSettings(settingsBag),
      onChange: async updates => {
        await context.plugin.applyProviderRuntimeSettings(
          [ROVO_PROVIDER_ID],
          settings => { updateRovoProviderSettings(settings, updates); },
          () => workspace.cliResolver.reset(),
        );
      },
      onRefresh: () => {
        cliPathControl.setPlaceholder(usesWSL() ? 'rovo' : nativeCLIPlaceholder());
        cliPathControl.revalidate();
        void cliPathControl.refresh();
      },
      providerName: DISPLAY_NAME,
    });

    new AccessibleSetting(container).setName('Models').setHeading();
    const modelPicker = renderProviderModelsSection(
      container, ROVO_PROVIDER_ID, DISPLAY_NAME, workspace.modelCatalog!, () => modelWarning.refresh(),
    );

    renderEnvironmentSettingsSection({
      container,
      desc: 'Extra environment variables passed to Rovo CLI (one KEY=VALUE per line).',
      heading: t('settings.environment'),
      name: 'Rovo environment variables',
      placeholder: 'ATLASSIAN_AGENT_TYPE=rovo',
      plugin: context.plugin,
      scope: `provider:${ROVO_PROVIDER_ID}`,
    });
    return modelPicker;
  },
};

function getRovoWorkspaceServices(): RovoWorkspaceServices {
  return ProviderWorkspaceRegistry.requireServices(ROVO_PROVIDER_ID) as RovoWorkspaceServices;
}

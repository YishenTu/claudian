import { resolveExecutionTargetAsync } from '@/core/process/execution-target/ExecutionTargetResolver';
import { probeTargetCLIInstallation } from '@/core/providers/cli/TargetCLIInstallationProbe';
import { getRuntimeEnvironmentText } from '@/core/providers/providerEnvironment';
import { ANTIGRAVITY_PROVIDER_ICON } from '@/shared/icons';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { renderCLIInstallationSetting } from '@/shared/settings/CLIInstallationSetting';
import {
  renderExecutionTargetSettings,
  validateExecutableCLIPath,
  validateExecutionTargetCLIPath,
} from '@/shared/settings/ExecutionTargetSettings';
import { createProviderEnablement } from '@/shared/settings/ProviderEnablementSetting';

import type { ProviderModelCatalog } from '../../../core/providers/models/ProviderModelCatalog';
import type { ProviderCLIResolver, ProviderSettingsTabRenderer } from '../../../core/providers/types';
import type { ClaudianSettings } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { renderEnvironmentSettingsSection } from '../../../shared/settings/EnvironmentSettingsSection';
import { renderProviderModelsSection } from '../../../shared/settings/ProviderModelsSection';
import { resolveAntigravityWSLCLIPath } from '../runtime/antigravityCLIReference';
import { buildAntigravityRuntimeEnv } from '../runtime/AntigravityRuntimeEnvironment';
import { getAntigravityWSLForwardedEnvironment } from '../runtime/antigravityWSLEnvironment';
import {
  ANTIGRAVITY_PROVIDER_ID,
  getAntigravityProviderSettings,
  updateAntigravityProviderSettings,
} from '../settings';

const DISPLAY_NAME = 'Antigravity';

/** A shell command, not UI text. */
const AGY_UPDATE_COMMAND = 'agy update';

function nativeCLIPlaceholder(): string {
  return process.platform === 'win32' ? 'C:\\Users\\you\\AppData\\Local\\agy\\agy.exe' : '~/.local/bin/agy';
}

export function createAntigravitySettingsTabRenderer(workspace: {
  cliResolver: Pick<ProviderCLIResolver, 'reset'>;
  modelCatalog: ProviderModelCatalog;
}): ProviderSettingsTabRenderer {
  return {
    render(container, context) {
      const settingsBag = context.plugin.settings as unknown as Record<string, unknown>;
      const hostnameKey = context.plugin.storage.installationKey;

      const installationContainer = container.createDiv();
      const enablement = createProviderEnablement(container, context, {
        getHasEnabledModels: () => {
          const current = getAntigravityProviderSettings(settingsBag);
          return (current.visibleModels ?? current.currentCatalog?.models ?? []).length > 0;
        },
        getIsEnabled: () => getAntigravityProviderSettings(settingsBag).enabled,
        providerId: ANTIGRAVITY_PROVIDER_ID,
        providerName: DISPLAY_NAME,
      });

      const usesWSL = () => process.platform === 'win32' && getAntigravityProviderSettings(settingsBag).installationMethod === 'wsl';
      const cliPathControl = renderCLIInstallationSetting({
        cliName: DISPLAY_NAME,
        container: installationContainer,
        renderEnablement: enablement.render,
        getValue: () => {
          const current = getAntigravityProviderSettings(settingsBag);
          return current.cliPathsByHost[hostnameKey] ?? '';
        },
        icon: ANTIGRAVITY_PROVIDER_ICON,
        inspect: async () => {
          const settings = context.plugin.settings as unknown as Record<string, unknown>;
          const config = getAntigravityProviderSettings(settings);
          const hostCwd = context.plugin.workingDirectory ?? process.cwd();
          const target = await resolveExecutionTargetAsync({ settings: config, hostVaultPath: hostCwd });
          const command = target.method === 'wsl'
            ? resolveAntigravityWSLCLIPath(config)
            : await context.plugin.getResolvedProviderCliPath(ANTIGRAVITY_PROVIDER_ID);
          const environmentText = getRuntimeEnvironmentText(settings, ANTIGRAVITY_PROVIDER_ID);
          const env = buildAntigravityRuntimeEnv(environmentText, command ?? '', target);
          return probeTargetCLIInstallation({
            args: ['--version'],
            command,
            configuredPath: config.cliPathsByHost[hostnameKey] ?? '',
            env,
            forwardEnvironment: getAntigravityWSLForwardedEnvironment(env, environmentText),
            hostCwd,
            target,
          });
        },
        name: t('settings.cliPath.genericName'),
        onChange: async (value) => {
          const cliPathsByHost = { ...getAntigravityProviderSettings(settingsBag).cliPathsByHost };
          if (value) cliPathsByHost[hostnameKey] = value;
          else delete cliPathsByHost[hostnameKey];
          await context.plugin.applyProviderRuntimeSettings(
            [ANTIGRAVITY_PROVIDER_ID],
            (settings: ClaudianSettings) => { updateAntigravityProviderSettings(settings, { cliPathsByHost }); },
            () => workspace.cliResolver.reset(),
          );
          enablement.context.notifyProviderModelOptionsChanged(ANTIGRAVITY_PROVIDER_ID);
        },
        placeholder: usesWSL() ? 'agy' : nativeCLIPlaceholder(),
        // agy changes quickly and Claudian drops workarounds once agy fixes what they covered.
        renderDetails: details => {
          const reminder = details.createEl('p', { cls: 'setting-item-description', text: `${t('settings.antigravity.updateReminder')} ` });
          reminder.createEl('code', { text: AGY_UPDATE_COMMAND });
        },
        validate: value => usesWSL()
          ? validateExecutionTargetCLIPath(value, getAntigravityProviderSettings(settingsBag))
          : validateExecutableCLIPath(value),
      });

      const stopTarget = renderExecutionTargetSettings({
        providerId: 'antigravity', textEdits: context.textEdits, controls: context.controls,
        container,
        getValue: () => getAntigravityProviderSettings(settingsBag),
        onChange: async updates => {
          await context.plugin.applyProviderRuntimeSettings(
            [ANTIGRAVITY_PROVIDER_ID],
            settings => { updateAntigravityProviderSettings(settings, updates); },
            () => workspace.cliResolver.reset(),
          );
        },
        onRefresh: () => {
          cliPathControl.setPlaceholder(usesWSL() ? 'agy' : nativeCLIPlaceholder());
          cliPathControl.revalidate();
          void cliPathControl.refresh();
        },
        providerName: DISPLAY_NAME,
      });

      new AccessibleSetting(container).setName(t('settings.models')).setHeading();
      const modelPicker = renderProviderModelsSection(
        container, ANTIGRAVITY_PROVIDER_ID, DISPLAY_NAME, workspace.modelCatalog, context.textEdits, () => enablement.refresh(),
      );

      const stopEnvironment = renderEnvironmentSettingsSection({
        textEdits: context.textEdits,
        container,
        desc: t('settings.antigravity.environment.desc'),
        heading: t('settings.environment'),
        name: t('settings.antigravity.environment.name'),
        placeholder: 'GEMINI_API_KEY=your-key',
        plugin: context.plugin,
        scope: `provider:${ANTIGRAVITY_PROVIDER_ID}`,
      });
      return {
        refresh: () => modelPicker.refresh(),
        dispose() { stopTarget(); stopEnvironment(); modelPicker.dispose(); },
      };
    },
  };
}

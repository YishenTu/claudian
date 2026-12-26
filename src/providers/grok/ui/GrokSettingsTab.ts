import { resolveExecutionTargetAsync } from '@/core/process/execution-target/ExecutionTargetResolver';
import { probeTargetCLIInstallation } from '@/core/providers/cli/TargetCLIInstallationProbe';
import { getRuntimeEnvironmentText } from '@/core/providers/providerEnvironment';
import { GROK_PROVIDER_ICON } from '@/shared/icons';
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
import type { GrokCLIBuildDetector } from '../runtime/GrokCLIBuildDetector';
import { resolveGrokWSLCLIPath } from '../runtime/grokCLIReference';
import { buildGrokRuntimeEnv } from '../runtime/GrokRuntimeEnvironment';
import { getGrokWSLForwardedEnvironment } from '../runtime/grokWSLEnvironment';
import {
  getGrokProviderSettings,
  updateGrokProviderSettings
} from '../settings';

const GROK_PROVIDER_ID = 'grok' as const;
// xAI's update from the legacy Grok CLI, on every platform.
const GROK_UNIFIED_UPDATE = 'grok update --channel unified';
const GROK_UNIFIED_GUIDE = 'https://docs.grok.com/build/whats-new';

/** Where Grok's installers put the CLI; WSL launches resolve the bare name in the distro. */
function getGrokCLIPathPlaceholder(installationMethod: string): string {
  if (process.platform !== 'win32') return '~/.grok/bin/grok';
  return installationMethod === 'wsl' ? 'grok' : 'C:\\Users\\you\\.grok\\bin\\grok.exe';
}

export function createGrokSettingsTabRenderer(workspace: {
  cliResolver: Pick<ProviderCLIResolver, 'reset'>;
  modelCatalog: ProviderModelCatalog;
  cliBuild: Pick<GrokCLIBuildDetector, 'detect'>;
}): ProviderSettingsTabRenderer {
  return {
    render(container, context) {
      const settingsBag = context.plugin.settings as unknown as Record<string, unknown>;
      const hostnameKey = context.plugin.storage.installationKey;

      const installationContainer = container.createDiv();
      const enablement = createProviderEnablement(container, context, {
        getHasEnabledModels: () => {
          const current = getGrokProviderSettings(settingsBag);
          return (current.visibleModels ?? current.currentCatalog?.models ?? []).length > 0;
        },
        getIsEnabled: () => getGrokProviderSettings(settingsBag).enabled,
        providerId: GROK_PROVIDER_ID,
        providerName: 'Grok Build',
      });

      let details: HTMLElement | undefined;
      const cliPathControl = renderCLIInstallationSetting({
        cliName: 'Grok Build',
        icon: GROK_PROVIDER_ICON,
        inspect: async () => {
          const settings = context.plugin.settings as unknown as Record<string, unknown>;
          const config = getGrokProviderSettings(settings);
          const hostCwd = context.plugin.workingDirectory ?? process.cwd();
          const target = await resolveExecutionTargetAsync({ settings: config, hostVaultPath: hostCwd });
          const command = target.method === 'wsl' ? resolveGrokWSLCLIPath(config) : await context.plugin.getResolvedProviderCliPath('grok');
          const environmentText = getRuntimeEnvironmentText(settings, 'grok');
          const env = Object.fromEntries(Object.entries(buildGrokRuntimeEnv(environmentText, command ?? '', target)).filter((entry): entry is [string, string] => entry[1] !== undefined));
          const installation = await probeTargetCLIInstallation({
            target, hostCwd, command,
            forwardEnvironment: getGrokWSLForwardedEnvironment(env, environmentText),
            configuredPath: config.cliPathsByHost[hostnameKey] ?? '',
            args: ['--version'],
            env,
          });
          // Fresh: a CLI just updated in place keeps its path.
          const build = installation.path ? await workspace.cliBuild.detect({ fresh: true }) : null;
          if (details) {
            details.replaceChildren();
            // Its margins would leave a gap when empty.
            details.hidden = build !== 'legacy';
          }
          if (build === 'legacy' && details) {
            const notice = details.createEl('p', { cls: 'setting-item-description', text: `${t('settings.grok.switchToUnified')} ` });
            notice.createEl('code', { text: GROK_UNIFIED_UPDATE });
            notice.append(' ');
            notice.createEl('a', { text: t('settings.grok.switchGuide'), attr: { href: GROK_UNIFIED_GUIDE } });
          }
          return installation;
        },
        container: installationContainer,
        renderEnablement: enablement.render,
        // Grok 1.x support ends once its overlap with the unified build does.
        renderDetails: container => {
          details = container;
          details.hidden = true;
        },
        getValue: () => {
          const current = getGrokProviderSettings(settingsBag);
          return current.cliPathsByHost[hostnameKey] ?? '';
        },
        name: t('settings.cliPath.genericName'),
        onChange: async (value) => {
          const cliPathsByHost = {
            ...getGrokProviderSettings(settingsBag).cliPathsByHost,
          };
          if (value) {
            cliPathsByHost[hostnameKey] = value;
          } else {
            delete cliPathsByHost[hostnameKey];
          }
          const mutation = (settings: ClaudianSettings): void => {
            updateGrokProviderSettings(settings, { cliPathsByHost });
          };
          await context.plugin.applyProviderRuntimeSettings(
            [GROK_PROVIDER_ID],
            mutation,
            () => workspace.cliResolver.reset(),
          );
          enablement.context.notifyProviderModelOptionsChanged(GROK_PROVIDER_ID);
        },
        placeholder: getGrokCLIPathPlaceholder(getGrokProviderSettings(settingsBag).installationMethod),
        validate: value => process.platform === 'win32' && getGrokProviderSettings(settingsBag).installationMethod === 'wsl'
          ? validateExecutionTargetCLIPath(value, getGrokProviderSettings(settingsBag)) : validateExecutableCLIPath(value),
      });

      const stopTarget = renderExecutionTargetSettings({
        providerId: 'grok', textEdits: context.textEdits, controls: context.controls,
        container, providerName: 'Grok Build',
        getValue: () => getGrokProviderSettings(settingsBag),
        onChange: async updates => {
          await context.plugin.applyProviderRuntimeSettings(
            [GROK_PROVIDER_ID],
            settings => { updateGrokProviderSettings(settings, updates); },
            () => workspace.cliResolver.reset(),
          );
        },
        onRefresh: () => {
          cliPathControl.setPlaceholder(getGrokCLIPathPlaceholder(getGrokProviderSettings(settingsBag).installationMethod));
          cliPathControl.revalidate();
          void cliPathControl.refresh();
        },
      });

      new AccessibleSetting(container).setName(t('settings.models')).setHeading();
      const modelPicker = renderProviderModelsSection(container, 'grok', 'Grok Build', workspace.modelCatalog, context.textEdits, () => enablement.refresh());

      const stopEnvironment = renderEnvironmentSettingsSection({
        textEdits: context.textEdits,
        container,
        desc: t('settings.grok.environment.desc'),
        heading: t('settings.environment'),
        name: t('settings.grok.environment.name'),
        placeholder: 'GROK_HOME=/path/to/grok-home\nGROK_DEFAULT_MODEL=grok-code-fast-1',
        plugin: context.plugin,
        scope: 'provider:grok',
      });
      return {
        refresh: () => modelPicker.refresh(),
        dispose() { stopTarget(); stopEnvironment(); modelPicker.dispose(); },
      };
    },
  };
}

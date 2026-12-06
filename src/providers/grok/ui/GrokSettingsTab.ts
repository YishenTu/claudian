import * as fs from 'node:fs';
import * as path from 'node:path';

import { normalizeConfiguredCLIPath } from '@/core/process/cliPath';
import { resolveExecutionTargetAsync } from '@/core/process/execution-target/ExecutionTargetResolver';
import { probeTargetCLIInstallation } from '@/core/providers/cli/TargetCLIInstallationProbe';
import { getRuntimeEnvironmentText } from '@/core/providers/providerEnvironment';
import { GROK_PROVIDER_ICON } from '@/shared/icons';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { renderCLIInstallationSetting } from '@/shared/settings/CLIInstallationSetting';
import { renderExecutionTargetSettings, validateExecutionTargetCLIPath } from '@/shared/settings/ExecutionTargetSettings';

import { ProviderSettingsCoordinator } from '../../../core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '../../../core/providers/ProviderWorkspaceRegistry';
import type {
  ProviderSettingsTabRenderer
} from '../../../core/providers/types';
import type { ClaudianSettings } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { renderEnvironmentSettingsSection } from '../../../shared/settings/EnvironmentSettingsSection';
import type { ProviderEnablementSettingOptions } from '../../../shared/settings/ProviderEnablementSetting';
import {
  renderLastEnabledProviderWarning,
  renderProviderModelEnablementWarning,
} from '../../../shared/settings/ProviderModelEnablementWarning';
import { renderProviderModelsSection } from '../../../shared/settings/ProviderModelsSection';
import type { GrokWorkspaceServices } from '../app/GrokWorkspaceServices';
import { resolveGrokWSLCLIPath } from '../runtime/grokCLIReference';
import { buildGrokRuntimeEnv } from '../runtime/GrokRuntimeEnvironment';
import { getGrokWSLForwardedEnvironment } from '../runtime/grokWSLEnvironment';
import {
  getGrokProviderSettings,
  updateGrokProviderSettings
} from '../settings';

const GROK_PROVIDER_ID = 'grok' as const;
const GROK_UNIFIED_INSTALL = 'curl -fsSL https://x.ai/cli/unified/install.sh | bash';
const GROK_UNIFIED_WINDOWS_INSTALL = 'irm https://x.ai/cli/unified/install.ps1 | iex';
const GROK_UNIFIED_GUIDE = 'https://docs.grok.com/build/whats-new';

/** Where Grok's installers put the CLI; WSL launches resolve the bare name in the distro. */
function getGrokCLIPathPlaceholder(installationMethod: string): string {
  if (process.platform !== 'win32') return '~/.grok/bin/grok';
  return installationMethod === 'wsl' ? 'grok' : 'C:\\Users\\you\\.grok\\bin\\grok.exe';
}

export const grokSettingsTabRenderer: ProviderSettingsTabRenderer = {
  render(container, context) {
    const settingsBag = context.plugin.settings as unknown as Record<string, unknown>;
    const hostnameKey = context.plugin.storage.installationKey;
    const workspace = getGrokWorkspaceServices();

    const enablement: Omit<ProviderEnablementSettingOptions, 'container' | 'description'> = {
      getValue: () => getGrokProviderSettings(settingsBag).enabled,
      name: t('settings.providerEnablement.name', { provider: 'Grok Build' }),
      onChange: async (enabled) => {
        if (!ProviderSettingsCoordinator.canApplyProviderEnablement(
          settingsBag,
          GROK_PROVIDER_ID,
          enabled,
        )) {
          lastProviderWarning.showFor();
          return;
        }

        let accepted = true;
        await context.plugin.runProviderExecutionTransition(
          [GROK_PROVIDER_ID],
          async () => context.plugin.mutateSettings((settings) => {
            accepted = ProviderSettingsCoordinator.applyProviderEnablement(
              settings,
              GROK_PROVIDER_ID,
              enabled,
            );
          }),
        );
        if (accepted) {
          lastProviderWarning.hide();
        } else {
          lastProviderWarning.showFor();
        }
        modelWarning.context.notifyProviderModelOptionsChanged(GROK_PROVIDER_ID);
      },
    };

    const installationContainer = container.createDiv();
    const lastProviderWarning = renderLastEnabledProviderWarning(container);

    const modelWarning = renderProviderModelEnablementWarning(container, context, {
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
          configuredPath: config.cliPathsByHost[hostnameKey] || config.cliPath,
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
          notice.createEl('code', {
            text: target.method === 'native-windows' ? GROK_UNIFIED_WINDOWS_INSTALL : GROK_UNIFIED_INSTALL,
          });
          notice.append(' ');
          notice.createEl('a', { text: t('settings.grok.switchGuide'), attr: { href: GROK_UNIFIED_GUIDE } });
        }
        return installation;
      },
      container: installationContainer,
      enablement,
      // Grok 1.x support ends once its overlap with the unified build does.
      renderDetails: container => {
        details = container;
        details.hidden = true;
      },
      getValue: () => {
        const current = getGrokProviderSettings(settingsBag);
        return current.cliPathsByHost[hostnameKey] ?? current.cliPath ?? '';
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
          updateGrokProviderSettings(settings, {
            cliPath: '',
            cliPathsByHost,
          });
        };
        await context.plugin.applyProviderRuntimeSettings(
          [GROK_PROVIDER_ID],
          mutation,
          () => workspace.cliResolver.reset(),
        );
        modelWarning.context.notifyProviderModelOptionsChanged(GROK_PROVIDER_ID);
      },
      placeholder: getGrokCLIPathPlaceholder(getGrokProviderSettings(settingsBag).installationMethod),
      validate: value => process.platform === 'win32' && getGrokProviderSettings(settingsBag).installationMethod === 'wsl'
        ? validateExecutionTargetCLIPath(value, getGrokProviderSettings(settingsBag)) : validateCLIPath(value),
    });

    renderExecutionTargetSettings({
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

    new AccessibleSetting(container).setName('Models').setHeading();
    const modelPicker = renderProviderModelsSection(container, 'grok', 'Grok Build', workspace.modelCatalog!, () => modelWarning.refresh());

    renderEnvironmentSettingsSection({
      container,
      desc: t('settings.grok.environment.desc'),
      heading: t('settings.environment'),
      name: t('settings.grok.environment.name'),
      placeholder: 'GROK_HOME=/path/to/grok-home\nGROK_DEFAULT_MODEL=grok-code-fast-1',
      plugin: context.plugin,
      scope: 'provider:grok',
    });
    return modelPicker;
  },
};

function validateCLIPath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const expandedPath = normalizeConfiguredCLIPath(trimmed);
  if (!path.posix.isAbsolute(expandedPath) && !path.win32.isAbsolute(expandedPath)) {
    return t('settings.cliPath.validation.mustBeAbsolute');
  }
  try {
    if (!fs.existsSync(expandedPath)) {
      return t('settings.cliPath.validation.notExist');
    }
    if (!fs.statSync(expandedPath).isFile()) {
      return t('settings.cliPath.validation.notFile');
    }
    if (process.platform !== 'win32') {
      fs.accessSync(expandedPath, fs.constants.X_OK);
    }
  } catch {
    return process.platform === 'win32'
      ? t('settings.cliPath.validation.notAccessible')
      : t('settings.cliPath.validation.notExecutable');
  }
  return null;
}

function getGrokWorkspaceServices(): GrokWorkspaceServices {
  return ProviderWorkspaceRegistry.requireServices(GROK_PROVIDER_ID) as GrokWorkspaceServices;
}

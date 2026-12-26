import * as fs from 'fs';

import { normalizeConfiguredCLIPath } from '@/core/process/cliPath';
import { resolveExecutionTargetAsync } from '@/core/process/execution-target/ExecutionTargetResolver';
import { probeTargetCLIInstallation } from '@/core/providers/cli/TargetCLIInstallationProbe';
import { getRuntimeEnvironmentText } from '@/core/providers/providerEnvironment';
import type { ProviderCLIResolver } from '@/core/providers/types';
import { OPENCODE_PROVIDER_ICON } from '@/shared/icons';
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
import type { OpencodeMetadataService } from '../metadata/OpencodeMetadataService';
import { resolveOpencodeWSLCLIPath } from '../runtime/opencodeCLIReference';
import { getOpencodeWSLForwardedEnvironment, opencodeEnvironment } from '../runtime/OpencodeExecutionTarget';
import { buildOpencodeRuntimeEnv } from '../runtime/OpencodeRuntimeEnvironment';
import {
  getOpencodeProviderSettings,
  updateOpencodeProviderSettings
} from '../settings';
import { renderOpencodeMigrationNotice } from './OpencodeMigrationNotice';

export function createOpencodeSettingsTabRenderer(
  opencodeWorkspace: { cliResolver: Pick<ProviderCLIResolver, 'reset'>; metadataService: Pick<OpencodeMetadataService, 'loadCatalog' | 'warmModelMetadata'>; modelCatalog: ProviderModelCatalog; },
): ProviderSettingsTabRenderer {
  return {
    render(container, context) {
      const settingsBag = context.plugin.settings as unknown as Record<string, unknown>;
      const hostnameKey = context.plugin.storage.installationKey;

      const installationContainer = container.createDiv();
      const updateMigrationNotice = renderOpencodeMigrationNotice(container);
      const enablement = createProviderEnablement(container, context, {
        getHasEnabledModels: () => getOpencodeProviderSettings(settingsBag).visibleModels.length > 0,
        getIsEnabled: () => getOpencodeProviderSettings(settingsBag).enabled,
        providerId: 'opencode',
        providerName: 'OpenCode',
      });

      const cliPathControl = renderCLIInstallationSetting({
        cliName: 'OpenCode',
        icon: OPENCODE_PROVIDER_ICON,
        inspect: async () => {
          const settings = context.plugin.settings as unknown as Record<string, unknown>;
          const config = getOpencodeProviderSettings(settings);
          const hostCwd = context.plugin.workingDirectory ?? process.cwd();
          const target = await resolveExecutionTargetAsync({ settings: config, hostVaultPath: hostCwd });
          const command = target.method === 'wsl' ? resolveOpencodeWSLCLIPath(config) : await context.plugin.getResolvedProviderCliPath('opencode');
          const environmentText = getRuntimeEnvironmentText(settings, 'opencode');
          const env = opencodeEnvironment(buildOpencodeRuntimeEnv(environmentText, command ?? '', undefined, target));
          const installation = await probeTargetCLIInstallation({
            target, hostCwd, command,
            forwardEnvironment: getOpencodeWSLForwardedEnvironment(env, environmentText),
            configuredPath: config.cliPathsByHost[hostnameKey] ?? '',
            args: ['--version'],
            env,
          });
          updateMigrationNotice(installation.version);
          return installation;
        },
        container: installationContainer,
        renderEnablement: enablement.render,
        getValue: () => {
          const config = getOpencodeProviderSettings(settingsBag);
          return config.cliPathsByHost[hostnameKey] ?? '';
        },
        name: t('settings.cliPath.genericName'),
        onChange: async (value) => {
          const cliPathsByHost = {
            ...getOpencodeProviderSettings(settingsBag).cliPathsByHost,
          };
          if (value) {
            cliPathsByHost[hostnameKey] = value;
          } else {
            delete cliPathsByHost[hostnameKey];
          }

          await context.plugin.applyProviderRuntimeSettings(
            ['opencode'],
            (settings) => {
              updateOpencodeProviderSettings(settings, { cliPathsByHost });
            },
            () => opencodeWorkspace?.cliResolver?.reset(),
          );
        },
        placeholder: process.platform === 'win32' && getOpencodeProviderSettings(settingsBag).installationMethod === 'wsl' ? 'opencode' : process.platform === 'win32'
          ? 'C:\\Users\\you\\AppData\\Roaming\\npm\\opencode.cmd'
          : '/usr/local/bin/opencode',
        validate: value => process.platform === 'win32' && getOpencodeProviderSettings(settingsBag).installationMethod === 'wsl'
          ? validateExecutionTargetCLIPath(value, getOpencodeProviderSettings(settingsBag)) : validateCLIPath(value),
      });

      const stopTarget = renderExecutionTargetSettings({
        providerId: 'opencode', textEdits: context.textEdits, controls: context.controls,
        container, providerName: 'OpenCode',
        getValue: () => getOpencodeProviderSettings(settingsBag),
        onChange: async updates => {
          await context.plugin.applyProviderRuntimeSettings(['opencode'],
            settings => { updateOpencodeProviderSettings(settings, updates); },
            () => opencodeWorkspace.cliResolver.reset());
        },
        onRefresh: () => {
          cliPathControl.setPlaceholder(getOpencodeProviderSettings(settingsBag).installationMethod === 'wsl' ? 'opencode' : 'C:\\Users\\you\\AppData\\Roaming\\npm\\opencode.cmd');
          cliPathControl.revalidate();
          void cliPathControl.refresh();
        },
      });

      new AccessibleSetting(container).setName(t('settings.models')).setHeading();
      const modelPicker = renderProviderModelsSection(
        container, 'opencode', 'OpenCode', opencodeWorkspace.modelCatalog, context.textEdits, () => enablement.refresh(),
        t('settings.opencode.emptyModels'),
      );

      const stopEnvironment = renderEnvironmentSettingsSection({
        textEdits: context.textEdits,
        container,
        plugin: context.plugin,
        scope: 'provider:opencode',
        heading: t('settings.environment'),
        name: t('settings.opencode.environment.name'),
        desc: t('settings.opencode.environment.desc'),
        placeholder: 'OPENCODE_DB=/path/to/opencode.db',
      });
      return {
        refresh: () => modelPicker.refresh(),
        dispose() { stopTarget(); stopEnvironment(); modelPicker.dispose(); },
      };
    },
  };
}

function validateCLIPath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const expandedPath = normalizeConfiguredCLIPath(trimmed);
  if (!fs.existsSync(expandedPath)) {
    return t('settings.cliPath.validation.notExist');
  }
  if (!fs.statSync(expandedPath).isFile()) {
    return t('settings.cliPath.validation.notFile');
  }
  return null;
}

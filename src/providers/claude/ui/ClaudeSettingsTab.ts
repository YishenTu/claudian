import { type DropdownComponent } from 'obsidian';

import type { CommittedControl, ProviderCLIResolver } from '@/core/providers/types';
import { CLAUDE_PROVIDER_ICON } from '@/shared/icons';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { addOffOn } from '@/shared/settings/ChoiceSetting';
import { renderCLIInstallationSetting } from '@/shared/settings/CLIInstallationSetting';
import { renderExecutionTargetSettings, validateExecutionTargetCLIPath } from '@/shared/settings/ExecutionTargetSettings';
import { createProviderEnablement } from '@/shared/settings/ProviderEnablementSetting';

import type { ProviderModelCatalog } from '../../../core/providers/models/ProviderModelCatalog';
import type { ProviderSettingsTabRenderer } from '../../../core/providers/types';
import { t } from '../../../i18n/i18n';
import { renderEnvironmentSettingsSection } from '../../../shared/settings/EnvironmentSettingsSection';
import { renderProviderModelsSection } from '../../../shared/settings/ProviderModelsSection';
import {
  getClaudeModelOptions,
} from '../modelOptions';
import { inspectClaudeInstallation } from '../runtime/ClaudeCLIInstallation';
import {
  getClaudeModelSource,
  getClaudeProviderSettings,
  updateClaudeProviderSettings,
} from '../settings';

const INHERITED_OUTPUT_STYLE = '';

export function createClaudeSettingsTabRenderer(
  claudeWorkspace: { cliResolver: Pick<ProviderCLIResolver, 'reset'>; modelCatalog: ProviderModelCatalog; },
): ProviderSettingsTabRenderer {
  return {
    render(container, context) {
      const settingsBag = context.plugin.settings as unknown as Record<string, unknown>;

      // --- Setup ---

      const installationContainer = container.createDiv({ cls: 'claudian-claude-installation' });
      const enablement = createProviderEnablement(container, context, {
        getHasEnabledModels: () => getClaudeModelOptions(getClaudeModelSource(settingsBag)).length > 0,
        getIsEnabled: () => getClaudeProviderSettings(settingsBag).enabled,
        providerId: 'claude',
        providerName: 'Claude Code',
      });

      const hostnameKey = context.plugin.storage.installationKey;
      const getPlaceholder = () => process.platform === 'win32'
        ? (getClaudeProviderSettings(settingsBag).installationMethod === 'wsl'
          ? 'claude' : 'D:\\nodejs\\node_global\\node_modules\\@anthropic-ai\\claude-code\\cli-wrapper.cjs')
        : '/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli-wrapper.cjs';
      const cliPathControl = renderCLIInstallationSetting({
        cliName: 'Claude Code',
        icon: CLAUDE_PROVIDER_ICON,
        inspect: () => inspectClaudeInstallation(context.plugin.getRuntimeHost('claude')),
        container: installationContainer,
        renderEnablement: enablement.render,
        getValue: () => {
          const config = getClaudeProviderSettings(settingsBag);
          return config.cliPathsByHost[hostnameKey] ?? '';
        },
        name: t('settings.cliPath.name'),
        onChange: async (value) => {
          const cliPathsByHost = {
            ...getClaudeProviderSettings(settingsBag).cliPathsByHost,
          };
          if (value) {
            cliPathsByHost[hostnameKey] = value;
          } else {
            delete cliPathsByHost[hostnameKey];
          }

          await context.plugin.applyProviderRuntimeSettings(
            ['claude'],
            (settings) => {
              updateClaudeProviderSettings(settings, { cliPathsByHost });
            },
            async () => {
              claudeWorkspace.cliResolver.reset();
            },
          );
        },
        placeholder: getPlaceholder(),
        validate: value => validateExecutionTargetCLIPath(value, getClaudeProviderSettings(settingsBag)),
      });
      const stopTarget = renderExecutionTargetSettings({
        providerId: 'claude', textEdits: context.textEdits, controls: context.controls,
        container, providerName: 'Claude Code',
        getValue: () => getClaudeProviderSettings(settingsBag),
        onChange: async updates => {
          await context.plugin.applyProviderRuntimeSettings(
            ['claude'],
            settings => { updateClaudeProviderSettings(settings, updates); },
            () => claudeWorkspace.cliResolver.reset(),
          );
        },
        onRefresh: () => {
          cliPathControl.setPlaceholder(getPlaceholder());
          cliPathControl.revalidate();
          void cliPathControl.refresh();
        },
      });

      // --- Models ---

      new AccessibleSetting(container).setName(t('settings.models')).setHeading();
      let responseStyle: CommittedControl | undefined;
      // Rebuilt whenever discovery reports a new list, keeping a saved style the list lacks selectable.
      const showOutputStyle = (dropdown: DropdownComponent, selected: string): void => {
        const { discoveredOutputStyles } = getClaudeProviderSettings(settingsBag);
        const names = selected && !discoveredOutputStyles.includes(selected)
          ? [...discoveredOutputStyles, selected]
          : discoveredOutputStyles;
        dropdown.selectEl.replaceChildren();
        dropdown.addOption(INHERITED_OUTPUT_STYLE, t('settings.claude.responseStyle.inherit'));
        for (const name of names) {
          dropdown.addOption(name, name === 'default' ? t('settings.claude.responseStyle.default') : name);
        }
        dropdown.setValue(selected);
      };

      const modelPicker = renderProviderModelsSection(container, 'claude', 'Claude Code', claudeWorkspace.modelCatalog, context.textEdits, () => {
        enablement.refresh();
        responseStyle?.refresh();
      });

      // --- Responses ---

      new AccessibleSetting(container).setName(t('settings.responses')).setHeading();

      const suggestionsSetting = new AccessibleSetting(container)
        .setName(t('settings.claude.promptSuggestions.name'))
        .setDesc(t('settings.claude.promptSuggestions.desc'));
      addOffOn(context.controls, suggestionsSetting, () => getClaudeProviderSettings(settingsBag).promptSuggestions, async promptSuggestions => {
        await context.plugin.mutateSettings(settings => { updateClaudeProviderSettings(settings, { promptSuggestions }); });
      });

      new AccessibleSetting(container)
        .setName(t('settings.claude.responseStyle.name'))
        .setDesc(t('settings.claude.responseStyle.desc'))
        .addDropdown((dropdown) => {
          dropdown.selectEl.setAttribute('aria-label', t('settings.claude.responseStyle.name'));
          responseStyle = context.controls.bind<string>({
            setValue: value => showOutputStyle(dropdown, value),
            onChange: callback => dropdown.onChange(callback),
          }, () => getClaudeProviderSettings(settingsBag).outputStyle ?? INHERITED_OUTPUT_STYLE, async value => {
            await context.plugin.mutateSettings(settings => {
              updateClaudeProviderSettings(settings, { outputStyle: value || null });
            });
          });
        });

      // --- Configuration ---

      new AccessibleSetting(container).setName(t('settings.claude.configuration')).setHeading();

      const userSettingsSetting = new AccessibleSetting(container)
        .setName(t('settings.loadUserSettings.name'))
        .setDesc(t('settings.loadUserSettings.desc'));
      addOffOn(context.controls, userSettingsSetting, () => getClaudeProviderSettings(settingsBag).loadUserSettings, async loadUserSettings => {
        await context.plugin.applyProviderRuntimeSettings(['claude'], settings => {
          updateClaudeProviderSettings(settings, { loadUserSettings });
        });
      });

      // --- Environment ---

      const stopEnvironment = renderEnvironmentSettingsSection({
        textEdits: context.textEdits,
        container,
        plugin: context.plugin,
        scope: 'provider:claude',
        heading: t('settings.environment'),
        name: t('settings.customVariables.name'),
        desc: t('settings.customVariables.desc'),
        placeholder: 'ANTHROPIC_API_KEY=your-key\nANTHROPIC_BASE_URL=https://api.example.com\nANTHROPIC_MODEL=custom-model\nCLAUDE_CODE_USE_BEDROCK=1',
      });

      // --- Experimental ---

      new AccessibleSetting(container).setName(t('settings.experimental')).setHeading();

      const chromeSetting = new AccessibleSetting(container)
        .setName(t('settings.enableChrome.name'))
        .setDesc(t('settings.enableChrome.desc'));
      addOffOn(context.controls, chromeSetting, () => getClaudeProviderSettings(settingsBag).enableChrome, async enableChrome => {
        await context.plugin.mutateSettings(settings => { updateClaudeProviderSettings(settings, { enableChrome }); });
      });

      return {
        refresh: () => modelPicker.refresh(),
        dispose() { stopTarget(); stopEnvironment(); modelPicker.dispose(); },
      };
    },
  };
}

import * as fs from 'fs';
import { type DropdownComponent, Notice, Setting } from 'obsidian';
import * as path from 'path';

import { isWindowsStyleCLIReference, normalizeConfiguredCLIPath } from '@/core/process/cliPath';
import { type InstallationSettings, normalizeInstallationMethod } from '@/core/providers/settings/InstallationSettings';
import type { ProviderId, SettingsTextEdits } from '@/core/providers/types';
import { SettingsPostCommitError } from '@/core/types/settings';
import { t } from '@/i18n/i18n';
import { stripSurroundingQuotes } from '@/utils/strings';

interface ExecutionTargetSettingsOptions {
  container: HTMLElement;
  providerName: string;
  providerId: ProviderId;
  textEdits: SettingsTextEdits;
  getValue: () => InstallationSettings;
  onChange: (updates: Partial<InstallationSettings>) => Promise<void>;
  onRefresh: () => void;
}

export function renderExecutionTargetSettings(options: ExecutionTargetSettingsOptions): () => void {
  if (process.platform !== 'win32') return () => {};
  const { container, getValue, textEdits } = options;
  const key = `distro:${options.providerId}`;
  let method: DropdownComponent;
  let distroInput: HTMLInputElement;
  const refresh = () => {
    const settings = getValue();
    const isWSL = settings.installationMethod === 'wsl';
    method.setValue(settings.installationMethod);
    distroInput.value = textEdits.getText(key)?.value ?? settings.wslDistroOverride;
    distroSetting.settingEl.toggleClass('claudian-hidden', !isWSL);
    distroInput.disabled = !isWSL;
  };
  const commit = async (installationMethod?: InstallationSettings['installationMethod']): Promise<void> => {
    const draft = textEdits.getText(key);
    const updates: Partial<InstallationSettings> = {};
    if (installationMethod) updates.installationMethod = installationMethod;
    if (draft && draft.phase !== 'saving') {
      const name = draft.value.trim();
      // A revision may intentionally restore the current value over a pending write.
      if (draft.phase === 'revised' || name !== getValue().wslDistroOverride) {
        updates.wslDistroOverride = name;
      } else {
        textEdits.discardText(key);
        refresh();
      }
    }
    if (!installationMethod && updates.wslDistroOverride === undefined) return;
    try {
      await textEdits.saveText([key], () => options.onChange(updates));
    } catch (error) {
      new Notice(t(error instanceof SettingsPostCommitError
        ? 'settings.executionTarget.refreshFailed'
        : 'settings.executionTarget.saveFailed'));
    }
  };
  const saveDistro = () => { void commit(); };
  new Setting(container)
    .setName(t('settings.executionTarget.installationMethod.name'))
    .setDesc(t('settings.executionTarget.installationMethod.desc', { provider: options.providerName }))
    .addDropdown(dropdown => {
      method = dropdown;
      dropdown.selectEl.setAttribute('aria-label', t('settings.executionTarget.installationMethod.name'));
      dropdown
        .addOption('native-windows', t('settings.executionTarget.installationMethod.nativeWindows'))
        .addOption('wsl', t('settings.executionTarget.installationMethod.wsl'))
        .setValue(getValue().installationMethod)
        .onChange(value => commit(normalizeInstallationMethod(value)));
    });
  const distroSetting = new Setting(container)
    .setName(t('settings.executionTarget.wslDistroOverride.name'))
    .setDesc(t('settings.executionTarget.wslDistroOverride.desc'));
  distroSetting.addText(text => {
    distroInput = text.inputEl;
    distroInput.setAttribute('aria-label', t('settings.executionTarget.wslDistroOverride.name'));
    distroInput.addClass('claudian-settings-cli-path-input');
    text.setPlaceholder('Ubuntu').onChange(value => textEdits.editText(key, value));
    distroInput.addEventListener('blur', saveDistro);
    distroInput.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      saveDistro();
    });
  });
  refresh();
  return textEdits.onTextSettled(keys => {
    if (!keys.includes(key)) return;
    refresh();
    options.onRefresh();
  });
}

export function validateExecutionTargetCLIPath(value: string, settings: InstallationSettings): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (process.platform === 'win32' && settings.installationMethod === 'wsl') {
    return isWindowsStyleCLIReference(stripSurroundingQuotes(trimmed))
      ? t('settings.executionTarget.wslWindowsPath') : null;
  }
  const expandedPath = normalizeConfiguredCLIPath(trimmed);
  if (!fs.existsSync(expandedPath)) return t('settings.cliPath.validation.notExist');
  if (!fs.statSync(expandedPath).isFile()) return t('settings.cliPath.validation.isDirectory');
  return null;
}

export function validateExecutableCLIPath(value: string): string | null {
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

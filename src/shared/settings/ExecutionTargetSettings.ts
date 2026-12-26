import * as fs from 'fs';
import { Notice } from 'obsidian';
import * as path from 'path';

import { isWindowsStyleCLIReference, normalizeConfiguredCLIPath } from '@/core/process/cliPath';
import type { InstallationSettings } from '@/core/providers/settings/InstallationSettings';
import type { ProviderId, SettingsControls, SettingsTextEdits } from '@/core/providers/types';
import { SettingsPostCommitError } from '@/core/types/settings';
import { t } from '@/i18n/i18n';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { addCommittedChoices } from '@/shared/settings/ChoiceSetting';
import { stripSurroundingQuotes } from '@/utils/strings';

interface ExecutionTargetSettingsOptions {
  container: HTMLElement;
  providerName: string;
  providerId: ProviderId;
  textEdits: SettingsTextEdits;
  controls: SettingsControls;
  getValue: () => InstallationSettings;
  onChange: (updates: Partial<InstallationSettings>) => Promise<void>;
  onRefresh: () => void;
}

export function renderExecutionTargetSettings(options: ExecutionTargetSettingsOptions): () => void {
  if (process.platform !== 'win32') return () => {};
  const { container, getValue, textEdits } = options;
  const key = `distro:${options.providerId}`;
  // Only a save that includes the draft may settle it.
  const methodKey = `installation-method:${options.providerId}`;
  let distroInput: HTMLInputElement;
  const refresh = () => {
    const settings = getValue();
    const isWSL = settings.installationMethod === 'wsl';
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
      const keys = [
        ...(installationMethod ? [methodKey] : []),
        ...(updates.wslDistroOverride === undefined ? [] : [key]),
      ];
      await textEdits.saveText(keys, () => options.onChange(updates));
    } catch (error) {
      new Notice(t(error instanceof SettingsPostCommitError
        ? 'settings.executionTarget.refreshFailed'
        : 'settings.executionTarget.saveFailed'));
    }
  };
  const saveDistro = () => { void commit(); };
  const methodSetting = new AccessibleSetting(container)
    .setName(t('settings.executionTarget.installationMethod.name'))
    .setDesc(t('settings.executionTarget.installationMethod.desc', { provider: options.providerName }));
  addCommittedChoices(options.controls, methodSetting, [
    ['native-windows', t('settings.executionTarget.installationMethod.nativeWindows')],
    ['wsl', t('settings.executionTarget.installationMethod.wsl')],
  ], () => getValue().installationMethod, commit);
  const distroSetting = new AccessibleSetting(container)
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
    if (!keys.includes(key) && !keys.includes(methodKey)) return;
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

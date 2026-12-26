import type { CommittedControl, SettingsControls } from '@/core/providers/types';
import { t } from '@/i18n/i18n';
import type { AccessibleSetting } from '@/shared/settings/AccessibleSetting';

let nextNameId = 0;

/**
 * Shows a setting's few values side by side instead of in a menu. These are buttons rather than radios: arrow keys
 * would commit every value they pass, and some values act at once, such as archiving sessions.
 */
export function addCommittedChoices<T extends string | boolean>(
  controls: SettingsControls,
  setting: AccessibleSetting,
  options: ReadonlyArray<readonly [value: T, label: string]>,
  getValue: () => T,
  save: (value: T) => Promise<void>,
  onChanged?: () => void,
): CommittedControl {
  const { controlEl, nameEl, settingEl } = setting;
  settingEl.addClass('claudian-setting-choices');
  const fitsBesideName = options.length <= 2 && options.every(([, label]) => label.length <= 12);
  settingEl.toggleClass('claudian-setting-choices--below', !fitsBesideName);
  nameEl.id ||= `claudian-choice-name-${++nextNameId}`;
  controlEl.setAttribute('role', 'group');
  controlEl.setAttribute('aria-labelledby', nameEl.id);
  const buttons = new Map<T, HTMLButtonElement>();
  let change: (value: T) => Promise<void> = async () => {};
  // The newest choice, which can be ahead of the committed one while it saves.
  let shown: T;
  const show = (value: T): void => {
    shown = value;
    buttons.forEach((button, option) => button.setAttribute('aria-pressed', String(option === value)));
  };
  for (const [value, label] of options) {
    setting.addButton((button) => {
      button.setButtonText(label).onClick(() => {
        if (value === shown) return;
        show(value);
        return change(value);
      });
      button.buttonEl.type = 'button';
      button.buttonEl.toggleClass('claudian-setting-choice--off', value === false);
      buttons.set(value, button.buttonEl);
    });
  }
  return controls.bind<T>({
    setValue: show,
    onChange: (callback) => { change = callback; },
  }, getValue, save, onChanged);
}

/** Lists a setting's fixed values in a menu. `src/features/settings/AGENTS.md` says when to prefer one over buttons. */
export function addCommittedMenu<T extends string>(
  controls: SettingsControls,
  setting: AccessibleSetting,
  options: ReadonlyArray<readonly [value: T, label: string]>,
  getValue: () => T,
  save: (value: T) => Promise<void>,
): void {
  setting.addDropdown((dropdown) => {
    for (const [value, label] of options) dropdown.addOption(value, label);
    controls.bind<string>(dropdown, getValue, value => save(value as T));
  });
}

export const offOnChoices = () => [[false, t('common.off')], [true, t('common.on')]] as const;

export function addOffOn(
  controls: SettingsControls,
  setting: AccessibleSetting,
  getValue: () => boolean,
  save: (value: boolean) => Promise<void>,
  onChanged?: () => void,
): CommittedControl {
  return addCommittedChoices(controls, setting, offOnChoices(), getValue, save, onChanged);
}

import type { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { bindCommittedControl } from '@/shared/settings/CommittedControl';

let nextNameId = 0;

/**
 * Shows a setting's few values side by side instead of in a menu. These are buttons rather than radios: arrow keys
 * would commit every value they pass, and some values act at once, such as archiving sessions.
 */
export function addCommittedChoices<T extends string | boolean>(
  setting: AccessibleSetting,
  options: ReadonlyArray<readonly [value: T, label: string]>,
  getValue: () => T,
  save: (value: T) => Promise<void>,
  onChanged?: () => void,
): void {
  const { controlEl, nameEl, settingEl } = setting;
  settingEl.addClass('claudian-setting-choices');
  // Two short choices fit beside the name.
  settingEl.toggleClass('claudian-setting-choices--below', options.length > 2);
  nameEl.id ||= `claudian-choice-name-${++nextNameId}`;
  controlEl.setAttribute('role', 'group');
  controlEl.setAttribute('aria-labelledby', nameEl.id);
  const buttons = new Map<T, HTMLButtonElement>();
  let change: (value: T) => Promise<void> = async () => {};
  for (const [value, label] of options) {
    setting.addButton((button) => {
      button.setButtonText(label).onClick(() => change(value));
      button.buttonEl.type = 'button';
      buttons.set(value, button.buttonEl);
    });
  }
  bindCommittedControl<T>({
    setValue: value => buttons.forEach((button, option) => button.setAttribute('aria-pressed', String(option === value))),
    onChange: (callback) => { change = callback; },
  }, getValue, save, onChanged);
}

import { Platform, type Setting } from 'obsidian';

import { t } from '@/i18n/i18n';
import { drawRobot, mountDrawing } from '@/shared/art/robot';

/** Lists the keys that send, break a line and steer. Steer is always the send keys plus one modifier. */
export function drawSendKeys(el: HTMLElement, requiresModifier: boolean): void {
  el.empty();
  const key = 'settings.requireCommandOrControlEnterToSend';
  const enter = t(`${key}.enterKey`);
  const shift = t(`${key}.shiftKey`);
  const modifier = Platform.isMacOS ? 'Cmd' : t(`${key}.controlKey`);
  const rows = [
    [t(`${key}.send`), requiresModifier ? [modifier, enter] : [enter]],
    [t(`${key}.newline`), requiresModifier ? [enter] : [shift, enter]],
    [t(`${key}.steer`), requiresModifier ? [modifier, shift, enter] : [modifier, enter]],
  ] as const;
  for (const [action, keys] of rows) {
    const rowEl = el.createDiv();
    rowEl.createEl('dt', { text: action });
    const keysEl = rowEl.createEl('dd');
    for (const name of keys) keysEl.createEl('kbd', { text: name });
  }
}

/** The robot saying hello by the user's name; the returned function follows the name as it is typed. */
export function drawGreeting(setting: Setting): (name: string) => void {
  setting.setClass('claudian-settings-greeting');
  const picture = setting.infoEl.createDiv({ cls: 'claudian-settings-greeting-picture' });
  mountDrawing(picture, '-16 -18 32 28', drawRobot(0, 2), 'claudian-settings-greeting-robot');
  return (name) => {
    const trimmed = name.trim();
    setting.setDesc(trimmed ? t('chat.welcome.heyNamed', { name: trimmed }) : t('chat.welcome.hey'));
  };
}

import { Notice, setIcon } from 'obsidian';

import type { SettingsFeatureHost } from '@/features/settings/ClaudianSettings';
import { t } from '@/i18n/i18n';
import { createProviderIconSvg } from '@/shared/icons';
import { confirmDelete } from '@/shared/modals/ConfirmModal';
import { ProfileEditor } from '@/shared/profiles/ProfileEditor';
import { describeProfile, profileModels } from '@/shared/profiles/profileOptions';

function action(parent: HTMLElement, icon: string, label: string, run: () => void | Promise<void>): void {
  const button = parent.createEl('button', {
    cls: 'claudian-settings-action-btn', attr: { type: 'button', 'aria-label': label, title: label },
  });
  setIcon(button, icon);
  button.addEventListener('click', () => { void run(); });
}

export function renderProfiles(container: HTMLElement, host: SettingsFeatureHost): void {
  container.empty();
  const refresh = () => renderProfiles(container, host);
  const header = container.createDiv({ cls: 'claudian-sp-header' });
  header.createDiv({ cls: 'claudian-profile-help', text: t('settings.profiles.help') });
  action(header, 'plus', t('settings.profiles.add'), () => new ProfileEditor(host, undefined, refresh).open());
  const list = container.createDiv({ cls: 'claudian-sp-list' });
  const models = profileModels(host.settings);
  for (const profile of host.profiles.list()) {
    const { name, description } = profile;
    const item = list.createDiv({ cls: 'claudian-sp-item' });
    const info = item.createDiv({ cls: 'claudian-sp-info' });
    info.createDiv({ cls: 'claudian-sp-item-name', text: name });
    if (description) info.createDiv({ cls: 'claudian-sp-item-desc', text: description });
    const setup = info.createDiv({ cls: 'claudian-profile-setup' });
    const { icon, detail } = describeProfile(host.settings, profile, models);
    if (icon) createProviderIconSvg(icon, { width: 12, height: 12, parent: setup, className: 'claudian-profile-icon', dataProvider: profile.providerId });
    setup.createSpan({ text: detail });
    const actions = item.createDiv({ cls: 'claudian-sp-item-actions' });
    action(actions, 'pencil', t('settings.profiles.edit', { name }), () => new ProfileEditor(host, profile, refresh).open());
    action(actions, 'copy', t('settings.profiles.duplicate', { name }), () => {
      new ProfileEditor(host, { ...profile, id: undefined, name: '' }, refresh).open();
    });
    action(actions, 'trash-2', t('settings.profiles.delete', { name }), async () => {
      if (!await confirmDelete(host.app, t('settings.profiles.confirm', { name }))) return;
      try {
        await host.profiles.remove(profile.id);
      } catch {
        new Notice(t('settings.profiles.failure'));
        return;
      }
      refresh();
    });
  }
}

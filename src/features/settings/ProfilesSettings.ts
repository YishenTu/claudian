import { Notice, setIcon } from 'obsidian';

import type { SettingsControls } from '@/core/providers/types';
import type { Profile, ProfileMove } from '@/core/types/Profile';
import { SettingsPostCommitError } from '@/core/types/settings';
import type { SettingsFeatureHost } from '@/features/settings/ClaudianSettings';
import { t } from '@/i18n/i18n';
import { LiveListSorter } from '@/shared/components/LiveListSorter';
import { createProviderIconSvg } from '@/shared/icons';
import { confirmDelete } from '@/shared/modals/ConfirmModal';
import { ProfileEditor } from '@/shared/profiles/ProfileEditor';
import { describeProfile, profileModels } from '@/shared/profiles/profileOptions';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { isRTL } from '@/utils/textDirection';

function action(parent: HTMLElement, icon: string, label: string, run: () => void | Promise<void>): void {
  const button = parent.createEl('button', {
    cls: 'claudian-settings-action-btn', attr: { type: 'button', 'aria-label': label, title: label },
  });
  setIcon(button, icon);
  button.addEventListener('click', () => { void run(); });
}

export interface ProfilesSettings {
  render(): void;
  dispose(): void;
}

export function createProfilesSettings(container: HTMLElement, host: SettingsFeatureHost, controls: SettingsControls): ProfilesSettings {
  const preferences = container.createDiv({ cls: 'claudian-settings-group-body' });
  const refreshMenus: ((profiles: readonly Profile[]) => void)[] = [];
  for (const key of ['newChatProfileId', 'delegationFallbackProfileId'] as const) {
    const fallback = key === 'delegationFallbackProfileId';
    const setting = new AccessibleSetting(preferences)
      .setName(t(fallback ? 'settings.profiles.fallback' : 'settings.profiles.newChats'));
    if (fallback) setting.setDesc(t('settings.profiles.fallbackDesc'));
    setting.addDropdown(dropdown => {
      const value = () => host.settings[key] ?? '';
      const control = controls.bind(dropdown, value, async id => {
        try {
          await host.profiles.setPreference(key, id || undefined);
        } catch (error) {
          new Notice(t(error instanceof SettingsPostCommitError ? 'settings.refreshFailed' : 'settings.profiles.failure'));
        }
      });
      refreshMenus.push(profiles => {
        const selected = value();
        dropdown.selectEl.replaceChildren();
        if (fallback) dropdown.addOption('', t('settings.profiles.sameAsNew'));
        if ((!fallback || selected) && !host.profiles.get(selected)) {
          dropdown.addOption(selected, t('settings.profiles.unavailable'));
          dropdown.selectEl.options[dropdown.selectEl.options.length - 1].disabled = true;
        }
        for (const profile of profiles) dropdown.addOption(profile.id, profile.name);
        control.refresh();
      });
    });
  }
  container.createDiv({ cls: 'claudian-profile-help', text: t('settings.profiles.help') });
  const list = container.createDiv({ cls: 'claudian-profile-list' });

  const move = async (id: string, to: ProfileMove): Promise<void> => {
    try {
      await host.profiles.move(id, to);
    } catch (error) {
      new Notice(t(error instanceof SettingsPostCommitError ? 'settings.refreshFailed' : 'settings.profiles.failure'));
    }
    render();
  };
  const sorter = new LiveListSorter({
    axis: 'grid',
    ignoreSelector: '.claudian-profile-item-actions',
    onDrop: (id, targetId, placement) => move(id, { targetId, placement }),
  });

  const render = (): void => {
    if (sorter.deferRender(render)) return;
    // A card moved with the keyboard keeps focus on the button it was moved from.
    const active = container.ownerDocument.activeElement;
    const label = active && container.contains(active) ? active.getAttribute('aria-label') : null;
    // Synced profiles can share a name, and so their buttons' labels.
    const profileId = active?.closest('[data-profile-id]')?.getAttribute('data-profile-id');
    sorter.beginRender();
    list.empty();
    const profiles = host.profiles.list();
    for (const refresh of refreshMenus) refresh(profiles);
    const models = profileModels(host.settings);
    for (const profile of profiles) {
      const { name, description } = profile;
      const item = list.createDiv({
        cls: 'claudian-profile-item',
        attr: { 'data-profile-id': profile.id, role: 'group', 'aria-label': name, 'aria-description': t('settings.profiles.reorder', { name }) },
      });
      // Pressing anywhere on the card outside its actions drags it; arrow keys on its buttons move it.
      sorter.attach([item], { id: profile.id });
      item.addEventListener('keydown', (event) => {
        const earlier = isRTL(list) ? 'ArrowRight' : 'ArrowLeft';
        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        const back = event.key === 'ArrowUp' || event.key === earlier;
        void move(profile.id, { offset: back ? -1 : 1 });
      });
      const { icon, model, choices, detail } = describeProfile(host.settings, profile, models);
      const top = item.createDiv({ cls: 'claudian-profile-item-top' });
      if (icon) createProviderIconSvg(icon, { width: 20, height: 20, parent: top, className: 'claudian-profile-icon', dataProvider: profile.providerId });
      const actions = top.createDiv({ cls: 'claudian-profile-item-actions' });
      // The name is the keyboard and accessible control for opening the card; its click bubbles to the card's.
      const info = item.createDiv({ cls: 'claudian-profile-item-info' });
      const edit = info.createEl('button', {
        cls: 'claudian-profile-item-edit', attr: { type: 'button', 'aria-label': t('settings.profiles.edit', { name }) },
      });
      edit.createSpan({ cls: 'claudian-profile-item-name', text: name, attr: { title: name } });
      item.addEventListener('click', (event) => {
        if (!actions.contains(event.target as Node)) new ProfileEditor(host, profile, render).open();
      });
      if (description) info.createDiv({ cls: 'claudian-profile-item-desc', text: description, attr: { title: description } });
      const setup = item.createDiv({ cls: 'claudian-profile-item-setup', attr: { title: detail } });
      setup.createDiv({ text: model });
      setup.createDiv({ text: choices });
      action(actions, 'copy', t('settings.profiles.duplicate', { name }), () => {
        new ProfileEditor(host, { ...profile, id: undefined, name: '' }, render).open();
      });
      action(actions, 'trash-2', t('settings.profiles.delete', { name }), async () => {
        if (!await confirmDelete(host.app, t('settings.profiles.confirm', { name }))) return;
        try {
          await host.profiles.remove(profile.id);
        } catch (error) {
          new Notice(t(error instanceof SettingsPostCommitError ? 'settings.refreshFailed' : 'settings.profiles.failure'));
        }
        render();
      });
    }
    const add = list.createEl('button', { cls: 'claudian-profile-add', attr: { type: 'button' } });
    setIcon(add.createSpan({ attr: { 'aria-hidden': 'true' } }), 'plus');
    add.createSpan({ text: t('settings.profiles.add') });
    add.addEventListener('click', () => new ProfileEditor(host, undefined, render).open());
    if (!label || !profileId) return;
    [...container.querySelectorAll<HTMLElement>('[data-profile-id] button')].find(button => (
      button.getAttribute('aria-label') === label
      && button.closest('[data-profile-id]')?.getAttribute('data-profile-id') === profileId
    ))?.focus();
  };

  return { render, dispose: () => sorter.dispose() };
}

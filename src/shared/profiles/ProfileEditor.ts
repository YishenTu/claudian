import { type App, Notice } from 'obsidian';

import type { ClaudianSettings } from '@/core/types';
import { type ProfileInput, ProfileNameError, type Profiles, type ProfileSetup } from '@/core/types/Profile';
import { t } from '@/i18n/i18n';
import { AccessibleModal } from '@/shared/modals/AccessibleModal';
import { describeProfile, profileChoices, profileModelLabel, profileModels } from '@/shared/profiles/profileOptions';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';

interface ProfileEditorHost {
  app: App;
  settings: Readonly<ClaudianSettings>;
  profiles: Profiles;
}

export class ProfileEditor extends AccessibleModal {
  constructor(
    private readonly host: ProfileEditorHost,
    private readonly initial?: ProfileInput | ProfileSetup,
    private readonly onSaved?: () => void,
  ) {
    super(host.app);
  }

  onOpen(): void {
    const { initial, contentEl } = this;
    const record = initial && 'name' in initial ? initial : undefined;
    this.setTitle(record?.id ? t('settings.profiles.title') : t('settings.profiles.add'));
    this.modalEl.addClass('claudian-profile-modal');
    this.modalEl.addClass('claudian-fields');
    const name = new AccessibleSetting(contentEl).setName(t('settings.profiles.name'));
    const input = name.controlEl.createEl('input', { attr: { type: 'text', 'aria-label': t('settings.profiles.name') } });
    input.value = record?.name ?? '';
    const error = contentEl.createDiv({ cls: 'claudian-setting-validation claudian-setting-validation-error' });
    input.addEventListener('input', () => { error.empty(); input.removeAttribute('aria-invalid'); });
    const description = this.#field(t('settings.profiles.description'), record?.description ?? '', 2);
    const { settings } = this.host;
    const models = profileModels(settings);
    const current = initial && describeProfile(settings, initial, models);
    const modelLabel = t('chat.modelPicker.model');
    const model = new AccessibleSetting(contentEl).setName(modelLabel).controlEl.createEl('select', {
      cls: 'dropdown', attr: { 'aria-label': modelLabel },
    });
    if (current && !current.setup) model.createEl('option', { text: current.detail, value: '' });
    for (const [index, option] of models.entries()) {
      const label = profileModelLabel(option, option.providerLabel);
      const item = model.createEl('option', { text: `${option.providerLabel} · ${label}`, value: String(index) });
      item.selected = option.providerId === current?.setup?.providerId && option.value === current?.setup?.model;
    }
    if (!model.options.length) {
      model.createEl('option', { text: t('chat.modelPicker.empty'), value: '' });
      model.disabled = true;
    }

    const effort = this.#choice(t('settings.profiles.effort'));
    const permission = this.#choice(t('chat.permissionMode.label'));
    const selectedModel = () => model.value ? models[Number(model.value)] : undefined;
    let previousProvider: string | undefined;
    const updateChoices = (initialSetup?: ReturnType<typeof profileChoices> | null) => {
      const selected = selectedModel();
      const setup = initialSetup ?? (selected && profileChoices(settings, selected.providerId, selected.value));
      // An unavailable profile has no setup to show, but a replacement model must still keep its choices.
      const next = setup ?? initial;
      const keeps = (options: readonly { value: string }[] | undefined, value: string) =>
        next?.providerId === previousProvider && !!options?.some(option => option.value === value);
      effort.update(setup?.efforts ?? [], keeps(setup?.efforts, effort.value()) ? effort.value() : next?.reasoning);
      permission.update(setup?.modes ?? [], keeps(setup?.modes, permission.value()) ? permission.value() : next?.permissionMode);
      previousProvider = next?.providerId;
    };
    updateChoices(current?.setup);
    model.addEventListener('change', () => updateChoices());
    const prompt = this.#field(t('settings.profiles.prompt'), record?.prompt ?? '', 5, t('settings.profiles.hint'));
    const actions = contentEl.createDiv({ cls: 'claudian-profile-actions' });
    const cancel = actions.createEl('button', { text: t('common.cancel'), attr: { type: 'button' } });
    cancel.addEventListener('click', () => this.close());
    const save = actions.createEl('button', { text: t('common.save'), cls: 'mod-cta', attr: { type: 'button' } });
    save.disabled = model.disabled;
    const submit = async () => {
      const selected = selectedModel();
      const selection = selected ? {
        providerId: selected.providerId, model: selected.value,
        reasoning: effort.value() || null, permissionMode: permission.value() || null,
      } : initial;
      if (!selection) return;
      save.disabled = true;
      try {
        await this.host.profiles.save({
          ...selection, id: record?.id, name: input.value, description: description.value, prompt: prompt.value,
        });
      } catch (cause) {
        save.disabled = false;
        if (cause instanceof ProfileNameError) {
          input.setAttribute('aria-invalid', 'true');
          error.setAttribute('role', 'alert');
          error.setText(cause.reason === 'duplicate' ? t('settings.profiles.duplicateName') : t('settings.profiles.required'));
          input.focus();
        } else {
          new Notice(t('settings.profiles.failure'));
        }
        return;
      }
      this.close();
      this.onSaved?.();
    };
    save.addEventListener('click', () => { void submit(); });
    input.focus();
  }

  #field(label: string, value: string, rows: number, hint?: string): HTMLTextAreaElement {
    const setting = new AccessibleSetting(this.contentEl).setName(label);
    if (hint) setting.setDesc(hint);
    setting.settingEl.addClass('claudian-profile-field');
    const field = setting.controlEl.createEl('textarea', { attr: { rows: String(rows), 'aria-label': label } });
    field.value = value;
    return field;
  }

  #choice(label: string) {
    const setting = new AccessibleSetting(this.contentEl).setName(label);
    const select = setting.controlEl.createEl('select', { cls: 'dropdown', attr: { 'aria-label': label } });
    return {
      update(options: readonly { value: string; label: string; ariaLabel?: string }[], value?: string | null) {
        select.empty();
        for (const option of options) {
          select.createEl('option', { value: option.value, text: option.ariaLabel ?? option.label });
        }
        // Preserve a fixed provider value even when there is no control to show.
        if (!options.length && value) select.createEl('option', { value, text: value });
        select.value = value ?? '';
        setting.settingEl.toggleClass('claudian-hidden', !options.length);
      },
      value: () => select.value,
    };
  }
}
